// Local frame adapter for the same hub session and prompt owners as edwind.
import { AgentSessionOwner, installAgentSessionCommands, validateAgentHub } from '../../server/agent-session-owner.mts';
import type { AgentHttp, AgentHubConfig } from '../../server/agent-session-owner.mts';
import { installAgentPrompts } from '../../server/agent-prompt-owner.mts';
import type { AgentPromptHost } from '../../server/agent-prompt-owner.mts';

const MAX_RECORD = 32 * 1024 * 1024;
const basename = /[/\\]([^/\\]*)$/;
const uriScheme = /^[a-z][a-z0-9+.-]*:/i;
const base64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function installStandaloneAgentHub(raw: unknown, stateDir: string | undefined, hostname: string | undefined,
  parseUrl: Parameters<typeof validateAgentHub>[1], http: (allowCleartext: boolean) => AgentHttp) {
  const { Ed, EdNativeHost: H, __n: N } = globalThis;
  const absolute = (file: string) => N.windows() ? /^(?:[a-z]:[/\\]|[/\\]{2}[^/\\])/i.test(file) : file.startsWith('/');
  let config: AgentHubConfig;
  if (raw && typeof raw === 'object' && 'tokenFile' in raw && typeof raw.tokenFile === 'string' && absolute(raw.tokenFile)) {
    H.protectAgentCredential(raw.tokenFile);
  }
  if (raw === undefined) { Ed.installAgentSessions(true); return; }
  try { config = validateAgentHub(raw, parseUrl, absolute); }
  catch { Ed.installAgentSessions(true); Ed.message('Invalid agentHub settings in edit.json'); return; }
  Ed.installAgentSessions(config.steer === true);

  const buffers = new Map<string, EdBuffer>();
  const listeners = new Set<(id: string) => void>();
  type DraftBuffer = { metadata(): Record<string, unknown>; flush(receipt?: boolean): void; timer?: ReturnType<typeof setTimeout> };
  const drafts = new Map<EdBuffer, DraftBuffer>();
  const commands = new Map<string, (args: unknown[], buf?: string) => unknown>();
  const { hooks } = Ed;
  function updateLocals(id: string, locals: Record<string, unknown>) {
    const b = buffers.get(id);
    if (!b) return;
    b.meta = { ...b.meta, locals };
    hooks.bufferMeta?.(b, locals, b.ver);
    Ed.scheduleRender();
  }
  function make(id: string, name: string) {
    // Allocate an owned buffer rather than adopting an unrelated buffer with the same display name.
    const b = Ed.getBufferCreate(String(globalThis.L.call('generate-new-buffer-name', [name])));
    b.id = id;
    buffers.set(id, b);
    return b;
  }
  const hub = new AgentSessionOwner({ config, http: http(config.allowCleartext === true),
    readCredential() {
      const bytes = N.readRegularFileBytes(config.tokenFile, 1024, true);
      if (!bytes) throw new Error('Agent hub credential unavailable');
      return N.decodeUtf8(bytes) ?? '';
    },
    hash: N.aiSha256, display: Ed.display,
    onKill(fn) { listeners.add(fn); return () => { listeners.delete(fn); }; },
    locals: id => buffers.get(id)?.meta?.locals,
    updateLocals,
    notify: (_level, text) => Ed.message(text),
    yieldTurn: () => new Promise(resolve => setTimeout(resolve, 0)),
    publish(view) {
      if (!view.valid()) throw new Error('Agent view was closed; reopen it');
      const id = 'name:' + view.name, b = buffers.get(id) ?? make(id, view.name);
      const patch = view.patch, old = b.meta?.locals?.agentSession as { head?: number; epoch?: number } | undefined;
      if (b.mode !== view.mode) Ed.switchMajorMode(b, view.mode);
      if (patch && old?.head === patch.previousHead && old?.epoch === patch.previousEpoch) {
        Ed.applyOps(b, [[patch.start, patch.remove, patch.text]], 'server');
      } else Ed.applyLineDiff(b, view.text, 'server');
      b.modified = false;
      b.readOnly = true;
      updateLocals(id, view.locals);
    },
  });
  const killed = hooks.bufferKilled;
  hooks.bufferKilled = b => {
    const id = String(b.id);
    if (buffers.get(id) === b) {
      const d = drafts.get(b);
      if (d) {
        try { d.flush(true); } catch { Ed.message('Could not retain agent prompt draft'); }
        drafts.delete(b);
      }
      buffers.delete(id);
      for (const fn of listeners) fn(id);
    }
    killed?.(b);
  };
  const define: AgentPromptHost['define'] = (name, fn) => { commands.set(name, fn); };
  installAgentSessionCommands(hub, (name, fn) => { commands.set(name, fn); }, async (s, location) => {
    if (!hostname || s.host !== hostname) throw new Error('Tool file is on a different host; open it there');
    if (typeof location.path !== 'string' || typeof s.cwd !== 'string' || !absolute(s.cwd)) throw new Error('Tool has no local file location');
    const file = H.truename(absolute(location.path) ? location.path : H.join(s.cwd, location.path));
    if (N.lstat(file)?.kind !== 'file' || H.isAgentCredential(file)) throw new Error('Tool location is not a readable local file');
    const found = await Ed.openLocalFile(file, false);
    if (!(found instanceof Ed.Buffer)) throw new Error('Tool file could not be opened');
    return String(found.id);
  });

  let storeUnavailable = false;
  hooks.localAgentSessions = {
    async call(cmd, args) {
      try {
        const run = commands.get(cmd);
        if (!run) throw new Error(storeUnavailable && (cmd.startsWith('agent-prompt-') || cmd === 'agent-session-prompt' || cmd === 'agent-session-recall')
          ? 'Agent prompt store unavailable; close another writer or check the Edwin state directory'
          : 'Agent hub command is unavailable for this configuration');
        return hub.clean(await run(args, String(Ed.E.current.id)));
      } catch (e) {
        throw new Error(hub.cleanDiagnostic(e instanceof Error ? e.message : 'Agent hub operation failed'));
      }
    },
    open(id) {
      const b = buffers.get(id) ?? Ed.E.buffers.find(b => String(b.id) === id);
      if (!b) throw new Error('Agent buffer was closed; reopen it');
      return b;
    },
    origin: url => parseUrl(url.split('#', 1)[0])?.origin ?? null,
  };
  hub.start();

  let lock: number | null = null;
  try {
    const scope = config.url;
    if (stateDir !== undefined && !absolute(stateDir) && !stateDir.startsWith('~/')) throw new Error('Invalid stateDir');
    const base = H.resolve(stateDir ?? H.STATE_DIR);
    const dir = H.join(base, 'agent-hub-' + N.aiSha256(scope));
    N.mkdirs(dir);
    if (N.lstat(dir)?.kind !== 'dir' || !N.windows() && ((N.stat(dir)?.mode ?? 0o777) & 0o077) !== 0) {
      throw new Error('Agent prompt directory is not private');
    }
    lock = N.tryStateLock(H.join(dir, 'writer.lock'), true);
    if (lock === null) throw new Error('Agent prompt store is locked');
    const path = (file: string) => {
      if (!/^[\w-]+\.(?:json|md)$/.test(file)) throw new Error('Invalid agent prompt file');
      return H.join(dir, file);
    };
    const write = (file: string, data: string) => N.writePrivateState(path(file), data);
    const validateUri = (uri: string) => {
      if (!uriScheme.test(uri) || /[\s\u0000-\u001f\u007f]/u.test(uri)) throw new Error('Invalid resource URI');
    };
    const fileUri = (file: string) => {
      const pieces = file.split('/').map((part, i) => N.windows() && i === 0 && /^[a-z]:$/i.test(part) ? part : encodeURIComponent(part));
      return file.startsWith('//') && N.windows() ? 'file:' + pieces.join('/') : `file://${file.startsWith('/') ? '' : '/'}${pieces.join('/')}`;
    };
    installAgentPrompts({
      store: {
        entries: () => N.readDir(dir).map(([name]) => name),
        read(file) {
          const name = path(file), bytes = N.readRegularFileBytes(name, MAX_RECORD, true);
          if (bytes === null && N.pathAbsent(name)) return undefined;
          const data = bytes && N.decodeUtf8(bytes);
          if (data === null) throw new Error('Agent prompt file is unreadable');
          return data;
        },
        write, writeReceipt: write,
      },
      define, remove: name => { commands.delete(name); },
      randomId: () => crypto.randomUUID(), hash: N.aiSha256,
      warn: report => console.warn(hub.cleanDiagnostic(report)),
      hasDraft: id => buffers.has(id),
      openDraft(id, name, text, metadata, save) {
        if (buffers.has(id)) return;
        const b = make(id, name);
        b.text = text ?? '';
        Ed.switchMajorMode(b, 'markdown-mode');
        Ed.clearUndo(b); Ed.markSaved(b);
        const d: DraftBuffer = {
          metadata,
          flush(receipt) {
            if (d.timer !== undefined) { clearTimeout(d.timer); d.timer = undefined; }
            if (b.modified || receipt) { save(b.text, receipt); Ed.markSaved(b); }
          },
        };
        drafts.set(b, d);
        b.saveLocalBuffer = () => { d.flush(); Ed.message('Agent prompt draft saved'); };
        updateLocals(id, { agentPrompt: metadata() });
      },
      async snapshot(id, commit, stopping) {
        const b = buffers.get(id);
        if (!b || b.readOnly && !stopping) throw new Error('Agent prompt draft is not editable');
        const body = commit(b.text);
        const d = drafts.get(b)!;
        if (d.timer !== undefined) { clearTimeout(d.timer); d.timer = undefined; }
        Ed.markSaved(b);
        return body;
      },
      updateMeta(id) {
        const b = buffers.get(id), metadata = b && drafts.get(b)?.metadata;
        if (metadata) updateLocals(id, { agentPrompt: metadata() });
      },
      validateUri,
      attachment(file, { embed, mimeType }, requestBodyLimit) {
        if (!embed) {
          const uri = uriScheme.test(file) && !absolute(file) ? file : absolute(file) ? fileUri(N.windows() ? file.replace(/\\/g, '/') : file) : '';
          validateUri(uri);
          return { type: 'resource_link', uri, name: basename.exec(file)?.[1] ?? file, mimeType };
        }
        if (hooks.remoteFiles?.isPath(file)) throw new Error('Embed a local Edwin file');
        const real = H.truename(file);
        const isText = mimeType.startsWith('text/') || /(?:json|xml|javascript|yaml)/.test(mimeType);
        const data = Ed.host.files?.readRegularBytes?.(real, isText ? requestBodyLimit : 3 * Math.floor(requestBodyLimit / 4));
        if (!data) throw new Error('Cannot read embedded file');
        const decoded = isText ? EdFileCodec.decode(data) : null;
        if (decoded?.binary) throw new Error('Binary attachment needs a non-text MIME type');
        let blob = '';
        if (!decoded) for (let i = 0; i < data.length; i += 3) {
          const a = data[i], b = data[i + 1] ?? 0, c = data[i + 2] ?? 0;
          blob += base64[a >> 2] + base64[(a & 3) << 4 | b >> 4] + (i + 1 < data.length ? base64[(b & 15) << 2 | c >> 6] : '=') + (i + 2 < data.length ? base64[c & 63] : '=');
        }
        return { type: 'resource', resource: { uri: fileUri(real), mimeType, ...(decoded ? { text: decoded.text } : { blob }) } };
      },
    }, hub, { steer: config.steer === true, requireIdempotency: true, scope });
    const edited = hooks.edited;
    hooks.edited = (b, entry, batch) => {
      edited?.(b, entry, batch);
      const d = drafts.get(b);
      if (d && d.timer === undefined) d.timer = setTimeout(() => {
        try { d.flush(); } catch { Ed.message('Could not retain agent prompt draft'); }
      }, 200);
    };
    Ed.host.onSuspend?.(() => {
      for (const d of drafts.values()) try { d.flush(); } catch { Ed.message('Could not retain agent prompt draft'); }
    });
  } catch {
    if (lock !== null) N.releaseStateLock(lock);
    storeUnavailable = true;
    Ed.message('Agent prompt store unavailable; sessions can still be viewed and steered');
  }
}
