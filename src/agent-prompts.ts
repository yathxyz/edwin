// Agent steering and prompt engineering. Frame-side commands never hold an API credential.
globalThis.Ed.installAgentPrompts = function (steer: boolean) {
'use strict';
const Ed = globalThis.Ed, E = Ed.E, L = globalThis.L, H = Ed.hooks;
const { CMD, signal, intern } = L;
type Json = Record<string, any>; // any: ACP and JSON Schema wire values
type Target = { sid: string; epoch: number };
const object = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);
const api = () => Ed.agentSessions;
const rpc = (cmd: string, args: unknown[] = []) => api().rpc(cmd, args);
const cur = () => E.current;
const metadata = (b: EdBuffer): Json | null => { const m = b.meta?.locals?.agentPrompt; return object(m) ? m : null; };
const sendWarning = (targets?: Target[]) => targets?.length ? ` Possibly sent to ${targets.map(t => `${t.sid}@${t.epoch}`).join(', ')}; will not resend.` : '';
const receiptWarning = (targets?: Target[]) => targets?.length ? ` Unconfirmed: ${targets.map(t => `${t.sid}@${t.epoch}`).join(', ')}; send checks the hub receipt first.` : '';
type DraftView = { saved: SchemeValue; sent?: Json };
interface DraftOrigin {
  views: Map<string, DraftView>; window: EdWindow | null; saved: SchemeValue;
  entry(id: string): DraftView | undefined; live(): boolean; valid(id: string): boolean;
}
const windows = new WeakMap<EdTab, Map<string, DraftView>>();
const knownDraft = (value?: unknown): string | undefined => typeof value === 'string' && value ? value : metadata(cur())?.id;
// null denotes a new draft; only a picker with an unknown id needs a snapshot of existing entries.
function draftOrigin(key: string | null | undefined, opening = false): DraftOrigin {
  const frame = E.frame ?? E.implicit, tab = frame.tab, window = frame.sel, generation = Ed.inputGeneration();
  let views = windows.get(tab); if (!views) windows.set(tab, views = new Map());
  const held = key ? views.get(key) : undefined, choices = key === undefined && views.size ? new Map(views) : undefined;
  const entry = (id: string) => id === key ? held : choices?.get(id);
  const live = () => frame === (E.frame ?? E.implicit) && frame.tab === tab && frame.sel === window &&
    E.sel === window && generation === Ed.inputGeneration();
  return { views, entry, window, live, valid: (id: string) => live() && views.get(id) === entry(id),
    saved: opening && (held?.saved ?? L.call('%window-configuration-save')) };
}
async function sessions(): Promise<Target[]> {
  const v = await rpc('agent-session-list');
  const rows = Array.isArray(v) ? v : object(v) && Array.isArray(v.sessions) ? v.sessions : [];
  return rows.filter((s: Json) => (s.kind === 'acp' || s.kind === undefined) && typeof s.sid === 'string' && typeof s.createdAt === 'number').map((s: Json) => ({ sid: s.sid, epoch: s.createdAt }));
}
async function readSession(origin?: DraftOrigin): Promise<Target> {
  const targets = await sessions(), labels = targets.map(t => `${t.sid} (${t.epoch})`);
  if (origin && !origin.live()) L.quit(true);
  if (!targets.length) return signal('user-error', 'The configured agent hub has no ACP sessions to target. Start one on the hub first.');
  const selected = await Ed.readMini('Agent session: ', '', () => labels, { require: true });
  return targets[labels.indexOf(selected)];
}
async function targetOrRead(given?: SchemeValue, origin?: DraftOrigin): Promise<Target> {
  // A given SID addresses the incarnation a view displays, never whatever the hub now lists under it.
  if (typeof given === 'string' && given) return api().identity(given);
  const locals = cur().meta?.locals;
  if (locals?.agentSession || api().isList(cur())) return api().identity();
  return readSession(origin);
}
async function chooseDraft(given?: unknown, origin?: DraftOrigin): Promise<string> {
  const known = knownDraft(given); if (known) return known;
  const list = await rpc('agent-prompt-drafts') as Json[];
  if (origin && !origin.live()) L.quit(true);
  if (!list.length) signal('user-error', 'No prompt drafts; use agent-prompt-compose first');
  if (list.length === 1) return list[0].id;
  const labels = list.map(d => `${d.id}  ${d.name || d.targets.map((t: Json) => `${t.sid} (${t.epoch ?? 'unbound'})`).join(', ')}${sendWarning(d.possiblySent)}${receiptWarning(d.pending)}`);
  const picked = await Ed.readMini('Prompt draft: ', '', () => labels, { require: true });
  return list[labels.indexOf(picked)].id;
}
/* A draft consumer waits for the daemon's ack, not just for the local command to finish. */
const pending = new Map<string, Set<(error?: string) => void>>();
H.syncBufferState = m => {
  if (!m.buf || (m.t !== 'ack' && m.t !== 'opened' && m.t !== 'error' && m.t !== 'killed' && m.t !== 'closed')) return;
  const checks = pending.get(m.buf);
  if (checks) for (const check of checks) check(m.t === 'error' ? m.msg || 'edwind refused the buffer edit' : undefined);
};
async function synced(id: string): Promise<EdBuffer> {
  if (H.localAgentSessions) return H.localAgentSessions.open(id);
  const sync = Ed.sync, b = E.buffers.find(b => b.shared && b.id === id) || (await sync.open(id))!;
  const { promise, resolve, reject } = Promise.withResolvers<EdBuffer>();
  const checks = pending.get(id) || new Set<(error?: string) => void>(); pending.set(id, checks);
  const check = (error?: string) => {
    if (!error && (sync.state !== 'online' || !b.shared || sync.buffers.get(id) !== b)) error = 'Buffer is not connected to edwind';
    if (!error && (b.sync?.opening || b.inflight || b.queue?.length)) {
      if (!b.readOnly || b.sync?.opening) return;
      error = 'Buffer is read-only';
    }
    off(); checks.delete(check); if (!checks.size) pending.delete(id);
    if (error) reject(new Error(error)); else resolve(b);
  };
  const off = sync.on('state', () => check());
  checks.add(check); check(); return promise;
}
async function showDraft(origin: DraftOrigin, id: string) {
  if (!origin.valid(id)) return;
  const b = H.localAgentSessions ? await H.localAgentSessions.open(id) : (await Ed.sync.open(id))!;
  if (!origin.valid(id)) return;
  Ed.setWindowBuffer(b, origin.window); Ed.scheduleRender();
  if (!origin.entry(id)) origin.views.set(id, { saved: origin.saved });
  Ed.makeLocal(b, 'agent-prompt-enabled'); b.locals!.set('agent-prompt-enabled', true);
  if (E.evil) globalThis.EvilCore.enterInsert(b, 1, false);
  const send = L.isCommand(intern('agent-prompt-send')) ? 'C-c C-c sends; ' : '';
  const meta = metadata(b);
  Ed.message(`${send}C-c C-k leaves this durable draft; C-c C-p previews exact blocks.${sendWarning(meta?.possiblySent)}${receiptWarning(meta?.pending)}`);
  return b;
}
function leave(origin: DraftOrigin, id: string) {
  if (!origin.valid(id)) return false;
  const view = origin.entry(id);
  if (view) {
    L.call('%window-configuration-restore!', [view.saved]);
    origin.views.delete(id);
  } else if (metadata(cur())?.id === id) signal('user-error', 'No draft window configuration in this frame or tab');
  return true; // Sending by ID need not have an open draft view.
}
function jsonView(name: string, value: unknown) {
  const b = Ed.getBufferCreate(name);
  Ed.withOrigin('server', () => { b.text = JSON.stringify(value, null, 2) + '\n'; });
  b.readOnly = true; b.modified = false; Ed.clearUndo(b);
  Ed.popToBuffer(b, false); return b;
}
const previousMeta = H.bufferMeta;
H.bufferMeta = (b, locals, ver) => {
  if (previousMeta) previousMeta(b, locals, ver);
  if (!object(locals.agentPrompt)) return;
  Ed.makeLocal(b, 'agent-prompt-enabled'); b.locals!.set('agent-prompt-enabled', true);
};
{
  const map = new Ed.Keymap('agent-prompt-mode-map');
  Ed.defineMinorMode({ name: 'agent-prompt-mode', keymap: map, lighter: ' Prompt', pretty: 'Agent prompt', doc: 'Edit a Markdown prompt; preview with C-c C-p or leave the retained draft with C-c C-k.' });
  for (const [key, cmd] of [['C-c C-k', 'agent-prompt-abandon'], ['C-c C-p', 'agent-prompt-preview']]) Ed.defineKey(map, Ed.kbd(key), intern(cmd));
  if (steer) Ed.defineKey(map, Ed.kbd('C-c C-c'), intern('agent-prompt-send'));
  const stateMaps = H.stateMaps;
  H.stateMaps = b => metadata(b) ? [map, ...(stateMaps ? stateMaps(b) : [])] : stateMaps ? stateMaps(b) : [];
  // Answer requests from any buffer; no transcript needs to be selected.
  if (steer) Ed.defineKey(L.get('global-map') as EdKeymap, Ed.kbd('C-c a !'), intern('agent-session-answer'));
  Ed.defineKey(L.get('global-map') as EdKeymap, Ed.kbd('C-c a p'), intern('agent-prompt-compose'));
}

