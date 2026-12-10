/* Formatting a buffer with an external program (docs/steps.md, "format-buffer"): the buffer's text on the
   formatter's standard input, what it prints on its standard output put in the buffer's place as a line diff
   (Ed.applyLineDiff), so point, the mark and every marker on a line the formatter leaves alone stay where they
   were, and the whole change is one undo step. Past the diff's budget (more than 1000 differing lines, or its
   work limit: Rope.diffLines in src/text.ts) the diff is one replacement of everything between the common
   prefix and suffix; then point, the windows' points and the markers inside it keep their line number and
   column, clamped (keepLines), which is their line only where the formatter changed no line count above them.

   The formatter of each major mode is an argv declared by define-formatter (scm/prog.scm), through
   %format-declare here. The argv is kept here, not in a Scheme variable, and a declaration made while the image
   replays is skipped, with a message: an argv the image set would otherwise run on the user's next SPC b f
   (R16.15). An element of the argv that is the symbol file stands for the buffer's file name, absolute, so it
   never reads as an option.

   The child is Ed.proc's: only the desktop runs it, in the file's directory. An arbitrary formatter can
   discover and execute project configuration even when its executable came from outside the checkout,
   so both manual formatting and format on save require project trust. C-g kills the formatter and
   quits; past FORMAT_TIMEOUT it is killed.

   Nothing in the buffer changes unless the formatter exited 0 with whole UTF-8 output within FORMAT_MAX_BYTES,
   printed something for a buffer that holds something, and the buffer did not change while it ran. Else the
   echo area says why, and what it wrote to its error output is in *Format Output*.

   format-on-save-mode (below) runs the same before a save the user typed. */
