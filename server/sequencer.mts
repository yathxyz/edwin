// The sequencer (spec §7.6–§7.7): one authoritative order of batches per buffer. An incoming edit is
// transformed against every batch sequenced after its base and installed exactly as checked, with
// markers and the log following each splice. Only a journalled batch is acknowledged and published.
// Guarded batches are synced before install. Server-made batches take the same path from applyBatch.
import { createRequire } from 'node:module';
import { CLIENT_QUEUE_CAP, encode, ProtoError } from './proto.mts';
import { sha256 } from './files.mts';
import { JournalRecovery, randomId } from './journal.mts';
import type { BatchLine } from './journal.mts';
import { afterOps as anchorsAfterOps, snapshot as anchorsSnapshot } from './anchors.mts';
import type { AckMsg, By, EditsMsg, GuardedEditMsg, Op, Undo } from './proto.mts';
import type { HistEntry, SBuf, SourceGrant, UndoTag } from './buffers.mts';
import type { Client } from './session.mts';
import type { Thread } from './threads.mts';
import type { Ed, Log } from './main.mts';

const require = createRequire(import.meta.url);
const OT = require('../src/ot.ts');

/* History retention (R7.17). */
export const HIST_MIN_BATCHES = 10000;
export const HIST_MAX_BATCHES = 100000;
export const HIST_MIN_MS = 24 * 3600 * 1000;
export const HIST_MAX_BYTES = 32 * 1024 * 1024;
/* Every HASH_EVERY versions ack and edits carry the text hash (R7.14). */
export const HASH_EVERY = 50;
/* Past HASH_SPAN characters the interval grows with the text: hashing takes about 18 ns a character on edwind's
   event loop and on every frame's main thread, so a 10 MB buffer stalled every client for 200 ms each 50 edits.
   The interval stays a multiple of HASH_EVERY, and a client checks a hash only when one is sent (R7.14). */
export const HASH_SPAN = 256 * 1024;
/* Successful guarded replies retained per live source, in commit order. */
const GUARDED_RESULTS = 1024;
export const hashDue = (ver: number, len: number): boolean => ver % (HASH_EVERY * Math.max(1, Math.ceil(len / HASH_SPAN))) === 0;

/* An edit as the session checked it (R7.11). */
export interface EditRequest { base: number; seq: number; ops: Op[]; undo: Undo | undefined }
export interface BatchOpts { cid?: string | null; seq?: number | null; undo?: UndoTag | null; replayAt?: number; guarded?: true; policyChecked?: true }
/* An undo group (R6.19). */
export interface UndoGroup { cid: string | null; g: string | number }

const originOf = (by: By) => (by.kind === 'disk' ? 'disk' : by.kind === 'server' ? 'server' : by.kind === 'agent' ? 'agent' : 'remote');

interface GuardedResult { rid: number; fingerprint: string; ver: number }
interface GuardedWriter { seen: number; last?: GuardedResult }
interface GuardedReceipts { recent: Map<string, GuardedResult>; writers: Map<string, GuardedWriter> }
const guardedFingerprint = (msg: GuardedEditMsg): string => sha256(JSON.stringify([msg.base, msg.ops, msg.undo.g, msg.undo.of, msg.undo.re]));
const batchLine = ({ ver, cid, seq, by, ops, undo, at, guarded }: HistEntry): BatchLine =>
  ({ t: 'b', ver, cid, seq, by, ops, undo, at, guarded });
const unsubscribed = (buf: string): ProtoError => new ProtoError('no_buffer', `no subscribed source ${JSON.stringify(buf)}`);
const sameOps = (a: Op[], b: Op[]) => a.length === b.length && a.every(([p, d, i], k) => {
  const op = b[k]; return p === op[0] && d === op[1] && i === op[2];
});

export class Sequencer {
  declare Ed: Ed;
  declare log: Log;
  private readonly held = new Set<{ sb: SBuf; client: Client; settle(error?: ProtoError): void }>();
  private heldBytes = 0;
  private readonly guardedResults = new WeakMap<SBuf, GuardedReceipts>();
  /* Installed by threads.mts (R4.41). */
  declare holdOf: ((sb: SBuf) => Thread | null) | undefined;
  declare flushHold: ((sb: SBuf) => void) | undefined;
  constructor(Ed: Ed, log: Log) { this.Ed = Ed; this.log = log; }

