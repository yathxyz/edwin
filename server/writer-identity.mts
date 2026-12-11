import fs from 'node:fs';
import path from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fsyncDir } from './files.mts';
import { ProtoError, type ClientKind } from './proto.mts';

// Only the opaque resume secret goes to its owner. The journal and other clients see the
// public MAC. Neither copied labels nor even a copy of the issuer key can invert that MAC.
export const writerKeyDir = (state: string) => path.join(state, 'writer-issuer');

const privateEntry = (s: fs.Stats) => !process.getuid || (s.uid === process.getuid() && !(s.mode & 0o077));
function ensurePrivateDir(dir: string): void {
  try { fs.mkdirSync(dir, { mode: 0o700 }); fsyncDir(path.dirname(dir)); }
  catch (e) { if (e.code !== 'EEXIST') throw e; }
  const ds = fs.lstatSync(dir);
  if (!ds.isDirectory() || !privateEntry(ds)) throw new Error('writer issuer directory is not private');
}

/* A reserved SQLite file lock identifies the process allowed to repair journals. No tables
   or transactions per edit. Keep the inode in the daemon's refused directory: on POSIX
   closing an unrelated fd on the locked inode in this process could release the lock. */
export function claimJournalWriter(state: string): DatabaseSync | undefined {
  const dir = writerKeyDir(state);
  ensurePrivateDir(dir);
  const db = new DatabaseSync(path.join(dir, 'journal-owner.sqlite'));
  try { db.exec('BEGIN IMMEDIATE'); return db; }
  catch (e) { db.close(); if (e.errcode === 5 /* SQLITE_BUSY */) return; throw e; }
}

function issuerKey(dir: string): Buffer {
  ensurePrivateDir(dir);
  const file = path.join(dir, 'key');
  const load = () => {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || !privateEntry(st) || st.size !== 32) throw new Error('invalid writer issuer key');
      const key = fs.readFileSync(fd);
      if (key.length !== 32) throw new Error('incomplete writer issuer key');
      return key;
    } finally { fs.closeSync(fd); }
  };
  try { return load(); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  // Publish only a complete, synced key and never replace a concurrent issuer's winner.
  const tmp = path.join(dir, randomBytes(16).toString('hex'));
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, randomBytes(32)); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    try { fs.linkSync(tmp, file); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  } finally { fs.unlinkSync(tmp); }
  fsyncDir(dir);
  return load();
}

export class WriterIssuer {
  readonly #dir: string;
  #key?: Buffer;
  constructor(state: string) { this.#dir = writerKeyDir(state); }
  identify(kind: ClientKind, writer: unknown, credential: unknown): { writer: string; resume: string } {
    const fresh = writer === undefined && credential === undefined;
    const resume = fresh ? randomBytes(32).toString('hex') : credential;
    if (typeof resume !== 'string' || !/^[0-9a-f]{64}$/.test(resume)) throw new ProtoError('bad_request', 'invalid writer resume credential');
    const mac = createHmac('sha256', this.#key ??= issuerKey(this.#dir)).update(kind + ':' + resume).digest('hex');
    const id = 'w-' + mac.slice(0, 32); // Disjoint from legacy, self-announced hexadecimal cids.
    if (!fresh && id !== writer) throw new ProtoError('bad_request', 'invalid writer resume credential');
    return { writer: id, resume };
  }
}
