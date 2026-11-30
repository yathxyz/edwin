// The note projector: edwind tells brain what each note file holds (brain's docs/API.md, POST /v1/projection), so
// brain knows the notes, their ids and their links while the text stays in the files. One record per file: the
// entries that have a Markdown id (in front matter or on a heading) with title, aliases, tags, the id above
// and the Brain links written under them. A file without ids sends an empty record, as a file that is gone does;
// brain drops what the path listed before.
//
// Only saved text is projected: a file open in a buffer with unsaved changes waits for its save. A ledger in
// stateDir (path -> hash of the record brain last took) says what is owed, so a restart sends only what changed
// while edwind was down, and a lost ledger costs one resend of everything, which brain takes as no change. A
// file is gone only when it is neither in the index nor on disk, and never while the index is empty: what the
// index leaves out or has not reached, and a notes directory that failed to mount, delete nothing in brain.
//
// One request at a time. A failed one is retried with a growing delay, after the other files; a record brain
// itself refuses (400, 409, 413 with its JSON error) waits until the file changes. Off unless edit.json has
// `brain`.
//
// The token is a LoadCredential file, read for each request and never logged; it is not among the credentials
// Scheme can name (models.credentials). Plain http goes only to this host: loopback, or an address the request
// can also leave from, which the kernel grants only for an address of this host.
import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import { sha256, writeAtomic } from './files.mts';
import { Credential } from './models.mts';
import { brainRequest } from './brain.mts';
import type { Server } from './main.mts';
import type { Notes } from './notes.mts';
import { acceptedStatus, ANSWER_BYTES, NoteProjector, REQUEST_TIMEOUT_MS, RETRY_MIN_MS, SETTLE_MS } from '../src/note-projector.mts';

export const name = 'projector';
export class Projector extends NoteProjector {
  readonly notes: Notes;
  constructor(server: Server, notes: Notes) {
    const cfg = server.cfg.brain!, log = server.log;
    const url = new URL('v1/projection', cfg.url.endsWith('/') ? cfg.url : cfg.url + '/');
    const credential = new Credential(cfg.credential!, url.origin);
    const ledgerFile = path.join(server.cfg.stateDir, 'projector.json');
    let request: http.ClientRequest | null = null;
    super({
      files: notes.files,
      saved(id, e) {
        const sb = notes.bufferFor(id);
        return sb ? !sb.modified && !notes.bufferTimers.has(sb) : !e.fromBuffer;
      },
      absent(id) {
        if (!notes.exists()) return false;
        try { fs.lstatSync(path.join(notes.root, id)); return false; }
        catch (e) { return e.code === 'ENOENT' || e.code === 'ENOTDIR'; }
      },
      sha256,
      readLedger() {
        try { return fs.readFileSync(ledgerFile, 'utf8'); }
        catch (e) { if (e.code !== 'ENOENT') throw e; return null; }
      },
      writeLedger(text) { writeAtomic(ledgerFile, text); },
      async send(body) {
        const a = await brainRequest(url, credential, { method: 'POST', body: Buffer.from(body), timeoutMs: REQUEST_TIMEOUT_MS,
          maxBytes: ANSWER_BYTES, track: r => { request = r; } });
        return acceptedStatus(a.status, a.text);
      },
      cancel() { request?.destroy(); },
      timer(fn, ms) { const t = setTimeout(fn, ms); t.unref(); return () => clearTimeout(t); },
      log(level, fields) { log[level]('projector', fields); },
    }, cfg.tags, url.origin, Number(process.env.EDWIND_PROJECTOR_SETTLE_MS) || SETTLE_MS,
    Number(process.env.EDWIND_PROJECTOR_RETRY_MS) || RETRY_MIN_MS);
    this.notes = notes;
    this.load();
  }
}

let projector: Projector | null = null;
export async function install(server: Server): Promise<void> {
  const notes = server.notes;
  if (!server.cfg.brain?.credential || server.cfg.brain.projector === 'standalone' || !notes) return;
  const p = projector = new Projector(server, notes);
  notes.onChange.push(() => p.schedule());
  /* A save changes no parse, only whether the buffer's text is the file's. */
  server.buffers.on('saved', () => p.schedule());
  notes.ready.then(() => { p.started = true; p.schedule(0); });
}
export async function shutdown(): Promise<void> { if (projector) projector.stop(); projector = null; }
