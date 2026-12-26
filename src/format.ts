/* Formatting a buffer with an external program (docs/steps.md, "format-buffer"), the host half: the formatter's
   declaration, its launch and the line diff that applies its output. The commands, format-on-save-mode, which
   saves format which buffers and the messages are Scheme (scm/prog.scm, docs/scheme-moves.md).

   The formatter's output takes the buffer's place as a line diff (Ed.applyLineDiff), so point, the mark and every
   marker on a line the formatter leaves alone stay where they were, and the change is one undo step. Past the diff's
   budget (more than 1000 differing lines, or its work limit: Rope.diffLines in src/text.ts) the diff is one
   replacement between the common prefix and suffix; then point, the windows' points and the markers inside it keep
   their line number and column, clamped (keepLines).

   The formatter of each major mode is an argv declared by define-formatter through %format-declare. It is kept
   here, never in a Scheme variable, and a declaration made while the image replays is skipped, with a message: an
   argv the image set would otherwise run on the user's next SPC b f (R16.15). The symbol file in it stands for the
   buffer's file name, absolute. Scheme names no program, argument or buffer: %format-buffer runs the current
   buffer's formatter on it.

   The child is Ed.proc's: only the desktop runs it, in the file's directory, and only with project trust, since a
   formatter can discover and execute project configuration. C-g kills it and quits; past FORMAT_TIMEOUT it is
   killed. Nothing in the buffer changes unless it exited 0 with whole UTF-8 output within FORMAT_MAX_BYTES, printed
   something for a buffer that holds something, and the buffer did not change while it ran; its error output is in
   *Format Output*. */
