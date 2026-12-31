// edwind supplies its frame protocol, journal and optional daemon integrations.
import fs from 'node:fs';
import path from 'node:path';
import { installAi as installOwner } from './ai.mts';
import type { AiOwner } from './ai-owner.mts';
import { planAiMemory } from './brain.mts';
import { canonicalFilePath, expandHome, under } from './paths.mts';
import type { Models } from './models.mts';
import type { Server } from './main.mts';
import type { Client } from './session.mts';

export function installAi(server: Server, models: Models) {
  const { Ed, L, threads, auth, buffers } = server;
  const owner: AiOwner = {
    Ed, L, log: server.log,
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
    },
    files: {
      config: server.cfg.configFile,
      absolute: path.isAbsolute, resolve: file => path.resolve(expandHome(file)),
      read(file, limit) {
        const st = fs.statSync(file);
        return st.isFile() && st.size <= limit ? new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file)) : null;
      },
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
    buffers: { ofEd: b => buffers.ofEd(b), live: id => buffers.live(id) },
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
  };
  installOwner(owner, models);
}
