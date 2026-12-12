/* Live Scheme REPL. The buffer owns only the transcript and input; Scheme development owns evaluation. */
(function () {
'use strict';
const Ed = globalThis.Ed, E = Ed.E, H = Ed.hooks, L = globalThis.L, Dev = globalThis.EdSchemeDev;
const { CMD, intern, signal } = L, S = L.S;
const NAME = '*Scheme REPL*', MODE = 'scheme-repl-mode', PROMPT = 'scheme> ';
const HISTORY_KEY = 'edwin:scheme-repl-history', HISTORY_LIMIT = 100;
type Submission = Pick<EdSchemeRequest, 'text' | 'buf' | 'start'>;
interface Repl {
  buf: EdBuffer;
  start: number;
  writing: boolean;
  job: { draft: string } | null;
  historyIndex: number;
  draft: string;
  result?: EdSchemeResult;
}
let repl: Repl | null = null, history: string[] | undefined;

function decodeHistory(text: string | null) {
  try {
    const saved: unknown = JSON.parse(text ?? 'null');
    if (Array.isArray(saved)) return saved.filter((s): s is string => typeof s === 'string').slice(0, HISTORY_LIMIT);
  } catch { /* Unreadable history starts empty. */ }
  return [];
}
function entries() {
  if (!history) {
    try { history = decodeHistory((Ed.host.pageStorage ?? Ed.host.storage).get(HISTORY_KEY)); }
    catch { history = []; }
  }
  return history;
}
function remember(text: string) {
  const prepend = (list: string[]) => {
    if (list[0] !== text) list.unshift(text);
    if (list.length > HISTORY_LIMIT) list.length = HISTORY_LIMIT;
    return list;
  };
  prepend(entries());
  const storage = Ed.host.pageStorage ?? Ed.host.storage;
  const update = (saved: string | null) => JSON.stringify(prepend(decodeHistory(saved)));
  try {
    if (storage.update) {
      const committed = storage.update(HISTORY_KEY, update);
      if (committed) void committed.catch(() => { /* Keep the in-memory history. */ });
    } else storage.set(HISTORY_KEY, update(storage.get(HISTORY_KEY)));
  } catch { /* Keep the in-memory history. */ }
}

const priorCheckEdit = H.checkEdit;
H.checkEdit = (b, pos, del, ins) => {
  priorCheckEdit?.(b, pos, del, ins);
  const r = repl;
  if (!r || r.buf !== b || r.writing || (!del && !ins)) return;
  if (r.job) signal('user-error', 'Scheme is evaluating; C-c C-c interrupts');
  if (pos < r.start) signal('user-error', 'Scheme REPL transcript and prompt are read-only');
};
function transcriptEdit(r: Repl, pos: number, del: number, text: string) {
  if (!del && !text) return;
  const inhibit = E.inhibitModHooks;
  r.writing = true; E.inhibitModHooks = true;
  try { Ed.editText(r.buf, pos, del, text); }
  finally { E.inhibitModHooks = inhibit; r.writing = false; }
}
function append(r: Repl, text: string) { transcriptEdit(r, r.buf.rope.length, 0, text); }
function writePrompt(r: Repl, result = '', draft = '') {
  const rope = r.buf.rope;
  const separator = rope.length && rope.at(rope.length - 1) !== '\n' ? '\n' : '';
  append(r, separator + result + (result && !result.endsWith('\n') ? '\n' : '') + PROMPT + draft);
  r.start = rope.length - draft.length;
  if (draft) r.buf.modified = true;
  else Ed.markSaved(r.buf); // Only the published transcript and empty prompt remain.
  Ed.clearUndo(r.buf);
}
function ensureRepl(): Repl {
  if (repl && E.buffers.includes(repl.buf)) return repl;
  let name = NAME;
  for (let n = 2; Ed.getBuffer(name); n++) name = `${NAME}<${n}>`;
  const b = Ed.getBufferCreate(name);
  Ed.switchMajorMode(b, MODE);
  // RET is owned by the reader. Don't let a completion popup or an auto-inserted
  // closing delimiter turn an unfinished input line into a complete submission.
  for (const setting of ['corfu-auto', 'electric-pair-enabled']) {
    Ed.makeLocal(b, setting); b.locals!.set(setting, false);
  }
  const r = repl = { buf: b, start: 0, writing: false, job: null, historyIndex: -1, draft: '' };
  writePrompt(r);
  return r;
}
function currentRepl(): Repl | null {
  if (repl?.buf === E.current) return repl;
  signal('user-error', 'Not in the Scheme REPL');
  return null;
}
function ready(r: Repl) {
  if (!r.job) return true;
  Ed.message('Scheme is evaluating; C-c C-c interrupts');
  return false;
}
function resetHistory(r: Repl) { r.historyIndex = -1; r.draft = ''; }
function clampPrompt(b: EdBuffer) {
  const r = repl;
  if (r?.buf === b && !r.job && b.pt >= r.start - PROMPT.length && b.pt < r.start) b.pt = r.start;
}
const priorClamp = H.clampPoint, priorPost = H.postCommand;
H.clampPoint = b => { priorClamp?.(b); clampPrompt(b); };
H.postCommand = (def, b, failed) => { priorPost?.(def, b, failed); clampPrompt(E.current); };

function finish(r: Repl, job: NonNullable<Repl['job']>, result: EdSchemeResult) {
  let kept = false;
  try {
    let text: string;
    try {
      if (result.quit) text = 'Interrupted';
      else if (result.error !== undefined) text = `Error: ${result.error}`;
      else text = result.printed ?? (result.value === undefined ? '' : S.writePreview(result.value));
    } catch (error) {
      writePrompt(r, `Error: ${S.liveErrorMessage(error)}`, job.draft);
      return;
    }
    writePrompt(r, text, job.draft);
    if (!result.quit && result.error === undefined) {
      const previous = r.result;
      r.result = result; kept = true;
      previous?.release?.();
    }
  } finally {
    r.job = null;
    if (!kept) result.release?.();
  }
}
function begin(r: Repl, req: Submission, source: boolean) {
  if (!ready(r)) return false;
  const b = r.buf, job = { draft: source ? b.rope.slice(r.start, b.rope.length) : '' };
  r.job = job;
  // The evaluator may complete in its initial slice. Freeze the input before presenting
  // any output or result, but leave the input untouched if the evaluator declines the job.
  let started = false;
  const start = () => {
    if (started) return;
    started = true;
    const ending = req.text.endsWith('\n') ? '' : '\n';
    if (source) {
      const name = (req.buf?.file ?? req.buf?.name ?? 'source').replace(/[\r\n]/g, ' ');
      const at = req.buf && req.start !== undefined ? `:${Ed.lineNoB(req.buf, req.start)}` : '';
      transcriptEdit(r, r.start, job.draft.length, `; from ${name}${at}\n` + req.text + ending);
    } else {
      append(r, ending);
      remember(req.text);
      resetHistory(r);
    }
    b.pt = b.rope.length; b.markActive = false; b.modified = false;
    Ed.clearUndo(b);
    if (E.current === b) E.noUndo = true;
  };
  // Coalesce writes from one evaluator slice without delaying output until evaluation ends.
  let pendingOutput = '';
  const flushOutput = () => {
    const text = pendingOutput; pendingOutput = '';
    if (text && repl === r && r.job === job) append(r, text);
  };
  let accepted: boolean;
  try {
    accepted = Dev.evaluate({ ...req, retainResult: true,
      output: text => {
        if (!text || repl !== r || r.job !== job) return;
        if (!pendingOutput) queueMicrotask(flushOutput);
        pendingOutput += text;
      },
      onResult: result => {
        if (repl !== r || r.job !== job) { result.release?.(); return; }
        try { start(); flushOutput(); }
        catch (error) {
          try { result.release?.(); }
          finally { finish(r, job, { error: S.liveErrorMessage(error) }); }
          return;
        }
        finish(r, job, result);
      },
    });
  } catch (e) {
    if (started && r.job === job) finish(r, job, { error: S.liveErrorMessage(e) });
    else r.job = null;
    throw e;
  }
  if (!accepted) { r.job = null; Ed.message('Scheme is already evaluating'); return false; }
  if (repl === r && r.job === job) start();
  return true;
}

function showRepl() {
  const r = ensureRepl(), b = r.buf;
  E.corfu = null;
  Ed.popToBuffer(b, true);
  b.pt = b.rope.length;
  if (!r.job && globalThis.EvilCore.stateOf(b) === 'normal') globalThis.EvilCore.enterInsert(b, 1, false);
  return b;
}
Ed.MODE_NAMES[MODE] = 'Scheme REPL';
Ed.modeParents.set(MODE, 'scheme-mode');
L.defvar(MODE + '-hook', L.NIL, 'Procedures called after entering Scheme REPL mode.');
CMD('scheme-repl', '', '', 'Open the live Scheme REPL. RET submits input, TAB completes, and C-c C-c interrupts.', showRepl);
CMD(MODE, '', '', 'Open the live Scheme REPL in its major mode.', showRepl);
CMD('scheme-repl-submit', '', '', 'Submit the current Scheme input, or continue on a new line if it is incomplete.', () => {
  const r = currentRepl();
  if (!r || !ready(r)) return false;
  const b = r.buf;
  if (b.pt < r.start) { b.pt = b.rope.length; return false; }
  const text = b.rope.slice(r.start, b.rope.length), parsed = S.readInput(text);
  if (!parsed.complete) { b.pt = b.rope.length; Ed.insertText(b, '\n'); }
  else if (parsed.empty) { writePrompt(r); resetHistory(r); E.noUndo = true; }
  else begin(r, { text, buf: b, start: r.start }, false);
  return false;
});
CMD('scheme-repl-newline', '*', '', 'Insert a newline in the current Scheme REPL input without submitting it.', () => {
  const r = currentRepl(); if (r && ready(r)) Ed.insertText(r.buf, '\n'); return false;
});
CMD('scheme-repl-interrupt', '', '', 'Interrupt the active Scheme evaluation.', () => {
  if (!Dev.interrupt()) Ed.message('No Scheme evaluation to interrupt');
  return false;
});
CMD('scheme-repl-inspect-last-result', '', '', 'Inspect the last successful Scheme REPL result.', () => {
  const r = currentRepl();
  if (r && ready(r)) {
    if (r.result?.inspect) r.result.inspect();
    else Ed.message('No Scheme REPL result to inspect');
  }
  return false;
});
function historyMove(d: number, arrow: boolean) {
  const r = currentRepl(); if (!r) return false;
  const b = r.buf, rope = b.rope, row = rope.lineOf(b.pt);
  if (arrow && (r.job || b.pt < r.start || (d > 0 ? row > rope.lineOf(r.start) : row < rope.lineOf(rope.length))))
    return L.call(d > 0 ? 'previous-line' : 'next-line', [1]);
  if (!ready(r)) return false;
  const list = entries(), i = Math.max(-1, Math.min(list.length - 1, r.historyIndex + d));
  if (i === r.historyIndex) { Ed.ding(); return false; }
  if (r.historyIndex === -1) r.draft = rope.slice(r.start, rope.length);
  Ed.replaceText(b, r.start, rope.length, i < 0 ? r.draft : list[i]);
  r.historyIndex = i;
  b.pt = rope.length; b.markActive = false;
  return false;
}
CMD('scheme-repl-previous-input', '', '', 'Recall the preceding Scheme REPL input.', () => historyMove(1, false));
CMD('scheme-repl-next-input', '', '', 'Recall the next Scheme REPL input or restore the pending draft.', () => historyMove(-1, false));
CMD('scheme-repl-up', '', '', 'Move up, or recall history at the first input line.', () => historyMove(1, true));
CMD('scheme-repl-down', '', '', 'Move down, or recall history at the last input line.', () => historyMove(-1, true));

async function bindingDocs() {
  const docs = new Map<string, string>();
  const note = (name: string, kind: string, doc?: string | null) => {
    const summary = doc?.split('\n', 1)[0];
    docs.set(name, summary ? `${kind}  ${summary}` : kind);
  };
  if (Dev.remoteEvaluate) {
    const reply = await Ed.sync.call({ cmd: 'apropos-list', args: [''] });
    if (!Array.isArray(reply.value)) { signal('user-error', reply.error?.report ?? 'Cannot read Scheme bindings from edwind'); return docs; }
    for (const entry of reply.value) if (entry && typeof entry.name === 'string' && typeof entry.kind === 'string')
      note(entry.name, entry.kind, typeof entry.doc === 'string' ? entry.doc : undefined);
  } else {
    for (const [name, box] of S.globals) {
      let v: SchemeValue;
      try { v = box.value; } catch { continue; }
      if (typeof v === 'function') {
        const proc = v as SchemeProcedure;
        note(name, proc.interactive === undefined ? 'function' : 'command', proc.doc);
      } else if (v !== undefined) note(name, 'variable', S.gdoc.get(name));
    }
    for (const name of S.macros.keys()) note(name, 'macro', S.gdoc.get(name));
  }
  return docs;
}
const TOKEN = /[^\s()[\]"';`,|]/u;
CMD('scheme-repl-complete', '*', '', 'Complete a bound Scheme name at point, showing candidate documentation.', async () => {
  const r = currentRepl(); if (!r || !ready(r)) return false;
  const b = r.buf, rope = b.rope, ver = b.ver;
  if (b.pt < r.start) { b.pt = rope.length; return false; }
  const st = globalThis.EvilCore.stateOf(b);
  const point = b.pt + ((st === 'normal' || st === 'motion' || st === 'visual') && b.pt < rope.length && TOKEN.test(rope.at(b.pt)!) ? 1 : 0);
  let a = point, z = point;
  while (a > r.start && TOKEN.test(rope.at(a - 1)!)) a--;
  while (z < rope.length && TOKEN.test(rope.at(z)!)) z++;
  const current = () => repl === r && !r.job && E.current === b && b.ver === ver;
  const docs = await bindingDocs();
  if (!current()) return false;
  const names = [...docs.keys()];
  const picked = await Ed.readMini('Complete Scheme name: ', rope.slice(a, point), () => names, {
    require: true, kind: 'scheme-repl-completion', annotate: n => docs.get(n) ?? '',
  });
  if (current()) {
    const text = S.write(intern(picked));
    Ed.replaceText(b, a, z, text); b.pt = a + text.length;
  }
  return false;
});

const map = new Ed.Keymap(MODE + '-map'), arrows = new Ed.Keymap(MODE + '-input-map');
L.set(MODE + '-map', map);
for (const [key, name] of [
  ['RET', 'submit'], ['C-j', 'newline'], ['TAB', 'complete'], ['C-SPC', 'complete'],
  ['C-c C-c', 'interrupt'], ['C-c C-i', 'inspect-last-result'], ['M-p', 'previous-input'], ['M-n', 'next-input'],
]) Ed.defineKey(map, key, intern(`scheme-repl-${name}`));
for (const [key, name] of [['<up>', 'up'], ['<down>', 'down']])
  Ed.defineKey(arrows, key, intern(`scheme-repl-${name}`));
// Insert and normal RET both have Evil bindings ahead of the major-mode map.
arrows.parent = map;
for (const state of ['normal', 'motion']) E.aux.set(`${MODE}:${state}`, map);
for (const state of ['insert', 'emacs']) E.aux.set(`${MODE}:${state}`, arrows);
globalThis.EvilCore.put('scheme-repl-submit', 'evil-repeat', intern('abort'));

const priorBufferKilled = H.bufferKilled;
H.bufferKilled = b => {
  priorBufferKilled?.(b);
  const r = repl;
  if (r?.buf !== b) return;
  repl = null;
  try { if (r.job) Dev.interrupt(); }
  finally { r.result?.release?.(); }
};
Dev.send = req => {
  const r = ensureRepl();
  if (begin(r, req, true) && repl === r) Ed.popToBuffer(r.buf, false).pt = r.buf.rope.length;
};
})();
