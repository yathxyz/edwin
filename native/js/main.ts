/* edwin, the program: Edwin in a terminal (DT1), as a Vim or Emacs would run, and a usable $EDITOR; or in a
   window of its own (DT2, --gui). Under the name edwinclient it is a frame of an edwind, as emacsclient is of an
   Emacs daemon. On Windows, edwin also attaches when explicitly pointed at a remote edwind.

     edwin [-nw | -g] [-R] [+LINE] [FILE | DIR | -]...
     edwin [-nw | -g] [-R] --diff LEFT RIGHT
     edwinclient [-t | -c] [-R] [-a] [--socket PATH | --remote HOST:SOCKET] [+LINE] [FILE | DIR | -]...
     edwinclient [-a] [--socket PATH | --remote HOST:SOCKET] -e FORM...

   The core runs as a model frame (display.ts) drawn by term.ts, or by the window (gui.ts and the Rust side's
   gui/, which opened it before this file runs: N.guiSize() says so). Files are read and written directly
   (host-native.ts). edwinclient's edwind is the one main.rs attached to before anything was drawn (N.edwind()); the
   notes under its notes directory are opened through it, shared with the browser's frames. Through --remote
   HOST:SOCKET it is the edwind on another machine, reached through ssh (DT3); its notes are then named as they are
   under its notes directory. -e evaluates each FORM in edwind and prints its value, with no frame. The process
   ends with the status the user asked for: :q, :wq, ZZ and C-x C-c give 0, :cq gives 1 (or its argument), so git
   commit and sudoedit can tell an abort. C-z suspends to the shell; fg resumes (in the window, C-z iconifies it). */
