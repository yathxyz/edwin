// edwind supplies its frame protocol, journal and optional daemon integrations.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { installAi as installOwner } from './ai.mts';
import type { AiOwner } from './ai-owner.mts';
import { installAiExternal } from './ai-external.mts';
import { installAcpPipe } from './ai-acp-pipe.mts';
import { planAiMemory } from './brain.mts';
import { canonicalFilePath, under } from './paths.mts';
import { isLoopback } from './models.mts';
import type { Models } from './models.mts';
import type { Server } from './main.mts';
import type { Client } from './session.mts';
import type { Thread } from './threads.mts';

const BATCH_CHARS = 64 * 1024;

export function installAi(server: Server, models: Models) {
  const { Ed, L, threads, auth, buffers } = server;
  const owner: AiOwner = {
    Ed, L, log: server.log,
    randomUUID, sha256: text => createHash('sha256').update(text).digest('hex'), isLoopback,
    recipient(endpoint) {
      try {
        const url = new URL(endpoint);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
        url.username = url.password = url.search = url.hash = '';
        return url.href;
      } catch { return null; }
    },
    threads: {
      get current() { return threads.current; },
      spawn(body, { client, ...opts }) {
        const caller = client as Client | undefined;
        return threads.spawn(body, { ...opts, client: caller, deadlineMs: caller ? threads.deadlineFor(caller) : undefined });
      },
      askReview: (thread, kind, prompt, preview, launch) => threads.askG(thread as Thread, kind, prompt, launch, undefined, preview),
    },
    files: {
      config: server.cfg.configFile,
      absolute: path.isAbsolute, resolve: path.resolve, canonical: canonicalFilePath,
      relative: (file, root) => under(file, root) ? path.relative(root, file) || null : null,
      protected: file => auth.inRefused(file) || auth.inState(file),
      checkNamed: file => { auth.agent?.checkNamed(file); },
      identity(input, directory) {
        if (!path.isAbsolute(input)) return null;
        try {
          const file = canonicalFilePath(input), st = fs.statSync(file, { bigint: true });
          return (directory ? st.isDirectory() : st.isFile()) ? { file, key: `${st.dev}:${st.ino}` } : null;
        } catch { return null; }
      },
    },
    buffers: {
      ofEd: b => buffers.ofEd(b), live: id => buffers.live(id),
      createChat(id, name, text) {
        const sb = buffers.create({ id, jid: randomUUID(), name, file: null, text, special: true });
        sb.ed.mode = 'special-mode';
        const meta = sb.meta.bind(sb);
        sb.meta = () => ({ ...meta(), modified: false });
        sb.setReadOnly('AI chat is a view of the session log');
        return sb.ed;
      },
      editChat(b, start, remove, text) {
        const sb = buffers.ofEd(b);
        if (!sb) return;
        const report = () => server.log.warn('ai', { event: 'chat view could not be refreshed' });
        for (let at = 0; at < remove;) {
          const count = Math.min(remove - at, BATCH_CHARS);
          const entry = buffers.seq.applyBatch(sb, [[start, b.rope.slice(start, start + count), '']], { kind: 'server', thread: 'AI chat' });
          void buffers.seq.commit(sb, entry, null).catch(report);
          at += count;
        }
        for (let at = 0; at < text.length;) {
          let end = Math.min(text.length, at + BATCH_CHARS);
          if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
          const entry = buffers.seq.applyBatch(sb, [[start + at, '', text.slice(at, end)]], { kind: 'server', thread: 'AI chat' });
          void buffers.seq.commit(sb, entry, null).catch(report);
          at = end;
        }
        b.modified = false;
      },
      mayExport: (client, b) => { const sb = buffers.ofEd(b); return !!sb && client.buffers.has(sb); },
      onKilled: fn => buffers.on('killed', sb => fn(sb.ed)),
      flush: b => { const sb = buffers.ofEd(b); return sb ? threads.flush(sb) : null; },
    },
    defineCommand: (name, fn) => server.defineCommand(name, fn),
    onMessage: (name, fn) => server.onMessage(name, fn),
    onDisconnect: fn => server.onDisconnect(fn),
    conditionOf: e => server.conditionOf(e),
    brainMemory: {
      plan: planAiMemory,
      cancellation() {
        const ctl = new AbortController();
        return { signal: ctl.signal, abort: () => ctl.abort() };
      },
    },
    installExternal: api => installAiExternal(owner, api, external),
  };
  const external = installAcpPipe(server);
  server.aiBoundary = installOwner(owner, models);
}
