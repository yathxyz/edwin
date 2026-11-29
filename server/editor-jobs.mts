/// <reference path="../src/jobs.d.ts" />
import type { Server } from './main.mts';
import type { Client } from './session.mts';
import { ProtoError } from './proto.mts';

const unsubscribers = new WeakMap<Server, () => void>();
const eligible = (c: Client) => c.kind === 'frame' && c.caps.editorJobs === true && !c.closed;

export async function install(server: Server) {
  const jobs: EdJobs = server.Ed.jobs;
  const clients = new Set<Client>();
  let timer: NodeJS.Timeout | undefined, previous = '';
  function snapshot(): EdJobWire[] {
    const visible = jobs.list().slice(0, 128), now = performance.now();
    const idOf = new Map([...server.buffers.byId.values()].map(sb => [sb.ed, sb]));
    return visible.map(job => {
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
    });
  }
  function flush() {
    timer = undefined;
    if (!clients.size) return;
    const rows = snapshot();
    const key = JSON.stringify(rows.map(({ elapsed, ...row }) => row));
    if (key === previous) return;
    previous = key;
    for (const c of clients) c.send({ t: 'editor-jobs', rows });
  }
  const stop = jobs.subscribe(() => {
    if (clients.size && !timer) timer = setTimeout(flush, 125);
  });
  unsubscribers.set(server, () => { stop(); clearTimeout(timer); clients.clear(); });
  server.onDisconnect(c => { clients.delete(c); if (!clients.size) { clearTimeout(timer); timer = undefined; previous = ''; } });
  server.onMessage('editor-jobs-subscribe', c => {
    if (!eligible(c)) return;
    clients.add(c);
    c.send({ t: 'editor-jobs', rows: snapshot() });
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
