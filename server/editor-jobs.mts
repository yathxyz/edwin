/// <reference path="../src/jobs.d.ts" />
import type { Server } from './main.mts';
import type { Client } from './session.mts';
import { ProtoError } from './proto.mts';

const unsubscribers = new WeakMap<Server, () => void>();
const WIRE_LIMIT = 128;
const eligible = (c: Client) => c.kind === 'frame' && c.caps.editorJobs === true && !c.closed;

export async function install(server: Server) {
  const jobs: EdJobs = server.Ed.jobs;
  type Subscription = { running: readonly EdJob<unknown>[]; key: string };
  const clients = new Map<Client, Subscription>();
  let timer: NodeJS.Timeout | undefined;
  function snapshot() {
    // Active jobs are listed oldest first. New work cannot evict an announced active.
    const visible = jobs.list().slice(0, WIRE_LIMIT), now = performance.now();
    const idOf = new Map([...server.buffers.byId.values()].map(sb => [sb.ed, sb]));
    function rowOf(job: EdJob<unknown>): EdJobWire {
      const b = job.owner && typeof job.owner !== 'string' ? idOf.get(job.owner) : undefined;
      const p = job.state === 'running' ? job.placeholder : undefined;
      const target = p && idOf.get(p.buffer), pos = p?.position();
      return {
        id: job.id, name: job.name.slice(0, 256), state: job.state, kind: job.kind, progress: job.progress,
        foreground: job.foreground,
        elapsed: (job.finishedAt ?? now) - job.startedAt,
        owner: b ? { buffer: b.id, name: b.name.slice(0, 256) } : typeof job.owner === 'string' ? job.owner.slice(0, 512) : null,
        error: job.state === 'failed' && job.error ? String(job.error instanceof Error ? job.error.message : job.error).slice(0, 1024) : undefined,
        placeholder: target && pos !== undefined && Number.isSafeInteger(pos) ? { buffer: target.id, ver: target.ver, pos } : undefined,
      };
    }
    const present = new Set<EdJob<unknown>>(), running: EdJob<unknown>[] = [];
    const rows = visible.map(job => {
      present.add(job);
      if (job.state === 'running') running.push(job);
      return rowOf(job);
    });
    const subscription = { running, key: JSON.stringify(rows.map(({ elapsed, ...row }) => row)) };
    return { rows, rowOf, present, subscription };
  }
  function send(c: Client, next: ReturnType<typeof snapshot>, last?: Subscription) {
    let retired: EdJobWire[] | undefined;
    // A job can finish and fall out of history (or the wire cap) between flushes.
    // Keep its object until each frame that saw it running gets its actual verdict.
    for (const job of last?.running ?? []) {
      if (job.state !== 'running' && !next.present.has(job)) (retired ??= []).push(next.rowOf(job));
    }
    if (last?.key === next.subscription.key && !retired) return;
    c.sendBulkish({ t: 'editor-jobs', rows: next.rows, retired });
    clients.set(c, next.subscription);
  }
  function flush() {
    timer = undefined;
    if (!clients.size) return;
    const next = snapshot();
    for (const [c, last] of clients) send(c, next, last);
  }
  const stop = jobs.subscribe(() => {
    if (clients.size && !timer) timer = setTimeout(flush, 125);
  });
  unsubscribers.set(server, () => { stop(); clearTimeout(timer); clients.clear(); });
  server.onDisconnect(c => { clients.delete(c); if (!clients.size) { clearTimeout(timer); timer = undefined; } });
  server.onMessage('editor-jobs-subscribe', c => {
    if (!eligible(c)) return;
    if (!clients.has(c)) send(c, snapshot());
  });
  for (const action of ['cancel', 'output'] as const) server.defineCommand(`editor-job-${action}`, (c, args) => {
    if (!eligible(c) || !Number.isSafeInteger(args[0])) throw new ProtoError('bad_request', 'Invalid editor job request');
    const job = jobs.list().find(j => j.id === args[0]);
    if (!job) throw new ProtoError('bad_request', 'Editor job is no longer in the list');
    if (action === 'cancel') { job.cancel(); return { value: true }; }
    return { value: job.output || (typeof job.result === 'string' ? job.result : '') };
  });
}

export async function shutdown(server: Server) { unsubscribers.get(server)?.(); }
