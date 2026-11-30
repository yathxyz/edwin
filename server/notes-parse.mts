// Node filesystem and worker adapter for the shared Markdown notes parser.
import fs from 'node:fs';
import path from 'node:path';
import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import type { MessagePort } from 'node:worker_threads';
import { lockdown } from './lockdown.mts';
import { readProtected, type FileExclusions } from './agent-files.mts';
import { PathError, canonicalFilePath, decodePathName, directoryNames, under } from './paths.mts';
import { compileGrammar, grepNotes, ignoreMatcher, MAX_FILE_BYTES, NOTE_EXT, parseFile } from '../src/notes-parse.mts';
import type { Grammar, GrepHit, GrepJob, ParseResult, RawGrammar } from '../src/notes-parse.mts';

/* Read a note or report why it was skipped. Binary files are never parsed as markup or searched. */
export type SkipReason = 'big' | 'missing' | 'binary' | 'error';
export type NoteRead =
  | { text: string; mtimeMs: number; size: number; skipped?: undefined }
  | { skipped: 'missing' | 'error' }
  | { skipped: 'big' | 'binary'; mtimeMs: number; size: number };
export function readNote(abs: string, exclusions?: FileExclusions): NoteRead {
  try { abs = canonicalFilePath(abs); } catch (e) { return { skipped: e.code === 'ENOENT' ? 'missing' : 'error' }; }
  let st;
  try { st = fs.statSync(abs); } catch (e) { return { skipped: 'missing' }; }
  if (!st.isFile()) return { skipped: 'missing' };
  if (st.size > MAX_FILE_BYTES) return { skipped: 'big', mtimeMs: st.mtimeMs, size: st.size };
  let bytes;
  try { bytes = exclusions ? readProtected(exclusions, abs, fd => fs.readFileSync(fd)) : fs.readFileSync(abs); }
  catch (e) { return { skipped: e.code === 'ENOENT' ? 'missing' : 'error' }; }
  if (bytes.length > MAX_FILE_BYTES) return { skipped: 'big', mtimeMs: st.mtimeMs, size: bytes.length };
  const { text, binary } = globalThis.EdFileCodec.decode(bytes);
  if (binary) return { skipped: 'binary', mtimeMs: st.mtimeMs, size: st.size };
  return { text, mtimeMs: st.mtimeMs, size: st.size };
}

/* Every *.md under ROOT (R11.1): no dot-directories, no symlinks out of ROOT, no file over 4 MiB,
   nothing matching IGNORE. Returns notesDir-relative file ids and a count of names it cannot address. */
export interface ScanEntry { id: string; mtimeMs: number; size: number }
export interface ScanResult { files: ScanEntry[]; skippedNames: number }
export function scanTree(root: string, ignorePatterns: readonly unknown[] | null | undefined): ScanResult {
  const ignored = ignoreMatcher(ignorePatterns);
  let realRoot;
  try { realRoot = canonicalFilePath(root); } catch (e) { return { files: [], skippedNames: e instanceof PathError ? 1 : 0 }; }
  const out: ScanEntry[] = [], seen = new Set([realRoot]), stack = [{ dir: root, rel: '' }];
  let skippedNames = 0;
  while (stack.length) {
    const { dir, rel } = stack.pop()!;
    let entries: (string | Buffer)[];
    try { entries = directoryNames(dir); } catch (e) { continue; }
    for (const raw of entries) {
      const name = decodePathName(raw);
      if (name === null) { skippedNames++; continue; }
      const r = rel ? rel + '/' + name : name, abs = path.join(dir, name);
      let st;
      try { st = fs.lstatSync(abs); } catch (e) { continue; }
      if (st.isSymbolicLink()) {
        let real;
        try { real = canonicalFilePath(abs); } catch (e) { if (e instanceof PathError) skippedNames++; continue; }
        if (process.platform === 'win32' ? !under(real, realRoot) : real !== realRoot && !real.startsWith(realRoot + '/')) continue;
        try { st = fs.statSync(real); } catch (e) { continue; }
        if (st.isDirectory()) { if (seen.has(real)) continue; seen.add(real); }
      }
      if (st.isDirectory()) {
        if (name.startsWith('.') || ignored(r, true)) continue;
        stack.push({ dir: abs, rel: r });
      } else if (st.isFile() && NOTE_EXT.test(name) && !ignored(r, false)) {
        if (st.size > MAX_FILE_BYTES) continue;
        out.push({ id: r, mtimeMs: st.mtimeMs, size: st.size });
      }
    }
  }
  out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { files: out, skippedNames };
}

