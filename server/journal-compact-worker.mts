// Stage compaction off the daemon's event loop. Only the captured, durable JSONL prefix is read here;
// the daemon catches up to any appends before publishing the staged files.
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { lockdown } from './lockdown.mts';
import type { AnchorsLine, JournalHeader, JournalLine } from './journal.mts';

export interface CompactPrefix {
  source: string;
  through: number;
  snapshot: string;
  stagedJournal: string;
  nextSnapshot: string;
  header: Omit<JournalHeader, 'base'> & { base: Omit<JournalHeader['base'], 'sha256'> };
  anchors?: AnchorsLine;
}
export interface StagedPrefix { bytes: number; lines: number; promotePrevious: boolean }

const { shiftMarker } = createRequire(import.meta.url)('../src/ot.ts');
const CHUNK = 64 * 1024;

async function hash(file: string): Promise<string> {
  const h = createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}

async function* prefix({ source, through }: CompactPrefix): AsyncGenerator<string> {
  const stream = fs.createReadStream(source, { start: 0, end: through - 1, encoding: 'utf8' });
  let rest = '';
  for await (const chunk of stream) {
    const text: string = chunk;
    let start = 0, newline: number;
    while ((newline = text.indexOf('\n', start)) !== -1) {
      yield rest + text.slice(start, newline);
      rest = ''; start = newline + 1;
    }
    rest += text.slice(start);
  }
  if (stream.bytesRead !== through || rest) throw new Error('incomplete journal compaction prefix');
}

/* A checkpoint older than the new base would lose the shifts in discarded batches. Advance just its
   positions through those batches; replay will apply all the remaining shifts and recapture context. */
async function advanceAnchors(job: CompactPrefix, checkpoint: AnchorsLine): Promise<void> {
  const from = Number.isInteger(checkpoint.ver) ? checkpoint.ver : -1;
  const base = job.header.base.ver;
  if (!Array.isArray(checkpoint.anchors) || from >= base) return;
  for await (const raw of prefix(job)) {
    if (!raw) continue;
    const line = JSON.parse(raw) as JournalHeader | JournalLine;
    if (line.t !== 'b' || line.ver <= from) continue;
    if (line.ver > base) break;
    for (const [pos, del, ins] of line.ops) for (const a of checkpoint.anchors) {
      if (a && Number.isInteger(a.pos)) a.pos = shiftMarker(a.pos, 'after', pos, del.length, ins.length);
    }
    if (line.ver === base) break;
  }
  checkpoint.ver = base;
}

async function* compactLines(job: CompactPrefix, header: JournalHeader, result: StagedPrefix): AsyncGenerator<string> {
  const base = header.base.ver;
  let old: JournalHeader | undefined, last = 0;
  let anchors: AnchorsLine | undefined;
  let fileState: JournalHeader['fileState'];
  for await (const raw of prefix(job)) {
    if (!raw) continue;
    const line = JSON.parse(raw) as JournalHeader | JournalLine;
    if (!old) {
      if (line.t !== 'hdr' || line.jid !== header.jid || line.base.ver > base) throw new Error('journal base changed during compaction');
      old = line; last = line.base.ver;
      // The initial state belongs in the header. Only later durable changes need a checkpoint line.
      yield JSON.stringify({ ...header, fileState: old.fileState }) + '\n'; result.lines++;
    } else if (line.t === 'b') {
      if (line.ver !== ++last) throw new Error('non-contiguous journal compaction prefix');
      if (last > base) { yield raw + '\n'; result.lines++; }
      if (line.mixedEol) fileState = line.mixedEol;
    } else if (line.t === 'a') anchors = line;
    else if (line.t === 'file-format') fileState = line.state;
    // A rename before the captured byte offset is already reflected in the new header.
  }
  if (!old || last < base) throw new Error('journal compaction prefix does not cover the new base');
  if (fileState) { yield JSON.stringify({ t: 'file-format', state: fileState }) + '\n'; result.lines++; }
  anchors = job.anchors ?? anchors;
  if (anchors?.anchors.length) {
    await advanceAnchors(job, anchors);
    yield JSON.stringify(anchors) + '\n'; result.lines++;
  }
  // An earlier journal rename may have succeeded without its snapshot promotion. In that case its
  // snapshot must become .snap before a new .snap.new can overwrite it.
  try { result.promotePrevious = await hash(job.nextSnapshot) === old.base.sha256; }
  catch (e) { if (e.code !== 'ENOENT') throw e; }
}

async function* blocks(lines: AsyncIterable<string>): AsyncGenerator<string> {
  let block = '';
  for await (const line of lines) {
    if (block && block.length + line.length > CHUNK) { yield block; block = ''; }
    if (line.length >= CHUNK) yield line;
    else block += line;
  }
  if (block) yield block;
}

async function stage(job: CompactPrefix): Promise<StagedPrefix> {
  // The fault gate lets a regression append to the live journal after the prefix is captured but
  // before the worker reads it. Normal daemons never create these files or poll.
  if (process.env.EDWIND_FAULT === 'hold-compact') {
    const dir = path.dirname(job.source), ready = path.join(dir, '.compact-ready'), release = path.join(dir, '.compact-release');
    fs.writeFileSync(ready, '', { mode: 0o600 });
    const deadline = Date.now() + 15000;
    while (!fs.existsSync(release)) {
      if (Date.now() >= deadline) throw new Error('compaction test gate was not released');
      await delay(10);
    }
  }
  const header: JournalHeader = { ...job.header, base: { ...job.header.base, sha256: await hash(job.snapshot) } };
  const result: StagedPrefix = { bytes: 0, lines: 0, promotePrevious: false };
  const out = await fs.promises.open(job.stagedJournal, 'w', 0o600);
  try {
    await out.writeFile(blocks(compactLines(job, header, result)), 'utf8');
    await out.sync();
    result.bytes = (await out.stat()).size;
    return result;
  } finally { await out.close(); }
}

lockdown();
parentPort!.postMessage(await stage(workerData as CompactPrefix));