(function () {
'use strict';
const N = globalThis.__n, H = globalThis.EdNativeHost, T = globalThis.EdTerm;
const client = N.client(), windows = N.windows(), NAME = client ? 'edwinclient' : 'edwin';
/* The command line, as parseArgs reads it. line: +LINE (Infinity for + alone); files: with -e, the FORMs (every
   argument after it, and a FILE before it too, as emacsclient takes them). */
interface MainOpts { files: string[]; line: number | null; readOnly: boolean; eval: boolean; stdin: boolean; diff: boolean; help: boolean; version: boolean }
const VERSION = `${NAME} DT3`;
const LEAVE = `Leave with :q (or :wq, ZZ, C-x C-c); :cq leaves with exit status 1.
${windows ? 'Shell suspend is not supported on Windows.' : 'C-z suspends to the shell.'}`;
const USAGE = client ? `Usage: edwinclient [OPTION]... [+LINE] [FILE | DIR]...
       edwinclient [OPTION]... -e FORM...
Edit FILEs or browse DIRs in a frame of edwind, Edwin's daemon (edwin --daemon), in this terminal or in a window.

  -t, -nw, --tty     a frame in this terminal (the default)
  -c, --create-frame a frame in a window of its own (EDWIN_FONT="Family 11" sets its font)
  --geometry=COLSxROWS  the window's first size in characters (100x36)
  -e, --eval         the arguments that follow are Scheme forms: evaluate each in edwind and print its value
  -R, --read-only    visit the files read-only
  --socket PATH      the edwind listening on PATH
  --remote HOST:SOCKET  the edwind listening on SOCKET on HOST, through ssh; FILEs are then its notes, by
                     their names under its notes directory
  -a, --start-daemon ${windows ? 'not supported on Windows' : 'start your own edwind (edwin --daemon) when none answers'}
  +LINE, +           start on line LINE of the first file (+ alone: its last line)
  -                  edit what arrives on standard input
  -h, --help         show this text;  --version  show the version

Without --socket or --remote the edwind is the one on $EDWIN_SOCKET, else on ${windows ? 'the user’s local named pipe' : '$XDG_RUNTIME_DIR/edwin/edit.sock'};
when none answers edwinclient says so and exits with status 1. Notes under edwind's notes directory are its
buffers, shared with its other frames; every other file is this frame's own.
${LEAVE} edwind's init file is the one that runs.
` : `Usage: edwin [OPTION]... [+LINE] [FILE | DIR]...
       edwin [OPTION]... --diff LEFT RIGHT
       edwin --module-install NAME | --module-update NAME [VERSION] | --module-remove NAME
       edwin --module-list | --module-index-update
Edit FILEs or browse DIRs in Edwin, in this terminal or in a window. ${windows ? 'Set $EDWIN_SOCKET to ssh://HOST/SOCKET to attach remotely.' : 'edwin never attaches to edwind; edwinclient does.'}

  -nw, -t, --no-window  use this terminal (the default)
  -g, --gui          open a window (EDWIN_FONT="Family 11" sets its font)
  --geometry=COLSxROWS  the window's first size in characters (100x36)
  -R, --read-only    visit the files read-only
  --diff LEFT RIGHT  compare two files side by side in an editor tab
${windows ? `  --remote HOST:SOCKET  attach to edwind through SSH; FILEs are its notes
  --daemon           not supported on Windows` : `  --daemon           start your own edwind in the background (--fg-daemon: in the foreground), for
                     edwinclient to attach to, as emacsclient does to emacs --daemon`}
  +LINE, +           start on line LINE of the first file (+ alone: its last line)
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
/* EDWIN_TRACE=1 logs how long each startup step took (in the log file, as console does). */
const trace = N.env('EDWIN_TRACE') ? ((what: string) => console.log(`startup ${what} ${N.now().toFixed(1)} ms`)) : () => {};
trace('main');

/* main.rs read the same command line before V8 started, and acted on it only when this finds nothing wrong. */
function parseArgs(argv: string[]) {
  const o: MainOpts = { files: [], line: null, readOnly: false, eval: false, stdin: false, diff: false, help: false, version: false };
  let opts = true, named = 0, forms = 0;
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
    else if (a === '-R' || a === '--read-only') o.readOnly = true;
    else if (!client && a === '--diff') {
      if (o.diff) throw new Error('--diff can be given only once');
      o.diff = true;
    }
    else if (a === '-') o.stdin = true;
    else if (/^\+\d*$/.test(a)) o.line = a === '+' ? Infinity : Number(a.slice(1));
    else if (!client && ['-nw', '--no-window', '-t', '-g', '--gui'].includes(a)) { /* main.rs chose */ }
    else if (client && ['-t', '-nw', '--tty', '-c', '--create-frame', '-a', '--start-daemon'].includes(a)) { /* main.rs chose, or started it */ }
    else if (client && (a === '-e' || a === '--eval')) o.eval = true;
    else if ((client && /^--socket(=|$)/.test(a)) || ((client || windows) && /^--remote(=|$)/.test(a))) {
      const v = a.includes('=') ? a.slice(a.indexOf('=') + 1) : argv[++i];
      if (!v) throw new Error(`${a.replace(/=.*/, '')} needs ${a.startsWith('--socket') ? 'a path' : 'a host'}`);
      if (++named > 1) throw new Error('--socket and --remote name one edwind; give one of them once');
    }
    else if (windows && /^(--daemon|--fg-daemon|-a|--start-daemon)$/.test(a)) {
      throw new Error(`starting edwind with ${a} is not supported on Windows`);
    }
    else if (windows && !client && /^--socket(=|$)/.test(a)) {
      throw new Error('for a local edwind on Windows, use edwinclient.exe --socket PIPE');
    }
    else if (a.startsWith('-') && a.length > 1) {
      const theirs = !client && /^(-a|-c|-e|--(standalone|socket|remote|start-daemon|create-frame|eval)(=.*)?)$/.test(a);
      throw new Error(`unknown option ${a} (${theirs ? 'edwin never attaches to edwind; edwinclient does' : NAME + ' --help lists them'})`);
    }
    else o.files.push(a);
  }
  if (o.eval && !forms && !o.help && !o.version) throw new Error('-e needs a form');
  if (o.diff && (o.files.length !== 2 || o.stdin || o.line !== null)) {
    throw new Error('--diff needs exactly two file names (no +LINE or standard input)');
  }
  return o;
}

const argv = N.args();
if (!client && argv[0]?.startsWith('--module-')) {
  if (!globalThis.EdBooted) N.load('native/boot');
  globalThis.EdNativeModules.cli(argv);
  return;
}
let opts: MainOpts;
try { opts = parseArgs(argv); } catch (e) { N.eprint(`${NAME}: ${e.message}\n`); N.exit(2); return; }
if (opts.help) { N.print(USAGE); N.exit(0); return; }
if (opts.version) { N.print(VERSION + '\n'); N.exit(0); return; }
/* main.rs opened the initial connection before taking the terminal. */
const edwind = N.edwind();
if (client && !edwind) { N.eprint('edwinclient: no edwind was attached\n'); N.exit(70); return; }
if (opts.eval) { evaluate(opts.files, edwind!); return; }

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
const backend: EdDisplayBackend = gui ? screen!.backend : {
  tty: true,
  size: () => ({ cols: Math.max(8, size![0]), rows: Math.max(3, size![1]) }),
  draw: m => { if (terminalActive) N.ttyWrite(enc!.draw(m)); },
  bell: () => out(enc!.bell()),
};
/* The theme: EDWIN_THEME, else the background colour the terminal reports (the desktop's, in the window), else
   COLORFGBG, else dark. */
const forced = /^(dark|light)$/.test(envOf('EDWIN_THEME')) ? envOf('EDWIN_THEME') as 'dark' | 'light' : null;
const fgbg = /;(\d+)$/.exec(envOf('COLORFGBG'));
let theme = forced || (gui && screen!.theme()) || (fgbg ? (Number(fgbg[1]) === 7 || Number(fgbg[1]) >= 9 ? 'light' : 'dark') : 'dark');
/* The first draw waits briefly for the terminal's replies (its background colour); a window has none. */
let fenceDone: (() => void) | null = null;
const fence = new Promise<void>(r => { fenceDone = r; setTimeout(r, gui ? 0 : FENCE_MS); });
if (!gui) { out(enc!.enter()); N.ttyFlush(); }

const isRemote = (p: string) => p.startsWith('ssh://');
/* The connection main.rs opened to edwind: the first of the boot (for a remote edwind, the one ssh). */
let firstId: number | null = edwind ? edwind[1] : null;

/* ---------- the core: in the startup snapshot already (boot.ts, edwin's), or loaded now (edwinclient's) ---------- */
if (!globalThis.EdBooted) { globalThis.EdBootAttach = !!edwind; N.load('native/boot'); trace('core loaded'); }
const host = globalThis.EdHost;
host.init!();
globalThis.__native.thaw();
host.onClipboard = gui ? s => screen!.backend.clipboard.write('clipboard', s) : s => { if (s.length <= 100000 && envOf('EDWIN_OSC52') !== '0') out(enc!.clipboard(s)); };
const Ed = globalThis.Ed, L = globalThis.L, E = Ed.E;
if (gui) globalThis.EdGui.installSettings();

let frame: EdFrame | null = null, quitting = false, exiting = false, escTimer: number | null = null;
function leaveTerminal() {
  if (!terminalActive) return;
  out(enc!.leave());
  terminalActive = false;  // The command loop can still redisplay before the native loop returns.
}
function finish(code: number, why?: string) {
  if (exiting) return;
  exiting = true;
  if (why) { console.error(why); if (!windows) N.eprint(why + '\n'); }
  leaveTerminal();
  if (!gui) N.ttyClose();   // Flush the leave string, then restore termios and close /dev/tty.
  if (why && windows) N.eprint(why + '\n');
  N.exit(code);
}
/* End the program: storage flushed, the terminal given back, then exit with CODE. */
async function quit(code: number) {
  if (quitting) return;
  quitting = true;
  const saving = attached ? [...Ed.sync.buffers.values()].filter(b => b.saving) : [];
  if (attached) await drain();
  /* A save edwind refused (a full disk, a lost file) keeps the program open, as Vim stays when :wq cannot write. */
  const refused = saving.filter(b => b.saveError);
  if (refused.length) {
    quitting = false;
    Ed.message(`${refused[0].name}: ${refused[0].saveError}; not quitting`); Ed.scheduleRender();
    return;
  }
  try { host.suspend!(); } catch (e) { console.error(e); }
  finish(code, attached?.unconfirmed ? `${NAME}: edwind had not confirmed ${attached.unconfirmed} edit(s) when ${NAME} quit` : undefined);
}
Ed.hooks.killEmacs = code => { quit(code); };
Ed.hooks.suspendFrame = () => {
  if (exiting) return;
  if (!gui && windows) { Ed.message('Shell suspend is not supported on Windows'); return; }
  try { host.suspend!(); } catch (e) { console.error(e); }
  if (gui) { screen!.iconify(); return; }
  leaveTerminal();
  try { N.suspend(); }       // Flushes the leave string, then stops until the shell resumes us (SIGCONT).
  finally {
    terminalActive = true;
    size = N.ttySize();
    out(enc!.enter()); N.ttyFlush();
    if (frame) Ed.display.input(frame, { type: 'resize' });
  }
};

/* Modified files when the terminal hangs up or edwin is killed: copied into the state directory's rescue/,
   since nobody can be asked any more. */
function rescue() {
  const dir = H.join(host.dirs!.state, 'rescue'), stamp = new Date().toISOString().replace(/[:.]/g, '-');
  try { N.mkdirs(dir); } catch (e) { return; }
  for (const b of E.buffers) {
    if (!b.file || !b.modified || b.shared) continue;
    const name = Ed.hooks.remoteFiles?.isPath(b.file) ? 'ssh-' + crypto.randomUUID() : H.resolve(b.file).replace(/\//g, '%');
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
      } else if (ev.kind === 'da1') fenceDone!();
      continue;
    }
    if (frame) {
      Ed.display.input(frame, ev);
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
    drop: path => { Promise.resolve(Ed.visit(path)).then(() => Ed.render(), e => { Ed.message(Ed.errorText(e)); Ed.render(); }); },
  });
};
globalThis.__native.handlers.signal = name => {
  if (exiting) return;
  if (name === 'WINCH' || name === 'CONT') {
    if (terminalActive) { size = N.ttySize(); if (frame) Ed.display.input(frame, { type: 'resize' }); }
  } else if (name === 'TSTP') Ed.hooks.suspendFrame!();
  else if (name === 'HUP' || name === 'TERM' || name === 'INT' || name === 'QUIT') {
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
  const ws: EdTransport = { onopen: null, onmessage: null, onclose: null, onerror: null, readyState: 0 };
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
/* Attached to a remote edwind, a FILE argument that is not a path here (not /…, ~…, ./… or ../…) is one of its
   notes, named as under its notes directory, and every other one is a file here, even where the two machines share
   the notes directory's path. Inside, names resolve against the buffer's directory, as in TRAMP: from a note, the
   remote notes directory. */
let remote = false, notesRoot = '';
const remoteNote = (name: string) => remote && notesRoot && !/^(\/|~|\.\.?(\/|$))/.test(name)
  && !(windows && /^(?:[a-z]:[/\\]|\\|\.\.?\\)/i.test(name));
async function start() {
  Ed.reloadPersistent();
  L.set('load-path', L.listOf(host.loadPath));
  if (edwind) {
    const sock = edwind[0];
    remote = isRemote(sock);
    if (screen) {
      const beforeUserInit = Ed.hooks.beforeUserInit;
      Ed.hooks.beforeUserInit = () => { beforeUserInit?.(); screen.bindScaleKeys(); };
    }
    await Ed.bootServed({ transport: transport(sock), device: gui ? 'window' : 'terminal' });
    attached = { socket: sock, unconfirmed: 0 };
    const served = Ed.hooks.visit, dir = String(L.get('notes-directory') || '');
    /* Compared by true name, so ./notes/a.md, a link into the notes and a linked notes directory all count. A
       remote edwind's notes directory is on its machine: compared as written. */
    const root = notesRoot = !dir ? '' : (remote ? dir : H.truename(dir)).replace(/\/+$/, '') || '/';
    const prefix = root.endsWith('/') ? root : root + '/';
    /* edwind on Node cannot address raw Unix names. A local frame can, and owns those files. */
    const servedPath = (name: string) => {
      if (!root || (!remote && /[\udc80-\udcff]/u.test(name))) return null;
      const abs = remote ? name : H.truename(name);
      return (remote || !/[\udc80-\udcff]/u.test(abs)) && (abs === root || abs.startsWith(prefix)) ? abs : null;
    };
    /* Notes go through edwind; every other file is this program's own. */
    const servedFileId = (name: string) => {
      const abs = servedPath(name);
      return abs && abs !== root ? abs.slice(prefix.length) : null;
    };
    Ed.hooks.visit = (name, display = true) => {
      const id = servedFileId(name);
      return id === null ? Ed.openLocalFile(name, display) : served!(id, display);
    };
    Ed.hooks.servedFileId = servedFileId;
    /* Dired likewise: the notes directory and what is under it are listed and changed by edwind. */
    Ed.hooks.servedPath = p => servedPath(p) !== null;
  } else {
    screen?.bindScaleKeys();
    Ed.loadUserInit();
  }
  screen?.restoreFont(host);
  trace('booted');
  const bootMessage = edwind ? E.echo : '';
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
      const ssh = !!remoteFiles?.isPath(f), note = !ssh && !!remoteNote(f);
      const path = note ? notesRoot.replace(/\/?$/, '/') + f : f;
      const localOnly = remote && !note && !ssh;
      const stat = ssh || note ? null : N.stat(H.resolve(path));
      // Do not send the spelling of an ordinary local argument to the daemon's directory API.
      // An attached file visit routes by true name, including relative paths and links into notes.
      const directory = ssh || note || stat?.dir || path.endsWith('/')
        ? await Ed.hooks.findDirectory?.(stat?.dir ? H.truename(path) : path, localOnly) : null;
      const b = directory ?? await (localOnly ? Ed.openLocalFile(path, true) : Ed.visit(path));
      if (b instanceof Ed.Buffer) {
        if (opts.readOnly) b.readOnly = true;
        visited.unshift(b);
        if (!b.dired && !ssh && !note && stat === null) fresh.add(b);
      }
      else if (b === false && E.echo) failed.push(E.echo);
    } catch (e) { failed.push(L.isQuit(e) ? 'Quit' : Ed.errorText(e)); }
  }
  first = visited[0] || first;
  if (first) { Ed.setWindowBuffer(first); E.current = first; }
  trace('visited');
  const view = frame || await makeFrame();
  if (first && !first.dired && opts.line !== null) {
    const n = opts.line === Infinity ? Ed.lineCountB(first) : opts.line;
    first.pt = Ed.lineStartB(first, Math.min(n, Ed.lineCountB(first)));
    view.sel!.pt = first.pt;
  }
  /* Said once the frame is there: the echo area belongs to a frame. */
  if (stdin?.invalidUtf8) Ed.message('Standard input contained invalid UTF-8; replaced malformed bytes');
  if (failed.length) Ed.message(failed.join('; '));
  else if (first?.file) Ed.message(Ed.fileNotice(first) ?? (fresh.has(first) ? `"${Ed.fileLabel(first.file)}" [New]` : lineMessage(first)));
  // The served boot logged this before the frame had its own echo area.
  else if (bootMessage && !view.echo) view.echo = bootMessage;
  const noFiles = !opts.files.length && !opts.stdin;
  const restored = await Ed.layouts.start(attached?.socket, noFiles);
  if (opts.diff) {
    try { await EdSideDiff.openFiles(opts.files[0], opts.files[1], opts.readOnly); }
    catch (e) { finish(1, `${NAME}: ${Ed.errorText(e)}`); return; }
  } else if (!restored && !edwind && noFiles) EdStartScreen.show();
  Ed.render();
  if (N.env('EDWIN_TRACE')) setTimeout(() => trace('first draw'), 0);
}
start().catch(e => finish(70, `${NAME}: ` + (e && e.stack || e)));
})();
