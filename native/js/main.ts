/* edwin, the program: Edwin in a terminal (DT1), as a Vim or Emacs would run, and a usable $EDITOR; or in a
   window of its own (DT2, --gui). Under the name edwinclient it is a frame of an edwind, as emacsclient is of an
   Emacs daemon. On Windows, edwin also attaches when explicitly pointed at a remote edwind.

     edwin [-nw | -g] [--title NAME] [-R] [-f COMMAND] [+LINE[:COL]] [FILE | DIR | -]...
     edwin [-nw | -g] [--title NAME] [-R] [-f COMMAND] --diff LEFT RIGHT
     edwinclient [-t | -c [-n]] [--title NAME] [-R] [-a] [--socket PATH | --remote HOST:SOCKET] [-f COMMAND] [+LINE[:COL]] [FILE | DIR | -]...
     edwinclient [-a] [--socket PATH | --remote HOST:SOCKET] -e FORM...

   The core runs as a model frame (display.ts) drawn by term.ts, or by the window (gui.ts and the Rust side's
   gui/, which opened it before this file runs: N.guiSize() says so). Files are read and written directly
   (host-native.ts). edwinclient's edwind is the one main.rs attached to before anything was drawn (N.edwind()); the
   notes under its notes directory are opened through it, shared with the browser's frames. Through --remote
   HOST:SOCKET it is the edwind on another machine, reached through ssh (DT3); its notes are then named as they are
   under its notes directory. -e evaluates each FORM in edwind and prints its value, with no frame; -f runs
   COMMAND in the new frame, once the files are visited, as the key <cmd:COMMAND> would. -n (with -c) returns at
   once: main.rs checks the display and the edwind, then runs the same line without -n detached, its standard
   error appended to the log (prelude.ts). The process
   ends with the status the user asked for: :q, :wq, ZZ and C-x C-c give 0, :cq gives 1 (or its argument), so git
   commit and sudoedit can tell an abort. C-z suspends to the shell; fg resumes (in the window, C-z iconifies it). */
