/* The compilation stream pins the approved directory, supervises the process group and
   issues bounded pages. scm/compilation.scm consumes them and owns the displayed run.
   The host commits output only to its unchanged report, and retains the actual parsed
   places separately from their Scheme presentation. */
/*

   grep (M-s g) is the same with its own buffer and run. Supported literal ripgrep commands supply JSON match
   records; other shell commands supply navigation rows FILE:LINE:[COLUMN:]TEXT but cannot write back. The
   shell's standard input is /dev/null: rg given no path searches a pipe on its input instead of the directory.

   Finished, checked grep results can be edited. Their private row extents and search receipts, not the
   displayed paths, feed a buffer lifecycle plan. Scheme owns the entry, confirmation and abort commands.

   The shell commands (M-!, M-&, M-|, :! and the ! operator) run here too, the last part of this file: M-& is a
   third kind of run, into *Async Shell Command*; the others wait for their child and show its output, or filter
   text through it. */
(function () {
'use strict';
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E, H = Ed.hooks;
const { intern, signal, CMD, D, listOf } = L;
const cur = () => E.current;

const MAX_LINES = 20000;
const MAX_CHARS = 4 * 1024 * 1024;
const FLUSH_MS = 30;
/* How far past the bound a cut looks for a line start before it cuts mid-line. */
const LINE_SLACK = 64 * 1024;
/* What a shell line starts with when its standard input is /dev/null: rg given no path searches a pipe on its
   standard input (even a closed one) instead of the directory. */
const DEV_NULL = 'exec </dev/null\n';
const DROPPED = `[Earlier output dropped: the last ${MAX_LINES} lines and ${MAX_CHARS / 1024 / 1024} MiB are kept]\n`;

L.defvar('grep-command', 'rg -nSH --no-heading --column ', 'The command grep (M-s g) offers.');
Ed.MODE_NAMES['grep-mode'] = 'Grep';
Ed.modeParents.set('grep-mode', 'compilation-mode');

/* What a compilation, a grep and an async shell command differ in: the buffer, its mode, the words its lines use,
   how its output is read, whether it feeds the error list and has a header, whether its standard input is
   /dev/null, and what its exit status means. */
interface Kind { buffer: string; mode: string; word: string; label: string; owner: string; read: Reader; restarts: boolean; errors: boolean; header: boolean; devNull: boolean; ending(x: EdProcExit, r: Run): string }
interface GrepCommand { args: string[]; columns: boolean; perMatch: boolean }
/* One raw rg record can contain many submatches, whether or not --vimgrep repeated its display row. */
interface GrepHitLine { row: EdGrepRow; label: string; first: number; ranges: number[]; latin: boolean }
interface GrepExcerptSearch {
  output: WeakRef<EdBuffer>; ver: number;
  lines: GrepHitLine[]; count: number; stamps: Map<string, string | null>; token: SchemeValue[];
}
const grepExcerpts = new WeakMap<EdBuffer, GrepExcerptSearch>();
/* Keep the refresh recipe but not an obsolete result set (or killed output buffer) alive from a view. */
interface AuxPin extends Pin { backend: EdHostProc }
interface AuxRecipe { command: string; dir: string | null; pin: AuxPin }
const dropPin = (pin: Pin) => { if (!--pin.refs) pin.cwd.close(); };
interface ExcerptLease { pin: AuxPin; leases: Set<ExcerptLease> }
const frameLeases = new WeakMap<EdFrameState, Set<ExcerptLease>>();
function dropExcerpt(lease: ExcerptLease) { if (lease.leases.delete(lease)) dropPin(lease.pin); }
const excerptPins = new FinalizationRegistry<ExcerptLease>(dropExcerpt);
const grepRecipes = new WeakMap<SchemeValue[], AuxRecipe & { output: WeakRef<EdBuffer>; frame: WeakRef<EdFrameState> }>();
interface GrepStream {
  inventory: GrepInventory | null;
  cmd: GrepCommand; rows: EdGrepRow[]; stamps: Map<string, string | null>; carry: string; err: string;
  hits: GrepHitLine[]; hitCount: number;
  nextLine: number; skipping: boolean; invalid: boolean; summary: boolean;
}
/* The run of a kind its output buffer shows now. */
interface Output { buffer: EdBuffer; head: number; lines: number; cut: boolean }
interface Run extends Output, AuxRecipe { kind: Kind; frame: EdFrameState; name: string; proc: EdProc | null; started: number; pending: string; carry: string; timer: number | null; ended: boolean; parse: Parse; owner: string; grep: GrepStream | null }
const auxFrames = new WeakMap<EdFrameState, Map<Kind, Run>>();
const auxBuffers = new WeakMap<EdBuffer, Run>();
const published = (kind: Kind, frame = Ed.frameContext()) => auxFrames.get(frame)?.get(kind);
let gens = 0;
/* A name or mode alone never proves ownership: users can create or repurpose output buffers. */
const ownedOutput = new WeakMap<EdBuffer, { name: string; ver: number }>();
const outputBuffers = new Map<string, EdBuffer>();
function chooseOutput(name: string) {
  const b = outputBuffers.get(name);
  return b && reusableOutput(b) ? b : Ed.freshBuffer(name);
}
function publishOutput(name: string, b: EdBuffer) {
  if (!Ed.bufferLive(b)) Ed.registerBuffer(b);
  ownedOutput.set(b, { name, ver: b.ver }); outputBuffers.set(name, b);
  return b;
}
function outputBuffer(name: string) {
  return publishOutput(name, chooseOutput(name));
}
function reusableOutput(b: EdBuffer) {
  return !grepDrafts.has(b) && !b.modified && !b.file && !b.shared && ownedOutput.get(b)?.ver === b.ver && E.buffers.includes(b);
}

const pad = (n: number) => String(n).padStart(2, '0');
function stamp(ms: number) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function abbr(dir: string) {
  const home = Ed.host.dirs ? Ed.host.dirs.home.replace(/\/$/, '') : '';
  return home && (dir === home || dir.startsWith(home + '/')) ? '~' + dir.slice(home.length) : dir;
}
const parentOf = (p: string) => { const k = p.replace(/\/+$/, '').lastIndexOf('/'); return k <= 0 ? '/' : p.slice(0, k); };
const join = (d: string, n: string) => (d.endsWith('/') ? d + n : d + '/' + n);
const MAX_PATH = 4096;
function boundedDirectory(dir: string | null) {
  if (dir && dir.length > MAX_PATH) signal('process-error', 'The command directory path is too long');
  return dir;
}

/* Where a compilation started from buffer B runs: the project around B's directory (the nearest directory up
   from it with a .git or a .jj), else that directory; a grep, B's directory itself (PROJECT false). B's
   directory is its listing's, or its file's; a path on edwind's machine (a note, a served listing) is not this
   machine's, so then the program's own directory. *compilation* and *grep* have neither: theirs is the directory
   their run started in, so a grep from *grep* searches where the last one did. Null where there is no file system
   (no host.files): the child starts where the program runs. An SSH directory is returned without consulting
   the local file system, so local callers can refuse it rather than silently running in the program's cwd. */
function directoryFor(b: EdBuffer, project: boolean): string | null {
  const listed = b.directory, ran = b.compile;
  const path = ran?.dir ?? listed?.dir ?? b.file, remote = H.remoteFiles;
  if (remote?.isPath(path)) return ran?.dir != null || listed?.dir != null ? path : remote.parent(path);
  const f = Ed.host.files;
  if (!f) return null;
  const served = Ed.sync?.started ? H.servedPath : null;
  let d: string | null = null;
  if (ran && typeof ran.dir === 'string') d = ran.dir;
  else if (listed && typeof listed.dir === 'string' && !served?.(listed.dir)) d = boundedDirectory(f.resolve(listed.dir));
  else if (b.file && !b.shared && !served?.(b.file)) d = parentOf(boundedDirectory(f.resolve(b.file))!);
  if (!d) return boundedDirectory(f.cwd);
  return project ? projectDirectory(f, d) : boundedDirectory(d);
}
function projectDirectory(f: EdHostFiles, d: string) {
  boundedDirectory(d);
  for (let p = d; ; p = parentOf(p)) {
    if (f.exists(join(p, '.git')) || f.exists(join(p, '.jj'))) return p;
    if (p === '/') return d;
  }
}
function checkLocalDirectory(dir: string | null) {
  boundedDirectory(dir);
  if (H.remoteFiles?.isPath(dir)) signal('process-error', 'Local commands cannot run in an SSH directory');
}

/* Terminal escapes (colours, cursor moves, titles) are not shown. A carriage return starts its line again, as on
   a terminal: of each line only the text after its last \r stays (a progress line shows its last state), and \r\n
   is a newline. A grep's output is the text of files, not a terminal's (its kind does not restart lines): there
   \r\n is a newline and any other \r a character of its line, shown as ^M, so a matched line holding one keeps
   its FILE:LINE: prefix. An escape or a \r cut by the end of a batch waits for the rest. Gives the text, and
   whether its first line starts the buffer's last line again. */
const ESC = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const ESC_START = /^\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/;
function clean(r: { carry: string; kind: Pick<Kind, 'restarts'> }, text: string, final: boolean) {
  let s = r.carry + text; r.carry = '';
  const k = s.lastIndexOf('\x1b');
  if (k >= 0) {
    if (!final && s.length - k < 4096 && !ESC_START.test(s.slice(k))) { r.carry = s.slice(k); s = s.slice(0, k); }
    s = s.replace(ESC, '').replace(/\x1b/g, '');
  }
  if (!r.kind.restarts) {
    if (!final && s.endsWith('\r')) { r.carry = '\r' + r.carry; s = s.slice(0, -1); }
    return { text: s.replace(/\r\n/g, '\n'), restart: false };
  }
  /* A run of \r acts as one, so one is carried. No regex: on a long run of \r one backtracks quadratically. */
  const end = trimCR(s);
  if (end < s.length) { if (!final) r.carry = '\r' + r.carry; s = s.slice(0, end); }
  if (!s.includes('\r')) return { text: s, restart: false };
  const lines = s.split('\n');
  let restart = false;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].slice(0, trimCR(lines[i])), j = l.lastIndexOf('\r');
    if (i === 0) restart = j >= 0;
    lines[i] = l.slice(j + 1);
  }
  return { text: lines.join('\n'), restart };
}
/* Where the run of \r that ends S starts. */
function trimCR(s: string) { let k = s.length; while (k > 0 && s.charCodeAt(k - 1) === 13) k--; return k; }

/* ---- The places errors name ----

   Each complete line of output is read once, as it comes, by the shapes below; a line is read in its first SCAN
   characters only, every pattern is anchored at the line's start and none nests a quantifier, and a file name
   never holds a colon, so a line costs time linear in at most SCAN characters. A shape that names its message on
   the line above (rustc's error[E0425]: ... over its --> line, nix's error: ... over its at line) takes that
   header; a header holds for the next line only, and a place with none above it has its own line as message.
   Notes, help and nix's trace frames (… while evaluating) are not errors: their places are skipped, as Emacs
   skips info by default. A relative name is taken from the directory make last said it entered (at most
   MAX_DIRS deep: past it the outermost goes), else the run's. At most MAX_ERRORS are kept: the first ones.

   Columns are in the unit the tool counts in, which visit-location converts on the line it visits: gcc's
   (GNU-shaped) are display columns (a tab to the next multiple of 8, a wide character 2), tsc's UTF-16 units,
   nix's UTF-8 bytes, the rest characters. */
