// Read-only navigation over the same retained, journal-backed batches used for OT.
import { setImmediate as nextTurn } from 'node:timers/promises';
import { CLIENT_QUEUE_CAP, MAX_LINE, ProtoError, isObj } from './proto.mts';
import { diffOps } from '../src/disk-merge.mts';
import { RetainedHistory } from '../src/retained-history.mts';
import type { HistoryStamp as RetainedStamp } from '../src/retained-history.mts';
import type { By } from './proto.mts';
import type { HistEntry, SBuf } from './buffers.mts';
import type { Client } from './session.mts';

export type HistoryStamp = RetainedStamp<By>;
const stale = () => new ProtoError('stale_base', 'The buffer changed since the history preview; inspect it again before restoring');

export class BufferHistory extends RetainedHistory<By, HistEntry> {
  constructor() {
    super(() => new ProtoError('stale_base', 'That version is no longer in the retained buffer history'), nextTurn);
  }
}

function optionalInt(value: unknown, key: string, signed = false): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || (!signed && value < 0)) {
    throw new ProtoError('bad_request', `${key} must be ${signed ? 'an integer' : 'a non-negative integer'}`);
  }
  return value;
}

export async function bufferHistory(client: Client, sb: SBuf, request: unknown, signal?: AbortSignal): Promise<unknown> {
  if (!isObj(request) || (request.action !== 'inspect' && request.action !== 'restore')) {
    throw new ProtoError('bad_request', 'buffer-history requires an inspect or restore request');
  }
  const version = optionalInt(request.version, 'version');
  const restore = request.action === 'restore';
  const offset = restore ? undefined : optionalInt(request.offset, 'offset', true);
  const time = restore ? undefined : optionalInt(request.time, 'time', true);
  if (restore) {
    if (version === undefined || optionalInt(request.latest, 'latest') === undefined || typeof request.incarnation !== 'string') {
      throw new ProtoError('bad_request', 'restore requires version, latest and incarnation');
    }
  }
  if (!sb.journal || !sb.history.available) throw new ProtoError('bad_request', 'This buffer has no retained journal history');
  const { owner, history } = sb;
  const grant = restore ? owner.sourceGrant(client, sb) : undefined;
  owner.checkHistoryWrite(sb);
  const { seq } = owner;
  const ensureLive = () => {
    signal?.throwIfAborted();
    if (owner.byJid.get(sb.jid) !== sb) throw restore ? stale() : new ProtoError('no_buffer', 'The buffer no longer exists');
  };
  // An uncommitted version can disappear on a write failure. Do not hand it out as a cursor or
  // let a restore race it. A thread may also have unsequenced edits in the live rope while held.
  signal?.throwIfAborted();
  for (let pending; sb.hold || (pending = history.entries.get(sb.ver)?.pending);) {
    if (sb.hold) await seq.waitHeld(sb, client, 0, signal);
    else {
      // The write belongs to its writer: detach this read, never cancel the commit.
      const wake = signal ? Promise.withResolvers<void>() : undefined;
      const stop = () => wake!.resolve();
      signal?.addEventListener('abort', stop, { once: true });
      try { await (wake ? Promise.race([pending, wake.promise]) : pending); }
      catch { /* The sequencer rolled the group back. */ }
      finally { signal?.removeEventListener('abort', stop); }
    }
    ensureLive();
  }
  const latest = sb.ver, oldest = history.oldest.ver, incarnation = sb.jid;
  if (restore && (request.latest !== latest || request.incarnation !== incarnation)) throw stale();

  let selected: number;
  if (restore) selected = version!;
  else if (time === undefined) selected = Math.max(oldest, Math.min(latest, (version ?? latest) + (offset ?? 0)));
  else selected = history.atTime(time, latest);
  const stamp = history.stamp(selected);
  const text = await history.text(selected, latest, sb.ed.rope, ensureLive);
  ensureLive();
  owner.checkHistoryWrite(sb);
  if (!restore) {
    const value = { version: selected, latest, oldest, ...stamp, text, incarnation };
    // The call codec sends one NDJSON result, unlike the chunked ordinary buffer snapshot.
    if (text.length * 6 + JSON.stringify(stamp.by).length * 3 > MAX_LINE - 1024 &&
        Buffer.byteLength(JSON.stringify(value)) > MAX_LINE - 1024) {
      throw new ProtoError('too_large', 'This version is too large for a single history reply');
    }
    return value;
  }

  // No await between this last guard and applying the batch: disk, thread and client edits all
  // advance the same version. A hold during reconstruction might not have advanced it yet.
  if (sb.ver !== latest || sb.hold) throw stale();
  const by = client.by(), ops = diffOps(sb.text, text);
  const undo = { g: `history-restore-${latest + 1}` };
  if (JSON.stringify({ t: 'edits', buf: sb.id, ver: latest + 1, by, ops, undo }).length > CLIENT_QUEUE_CAP - 32) {
    throw new ProtoError('too_large', 'The restore diff is too large for a single edits batch');
  }
  signal?.throwIfAborted(); // After applying the batch, finish the journal write and return its real outcome.
  const entry = seq.applySourceBatch(sb, ops, by, { cid: client.cid, undo }, grant);
  await seq.commit(sb, entry, null);
  return { version: entry.ver };
}