  inHistory(sb: SBuf, base: number): boolean { return base >= sb.history.oldest.ver && base <= sb.ver; }

  /* Rebase to the head, or to the original commit boundary when verifying a resend. */
  rebase(sb: SBuf, ops: Op[], base: number, ver = sb.ver, text: string | SBuf['ed']['rope'] = sb.ed.rope): Op[] {
    if (base > ver) throw new ProtoError('bad_request', `base ${base} is ahead of the buffer (version ${ver})`);
    if (!this.inHistory(sb, base)) throw new ProtoError('stale_base', `base ${base} is older than the retained history`);
    const later: HistEntry[] = [];
    for (let v = base + 1; v <= ver; v++) later.push(sb.history.entries.get(v)!);
    let applied: Op[];
    try {
      /* The ops are checked against the text the client saw (R7.7, R7.8); a rebase alone would silently
         take the deleted text from the current buffer. */
      OT.check(later.length ? OT.textBefore(text.toString(), later) : text, ops);
      const op = later.length ? OT.rebase(ops, later[0].len, later) : OT.fromOps(ops, text.length);
      applied = OT.toOps(op, text);
    } catch (e) { throw new ProtoError('bad_edit', e.message); }
    return applied;
  }

  /* Consult the editor's last fallible policy before authority is rechecked.
     No observer or modifying hook runs inside a sequenced install or rollback. */
  checkEditPolicy(sb: SBuf, ops: Op[], by: By): void {
    sb.checkJournal();
    const edVer = sb.ed.ver, ver = sb.ver;
    try { this.Ed.checkSequencedOps(sb.ed, ops, originOf(by)); }
    catch (e) { throw e instanceof ProtoError ? e : new ProtoError('bad_edit', e.message); }
    if (sb.ed.ver !== edVer || sb.ver !== ver) throw new ProtoError('stale_base', 'source changed while checking the batch');
  }

  /* Check and apply OPS (already against the current text) to SB as one sequenced batch by BY.
     Returns the history entry. Throws ProtoError bad_edit with nothing applied (every op is checked
     against the text before the rope changes). */
  applyBatch(sb: SBuf, ops: Op[], by: By, opts: BatchOpts = {}): HistEntry {
    /* A thread holding SB (R4.41) has its pending edits sequenced first, so the history stays in rope order. */
    if (!opts.policyChecked) {
      if (sb.hold && this.flushHold) this.flushHold(sb);
      if (opts.replayAt === undefined) this.checkEditPolicy(sb, ops, by);
    }
    const entry = this.prepareBatch(sb, ops, by, opts);
    this.applyPreparedBatch(sb, entry, opts.replayAt !== undefined);
    return entry;
  }

  /* The caller targets a writable source, not a daemon display, replay or disk reload.
     No callback runs between the last authority check and installing the checked plan. */
  applySourceBatch(sb: SBuf, ops: Op[], by: By, opts: Pick<BatchOpts, 'cid' | 'seq' | 'undo'> = {}, grant?: SourceGrant): HistEntry {
    if (sb.hold) this.flushHold?.(sb);
    this.checkEditPolicy(sb, ops, by);
    sb.owner.checkSourceWrite(sb, grant, ops);
    return this.applyBatch(sb, ops, by, { ...opts, policyChecked: true });
  }

  /* A save-as can prepare the batch before staging any disk bytes. Install it
     only at the checked namespace commit, after the exact base is rechecked. */
  prepareSaveAsBatch(sb: SBuf, ops: Op[], by: By): () => void {
    if (!sb.journal) throw new ProtoError('read_only', 'the source is not journaled');
    const entry = this.prepareBatch(sb, ops, by, { undo: { g: 'save-as-' + (sb.ver + 1) }, guarded: true });
    this.checkPublication(sb, entry);
    return () => {
      try { sb.journal!.appendSynced(batchLine(entry)); }
      catch (e) { throw this.journalFailure(sb, entry, e); }
      this.applyPreparedBatch(sb, entry, false);
      this.finishCommit(sb, entry, null, sb.clients, this.hashIf(sb));
    };
  }

