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
async function sessions(): Promise<Target[]> {
  const v = await rpc('agent-session-list');
  const rows = Array.isArray(v) ? v : object(v) && Array.isArray(v.sessions) ? v.sessions : [];
  return rows.filter((s: Json) => (s.kind === 'acp' || s.kind === undefined) && typeof s.sid === 'string' && typeof s.createdAt === 'number').map((s: Json) => ({ sid: s.sid, epoch: s.createdAt }));
}
async function readSession(): Promise<Target> {
  const targets = await sessions(), labels = targets.map(t => `${t.sid} (${t.epoch})`);
  if (!targets.length) return signal('user-error', 'The configured agent hub has no ACP sessions to target. Start one on the hub first.');
  const selected = await Ed.readMini('Agent session: ', '', () => labels, { require: true });
  return targets[labels.indexOf(selected)];
}
async function targetOrRead(given?: SchemeValue): Promise<Target> {
  // A given SID addresses the incarnation a view displays, never whatever the hub now lists under it.
  if (typeof given === 'string' && given) return api().identity(given);
  const locals = cur().meta?.locals;
  if (locals?.agentSession || api().isList(cur())) return api().identity();
  return readSession();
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
  // scm/agent-prompts.scm binds its keys.
  const map = new Ed.Keymap('agent-prompt-mode-map'); L.set('agent-prompt-mode-map', map);
  Ed.defineMinorMode({ name: 'agent-prompt-mode', keymap: map, lighter: ' Prompt', pretty: 'Agent prompt', doc: 'Edit a Markdown prompt; preview with C-c C-p or leave the retained draft with C-c C-k.' });
  const stateMaps = H.stateMaps;
  H.stateMaps = b => metadata(b) ? [map, ...(stateMaps ? stateMaps(b) : [])] : stateMaps ? stateMaps(b) : [];
  // Answer requests from any buffer; no transcript needs to be selected.
  if (steer) Ed.defineKey(L.get('global-map') as EdKeymap, Ed.kbd('C-c a !'), intern('agent-session-answer'));
}

