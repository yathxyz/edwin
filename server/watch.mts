// Disk changes (spec §8.4): a watcher per directory of a loaded file plus a 10 s stat sweep; reverts as
// one batch by `disk` when the buffer is unmodified, a three-way merge against the saved text when it is
// modified, a conflict mark when hunks overlap, a deleted mark when the file is gone. Own saves are
// recognised by their hash (R8.15), own renames by the buffer having moved with the file before any event is
// read.
import fs from 'node:fs';
import path from 'node:path';
import { currentRevision, diskState, sameDisk } from './files.mts';
import { decodePathName } from './paths.mts';
import type { TextFile } from './files.mts';
import type { Buffers, SBuf } from './buffers.mts';
import type { Log } from './main.mts';

export const SWEEP_MS = 10000;

export class Watcher {
  declare buffers: Buffers;
  declare log: Log;
  declare dirs: Map<string, fs.FSWatcher>;
  declare pending: Map<string, NodeJS.Timeout>;
  declare sweep: NodeJS.Timeout;
  constructor(buffers: Buffers, log: Log) {
    this.buffers = buffers; this.log = log;
    this.dirs = new Map(); // dir → fs.FSWatcher
    this.pending = new Map(); // real path → timer (debounce)
    this.sweep = setInterval(() => this.sweepAll(), SWEEP_MS);
    this.sweep.unref();
  }
  close(): void { clearInterval(this.sweep); for (const w of this.dirs.values()) w.close(); this.dirs.clear(); for (const t of this.pending.values()) clearTimeout(t); }
  /* Watch the directory of SB's file. */
  add(sb: SBuf): void {
    if (!sb.file) return;
    const dir = path.dirname(sb.file);
    if (this.dirs.has(dir)) return;
    try {
      const w = fs.watch(dir, { persistent: false, encoding: 'buffer' }, (ev, raw) => {
        const name = raw && decodePathName(raw);
        if (name) this.changed(path.join(dir, name)); else if (!raw) this.sweepAll();
      });
      w.on('error', () => { w.close(); this.dirs.delete(dir); });
      this.dirs.set(dir, w);
    } catch (e) { this.log.warn('watch', { dir, error: e.code || e.message }); }
  }
  /* edwind renamed SB's file from OLD (R8.15 for renames): SB already visits the new path and keeps the disk state
     it had (a rename keeps inode, mtime and size), so events for the old path find no buffer. A check queued for
     the old path moves to the new one, and one is queued anyway: a write that landed just before the rename, its
     event not read yet, is still compared. The new directory is watched. */
  moved(sb: SBuf, old: string): void {
    const t = this.pending.get(old);
    if (t) { clearTimeout(t); this.pending.delete(old); }
    this.add(sb);
    this.changed(sb.file!);
  }
  /* A change event for REAL: look at it shortly, once events settle. */
  changed(real: string): void {
    const sb = this.buffers.byFile(real);
    if (!sb) return;
    const t = this.pending.get(real);
    if (t) clearTimeout(t);
    this.pending.set(real, setTimeout(() => { this.pending.delete(real); this.check(sb); }, 50));
  }
  sweepAll(): void { for (const sb of this.buffers.all()) if (sb.file) this.check(sb); }
  /* Compare the file with what edwind last saw and act (R8.12–R8.15). */
  check(sb: SBuf, force = false): void {
    if (!sb.file || this.buffers.pathElsewhere(sb)) return;
    let st: fs.Stats | null = null;
    try { st = fs.statSync(sb.file); } catch (e) { if (e.code !== 'ENOENT') return; }
    const accepted = sb.fileState?.disk.revision;
    if (!st) {
      if (sb.disk !== null || sb.diskChanged !== 'deleted' && (force || accepted?.entry)) { sb.disk = null; sb.setDiskChanged('deleted'); this.log.info('disk', { buf: sb.id, change: 'deleted' }); }
      return;
    }
    /* A chmod, a new link or a chmod of the directory changes no byte, but the next save must know what it
       replaces. Unsaved text does not accept such a change by itself: its save asks. */
    if (!force && sameDisk(diskState(st), sb.disk) &&
        (!accepted || currentRevision(sb.file, accepted) || sb.readOnly || sb.diskChanged || sb.modified)) { if (sb.diskChanged === 'deleted') sb.setDiskChanged(null); return; }
    let r: TextFile;
    try { r = this.buffers.readVisited(sb.file, undefined, sb.fileState?.disk); } catch (e) { this.log.warn('disk', { buf: sb.id, error: e.code }); return; }
    sb.disk = r.disk.identity;
    if (sb.diskChanged === 'deleted') sb.setDiskChanged(null);
    this.buffers.diskChanged(sb, r);
  }
}