  private prepareBatch(sb: SBuf, ops: Op[], by: By, { cid = by.cid ?? null, seq = null, undo = null, replayAt, guarded }: BatchOpts): HistEntry {
    /* OT.check reads one op off the rope itself; joining the rope into a string first cost a 10 MB buffer 5 ms
       an edit. */
    try { OT.check(sb.ed.rope, ops); } catch (e) { throw new ProtoError('bad_edit', e.message); }
    return { ver: sb.ver + 1, cid, seq, by, ops, undo: undo || undefined, at: replayAt ?? Date.now(), len: sb.ed.rope.length, bytes: JSON.stringify(ops).length, guarded };
  }

  private applyPreparedBatch(sb: SBuf, entry: HistEntry, replaying: boolean): void {
    const { by, ops, guarded, ver, cid, seq } = entry, Ed = this.Ed;
    // Guarded text is already durable: unlike an ordinary tentative batch, it cannot roll back.
    const anchorsBefore = !guarded && !replaying ? anchorsSnapshot(sb) : null;
    Ed.installSequencedOps(sb.ed, ops, originOf(by));
    sb.ver = ver;
    /* The shared anchors follow the batch (R9.12); the copy lets a failed journal line roll them back. */
    if (anchorsBefore) entry.anchorsBefore = anchorsBefore;
    anchorsAfterOps(sb, ops, by);
    /* The clients attached now get this batch as edits once it is journaled; one that opens in between gets
       it from the replay instead (open{since} reads the history), so nobody sees it twice. */
    if (!replaying && !guarded) entry.recipients = [...sb.clients];
    sb.history.push(entry, sb.ed.rope);
    if (cid !== null && seq !== null) { let m = sb.seqIndex.get(cid); if (!m) { m = new Map(); sb.seqIndex.set(cid, m); } m.set(seq, sb.ver); }
    if (replaying) this.trim(sb);
    else if (!guarded) { sb.touched(); Ed.notifySequencedOps(sb.ed, ops, originOf(by)); }
  }