if (steer) {
CMD('agent-session-quick-prompt', '', '&optional TEXT SID', 'Send a minibuffer prompt through a durable draft: at once when a device RET submitted it, else after a fresh y. A failed/ambiguous reply leaves it recoverable.', async ([value, sid]: SchemeValue[]) => {
  const check = inFrame(), target = await targetOrRead(sid); check();
  let fresh = false;
  const body = typeof value === 'string' ? value : await Ed.readMini(`Prompt ${target.sid}: `, '', null, { onFreshSubmit: () => { fresh = true; } }); check();
  const id = await rpc('agent-prompt-create', [{ ...target, text: body }]) as string; check();
  // The device RET confirmed this text for this destination; TEXT from Scheme asks like any draft's send.
  const sent = fresh ? await rpc('agent-prompt-send', [id, [target], body]) : await confirmSend(id, check);
  Ed.message(sent ? `Prompt sent to ${target.sid}` : 'Prompt not sent; agent-prompt-open reopens its draft');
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

/* ---------- drafts for scm/agent-prompts.scm ----------
   The host keeps the draft store, the send and its receipts. Scheme holds DRAFT handles, one per draft and frame,
   issued for ids the prompt owner returned, and targets drafts only at VIEW or ROW handles the frame issued. Labels
   are at most 256 units with controls blanked; lists at most 64. A send needs the device key that started its
   command (Ed.takeFreshKey) or a fresh y, and delivers only the text and destinations confirmed then. */
interface Draft { frame: object; id: string; __print(): string }
const handles = new WeakMap<object, Map<string, Draft>>(), drafts = new WeakSet<object>(), named = new WeakSet<object>(), MOST = 64;
const here = () => E.frame ?? E.implicit;
const frameLive = (f: object) => f === E.implicit || E.frames.includes(f as EdFrame);
const label = (x: unknown) => String(x ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').slice(0, 256);
const labels = (xs: unknown) => (Array.isArray(xs) ? xs : []).slice(0, MOST)
  .map(t => label(object(t) ? `${t.sid}@${t.epoch ?? 'unbound'}` : t));
const count = (x: unknown) => (Number.isInteger(x) && (x as number) >= 0 ? x as number : signal('wrong-type-argument', 'Expected a non-negative integer', x as SchemeValue) as never);
function handleFor(id: unknown): Draft {
  if (typeof id !== 'string' || !/^name:\*Agent Prompt: [A-Za-z0-9_-]{1,64}\*$/.test(id)) return signal('user-error', 'The agent hub returned no prompt draft') as never;
  const f = here(); let m = handles.get(f); if (!m) handles.set(f, m = new Map());
  let h = m.get(id);
  if (!h) { h = { frame: f, id, __print: () => `#<agent-draft ${id.slice(20, -1)}>` }; m.set(id, h); drafts.add(h); }
  return h;
}
function draftOf(x: SchemeValue): string {
  if (!drafts.has(x as object)) return signal('wrong-type-argument', 'Expected an agent prompt draft', x) as never;
  const h = x as unknown as Draft;
  if (!frameLive(h.frame)) return signal('user-error', 'The frame of this draft handle has closed') as never;
  if (h.frame !== here()) return signal('user-error', 'This draft handle belongs to another frame') as never;
  return h.id;
}
/* Signals when the command's frame no longer has the keyboard; a later await in it must not act elsewhere. */
function inFrame() {
  const frame = here();
  return () => { if (here() !== frame || !frameLive(frame)) signal('user-error', 'The frame changed; nothing more was done'); };
}
const record = (d: Json): SchemeValue => [handleFor(d.id) as unknown as SchemeValue, String(d.id).slice(20, -1), typeof d.name === 'string' && d.name ? label(d.name) : false,
  L.listOf(labels(d.targets)), L.listOf(labels(d.possiblySent)), L.listOf(labels(d.pending))];
/* A send delivers the text and destinations as they were when the user confirmed them: the device key that
   started the command, pressed in the draft with nothing changed since, or else a fresh y. The prompt owner
   refuses, sending nothing, when the draft no longer holds that text or those destinations. */
const none = (x: unknown) => !Array.isArray(x) || !x.length;
const changed = () => signal('user-error', 'The prompt text changed since you confirmed; nothing was sent. Send again to send it as it is now');
async function confirmSend(id: string, check: () => void, key?: EdFreshKey): Promise<Json | false> {
  // The draft as the key found it: the metadata object the key captured (each update replaces it), and its text, unedited since.
  const m = key && object(key.locals) && object((key.locals as Json).agentPrompt) ? (key.locals as Json).agentPrompt as Json : null;
  if (key && m?.id === id && E.buffers.includes(key.buffer) && !none(m.targets) && none(m.pending) && none(m.possiblySent)) {
    if (key.buffer.ver !== key.ver) changed();
    const text = key.buffer.text, targets = m.targets;
    await synced(id); check();
    return await rpc('agent-prompt-send', [id, targets, text]) as Json;
  }
  const d = (await rpc('agent-prompt-drafts') as Json[]).find(d => d.id === id) ?? signal('user-error', 'No such agent prompt draft');
  check();
  const b = await synced(id); check();
  // What the question shows: these destinations and the text as it is when it is drawn.
  const targets: Json[] = Array.isArray(d.targets) ? d.targets : [], shown = labels(targets), text = b.text, ver = b.ver;
  if (targets.length) {
    const more = targets.length > 8 ? ` and ${targets.length - 8} more` : '', unconfirmed = labels(d.pending);
    const receipt = unconfirmed.length ? `; ${unconfirmed.slice(0, 8).join(', ')} first checked by receipt` : '';
    if (!await Ed.yesOrNo(`Send this prompt to ${shown.slice(0, 8).join(', ')}${more}${receipt}?`, check, true)) return false;
    check();
    if (b.ver !== ver) changed();
  }
  await synced(id); check();
  return await rpc('agent-prompt-send', [id, targets, text]) as Json;
}
async function opened(id: string): Promise<EdBuffer> {
  return H.localAgentSessions ? H.localAgentSessions.open(id) : (await Ed.sync.open(id))!;
}
const block = Ed.blockingEditorPrimitive;
L.D('agent-draft-at', '[BUFFER]', 'The draft BUFFER edits as #(DRAFT KEY NAME TARGETS POSSIBLY-SENT PENDING), or #f. NAME is #f or a label; the lists are destination labels.', ([x]: SchemeValue[]) => {
  const m = metadata(Ed.toBuffer(L.absent(x) ? false : x)); return m ? record(m) : false;
});
block('agent-drafts', 'FROM COUNT', 'Up to 64 retained drafts from index FROM as #(TOTAL RECORDS), each record as agent-draft-at gives.', async ([from, n]) => {
  const start = count(from), want = Math.min(count(n), MOST), check = inFrame(), list = await rpc('agent-prompt-drafts') as Json[];
  check(); return [list.length, L.listOf(list.slice(start, start + want).map(record))];
});
block('agent-draft', 'TARGET [NAMED]', 'A new draft for TARGET, a transcript VIEW or a session list ROW of this frame, empty or holding the NAMED prompt.', async ([x, n]) => {
  const target = api().target(x), name = L.absent(n) ? null : namedOf(n), check = inFrame();
  const id = await rpc(name === null ? 'agent-prompt-create' : 'agent-prompt-load', name === null ? [target] : [name, [target]]);
  check(); return handleFor(id) as unknown as SchemeValue;
});
block('agent-draft-recall', 'VIEW', 'A new draft holding the prompt at or before point in VIEW, the transcript in the selected window.', async ([x]) => {
  const { sid, seq, epoch } = Ed.agentTranscript.recalled(x), check = inFrame();
  const id = await rpc('agent-session-recall', [sid, seq, epoch]);
  check(); return handleFor(id) as unknown as SchemeValue;
});
block('agent-draft-show', 'DRAFT WINDOW', 'Show DRAFT, reopening a killed buffer, in WINDOW while it is still selected, and start editing. Returns the buffer, or #f when WINDOW is no longer selected.', async ([x, w]) => {
  const id = draftOf(x), check = inFrame();
  if (E.sel !== w) return false;
  await rpc('agent-prompt-open', [id]); check();
  const b = await opened(id); check();
  if (E.sel !== w || !E.buffers.includes(b)) return false;
  Ed.setWindowBuffer(b, w as unknown as EdWindow); Ed.scheduleRender();
  Ed.makeLocal(b, 'agent-prompt-enabled'); b.locals!.set('agent-prompt-enabled', true);
  if (E.evil) globalThis.EvilCore.enterInsert(b, 1, false);
  return b as unknown as SchemeValue;
});
block('agent-draft-preview', 'DRAFT', 'Show the exact JSON content blocks and destinations a send of DRAFT would snapshot. Returns the buffer.', async ([x]) => {
  const id = draftOf(x), check = inFrame();
  await synced(id); check();
  const p = await rpc('agent-prompt-preview', [id]); check();
  return jsonView('*Agent Prompt Preview*', p) as unknown as SchemeValue;
});
block('agent-draft-leave', 'DRAFT', 'Save DRAFT durably, unsent, once its edits reached the host. Returns #t.', async ([x]) => {
  const id = draftOf(x), check = inFrame();
  await synced(id); check();
  await rpc('agent-prompt-abandon', [id]); return true;
});
if (steer) block('agent-draft-send', 'DRAFT', 'Send DRAFT as #(SENT REMAINING POSSIBLY-SENT), or #f when declined: at once when a device key started this command in DRAFT\'s buffer, unchanged since, else after a fresh y for the destinations shown. Delivery failures signal, the draft retained.', async ([x]) => {
  const key = Ed.takeFreshKey(), id = draftOf(x), r = await confirmSend(id, inFrame(), key);
  return r ? [L.listOf(labels(r.sent)), L.listOf(labels(r.remaining)), L.listOf(labels(r.possiblySent))] : false;
});
block('agent-draft-targets', 'DRAFT [HANDLES]', 'Retarget DRAFT at HANDLES, up to 64 transcript VIEWs or session list ROWs of this frame. Returns its destination labels.', async ([x, hs]) => {
  const id = draftOf(x), check = inFrame();
  if (L.absent(hs)) return L.listOf(labels(await rpc('agent-prompt-targets', [id])));
  Ed.takeFreshKey(); // A send later in this command confirms the new destinations with a y.
  const given = L.arr(hs);
  if (given.length > MOST) return signal('user-error', 'A draft takes at most 64 destinations');
  const targets = given.map(h => api().target(h));
  const next = await rpc('agent-prompt-targets', [id, targets]); check();
  return L.listOf(labels(next));
});
function resource(b: EdBuffer, start = 0, end = b.rope.length) {
  return { uri: `edwin-buffer:${encodeURIComponent(b.shared ? b.id : b.name)}?start=${start}&end=${end}`, name: b.name, text: b.rope.slice(start, end), mimeType: b.mode === 'markdown-mode' ? 'text/markdown' : 'text/plain' };
}
const bounded = (x: SchemeValue, most: number, what: string) => {
  const s = L.S.str(x, what); return s && s.length <= most ? s : signal('user-error', `${what} must be 1 to ${most} characters`) as never;
};
block('agent-draft-attach', 'DRAFT SOURCE', 'Attach SOURCE to DRAFT as an immutable resource: a buffer, region for the current buffer\'s region, or #(FILE EMBED? MIME) for a file. Returns #t.', async ([x, source]) => {
  const id = draftOf(x), check = inFrame();
  Ed.takeFreshKey(); // A send later in this command confirms the changed content with a y.
  if (Array.isArray(source) && source.length === 3) {
    const file = bounded(source[0], 4096, 'File'), mimeType = bounded(source[2], 256, 'MIME type');
    await rpc('agent-prompt-attach-file', [id, file, { embed: L.truthy(source[1]), mimeType }]); return true;
  }
  if (source === intern('region')) {
    const b = cur();
    let start = Math.min(b.pt, b.mark ?? b.pt), end = Math.max(b.pt, b.mark ?? b.pt);
    if (E.evil && globalThis.EvilCore.stateOf(b) === 'visual') [start, end] = globalThis.EvilCore.visualRange(b);
    if (start === end) return signal('user-error', 'No source region is selected');
    await rpc('agent-prompt-attach-region', [id, resource(b, start, end)]); return true;
  }
  const b = Ed.toBuffer(source), snapshot = resource(b);
  if (b.shared) { await synced(String(b.id)); check(); }
  await rpc('agent-prompt-attach-buffer', [id, snapshot]); return true;
});
/* Named prompts: a NAMED handle stands for a name the prompt owner listed. */
interface Named { name: string; __print(): string }
function namedOf(x: SchemeValue): string {
  return named.has(x as object) ? (x as unknown as Named).name : signal('wrong-type-argument', 'Expected a named agent prompt', x) as never;
}
block('agent-named-prompts', 'FROM COUNT', 'Up to 64 named prompts from index FROM as #(TOTAL RECORDS), each #(NAMED LABEL).', async ([from, n]) => {
  const start = count(from), want = Math.min(count(n), MOST), check = inFrame(), names = await rpc('agent-prompt-list') as string[];
  check(); return [names.length, L.listOf(names.slice(start, start + want).map(name => {
    const h: Named = { name, __print: () => '#<agent-named-prompt>' }; named.add(h);
    return [h as unknown as SchemeValue, label(name)];
  }))];
});
block('agent-draft-save', 'DRAFT NAME', 'Save the exact text and resources of DRAFT as the named prompt NAME, 1 to 256 characters. Returns #t.', async ([x, n]) => {
  const id = draftOf(x), name = bounded(n, 256, 'Prompt name'), check = inFrame();
  await synced(id); check();
  await rpc('agent-prompt-save', [id, name]); return true;
});
try { L.evalText("(require 'agent-prompts)"); } catch (e) { Ed.message(`Error in agent-prompts.scm: ${Ed.errorText(e)}`); }
};