// Steering stage: durable compose, exact preview, and globally reachable pending answers.
CMD('agent-prompt-compose', '', '&optional SID', 'Compose in a durable Markdown draft for SID; no existing journal text is changed.', async ([sid]: SchemeValue[]) => {
  const origin = draftOrigin(null, true), target = await targetOrRead(sid, origin);
  if (origin.live()) await showDraft(origin, await rpc('agent-prompt-create', [target]) as string); return false;
});
CMD('agent-prompt-open', '', '&optional ID', 'Reopen a durable draft, including one whose buffer was killed.', async ([id]: SchemeValue[]) => {
  const origin = draftOrigin(knownDraft(id), true), key = await chooseDraft(id, origin);
  if (origin.valid(key)) await showDraft(origin, await rpc('agent-prompt-open', [key]) as string); return false;
});
CMD('agent-prompt-preview', '', '&optional ID', 'Show the exact JSON content blocks and destinations that send will snapshot.', async ([value]: SchemeValue[]) => {
  const id = await chooseDraft(value); await synced(id);
  jsonView('*Agent Prompt Preview*', await rpc('agent-prompt-preview', [id])); return false;
});
if (steer) CMD('agent-prompt-send', '', '&optional ID', 'Send sequenced draft text/resources. Retain the draft on any failure, removing successful destinations durably.', async ([value]: SchemeValue[]) => {
  const origin = draftOrigin(knownDraft(value)), id = await chooseDraft(value, origin), view = origin.entry(id);
  let result = view?.sent;
  if (!result) {
    await synced(id); if (!origin.valid(id)) return false;
    result = await rpc('agent-prompt-send', [id]) as Json;
    if (view) view.sent = result; // A refused or stale return can retry cleanup, never delivery.
  }
  if (view ? leave(origin, id) : origin.valid(id)) Ed.message(`Prompt sent to ${(result.sent || []).join(', ')}; draft retained.${sendWarning(result.possiblySent)}`);
  return false;
});
CMD('agent-prompt-abandon', '', '&optional ID', 'Leave this view without sending or deleting the durable draft.', async ([value]: SchemeValue[]) => {
  const origin = draftOrigin(knownDraft(value)), id = await chooseDraft(value, origin); await synced(id);
  if (origin.valid(id)) { await rpc('agent-prompt-abandon', [id]); leave(origin, id); } return false;
});
if (steer) {
CMD('agent-session-quick-prompt', '', '&optional TEXT SID', 'Send a minibuffer prompt through a durable draft; a failed/ambiguous reply leaves it recoverable.', async ([value, sid]: SchemeValue[]) => {
  const origin = draftOrigin(null, true), target = await targetOrRead(sid, origin);
  if (!origin.live()) return false;
  const body = typeof value === 'string' ? value : await Ed.readMini(`Prompt ${target.sid}: `, '');
  if (!origin.live()) return false;
  const id = await rpc('agent-prompt-create', [{ ...target, text: body }]) as string;
  if (!origin.live()) return false;
  try { await rpc('agent-prompt-send', [id]); if (origin.live()) Ed.message(`Prompt sent to ${target.sid}`); }
  catch (e) { await showDraft(origin, id); throw e; }
  return false;
});
CMD('agent-session-mode', '', '&optional MODE SID', 'Choose an offered ACP mode; hub errors remain errors.', async ([value, sid]: SchemeValue[]) => {
  const target = await targetOrRead(sid), info = await rpc('agent-session-details', [target.sid, target.epoch]) as Json;
  const modes = info.modes?.availableModes || info.availableModes || [];
  if (!modes.length) signal('user-error', 'This session offers no modes');
  const labels = modes.map((m: Json) => `${m.id}: ${m.name || m.id}`);
  const mode = typeof value === 'string' ? value : modes[labels.indexOf(await Ed.readMini('Mode: ', '', () => labels, { require: true }))].id;
  if (!modes.some((m: Json) => m.id === mode)) signal('user-error', 'That mode was not offered');
  await rpc('agent-session-mode', [target.sid, { modeId: mode, epoch: target.epoch }]); return false;
});
CMD('agent-session-config', '', '&optional ID VALUE SID', 'Set an ACP configuration option; older hubs report this route as unsupported.', async ([id, value, sid]: SchemeValue[]) => {
  const target = await targetOrRead(sid), info = await rpc('agent-session-details', [target.sid, target.epoch]) as Json, options = info.configOptions || [];
  if (!options.length) signal('user-error', 'This session offers no configuration options');
  const labels = options.map((o: Json) => `${o.id}: ${o.name || o.id}`);
  const chosen = typeof id === 'string' ? options.find((o: Json) => o.id === id) : options[labels.indexOf(await Ed.readMini('Option: ', '', () => labels, { require: true }))];
  if (!chosen) signal('user-error', 'That option was not offered');
  const choices: Json[] = (chosen.options || []).flatMap((o: Json) => Array.isArray(o.options) ? o.options : [o]);
  const values = choices.map(o => String(o.value));
  const selected = value === undefined ? await Ed.readMini(`${chosen.name || chosen.id}: `, String(chosen.currentValue ?? ''), () => values, { require: true }) : value;
  const option = choices.find(o => String(o.value) === String(selected));
  if (!option) return signal('user-error', 'That value was not offered');
  await rpc('agent-session-config', [target.sid, { id: chosen.id, value: option.value, epoch: target.epoch }]); return false;
});
async function fieldValue(name: string, schema: Json, required: boolean): Promise<unknown> {
  const label = `${schema.title || name}${required ? '' : ' (optional, blank skips)'} [${schema.type || 'string'}]: `;
  if (schema.type === 'boolean') {
    const choices = required ? ['true', 'false'] : ['true', 'false', 'skip'];
    const v = await Ed.readMini(label, '', () => choices, { require: true }); return v === 'skip' ? undefined : v === 'true';
  }
  const choices = Array.isArray(schema.enum) ? schema.enum.map(String) : null;
  let v: string;
  if (choices && !required) {
    const selected = await Ed.readMini(label, 'Skip field', () => ['Skip field', ...choices.map((v: string) => 'Use: ' + v)], { require: true });
    if (selected === 'Skip field') return undefined;
    v = selected.slice(5);
  } else v = await Ed.readMini(label, schema.default === undefined ? '' : typeof schema.default === 'string' ? schema.default : JSON.stringify(schema.default), choices ? () => choices : null, { require: !!choices });
  if (!required && !v) return undefined;
  if (schema.type === 'array') {
    let a: unknown; try { a = JSON.parse(v); } catch (e) { signal('user-error', `${name} needs a JSON string array`); }
    if (!Array.isArray(a) || !a.every(s => typeof s === 'string')) signal('user-error', `${name} needs a JSON string array`);
    return a;
  }
  if (schema.type === 'number' || schema.type === 'integer') {
    const n = Number(v); if (!v.trim() || !Number.isFinite(n) || (schema.type === 'integer' && !Number.isInteger(n))) signal('user-error', `${name} needs a ${schema.type}`); return n;
  }
  if (schema.type && schema.type !== 'string') signal('user-error', `Unsupported elicitation field type: ${schema.type}`);
  return v;
}
/* An answer is one fresh device key, or a trusted click on its echo-area button, read while the host
   shows the request (Ed.readChar's freshInputOnly). Scheme, unread keys and keyboard macros carry no
   such key. The daemon rechecks requestKey, so a request rewritten after display is refused. */
async function freshChoice(prompt: string, choices: (readonly [string, string])[], check: () => void): Promise<number> {
  const text = `${prompt} (${choices.map(([key, label]) => `${key} ${label}`).join(', ')}) `;
  for (;;) {
    const ch = L.chr(await Ed.readChar(text, undefined, choices, check, true));
    check();
    const i = choices.findIndex(([key]) => key === ch); if (i >= 0) return i;
    Ed.ding();
  }
}
function shown(name: string, value: unknown) {
  const b = jsonView(name, value), text = b.text;
  return () => { if (Ed.getBuffer(name) !== b || b.text !== text) signal('user-error', 'The displayed agent request changed; answer again'); };
}
CMD('agent-session-answer', '', '', 'Answer the displayed permission or elicitation with a fresh key press while its request content is still current. URLs are shown in full and never opened.', async () => {
  const pending = await rpc('agent-session-pending') as Json[];
  if (!pending.length) signal('user-error', 'No pending agent requests');
  const labels = pending.map(p => `${p.sid} #${p.req} ${p.kind}: ${p.title || ''}`);
  const chosen = pending.length === 1 ? pending[0] : pending[labels.indexOf(await Ed.readMini('Pending request: ', '', () => labels, { require: true }))];
  const request = await rpc('agent-session-request', [chosen.sid, chosen.req, chosen.epoch]) as Json;
  if (request.epoch !== chosen.epoch || request.req !== chosen.req || request.kind !== chosen.kind || typeof request.requestKey !== 'string')
    signal('user-error', 'Agent request changed; refresh pending requests');
  const captured = { req: request.req, epoch: request.epoch, requestKey: request.requestKey }, kind = request.kind;
  if (kind === 'permission') {
    const previous = L.call('%window-configuration-save');
    try {
      const check = shown('*Agent Permission Request*', { sid: chosen.sid, createdAt: chosen.epoch, req: chosen.req, request });
      const options: Json[] = request.options || request.event?.options || [];
      if (options.length > 9) signal('user-error', 'This request offers more than nine options; answer it on the hub');
      const choices = [...options.map((o, i) => [String(i + 1), String(o.name || o.kind || o.optionId)] as const), ['0', 'Cancel request'] as const];
      const i = await freshChoice('Permission', choices, check);
      const outcome = i === options.length ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: options[i].optionId };
      await rpc('agent-session-permission', [chosen.sid, { ...captured, outcome }]);
    } finally { L.call('%window-configuration-restore!', [previous]); }
  } else if (kind === 'elicitation') {
    const q = request.request || request.event?.request || request;
    const origin = q.url ? H.localAgentSessions ? H.localAgentSessions.origin(q.url) : new URL(q.url).origin : undefined;
    const check = shown('*Agent Elicitation Request*', { sid: chosen.sid, createdAt: chosen.epoch, req: chosen.req, message: q.message, url: q.url, origin, requestedSchema: q.requestedSchema || q.schema });
    if (q.url) Ed.message(`Agent URL (not opened): ${q.url}`);
    const action = (['accept', 'decline', 'cancel'] as const)[await freshChoice(q.message || 'Elicitation', [['a', 'Accept'], ['d', 'Decline'], ['c', 'Cancel']], check)];
    const response: Json = { action };
    if (action === 'accept' && !q.url) {
      const schema = q.requestedSchema || q.schema || {}, required = schema.required || [], content: Json = {};
      for (const [name, field] of Object.entries(schema.properties || {})) {
        const value = await fieldValue(name, field as Json, required.includes(name)); if (value !== undefined) content[name] = value;
      }
      response.content = content;
      // Typed field values are not fresh input: the user confirms the displayed content with a key.
      const review = shown('*Agent Elicitation Answer*', content);
      if (!await Ed.yesOrNo('Send these values?', review, true)) { Ed.message('Agent request not answered'); return false; }
    }
    await rpc('agent-session-elicitation', [chosen.sid, { ...captured, response }]);
  } else signal('user-error', 'Unknown pending request type');
  Ed.message('Agent request answered'); return false;
});
}

