/* Protected transcript, live evaluator dispatch and result lifetime. scheme-repl.scm owns the UI. */
(function () {
'use strict';
const Ed = globalThis.Ed, E = Ed.E, H = Ed.hooks, L = globalThis.L, Dev = globalThis.EdSchemeDev;
const { D, intern, signal } = L, S = L.S;
const NAME = '*Scheme REPL*', MODE = 'scheme-repl-mode';
const HISTORY_KEY = 'edwin:scheme-repl-history', HISTORY_LIMIT = 100;
type Submission = Pick<EdSchemeRequest, 'text' | 'buf' | 'start'>;
interface Repl {
  buf: EdBuffer;
  start: number;
  writing: boolean;
  job: { draft: string } | null;
  promptWidth: number;
  result?: EdSchemeResult;
}
let repl: Repl | null = null;

function decodeHistory(text: string | null) {
  try {
    const saved: unknown = JSON.parse(text ?? 'null');
    if (Array.isArray(saved)) return saved.filter((s): s is string => typeof s === 'string').slice(0, HISTORY_LIMIT);
  } catch { /* Unreadable history starts empty. */ }
  return [];
}
D('%repl-stored-inputs', '', 'A detached vector of persisted inputs, newest first.', () => {
  try { return decodeHistory((Ed.host.pageStorage ?? Ed.host.storage).get(HISTORY_KEY)); }
  catch { return []; }
});
function storeInput(text: string) {
  const storage = Ed.host.pageStorage ?? Ed.host.storage;
  const update = (saved: string | null) => {
    const list = decodeHistory(saved);
    if (list[0] !== text) { if (list.length === HISTORY_LIMIT) list.pop(); list.unshift(text); }
    return JSON.stringify(list);
  };
  try {
    if (storage.update) {
      const committed = storage.update(HISTORY_KEY, update);
      if (committed) void committed.catch(() => { /* Keep the in-memory history. */ });
    } else storage.set(HISTORY_KEY, update(storage.get(HISTORY_KEY)));
  } catch { /* Keep the in-memory history. */ }
}
D('%repl-store-input!', 'TEXT', 'Prepend TEXT to the bounded history against its latest committed contents.', ([arg]: SchemeValue[]) => {
  storeInput(S.str(arg)); return false;
});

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
function writePrompt(r: Repl, kind = 'empty', text = '', draft = '') {
  const { rope } = r.buf, job = r.job;
  const body = S.str(L.call('scheme-repl--entry', [intern(kind), text, !rope.length || rope.at(rope.length - 1) === '\n']));
  const prompt = S.str(L.get('scheme-repl-prompt'));
  if (repl !== r || r.job !== job) return;
  append(r, body + prompt + draft);
  r.promptWidth = prompt.length;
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
  L.call('scheme-repl--setup', [b]);
  const r = repl = { buf: b, start: 0, writing: false, job: null, promptWidth: 0 };
  writePrompt(r);
  return r;
}
function currentRepl(): Repl {
  return repl?.buf === E.current ? repl : signal('user-error', 'Not in the Scheme REPL');
}
function clampPrompt(b: EdBuffer) {
  const r = repl;
  if (r?.buf === b && !r.job && b.pt >= r.start - r.promptWidth && b.pt < r.start) b.pt = r.start;
}
const priorClamp = H.clampPoint, priorPost = H.postCommand;
H.clampPoint = b => { priorClamp?.(b); clampPrompt(b); };
H.postCommand = (def, b, failed) => { priorPost?.(def, b, failed); clampPrompt(E.current); };

function finish(r: Repl, job: NonNullable<Repl['job']>, result: EdSchemeResult) {
  let kept = false;
  try {
    let text: string;
    try {
      text = result.error ?? result.printed ?? (result.value === undefined ? '' : S.writePreview(result.value));
    } catch (error) {
      writePrompt(r, 'error', S.liveErrorMessage(error), job.draft);
      return;
    }
    writePrompt(r, result.quit ? 'quit' : result.error !== undefined ? 'error' : 'value', text, job.draft);
    if (repl === r && !result.quit && result.error === undefined) {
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
  if (r.job) { L.call('scheme-repl--busy'); return false; }
  const b = r.buf, job = { draft: source ? b.rope.slice(r.start, b.rope.length) : '' };
  r.job = job;
  // The evaluator may complete in its initial slice. Freeze the input before presenting
  // any output or result, but leave the input untouched if the evaluator declines the job.
  let started = false;
  const start = () => {
    if (started) return;
    started = true;
    const name = source ? req.buf?.file || req.buf?.name || 'source' : false;
    const line = req.buf && req.start !== undefined && source ? Ed.lineNoB(req.buf, req.start) : false;
    const header = S.str(L.call('scheme-repl--submission', [req.text, name, line]));
    if (repl !== r || r.job !== job) return;
    transcriptEdit(r, source ? r.start : b.rope.length, job.draft.length, header);
    r.start = b.rope.length;
    if (!source) L.call('scheme-repl--remember!', [b, req.text]);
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
  if (!accepted) { r.job = null; L.call('scheme-repl--declined'); return false; }
  if (repl === r && r.job === job) start();
  return true;
}

D('%repl-buffer', '', 'The live transcript owner; create a fresh buffer if necessary.', () => ensureRepl().buf);
D('%repl-input-start', '', 'First editable gap in this transcript, or #f while evaluating.', () => {
  const r = currentRepl(); return r.job ? false : r.start + 1;
});
D('%repl-input', '', 'The entire input field, independent of the displayed restriction.', () => {
  const r = currentRepl(); return r.buf.rope.slice(r.start, r.buf.rope.length);
});
D('%repl-replace-input!', 'TEXT', 'Replace only the unprotected input field; move the caret to its end.', ([text]: SchemeValue[]) => {
  const r = currentRepl(), b = r.buf;
  if (!r.job) { Ed.replaceText(b, r.start, b.rope.length, S.str(text)); b.pt = b.rope.length; b.markActive = false; }
  return false;
});
D('%repl-input-kind', 'TEXT', 'Classify input with the evaluator reader, without evaluating it.', ([text]: SchemeValue[]) => {
  const parsed = S.readInput(S.str(text));
  return intern(!parsed.complete ? 'incomplete' : parsed.empty ? 'empty' : 'form');
});
D('%repl-new-prompt!', '', 'Publish an empty prompt and seal the preceding input.', () => {
  const r = currentRepl();
  if (!r.job) { writePrompt(r); E.noUndo = true; }
  return false;
});
D('%repl-evaluate!', 'TEXT', 'Dispatch input without waiting for the evaluation. C-g stays with the host.', ([text]: SchemeValue[]) => {
  const r = currentRepl(); return begin(r, { text: S.str(text), buf: r.buf, start: r.start }, false);
});
D('%repl-interrupt!', '', 'Interrupt the active live evaluation, if any.', () => Dev.interrupt());
D('%repl-inspect!', '', 'Inspect the retained result without handing it to the caller.', () => {
  const r = currentRepl(); if (r.job || !r.result?.inspect) return false;
  r.result.inspect(); return true;
});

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
Ed.blockingEditorPrimitive('%repl-bindings', '', 'Detached completion names and first-line docs from the evaluating image.', bindingDocs);
const TOKEN = /[^\s()[\]"';`,|]/u;
D('%repl-name-span', '', 'Return the start, input prefix and end of the name at the REPL caret.', () => {
  const r = currentRepl(), b = r.buf, rope = b.rope;
  if (r.job || b.pt < r.start) return false;
  const st = globalThis.EvilCore.stateOf(b);
  const point = b.pt + ((st === 'normal' || st === 'motion' || st === 'visual') && b.pt < rope.length && TOKEN.test(rope.at(b.pt)!) ? 1 : 0);
  let a = point, z = point;
  while (a > r.start && TOKEN.test(rope.at(a - 1)!)) a--;
  while (z < rope.length && TOKEN.test(rope.at(z)!)) z++;
  return [a + 1, rope.slice(a, point), z + 1];
});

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
  if (begin(r, req, true) && repl === r) L.call('scheme-repl--display-sent', [r.buf]);
};
})();