(function () {
'use strict';
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E, H = Ed.hooks;
const { signal, D } = L;

/* How long a formatter may run, and how much it may print (output and error together). */
const FORMAT_TIMEOUT = 30_000;
const FORMAT_MAX_BYTES = 16 * 1024 * 1024;
const OUTPUT = '*Format Output*';
const ESC = /\x1b\[[0-?]*[ -/]*[@-~]/g;
let outputBuffer: EdBuffer | null = null;

/* An argv element: a string as it is, or FILE for the buffer's file name. */
const FILE = Symbol('file');
type Arg = string | typeof FILE;
/* By major mode: its formatter's argv. */
const formatters = new Map<string, Arg[]>();

/* MODES (a mode, or a list of them) formatted by COMMAND (an argv, or #f for none). False when skipped. */
function declare(modes: SchemeValue, command: SchemeValue): boolean {
  const list = (v: SchemeValue) => { try { return L.arr(v) as unknown[]; } catch { return null; } };
  const given = modes instanceof L.S.Sym ? [modes] : list(modes);
  if (!given || !given.length || given.some(m => !(m instanceof L.S.Sym))) signal('error', 'define-formatter: the modes are not a mode or a non-empty list of modes:', modes);
  const ms = given!.map(m => (m as { name: string }).name);
  if (command === false) { for (const m of ms) formatters.delete(m); return true; }
  const argv = list(command);
  if (!argv || !argv.length || typeof argv[0] !== 'string' || !argv[0]
      || argv.some(a => typeof a !== 'string' && !(a instanceof L.S.Sym && a.name === 'file')))
    signal('error', 'define-formatter: the command is not a list of strings (and the symbol file), the program first, for', modes);
  if (Ed.proc.replaying()) {
    Ed.message(`define-formatter: ${ms.join(' ')} is not declared while the image replays`);
    return false;
  }
  const args: Arg[] = argv!.map(a => (typeof a === 'string' ? a : FILE));
  for (const m of ms) formatters.set(m, args);
  return true;
}

const parentOf = (p: string) => { const k = p.replace(/\/+$/, '').lastIndexOf('/'); return k <= 0 ? '/' : p.slice(0, k); };
/* B's file, absolute, when it is on this machine: not an SSH file or one of edwind's. */
function localFile(b: EdBuffer): string | null {
  const f = Ed.host.files;
  if (!b.file || b.shared || H.remoteFiles?.isPath(b.file)) return null;
  if (Ed.sync && Ed.sync.started && H.servedPath && H.servedPath(b.file)) return null;
  const p = f ? f.resolve(b.file) : b.file;
  return p.startsWith('/') ? p : null;
}

/* Its error output, without colours, in *Format Output*; its first non-blank line, or ''. */
function keepError(err: string): string {
  const text = err.replace(ESC, '').replace(/\r\n/g, '\n');
  if (!outputBuffer || !E.buffers.includes(outputBuffer) || outputBuffer.modified) {
    const name = Ed.getBuffer(OUTPUT) ? L.call('generate-new-buffer-name', [OUTPUT]) as string : OUTPUT;
    outputBuffer = Ed.getBufferCreate(name);
  }
  const o = outputBuffer;
  o.readOnly = false; o.text = text; o.pt = 0; o.modified = false; Ed.clearUndo(o); Ed.clearEditLog(o);
  o.mode = 'special-mode'; o.readOnly = true;
  const line = text.split('\n').map(l => l.trim()).find(l => l) || '';
  return line;
}

/* Offsets of the line starts of S. */
function lineStarts(s: string): number[] {
  const out = [0];
  for (let k = s.indexOf('\n'); k >= 0; k = s.indexOf('\n', k + 1)) out.push(k + 1);
  return out;
}
/* B's positions (point, the points of the windows on it, its markers) as they are in its text OLD, and a
   function that, when APPLIED (Ed.applyLineDiff's ops, giving NOW) is one replacement, puts each of them that
   was strictly inside it at its line number and column in NOW, clamped to that line and to the replacement.
   The diff is one replacement past its budget; a single hunk is one too, and the rule serves it as well. */
function keepLines(b: EdBuffer, old: string) {
  const ws = Ed.allWindows().filter(w => w.buffer === b);
  const pt = b.pt, wpts = ws.map(w => w.pt), marks = [...b.markers].map(m => [m, m.pos] as const);
  return (applied: EdAppliedOp[], now: string) => {
    if (applied.length !== 1) return;
    const [pos, removed, ins] = applied[0], end = pos + removed.length;
    const inside = (p: number | null): p is number => p !== null && p > pos && p < end;
    const a = lineStarts(old), n = lineStarts(now);
    const move = (p: number) => {
      let lo = 0, hi = a.length - 1;
      while (lo < hi) { const m = (lo + hi + 1) >> 1; if (a[m] <= p) lo = m; else hi = m - 1; }
      const line = Math.min(lo, n.length - 1), eol = line + 1 < n.length ? n[line + 1] - 1 : now.length;
      return Math.max(pos, Math.min(pos + ins.length, n[line] + (p - a[lo]), eol));
    };
    if (inside(pt)) b.pt = move(pt);
    ws.forEach((w, i) => { if (inside(wpts[i])) w.pt = move(wpts[i]); });
    for (const [m, p] of marks) if (inside(p) && m.pos !== null) m.pos = move(p);
  };
}

/* What a run of B's formatter came to: FORMATTED when its output replaced the text, UNCHANGED when it printed the
   text back, FAILED when the text was left because the formatter failed or the buffer changed or went meanwhile;
   PROG names the program and WHY, for FAILED, what happened. Scheme says it (scm/prog.scm). */
interface FormatResult { kind: 'formatted' | 'unchanged' | 'failed'; prog: string; why: string }

/* The checks made before anything waits, which refuse by signalling; then the run itself. ON-SAVE (the hook below,
   never Scheme) lets a file save format a note whose point is in a fence body. */
function prepareFormat(b: EdBuffer, onSave = false, approved?: EdFormatSaveApproval): () => Promise<FormatResult> {
  // Unknown fence languages have no inline facade. The explicit command still
  // cannot hand their note to a formatter; an intentional file save can.
  const body = !onSave && !b.excerpt && H.fenceBody?.(b, b.pt);
  if (b.excerpt || b.excerptList || body && b.pt >= body.start && b.pt < body.close)
    signal('user-error', 'Visit the source outside the fence to run a file formatter');
  const why = Ed.proc.refusal();
  if (why) signal('process-error', `format-buffer: ${why}`);
  if (H.remoteFiles?.isPath(b.file)) signal('user-error', 'format-buffer: local formatters do not run on SSH files');
  Ed.checkRO(b);
  const argv = formatters.get(b.mode);
  if (!argv) signal('user-error', `No formatter for ${b.mode} (define-formatter declares one)`);
  const file = localFile(b);
  const prog = argv![0] as string;   /* a string: declare refuses another first element */
  if (argv!.includes(FILE) && !file) signal('user-error', `${prog} needs the buffer's file name, and this buffer has none on this machine`);
  const args = argv!.map(a => (a === FILE ? file! : a));
  const files = Ed.host.files;
  const dir = file ? parentOf(file) : files ? files.cwd : null;
  if (dir && files && !files.exists(dir)) signal('user-error', `${prog} runs in ${dir}, which does not exist yet; create it first`);
  return () => runFormatter(b, prog, args, dir, onSave, approved);
}

async function runFormatter(b: EdBuffer, prog: string, args: string[], dir: string | null, onSave: boolean,
    approved?: EdFormatSaveApproval): Promise<FormatResult> {
  // There is no generic no-config flag for user-defined formatter argv.
  const cwd = dir || '/', ver = b.ver, visited = b.file;
  const left = (why: string): FormatResult => ({ kind: 'failed', prog, why });
  if (!await Ed.proc.requestProjectTrust(cwd)) return left('Formatting skipped: the project is untrusted');
  const launch = await Ed.proc.toolFor(args, cwd, { requireTrust: true });
  approved?.check();
  if (b.file !== visited || Ed.changedSince(b, ver) || !E.buffers.includes(b)) return left(`${b.name} changed before ${prog} started`);
  const text = b.text;
  const out: string[] = [], err: string[] = [];
  const p = Ed.proc.spawn(launch.argv, { cwd: dir || undefined, env: launch.env, clearEnv: launch.clearEnv,
    timeout: FORMAT_TIMEOUT, maxBytes: FORMAT_MAX_BYTES, lossy: false, onOut: s => { out.push(s); }, onErr: s => { err.push(s); } });
  try { if (text) p.write(text); p.closeStdin(); } catch (e) { p.kill('KILL'); throw e; }
  const x = await Ed.jobs.waitFor(p.exit, () => { p.kill('KILL'); });
  const result = out.join('');
  const failed = (msg: string) => { const line = keepError(err.join('')); return left(line ? `${msg}: ${line}` : msg); };
  if (x.error) return failed(`${prog} stopped: ${x.error}`);
  if (x.timedOut) return failed(`${prog} took longer than ${FORMAT_TIMEOUT / 1000} s`);
  if (x.truncated) return failed(`${prog} printed more than ${FORMAT_MAX_BYTES / 1024 / 1024} MiB`);
  if (x.signal) return failed(`${prog} was killed by ${x.signal}`);
  if (x.code !== 0) return failed(`${prog} exited with code ${x.code}`);
  if (x.stdoutComplete === false) return failed(`${prog} stopped before closing its output`);
  if (!result && text.trim()) return failed(`${prog} printed nothing`);
  if (!E.buffers.includes(b)) return left(`${b.name} was killed while ${prog} ran`);
  if (b.file !== visited) return left(`${b.name} changed its visited file while ${prog} ran`);
  if (Ed.changedSince(b, ver)) return left(`${b.name} changed while ${prog} ran`);
  if (result === text) return { kind: 'unchanged', prog, why: '' };
  approved?.check();
  Ed.checkRO(b);
  // The save's undo snapshot starts after formatting, even in the current buffer.
  const record = (onSave || b !== E.current) && !b.shared && !E.suppressUndo;
  if (record) Ed.flushPendingUndo(b);
  const before = record ? Ed.snap(b) : null;
  const keep = keepLines(b, text), applied = Ed.applyLineDiff(b, result);
  keep(applied, result);
  if (applied.length) b.modified = true;
  if (before) Ed.recordUndo(b, before, false);
  approved?.changed();
  return { kind: 'formatted', prog, why: '' };
}

/* ---------- format on save: the command loop (Ed.callInteractively) and a save from an excerpt list
   (saveListSource) call this hook before a save the user typed. The host decides which buffers the save writes and
   whether each may be formatted; Scheme (scm/prog.scm) may only narrow that: format-on-save-commands drops commands,
   format-on-save-buffer? vetoes buffers, format-on-save-report words the failures. An error in that policy saves
   unformatted and is reported once the command is done; only a quit stops the save. */
const MODE_VAR = 'format-on-save-enabled';
/* The buffers the command NAME, given ARGS, saves. */
const noFile = (a: SchemeValue) => a === undefined || a === false || a === L.NIL;
/* A :w to another file, or of a part, which is refused, does not save the buffer. */
const own = ([file, , beg, end]: SchemeValue[]) => (noFile(file) && (noFile(beg) || beg === 1 && end === E.current.rope.length + 1) ? [E.current] : []);
const SAVES: Record<string, (args: SchemeValue[]) => EdBuffer[]> = {
  'save-buffer': () => [E.current],
  'evil-write': own,
  'evil-save-and-quit': own,
  'evil-save-modified-and-close': a => (E.current.modified ? own(a) : []),
  'evil-write-all': () => E.buffers.slice(),
  'evil-save-and-quit-all': () => E.buffers.slice(),
};
const eligible = (b: EdBuffer) => E.buffers.includes(b) && L.truthy(Ed.localValue(b, MODE_VAR)) && b.modified && !b.readOnly
  && formatters.has(b.mode) && localFile(b) !== null && Ed.proc.available();
/* Whether Scheme's format-on-save-commands still lists NAME. */
function listed(name: string): boolean {
  for (let p = L.get('format-on-save-commands') as SchemeValue; p instanceof L.S.Pair; p = p.cdr)
    if (p.car instanceof L.S.Sym && p.car.name === name) return true;
  return false;
}

/* Formats each of BS in turn; what failed is said by the function it gives, called once the save is done. */
async function beforeSave(bs: EdBuffer[], wants: (b: EdBuffer) => boolean, errors: unknown[],
    approved?: EdFormatSaveApproval): Promise<() => void> {
  const why: SchemeValue[] = [];
  for (const b of bs) {
    if (!wants(b)) continue;
    try {
      const r = await prepareFormat(b, true, approved)();
      if (r.kind === 'failed') why.push(new L.S.Pair(b.name, r.why));
    } catch (e) {
      if (L.isQuit(e)) throw e;
      why.push(new L.S.Pair(b.name, Ed.errorText(e)));
    }
  }
  return () => {
    for (const e of errors) Ed.reportError(e);
    if (!why.length) return;
    try { L.call('format-on-save-report', [L.listOf(why)]); } catch (e) { if (!L.isQuit(e)) Ed.reportError(e); }
  };
}
H.formatOnSave = (name, args, approved) => {
  const saves = SAVES[name];
  if (!saves) return null;
  const errors: unknown[] = [];
  const guard = <T>(f: () => T, no: T): T => {
    try { return f(); } catch (e) { if (L.isQuit(e)) throw e; errors.push(e); return no; }
  };
  const wants = (b: EdBuffer) => eligible(b) && guard(() => L.truthy(L.call('format-on-save-buffer?', [b])), false);
  const reportOnly = () => (errors.length ? Promise.resolve(() => { for (const e of errors) Ed.reportError(e); }) : null);
  if (!guard(() => listed(name), false)) return reportOnly();
  let bs: EdBuffer[];
  if (approved) bs = [approved.source];
  else {
    if (E.current.excerptList || Ed.listLanguageDisplay(E.current)) return null;
    bs = saves(args);
    if (bs.length === 1 && bs[0].excerpt) {
      Ed.checkExcerptSave(bs[0]);
      if (!Ed.excerptBounds(bs[0])) return null;
      bs[0] = bs[0].excerpt.source!;
    }
  }
  const targets = bs.filter(wants);
  return targets.length ? beforeSave(targets, wants, errors, approved) : reportOnly();
};

D('%format-declare', 'MODES COMMAND', 'Declare COMMAND (an argv, or #f) the formatter of MODES (define-formatter, scm/prog.scm).',
  ([m, c]: SchemeValue[]) => declare(m, c));
D('%format-ready?', 'BUFFER', "#t when BUFFER's major mode has a formatter, BUFFER visits a file on this machine and processes can start here. Starts nothing.",
  ([b]: SchemeValue[]) => E.buffers.includes(b as EdBuffer) && formatters.has((b as EdBuffer).mode) && localFile(b as EdBuffer) !== null && Ed.proc.available());

/* format-buffer (scm/prog.scm) runs this: the current buffer's formatter, the one define-formatter declared for its
   mode, on the current buffer. The refusals come before anything waits, so they reach any caller; the run needs a
   caller that can wait. */
const FORMAT_DOC = "Run the current buffer's formatter (define-formatter) on it and apply its output as a line diff: #(KIND PROGRAM WHY), KIND formatted, unchanged or failed (text left as it was), WHY what happened when it failed. Refuses, starting nothing, a buffer that is read-only, an excerpt or has no formatter, while the image replays or where processes cannot start. Needs a cooperative command.";
const formatPrim = L.D<SchemeProcedure>('%format-buffer', '', FORMAT_DOC, (args: SchemeValue[]) => {
  if (args.length) return signal('wrong-number-of-arguments', '%format-buffer', args.length);
  prepareFormat(E.current);
  return signal('cannot-block', '%format-buffer: this caller cannot wait; call format-buffer interactively');
});
formatPrim.gen = function* (args: SchemeValue[]) {
  if (args.length) return signal('wrong-number-of-arguments', '%format-buffer', args.length);
  const run = prepareFormat(E.current);
  if (!L.S.canSuspendHere()) return signal('cannot-block', '%format-buffer: this caller cannot wait; call format-buffer interactively');
  const r = (yield new L.S.Block(run(), '%format-buffer')) as FormatResult;
  return [L.intern(r.kind), r.prog, r.why] as SchemeValue;
};
})();