/* ---------- the worker ---------- */

/* The parse of one job item: {id, file} (read from disk) or {id, text} (a buffer's text). */
export interface ParseItem { id: string; file?: string; text?: string; mtimeMs?: number }
export interface ParsedFile { id: string; mtimeMs: number; size: number; rec: ParseResult; fromBuffer?: boolean; skipped?: undefined; error?: undefined }
export type ParseOutcome =
  | ParsedFile
  | { id: string; skipped: SkipReason; error?: undefined }
  | { id: string; error: string; skipped?: undefined };
function parseItem(item: ParseItem, G: Grammar, exclusions?: FileExclusions): ParseOutcome {
  try {
    if (typeof item.text === 'string') {
      const rec = parseFile(item.id, item.text, G);
      rec.file.mtime = item.mtimeMs ?? null;
      return { id: item.id, mtimeMs: item.mtimeMs ?? -1, size: item.text.length, rec, fromBuffer: true };
    }
    const r = readNote(item.file!, exclusions);
    if (r.skipped) return { id: item.id, skipped: r.skipped };
    const rec = parseFile(item.id, r.text, G);
    rec.file.mtime = r.mtimeMs;
    return { id: item.id, mtimeMs: r.mtimeMs, size: r.size, rec };
  } catch (e) { return { id: item.id, error: e.message }; }
}

/* The jobs the main thread posts (with a jobId) and the replies (notes.mts; the grammar job is not used there). */
export interface ParseJob { t: 'parse'; items: ParseItem[] }
export interface ScanJob { t: 'scan'; root: string; ignore: unknown[] }
export interface GrammarJob { t: 'grammar'; grammar: RawGrammar }
export type WorkerJob = (ParseJob | ScanJob | GrepJob | GrammarJob) & { jobId: number };
export interface ParsedReply { t: 'parsed'; jobId: number; results: ParseOutcome[] }
export interface ScannedReply extends ScanResult { t: 'scanned'; jobId: number }
export interface GreppedReply { t: 'grepped'; jobId: number; hits: GrepHit[] }
export interface ErrorReply { t: 'error'; jobId: number; error: string }
export type WorkerReply = ParsedReply | ScannedReply | GreppedReply | ErrorReply;
/* The one reply on the synchronous channel. */
export type SyncReply = { jobId: number; hits: GrepHit[]; error?: undefined } | { jobId: number; error: string; hits?: undefined };

if (!isMainThread && workerData && workerData.notesWorker) {
  lockdown();
  let G = compileGrammar(workerData.grammar);
  const { syncPort, signal, exclusions }: { syncPort?: MessagePort; signal: Int32Array; exclusions?: FileExclusions } = workerData;
  const grepJob = (msg: GrepJob) => grepNotes(msg, G, file => {
    const r = readNote(file, exclusions);
    return r.skipped ? null : r.text;
  });
  parentPort!.on('message', (msg: WorkerJob) => {
    try {
      switch (msg.t) {
        case 'grammar': G = compileGrammar(msg.grammar); parentPort!.postMessage({ t: 'grammar', ok: true }); break;
        case 'parse': parentPort!.postMessage({ t: 'parsed', jobId: msg.jobId, results: msg.items.map(it => parseItem(it, G, exclusions)) }); break;
        case 'scan': parentPort!.postMessage({ t: 'scanned', jobId: msg.jobId, ...scanTree(msg.root, msg.ignore) }); break;
        case 'grep': parentPort!.postMessage({ t: 'grepped', jobId: msg.jobId, hits: grepJob(msg) }); break; // a thread waits (R4.42)
        default: parentPort!.postMessage({ t: 'error', jobId: (msg as { jobId: number }).jobId, error: `unknown job ${(msg as { t: string }).t}` });
      }
    } catch (e) { parentPort!.postMessage({ t: 'error', jobId: msg.jobId, error: e.message }); }
  });
  /* The synchronous channel (callers outside a thread): the main thread posts a job, waits on SIGNAL and
     reads the one reply. */
  if (syncPort) syncPort.on('message', (msg: { t: string; jobId: number } & Partial<GrepJob>) => {
    let reply: SyncReply;
    try {
      if (msg.t === 'grep') reply = { jobId: msg.jobId, hits: grepJob(msg as GrepJob) };
      else reply = { jobId: msg.jobId, error: `unknown sync job ${msg.t}` };
    } catch (e) { reply = { jobId: msg.jobId, error: e.message }; }
    syncPort.postMessage(reply);
    Atomics.store(signal, 0, 1); Atomics.notify(signal, 0);
  });
}