  /* Record OPS, already applied to SB's rope by a thread (R4.41), as one sequenced batch by BY: the history
     entry, with the text length before the batch computed from the ops. Returns the entry. */
  recordApplied(sb: SBuf, ops: Op[], by: By): HistEntry {
    /* The thread's edits, one log entry each, in normal form: adjacent inserts merge, an insert next to a
       delete goes first (OT.fromOps), so the batch is as small as a client's. */
    const after = sb.ed.rope.toString();
    const before = OT.apply(after, OT.invert(ops));
    ops = OT.toOps(OT.fromOps(ops, before.length), before);
    const len = before.length;
    const anchorsBefore = anchorsSnapshot(sb);
    sb.ver++;
    /* One undo group per flush, so undo, undo-global and undo-writer can take a thread's batch back (R6.19). */
    const entry: HistEntry = { ver: sb.ver, cid: by.cid || null, seq: null, by, ops, undo: { g: 'thread-' + sb.ver + '-' + randomId(4) }, at: Date.now(), len, bytes: JSON.stringify(ops).length };
    if (anchorsBefore) { entry.anchorsBefore = anchorsBefore; anchorsAfterOps(sb, ops, by); }
    entry.recipients = [...sb.clients];
    sb.history.push(entry, sb.ed.rope);
    sb.touched();
    return entry;
  }
  /* Bound the whole daemon's waiting commands, not just one client's share of
     one source. A held request retains the incoming frame until dispatch ends. */
  async waitHeld(sb: SBuf, client: Client, bytes = 0, signal?: AbortSignal): Promise<void> {
    const until = performance.now() + 5000;
    const timedOut = () => new ProtoError('bad_request', 'timed out waiting for the held source');
    while (sb.hold) {
      signal?.throwIfAborted();
      if (client.closed) throw unsubscribed(sb.id);
      const remaining = until - performance.now();
      if (remaining <= 0) throw timedOut();
      if (this.held.size >= 64 || bytes > CLIENT_QUEUE_CAP - this.heldBytes)
        throw new ProtoError('too_large', 'the held request queue is full');
      await new Promise<void>((resolve, reject) => {
        const waiter = { sb, client, settle: (error?: ProtoError) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', stop);
          this.held.delete(waiter); this.heldBytes -= bytes;
          if (error) reject(error); else resolve();
        } };
        const stop = () => waiter.settle(signal!.reason);
        const timer = setTimeout(() => waiter.settle(timedOut()), remaining);
        timer.unref();
        signal?.addEventListener('abort', stop, { once: true });
        this.held.add(waiter); this.heldBytes += bytes;
      });
    }
  }
  drainHeld(sb: SBuf): void {
    for (const w of this.held) if (w.sb === sb) w.settle();
  }
  cancelHeld(client: Client, sb?: SBuf): void {
    for (const w of this.held) if (w.client === client && (!sb || w.sb === sb)) w.settle(unsubscribed(w.sb.id));
  }

  /* Drop only durable batches, preserving a version and its text at the retained base (R7.17). */
  trim(sb: SBuf): void {
    const now = Date.now(), h = sb.history;
    for (let b; (b = h.entries.get(h.oldest.ver + 1));) {
      if (h.entries.size <= HIST_MAX_BATCHES && h.bytes <= HIST_MAX_BYTES &&
          (h.entries.size <= HIST_MIN_BATCHES || now - b.at <= HIST_MIN_MS)) break;
      h.drop(b);
      // Only a client sends one undo group in several batches, one after the other.
      if (b.cid !== null && b.undo) {
        if (!sb.cut.has(b.cid)) for (const c of sb.clients) if (c.cid === b.cid)
          c.sendBulkish({ t: 'msg', text: `${sb.name}: your oldest changes can no longer be undone; only the latest ones are kept`, level: 'info' });
        sb.cutAt(b.cid, b.undo.g);
      }
      if (b.cid !== null && b.seq !== null) {
        const m = sb.seqIndex.get(b.cid);
        if (m) { m.delete(b.seq); if (!m.size) sb.seqIndex.delete(b.cid); }
      }
    }
  }

  hashIf(sb: SBuf): number | undefined { return hashDue(sb.ver, sb.ed.rope.length) ? OT.hash(sb.ed.rope) : undefined; }

  private async ackResend(client: Client, sb: SBuf, msg: EditRequest, ver: number, grant: SourceGrant): Promise<void> {
    const entry = sb.history.entries.get(ver)!, { base, seq, ops, undo } = msg;
    const conflict = () => new ProtoError('bad_edit', 'sequence already belongs to a different edit', { buf: sb.id, seq });
    if (base >= ver || undo?.g !== entry.undo?.g || undo?.of !== entry.undo?.of || undo?.re !== entry.undo?.re) throw conflict();
    if (base !== ver - 1 || !sameOps(ops, entry.ops)) {
      // A packet may use its initial coordinates or have been transformed during replay.
      // Compare at the boundary where the original actually sequenced, never at today's head.
      const before = await sb.history.text(ver - 1, sb.ver, sb.ed.rope);
      if (!sameOps(this.rebase(sb, ops, base, ver - 1, before), entry.ops)) throw conflict();
    }
    if (entry.pending) { try { await entry.pending; } catch { /* rolled back */ } }
    sb.owner.checkGrant(sb, grant);
    if (sb.history.entries.get(ver) !== entry) {
      sb.checkJournal();
      throw new ProtoError('stale_base', 'the original batch is no longer available', { buf: sb.id, seq });
    }
    client.send({ t: 'ack', buf: sb.id, seq, ver });
  }

  /* One `edit` from CLIENT (R7.11, R7.15). Resolves after the ack is queued. */
  async edit(client: Client, sb: SBuf, msg: EditRequest, wireBytes?: number): Promise<void> {
    const { base, seq, ops, undo } = msg;
    const grant = sb.owner.sourceGrant(client, sb);
    if (sb.hold) {
      await this.waitHeld(sb, client, wireBytes ?? Buffer.byteLength(encode({ t: 'edit', buf: sb.id, ...msg })));
      sb.owner.checkGrant(sb, grant);
    }
    const knownVer = sb.seqIndex.get(client.cid!)?.get(seq);
    if (knownVer !== undefined) return this.ackResend(client, sb, msg, knownVer, grant);
    const applied = this.rebase(sb, ops, base);
    const entry = this.applySourceBatch(sb, applied, client.by(), { cid: client.cid, seq, undo }, grant);
    await this.commit(sb, entry, client);
  }

  /* A checked physical-source write, never OT. A hold releases only after sequencing its own
     edits; a tentative head is not a valid precondition until its journal promise settles. */
  async guardedEdit(client: Client, msg: GuardedEditMsg, wireBytes = Buffer.byteLength(encode(msg))): Promise<number> {
    if (!client.guardedEdits)
      throw new ProtoError('bad_request', 'guarded-edit requires an editor frame that negotiated it');
    const { buf, incarnation, base, rid, ops, undo } = msg;
    const { server } = client, buffers = server.buffers;
    const sb = buffers.byId.get(buf);
    if (!sb) throw unsubscribed(buf);
    const grant = buffers.sourceGrant(client, sb);
    const n = Number(rid);
    if (!Number.isSafeInteger(n) || n < 1 || String(n) !== rid)
      throw new ProtoError('bad_request', 'guarded-edit rid must be a positive decimal safe integer');
    const writer = client.cid!, key = `${writer}:${rid}`;
    let admitted = false;
    for (;;) {
      if (server.stopping) throw new ProtoError('shutting_down', 'edwind is stopping');
      buffers.checkGrant(sb, grant);
      if (sb.id !== buf) throw unsubscribed(buf);
      if (sb.incarnation !== incarnation) throw new ProtoError('stale_base', 'source incarnation changed');
      let cache = this.guardedResults.get(sb);
      if (!cache) this.guardedResults.set(sb, cache = { recent: new Map(), writers: new Map() });
      let clock = cache.writers.get(writer);
      if (!clock) cache.writers.set(writer, clock = { seen: 0 });
      const known = clock.last?.rid === n ? clock.last : cache.recent.get(key);
      if (!known && (n < clock.seen || n === clock.seen && !admitted)) {
        buffers.checkSourceWrite(sb, grant, undefined, 'guarded'); // report quarantine or lost permission first
        throw new ProtoError('stale_base', 'guarded-edit rid was already seen and has no retained receipt');
      }
      if (!known) { clock.seen = n; admitted = true; } // consume the ID even on refusal or cancellation
      if (wireBytes > CLIENT_QUEUE_CAP) throw new ProtoError('too_large', 'guarded edit exceeds the encoded byte budget');
      if (known) {
        if (known.fingerprint !== guardedFingerprint(msg))
          throw new ProtoError('bad_request', 'guarded-edit rid was already used for a different edit');
        return known.ver;
      }
      if (sb.hold) { await this.waitHeld(sb, client, wireBytes); continue; }
      // Exact-base work cannot use a tentative head. Do not retain another
      // unaccounted queue of command payloads behind the journal promise.
      if (sb.history.entries.get(sb.ver)?.pending)
        throw new ProtoError('stale_base', 'the source has an unacknowledged change');
      const by = client.by();
      if (base === sb.ver) this.checkEditPolicy(sb, ops, by);
      if (sb.hold || sb.history.entries.get(sb.ver)?.pending)
        throw new ProtoError('stale_base', 'source changed while checking the guarded batch');
      if (base !== sb.ver) throw new ProtoError('stale_base', `expected source version ${base}, found ${sb.ver}`);
      buffers.checkSourceWrite(sb, grant, ops, 'guarded');
      if (!sb.journal) throw new ProtoError('read_only', 'the source is not journaled');
      if (!ops.some(([, del, ins]) => del || ins)) throw new ProtoError('bad_edit', 'guarded-edit needs a text change');
      const entry = this.prepareBatch(sb, ops, by, { cid: client.cid, undo, guarded: true });
      this.checkPublication(sb, entry);
      const fingerprint = guardedFingerprint(msg);
      // Do not expose a tentative rope to a thread, snapshot, or later writer. The exact checked
      // ops are journaled and applied in one turn, with no modifying hooks and no rollback needed.
      try { sb.journal.appendSynced(batchLine(entry)); }
      catch (e) { throw this.journalFailure(sb, entry, e); }
      this.applyPreparedBatch(sb, entry, false);
      const receipt = { rid: n, fingerprint, ver: entry.ver };
      clock.last = receipt; // Keep the latest accepted receipt through eviction and later refusals.
      cache.recent.set(key, receipt);
      if (cache.recent.size > GUARDED_RESULTS) cache.recent.delete(cache.recent.keys().next().value!);
      this.finishCommit(sb, entry, null, sb.clients, this.hashIf(sb));
      return entry.ver;
    }
  }

  /* Undo ENTRY, the newest batch of SB, in place: the inverse ops applied as the server, the history entry and
     its (cid, seq) forgotten, the version stepped back. Nothing has been sent about it yet. */
  rollback(sb: SBuf, entry: HistEntry): void {
    const Ed = this.Ed;
    if (sb.history.entries.get(sb.ver) !== entry) throw new Error('rollback of a batch that is not the newest');
    const inverse = OT.invert(entry.ops);
    Ed.installSequencedOps(sb.ed, inverse, 'server');
    sb.history.rollback(entry); sb.ver--;
    if (entry.cid !== null && entry.seq !== null) { const m = sb.seqIndex.get(entry.cid); if (m) { m.delete(entry.seq); if (!m.size) sb.seqIndex.delete(entry.cid); } }
    if (entry.anchorsBefore) { sb.anchors = entry.anchorsBefore; sb.anchorsDirty = false; delete entry.anchorsBefore; }
    sb.touched();
    Ed.notifySequencedOps(sb.ed, inverse, 'server');
  }

  /* Roll back ENTRY and every newer batch of SB, newest first. The batches of one failed group commit reject
     in order, so the first continuation undoes the whole group and the later ones find theirs gone (false).
     Any batch newer than a failed one is unjournaled too: the journal refuses appends after a failure. */
  rollbackThrough(sb: SBuf, entry: HistEntry): boolean {
    const entries = sb.history.entries;
    if (entries.get(entry.ver) !== entry) return false;
    while (sb.ver >= entry.ver) this.rollback(sb, entries.get(sb.ver)!);
    return true;
  }

  /* What SB becomes after its journal refused a line, ENTRY's or an anchor's, and the error to answer with. */
  journalFailure(sb: SBuf, entry: HistEntry | null, e: NodeJS.ErrnoException): ProtoError {
    const error = e.code || e.message;
    this.log.error('journal', { buf: sb.id, error });
    const reason = e instanceof JournalRecovery ? e.message : `journal write failed: ${error}`;
    if (e instanceof JournalRecovery) sb.quarantine(e);
    else {
      if (!sb.readOnly) sb.owner.recoverJournal(sb);
      sb.setReadOnly(reason);
    }
    return new ProtoError(e instanceof JournalRecovery ? 'recovery_required' : 'read_only', reason,
      !entry || entry.guarded ? { buf: sb.id } : { buf: sb.id, seq: entry.seq });
  }

  /* Journal ENTRY, wait for the sync, then ack SENDER (if any) and send edits to the others. */
  async commit(sb: SBuf, entry: HistEntry, sender: Client | null, explicitSave?: true): Promise<void> {
    const h = this.hashIf(sb);
    const recipients = entry.recipients!; delete entry.recipients;
    if (sb.journal) {
      try {
        const line = batchLine(entry);
        if (explicitSave) line.explicitSave = true;
        entry.pending = sb.journal.append(line); await entry.pending; delete entry.pending;
      }
      catch (e) {
        delete entry.pending;
        /* Restore the last proved in-memory prefix. An uncertain on-disk suffix is quarantined. */
        this.rollbackThrough(sb, entry);
        throw this.journalFailure(sb, entry, e);
      }
    }
    if (explicitSave) sb.lastGuardedSaveVersion = Math.max(sb.lastGuardedSaveVersion, entry.ver);
    this.finishCommit(sb, entry, sender, recipients, h);
  }

  private finishCommit(sb: SBuf, entry: HistEntry, sender: Client | null, recipients: Iterable<Client>, h: number | undefined): void {
    if (entry.ver === sb.ver) this.trim(sb);
    if (sb.journal?.needsCompaction()) sb.owner.compactSoon(sb);
    delete entry.anchorsBefore;
    if (entry.guarded) { sb.lastGuardedSaveVersion = entry.ver; sb.touched(); }
    if (sender) sender.send(h === undefined ? { t: 'ack', buf: sb.id, seq: entry.seq, ver: entry.ver } : { t: 'ack', buf: sb.id, seq: entry.seq, ver: entry.ver, h });
    const edits = this.editsMessage(sb, entry, h);
    for (const c of recipients) if (c !== sender) c.sendBulkish(edits);
    if (entry.guarded) this.Ed.notifySequencedOps(sb.ed, entry.ops, originOf(entry.by));
    sb.owner.afterBatch(sb, entry);
  }

  private editsMessage(sb: SBuf, entry: HistEntry, h: number | undefined): EditsMsg {
    const msg: EditsMsg = { t: 'edits', buf: sb.id, ver: entry.ver, ops: entry.ops, by: entry.by };
    // The group of work the daemon did for this frame, and which edit of another writer undoes which: an undo that
    // brings a frame's text back must not count as text it never wrote.
    if (entry.undo) msg.undo = entry.undo;
    if (entry.guarded) msg.guarded = true;
    if (h !== undefined) msg.h = h;
    return msg;
  }

  /* Include the actual attribution and undo envelope, not just the splice text.
     Near a hash boundary, only compute the post-edit hash if its decimal width
     decides whether this frame fits. Nothing has been journaled at this point. */
  private checkPublication(sb: SBuf, entry: HistEntry): void {
    const room = CLIENT_QUEUE_CAP - Buffer.byteLength(encode(this.editsMessage(sb, entry, undefined)));
    if (room >= 15) return; // ',"h":' + at most 10 digits for uint32
    if (room >= 0 && (!hashDue(entry.ver, entry.len + OT.delta(entry.ops)) ||
        room >= 6 && room >= 5 + String(OT.hash(OT.apply(sb.ed.rope, entry.ops))).length)) return;
    throw new ProtoError('too_large', 'sequenced edit exceeds the encoded byte budget');
  }

  /* Replay client edits as acknowledgments and server-made batches as edits, even to their author. */
  *replayMessages(client: Client, sb: SBuf, since: number): Generator<AckMsg | EditsMsg> {
    for (let ver = since + 1; ver <= sb.ver; ver++) {
      const b = sb.history.entries.get(ver)!;
      const h = b.ver === sb.ver && hashDue(b.ver, sb.ed.rope.length) ? OT.hash(sb.ed.rope) : undefined;
      if (b.seq !== null && b.cid === client.cid) yield { t: 'ack', buf: sb.id, seq: b.seq, ver: b.ver, h };
      else yield this.editsMessage(sb, b, h);
    }
  }

  /* The ops that undo GROUP ({cid, g}) of SB through its retained history (R6.19): {ops, partial}, or
     null when the group is not, or not whole, in the retained history. */
  undoOps(sb: SBuf, group: UndoGroup): { ops: Op[]; partial: boolean } | null {
    if (group.cid !== null && sb.cut.get(group.cid) === group.g) return null;
    let first: number | undefined;
    for (const b of sb.history.entries.values()) {
      if (b.cid === group.cid && b.undo?.g === group.g) { first = b.ver; break; }
    }
    if (first === undefined) return null;
    const history = [];
    for (let ver = first; ver <= sb.ver; ver++) {
      const b = sb.history.entries.get(ver)!;
      history.push({ ver, ops: b.ops, cid: b.cid, undo: b.undo || { g: 'v' + ver } });
    }
    const r = OT.undoOps(group, history, sb.ed.rope.toString());
    return { ops: OT.toOps(r.op, sb.ed.rope), partial: r.partial };
  }
}