(function () {
'use strict';
const N = globalThis.__n, H = globalThis.EdNativeHost, T = globalThis.EdTerm;
globalThis.__native.thaw();   // before anything here sets a timer, which it would move with the snapshot's
const client = N.client(), windows = N.windows(), NAME = client ? 'edwinclient' : 'edwin';
/* The command line, as parseArgs reads it. line: +LINE (Infinity for + alone); col: +LINE:COL's COL, in characters
   from 1; files: with -e, the FORMs (every argument after it, and a FILE before it too, as emacsclient takes them);
   funcall: -f's COMMAND. */
interface MainOpts { files: string[]; line: number | null; col: number | null; funcall: string | null; readOnly: boolean; eval: boolean; stdin: boolean; diff: boolean; help: boolean; version: boolean }
/* -f's COMMAND, as main.rs checks it: a command's name, never a form. Printable ASCII of the kinds a symbol is made
   of, with nothing that could open a form, a string or a comment. */
const COMMAND_NAME = /^[A-Za-z0-9!$%&*+\-./:=?@^_~]+$/;
const VERSION = `${NAME} ${N.version}`;
const LEAVE = `Leave with :q (or :wq, ZZ, C-x C-c); :cq leaves with exit status 1.
${windows ? 'Shell suspend is not supported on Windows.' : 'C-z suspends to the shell.'}`;
const USAGE = client ? `Usage: edwinclient [OPTION]... [+LINE[:COL]] [FILE | DIR]...
       edwinclient [OPTION]... -e FORM...
Edit FILEs or browse DIRs in a frame of edwind, Edwin's daemon (edwin --daemon), in this terminal or in a window.

  -t, -nw, --tty     a frame in this terminal (the default)
  -c, --create-frame a frame in a window of its own (EDWIN_FONT="Family 11" sets its font)
  -n, --no-wait      ${windows ? 'not supported on Windows' : 'with -c: return at once, leaving the window open (once its display and the edwind answer)'}
  --geometry=COLSxROWS  the window's first size in characters (100x36)
  --title NAME       the window's title, whatever it shows (its app_id and WM_CLASS are edwin)
  -e, --eval         the arguments that follow are Scheme forms: evaluate each in edwind and print its value
  -f, --funcall COMMAND  run the command named COMMAND in the frame once the files are open (a name that
                     is no command ends edwinclient with status 1)
  -R, --read-only    visit the files read-only
  --socket PATH      the edwind listening on PATH
  --remote HOST:SOCKET  the edwind listening on SOCKET on HOST, through ssh; FILEs are then its notes, by
                     their names under its notes directory. Of this machine the frame opens only the
                     files named here with a path (./FILE) or dropped on its window
  -a, --start-daemon ${windows ? 'not supported on Windows' : 'start your own edwind (edwin --daemon) when none answers'}
  +LINE, +           start on line LINE of the first file (+ alone: its last line)
  +LINE:COL          start there on character COL of the line (from 1)
  -                  edit what arrives on standard input
  -h, --help         show this text;  --version  show the version

Without --socket or --remote the edwind is the one on $EDWIN_SOCKET, else on ${windows ? 'the user’s local named pipe' : '$XDG_RUNTIME_DIR/edwin/edit.sock'};
when none answers edwinclient says so and exits with status 1. Notes under edwind's notes directory are its
buffers, shared with its other frames; every other file is this frame's own.
${LEAVE} edwind's init file is the one that runs.
` : `Usage: edwin [OPTION]... [+LINE[:COL]] [FILE | DIR]...
       edwin [OPTION]... --diff LEFT RIGHT
       edwin --module-install NAME | --module-update NAME [VERSION] | --module-remove NAME
       edwin --module-list | --module-index-update
Edit FILEs or browse DIRs in Edwin, in this terminal or in a window. ${windows ? 'Set $EDWIN_SOCKET to ssh://HOST/SOCKET to attach remotely.' : 'edwin never attaches to edwind; edwinclient does.'}

  -nw, -t, --no-window  use this terminal (the default)
  -g, --gui          open a window (EDWIN_FONT="Family 11" sets its font)
  --geometry=COLSxROWS  the window's first size in characters (100x36)
  --title NAME       the window's title, whatever it shows (its app_id and WM_CLASS are edwin)
  -f, --funcall COMMAND  run the command named COMMAND once the files are open (a name that is no command
                     ends edwin with status 1)
  -R, --read-only    visit the files read-only
  --diff LEFT RIGHT  compare two files side by side in an editor tab
${windows ? `  --remote HOST:SOCKET  attach to edwind through SSH; FILEs are its notes
  --daemon           not supported on Windows` : `  --daemon           start your own edwind in the background (--fg-daemon: in the foreground), for
                     edwinclient to attach to, as emacsclient does to emacs --daemon
  --web              attached Edwin in your browser: your own edwind, served on loopback only, with a
                     link that signs the browser in once (edwin --web --help)`}
  +LINE, +           start on line LINE of the first file (+ alone: its last line)
  +LINE:COL          start there on character COL of the line (from 1)
  -                  edit what arrives on standard input
  -h, --help         show this text;  --version  show the version
  --module-install NAME  approve and install a module from the index
  --module-update NAME [VERSION]  approve an update (default: the indexed version)
  --module-remove NAME   remove the module's managed versions
  --module-list         list installed modules and local index entries
  --module-index-update refresh the built-in index from the Edwin repository

${LEAVE} Your init file is ~/.config/edwin/init.scm.
`;
const ESC_MS = Number(N.env('EDWIN_ESC_MS')) || 25;     // how long a lone ESC waits for the rest of a sequence
const FENCE_MS = 60;                                     // how long the first draw waits for the terminal's replies
const DRAIN_MS = 5000;                                   // how long quitting waits for edwind to confirm edits
const WELCOME_MS = Number(N.env('EDWIN_TEST_WELCOME_MS')) || 30000;
/* EDWIN_TRACE=1 logs how long each startup step took (in the log file, as console does), and every shipped source
   this start loads itself because the snapshot does not hold it. */
const trace = N.env('EDWIN_TRACE') ? ((what: string) => console.log(`startup ${what} ${N.now().toFixed(1)} ms`)) : () => {};
trace('main');

/* main.rs read the same command line before V8 started, and acted on it only when this finds nothing wrong. */
function parseArgs(argv: string[]) {
  const o: MainOpts = { files: [], line: null, col: null, funcall: null, readOnly: false, eval: false, stdin: false, diff: false, help: false, version: false };
  let opts = true, named = 0, forms = 0, noWait = false, window = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (o.eval) { o.files.push(a); forms++; continue; }
    if (!opts) { o.files.push(a); continue; }
    if (a === '--') opts = false;
    else if (a === '-h' || a === '--help') o.help = true;
    else if (a === '--version') o.version = true;
    else if (a.startsWith('--geometry=')) {
      /* main.rs sized the window, from digits only, each within a u32, as here. */
      const g = /^(\d+)x(\d+)$/.exec(a.slice(11));
      if (!g || Number(g[1]) > 0xffffffff || Number(g[2]) > 0xffffffff) throw new Error(`--geometry wants COLSxROWS, not ${a.slice(11)}`);
    }
    /* main.rs titled the window: the next argument, whatever it is, or what follows =. */
    else if (/^--title(=|$)/.test(a)) {
      if (!(a.includes('=') ? a.slice(8) : argv[++i])) throw new Error('--title needs a name');
    }
    /* -f COMMAND: the next argument whatever it is, as main.rs takes it, or what follows =. Once: a second command
       fed behind the first would be read by the first's prompt, if it has one, as its answer. */
    else if (/^(-f|--funcall(=.*)?)$/.test(a)) {
      const flag = a.replace(/=.*/, ''), v = a.includes('=') ? a.slice(10) : argv[++i];
      if (o.funcall !== null) throw new Error('-f runs one command; give it once');
      if (!v) throw new Error(`${flag} needs a command's name`);
      if (!COMMAND_NAME.test(v)) throw new Error(`${flag} takes a command's name, not ${v}`);
      o.funcall = v;
    }
    else if (a === '-R' || a === '--read-only') o.readOnly = true;
    else if (!client && a === '--diff') {
      if (o.diff) throw new Error('--diff can be given only once');
      o.diff = true;
    }
    else if (a === '-') o.stdin = true;
    /* +, +LINE and +LINE:COL; any other +... is a file name, as Emacs takes it, so main.rs (which leaves it to this)
       and this agree. */
    else if (/^\+(\d+(:\d+)?)?$/.test(a)) {
      const [l, c] = a.slice(1).split(':');
      o.line = a === '+' ? Infinity : Number(l);
      o.col = c === undefined ? null : Number(c);
    }
    else if (!client && ['-nw', '--no-window', '-t', '-g', '--gui'].includes(a)) { /* main.rs chose */ }
    /* main.rs chose (the last of these wins), started edwind, or detached */
    else if (client && ['-c', '--create-frame'].includes(a)) window = true;
    else if (client && ['-t', '-nw', '--tty'].includes(a)) window = false;
    else if (client && ['-n', '--no-wait'].includes(a)) noWait = true;
    else if (client && ['-a', '--start-daemon'].includes(a)) { /* main.rs started it */ }
    else if (client && (a === '-e' || a === '--eval')) o.eval = true;
    else if ((client && /^--socket(=|$)/.test(a)) || ((client || windows) && /^--remote(=|$)/.test(a))) {
      const v = a.includes('=') ? a.slice(a.indexOf('=') + 1) : argv[++i];
      if (!v) throw new Error(`${a.replace(/=.*/, '')} needs ${a.startsWith('--socket') ? 'a path' : 'a host'}`);
      if (++named > 1) throw new Error('--socket and --remote name one edwind; give one of them once');
    }
    else if (windows && /^(--daemon|--fg-daemon|--web|-a|--start-daemon)$/.test(a)) {
      throw new Error(`starting edwind with ${a} is not supported on Windows`);
    }
    else if (windows && !client && /^--socket(=|$)/.test(a)) {
      throw new Error('for a local edwind on Windows, use edwinclient.exe --socket PIPE');
    }
    else if (a.startsWith('-') && a.length > 1) {
      const theirs = !client && /^(-a|-c|-e|-n|--(standalone|socket|remote|start-daemon|create-frame|eval|no-wait)(=.*)?)$/.test(a);
      throw new Error(`unknown option ${a} (${theirs ? 'edwin never attaches to edwind; edwinclient does' : NAME + ' --help lists them'})`);
    }
    else o.files.push(a);
  }
  if (o.eval && !forms && !o.help && !o.version) throw new Error('-e needs a form');
  if (o.diff && (o.files.length !== 2 || o.stdin || o.line !== null)) {
    throw new Error('--diff needs exactly two file names (no +LINE[:COL] or standard input)');
  }
  if (o.eval && o.funcall !== null) throw new Error('-f runs a command in a frame, and -e opens none');
  /* As main.rs refuses them, before it detaches: the frame left behind is a window, and outlives standard input. */
  if (noWait && !o.help && !o.version) {
    if (o.eval) throw new Error('-n leaves a frame open, and -e opens none');
    if (!window) throw new Error('-n leaves the frame in a window of its own: give -c');
    if (o.stdin) throw new Error('-n reads no standard input (-): the frame outlives this command');
  }
  return o;
}

const argv = N.args();
if (!client && argv[0]?.startsWith('--module-')) {
  if (!globalThis.EdBooted) N.load('native/boot');
  N.load('native/module-manager');
  globalThis.EdNativeModules.cli(argv);
  return;
}
let opts: MainOpts;
try { opts = parseArgs(argv); } catch (e) { N.eprint(`${NAME}: ${e.message}\n`); N.exit(2); return; }
if (opts.help) { N.print(USAGE); N.exit(0); return; }
if (opts.version) { N.print(VERSION + '\n'); N.exit(0); return; }
/* main.rs opened the initial connection before taking the terminal. */
const edwind = N.edwind();
if (client && !edwind) {
  N.eprint('edwinclient: no edwind was attached; check --socket or EDWIN_SOCKET, or use edwin standalone\n');
  N.exit(70); return;
}
if (opts.eval) { evaluate(opts.files, edwind!); return; }
/* Attached over ssh, all Scheme here is the other machine's: it has the small host of host-native.ts, and of this
   machine's files only those named on the command line, handed over now, before any of it runs. A name that is not a
   path here (not /…, ~…, ./… or ../…) is one of edwind's notes, and any other is a file here, even where the two
   machines share the notes directory's path. */
const isRemote = (p: string) => p.startsWith('ssh://');
const remote = !!edwind && isRemote(edwind[0]);
const remoteNote = (name: string) => remote && !/^(\/|~|\.\.?(\/|$))/.test(name)
  && !(windows && /^(?:[a-z]:[/\\]|\\|\.\.?\\)/i.test(name));
if (remote) for (const f of opts.files) if (f && !remoteNote(f)) H.handOver(f);

/* Only the first hello is a startup wait; after welcome a frame keeps the usual reconnect policy. */
function welcomeDeadline(path: string, fail: (why: string) => void) {
  let pending = true, timer: number | undefined;
  const received = () => { pending = false; clearTimeout(timer); };
  const reject = (why: string) => {
    if (!pending) return;
    received();
    fail(`cannot attach to edwind at ${path}: ${why}`);
  };
  return {
    sent() { timer = setTimeout(() => reject(`no welcome in ${WELCOME_MS / 1000} s`), WELCOME_MS); },
    received,
    closed(why: string | null) { reject('connection closed before welcome' + (why ? ': ' + why : '')); },
  };
}

/* edwinclient -e: each form in turn, as a client of kind cli, whose failing form gives its error at once (a frame's
   would wait in the debugger). Its value goes to stdout as write prints it, and a newline; the first error ends
   the run with status 1. A definitional form enters edwind's image log as one typed in a frame does. */
function evaluate(forms: string[], [path, id]: [string, number]) {
  let n = 0, done = false;
  const send = (m: object) => N.sockSend(id, JSON.stringify(m));
  const end = (code: number, why?: string) => { if (done) return; done = true; welcome.received(); if (why) N.eprint(`edwinclient: ${why}\n`); N.exit(code); };
  const welcome = welcomeDeadline(path, why => end(1, why));
  const next = () => { if (n === forms.length) end(0); else send({ t: 'call', rid: 'e' + n, form: forms[n], ctx: {} }); };
  globalThis.__native.handlers.sock = (sid, line) => {
    if (sid !== id || done) return;
    if (line === null) { welcome.closed(N.sockError(id)); end(1, 'edwind closed the connection' + (N.sockError(id) ? ': ' + N.sockError(id) : '')); return; }
    let m: { t: string; rid?: string; msg?: string; value?: unknown; error?: { report: string } };
    try { m = JSON.parse(line); } catch (e) { end(1, 'edwind sent a line that is not JSON'); return; }
    if (m.t === 'ping') send({ t: 'pong', rid: m.rid });
    else if (m.t === 'welcome') { welcome.received(); next(); }
    else if (m.t === 'error') end(1, m.msg || 'edwind refused the request');
    else if (m.t === 'result' && m.rid === 'e' + n) {
      if (m.error) { end(1, m.error.report); return; }
      N.print(String(m.value) + '\n');
      n++; next();
    }
  };
  globalThis.__native.handlers.signal = name => {
    const code = ({ HUP: 1, INT: 130, QUIT: 131, TERM: 143 } as Record<string, number>)[name];
    if (code) end(code);
  };
  send({ t: 'hello', proto: 1, cid: crypto.randomUUID().replace(/-/g, ''), kind: 'cli', device: 'edwinclient', caps: {} });
  welcome.sent();
}

/* Standard input as a buffer (edwin -), read before the terminal is taken. */
const stdin = opts.stdin ? N.readStdin() : null;
/* The window main.rs opened (edwin -g, edwinclient -c), else the terminal. */
const gui = N.guiSize() !== null;
if (gui) N.load('native/gui');
if (!gui) {
  try { if (!N.ttyOpen()) throw new Error('no terminal to draw on (/dev/tty)'); }
  catch (e) { N.eprint(`${NAME}: ${e.message}\n`); N.exit(1); return; }
}
const screen = gui ? globalThis.EdGui.screen() : null;

/* ---------- the terminal ---------- */
const envOf = (k: string) => H.env(k) || '';
const enc = gui ? null : T.encoder({ color: envOf('EDWIN_COLOR') || T.colorMode({ COLORTERM: envOf('COLORTERM'), TERM: envOf('TERM'), TERM_PROGRAM: envOf('TERM_PROGRAM') }), defaultColors: envOf('EDWIN_DEFAULT_COLORS') === '1' });
const dec = gui ? null : T.decoder();
let terminalActive = !gui;
const out = (s: string) => { if (terminalActive) N.ttyWrite(s); };
let size = gui ? null : N.ttySize();
let backend: EdDisplayBackend = gui ? screen!.backend : {
  tty: true,
  size: () => ({ cols: Math.max(8, size![0]), rows: Math.max(3, size![1]) }),
  draw: m => { if (terminalActive) N.ttyWrite(enc!.draw(m)); },
  bell: () => out(enc!.bell()),
};
/* The theme: EDWIN_THEME, else what the terminal reports (the desktop's, in the window), else COLORFGBG, else
   dark. A terminal reports its background colour and its colour scheme (asked after the background, and sent
   again whenever it changes, so the frame follows the terminal); the later report wins. */
const forced = /^(dark|light)$/.test(envOf('EDWIN_THEME')) ? envOf('EDWIN_THEME') as 'dark' | 'light' : null;
const fgbg = /;(\d+)$/.exec(envOf('COLORFGBG'));
let theme = forced || (gui && screen!.theme()) || (fgbg ? (Number(fgbg[1]) === 7 || Number(fgbg[1]) >= 9 ? 'light' : 'dark') : 'dark');
/* The first draw waits briefly for the terminal's replies (its background colour); a window has none. */
let fenceDone: (() => void) | null = null;
const fence = new Promise<void>(r => { fenceDone = r; setTimeout(r, gui ? 0 : FENCE_MS); });
if (!gui) { out(enc!.enter()); N.ttyFlush(); }

/* The connection main.rs opened to edwind: the first of the boot (for a remote edwind, the one ssh). */
let firstId: number | null = edwind ? edwind[1] : null;

/* ---------- the core: in the startup snapshot already (boot.ts, edwin's), or loaded now (edwinclient's) ---------- */
if (!globalThis.EdBooted) { globalThis.EdBootAttach = !!edwind; N.load('native/boot'); trace('core loaded'); }
if (N.env('EDWIN_TRACE')) {
  const { load } = N, { config } = globalThis.EdHost;
  N.load = name => { console.log(`startup loads ${name}`); load(name); };
  globalThis.EdHost.config = name => { console.log(`startup reads ${name}`); return config(name); };
}
N.load('brain-status');
/* What a remote edwind's Scheme must not reach: this machine's modules, and SSH from this machine. */
if (!remote) { N.load('native/module-manager'); N.load('native/remote-files'); }
const host = globalThis.EdHost;
host.init!();
const copy = (s: string) => {
  if (gui) screen!.backend.clipboard.write('clipboard', s);
  else if (s.length > 100000 || envOf('EDWIN_OSC52') === '0') return false;
  else out(enc!.clipboard(s));
  return true;
};
host.onClipboard = copy;
const Ed = globalThis.Ed, L = globalThis.L, E = Ed.E;
if (gui) globalThis.EdGui.installSettings();

/* ---------- the clipboard of a frame attached over ssh ----------
   Its Scheme writes the clipboard only while a key or a click of the person is handled, and the program says so on the
   last row, over whatever the frame draws there, until a later key or click and for NOTICE_MS at least, and at the shell
   when the frame leaves the terminal before that. A window waits that long before it closes or is iconified. Its Scheme
   never reads the clipboard: the window's paste key and middle button hand the text over as a terminal's paste
   arrives. */
let notice = '', noticed = Infinity, notices = 0, copyUntil = 0;
const ACT_MS = 5000;                                     // how long one key or click may take to write it
const NOTICE_MS = 2000;                                  // how long the notice stays at least, whatever is typed
/* Once the notice, if there is one, has been on the screen that long. */
async function seen() {
  while (notice && N.now() < noticed + NOTICE_MS) await new Promise(r => setTimeout(r, Math.min(50, noticed + NOTICE_MS - N.now())));
}
function guardClipboard(screen: EdDisplayBackend) {
  const { clipboard, loadImage, ...rest } = screen;
  let last: EdDisplayModel | null = null, act = 0;
  const draw = () => {
    if (!last) return;
    if (!notice) { screen.draw(last); return; }
    const { cols, rows, faces, lines, images } = last;
    screen.draw({ ...last, faces: [...faces, { fg: '#000000', bg: '#ffd75f' }], images: images?.filter(i => i.y + i.h < rows),
      lines: lines.with(rows - 1, [{ x: 0, w: cols, text: notice.slice(0, cols).padEnd(cols), f: faces.length }]) });
  };
  backend = { ...rest, draw(m) { last = m; draw(); },
    ...(loadImage && { async loadImage(path) { try { return await loadImage(H.reach(path)); } catch (e) { return { error: e.message }; } } }) };
  host.onClipboard = (s, what = '') => {
    if (quitting || exiting || N.now() > copyUntil || !copy(s)) return false;
    const n = s.split(/\r\n|[\r\n]/).length - (/[\r\n]$/.test(s) ? 1 : 0);
    notice = `${n} line${n === 1 ? '' : 's'} put on the clipboard${what}`;
    noticed = Infinity;
    draw();
    // The drawing reaches the screen when the event loop comes round, so not while this key's command still runs.
    const mine = ++notices;
    setTimeout(() => setTimeout(() => { if (mine === notices) noticed = N.now(); }));
    return true;
  };
  return (ev: EdDisplayEvent) => {
    const down = ev.type === 'key' || (ev.type === 'mouse' && ev.action === 'down');
    if (down && notice) {
      const n = notices;
      void seen().then(() => { if (n === notices && notice) { notice = ''; draw(); } });
    }
    const paste = ev.type === 'key' ? ev.key === '<cmd:system-clipboard-yank>' && 'clipboard'
      : down && ev.button === 1 && clipboard?.primary && 'primary';
    if (paste && clipboard) {
      void clipboard.read(paste).then(text => { if (text && frame) Ed.display.input(frame, { type: 'paste', text }); });
      return;
    }
    if (!down && !(ev.type === 'mouse' && ev.action === 'up')) { Ed.display.input(frame!, ev); return; }
    const mine = ++act;
    copyUntil = N.now() + ACT_MS;
    Ed.display.input(frame!, ev);
    void Ed.whenIdle().then(() => { if (mine === act) copyUntil = 0; });
  };
}
const guarded = remote ? guardClipboard(backend) : undefined;
const input = guarded ?? ((ev: EdDisplayEvent) => Ed.display.input(frame!, ev));

let frame: EdFrame | null = null, quitting = false, exiting = false, escTimer: number | null = null;
function leaveTerminal() {
  if (!terminalActive) return;
  out(enc!.leave() + (notice && notice + '\r\n'));
  terminalActive = false;  // The command loop can still redisplay before the native loop returns.
}
function finish(code: number, why?: string, restart = false) {
  if (exiting) return;
  exiting = true;
  const commits = Ed.jobs.list().filter(job => job.committing);
  if (commits.length) {
    const warning = `${NAME}: quit before reporting the outcome of ${commits.map(job => job.name.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ')).join(', ')}; verify before retrying`;
    why = why ? `${why}\n${warning}` : warning;
  }
  if (why) { console.error(why); if (!windows) N.eprint(why + '\n'); }
  leaveTerminal();
  if (!gui) N.ttyClose();   // Flush the leave string, then restore termios and close /dev/tty.
  if (why && windows) N.eprint(why + '\n');
  if (gui && notice) N.eprint(notice + '\n');   // a window that a signal ends does not wait
  void Ed.jobs.shutdown(0);
  EdPool.shutdown();
  N.exit(code, restart);
}
/* End the program: storage flushed, the terminal given back, then exit with CODE. */
async function quit(code: number, restart = false, check?: () => void) {
  if (quitting) return;
  quitting = true;
  const saving = attached ? [...Ed.sync.buffers.values()].filter(b => b.saving) : [];
  if (gui) await seen();
  if (attached) await drain();
  /* A save edwind refused (a full disk, a lost file) keeps the program open, as Vim stays when :wq cannot write. */
  const refused = saving.filter(b => b.saveError);
  if (refused.length) {
    quitting = false;
    Ed.message(`${refused[0].name}: ${refused[0].saveError}; not quitting`); Ed.scheduleRender();
    return;
  }
  // Checked editor exits retain their lease across the final attached drain.
  // Native teardown (signals, fatal errors and restarts) is not editor consent.
  try { check?.(); } catch (error) { quitting = false; throw error; }
  const jobsStopped = Ed.jobs.shutdown();
  /* The language servers are told to shut down and exit, each KILLed past its bounds (under 2 s together);
     main.rs ends any child still left. */
  try { await Ed.lsp.shutdownAll(); } catch (e) { console.error(e); }
  await jobsStopped;
  globalThis.EdNativeRecovery?.close();
  try { host.suspend!(); } catch (e) { console.error(e); }
  finish(code, attached?.unconfirmed ? `${NAME}: edwind had not confirmed ${attached.unconfirmed} edit(s) when ${NAME} quit` : undefined, restart);
}
Ed.hooks.killEmacs = (code, check) => quit(code, false, check);
function restartImage(check?: true) {
  const dirty = E.buffers.find(b => b.modified && !b.readOnly);
  if (dirty) return L.signal('user-error', `Save or discard changes in ${dirty.name} before restarting Edwin`);
  if (Ed.jobs.list().some(job => job.committing)) return L.signal('user-error', 'Wait for pending writes before restarting Edwin');
  if (!check) void quit(gui ? 1 : 0, true);
}
Ed.hooks.suspendFrame = () => {
  if (exiting) return;
  if (!gui && windows) { Ed.message('Shell suspend is not supported on Windows'); return; }
  try { host.suspend!(); } catch (e) { console.error(e); }
  copyUntil = 0;
  if (gui) { void seen().then(() => { if (!exiting) screen!.iconify(); }); return; }
  leaveTerminal();
  try { N.suspend(); }       // Flushes the leave string, then stops until the shell resumes us (SIGCONT).
  finally {
    terminalActive = true;
    size = N.ttySize();
    out(enc!.enter()); N.ttyFlush();
    if (frame) Ed.display.input(frame, { type: 'resize' });
  }
};

/* Legacy rescue for SSH buffers and attached frames' local files. Standalone local files
   use the journal, which also covers uncatchable termination. In a frame attached over ssh only
   handed-over files are local. */
function rescue() {
  const dir = H.join(H.STATE_DIR, 'rescue'), stamp = new Date().toISOString().replace(/[:.]/g, '-');
  try { N.mkdirs(dir); } catch (e) { return; }
  for (const b of E.buffers) {
    if (!b.file || !b.modified || b.shared) continue;
    const isSsh = Ed.hooks.remoteFiles?.isPath(b.file);
    if (globalThis.EdNativeRecovery && !isSsh) continue;
    const path = remote ? H.handed(b.file) : H.resolve(b.file);
    if (!path) continue;
    const name = isSsh ? 'ssh-' + crypto.randomUUID() : path.replace(/\//g, '%');
    try { N.writeFile(H.join(dir, `${name}.${stamp}`), b.text); } catch (e) { console.error('rescue: ' + e.message); }
  }
}

/* ---------- input ---------- */
let warnedPaste = false;
function dispatch(evs: EdTermEvent[]) {
  for (const ev of evs) {
    if (ev.type === 'reply') {
      if (ev.kind === 'background' && !forced) {
        const [r, g, b] = [1, 3, 5].map(i => parseInt(ev.value.slice(i, i + 2), 16));
        const t = 0.2126 * r + 0.7152 * g + 0.0722 * b < 128 ? 'dark' : 'light';
        if (t !== theme) { theme = t; if (frame) Ed.display.setTheme(frame, theme); }
      } else if (ev.kind === 'scheme' && !forced) {
        if (ev.value !== theme) { theme = ev.value; if (frame) Ed.display.setTheme(frame, theme); }
      } else if (ev.kind === 'da1') fenceDone!();
      continue;
    }
    if (frame) {
      input(ev);
      if (ev.type === 'paste' && ev.invalidUtf8 && !warnedPaste) {
        warnedPaste = true;
        const view = frame;
        void Ed.whenIdle().then(() => Ed.withFrame(view, () => {
          Ed.message('Clipboard text contained invalid UTF-8; replaced malformed bytes');
          Ed.scheduleRender();
        }));
      }
    }
  }
}
globalThis.__native.handlers.input = s => {
  if (escTimer !== null) { clearTimeout(escTimer); escTimer = null; }
  dispatch(dec!.feed(s));
  if (dec!.pending()) escTimer = setTimeout(() => { escTimer = null; dispatch(dec!.flush()); }, ESC_MS);
};
/* The window's events (keys, text, mouse, focus, resize, its close button, dropped files). */
globalThis.__native.handlers.gui = json => {
  if (!frame) return;
  globalThis.EdGui.handle(json, frame, {
    close: () => Ed.display.input(frame!, { type: 'key', key: '<cmd:save-buffers-kill-terminal>' }),
    drop: path => { Promise.resolve(remote ? Ed.openLocalFile(H.handOver(path, true), true) : Ed.visit(path)).then(() => Ed.render(), e => { Ed.message(Ed.errorText(e)); Ed.render(); }); },
    input: guarded,
  });
};
globalThis.__native.handlers.signal = name => {
  if (exiting) return;
  if (name === 'WINCH' || name === 'CONT') {
    if (terminalActive) { size = N.ttySize(); if (frame) Ed.display.input(frame, { type: 'resize' }); }
  } else if (name === 'TSTP') Ed.hooks.suspendFrame!();
  else if (name === 'HUP' || name === 'TERM' || name === 'INT' || name === 'QUIT') {
    globalThis.EdNativeRecovery?.flush();
    rescue();
    try { host.suspend!(); } catch (e) { /* best effort */ }
    finish(name === 'HUP' ? 1 : 128 + ({ INT: 2, QUIT: 3, TERM: 15 })[name]);
  }
};

/* ---------- edwind: edwinclient's frame is one of its clients ---------- */
let attached: { socket: string; unconfirmed: number } | null = null;
const sockets = new Map<number, EdTransport>();
globalThis.__native.handlers.sock = (id, line) => {
  const ws = sockets.get(id);
  if (!ws) return;
  if (line === null) {
    sockets.delete(id);
    if (windows && ws.onclose) ws.onclose({ code: 1006 }); // Let startup consume the reason first.
    const why = N.sockError(id);
    if (why) console.error(`edwind connection closed: ${why}`);
    if (!windows && ws.onclose) ws.onclose({ code: 1006 });
  }
  else if (ws.onmessage) ws.onmessage({ data: line });
};
/* A WebSocket-shaped transport over edwind's stream (one JSON message per line), as sync.ts wants. A remote
   one reconnects without waiting: ssh connects while the editor runs, and a failure is a close. */
const transport = (path: string) => (): EdTransport => {
  const ws: EdTransport = { owner: path, onopen: null, onmessage: null, onclose: null, onerror: null, readyState: 0 };
  const initial = firstId !== null;
  let id: number;
  try { if (firstId !== null) { id = firstId; firstId = null; } else id = N.sockOpen(path); } catch (e) {
    if (windows && isRemote(path)) console.error(`edwind connection failed: ${e.message}`);
    setTimeout(() => { if (ws.onerror) ws.onerror(e); if (ws.onclose) ws.onclose({ code: 1006 }); }, 0);
    return ws;
  }
  sockets.set(id, ws);
  ws.send = s => N.sockSend(id, s);
  ws.close = () => { sockets.delete(id); N.sockClose(id); ws.readyState = 3; };
  if (initial) {
    const stop = () => { offWelcome(); offState(); };
    const welcome = welcomeDeadline(path, why => {
      stop(); finish(1, `${NAME}: ${why}`);
    });
    const send = ws.send;
    ws.send = hello => { ws.send = send; send(hello); welcome.sent(); };
    const offWelcome = Ed.sync.on('welcome', () => { welcome.received(); stop(); });
    const offState = Ed.sync.on('state', state => {
      if (state === 'offline') welcome.closed(N.sockError(id));
    });
  }
  setTimeout(() => { ws.readyState = 1; if (ws.onopen) ws.onopen(); }, 0);
  return ws;
};
/* Before quitting attached: wait until edwind has acknowledged every edit and answered every call. */
function drain() {
  const sync = Ed.sync;
  const busy = () => [...sync.buffers.values()].reduce((n, b) => n + (b.inflight ? 1 : 0) + (b.queue ? b.queue.length : 0), 0) + sync.calls.size;
  return new Promise<void>(resolve => {
    const t0 = N.now();
    const check = () => {
      const n = busy();
      if (!n || sync.state !== 'online' || N.now() - t0 > DRAIN_MS) { attached!.unconfirmed = n; resolve(); }
      else setTimeout(check, 10);
    };
    check();
  });
}

/* ---------- start ---------- */
function lineMessage(b: EdBuffer) {
  const n = b.rope.length ? Ed.lineCountB(b) : 0;
  return `"${Ed.fileLabel(b.file!)}" ${n}L, ${b.rope.length}C${b.readOnly ? ' [readonly]' : ''}`;
}
/* A note of a remote edwind is named as under its notes directory. Inside, names resolve against the buffer's
   directory, as in TRAMP: from a note, the remote notes directory. */
let notesRoot = '';
async function start() {
  Ed.reloadPersistent();
  L.set('load-path', L.listOf(host.loadPath));
  if (edwind) {
    const sock = edwind[0];
    Ed.hooks.localDaemonFiles = !remote;
    if (E.booted) screen?.bindScaleKeys();
    else if (screen) {
      const beforeUserInit = Ed.hooks.beforeUserInit;
      Ed.hooks.beforeUserInit = () => { beforeUserInit?.(); screen.bindScaleKeys(); };
    }
    await Ed.bootServed({ transport: transport(sock), device: gui ? 'window' : 'terminal', deferScratchMode: true });
    attached = { socket: sock, unconfirmed: 0 };
    const served = Ed.hooks.visit, dir = String(L.get('notes-directory') || '');
    /* Compared by true name, so ./notes/a.md, a link into the notes and a linked notes directory all count. A
       remote edwind's notes directory is on its machine: compared as written. */
    const root = notesRoot = !dir ? '' : (remote ? dir : H.truename(dir)).replace(/\/+$/, '') || '/';
    const prefix = root.endsWith('/') ? root : root + '/';
    /* edwind on Node cannot address raw Unix names. A local frame can, and owns those files. */
    const servedPath = (name: string, canonical = false) => {
      if (!root || (!remote && /[\udc80-\udcff]/u.test(name))) return null;
      const abs = remote || canonical ? name : H.truename(name);
      return (remote || !/[\udc80-\udcff]/u.test(abs)) && (abs === root || abs.startsWith(prefix)) ? abs : null;
    };
    /* Notes go through edwind; every other file is this program's own. */
    const servedFileId = (name: string) => {
      const abs = servedPath(name);
      return abs && abs !== root ? abs.slice(prefix.length) : null;
    };
    Ed.hooks.visit = (name, display = true, background = false) => {
      const id = servedFileId(name);
      return id === null ? Ed.openLocalFile(name, display, undefined, background) : served!(id, display, background);
    };
    Ed.hooks.servedFileId = servedFileId;
    /* Dired likewise: the notes directory and what is under it are listed and changed by edwind. */
    Ed.hooks.servedRoot = root;
    Ed.hooks.servedPath = (p, canonical) => servedPath(p, canonical) !== null;
  } else {
    screen?.bindScaleKeys();
    (N as typeof N & { loadAi(): void }).loadAi();
    const nativeAi = (globalThis as typeof globalThis & { EdNativeAi: {
      install(): string; installImage(configDir: string, init: () => void, restart: (check?: true) => void): void;
    } }).EdNativeAi;
    const configDir = nativeAi.install();
    N.load('native/recovery');
    nativeAi.installImage(configDir, () => Ed.loadUserInit(), restartImage);
  }
  screen?.restoreFont(host);
  trace('booted');
  /* -f's name, checked once the init files (edwind's, or the user's own) have defined their commands, and before
     a file is visited: a name that is no command changes nothing. The name is only interned, never read. */
  if (opts.funcall !== null && !Ed.isCommand(L.intern(opts.funcall))) {
    finish(1, `${NAME}: ${opts.funcall} is not a command in this runtime; start the editor and use M-x to list its commands`); return;
  }
  const bootMessage = E.echo;
  let first: EdBuffer | null = null;
  if (stdin) {
    const b = Ed.getBufferCreate('*stdin*'); b.text = stdin.text; b.pt = 0; b.modified = false; Ed.setWindowBuffer(b); first = b;
  }
  const visited: EdBuffer[] = [], fresh = new Set<EdBuffer>(), failed: string[] = [];
  const remoteFiles = Ed.hooks.remoteFiles;
  const makeFrame = async () => {
    await fence;
    trace('fence');
    const view = Ed.makeFrame(null, { backend, kind: 'console', theme, buffer: first || undefined });
    view.focused = true;
    frame = view;
    return view;
  };
  const initialCount = opts.diff ? 0 : opts.files.length;
  if (initialCount && opts.files.some(f => remoteFiles?.isPath(f))) { await makeFrame(); Ed.render(); }
  for (let i = initialCount - 1; i >= 0; i--) {
    const f = opts.files[i];
    try {
      if (!f) { failed.push('No file name given'); continue; }
      const ssh = !!remoteFiles?.isPath(f), note = !ssh && !!notesRoot && remoteNote(f);
      const path = note ? notesRoot.replace(/\/?$/, '/') + f : f;
      const localOnly = remote && !note && !ssh;
      const stat = ssh || note || remote ? null : N.stat(H.resolve(path));
      // Do not send the spelling of an ordinary local argument to the daemon's directory API.
      // An attached file visit routes by true name, including relative paths and links into notes.
      const mayBeDirectory = ssh || note || stat?.dir || path.endsWith('/');
      // findDirectory itself pins a route to the selected frame.
      if (mayBeDirectory && !frame) await makeFrame();
      const directory = mayBeDirectory ? await Ed.hooks.findDirectory?.(stat?.dir ? H.truename(path) : path, localOnly) : null;
      const b = Array.isArray(directory) ? await Ed.callWithEditorIO(L.intern('dired-show'), directory)
        : directory ? await directory() ?? false : await (localOnly ? Ed.openLocalFile(path, true) : Ed.visit(path));
      if (b instanceof Ed.Buffer) {
        if (opts.readOnly) b.readOnly = true;
        visited.unshift(b);
        if (!b.directory && !ssh && !note && !(remote ? host.files!.exists(path) : stat)) fresh.add(b);
      }
      else if (b === false && E.echo) failed.push(E.echo);
    } catch (e) { failed.push(L.isQuit(e) ? 'Quit' : Ed.errorText(e)); }
  }
  first = visited[0] || first;
  if (first) { Ed.setWindowBuffer(first); E.current = first; }
  trace('visited');
  const view = frame || await makeFrame();
  if (first && !first.directory && opts.line !== null) {
    const n = opts.line === Infinity ? Ed.lineCountB(first) : opts.line, t = first.rope;
    let p = Ed.lineStartB(first, Math.min(n, Ed.lineCountB(first)));
    /* COL counts characters, not UTF-16 units or display cells; past the line's end it stops there, and in
       normal state the cursor then sits on the last one, as Vim puts it. */
    const end = Ed.eol(t, p);
    for (let c = 1; c < (opts.col ?? 1) && p < end; c++) p += t.codePointAt(p)! > 0xffff ? 2 : 1;
    first.pt = p;
    if (Ed.hooks.clampPoint) Ed.hooks.clampPoint(first);
    view.sel!.pt = first.pt;
  }
  /* Said once the frame is there: the echo area belongs to a frame. */
  if (stdin?.invalidUtf8) Ed.message('Standard input contained invalid UTF-8; replaced malformed bytes');
  if (failed.length) Ed.message(failed.join('; '));
  else if (first?.file) Ed.message(Ed.fileNotice(first) ?? (fresh.has(first) ? `"${Ed.fileLabel(first.file)}" [New]` : lineMessage(first)));
  // The image owner logged this before the frame had its own echo area.
  else if (bootMessage && !view.echo) view.echo = bootMessage;
  const noFiles = !opts.files.length && !opts.stdin;
  const restored = await Ed.layouts.start(attached?.socket, noFiles);
  if (opts.diff) {
    try { await EdSideDiff.openFiles(opts.files[0], opts.files[1], opts.readOnly); }
    catch (e) { finish(1, `${NAME}: ${Ed.errorText(e)}`); return; }
  } else if (!restored && !edwind && noFiles) EdStartScreen.show();
  Ed.finishStartup();
  Ed.render();
  const recovery = globalThis.EdNativeRecovery;
  // A recovery prompt must read keys inside the command loop, not race its top-level waiter.
  if (recovery) Ed.deferCommand(async () => {
    await recovery.offer(true);
    if (opts.funcall !== null) Ed.feedKey(`<cmd:${opts.funcall}>`);
  });
  else if (opts.funcall !== null) Ed.feedKey(`<cmd:${opts.funcall}>`);
  if (N.env('EDWIN_TRACE')) setTimeout(() => trace('first draw'), 0);
}
start().catch(e => finish(70, `${NAME}: ` + (e && e.stack || e)));
})();