const SCAN = 4096;
const MAX_ERRORS = 20000;
const MSG_MAX = 500;
const MAX_DIRS = 64;
/* A place: [FILE LINE COLUMN MESSAGE UNIT], COLUMN and MESSAGE null when not given, UNIT null for characters. */
type Unit = 'screen' | 'utf-16' | 'byte' | null;
type Place = [string, number, number | null, string | null, Unit];
/* How a line is read: compile's shapes (parseLine) or grep's rows (grepLine). */
type Reader = (p: Parse, line: string, out: Place[]) => void;
/* A false resolved directory keeps nesting balanced but supplies no base for relative diagnostics. */
interface Parse { read: Reader; dir: string | false | null; dirs: (string | null)[]; msg: string | null; info: boolean; carry: string; found: number; columns: boolean; missing: string | null }
const newParse = (dir: string | null, read: Reader = parseLine, columns = false): Parse => ({ read, dir: dir && dir.length > MAX_PATH ? false : dir, dirs: [], msg: null, info: false, carry: '', found: 0, columns, missing: null });
const MAKE_DIR = /^\S*make(?:\[\d+\])?: (Entering|Leaving) directory [`'‘"](.*)['’"]$/;
const HEADER = /^\s*(error|warning|note|help)(?:\[[^\]\s]*\])?:/;
const TRACE = /^\s*… /;
const RUST = /^\s*--> ([^:]+):(\d+):(\d+)$/;
const PANIC = /^thread '[^']*' (?:\(\d+\) )?panicked at ([^:]+):(\d+):(\d+):$/;
const NIX = /^\s*at (\/[^:]+):(\d+):(\d+):$/;
const PYTHON = /^\s*File "([^"]+)", line (\d+)/;
const TSC = /^([^\s(:][^(:]*)\((\d+),(\d+)\): ((?:error|warning) .*)$/;
const TSC_PRETTY = /^([^\s:]+):(\d+):(\d+) - ((?:error|warning) .*)$/;
const GNU = /^([^\s:"'()<>|]+):(\d+):(?:(\d+):)?(?: (.*))?$/;
const GNU_INFO = /^(?:note|remark|info):/;
const MAKEFILE = /^(?:GNUmakefile|[Mm]akefile)$/;
/* FILE taken from the directory make is in, else the run's; ./ dropped. */
function place(p: Parse, file: string) {
  let from = 0;
  while (file.startsWith('./', from)) from += 2;
  if (from) file = file.slice(from);
  // The host folds '..' lexically, unlike the compiler's lookup through a symlink.
  if (!file || file.length > MAX_PATH || /(?:^|\/)\.\.(?:\/|$)/.test(file)) return null;
  if (file.startsWith('/')) return file;
  const base = p.dirs.length ? p.dirs[p.dirs.length - 1] : p.dir;
  if (base === false || (base === null && p.dirs.length)) return null;
  if (!base) return file;
  const slash = base.endsWith('/') ? 0 : 1;
  return base.length + slash + file.length <= MAX_PATH ? join(base, file) : null;
}
const num = (s: string | undefined) => { const n = s === undefined ? NaN : Number(s); return Number.isSafeInteger(n) && n > 0 ? n : null; };
const clip = (s: string) => { s = s.trim(); return s.length > MSG_MAX ? s.slice(0, MSG_MAX) + '…' : s; };
/* A place into OUT, unless LINE is no number or MAX_ERRORS are kept already. */
function addPlace(p: Parse, out: Place[], file: string, l: string, c: string | undefined, text: string, unit: Unit) {
  const n = num(l), col = num(c);
  if (!n || !file || p.found >= MAX_ERRORS) return;
  const path = place(p, file);
  if (path !== null) { out.push([path, n, col, clip(text), col === null ? null : unit]); p.found++; }
}
/* One line, its trailing white space dropped, into OUT. A line 0 is no place, a column 0 none. The header the
   line above set (p.msg, p.info) is taken here and goes: a header holds for one line. */
function parseLine(p: Parse, line: string, out: Place[]) {
  const msg = p.msg, info = p.info;
  p.msg = null; p.info = false;
  const colon = line.includes(':');
  if (!colon && !line.includes('File "') && !line.includes('…')) return;
  line = line.trimEnd();
  const add = (file: string, l: string, c: string | undefined, text: string, unit: Unit = null) => addPlace(p, out, file, l, c, text, unit);
  let m: RegExpExecArray | null;
  if ((m = RUST.exec(line))) { if (!info) add(m[1], m[2], m[3], msg === null ? line : msg); return; }
  if ((m = NIX.exec(line))) { if (!info) add(m[1], m[2], m[3], msg === null ? line : msg, 'byte'); return; }
  if ((m = HEADER.exec(line))) { p.msg = line.trim(); p.info = m[1] === 'note' || m[1] === 'help'; return; }
  if (TRACE.test(line)) { p.msg = line.trim(); p.info = true; return; }
  if (!colon) { if ((m = PYTHON.exec(line)) && !m[1].startsWith('<')) add(m[1], m[2], undefined, line); return; }
  if ((m = MAKE_DIR.exec(line))) {
    if (m[1] === 'Entering') { if (p.dirs.length >= MAX_DIRS) p.dirs.shift(); p.dirs.push(place(p, m[2])); }
    else if (p.dirs.length) p.dirs.pop();
    return;
  }
  if ((m = PANIC.exec(line))) { add(m[1], m[2], m[3], line); return; }
  if ((m = TSC.exec(line)) || (m = TSC_PRETTY.exec(line))) { add(m[1], m[2], m[3], m[4], 'utf-16'); return; }
  if ((m = GNU.exec(line))) {
    const file = m[1], rest = m[4] || '';
    if (!/[^\d.]/.test(file) || !(file.includes('.') || file.includes('/') || MAKEFILE.test(file)) || GNU_INFO.test(rest)) return;
    add(file, m[2], m[3], line, 'screen');
  }
}
/* grep's rows: FILE:LINE:TEXT, and FILE:LINE:COLUMN:TEXT when the command asked rg for columns, which count UTF-8
   bytes. FILE is the shortest prefix followed by :LINE:, so a file name holding a colon and digits is misread,
   and a FILE of digits only is none: it is rg's LINE:TEXT for a single file searched without -H.
   The shell's word that a program is not there (dash, bash and busybox say it so) is kept for the last line. */
/* s: a matched line may hold a \r, which . does not match otherwise. */
const GREP = /^(.+?):(\d+):(.*)$/s;
const GREP_COLUMN = /^(\d+):(.*)$/s;
const GREP_COLUMNS = /(?:^|\s)--(?:column|vimgrep)(?=\s|$)/;
const NOT_FOUND = /^sh: (?:line \d+: |\d+: )?(?:exec: )?([^\s:]+): (?:command )?not found$/;
function grepLine(p: Parse, line: string, out: Place[]) {
  let m = NOT_FOUND.exec(line);
  if (m) { p.missing = m[1]; return; }
  if (!(m = GREP.exec(line)) || !/\D/.test(m[1])) return;
  let col: string | undefined, text = m[3];
  const c = p.columns ? GREP_COLUMN.exec(text) : null;
  if (c) { col = c[1]; text = c[2]; }
  addPlace(p, out, m[1], m[2], col, text, 'byte');
}

/* Shell syntax and options which can change what is searched into something other than a file's original
   lines (preprocessors, encodings, binary archives, and so on) always use read-only shell grep. */
function literalWords(s: string) {
  if (/[\x00\r\n\uD800-\uDFFF]/u.test(s)) return null;
  const words: string[] = [];
  let word = '', started = false, quote = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote === "'") { if (c === quote) quote = ''; else word += c; continue; }
    if (quote === '"') {
      if (c === quote) quote = '';
      else if (c === '$' || c === '`') return null;
      else if (c === '\\' && /[\\$`"]/.test(s[i + 1] || '')) word += s[++i];
      else word += c;
      continue;
    }
    if (c === ' ' || c === '\t') {
      if (started) { words.push(word); word = ''; started = false; }
      continue;
    }
    if (c === "'" || c === '"') quote = c;
    else if (c === '\\') { if (++i === s.length) return null; word += s[i]; }
    else if (/[$`|&;()<>*?[\]{}#!~]/.test(c)) return null;
    else word += c;
    started = true;
  }
  if (quote) return null;
  if (started) words.push(word);
  return words;
}
const RG_FORMAT = /^--(?:line-number|no-line-number|with-filename|no-filename|heading|no-heading)$/;
const RG_SWITCH = /^--(?:case-sensitive|smart-case|ignore-case|fixed-strings|invert-match|word-regexp|line-regexp|hidden|follow|no-ignore(?:-vcs|-parent|-global|-dot)?|no-require-git|line-buffered|block-buffered|pcre2|crlf|no-config|text|glob-case-insensitive|one-file-system)$/;
const RG_VALUE = /^--(?:regexp|file|glob|iglob|type|type-not|sort|sortr|max-count|threads|max-depth|max-filesize|engine|ignore-file)$/;
const RG_SHORT_VALUE: Partial<Record<string, string>> = { e: 'regexp', f: 'file', g: 'glob', t: 'type', T: 'type-not', m: 'max-count', j: 'threads' };
function structuredGrep(command: string): GrepCommand | null {
  const words = literalWords(command);
  if (words?.[0] !== 'rg') return null;
  const args = ['rg', '--json', '--no-config', '--encoding=none'];
  let columns = false, perMatch = false, options = true;
  for (let i = 1; i < words.length; i++) {
    const a = words[i];
    if (a === '--' && options) { args.push(a); options = false; continue; }
    if (!options || !a.startsWith('-') || a === '-') { args.push(a); continue; }
    if (a.startsWith('--')) {
      const eq = a.indexOf('='), flag = eq < 0 ? a : a.slice(0, eq);
      if (RG_VALUE.test(flag)) {
        if (eq >= 0) args.push(a);
        else { if (++i === words.length) return null; args.push(flag + '=' + words[i]); }
      } else if (eq >= 0) return null;
      else if (a === '--column' || a === '--no-column') columns = a === '--column';
      else if (a === '--vimgrep') perMatch = true;
      else if (RG_SWITCH.test(a)) args.push(a);
      else if (!RG_FORMAT.test(a)) return null;
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      const flag = a[j], takes = RG_SHORT_VALUE[flag];
      if (takes) {
        if (j + 1 < a.length) args.push(`--${takes}=${a.slice(j + 1)}`);
        else { if (++i === words.length) return null; args.push(`--${takes}=${words[i]}`); }
        break;
      }
      if ('sSiFvwxuLPa'.includes(flag)) args.push('-' + flag);
      else if (!'nNH'.includes(flag)) return null;
    }
  }
  return { args, columns: columns || perMatch, perMatch };
}

/* Escape for display, never for identity or comparison. Escape backslashes too so a row edit can be decoded
   unambiguously, including literal text such as \r, and can't introduce a new physical line. */
const DISPLAY_SPECIAL = /[\\\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\udc80-\udcff\ufeff]/gu;
const displayGrep = (s: string) => s.replace(DISPLAY_SPECIAL, c => {
  if (c === '\\') return '\\\\';
  if (c === '\t') return '\\t';
  if (c === '\r') return '\\r';
  const n = c.charCodeAt(0);
  return n < 0x100 ? '\\x' + n.toString(16).padStart(2, '0') : '\\u' + n.toString(16).padStart(4, '0');
});
function undisplayGrep(s: string) {
  const text = s.replace(/\\(\\|r|t|x[0-9a-f]{2}|u[0-9a-f]{4})/g, (_, e: string) =>
    e === '\\' ? '\\' : e === 'r' ? '\r' : e === 't' ? '\t' : String.fromCharCode(parseInt(e.slice(1), 16)));
  return /[\x00\n\uD800-\uDFFF]/u.test(text) || displayGrep(text) !== s ? null : text;
}
/* ripgrep represents malformed UTF-8 as base64. Decode paths through the host's OS-string bridge,
   not through a text decoder with replacement characters. */
type RgBytes = { text?: string; bytes?: string } | null;
interface RgSubmatch { start?: number; end?: number }
interface RgEvent {
  type: string;
  data?: { path?: RgBytes; lines?: RgBytes; line_number?: number | null; submatches?: RgSubmatch[] };
}
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function grepBytes(value: RgBytes | undefined): Uint8Array | null {
  const raw = value?.bytes;
  if (typeof raw !== 'string' || raw.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(raw)) return null;
  const padding = raw.endsWith('==') ? 2 : raw.endsWith('=') ? 1 : 0;
  const bytes = new Uint8Array(raw.length / 4 * 3 - padding);
  for (let i = 0, j = 0; i < raw.length; i += 4) {
    const bits = (BASE64.indexOf(raw[i]) << 18) | (BASE64.indexOf(raw[i + 1]) << 12)
      | (Math.max(0, BASE64.indexOf(raw[i + 2])) << 6) | Math.max(0, BASE64.indexOf(raw[i + 3]));
    bytes[j++] = bits >> 16;
    if (j < bytes.length) bytes[j++] = bits >> 8;
    if (j < bytes.length) bytes[j++] = bits;
  }
  return bytes;
}
/* Convert both byte boundaries against the raw line in one pass. A hit on a line ending or within a
   multibyte character has no representable excerpt; keep its slot, but no source coordinates. */
function grepRanges(text: string, latin: boolean, matches: RgSubmatch[]) {
  if (!matches.length) return [0, text.length]; // -v has a matching line but no submatch
  const ranges: number[] = [];
  let unit = 0, byte = 0;
  function at(target: number | undefined) {
    if (target === undefined || !Number.isSafeInteger(target) || target < byte) return -1;
    while (byte < target && unit < text.length) {
      const cp = text.codePointAt(unit)!;
      byte += latin || cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
      unit += cp < 0x10000 ? 1 : 2;
    }
    return byte === target ? unit : -1;
  }
  for (const match of matches) {
    const start = at(match?.start), end = at(match?.end);
    ranges.push(start, end >= start ? end : -1);
  }
  return ranges;
}
function grepRecord(r: Run, raw: string, emit: (line: string) => void, found: Place[]) {
  const g = r.grep!;
  let event: RgEvent | null;
  try { event = JSON.parse(raw); } catch (e) { g.invalid = true; return; }
  if (g.summary) { g.invalid = true; return; }
  if (event?.type === 'summary') { g.summary = true; return; }
  if (event?.type === 'begin' || event?.type === 'end') return;
  const d = event?.data, n = d?.line_number;
  if (event?.type !== 'match' || !d || typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0 || !Array.isArray(d.submatches)) {
    g.invalid = true; return;
  }
  let name = d.path?.text;
  if (name === undefined && Ed.host.files?.pathFromBytes) {
    const bytes = grepBytes(d.path);
    if (bytes && !bytes.includes(0)) name = Ed.host.files.pathFromBytes(bytes) ?? undefined;
  } else if (typeof name === 'string' && !name.isWellFormed()) name = undefined;
  if (typeof name !== 'string' || name.includes('\0') || name === '<stdin>') {
    emit('[Match skipped: filename is not representable]'); return;
  }
  const file = place(r.parse, name);
  /* Edwin's file host lexically folds '..', which need not address the same file as the child's lookup. */
  if (!file || /(?:^|\/)\.\.(?:\/|$)/.test(file) || H.remoteFiles?.isPath(file)) {
    emit('[Match skipped: filename is not representable]'); return;
  }
  let rawText = d.lines?.text;
  const latin = rawText === undefined;
  if (rawText === undefined) {
    const bytes = grepBytes(d.lines);
    if (bytes) {
      const line = EdFileCodec.decode(bytes, 'latin-1');
      if (!line.binary) rawText = line.eol === 'crlf' ? line.text.slice(0, -1) + '\r\n' : line.text;
    }
  }
  const matched = typeof rawText === 'string' && !/[\x00\uD800-\uDFFF]/u.test(rawText) ? rawText : null;
  const eol = matched?.endsWith('\r\n') ? '\r\n' : matched?.endsWith('\n') ? '\n' : '';
  const text = matched === null ? null : matched.slice(0, matched.length - eol.length);
  if (text?.includes('\n')) { g.invalid = true; return; }
  const label = displayGrep(name.startsWith('./') ? name.slice(2) : name);
  const shown = text === null ? '[non-UTF-8 line]' : displayGrep(text);
  const msg = displayGrep(clip(text ?? shown));
  const occurrences = g.cmd.perMatch ? Math.max(1, d.submatches.length) : 1;
  /* --vimgrep repeats the full line per match. Do not let one record expand without bound. */
  const keep = Math.min(occurrences, Math.max(1, Math.floor(MAX_CHARS / (label.length + shown.length + 32))));
  if (keep < occurrences) g.invalid = true;
  /* A relative name without a known absolute cwd is still useful for navigation, not for a write. */
  const editable = text !== null && file.startsWith('/');
  if (!r.cut && !g.invalid && editable && canStamp() && !g.stamps.has(file)) g.stamps.set(file, stampOf(file));
  const firstRow = g.rows.length;
  for (let i = 0; i < keep; i++) {
    const start = d.submatches[i]?.start ?? 0;
    if (!Number.isSafeInteger(start) || start < 0 || start >= Number.MAX_SAFE_INTEGER) { g.invalid = true; break; }
    const col = g.cmd.columns ? start + 1 : null;
    const prefix = `${label}:${n}:${col === null ? '' : `${col}:`}`;
    if (!r.cut && !g.invalid && editable) g.rows.push({ line: g.nextLine, prefix, file, n, text, eol, raw: true,
      proof: g.inventory && legacyProof(r.pin, g.inventory, file) || undefined });
    const visitCol = col !== null && n === 1 && rawText?.startsWith('\ufeff') ? Math.max(1, col - 3) : col;
    if (r.parse.found < MAX_ERRORS) { found.push([file, n, visitCol, msg, col === null || latin ? null : 'byte']); r.parse.found++; }
    emit(prefix + shown);
  }
  const row = g.rows[firstRow];
  if (row && !r.cut && !g.invalid) {
    const ranges = grepRanges(row.text, latin, d.submatches);
    g.hits.push({ row, label, ranges, latin, first: g.hitCount });
    g.hitCount += ranges.length / 2;
  }
}
function grepRecords(r: Run, text: string, final: boolean, emit: (line: string) => void, found: Place[]) {
  const g = r.grep!;
  let from = 0;
  while (from < text.length) {
    const nl = text.indexOf('\n', from), end = nl < 0 ? text.length : nl;
    if (g.carry.length + end - from > MAX_CHARS) { g.invalid = g.skipping = true; g.carry = ''; }
    if (!g.skipping) {
      const part = g.carry + text.slice(from, end);
      if (nl < 0) g.carry = part;
      else { g.carry = ''; grepRecord(r, part, emit, found); }
    }
    if (nl < 0) break;
    g.skipping = false; from = nl + 1;
  }
  if (final && (g.carry || g.skipping || !g.summary)) g.invalid = true;
}
/* The places in TEXT, output that follows what P has read: complete lines, and the last one too when FINAL.
   RESTART: TEXT starts the line P holds again. */
function scan(p: Parse, text: string, restart: boolean, final: boolean) {
  const out: Place[] = [];
  if (restart) p.carry = '';
  let from = 0;
  for (let nl = text.indexOf('\n'); nl >= 0; nl = text.indexOf('\n', from)) {
    const line = p.carry + text.slice(from, Math.min(nl, from + SCAN));
    p.carry = '';
    if (p.found < MAX_ERRORS) p.read(p, line.slice(0, SCAN), out);
    from = nl + 1;
  }
  if (from < text.length) p.carry = (p.carry + text.slice(from, from + SCAN)).slice(0, SCAN);
  if (final && p.carry) { if (p.found < MAX_ERRORS) p.read(p, p.carry, out); p.carry = ''; }
  return out;
}
const placeList = ([file, line, col, msg, unit]: Place) => L.list(file, line, col ?? false, msg ?? false, unit === null ? false : intern(unit));
const toList = (out: Place[]) => listOf(out.map(placeList));

const current = (r: Run) => published(r.kind, r.frame) === r;
function ownedAuxiliary(kind: Kind, b: EdBuffer, frame = Ed.frameContext()) {
  const r = published(kind, frame);
  return r && r.buffer === b && b.name === r.name && reusableOutput(b) && b.mode === kind.mode && b.readOnly &&
    !b.restriction && !b.directory && !b.excerpt && !b.excerptList &&
    b.compile?.dir === r.dir && b.compile.command === r.command ? r : undefined;
}
const live = (r: Run) => ownedAuxiliary(r.kind, r.buffer, r.frame) === r;
/* Put TEXT in place of the buffer's text from FROM to its end: points at the end stay at the end. The buffer is
   read-only and never modified. */
function append(b: EdBuffer, text: string, from = b.rope.length) {
  if (!text && from === b.rope.length) return;
  Ed.editText(b, from, b.rope.length - from, text);
  b.modified = false; Ed.clearUndo(b);
  ownedOutput.get(b)!.ver = b.ver;
}
const countLines = (s: string) => { let n = 0; for (let k = s.indexOf('\n'); k >= 0; k = s.indexOf('\n', k + 1)) n++; return n; };
const isLow = (c: number) => c >= 0xdc00 && c <= 0xdfff;
/* The output taken since the last flush, into the buffer; then the oldest output past MAX_LINES lines or
   MAX_CHARS characters goes, and the first time a line below the header says so. The edit log of the buffer is
   then dropped: it would keep every cut text and every appended one until it grew past its own bound, which a
   progress line that only replaces the last line never makes it do, so output would fill memory. */
function flush(r: Run, final = false) {
  if (r.timer) { clearTimeout(r.timer); r.timer = null; }
  const pending = r.pending; r.pending = '';
  if (!live(r)) { if (r.grep) r.grep.invalid = true; return; }
  const g = r.grep;
  let found: Place[];
  if (g) {
    found = [];
    let batch = '', batchLines = 0;
    grepRecords(r, pending, final, line => {
      batch += line + '\n'; g.nextLine++;
      batchLines++;
      if (batch.length >= MAX_CHARS || batchLines >= MAX_LINES || (!r.cut && r.lines + batchLines > MAX_LINES)) {
        output(r, batch, false); batch = ''; batchLines = 0;
        if (r.cut) { g.rows.length = 0; g.stamps.clear(); g.hits.length = 0; }
      }
    }, found);
    const err = clean(r, g.err, final).text; g.err = '';
    if (err) {
      g.nextLine += countLines(err);
      if (!err.endsWith('\n')) g.nextLine++;
      batch += err.endsWith('\n') ? err : err + '\n';
    }
    if (err || final) scan(r.parse, err, false, final);
    if (batch) output(r, batch, false);
    if (r.cut || g.invalid) { g.rows.length = 0; g.stamps.clear(); g.hits.length = 0; }
  } else {
    const { text, restart } = clean(r, pending, final);
    found = r.kind.errors ? scan(r.parse, text, restart, final) : [];
    if (text || restart) output(r, text, restart);
  }
  /* After the output is in, so a refused hand-over loses none of it. */
  if (found.length) { try { L.call('next-error-add-to-list!', [r.owner, toList(found)]); } catch (e) { Ed.reportError(e); } }
}
/* TEXT into the buffer (in place of its last line when RESTART), then the bounds. */
function output(r: Output, text: string, restart: boolean) {
  const b = r.buffer;
  append(b, text, restart ? Math.max(r.head, b.rope.lastIndexOf('\n', b.rope.length - 1) + 1) : b.rope.length);
  r.lines += countLines(text);
  let end = r.head;
  if (r.lines > MAX_LINES) {
    end = b.rope.lineStart(b.rope.lineOf(end) + r.lines - MAX_LINES);
    r.lines = MAX_LINES;
  }
  /* Output with few newlines is bounded too: cut at the first line start past the bound when it is near,
     else mid-line (not inside a surrogate pair). */
  if (b.rope.length - end > MAX_CHARS) {
    let at = b.rope.length - MAX_CHARS;
    const next = b.rope.lineStart(b.rope.lineOf(at) + 1);
    if (next > at && next - at <= LINE_SLACK) at = next;
    else if (isLow(b.rope.charCodeAt(at))) at++;
    r.lines -= b.rope.lineOf(at) - b.rope.lineOf(end);
    end = at;
  }
  const cuts = end > r.head;
  if (cuts) {
    const mark = r.cut ? '' : DROPPED;
    Ed.editText(b, r.head, end - r.head, mark);
    b.modified = false; Ed.clearUndo(b);
    ownedOutput.get(b)!.ver = b.ver;
    r.head += mark.length; r.cut = true;
  }
  /* What a restart edit deleted is in no bound: only its log entry keeps it. */
  if (restart || cuts) Ed.clearEditLog(b);
}
/* A batch is flushed at once when it reaches MAX_CHARS, so a flood within one FLUSH_MS is bounded too. */
function take(r: Run, text: string, stderr = false) {
  if (r.ended || !current(r)) return;
  if (stderr && r.grep) r.grep.err += text; else r.pending += text;
  if (r.pending.length + (r.grep?.err.length ?? 0) >= MAX_CHARS) Ed.withCommandFrame(r.frame, () => flush(r));
  else if (!r.timer) r.timer = setTimeout(() => Ed.withCommandFrame(r.frame, () => flush(r)), FLUSH_MS);
}

const SIGNALS: Record<string, string> = { INT: 'interrupted', TERM: 'terminated', KILL: 'killed', HUP: 'hung up' };
/* How the run ended, as the last line says it. */
const killed = (label: string, x: EdProcExit) => `${label} ${SIGNALS[x.signal!] || 'killed by SIG' + x.signal}`;
const ending = (label: string) => (x: EdProcExit) => {
  if (x.signal) return killed(label, x);
  if (x.code === 0) return `${label} finished`;
  return `${label} exited abnormally with code ${x.code}`;
};
/* grep's status: 1 is no match, not a failure; 127 with the shell's word that a program is not there names it. */
function grepEnding(x: EdProcExit, r: Run) {
  if (x.signal) return killed('Grep', x);
  if (x.code === 0) return 'Grep finished with matches found';
  if (x.code === 1) return 'Grep finished with no matches found';
  if (x.code === 127 && r.parse.missing) return `Grep failed: ${r.parse.missing} is not on PATH (exit 127)`;
  return `Grep exited abnormally with code ${x.code}`;
}
const COMPILATION = { buffer: '*compilation*', mode: 'compilation-mode', restarts: true, devNull: false };
const GREP_KIND: Kind = { buffer: '*grep*', mode: 'grep-mode', word: 'grep', label: 'Grep', owner: 'grep', read: grepLine, restarts: false, errors: true, header: true, devNull: true, ending: grepEnding };
/* M-&: a shell command's output as it comes, with no header and no error list. */
const ASYNC: Kind = { buffer: '*Async Shell Command*', mode: 'async-shell-command-mode', word: 'shell command', label: 'Shell command', owner: 'shell', read: parseLine, restarts: true, errors: false, header: false, devNull: true, ending: ending('Shell command') };
/* The kind buffer B shows: grep's for *grep*, the shell command's for *Async Shell Command*, else compile's. */
const kindOf = (b: EdBuffer) => ownedOutput.get(b)?.name === GREP_KIND.buffer ? GREP_KIND : ownedOutput.get(b)?.name === ASYNC.buffer ? ASYNC : null;
function finish(r: Run, x: EdProcExit) {
  r.ended = true;
  flush(r, true);
  if (!live(r)) return;
  const b = r.buffer, now = Date.now(), why = r.kind.ending(x, r);
  const out = b.rope.length && b.rope.at(b.rope.length - 1) !== '\n' ? '\n' : '';
  const g = r.grep;
  append(b, `${out}\n${why} at ${stamp(now)}, duration ${((now - r.started) / 1000).toFixed(2)} s${x.error ? ` (${x.error})` : ''}\n`);
  if (g && !g.invalid && !r.cut && !x.truncated && x.stdoutComplete !== false && !x.error && !x.signal && (x.code === 0 || x.code === 1)) {
    const files = g.inventory?.files;
    holdGrepRows(b, r.frame, g.rows, () => {
      if (!current(r) || !r.ended || auxBuffers.get(b) !== r || r.pin.backend !== Ed.host.proc || !r.pin.cwd.valid())
        signal('user-error', 'This grep result or its search directory is stale');
      if (files && Ed.host.files !== files) signal('user-error', 'The grep file backend changed');
    });
    const token: SchemeValue[] = [], output = new WeakRef(b);
    grepExcerpts.set(b, { output, token, ver: b.ver, lines: g.hits, count: g.hitCount, stamps: g.stamps });
  }
  Ed.message(why);
  Ed.scheduleRender();
}

/* Stop supervising this publication before accepting any more callbacks. The
   finished run kept its directory for repeat; retiring releases that reference. */
function retireAux(r: Run) {
  auxFrames.get(r.frame)!.delete(r.kind); auxBuffers.delete(r.buffer);
  clearTimeout(r.timer ?? undefined);
  if (!r.ended) r.proc?.kill('KILL');
  r.proc = null; r.grep = null; r.pending = ''; dropPin(r.pin);
}
function startChild(kind: Pick<Kind, 'devNull'>, command: string, where: string | EdCheckedCwd | null, env: Record<string, string | null>,
                    rg: GrepCommand | null, onOut: (s: string) => void, onErr: (s: string) => void, startGate = false) {
  /* The shell only opens /dev/null and execs literal argv in structured mode; it never sees command text. */
  const argv = rg ? ['sh', '-c', DEV_NULL + 'exec "$@"', 'sh', ...rg.args] : ['sh', '-c', kind.devNull ? DEV_NULL + command : command];
  return Ed.proc.spawn(argv, { ...(where && typeof where !== 'string' ? { cwdHandle: where.id } : { cwd: where || undefined }),
    env: { ...env, TERM: 'dumb' }, waitGroup: kind === COMPILATION, ...(startGate && { startGate }), merge: !rg, lossy: !rg, onOut, onErr });
}

/* The extra display recipe lives outside the mutable Scheme request. Only the trusted
   JS API can specify a directory; a repeat shares the original descriptor, not a path. */
interface Pin { cwd: EdCheckedCwd; refs: number }
interface Recipe {
  command: string; dir?: string | null; repeat?: SchemeValue;
  origin(): boolean; claimed: boolean; source?: WeakRef<EdViewSource>;
}
const recipes = new WeakMap<SchemeValue[], Recipe>();
const origins = new WeakMap<SchemeValue[], () => boolean>();
function captureOrigin() {
  const frame = E.frame ?? E.implicit, window = E.sel, b = cur(), file = b.file, listing = b.directory, ran = b.compile;
  const backend = Ed.host.proc, files = Ed.host.files, cwd = files?.cwd, sync = Ed.sync?.started, socket = Ed.sync?.sock;
  const where = listing?.dir, from = ran?.dir, route = H.servedPath, remote = H.remoteFiles;
  const tab = frame.tab;
  return () => (E.frame ?? E.implicit) === frame && frame.tab === tab && E.sel === window && cur() === b && window?.buffer === b &&
    b.file === file && b.directory === listing && b.directory?.dir === where && b.compile === ran && b.compile?.dir === from &&
    Ed.host.proc === backend && Ed.host.files === files && files?.cwd === cwd && Ed.sync?.started === sync &&
    Ed.sync?.sock === socket && H.servedPath === route && H.remoteFiles === remote;
}
function request(command: string, dir?: string | null, repeat?: SchemeValue, origin = captureOrigin()) {
  const spec = [intern('compile'), command]; recipes.set(spec, { command, dir, repeat, origin, claimed: false }); return spec;
}
interface Report {
  recipe: Recipe;
  command: string; started: number; pin?: Pin; output?: Output; api?: EdCompilation;
  files?: EdHostFiles; sampler?: EdHostFiles['diagnosticIdentity']; readers: Set<() => void>; visiting?: boolean;
  running: boolean; places: DiagnosticRow[]; consume(s: SchemeValue, rows: SchemeValue): SchemeGen;
  interrupt(sig: EdProcSignal): boolean; quiesce(): Promise<EdProcExit>;
  readonly groupEnded: boolean; readonly groupVerified: boolean;
  stage(s: SchemeValue, header: string, display: SchemeValue): void; arm(s: SchemeValue): void;
  awaitPublication(): Promise<boolean>; stopReader(): void;
  prepare(env: Record<string, string | null>): Promise<void>; publish(): void;
  finish(footer: string): void; route(): void;
}
interface DiagnosticTarget {
  path: string; identity?: EdDiagnosticIdentity; stored?: number; buffer?: WeakRef<EdBuffer>; ver?: number;
}
interface DiagnosticRow { place: Place; target?: DiagnosticTarget }
/* Test spelling and checked physical name separately. Never let the serving hook
   resolve either path on the editor thread. */
function diagnosticLocal(path: string) {
  return path.length > 0 && path.length <= MAX_PATH && !path.includes('\0') && !path.startsWith('/ssh:') &&
    !H.remoteFiles?.isPath(path) && (!Ed.sync?.started || (!!H.servedPath && !H.servedPath(path, true)));
}
function diagnosticPath(file: string, files?: EdHostFiles) {
  if (!diagnosticLocal(file)) return null;
  const path = files ? files.resolve(file) : file;
  return path === file || diagnosticLocal(path) ? path : null;
}
/* Waking the reader on close does not depend on the host winning a race to
   cancel OS work. Its later reply has no continuation that can publish it. */
function* diagnosticRead<T>(r: Report, read: (register: EdRegisterCancel) => Promise<T | null>): SchemeGen<T | null> {
  const reply = Promise.withResolvers<T | null>(), actions: (() => void)[] = [];
  let stopped = false;
  const stop = () => { stopped = true; reply.resolve(null); for (const f of actions) f(); actions.length = 0; };
  r.readers.add(stop);
  try {
    try { void read(f => { if (stopped) f(); else actions.push(f); }).then(reply.resolve, () => reply.resolve(null)); }
    catch { reply.resolve(null); }
    const got = (yield new L.S.Block(reply.promise, 'compilation diagnostic')) as T | null;
    actions.length = 0;
    return got;
  } finally { r.readers.delete(stop); stop(); }
}
const receiptPart = (s: string) => typeof s === 'string' && s.length > 0 && s.length <= MAX_PATH;
function* sampleDiagnostic(r: Report, path: string): SchemeGen<EdDiagnosticIdentity | null> {
  const { files, sampler } = r;
  if (!files || files !== Ed.host.files || !sampler || sampler !== files.diagnosticIdentity || !diagnosticLocal(path)) return null;
  const id = yield* diagnosticRead(r, register => sampler.call(files, path, register));
  if (files !== Ed.host.files || sampler !== files.diagnosticIdentity || !id || !diagnosticLocal(path) ||
      typeof id.real !== 'string' || !diagnosticLocal(id.real) || !receiptPart(id.stamp) || !receiptPart(id.entry) || !receiptPart(id.referent)) return null;
  return { real: id.real, stamp: id.stamp, entry: id.entry, referent: id.referent };
}
function* diagnosticRows(r: Report, s: SchemeValue, found: Place[]): SchemeGen<DiagnosticRow[]> {
  const targets = new Map<string, DiagnosticTarget>();
  const rows = found.map(place => {
    const path = diagnosticPath(place[0], r.files);
    if (!path) return { place };
    let target = targets.get(path);
    if (!target) { target = { path }; targets.set(path, target); }
    return { place, target };
  });
  // Capture all visiting buffers before even the first asynchronous lookup.
  for (const b of E.buffers) {
    const t = b.file && targets.get(b.file);
    if (t) { t.buffer = new WeakRef(b); t.ver = b.ver; }
  }
  for (const t of targets.values()) {
    if (!r.files) t.stored = Ed.Store.revision(t.path);
    else {
      const id = yield* sampleDiagnostic(r, t.path);
      reportOf(s); // Closed, repurposed or rerun: do not start the next request.
      if (id) t.identity = id;
    }
  }
  return rows;
}
const reports = new WeakMap<EdViewSource, Report>();
const bufferStreams = new WeakMap<EdBuffer, SchemeValue>();
const reportOf = (s: SchemeValue) => reports.get(Ed.viewStreams.check(s)) ?? signal('user-error', 'Not a compilation report');
function reportBuffer(b: EdBuffer) {
  const r = liveReports.get(b);
  return reusableOutput(b) && b.mode === 'compilation-mode' && b.readOnly &&
    !b.restriction && !b.directory && !b.excerpt && !b.excerptList && !!r && b.compile?.dir === r.api?.dir && b.compile?.command === r.command;
}
Ed.compileView = (spec, owner) => {
  const recipe = recipes.get(spec), command = recipe?.command ?? spec[1], b = cur();
  if (owner !== b) return signal('user-error', 'A compilation view needs its current source buffer');
  if (spec.length !== 2 || typeof command !== 'string' || command.length > 16384 || !command.trim() || command.includes('\0'))
    return signal('user-error', 'No command to run: expected #(compile COMMAND) with a nonempty shell command of at most 16384 characters');
  if (recipe) {
    if (recipe.claimed || !recipe.origin()) return signal('stale-view-stream', 'Compilation request is spent or its origin changed');
    recipe.claimed = true;
  }
  let previous = recipe?.repeat ? reportOf(recipe.repeat) : undefined;
  const initiatingFrame = E.frame ?? E.implicit, window = E.sel;
  const file = b.file, listing = b.directory?.dir, ran = b.compile?.dir, at = recipe?.dir !== undefined ? recipe.dir : ran ?? listing ?? file;
  const files = Ed.host.files, backend = Ed.host.proc, cwd = files?.cwd;
  const served = H.servedPath, synced = Ed.sync?.started, remote = H.remoteFiles;
  const ssh = (p: string | null | undefined) => p?.startsWith('/ssh:') || remote?.isPath(p ?? null);
  const sourceLocal = () => b.file === file && b.directory?.dir === listing && b.compile?.dir === ran && !b.shared && !b.directory?.served;
  const valid = () => Ed.host.proc === backend && !!backend?.openCwd && Ed.host.kind !== 'browser' && Ed.host.files === files &&
    (report?.output ? reportBuffer(report.output.buffer) : files?.cwd === cwd && sourceLocal() &&
      (!recipe || (initiatingFrame.sel === window && window?.buffer === b && !initiatingFrame.mini))) &&
    remote === H.remoteFiles && H.servedPath === served && Ed.sync?.started === synced;
  const deny = (): never => signal('process-error', Ed.proc.refusal() ?? 'No approved local route for this compile job');
  let report: Report | undefined;
  if (ssh(file) || ssh(listing) || ssh(ran) || ssh(at) || (!at && ssh(cwd))) return signal('process-error', 'Local commands cannot run in an SSH directory');
  if (!valid() || (synced && !served) || (at && !files && recipe?.dir === undefined && !previous)) return deny();
  const aux = kindOf(b);
  if ((b.compile || b.mode === 'compilation-mode') && !(frameOutputs.get(initiatingFrame)?.deref() === b && reportBuffer(b)) &&
      !(aux && ownedAuxiliary(aux, b)))
    return signal('user-error', 'Not an owned compilation output buffer');
  boundedDirectory(file); boundedDirectory(listing ?? null); boundedDirectory(ran ?? null); boundedDirectory(cwd ?? null);
  let pin: Pin | undefined;
  const cancel: EdPromptCancel = { cancelled: false, onCancel: null };
  let proc: EdProc | null = null, exit: EdProcExit | null = null, wake: (() => void) | null = null;
  let timer: number | undefined, interrupted: EdProcSignal | false = false;
  let killed = false;
  const killGroup = () => killed || (killed = !!proc?.kill('KILL'));
  const complete = Promise.withResolvers<EdProcExit>();
  let chunks: string[] = [], head = 0, pos = 0, units = 0, partial = '', dropped = 0, id = 0;
  let gapAtLineStart = false;
  const revision = ++gens, fragment = 2048;
  const notify = () => { if (wake) { const fn = wake; wake = null; fn(); } };
  /* Enqueue, don't scan the log on the producer callback. A slow reader receives an explicit gap.
     Bound the number of unconsumed allocations as well as their combined text. */
  const take = (s: string) => {
    if (!s || cancel.cancelled || interrupted || exit) return;
    if (units + partial.length + s.length > MAX_CHARS || chunks.length - head >= 1024) {
      dropped += partial.length; partial = '';
      // Discard only the excess. In particular retain the tail of a single wide line.
      while (units && (units + s.length > MAX_CHARS || chunks.length - head >= 1024)) {
        const old = chunks[head], cut = Math.min(old.length - pos,
          Math.max(chunks.length - head >= 1024 ? old.length - pos : 1, units + s.length - MAX_CHARS));
        pos += cut; units -= cut; dropped += cut;
        if (pos < old.length && isLow(old.charCodeAt(pos))) { pos++; units--; dropped++; }
        gapAtLineStart = old.charCodeAt(pos - 1) === 10;
        if (pos === old.length) { chunks[head++] = ''; pos = 0; }
      }
      if (s.length > MAX_CHARS) {
        let cut = s.length - MAX_CHARS; if (isLow(s.charCodeAt(cut))) cut++;
        dropped += cut; gapAtLineStart = s.charCodeAt(cut - 1) === 10; s = s.slice(cut);
      }
      if (head >= 256) { chunks = chunks.slice(head); head = 0; }
    }
    chunks.push(s); units += s.length; notify();
  };
  const requireRoute = () => {
    if (cancel.cancelled || !valid()) signal('stale-view-stream', 'Compile job route changed');
    if (synced && served && ((file && served(file)) || (listing && served(listing)) || (ran && served(ran)) ||
        (pin && served(pin.cwd.path, true)))) deny();
    if (pin && !pin.cwd.valid()) signal('process-error', 'Compile directory changed');
  };
  const spawnJob = (env: Record<string, string | null>, staged: boolean) => {
    proc = startChild(COMPILATION, command, pin!.cwd, env, null, take, take, staged);
    proc.exit.then(x => {
      clearTimeout(timer);
      exit = x; proc = null;
      if (cancel.cancelled) complete.resolve(x); else notify();
    });
    return proc;
  };
  const issued = new WeakMap<EdViewRow, { seq: number; batch: number; data: SchemeValue[] }>();
  const source: EdViewSource = {
    valid,
    admit() {
      if (previous) {
        requireRoute();
        previous.route();
        if (!previous.pin) return deny();
        pin = previous.pin; pin.refs++; previous = undefined;
      } else {
        const explicit = recipe?.dir !== undefined;
        const resolved = at ? boundedDirectory(files ? files.resolve(at) : at) : explicit ? null : cwd ?? null;
        if (ssh(resolved) || (resolved && resolved !== at && synced && served?.(resolved))) deny();
        requireRoute();
        const where = resolved && at && !explicit ? projectDirectory(files!, ran != null || listing != null ? resolved : parentOf(resolved)) : resolved;
        if (where && synced && served?.(where)) deny();
        try { pin = { cwd: backend!.openCwd!(where), refs: 1 }; }
        catch (e) { signal('process-error', Ed.errorText(e)); }
      }
      if (ssh(boundedDirectory(pin!.cwd.path))) deny();
      requireRoute();
      if (report) report.pin = pin;
    },
    async read(limit, ms) {
      if (!proc && !exit) {
        requireRoute();
        const checked = pin!.cwd;
        const env = await Ed.proc.envFor(checked.path, { cancel, checkedCwd: checked });
        requireRoute();
        if (report) {
          await Ed.withCommandFrame(initiatingFrame, () => report!.prepare(env));
          // The caller commits synchronously after this acknowledgement. No
          // project program is executable while a refused page can unwind.
          return { rows: [], done: false };
        }
        spawnJob(env, false).closeStdin();
        checked.close(); pin = undefined;
      }
      if (!units && !exit && !cancel.cancelled) {
        const ready = Promise.withResolvers<void>();
        wake = ready.resolve; await ready.promise;
      }
      // An already launched job outlives a replay refusal. Resume its report on a local
      // turn rather than letting an image's transient process gate revoke the real child.
      while (report && Ed.proc.replaying() && !cancel.cancelled) await Ed.yieldCommand();
      if (cancel.cancelled) return signal('stale-view-stream', 'Compile job cancelled');
      const end = performance.now() + ms, rows: EdViewRow[] = [];
      const batch = id;
      const emit = (data: SchemeValue[]) => {
        const seq = id++, row: EdViewRow = [seq, revision, data];
        if (report) issued.set(row, { seq, batch, data: data.slice() });
        rows.push(row);
      };
      const line = (newline: boolean) => { emit(['output', partial, newline]); partial = ''; };
      if (dropped) { emit(report ? ['gap', dropped, gapAtLineStart] : ['gap', dropped]); dropped = 0; }
      // One publication per event-loop turn. Bound terminal/parser work by actual
      // lines as well as units: a 2 KiB fragment can name hundreds of tiny errors.
      let chars = report ? 8192 : Infinity, lines = report && report.places.length < MAX_ERRORS ? limit : Infinity;
      while (units && rows.length < limit && chars > 1 && lines > 0) {
        const s = chunks[head];
        let stop = Math.min(s.length, pos + Math.min(chars, fragment - partial.length));
        if (stop < s.length && isLow(s.charCodeAt(stop))) stop--;
        let span = s.slice(pos, stop);
        const nl = span.indexOf('\n');
        if (report) {
          if (lines !== Infinity) for (let k = nl; k >= 0; k = span.indexOf('\n', k + 1)) {
            if (--lines === 0) { span = span.slice(0, k + 1); stop = pos + span.length; break; }
          }
          emit(['output', span, false]); chars -= span.length; units -= span.length; pos = stop;
        }
        else if (nl >= 0) { partial += span.slice(0, nl); line(true); pos += nl + 1; units -= nl + 1; }
        else {
          partial += span; pos = stop; units -= span.length;
          if (stop < s.length || partial.length === fragment) line(false);
        }
        if (pos === s.length) {
          chunks[head++] = ''; pos = 0;
          if (head === chunks.length) { chunks.length = head = 0; }
          else if (head >= 256) { chunks = chunks.slice(head); head = 0; }
        }
        if (performance.now() >= end) break;
      }
      if (exit && !units) {
        if (partial && rows.length < limit) line(false);
        if (rows.length < limit) {
          emit(['exit', exit.code ?? false, exit.signal ?? false, exit.timedOut, exit.truncated, exit.stdoutComplete !== false, exit.error?.slice(0, fragment) ?? false]);
          return { rows, done: true };
        }
      }
      return { rows, done: false };
    },
    close() {
      if (cancel.cancelled) return;
      cancel.cancelled = true; chunks = []; partial = ''; notify();
      if (pin && !--pin.refs) pin.cwd.close(); pin = undefined;
      if (report) {
        if (preparing.get(initiatingFrame) === report) preparing.delete(initiatingFrame);
        report.stopReader();
        for (const stop of report.readers) stop();
        report.readers.clear();
        report.pin = undefined; report.running = false; report.places.length = 0;
      }
      cancel.onCancel?.(); clearTimeout(timer); killGroup();
      if (exit) complete.resolve(exit);
    },
  };
  if (recipe) {
    let seq = 0, skipPartial = false, consumedExit = false, consuming = false;
    const parse = newParse(null), terminal = { carry: '', kind: COMPILATION };
    const frame = initiatingFrame;
    let plan: { stream: SchemeValue; buf: EdBuffer; last?: EdBuffer; old?: SchemeValue; prior?: Report;
      other: boolean; header: string; armed?: boolean; env?: Record<string, string | null>; gated?: boolean } | undefined;
    const ready = Promise.withResolvers<boolean>(), published = Promise.withResolvers<boolean>();
    const destination = () => {
      requireRoute();
      if (!plan || preparing.get(frame) !== r || !recipe.origin() || frameOutputs.get(frame)?.deref() !== plan.last ||
          (plan.last && bufferStreams.get(plan.last) !== plan.old)) return signal('stale-view-stream', 'Compilation destination changed');
      const { buf, last, other } = plan;
      if (buf === last ? !reportBuffer(buf) : !!Ed.getBuffer(buf.name)) return signal('user-error', 'Compilation output is no longer available');
      if (!other && window!.dedicated && window!.buffer !== buf) return signal('dedicated-window', 'Cannot rebind a dedicated window');
      return plan;
    };
    const r: Report = {
      recipe,
      command, started: 0, running: false, places: [], route: requireRoute, files, sampler: files?.diagnosticIdentity, readers: new Set(),
      interrupt(sig) {
        const buf = r.output?.buffer;
        if (!r.running || !proc || !buf || frameOutputs.get(frame)?.deref() !== buf || liveReports.get(buf) !== r || !reportBuffer(buf)) return false;
        if ((sig === 'INT' && interrupted) || (sig === 'KILL' && killed)) return true;
        if (interrupted && sig !== 'KILL') return false;
        const sent = sig === 'KILL' ? killGroup() : proc.kill(sig);
        if (sent && (sig === 'INT' || sig === 'KILL')) {
          interrupted = sig; chunks = []; units = pos = head = dropped = 0; partial = '';
          // A shell may ignore INT, as may a redirected background descendant.
          if (sig === 'INT') timer = setTimeout(killGroup, 500);
          else clearTimeout(timer);
        }
        return sent;
      },
      get groupEnded() { return !!exit; },
      get groupVerified() { return exit?.groupComplete === true; },
      quiesce() {
        if (!cancel.cancelled) requireRoute();
        if (!proc) return exit ? Promise.resolve(exit) : deny();
        const stopped = proc.exit;
        if (!(cancel.cancelled ? killGroup() : r.interrupt('KILL'))) return signal('process-error', 'Cannot stop the previous compilation group');
        return stopped;
      },
      stage(stream, header, display) {
        requireRoute();
        if (plan || preparing.has(frame) || !recipe.origin() || header.length > 32768) return deny();
        const last = frameOutputs.get(frame)?.deref(), old = last && bufferStreams.get(last), prior = last && liveReports.get(last);
        const other = display === intern('other-window');
        if (!other && display !== intern('current-window')) return signal('user-error', 'Invalid compilation popup policy');
        const reuse = last && reportBuffer(last);
        if (prior?.running && !reuse) return signal('user-error', 'The running compilation no longer owns its output');
        const buf = reuse ? last! : Ed.freshBuffer(COMPILATION.buffer);
        Ed.viewStreams.tie(stream, buf);
        plan = { stream, buf, last, old, prior, other, header };
        preparing.set(frame, r); destination();
      },
      arm(s) {
        const p = destination();
        if (p.stream !== s || p.armed) return deny();
        p.armed = true;
        void Ed.callWithEditorIO(intern('compilation--read'), [s], 'background').then(
          () => ready.resolve(false),
          e => { ready.resolve(false); if (r.running) { Ed.viewStreams.release(s); Ed.reportError(e); } });
      },
      awaitPublication() {
        if (!plan?.armed) return deny();
        ready.resolve(true); return published.promise;
      },
      stopReader() {
        ready.resolve(false); published.resolve(false);
      },
      async prepare(env) {
        if (!plan?.armed) return signal('user-error', 'Compilation has no prepared reader');
        if (!await ready.promise) return signal('user-error', 'Compilation reader failed to initialize');
        const held = Ed.withCommandFrame(frame, () => {
          const p = destination();
          if (!p.armed || p.env || p.gated) return deny();
          if (!p.prior) return;
          if (p.prior.groupEnded) {
            if (!p.prior.groupVerified) return signal('process-error', 'Previous compilation process group is not confirmed empty');
            return;
          }
          if (!backend?.supportsStartGate) return signal('process-error', 'This backend cannot safely replace a running build');
          p.gated = true;
          return spawnJob(env, true);
        });
        if (held) {
          if (await held.prepared !== true) return signal('process-error', 'The prepared compilation did not acknowledge readiness');
          const stopped = Ed.withCommandFrame(frame, () => {
            const p = destination();
            if (proc !== held || Ed.proc.refusal()) return deny();
            // The prior group can finish naturally while the helper is preparing.
            return p.prior!.quiesce();
          });
          if ((await stopped).groupComplete !== true)
            return signal('process-error', 'Previous compilation process group is not confirmed empty');
        }
        // Only this assignment permits publication, including calls made
        // directly from Scheme while a replacement is waiting for group exit.
        Ed.withCommandFrame(frame, () => { destination().env = env; });
      },
      publish() {
        const p = destination(), { buf, old, other, header, stream } = p;
        if (!p.env || !p.armed) return deny();
        const child = p.gated ? proc : spawnJob(p.env, false);
        if (!child || (p.gated && !child.write('go\n'))) return signal('process-error', 'Could not release the prepared compilation');
        child.closeStdin();
        r.started = Date.now();
        if (buf !== p.last) Ed.registerBuffer(buf);
        const w = other ? Ed.popToBuffer(buf, false) : E.sel!;
        if (!other && w.buffer !== buf) Ed.setWindowBuffer(buf, w);
        w.start = w.pt = 0;
        if (old) Ed.viewStreams.release(old);
        frameOutputs.set(frame, new WeakRef(buf)); bufferStreams.set(buf, stream); liveReports.set(buf, r);
        buf.mode = COMPILATION.mode; buf.readOnly = true; buf.evilState = 'motion';
        Ed.resetLocalText(buf, new globalThis.Rope(header)); buf.pt = 0; buf.modified = false;
        ownedOutput.set(buf, { name: COMPILATION.buffer, ver: buf.ver });
        const dir = pin!.cwd.path;
        buf.compile = { command, dir }; parse.dir = dir;
        r.output = { buffer: buf, head: header.length, lines: 0, cut: false }; r.running = true;
        r.api = { command, dir, buffer: buf, exit: complete.promise, kill: (sig = 'INT') => r.interrupt(sig) };
        preparing.delete(frame); plan = undefined;
        published.resolve(true);
      },
      *consume(s, rows) {
        if (!Array.isArray(rows) || rows.length > 64 || !r.output || !r.running || consumedExit || consuming) return deny();
        const out = r.output, buf = out.buffer, before = buf.ver;
        // Validate the entire issued range before touching parser or buffer. Its editable presentation
        // is not input to the parser, including the path, the textual exit status, or a gap.
        const batch = issued.get(rows[0] as EdViewRow)?.batch;
        const data = Array.from(rows, (row, i) => {
          const item = issued.get(row as EdViewRow);
          if (!item || item.seq !== seq + i || item.batch !== batch) return signal('stale-view-stream', 'Unissued or out-of-order compilation page');
          return item.data;
        });
        seq += data.length;
        let raw = '', gap = false, final = false;
        for (const [tag, part, boundary] of data) {
          if (tag === 'gap') {
            gap = true;
            terminal.carry = parse.carry = ''; parse.msg = null; parse.info = false; parse.dirs.length = 0; skipPartial = !boundary;
          } else if (tag === 'exit') final = true;
          else if (!interrupted) raw += part as string;
        }
        const { text, restart } = clean(terminal, raw, final);
        let parsed = text;
        if (skipPartial) {
          const nl = text.indexOf('\n'); parsed = nl < 0 ? '' : text.slice(nl + 1);
          if (nl >= 0) skipPartial = false;
        }
        const found = scan(parse, parsed, restart, final);
        if (found.length) {
          consuming = true;
          try {
            const places = yield* diagnosticRows(r, s, found);
            reportOf(s);
            if (liveReports.get(buf) !== r || buf.ver !== before) return signal('stale-view-stream', 'Compilation output changed');
            r.places.push(...places);
          } finally { consuming = false; }
        }
        if (gap) {
          append(buf, out.cut ? '' : DROPPED, out.head);
          if (!out.cut) out.head += DROPPED.length;
          out.lines = 0; out.cut = true; Ed.clearEditLog(buf);
        }
        if (text || restart) output(out, text, restart);
        consumedExit = final;
        if (buf.ver !== before) Ed.scheduleRender();
        const now = Date.now();
        return [found.map(placeList), consumedExit && [exit!.code ?? false, exit!.signal ?? false, stamp(now),
          ((now - r.started) / 1000).toFixed(2), exit!.error?.slice(0, fragment) ?? false, interrupted]];
      },
      finish(footer) {
        if (!consumedExit || !r.running || !r.output || footer.length > 4096) return deny();
        const buf = r.output.buffer;
        append(buf, (buf.rope.at(buf.rope.length - 1) === '\n' ? '' : '\n') + footer);
        r.running = false; Ed.scheduleRender(); complete.resolve(exit!);
      },
    };
    report = r; recipe.source = new WeakRef(source); reports.set(source, r);
  }
  return source;
};
const frameOutputs = new WeakMap<EdFrameState, WeakRef<EdBuffer>>();
const preparing = new WeakMap<EdFrameState, Report>();
D('%compilation-origin', '', 'Capture the frame, window, source and route before prompting.', () => {
  const token: SchemeValue[] = []; origins.set(token, captureOrigin()); return token;
});
D('%compilation-request', 'COMMAND [ORIGIN]', 'Prepare a compilation report request for this buffer.', ([command, token]: SchemeValue[]) => {
  if (typeof command !== 'string') return signal('wrong-type-argument', 'Expected a compile command');
  if (!token) return request(command);
  const origin = Array.isArray(token) && origins.get(token);
  if (!origin || !origin()) return signal('stale-view-stream', 'Compilation origin changed');
  origins.delete(token); return request(command, undefined, undefined, origin);
});
D('%compilation-repeat', 'STREAM', 'Repeat the issued command using its original directory handle.', ([s]: SchemeValue[]) => {
  const b = frameOutputs.get(E.frame ?? E.implicit)?.deref();
  if (!b || bufferStreams.get(b) !== s || !reportBuffer(b)) return signal('user-error', 'Not the published compilation');
  const r = reportOf(s); return request(r.command, undefined, s);
});
D('%compilation-info', 'STREAM', 'Command, quoted display directory and timestamp for the admitted report.', ([s]: SchemeValue[]) => {
  const r = reportOf(s);
  if (!r.pin) return signal('user-error', 'Compilation directory was not admitted');
  return [r.command, JSON.stringify(abbr(r.pin.cwd.path).replace(/\/?$/, '/')), stamp(Date.now())];
});
D('%compilation-stage!', 'STREAM HEADER DISPLAY', 'Preflight the destination without publishing or stopping a process.', ([s, header, display]: SchemeValue[]) => {
  if (typeof header !== 'string') return signal('wrong-type-argument', 'Expected a compilation header');
  reportOf(s).stage(s, header, display); return false;
});
D('%compilation-read-in-background', 'STREAM', 'Prepare the Scheme page reader before accepting the build.', ([s]: SchemeValue[]) => {
  reportOf(s).arm(s); return false;
});
const publication = D<SchemeProcedure>('%compilation-await-publication', 'STREAM', 'Park the initialized page reader until this exact report commits or closes.', () =>
  signal('cannot-block', 'Compilation paging requires a suspending editor thread'));
publication.gen = function* ([s]) {
  const r = reportOf(s); L.S.threadState!.viewFrame = Ed.frameContext();
  return (yield new L.S.Block(r.awaitPublication(), 'compilation publication')) as boolean;
};
D('%compilation-install!', 'STREAM', 'Start the prepared build and publish its owned output.', ([s]: SchemeValue[]) => {
  reportOf(s).publish(); return false;
});
const consume = D<SchemeProcedure>('%compilation-consume!', 'STREAM ROWS', 'Append an issued page and return its checked diagnostic labels and exit facts.', () =>
  signal('cannot-block', 'Compilation paging requires a suspending editor thread'));
consume.gen = function* ([s, rows]) {
  if (!L.S.canSuspendHere()) return consume([s, rows]) as SchemeValue;
  L.S.threadState!.viewFrame = Ed.frameContext();
  return yield* reportOf(s).consume(s, rows);
};
D('%compilation-finish!', 'STREAM FOOTER', 'Finish the bound report after its exit row.', ([s, footer]: SchemeValue[]) => {
  if (typeof footer !== 'string') return signal('wrong-type-argument', 'Expected a compilation footer');
  reportOf(s).finish(footer); return false;
});
const location = D<SchemeProcedure>('%compilation-location', 'STREAM INDEX LIST', 'Prepare a checked visit to the issued coordinates and local target observed at page consumption.', () =>
  signal('cannot-block', 'Resolving a compilation diagnostic needs a suspending editor thread'));
location.gen = function* ([s, i, current]) {
  if (!L.S.canSuspendHere()) return location([s, i, current]) as SchemeValue;
  const r = reportOf(s), row = typeof i === 'number' && Number.isSafeInteger(i) && r.places[i];
  const p = row && row.place, t = row && row.target;
  const stale = (): never => signal('user-error', `Compilation diagnostic changed, missing or no longer local${p ? ': ' + p[0] : ''}`);
  const files = r.files, id = t ? t.identity : undefined;
  if (!p || !t || (files ? !id : !t.stored && !t.buffer) || r.visiting) return stale();
  const path = t.path, revision = id ? id.stamp : t.stored;
  const frame = E.frame ?? E.implicit, window = E.sel, origin = cur(), pt = origin.pt, binding = window?.displayBinding;
  const check = (pin = false) => {
    try { const report = reportOf(s); if (pin) report.route(); }
    catch (e) {
      if (e instanceof L.SchemeError && (e.kind === 'stale-view-stream' || e.kind === 'process-error')) signal(e.kind, `${e.message}: ${path}`);
      throw e;
    }
    if (Ed.host.files !== files || diagnosticPath(p[0], files) !== path ||
        (id && (!diagnosticLocal(id.real) || r.sampler !== files?.diagnosticIdentity)) ||
        (!files && Ed.Store.revision(t.path) !== revision) || cur() !== origin || E.sel !== window ||
        window?.displayBinding !== binding || origin.pt !== pt || E.mini || !Array.isArray(current) ||
        current[3] !== s || L.call('next-error--state', []) !== current) stale();
    const b = E.buffers.find(b => b.file === t.path);
    if ((t.buffer && (!b || t.buffer.deref() !== b || t.ver !== b.ver)) ||
        (b && (b.shared || b.modified || b.restriction || b.excerpt || b.excerptList || b.directory || b.fileFormat?.binary ||
          b.minibuf || (b.disk && b.disk.stamp !== revision))) || (window?.dedicated && window.buffer !== b)) stale();
    return b;
  };
  let b = check(true), ver = b?.ver;
  let retire: (() => void) | undefined;
  const unchanged = (pin = false) => { if (check(pin) !== b || b?.ver !== ver) stale(); };
  function* verify(pin: boolean): SchemeGen<void> {
    const now = yield* sampleDiagnostic(r, path);
    if (!now || !id || now.real !== id.real || now.entry !== id.entry || now.referent !== id.referent || now.stamp !== id.stamp) stale();
    unchanged(pin);
  }
  const thread = L.S.threadState!;
  thread.viewFrame = frame;
  r.visiting = true;
  try {
    if (id) yield* verify(!!b);
    if (!b) {
      let data: EdLocalFileSnapshot | string | null;
      if (files) {
        if (!files.readForVisit || !id) return stale();
        const got = yield* diagnosticRead(r, register => files.readForVisit!(t.path, register, undefined, undefined, { revision: id.referent }));
        unchanged();
        if (!got || !('rope' in got) || got.revision !== id.referent || got.diskStamp !== id.stamp || got.format.binary ||
            (got.diskRevision && got.diskRevision.stamp !== id.stamp)) return stale();
        // A matching open handle does not prove the name still leads to it.
        yield* verify(true);
        data = got;
      } else data = Ed.Store.get(t.path);
      if (data === null) return stale();
      b = Ed.openLocalFile(t.path, false, () => data, false, undefined, true, {
        real: id?.real, created(visit, dispose) { ver = visit.ver; retire = dispose; },
      }) ?? undefined;
      if (!b) return stale();
      // Installing an undisplayed visitor runs ordinary file-visit hooks; one
      // may have replaced the path after the checked read but before the jump.
      if (id) yield* verify(true); else unchanged();
      t.buffer = new WeakRef(b); t.ver = ver;
    }
    const buffer = b;
    let used = false;
    return () => {
      if (used || L.S.threadState !== thread) return stale();
      used = true;
      try {
        unchanged(true);
        return L.call('visit-buffer-location', [buffer, p[1], p[2] ?? false, p[4] ? intern(p[4]) : false]);
      } catch (e) { retire?.(); throw e; }
    };
  } catch (e) { retire?.(); throw e; }
  finally { r.visiting = false; }
};
D('%compilation-control-kind', '', 'Check the current output identity before dispatching a process control.', () => {
  const b = cur(), kind = kindOf(b);
  if (kind && !ownedAuxiliary(kind, b)) return signal('user-error', 'Not an unchanged owned output buffer');
  if (!kind && (b.compile || b.mode === COMPILATION.mode || b.mode === GREP_KIND.mode || b.mode === ASYNC.mode) &&
      (frameOutputs.get(E.frame ?? E.implicit)?.deref() !== b || !reportBuffer(b)))
    return signal('user-error', 'Not an owned compilation output buffer');
  return !kind ? intern('compile') : kind === GREP_KIND ? intern('grep') : intern('shell');
});
D('%compilation-can-start', '', 'Refuse before prompting in a frame without a process route.', () => {
  if (Ed.proc.replaying() || globalThis.EdCursors?.replaying()) return signal('process-error', Ed.proc.refusal()!);
  needProc('compile'); return true;
});
function compilationRunning() {
  const b = frameOutputs.get(E.frame ?? E.implicit)?.deref();
  return !!(b && liveReports.get(b)?.running);
}
D('%compilation-running?', '', 'Is this frame’s published compilation still running?', compilationRunning);
D('%compilation-interrupt!', 'STREAM', 'Interrupt only this report’s live process group.', ([s]: SchemeValue[]) => {
  const b = frameOutputs.get(E.frame ?? E.implicit)?.deref();
  if (!b || bufferStreams.get(b) !== s || !reportBuffer(b)) return signal('user-error', 'Not the unchanged published compilation');
  if (!reportOf(s).interrupt('INT')) return signal('user-error', 'No compilation is running');
  return false;
});
const liveReports = new WeakMap<EdBuffer, Report>();

interface AuxOrigin {
  kind: Kind; frame: EdFrameState; buffer: EdBuffer; prior?: Run; source?: Run; check(): void;
}
function auxOrigin(kind: Kind): AuxOrigin {
  const frame = Ed.frameContext(), window = E.sel, buffer = cur(), prior = published(kind, frame);
  const { tab } = frame, binding = window?.displayBinding;
  const file = buffer.file, listed = buffer.directory?.dir, ran = buffer.compile?.dir;
  const from = kindOf(buffer), source = from ? ownedAuxiliary(from, buffer, frame) : undefined;
  const check = () => {
    if (frame.tab !== tab || frame.sel !== window || window?.buffer !== buffer || window.displayBinding !== binding || frame.mini || !Ed.bufferLive(buffer) ||
        buffer.file !== file || buffer.directory?.dir !== listed || buffer.compile?.dir !== ran ||
        published(kind, frame) !== prior || (from && (!source || ownedAuxiliary(from, buffer, frame) !== source)))
      return Ed.userErrorInFrame(frame, 'The command origin or its owned output changed');
  };
  return { kind, frame, buffer, prior, source, check };
}
const auxTickets = new WeakMap<SchemeValue[], { origin: AuxOrigin; command?: string }>();
function auxTicket(origin: AuxOrigin, command?: string) {
  const ticket: SchemeValue[] = []; auxTickets.set(ticket, { origin, command }); return ticket;
}
function readOrigin(ticket: SchemeValue, kind?: Kind, command?: SchemeValue) {
  const entry = Array.isArray(ticket) && auxTickets.get(ticket);
  if (!entry || entry.command !== command || (kind && entry.origin.kind !== kind))
    return signal('user-error', 'Not an issued output request');
  if (kind) auxTickets.delete(ticket as SchemeValue[]);
  return entry.origin;
}
function checkPin(pin: AuxPin) {
  const refused = Ed.proc.refusal(); if (refused) return signal('process-error', refused);
  checkLocalDirectory(pin.cwd.path);
  if (pin.backend !== Ed.host.proc || !pin.cwd.valid()) signal('process-error', 'The command directory changed');
}
interface GrepInventory {
  files: EdHostFiles; root: string; rootIdentity: string;
  revisions: Map<string, string>; proofs: Map<string, EdGrepEditProof>;
  visitors: Map<string, { buffer: EdBuffer; version: number }>;
}
const MAX_GREP_INVENTORY = 5000;
async function grepInventory(pin: AuxPin, register: EdRegisterCancel): Promise<GrepInventory | null> {
  const files = Ed.host.files, root = pin.cwd.path;
  if (!files?.projectFiles || !files.readForVisit) return null;
  const visitors: GrepInventory['visitors'] = new Map(), revisions = new Map<string, string>();
  for (const b of E.buffers) if (b.file?.startsWith(root.endsWith('/') ? root : root + '/') && !b.shared)
    visitors.set(b.file, { buffer: b, version: b.ver });
  let observed = 0, incomplete = false;
  let status: EdProjectInventory | void;
  try {
    status = await files.projectFiles(root, (names, _, guards) => {
      observed += names.length;
      if (incomplete || observed > MAX_GREP_INVENTORY || guards?.length !== names.length) { incomplete = true; return; }
      for (let i = 0; i < names.length; i++) revisions.set(names[i], guards[i]);
    }, register, false, true);
  } catch {
    // The command can still produce navigation output; an unavailable inventory gives no write authority.
    return null;
  }
  if (!status || incomplete || status.truncated || status.root !== root || !status.rootIdentity || Ed.host.files !== files) return null;
  return { files, root, rootIdentity: status.rootIdentity, revisions, proofs: new Map(), visitors };
}
function legacyProof(pin: AuxPin, inventory: GrepInventory, file: string): EdGrepEditProof | null {
  const { root, rootIdentity, files, revisions, proofs, visitors } = inventory, revision = revisions.get(file);
  if (!revision || !file.startsWith(root.endsWith('/') ? root : root + '/')) return null;
  let proof = proofs.get(file);
  if (!proof) {
    const visitor = visitors.get(file) ?? null;
    proof = { prepare(ctx) {
      if (pin.backend !== Ed.host.proc || !pin.cwd.valid() || Ed.host.files !== files)
        return signal('user-error', 'The grep search directory or file backend changed');
      return Ed.prepareLocalGrepSource({ file, files, guard: { root, rootIdentity, revision }, visitor, diskSearch: true }, ctx);
    } };
    proofs.set(file, proof);
  }
  return proof;
}
async function start(kind: Kind, command: string, dir?: string | null, origin = auxOrigin(kind), borrowed?: AuxPin): Promise<EdCompilation> {
  if (typeof command !== 'string') return signal('wrong-type-argument', 'expected a string, got', command);
  if (!command.trim()) return signal('user-error', 'No command to run');
  const refused = Ed.proc.refusal(); if (refused) return signal('process-error', refused);
  origin.check();
  const where = dir === undefined ? Ed.withCommandFrame(origin.frame, () => directoryFor(origin.buffer, false)) : dir;
  checkLocalDirectory(where);
  const backend = Ed.host.proc!;
  if (!backend.openCwd) return signal('process-error', 'A checked command directory is required');
  let pin = borrowed ?? (dir === undefined && origin.source ? origin.source.pin : undefined);
  if (pin) pin.refs++;
  else {
    try { pin = { cwd: backend.openCwd(where), refs: 1, backend }; }
    catch (e) { return signal('process-error', Ed.errorText(e)); }
  }
  let installed = false;
  try {
    checkPin(pin);
    const checked = pin, cancel: EdPromptCancel = { cancelled: false, onCancel: null };
    const env = await Ed.withCommandFrame(origin.frame, () => Ed.jobs.waitFor(
      Ed.proc.envFor(checked.cwd.path, { checkedCwd: checked.cwd, cancel }),
      () => { cancel.cancelled = true; cancel.onCancel?.(); }));
    const rg = kind === GREP_KIND ? structuredGrep(command) : null;
    const inventory = rg && await Ed.withCommandFrame(origin.frame, () => {
      let cancel: (() => void) | undefined;
      return Ed.jobs.waitFor(grepInventory(checked, stop => { cancel = stop; }), () => cancel?.());
    });
    return Ed.withCommandFrame(origin.frame, () => {
      origin.check();
      const { prior, frame } = origin, b = prior && live(prior) ? prior.buffer : Ed.freshBuffer(kind.buffer);
      origin.check(); checkPin(checked);
      const { api, owner } = launchAux(kind, command, where, checked, frame, b, env, rg, inventory, prior);
      installed = true; // The publication now owns this pin even if a presentation hook refuses.
      if (kind.errors) try { L.call('next-error-set-list!', [L.list(), owner]); } catch (e) { Ed.reportError(e); }
      Ed.withCommandFrame(frame, () => show(b));
      return api;
    });
  } finally { if (!installed) dropPin(pin); }
}
function launchAux(kind: Kind, command: string, where: string | null, pin: AuxPin, frame: EdFrameState, b: EdBuffer,
                   env: Record<string, string | null>, rg: GrepCommand | null, inventory: GrepInventory | null, prior?: Run) {
  const header = !kind.header ? '' : `-*- mode: ${kind.word}; default-directory: ${JSON.stringify(where ? abbr(where).replace(/\/?$/, '/') : './')} -*-\n${kind.label} started at ${stamp(Date.now())}\n\n${command}\n`;
  const grep: GrepStream | null = rg && { cmd: rg, inventory, rows: [], stamps: new Map(), hits: [], hitCount: 0, carry: '', err: '', nextLine: countLines(header), skipping: false, invalid: false, summary: false };
  const r: Run = { kind, frame, buffer: b, name: b.name, command, dir: where, pin, proc: null, started: Date.now(), head: header.length, lines: 0, cut: false, pending: '', carry: '', timer: null, ended: false, parse: newParse(rg ? pin.cwd.path : where, rg ? (p, line) => { const m = NOT_FOUND.exec(line); if (m) p.missing = m[1]; } : kind.read, kind === GREP_KIND && !rg && GREP_COLUMNS.test(command)), owner: `${kind.owner} ${++gens}`, grep };
  const p = startChild(kind, command, pin.cwd, env, rg, s => take(r, s), s => take(r, s, true));
  try { p.closeStdin(); } catch (e) { p.kill('KILL'); throw e; }
  if (prior) retireAux(prior);
  if (!Ed.bufferLive(b)) Ed.registerBuffer(b);
  grepReports.delete(b); grepExcerpts.delete(b);
  b.mode = kind.mode; b.readOnly = true; b.evilState = 'motion';
  Ed.resetLocalText(b, new globalThis.Rope(header)); b.pt = 0; b.modified = false;
  ownedOutput.set(b, { name: kind.buffer, ver: b.ver });
  b.compile = { command, dir: where };
  let views = auxFrames.get(frame); if (!views) auxFrames.set(frame, views = new Map());
  views.set(kind, r); auxBuffers.set(b, r); r.proc = p;
  const exit = p.exit.then(x => {
    if (current(r)) {
      try { Ed.withCommandFrame(frame, () => finish(r, x)); }
      finally { r.proc = null; r.grep = null; }
    }
    return x;
  });
  return { owner: r.owner, api: { command, dir: where, buffer: b, exit, kill: (sig?: EdProcSignal) => live(r) && !r.ended && p.kill(sig || 'INT') } };
}
function show(b: EdBuffer) {
  const w = Ed.popToBuffer(b);
  if (w !== E.sel) { w.pt = 0; w.start = 0; }
  Ed.scheduleRender();
  return w;
}

/* Repeat the authorized auxiliary run, not a mutable buffer's claimed command/cwd. */
async function again(kind: Kind, origin = auxOrigin(kind)): Promise<EdCompilation> {
  const refusal = Ed.proc.refusal(); if (refusal) return signal('process-error', refusal);
  const r = origin.prior;
  if (!r || r !== origin.source) return signal('user-error', 'Not an owned output buffer');
  origin.check();
  return start(kind, r.command, r.dir, origin, r.pin);
}

const running = (kind: Kind) => !!published(kind)?.proc;
async function confirmKill(origin: AuxOrigin) {
  origin.check();
  const { prior, kind, frame } = origin;
  if (prior?.proc && !await Ed.withCommandFrame(frame, () => Ed.yesOrNo(`A ${kind.word} process is running; kill it?`)))
    return Ed.userErrorInFrame(frame, `A ${kind.word} is running in ${prior.buffer.name}`);
  origin.check();
}
/* No child where none can start: said before the command is read. */
function needProc(what: string) { if (!Ed.proc.available()) signal('process-error', `No process here: ${what} runs commands in the desktop program (edwin, edwinclient)`); }

CMD('grep', async () => {
  needProc('grep');
  const origin = auxOrigin(GREP_KIND);
  const command = await Ed.readMini('Run grep (like this): ', String(L.get('grep-command') || ''), null, { kind: 'grep-command' });
  await confirmKill(origin);
  return [command, auxTicket(origin, command)];
}, 'COMMAND', 'Search the buffer\'s directory and show the results in *grep* (M-s g); M-g n visits them, g r runs it again. Only supported literal rg commands produce editable results.',
  async ([command, ticket]: SchemeValue[]) => { await start(GREP_KIND, command as string, undefined, ticket === undefined ? undefined : readOrigin(ticket, GREP_KIND, command)); return false; });
/* The structured grep and async-shell backends retain their own process ownership. */
function repeatOrigin() {
  const kind = kindOf(cur());
  if (!kind || !ownedAuxiliary(kind, cur())) return signal('user-error', 'Not an owned output buffer');
  const origin = auxOrigin(kind); origin.check(); return origin;
}
D('%output-repeat-request', '', 'Capture this unchanged output before a confirmation or deferred command.', () => auxTicket(repeatOrigin()));
Ed.blockingEditorPrimitive('%output-confirm-restart', 'REQUEST', 'Confirm replacing the issued grep or shell run.', async ([ticket]) => {
  const origin = readOrigin(ticket);
  if (!origin.source || origin.source !== origin.prior || Ed.frameContext() !== origin.frame) return signal('user-error', 'Not the owned output');
  await confirmKill(origin); return false;
});
Ed.blockingEditorPrimitive('%output-repeat!', 'REQUEST', 'Repeat only the captured grep or shell run.', async ([ticket]) => {
  const origin = readOrigin(ticket);
  if (Ed.frameContext() !== origin.frame) return signal('user-error', 'Not the owned output frame');
  await again(origin.kind, origin); return false;
});
D('%output-interrupt!', '', 'Interrupt this grep or shell run.', () => {
  const { prior: r, kind } = repeatOrigin();
  if (!r?.proc || r.ended) return signal('user-error', `No ${kind.word} is running`);
  r.proc.kill('INT');
  return false;
});
CMD('grep-mode', '', '', 'Switch the current buffer to Grep mode.', () => Ed.switchMajorMode(cur(), 'grep-mode'));
/* grep-mode's own keys, outside Evil and in Emacs state (scm/emacs.scm binds C-c C-p there). */
L.set('grep-mode-map', new Ed.Keymap('grep-mode-map'));
/* Disposal is tied to actual host removal, not a callable Scheme kill hook. */
const priorKilled = H.bufferKilled;
H.bufferKilled = b => {
  const r = auxBuffers.get(b); if (r) retireAux(r);
  discardGrepDraft(b); grepReports.delete(b);
  const name = ownedOutput.get(b)?.name;
  if (name && outputBuffers.get(name) === b) outputBuffers.delete(name);
  priorKilled?.(b);
};
Ed.onFrameEvent(({ type, frame }) => {
  if (type === 'blur' && frame && !Ed.frameLive(frame)) {
    const views = auxFrames.get(frame);
    if (views) for (const r of views.values()) retireAux(r);
    const leases = frameLeases.get(frame);
    if (leases) for (const lease of leases) dropExcerpt(lease);
  }
});

/* ---- Private row identity and lifecycle writeback ---- */
const EDIT_VAR = 'grep-edit-enabled';
const canStamp = () => !!Ed.host.files?.stamp;
function stampOf(f: string) { if (H.remoteFiles?.isPath(f)) return null; try { return Ed.host.files!.stamp!(f); } catch { return null; } }
interface GrepReport {
  frame: EdFrameState; name: string; ver: number; definition: EdBuffer['compile'];
  rows: EdGrepRow[]; checkOwner?(): void;
}
interface GrepDraft { report: GrepReport; text: string; starts: EdMarker[] }
const grepReports = new WeakMap<EdBuffer, GrepReport>();
const grepDrafts = new WeakMap<EdBuffer, GrepDraft>();
function holdGrepRows(b: EdBuffer, frame: EdFrameState, rows: EdGrepRow[], checkOwner?: () => void) {
  grepReports.set(b, { frame, name: b.name, ver: b.ver, definition: b.compile, rows, checkOwner });
}
function discardGrepDraft(b: EdBuffer) {
  const draft = grepDrafts.get(b);
  if (!draft) return;
  for (const start of draft.starts) start.set(null, null);
  grepDrafts.delete(b);
}
function checkGrepReport(b: EdBuffer, report: GrepReport) {
  if (grepReports.get(b) !== report || !Ed.bufferLive(b) || report.frame !== Ed.frameContext() ||
      b.name !== report.name || b.mode !== GREP_KIND.mode || b.compile !== report.definition ||
      b.file || b.shared || b.restriction || b.directory || b.excerpt || b.excerptList)
    return signal('user-error', 'This grep result is no longer the owned report');
}
function editMode(b: EdBuffer, on: boolean) { Ed.makeLocal(b, EDIT_VAR); b.locals!.set(EDIT_VAR, on); }
function editBegin(b: EdBuffer) {
  if (grepDrafts.has(b)) return;
  const r = auxBuffers.get(b);
  if (r?.proc && !r.ended) return signal('user-error', 'The grep is still running: its rows can be edited once it has ended');
  if (b.mode !== GREP_KIND.mode || !ownedOutput.has(b)) return signal('user-error', "Not a grep's output");
  const report = grepReports.get(b);
  if (!report || b.modified || !b.readOnly || b.ver !== report.ver)
    return signal('user-error', 'This grep is read-only: only complete, unchanged search results can be edited');
  checkGrepReport(b, report);
  report.checkOwner?.();
  if (!report.rows.length) return signal('user-error', 'No editable rows in this grep');
  if (!report.rows.some(row => row.proof))
    return signal('user-error', 'This grep is read-only: no row has a checked source from the search');
  const text = b.text, starts = [b.marker(0)];
  // Each original line owns the half-open interval up to the next start. A
  // whole-line deletion collapses it; it cannot reassign the following row.
  for (let nl = text.indexOf('\n'); nl !== -1; nl = text.indexOf('\n', nl + 1)) starts.push(b.marker(nl + 1));
  grepDrafts.set(b, { report, text, starts });
  b.readOnly = false;
  if (b.evilState !== 'emacs') b.evilState = 'normal';
  Ed.clearUndo(b); Ed.scheduleRender();
}
function editDone(b: EdBuffer, draft: GrepDraft, text: string, applied: boolean) {
  discardGrepDraft(b); editMode(b, false);
  if (b.text !== text) {
    const inhibit = E.inhibitModHooks;
    E.inhibitModHooks = true;
    try { Ed.applyLineDiff(b, text); }
    finally { E.inhibitModHooks = inhibit; }
  }
  b.readOnly = true; if (b.evilState !== 'emacs') b.evilState = 'motion';
  b.modified = false; Ed.clearUndo(b); Ed.clearEditLog(b);
  ownedOutput.get(b)!.ver = b.ver;
  if (applied) {
    // The displayed postimages are useful to read, but are not a new search receipt.
    grepReports.delete(b); grepExcerpts.delete(b);
  } else {
    draft.report.ver = b.ver;
    const excerpts = grepExcerpts.get(b); if (excerpts) excerpts.ver = b.ver;
  }
  Ed.scheduleRender();
}
function editAbort(b: EdBuffer) {
  const draft = grepDrafts.get(b);
  if (!draft) return signal('user-error', 'Not editing grep results');
  checkGrepReport(b, draft.report);
  editDone(b, draft, draft.text, false);
}
interface GrepFileDraft {
  proof?: EdGrepEditProof; lines: Map<number, EdGrepLineChange>; changed: boolean;
}
async function prepareGrepEdit(b: EdBuffer, ctx: EdLifecycleContext): Promise<EdLifecycleAction> {
  if (globalThis.EdCursors?.replaying()) return signal('user-error', 'Grep writeback cannot run during multiple-cursor replay');
  const draft = grepDrafts.get(b);
  if (!draft) return signal('user-error', 'Not editing grep results: C-c C-p begins');
  const { report, starts } = draft, version = b.ver;
  const checkDraft = () => {
    checkGrepReport(b, report); report.checkOwner?.();
    if (b.ver !== version || grepDrafts.get(b) !== draft || b.readOnly)
      signal('user-error', 'The grep draft changed since preparation');
  };
  const checked = { ...ctx,
    check() { ctx.check(); checkDraft(); },
    checkBinding() { ctx.checkBinding(); checkDraft(); },
  };
  if (ctx.checkTransaction) checked.checkTransaction = () => { ctx.checkTransaction!(); checkDraft(); };
  checked.check();
  if (b.rope.length > MAX_CHARS * 2) return signal('user-error', 'The grep draft is too large');
  const text = b.text;
  const refuseShape = () => signal('user-error', 'Result rows were inserted, split or joined; delete only whole rows or edit their text');
  const files = new Map<string, GrepFileDraft>();
  let at = 0;
  for (let i = 0; i < starts.length; i++) {
    const from = starts[i].pos!, to = i + 1 < starts.length ? starts[i + 1].pos! : text.length;
    if (from > to || (from !== to && (i + 1 < starts.length
      ? text.indexOf('\n', from) !== to - 1
      : text.indexOf('\n', from) !== -1))) return refuseShape();
    const row = report.rows[at];
    if (!row || row.line !== i) continue;
    at++;
    let f = files.get(row.file);
    if (!f) files.set(row.file, f = { proof: row.proof, lines: new Map(), changed: false });
    const line = f.lines.get(row.n) ?? { n: row.n, text: row.text, eol: row.eol, raw: row.raw };
    if (f.proof !== row.proof || line.text !== row.text || line.eol !== row.eol || line.raw !== row.raw)
      return signal('user-error', `${row.prefix} conflicting search preimages`);
    f.lines.set(row.n, line);
    if (from === to) continue; // Removing a result row never removes a source line.
    if (!text.startsWith(row.prefix, from) || from + row.prefix.length > to - 1)
      return signal('user-error', `${row.prefix} result row prefix changed`);
    const replacement = undisplayGrep(text.slice(from + row.prefix.length, to - 1));
    if (replacement === null) return signal('user-error', `${row.prefix} invalid display escape`);
    if (replacement === row.text) continue;
    if (!f.proof) return signal('user-error', `${row.prefix} has no checked source from the search`);
    if (line.replacement !== undefined && line.replacement !== replacement)
      return signal('user-error', `${row.prefix} two rows of its line ${row.n} were changed to different texts`);
    line.replacement = replacement; f.changed = true;
  }
  const changes: EdGrepEditFile[] = [];
  for (const [file, f] of files) if (f.changed) {
    const lines = [...f.lines.values()].sort((a, b) => a.n - b.n);
    changes.push({ file, proof: f.proof!, lines });
  }
  if (!changes.length) return { commit() { checked.check(); editDone(b, draft, draft.text, false); return [0, 0]; } };
  const shown = draft.text.split('\n');
  for (const row of report.rows) {
    const replacement = files.get(row.file)!.lines.get(row.n)!.replacement;
    if (replacement !== undefined) shown[row.line] = row.prefix + displayGrep(replacement);
  }
  return Ed.prepareGrepPublication(b, changes, checked, () => editDone(b, draft, shown.join('\n'), true));
}
function publishProjectGrep(frame: EdFrameState, dir: string | null, hits: readonly EdGrepProjectRow[]) {
  if (frame !== Ed.frameContext() || (frame !== E.implicit && !Ed.frameLive(frame)))
    return signal('user-error', 'The project grep is no longer in its owning frame');
  if (!hits.length || hits.length > MAX_LINES) return signal('user-error', 'No results or too many results for editable project grep');
  const command = 'Project grep', name = '*Project Grep*';
  const rows: EdGrepRow[] = [], text = [`${command}${dir ? ': ' + displayGrep(dir) : ''}`, ''];
  let units = text[0].length + 2;
  for (const { file, label, n, col, text: found, eol, raw, proof } of hits) {
    if (!Number.isSafeInteger(n) || n < 1 || (col !== null && (!Number.isSafeInteger(col) || col < 1)) || found.includes('\n'))
      return signal('user-error', 'Project grep returned an invalid source row');
    const prefix = `${displayGrep(label)}:${n}:${col === null ? '' : `${col}:`}`, line = prefix + displayGrep(found);
    units += line.length + 1;
    if (units > MAX_CHARS) return signal('user-error', 'Too much output for editable project grep');
    rows.push({ line: text.length, prefix, file, n, text: found, eol, raw, proof });
    text.push(line);
  }
  text.push('');
  const b = Ed.freshBuffer(name);
  Ed.registerBuffer(b);
  b.mode = GREP_KIND.mode; b.readOnly = true; b.evilState = 'motion'; b.compile = { dir, command };
  Ed.resetLocalText(b, new globalThis.Rope(text.join('\n')));
  ownedOutput.set(b, { name, ver: b.ver });
  holdGrepRows(b, frame, rows);
  Ed.selectWindow(show(b));
  return b;
}
Ed.grepEdits = { prepare: prepareGrepEdit, publish: publishProjectGrep };
Ed.lifecycleOps['grep-edit'] = (b, options, ctx) => {
  if (options !== false) return signal('user-error', 'Grep finish does not take paths, rows or receipts');
  return Ed.grepEdits.prepare(b, ctx);
};
D('%grep-edit-set!', 'ON?', 'Enter the owned grep draft, or discard it when turning off the mode.', ([on]: SchemeValue[]) => {
  const b = cur();
  try { if (on === true) editBegin(b); else if (grepDrafts.has(b)) editAbort(b); }
  finally { editMode(b, grepDrafts.has(b)); }
  return false;
});
D('%grep-edit-abort!', '', 'Restore the checked grep report, without editing its sources.', () => { editAbort(cur()); return false; });

/* ---- Raw matches for read-only grep excerpts ---- */
function checkedGrepOutput(b: EdBuffer | undefined) {
  const g = b && grepExcerpts.get(b);
  return g && b && ownedAuxiliary(GREP_KIND, b) && b.ver === g.ver ? g : null;
}
/* Only excerpts actually issued to Scheme need a separate pin lease. Their
   refresh capability survives replacement or removal of the output buffer. */
function issueSearch(search: GrepExcerptSearch, b: EdBuffer) {
  if (!grepRecipes.has(search.token)) {
    const { frame, command, dir, pin } = auxBuffers.get(b)!;
    let leases = frameLeases.get(frame); if (!leases) frameLeases.set(frame, leases = new Set());
    const lease = { pin, leases }; pin.refs++; leases.add(lease); excerptPins.register(search.token, lease);
    grepRecipes.set(search.token, { frame: new WeakRef(frame), output: search.output, command, dir, pin });
  }
  return search.token;
}
function excerptGrep(token: SchemeValue) {
  const recipe = Array.isArray(token) && grepRecipes.get(token);
  if (!recipe || recipe.frame.deref() !== Ed.frameContext()) return signal('user-error', 'Not a live grep excerpt list in this frame');
  return recipe;
}
D('%grep-excerpt-search', 'GREP', 'Identify the complete structured search GREP currently displays.', ([b]: SchemeValue[]) => {
  const output = Ed.toBuffer(b), search = checkedGrepOutput(output);
  if (output && search) return issueSearch(search, output);
  if (output && auxBuffers.get(output)?.proc) return signal('user-error', 'Wait for grep to finish before opening live excerpts');
  return signal('user-error', 'Live excerpts need complete, unchanged results from a supported ripgrep command');
});

interface GrepExcerptPage {
  search: GrepExcerptSearch; from: number; to: number; first: number;
  visitors: Map<string, EdBuffer | string>;
}
const grepPages = new WeakMap<SchemeValue[], GrepExcerptPage>();
const servedFile = (file: string) => !!(Ed.sync?.started && H.servedPath?.(file));
function hitStamp(search: GrepExcerptSearch, file: string) {
  const expected = search.stamps.get(file);
  return expected && !servedFile(file) && stampOf(file) === expected ? expected : null;
}
function hitLineAt(lines: GrepHitLine[], at: number) {
  let lo = 0, hi = lines.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1, line = lines[mid];
    if (line.first + line.ranges.length / 2 <= at) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

Ed.blockingEditorPrimitive('%grep-excerpt-fetch', 'SEARCH FROM COUNT', 'Prepare at most COUNT grep hits, opening only the source files of this page without selecting them.', async ([token, from, count]) => {
  const recipe = excerptGrep(token), search = checkedGrepOutput(recipe.output.deref());
  if (!search || search.token !== token) return signal('user-error', 'These grep results have changed; refresh the live excerpts');
  if (typeof from !== 'number' || !Number.isSafeInteger(from) || from < 0 || from > search.count ||
      typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || count > 128)
    return signal('user-error', 'Invalid grep excerpt page');
  const to = Math.min(search.count, from + count), first = hitLineAt(search.lines, from);
  const visitors: GrepExcerptPage['visitors'] = new Map();
  for (let i = first; i < search.lines.length && search.lines[i].first < to; i++) {
    const { file } = search.lines[i].row;
    if (visitors.has(file)) continue;
    if (!hitStamp(search, file)) {
      visitors.set(file, 'file changed, missing, or not verifiable'); continue;
    }
    try {
      const source = Ed.openLocalFile(file, false);
      visitors.set(file, (source instanceof Promise ? await source : source) || 'file is unavailable');
    } catch (e) {
      visitors.set(file, `cannot visit file: ${displayGrep(clip(Ed.errorText(e)))}`);
    }
  }
  const page: SchemeValue[] = [to, search.count];
  grepPages.set(page, { search, from, to, first, visitors });
  return page;
});

function verifiedVisitor(search: GrepExcerptSearch, file: string, b: EdBuffer | string) {
  if (typeof b === 'string') return b;
  const stamp = hitStamp(search, file);
  if (!stamp || (b.disk && b.disk.stamp !== stamp)) return 'file changed since grep';
  if (!E.buffers.includes(b) || !b.file || b.shared || servedFile(b.file) || b.directory || b.excerpt || b.excerptList)
    return 'source visitor is unavailable';
  if (b.file !== file) {
    const fs = Ed.host.files!;
    if (H.remoteFiles?.isPath(b.file) || stampOf(b.file) !== stamp) return 'source visitor no longer visits this file';
    try { if (fs.truename(b.file) !== fs.truename(file)) return 'source visitor no longer visits this file'; }
    catch (e) { return 'source filename cannot be verified'; }
  }
  if (b.modified) return 'source has unsaved changes';
  return b;
}

/* Verify the full recorded line and its terminator in the actual visitor, but read only that line.
   The reader may have removed a UTF-8 BOM and normalized all-CRLF files. */
function verifiedHitLine(b: EdBuffer, { row, latin }: GrepHitLine): { start: number; bom: number } | string {
  const format = b.fileFormat;
  if (format?.binary || format?.encoding === 'utf-16le' || format?.encoding === 'utf-16be' ||
      (latin && format?.encoding !== 'latin-1')) return 'source coding does not match grep';
  const rope = b.rope, start = rope.lineStart(row.n);
  if (rope.lineOf(start) !== row.n) return 'recorded line is no longer present';
  const norm = format?.eol === 'crlf';
  const bom = Number(row.n === 1 && !!format?.bom);
  const end = start + row.text.length - bom;
  const eol = row.eol === '' ? end === rope.length
    : row.eol === '\r\n' && !norm ? rope.charCodeAt(end) === 13 && rope.charCodeAt(end + 1) === 10
      : (row.eol === '\r\n') === norm && rope.charCodeAt(end) === 10;
  if (!eol || (bom && row.text.charCodeAt(0) !== 0xfeff) || rope.slice(start, end) !== row.text.slice(bom))
    return 'source line differs from grep';
  return { start, bom };
}

D('%grep-excerpt-compose', 'PAGE NAME HEADER FOOTER', 'Revalidate PAGE and compose the checked ranges without a suspension. HEADER and FOOTER are literal text.', ([ticket, name, header, footer]: SchemeValue[]) => {
  const page = Array.isArray(ticket) ? grepPages.get(ticket) : undefined;
  if (!page || !Array.isArray(ticket)) return signal('user-error', 'Not a prepared grep excerpt page');
  grepPages.delete(ticket);
  if (typeof name !== 'string' || typeof header !== 'string' || (footer !== false && typeof footer !== 'string'))
    return signal('wrong-type-argument', 'Expected literal grep excerpt labels');
  if (!globalThis.EdExcerptLists) return signal('user-error', 'Excerpt lists are not available in this host');
  const { search, from, to, first, visitors } = page;
  if (checkedGrepOutput(search.output.deref()) !== search) return signal('user-error', 'These grep results have changed; refresh the live excerpts');
  for (const [file, b] of visitors) visitors.set(file, verifiedVisitor(search, file, b));
  // No suspension or Scheme callback between verifying the visitors and
  // constructing the checked source ranges.
  const pieces: EdExcerptPiece[] = [header];
  for (let i = first; i < search.lines.length && search.lines[i].first < to; i++) {
    const hit = search.lines[i], { row, label, first, ranges } = hit;
    const visitor = visitors.get(row.file)!;
    const loc = typeof visitor === 'string' ? visitor : verifiedHitLine(visitor, hit);
    for (let j = Math.max(0, from - first) * 2; j < Math.min(ranges.length, (to - first) * 2); j += 2) {
      const a = ranges[j], z = ranges[j + 1];
      let why: string | undefined;
      if (typeof loc === 'string') why = loc;
      else if (a < loc.bom || z < a) why = 'match has no text range in this visitor';
      else if (a === z) why = 'empty match';
      else if (typeof visitor !== 'string') {
        const start = loc.start + a - loc.bom, end = loc.start + z - loc.bom;
        const rest = visitor.restriction;
        if (rest && (start < rest.s || end > rest.e)) why = 'match is outside source narrowing';
        else pieces.push({ source: visitor, start, end });
      }
      if (why) pieces.push(`[Unavailable: ${why}]`);
      pieces.push(`   — ${label}:${row.n}\n`);
    }
  }
  if (typeof footer === 'string') pieces.push(footer);
  return Ed.makeExcerptList(name, pieces);
});

Ed.blockingEditorPrimitive('%grep-excerpt-refresh', 'SEARCH', 'Run the exact search again in its original directory, and wait for complete results.', async ([token]) => {
  const recipe = excerptGrep(token);
  if (running(GREP_KIND)) return signal('user-error', 'A grep is still running; wait for it before refreshing');
  const origin = auxOrigin(GREP_KIND);
  const r = await start(GREP_KIND, recipe.command, recipe.dir, origin, recipe.pin);
  await r.exit;
  return Ed.withCommandFrame(origin.frame, () => {
    const search = checkedGrepOutput(r.buffer);
    return search ? issueSearch(search, r.buffer) : signal('user-error', 'Grep did not finish with usable results; see its output');
  });
});

/* ---- Shell commands: M-!, M-&, M-|, :! and the ! operator ----

   A shell line the user typed, run as sh -c COMMAND (sh from PATH, as compile's) in the buffer's directory, through
   Ed.proc only, so under its gates: the desktop program alone runs one, and never while the image replays, since
   each entry reaches Ed.proc.envFor before its first wait.

   shell-command waits for its child, and C-g stops the wait and kills it (KILL to its group). Its standard input
   is /dev/null, or the region's text for shell-command-on-region. What it prints, its error merged in, goes to
   *Shell Command Output*, and is shown in the echo area when it is one line, else in that buffer in another
   window. A command that ends in & runs as async-shell-command: its output streamed into *Async Shell Command* as
   a compilation's is, with no header and no error list.

   A filter (C-u M-|, :{range}!, the ! operator) and an insert (C-u M-!) put the command's standard output in the
   buffer only when the command exited 0, its output was whole UTF-8 text within SHELL_MAX_BYTES, and the buffer did
   not change while it ran; else the text stays as it was and the output and error go to *Shell Command Output*.
   Its error never enters the text: when it succeeded, the error's first line is shown in the echo area. :r !COMMAND
   replaces nothing, so there, as in evil, any exit code will do (diff exits 1), and is said in the echo area. */
const OUTPUT = '*Shell Command Output*';
const SHELL_MAX_BYTES = 16 * 1024 * 1024;
const SHELL_HISTORY = 'shell-command';
Ed.MODE_NAMES['async-shell-command-mode'] = 'Shell';
Ed.modeParents.set('async-shell-command-mode', 'special-mode');
interface ShellResult extends EdProcExit { out: string; err: string }

/* COMMAND run in DIR with INPUT (null: /dev/null) on its standard input, waited for; C-g kills it. MERGE puts its
   error in its output, in order; LOSSY shows a byte that is not UTF-8 as U+FFFD instead of stopping it. */
async function shellRun(command: string, dir: string | null, input: string | null, merge: boolean, lossy: boolean): Promise<ShellResult> {
  if (typeof command !== 'string' || !command.trim()) signal('user-error', 'No command to run');
  checkLocalDirectory(dir);
  /* Before the first wait: a replayed form is refused here (R16.15). */
  const env = await Ed.proc.envFor(boundedDirectory(dir || Ed.host.files?.cwd || '/')!);
  const out: string[] = [], err: string[] = [];
  const p = Ed.proc.spawn(['sh', '-c', input === null ? DEV_NULL + command : command], { cwd: dir || undefined, env: { ...env, TERM: 'dumb' }, merge, lossy, maxBytes: SHELL_MAX_BYTES, onOut: s => { out.push(s); }, onErr: s => { err.push(s); } });
  try { if (input) p.write(input); p.closeStdin(); } catch (e) { p.kill('KILL'); throw e; }
  const x = await Ed.jobs.waitFor(p.exit, () => { p.kill('KILL'); });
  return { ...x, out: out.join(''), err: err.join('') };
}
/* What went wrong, or '' when the command exited 0 with all of its output. */
function failure(x: ShellResult) {
  if (x.error) return `Shell command stopped: ${x.error}`;
  if (x.truncated) return `Shell command killed: its output passed ${SHELL_MAX_BYTES / 1024 / 1024} MiB`;
  if (x.signal) return killed('Shell command', x);
  if (x.stdoutComplete === false) return 'Shell command stopped: its standard output was incomplete';
  return x.code === 0 ? '' : `Shell command exited abnormally with code ${x.code}`;
}
/* TEXT in *Shell Command Output*: shown in the echo area when it is one line, else the buffer in another window.
   WHY, when not empty, is said in the echo area. */
function display(text: string, why: string) {
  text = text.replace(ESC, '').replace(/\x1b/g, '').replace(/\r\n/g, '\n');
  const b = outputBuffer(OUTPUT);
  b.readOnly = false; b.text = text; b.pt = 0; b.modified = false; Ed.clearUndo(b); Ed.clearEditLog(b);
  ownedOutput.get(b)!.ver = b.ver;
  const line = text.replace(/\n$/, '');
  if (!line) Ed.message(why ? `(${why}, with no output)` : '(Shell command succeeded with no output)');
  else if (!line.includes('\n')) Ed.message(why ? `${line}  [${why}]` : line);
  else { show(b); Ed.message(why); }
}
const shellCommandAsync = (command: string) => /(?<!&)(?<=(?:^|[^\\])(?:\\\\)*)&\s*$/.test(command);

/* M-!: COMMAND, its output shown, or with INSERT put at point in the current buffer. */
async function shellCommand(command: string, insert: boolean, origin?: AuxOrigin) {
  if (typeof command !== 'string') signal('wrong-type-argument', 'expected a string, got', command);
  if (shellCommandAsync(command)) { await start(ASYNC, command.replace(/&\s*$/, ''), undefined, origin); return false; }
  const b = cur();
  if (insert) return filterText(b, b.pt, b.pt, command, null, false);
  const x = await shellRun(command, directoryFor(b, false), null, true, true);
  display(x.out, failure(x));
  return false;
}
/* The text of B from S to E replaced by COMMAND's standard output, INPUT on its standard input; LINES: whole lines
   are filtered, and when the last has no newline the output's last newline is dropped. Point goes to S and the
   mark after the output (to the first non-blank of S's line when LINES). ANYEXIT: also when it did not exit 0.
   True when the text was replaced. */
async function filterText(b: EdBuffer, s: number, e: number, command: string, input: string | null, lines: boolean, anyExit = false) {
  Ed.checkRO(b);
  const ver = b.ver;
  const x = await shellRun(command, directoryFor(b, false), input, false, false);
  const why = failure(anyExit ? { ...x, code: 0 } : x);
  /* What it printed goes to *Shell Command Output*, unless that is the buffer whose text is to stay. */
  const refuse = (msg: string) => { if (ownedOutput.get(b)?.name === OUTPUT) Ed.message(msg); else display(x.out + x.err, msg); return false; };
  if (why) return refuse(`${why}; the text is left as it was`);
  if (!E.buffers.includes(b) || Ed.changedSince(b, ver)) return refuse('The buffer changed while the command ran; its text is left as it was');
  let out = x.out;
  if (lines && e > s && b.rope.at(e - 1) !== '\n' && out.endsWith('\n')) out = out.slice(0, -1);
  Ed.replaceText(b, s, e, out);
  b.pt = lines ? EvilCore.firstNonBlank(b.rope, s) : s;
  b.mark = s + out.length; b.markActive = false;
  const err = x.err.replace(ESC, '').trim().split('\n')[0], exit = failure(x);
  if (err || exit) Ed.message(err && exit ? `${err}  [${exit}]` : err || exit);
  return true;
}
/* M-|: the region's text on COMMAND's standard input; the output shown, or with REPLACE in place of the region. */
async function onRegion(beg: number, end: number, command: string, replace: boolean) {
  if (typeof command !== 'string') signal('wrong-type-argument', 'expected a string, got', command);
  const b = cur(), s = Math.max(0, Math.min(beg, end)), e = Math.min(b.rope.length, Math.max(beg, end));
  const input = b.rope.slice(s, e);
  if (replace) return filterText(b, s, e, command, input, false);
  const x = await shellRun(command, directoryFor(b, false), input, true, true);
  display(x.out, failure(x));
  return false;
}
/* The whole lines of B from L1 to L2 (from 1) through COMMAND. */
function filterLines(b: EdBuffer, l1: number, l2: number, command: string) {
  const t = b.rope, s = Ed.lineStartOf(t, l1), e = Math.min(t.length, Ed.eol(t, Ed.lineStartOf(t, l2)) + 1);
  return filterText(b, s, e, command, t.slice(s, e), true);
}
/* The region for M-|: Visual state's selection (which it leaves), else point and mark. */
function region(b: EdBuffer): [number, number] {
  if (EvilCore.stateOf(b) === 'visual') { const [s, e] = EvilCore.visualRange(b, true); return [s, e]; }
  if (b.mark === null) signal('user-error', 'The mark is not set now, so there is no region');
  return [Math.min(b.pt, b.mark!), Math.max(b.pt, b.mark!)];
}
const readShell = (prompt: string) => Ed.readMini(prompt, '', null, { kind: SHELL_HISTORY });

CMD('shell-command', async () => {
  needProc('shell-command');
  /* The prefix is this command's, not the minibuffer's: it would repeat each character typed there. */
  const insert = E.prefixArg !== null; E.prefixArg = null;
  const origin = auxOrigin(ASYNC);
  const command = await readShell('Shell command: ');
  if (shellCommandAsync(command)) { await confirmKill(origin); return [command, insert, auxTicket(origin, command)]; }
  return [command, insert];
}, 'COMMAND &optional INSERT', 'Run the shell line COMMAND in the buffer\'s directory and show its output: one line in the echo area, more in *Shell Command Output* (M-!). With a prefix argument (INSERT), put its output at point, only when it exits 0. A COMMAND ending in & runs as async-shell-command.',
  async ([command, insert, ticket]: SchemeValue[]) => shellCommand(command as string, insert !== undefined && insert !== false, ticket === undefined ? undefined : readOrigin(ticket, ASYNC, command)));
CMD('async-shell-command', async () => {
  needProc('async-shell-command');
  const origin = auxOrigin(ASYNC);
  const command = await readShell('Async shell command: ');
  await confirmKill(origin);
  return [command, auxTicket(origin, command)];
}, 'COMMAND', 'Run the shell line COMMAND in the buffer\'s directory and show its output in *Async Shell Command* as it comes (M-&); C-c C-k there interrupts it, and killing the buffer kills it.',
  async ([command, ticket]: SchemeValue[]) => { await start(ASYNC, command as string, undefined, ticket === undefined ? undefined : readOrigin(ticket, ASYNC, command)); return false; });
CMD('shell-command-on-region', async () => {
  needProc('shell-command-on-region');
  const replace = E.prefixArg !== null, b = cur(), [s, e] = region(b);
  E.prefixArg = null;
  if (replace) Ed.checkRO(b);
  const command = await readShell(replace ? 'Shell command on region (replace): ' : 'Shell command on region: ');
  return [s + 1, e + 1, command, replace];
}, 'START END COMMAND &optional REPLACE', 'Run the shell line COMMAND with the region\'s text on its standard input and show its output as shell-command does (M-|). With a prefix argument (REPLACE), its standard output takes the place of the region, only when it exits 0.',
  async ([s, e, command, replace]: SchemeValue[]) => onRegion((s as number) - 1, (e as number) - 1, command as string, replace !== undefined && replace !== false));
D('insert-shell-output', 'COMMAND', 'Insert the standard output of the shell line COMMAND at point, whatever its exit code. Return its length.', async ([command]: SchemeValue[]) => {
  needProc(':r !');
  const b = cur(), before = b.rope.length;
  return await filterText(b, b.pt, b.pt, command as string, null, false, true) ? b.rope.length - before : 0;
});
/* :!COMMAND shows COMMAND's output; :{range}!COMMAND filters those lines through it. */
CMD('evil-ex-shell-command', async () => {
  needProc(':!');
  const ex = E.ex, command = (await Ed.specCodes.sh())[0] || '';
  return ex && ex.lines ? [ex.lines[0], ex.lines[1], command] : [false, false, command];
}, 'L1 L2 COMMAND', 'Filter the lines L1 to L2 (from 1) through the shell line COMMAND, its standard output in their place only when it exits 0 (:{range}!COMMAND); with no lines, run it as shell-command does (:!COMMAND).',
  async ([l1, l2, command]: SchemeValue[]) => {
    if (typeof command !== 'string') signal('wrong-type-argument', 'expected a string, got', command);
    if (l1 === false) return shellCommand(command as string, false);
    const b = cur(), last = Ed.lineNo(b.rope, Ed.lastLineStart(b.rope)), a = Math.min(l1 as number, l2 as number), z = Math.max(l1 as number, l2 as number);
    if (!Number.isInteger(a) || a < 1 || z > last) signal('user-error', 'E16: Invalid range');
    return filterLines(b, a, z, command as string);
  });
L.put(intern('evil-ex-shell-command'), 'evil-repeat', intern('abort'));
L.put(intern('evil-ex-shell-command'), 'evil-ex-address', intern('lines'));

/* Noninteractive native callers use the same Scheme consumer and checked publication. */
async function compiled(spec: SchemeValue[]) {
  const refused = Ed.proc.refusal();
  if (refused) return signal('process-error', refused);
  const frame = E.frame ?? E.implicit, recipe = recipes.get(spec)!;
  try {
    const s = await Ed.callWithEditorIO(intern('compilation--start'), [spec]);
    return Ed.withCommandFrame(frame, () => {
      const r = reportOf(s);
      if (!r.api || r.recipe !== recipe || bufferStreams.get(r.api.buffer) !== s)
        return signal('user-error', 'The returned compilation was not installed for this request');
      return r.api;
    });
  } catch (e) {
    // Recall what this invocation actually opened, never the hook's substitute.
    const source = recipe.source?.deref(); if (source) Ed.viewStreams.releaseSource(source);
    throw e;
  }
}
Ed.compile = { start: (command, dir) => compiled(request(command, dir)),
  recompile: async () => {
    const refused = Ed.proc.refusal(); if (refused) return signal('process-error', refused);
    const b = frameOutputs.get(E.frame ?? E.implicit)?.deref(), s = b && bufferStreams.get(b);
    if (!s || !b || !reportBuffer(b)) return signal('user-error', 'No compilation to run again: run compile first');
    return compiled(request(reportOf(s).command, undefined, s));
  },
  running: compilationRunning,
  grep: (command, dir) => start(GREP_KIND, command, dir), regrep: () => again(GREP_KIND), grepping: () => running(GREP_KIND),
  errors: (text: string, dir: string | null) => scan(newParse(dir), text, false, true), directory: b => directoryFor(b, false) };
})();