(function () {
'use strict';
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E, H = Ed.hooks;
const { signal, CMD, D } = L;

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

/* What a run of B's formatter came to: CHANGED when its output replaced the text, FAILED when the text was left
   because the formatter failed or the buffer changed or went meanwhile, and what to say (a failure without the
   words on what was left). */
interface FormatResult { changed: boolean; failed: boolean; msg: string }

async function runFormatter(b: EdBuffer, onSave = false, approved?: EdFormatSaveApproval): Promise<FormatResult> {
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
  // There is no generic no-config flag for user-defined formatter argv.
  const cwd = dir || '/', ver = b.ver, visited = b.file;
  if (!await Ed.proc.requestProjectTrust(cwd)) return { changed: false, failed: true, msg: `Formatting skipped: the project is untrusted` };
  const launch = await Ed.proc.toolFor(args, cwd, { requireTrust: true });
  approved?.check();
  if (b.file !== visited || Ed.changedSince(b, ver) || !E.buffers.includes(b))
    return { changed: false, failed: true, msg: `${b.name} changed before ${prog} started` };
  const text = b.text;
  const out: string[] = [], err: string[] = [];
  const p = Ed.proc.spawn(launch.argv, { cwd: dir || undefined, env: launch.env, clearEnv: launch.clearEnv,
    timeout: FORMAT_TIMEOUT, maxBytes: FORMAT_MAX_BYTES, lossy: false, onOut: s => { out.push(s); }, onErr: s => { err.push(s); } });
  try { if (text) p.write(text); p.closeStdin(); } catch (e) { p.kill('KILL'); throw e; }
  const x = await Ed.jobs.waitFor(p.exit, () => { p.kill('KILL'); });
  const result = out.join('');
  const left = (msg: string): FormatResult => ({ changed: false, failed: true, msg });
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
  if (result === text) return { changed: false, failed: false, msg: `${b.name} is formatted already (${prog})` };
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
  return { changed: true, failed: false, msg: `Formatted ${b.name} with ${prog}` };
}

async function formatBuffer(b: EdBuffer): Promise<boolean> {
  const r = await runFormatter(b);
  Ed.message(r.failed ? `${r.msg}; the buffer is left as it was` : r.msg);
  return r.changed;
}

/* ---------- format-on-save-mode: the formatter runs before a save the user typed ----------
   Saving is synchronous (save-buffer, and the callers that save and go straight on: vc's offer to save,
   C-x C-c's !), and a formatter is a child to wait for. So the formatting is done before a command
   that saves runs, when the command loop calls it (Ed.callInteractively asks hooks.formatOnSave, below): the
   current buffer for SPC f s, C-x C-s and M-x save-buffer, :w without a file name, :wq, :x and ZZ; every buffer
   they save for :wa, :wqa and :xa. A save from code formats nothing. A buffer is formatted when
   format-on-save-mode is on in it (per language: format-on-save-modes, scm/prog.scm), it is modified, writable
   and visits a file on this machine, its mode has a formatter and processes can start here; else it is saved
   as it is, with nothing said. A formatter that fails leaves the text as it was and the save goes on; once the
   command is done the echo area says why. C-g while one runs quits the command, nothing saved.
   The argv is still only define-formatter's, never the image's: turning the mode on starts no process, and
   the formatter starts on the user's own save. */
const MODE_VAR = 'format-on-save-enabled';
Ed.defineMinorMode({ name: 'format-on-save-mode', pretty: 'Format on save', doc: "Toggle formatting this buffer with its mode's formatter (format-buffer) before a save typed by the user: SPC f s, C-x C-s, :w, :wq, :x, ZZ, :wa. format-on-save-modes turns it on per language. The state is format-on-save-enabled." });

/* The buffers the command NAME, given ARGS, saves. */
const noFile = (a: SchemeValue) => a === undefined || a === false || a === L.NIL;
const SAVES: Record<string, (args: SchemeValue[]) => EdBuffer[]> = {
  'save-buffer': () => [E.current],
  'evil-write': a => (noFile(a[0]) ? [E.current] : []),
  'evil-save-and-quit': () => [E.current],
  'evil-save-modified-and-close': () => (E.current.modified ? [E.current] : []),
  'evil-write-all': () => E.buffers.slice(),
  'evil-save-and-quit-all': () => E.buffers.slice(),
};
const formatsOnSave = (b: EdBuffer) => L.truthy(Ed.localValue(b, MODE_VAR)) && b.modified && !b.readOnly
  && formatters.has(b.mode) && localFile(b) !== null && Ed.proc.available();

/* Formats each of BS in turn; what failed is said by the function it gives, called once the save is done. */
async function beforeSave(bs: EdBuffer[], approved?: EdFormatSaveApproval): Promise<() => void> {
  const why: string[] = [];
  for (const b of bs) {
    if (!E.buffers.includes(b) || !formatsOnSave(b)) continue;
    try {
      const r = await runFormatter(b, true, approved);
      if (r.failed) why.push(`${r.msg}; ${b.name} is saved as it was`);
    } catch (e) {
      if (L.isQuit(e)) throw e;
      why.push(`${Ed.errorText(e)}; ${b.name} is saved as it was`);
    }
  }
  return () => { if (why.length) Ed.message(why.join('; ')); };
}
H.formatOnSave = (name, args, approved) => {
  if (approved) return formatsOnSave(approved.source) ? beforeSave([approved.source], approved) : null;
  if (E.current.excerptList || Ed.listLanguageDisplay(E.current)) return null;
  const pick = SAVES[name];
  if (!pick) return null;
  const bs = pick(args);
  if (bs.length === 1 && bs[0].excerpt) {
    Ed.checkExcerptSave(bs[0]);
    if (!Ed.excerptBounds(bs[0])) return null;
    bs[0] = bs[0].excerpt.source!;
  }
  const targets = bs.filter(formatsOnSave);
  return targets.length ? beforeSave(targets) : null;
};

D('%format-declare', 'MODES COMMAND', 'Declare COMMAND (an argv, or #f) the formatter of MODES (define-formatter, scm/prog.scm).',
  ([m, c]: SchemeValue[]) => declare(m, c));

CMD('format-buffer', '', '', "Format the buffer with its major mode's formatter (define-formatter), run in the file's directory with the buffer's text on its standard input (SPC b f). Its output takes the buffer's place line by line, so point stays on an unchanged line (past 1000 changed lines, on its line number); nothing changes when it fails.",
  async () => formatBuffer(E.current));
})();
