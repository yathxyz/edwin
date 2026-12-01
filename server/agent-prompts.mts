// Attached draft buffers keep edwind's writer-lock, journal, and file authority.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomId, type IndexEntry } from './journal.mts';
import { sha256, diskState } from './files.mts';
import { lexicalPath, type SBuf } from './buffers.mts';
import { canonicalFilePath } from './paths.mts';
import { installAgentPrompts, type AgentPromptHost } from './agent-prompt-owner.mts';
import type { Server } from './main.mts';
import type { AgentBackend } from './agent-sessions.mts';
import type { CallResult } from './proto.mts';

// A process without the prompt writer lock must not open or heal the writer's draft journals.
export function isPromptDraft(dir: string, e: Pick<IndexEntry, 'id' | 'file'>): boolean {
  const key = /^name:\*Agent Prompt: ([A-Za-z0-9_-]+)\*$/.exec(e.id)?.[1];
  return !!key && e.file === path.join(dir, `${key}.md`);
}

export async function installPrompts(server: Server, backend: AgentBackend): Promise<{ stop(): Promise<void> }> {
  const { buffers } = server, auth = server.auth.agent!, store = auth.promptStore;
  if (!store) throw new Error('Agent prompt store is not locked');
  const owned = new Map<SBuf, (text: string, receipt?: boolean) => void>();
  const persist = (sb: SBuf, receipt = false) => owned.get(sb)?.(sb.text, receipt);
  async function snapshot<T>(sb: SBuf, commit: (text: string) => T, stopping = false): Promise<T> {
    if (buffers.seq.flushHold) buffers.seq.flushHold(sb);
    if (sb.journal) await sb.journal.drain();
    if (!stopping && sb.readOnly) throw new Error(String(sb.readOnly));
    return commit(sb.text);
  }
  const host: AgentPromptHost = {
    store: {
      entries: () => store.entries(),
      read(file) {
        try { return store.read(file); }
        catch (e) { if (e.code !== 'ENOENT') throw e; }
      },
      write(file, body) {
        const stat = store.write(file, body);
        if (!file.endsWith('.md')) return;
        const sb = buffers.live(`name:*Agent Prompt: ${file.slice(0, -3)}*`);
        if (!sb || !owned.has(sb)) return;
        sb.savedText = body; sb.savedHash = sha256(body); sb.savedVer = sb.ver; sb.disk = diskState(stat);
      },
      writeReceipt: (file, data) => { store.writeReceipt(file, data); }
    },
    define(name, fn) {
      server.defineCommand(name, async (_client, args, _ctx, buf): Promise<CallResult> => {
        try { return { value: await fn(args, buf) }; }
        catch (e) { return { error: { condition: 'agent-prompt-error', report: backend.cleanDiagnostic(String(e.message || e)), restarts: [], backtrace: [] } }; }
      });
    },
    remove: name => { server.commands.delete(name); },
    randomId, hash: sha256,
    warn: error => server.log.warn('agent-prompt', { error }),
    hasDraft: id => !!buffers.live(id),
    openDraft(id, name, text, metadata, save) {
      const live = buffers.live(id);
      if (live && owned.has(live)) return;
      if (!live && text === undefined) throw new Error('Agent prompt draft is no longer available');
      const sb = live ?? buffers.create({ id, jid: randomId(), name, file: path.join(store.dir, `${name.slice('*Agent Prompt: '.length, -1)}.md`), text: text! });
      server.Ed.switchMajorMode(sb.ed, 'markdown-mode');
      owned.set(sb, save);
      sb.replayMeta = true;
      const original = sb.meta.bind(sb);
      sb.meta = () => { const m = original(); m.locals = { ...m.locals, agentPrompt: metadata() }; return m; };
      if (live) persist(sb); // Adopt the journal's recovered text before any further mutation.
      else { buffers.startJournal(sb); buffers.index.write(); }
    },
    snapshot(id, commit, stopping) {
      const sb = buffers.live(id);
      if (!sb) throw new Error('Agent prompt draft is no longer available');
      return snapshot(sb, commit, stopping);
    },
    updateMeta(id) { const sb = buffers.live(id); if (sb) buffers.sendMeta(sb); },
    validateUri(uri) { new URL(uri); },
    attachment(name, { embed, mimeType }, requestBodyLimit) {
      if (!embed) {
        // This URI is interpreted on the agent's host; never stat/read an agent-side path here.
        if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(name) && !name.startsWith('/')) throw new Error('An agent file link needs an absolute path or URI');
        const uri = name.startsWith('/') ? pathToFileURL(name).href : new URL(name).href;
        return { type: 'resource_link', uri, name: path.basename(name), mimeType };
      }
      const absolute = lexicalPath(auth, name), real = canonicalFilePath(absolute);
      auth.checkRead(absolute); auth.checkRead(real);
      // Reject non-files before opening so an embedded FIFO cannot block the daemon.
      const entry = fs.statSync(real, { throwIfNoEntry: false });
      if (entry && !entry.isFile()) throw new Error('Not a regular file');
      return auth.withRead(real, fd => {
        const st = fs.fstatSync(fd);
        if (!st.isFile()) throw new Error('Not a regular file');
        const isText = mimeType.startsWith('text/') || /(?:json|xml|javascript|yaml)/.test(mimeType);
        const limit = isText ? requestBodyLimit : 3 * Math.floor(requestBodyLimit / 4);
        if (st.size > limit) throw new Error('Embedded file exceeds the agent request body limit');
        // Read only the checked descriptor and never chase a growing file beyond its original size.
        const data = Buffer.allocUnsafe(st.size + 1);
        let bytes = 0;
        while (bytes < data.length) {
          const n = fs.readSync(fd, data, bytes, data.length - bytes, bytes);
          if (!n) break;
          bytes += n;
        }
        if (bytes !== st.size) throw new Error('Embedded file changed size while reading');
        const uri = pathToFileURL(real).href;
        const decoded = isText ? globalThis.EdFileCodec.decode(data.subarray(0, bytes)) : null;
        if (decoded?.binary) throw new Error('Binary attachment needs a non-text MIME type');
        return { type: 'resource', resource: { uri, mimeType, ...(decoded ? { text: decoded.text } : { blob: data.toString('base64', 0, bytes) }) } };
      });
    }
  };
  const engine = installAgentPrompts(host, backend, { steer: server.cfg.agentHub?.steer === true, requireIdempotency: false, scope: server.cfg.agentHub!.url });
  const offBatch = buffers.on('afterBatch', sb => {
    if (!owned.has(sb)) return;
    try { persist(sb); }
    catch (e) { sb.setReadOnly('Agent prompt persistence failed; draft journal retained'); server.log.error('agent-prompt', { error: backend.cleanDiagnostic(String(e.message || e)) }); }
  });
  const previousBeforeKill = buffers.hooks.beforeKill;
  const beforeKill = (sb: SBuf) => { previousBeforeKill?.(sb); persist(sb, true); };
  buffers.hooks.beforeKill = beforeKill;
  const offKill = buffers.on('killed', sb => { owned.delete(sb); });
  // Only owned drafts bypass general write authority; stateDir is never a writable root.
  const save = buffers.save;
  const saveOwned: typeof save = async function (sb) {
    const write = owned.get(sb);
    if (!write) return save.call(buffers, sb);
    await snapshot(sb, write); buffers.sendMeta(sb); buffers.emit('saved', sb);
    return { buf: sb.id, ver: sb.ver, saved: true };
  };
  buffers.save = saveOwned;
  return { async stop() {
    try { await engine.stop(); }
    finally {
      offBatch(); offKill(); if (buffers.save === saveOwned) buffers.save = save;
      if (buffers.hooks.beforeKill === beforeKill) buffers.hooks.beforeKill = previousBeforeKill;
    }
  } };
}