// Prompt-engineering stage: immutable resource snapshots, multiple targets, and named reuse.
CMD('agent-prompt-targets', '', '&optional TARGETS ID', 'Choose several ACP destinations, separated by commas, with session completion.', async ([targets, value]: SchemeValue[]) => {
  const id = await chooseDraft(value), current = await rpc('agent-prompt-targets', [id]) as Array<{ sid: string; epoch: number | null }>, available = await sessions(), labels = available.map(t => `${t.sid}@${t.epoch}`);
  const input = typeof targets === 'string' ? targets : await Ed.readMini('Targets (comma separated): ', current.map(t => `${t.sid}@${t.epoch ?? 'unbound'}`).join(', '), t => { const prefix = t.slice(0, t.lastIndexOf(',') + 1); return labels.map(s => prefix + (prefix ? ' ' : '') + s); });
  const values = typeof targets !== 'string' && targets !== undefined ? L.arr(targets).map(String) : input.split(/[\s,]+/).filter(Boolean);
  const chosen = values.map(value => available.find(t => t.sid === value || `${t.sid}@${t.epoch}` === value) || signal('user-error', `No such offered ACP session incarnation: ${value}`));
  await rpc('agent-prompt-targets', [id, chosen]); return false;
});
CMD('agent-prompt-attach-file', '', '&optional FILE EMBED ID', 'Attach an agent-side file URI as resource_link, or explicitly embed an Edwin-side file after authority checks; never paste into prompt text.', async ([file, embed, value]: SchemeValue[]) => {
  const source = cur(), id = await chooseDraft(value);
  const method = embed === undefined ? await Ed.readMini('Attach file (link/embed): ', 'link', () => ['link', 'embed'], { require: true }) : embed === false ? 'link' : 'embed';
  const filename = typeof file === 'string' ? file : method === 'embed' ? await ((H.readFileName && H.readFileName('Embed Edwin file: ')) || Ed.readMini('Embed Edwin file: ', source.file || '')) : await Ed.readMini('Agent-side absolute path or URI: ', '');
  const mimeType = await Ed.readMini('MIME type: ', 'text/plain');
  await rpc('agent-prompt-attach-file', [id, filename, { embed: method === 'embed', mimeType }]); Ed.message('File attached as a resource'); return false;
});
function resource(b: EdBuffer, start = 0, end = b.rope.length) {
  return { uri: `edwin-buffer:${encodeURIComponent(b.shared ? b.id : b.name)}?start=${start}&end=${end}`, name: b.name, text: b.rope.slice(start, end), mimeType: b.mode === 'markdown-mode' ? 'text/markdown' : 'text/plain' };
}
CMD('agent-prompt-attach-buffer', '', '&optional BUFFER ID', 'Attach the source buffer as an immutable embedded resource, even when the draft is in another window.', async ([name, value]: SchemeValue[]) => {
  const source = name === undefined ? cur() : Ed.toBuffer(name), snapshot = resource(source), id = await chooseDraft(value);
  if (source.shared) await synced(String(source.id));
  await rpc('agent-prompt-attach-buffer', [id, snapshot]); Ed.message('Buffer attached as a resource'); return false;
});
CMD('agent-prompt-attach-region', '', '&optional ID', 'Attach the current source region as an immutable resource; it is never inserted into prompt text.', async ([value]: SchemeValue[]) => {
  const source = cur();
  let start = Math.min(source.pt, source.mark ?? source.pt), end = Math.max(source.pt, source.mark ?? source.pt);
  if (E.evil && globalThis.EvilCore.stateOf(source) === 'visual') [start, end] = globalThis.EvilCore.visualRange(source);
  if (start === end) signal('user-error', 'No source region is selected');
  const snapshot = resource(source, start, end), id = await chooseDraft(value);
  await rpc('agent-prompt-attach-region', [id, snapshot]); Ed.message('Region attached as a resource'); return false;
});
CMD('agent-prompt-save', '', '&optional NAME ID', 'Save exact text and resource blocks as a named reusable prompt.', async ([name, value]: SchemeValue[]) => {
  const id = await chooseDraft(value); await synced(id); const names = await rpc('agent-prompt-list') as string[];
  const label = typeof name === 'string' ? name : await Ed.readMini('Save prompt as: ', '', () => names);
  await rpc('agent-prompt-save', [id, label]); Ed.message(`Saved prompt ${label}`); return false;
});
CMD('agent-prompt-load', '', '&optional NAME SID', 'Reuse a named prompt and its resources in a new editable draft.', async ([name, sid]: SchemeValue[]) => {
  const origin = draftOrigin(null, true);
  const names = await rpc('agent-prompt-list') as string[];
  if (!origin.live()) return false;
  if (!names.length) signal('user-error', 'No named prompts have been saved');
  const label = typeof name === 'string' ? name : await Ed.readMini('Reuse prompt: ', '', () => names, { require: true });
  if (!origin.live()) return false;
  const target = await targetOrRead(sid, origin);
  if (origin.live()) await showDraft(origin, await rpc('agent-prompt-load', [label, [target]]) as string); return false;
});
CMD('agent-prompt-list', '', '', 'List saved prompt names; agent-prompt-load reuses one with completion.', async () => { jsonView('*Agent Named Prompts*', await rpc('agent-prompt-list')); return false; });
};
