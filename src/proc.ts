/* Child processes for the core's TypeScript (docs/steps.md, "Ed.proc"): compile, grep, shell commands, git,
   formatters and language servers start their programs through Ed.proc and nothing else.

   A child is an argv, never a shell line, run by the host (host.proc): only the desktop program has one
   (host-native.ts, over native/src/proc.rs), in edwin and in edwinclient's frames, whose children run on the
   frame's own machine. A web frame never starts one, nor does edwind, whose Node host has none (R4.45).

   The image never reaches a process (R16.15): sync.ts replays the image's forms inside Ed.proc.replay, and
   every entry point here refuses while it runs and until the loop's next turn, so a command a replayed form
   calls is refused whether it starts its child at once or after an await that settles in the same turn.

   Ed.proc.spawn gives a running child (input, signals, its exit as a promise); Ed.proc.run gives a child's
   whole output, error and exit. A refusal and a child that cannot run signal process-error. Ed.openUrl hands a
   URL or a file to the desktop's application, under the same replay gate. */
(function () {
'use strict';
const L = globalThis.L, Ed = globalThis.Ed;
const { signal } = L;

/* What run keeps of a child's output and error together when the caller says no other bound: past it the
   child is killed and the result says truncated. */
const RUN_MAX_BYTES = 16 * 1024 * 1024;

let replays = 0;
/* Why no child can start now, or null. */
function refusal(): string | null {
  const host = Ed.host;
  if (host.kind === 'browser') return 'No processes in a web frame: they run in the desktop program (edwin, edwinclient)';
  if (!host.proc) return 'No processes here: only the desktop program (edwin, edwinclient) starts them';
  if (replays > 0) return 'No process starts while the image replays';
  if (globalThis.EdCursors?.replaying()) return 'No process starts during multiple-cursor replay';
  return null;
}
function allowed(): EdHostProc {
  const why = refusal();
  if (why) signal('process-error', why);
  return Ed.host.proc!;
}
function checkArgv(argv: unknown): string[] {
  if (!Array.isArray(argv) || !argv.length || argv.some(a => typeof a !== 'string')) signal('process-error', 'A process is an argv: a list of strings, the program first');
  if (!(argv as string[])[0]) signal('process-error', 'A process needs a program');
  return (argv as string[]).slice();
}

function spawn(argv: string[], opts: EdProcOptions = {}): EdProc {
  const host = allowed();
  argv = checkArgv(argv);
  const { onOut, onErr, ...spawnOpts } = opts;
  let settle: (x: EdProcExit) => void;
  const exit = new Promise<EdProcExit>(r => { settle = r; });
  let id: number;
  try {
    id = host.spawn(argv, spawnOpts, (kind, data) => {
      if (kind === 'exit') settle(data as EdProcExit);
      else {
        const f = kind === 'out' ? onOut : onErr;
        if (f) try { f(data as string); } catch (e) { Ed.reportError(e); }
      }
    });
  } catch (e) { return signal('process-error', e && (e as Error).message ? (e as Error).message : String(e)) as never; }
  return {
    id, argv, exit,
    write: text => host.write(id, String(text)),
    closeStdin: () => host.closeStdin(id),
    kill: sig => host.kill(id, sig),
  };
}

/* The child's whole output and error, with its exit, once it has ended. INPUT is written to its standard input,
   which is then closed (at once without one). */
async function run(argv: string[], opts: EdProcSpawnOptions & { input?: string } = {}): Promise<EdProcResult> {
  const { input, ...rest } = opts;
  const out: string[] = [], err: string[] = [];
  const p = spawn(argv, { maxBytes: RUN_MAX_BYTES, ...rest, onOut: s => { out.push(s); }, onErr: s => { err.push(s); } });
  try {
    if (input !== undefined && input !== '') p.write(input);
    p.closeStdin();
  } catch (e) { p.kill('KILL'); throw e; }
  const x = await p.exit;
  return { ...x, out: out.join(''), err: err.join('') };
}

/* direnv (docs/steps.md, "direnv for child processes"): the environment of a directory under an .envrc the user
   has allowed. Only `direnv export json` is ever run, so direnv runs project code only where the user allowed it
   in a shell; Edwin never allows, denies or edits one. Only concurrent asks are shared: a direnv deny
   must take effect even when the .envrc has not changed. */
const DIRENV_ARGV = ['direnv', 'export', 'json'];
/* How long direnv may take (a nix-direnv shell built for the first time is slow), and when to say it loads. */
const DIRENV_TIMEOUT = 120_000, DIRENV_SLOW = 1000;
type Env = Record<string, string | null>;
/* The direnv running for a directory and .envrc: its result, and C-g's way to stop it. */
const direnvAsked = new Map<string, { result: Promise<Env>; stop: () => void }>();
const parentDir = (d: string) => { const i = d.lastIndexOf('/'); return i <= 0 ? '/' : d.slice(0, i); };
/* The nearest .envrc from DIR up, with its stamp; null when there is none; undefined when the host cannot tell. */
function envrcOf(dir: string): { file: string; stamp: string } | null | undefined {
  const files = Ed.host.files;
  if (!files || !files.stamp) return undefined;
  for (let d = dir.replace(/\/+$/, '') || '/'; ; d = parentDir(d)) {
    const file = (d === '/' ? '' : d) + '/.envrc', stamp = files.stamp(file);
    if (stamp) return { file, stamp };
    if (d === '/') return null;
  }
}
/* direnv's error: the first line it marks as one, without its colours. Never another line of its error output:
   that is the .envrc's own, which may print a secret, and the echo area goes to *Messages*. */
function direnvError(err: string, code: number | null): string {
  const lines = err.replace(/\x1b\[[0-9;]*m/g, '').split('\n').map(l => l.trim());
  return lines.find(l => l.startsWith('direnv: error')) || `direnv ended with ${code === null ? 'a signal' : 'code ' + code}`;
}
/* direnv started in DIR: what it exports there, or null for the plain environment (said in the echo area when
   direnv says why); STOP kills it, and then the result is a process-error, never the plain environment. Spawned
   before this returns, so a refusal (the image's replay) is thrown here, before any wait. */
function askDirenv(dir: string, file: string | null): { result: Promise<Env | null>; stop: () => void } {
  const out: string[] = [], err: string[] = [];
  let p: EdProc;
  try { p = spawn(DIRENV_ARGV, { cwd: dir, timeout: DIRENV_TIMEOUT, maxBytes: RUN_MAX_BYTES, onOut: s => { out.push(s); }, onErr: s => { err.push(s); } }); }
  catch (e) {
    /* direnv not on PATH, or DIR gone (the caller's own child then says so): the plain environment */
    if (refusal()) throw e;
    return { result: Promise.resolve(null), stop: () => {} };
  }
  try { p.closeStdin(); } catch (e) { /* ended already: its exit says how */ }
  let stopped = false;
  const loading = `direnv: loading ${file || dir}`;
  const slow = setTimeout(() => Ed.message(loading), DIRENV_SLOW);
  const result = p.exit.then(x => {
    clearTimeout(slow);
    /* the loading note goes once direnv is done, unless something was said after it */
    if (Ed.E.echo === loading) Ed.message('');
    if (stopped) signal('process-error', 'direnv was stopped');
    const plain = (why: string) => { Ed.message(`${why}; the plain environment is used`); return null; };
    if (x.timedOut) return plain(`direnv took longer than ${DIRENV_TIMEOUT / 1000} s for ${file || dir}`);
    /* A blocked .envrc ends with 1 and still prints direnv's own DIRENV_ variables: none of it is used. */
    if (x.code !== 0 || x.truncated || x.stdoutComplete === false || x.error) return plain(direnvError(err.join(''), x.code));
    let env: unknown;
    const text = out.join('');
    try { env = text.trim() ? JSON.parse(text) : {}; } catch { env = null; }
    if (!env || typeof env !== 'object' || Array.isArray(env) || Object.values(env).some(v => v !== null && typeof v !== 'string')) return plain('direnv gave no environment Edwin can read');
    return env as Env;
  });
  return { result, stop: () => { stopped = true; p.kill('KILL'); } };
}

/* The environment changes a child started in DIR gets: what direnv exports for the .envrc above DIR; none where
   there is none, direnv is not on PATH or the .envrc is blocked. Refused at once where a child is (the image's
   replay above all). A command awaiting it holds every key (pool.ts),
   so the wait is interruptible: C-g kills direnv and quits, rather than the frame waiting up to the timeout
   for a slow nix-direnv. With QUIT false (a wait outside any command, which holds no key: a language server a
   visit starts) C-g neither stops direnv nor is taken from the command loop. */
async function envFor(dir: string, opts: { quit?: boolean } = {}): Promise<Env> {
  allowed();
  if (typeof dir !== 'string' || !dir) signal('process-error', 'envFor needs a directory');
  const files = Ed.host.files;
  if (files) dir = files.resolve(dir);
  const at = envrcOf(dir);
  if (at === null) return {};
  /* Two asks for the same directory and .envrc at once run direnv once. */
  const key = at ? `${dir}\0${at.file}\0${at.stamp}` : dir;
  let ask = direnvAsked.get(key);
  if (!ask) {
    const { result, stop } = askDirenv(dir, at ? at.file : null);
    /* A stopped run is forgotten at once: an ask made before it has ended starts direnv again. */
    const forget = () => { if (direnvAsked.get(key) === made) direnvAsked.delete(key); };
    const made = {
      result: result.then(env => env || {}).finally(forget),
      stop: () => { forget(); stop(); },
    };
    direnvAsked.set(key, ask = made);
  }
  const wait = ask.result.then(env => ({ ...env }));
  return opts.quit !== false ? Ed.jobs.waitFor(wait, ask.stop) : wait;
}

/* Persist one decision per canonical local project root in the desktop's state (not in the project,
   Scheme image, or a project configuration file). Read through the native cache so untrust in another
   window also takes effect for new launches. */
const pendingTrust = new Map<string, { answer: Promise<boolean>; ask: () => Promise<void> }>();
const inside = (root: string, p: string) => p === root || p.startsWith(root === '/' ? '/' : root + '/');
function trustRoot(dir: string) {
  const files = Ed.host.files;
  if (!files || Ed.hooks.remoteFiles?.isPath(dir)) return null;
  const start = files.truename(files.resolve(dir)).replace(/\/+$/, '') || '/';
  if (!start.startsWith('/') || !files.exists(start)) return null;
  for (let d = start; ; d = parentDir(d)) {
    const prefix = d === '/' ? '' : d;
    if (files.exists(prefix + '/.git') || files.exists(prefix + '/.jj')) return d;
    if (d === '/') return start;
  }
}
const trustKey = (root: string) => `project-trust:${root}`;
function trustDecision(root: string): string | null {
  const store = Ed.host.storage, key = trustKey(root);
  try { return store.getFresh ? store.getFresh(key) : store.get(key); }
  catch { return null; }
}
function projectTrusted(dir: string): boolean {
  const root = trustRoot(dir);
  return root !== null && trustDecision(root) === 'yes';
}
async function rememberTrust(root: string, yes: boolean, onlyNew = false) {
  const store = Ed.host.storage, key = trustKey(root);
  let value = yes ? 'yes' : 'no';
  if (store.update) await store.update(key, old => {
    if (onlyNew && (old === 'yes' || old === 'no')) value = old;
    return value;
  });
  else {
    const old = trustDecision(root);
    if (onlyNew && (old === 'yes' || old === 'no')) return old === 'yes';
    store.set(key, value); store.flush?.();
  }
  if (trustDecision(root) !== value) signal('process-error', 'Could not save project trust in the editor state directory');
  return value === 'yes';
}
async function requestProjectTrust(dir: string, command?: number): Promise<boolean> {
  allowed();
  const root = trustRoot(dir);
  if (!root) return false;
  const recorded = trustDecision(root);
  if (recorded === 'yes' || recorded === 'no') return recorded === 'yes';
  let ask = pendingTrust.get(root);
  const inline = command === undefined || (Ed.E.running > 0 && Ed.E.cmdSeq === command);
  if (!ask) {
    const { promise: answer, resolve, reject } = Promise.withResolvers<boolean>();
    let started = false;
    ask = { answer, async ask() {
      if (started) return;
      started = true;
      try {
        const known = trustDecision(root);
        if (known === 'yes' || known === 'no') { resolve(known === 'yes'); return; }
        if (trustRoot(dir) !== root) signal('process-error', 'Project changed before asking for trust');
        const yes = await Ed.yesOrNo(`Trust this project to run its own tools? (${root})`);
        if (trustRoot(dir) !== root) signal('process-error', 'Project changed while asking for trust');
        resolve(await rememberTrust(root, yes, true));
      } catch (e) { reject(e); }
      finally { pendingTrust.delete(root); }
    } };
    pendingTrust.set(root, ask);
    if (!inline) Ed.deferCommand(ask.ask);
  }
  if (inline) void ask.ask();
  return ask.answer;
}
function currentTrustRoot() {
  allowed();
  const b = Ed.E.current, files = Ed.host.files;
  if (!files || b.shared) return signal('user-error', 'No local project to trust');
  const view = b.gitView as { repo: VcRepo } | undefined;
  const dir = view?.repo.root ?? Ed.compile?.directory(b);
  const root = dir && trustRoot(dir);
  return root || signal('user-error', 'No local project to trust');
}
L.CMD('project-trust', '', '', 'Allow project-controlled tools for the current local project.', async () => {
  const root = currentTrustRoot();
  if (await Ed.yesOrNo(`Trust this project to run its own tools? (${root})`)) {
    await rememberTrust(root, true);
    Ed.message(`Trusted ${root}`);
  }
  return false;
});
L.CMD('project-untrust', '', '', 'Revoke project tool trust for the current local project.', async () => {
  const root = currentTrustRoot();
  await rememberTrust(root, false);
  Ed.message(`Untrusted ${root}`);
  return false;
});

/* A non-project executable, with an allowlist of inherited environment variables. No language
   search paths, preload variables, or direnv values enter this launch. This is not a sandbox. */
const BASE_ENV = ['HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME'];
function safeTool(argv: string[], root: string, proc: EdHostProc) {
  const files = Ed.host.files!;
  const path = (proc.environment?.('PATH') ?? '/usr/bin:/bin').split(':')
    .filter(d => d.startsWith('/') && !inside(root, files.resolve(d)))
    .map(d => files.truename(d)).filter(d => d.startsWith('/') && !inside(root, d));
  const cmd = argv[0];
  const paths = cmd.startsWith('/') ? [cmd] : cmd.includes('/') ? [] : path.map(d => `${d}/${cmd}`);
  for (const candidate of paths) {
    if (inside(root, files.resolve(candidate))) continue;
    const program = proc.executable?.(candidate);
    if (!program || !program.startsWith('/') || inside(root, program)) continue;
    const env: Env = { PATH: path.join(':') || '/dev/null' };
    for (const key of BASE_ENV) {
      const value = proc.environment?.(key);
      if (typeof value === 'string') env[key] = value;
    }
    return { argv: [program, ...argv.slice(1)], env, clearEnv: true };
  }
  return null;
}
async function toolFor(argv: string[], dir: string, opts: { interactive?: boolean; quit?: boolean; requireTrust?: boolean } = {}) {
  const proc = allowed();
  argv = checkArgv(argv);
  const root = trustRoot(dir);
  if (!root) return signal('process-error', 'Cannot identify a canonical local project for this tool');
  if (!projectTrusted(root)) {
    if (opts.requireTrust) return signal('process-error', 'This tool requires project trust');
    const safe = safeTool(argv, root, proc);
    if (safe) return safe;
    if (!opts.interactive || !await requestProjectTrust(root))
      return signal('process-error', `${argv[0]}: no executable outside this project; use M-x project-trust to allow its tools`);
  }
  const env = await envFor(dir, opts);
  if (trustRoot(dir) !== root || !projectTrusted(root))
    return signal('process-error', 'Project trust changed before tool launch');
  return { argv, env, clearEnv: false };
}

/* FN runs as the image's replay: no child starts in it, nor until the loop's next turn, by which time every
   continuation its microtasks started has run up to its first wait on something outside the turn. */
function replay<T>(fn: () => T): T {
  replays++;
  try { return fn(); }
  finally { setTimeout(() => { replays--; }, 0); }
}

/* TARGET (a URL, or an absolute file name) in the desktop's application, through the host: the desktop
   program's opener (native/src/open.rs, which checks the scheme and the file), a web page's new tab; edwind's
   Node host opens nothing. Null when it is on its way, else why not. Like a process, never while the image
   replays: a replayed form could otherwise hand the desktop a file to run. CONFIRMED says the user asked for a
   file whose type is not on the opener's allow-list; it never opens a program, a script or a .desktop file. */
function openUrl(target: string, opts: { confirmed?: boolean } = {}): string | null {
  if (typeof target !== 'string' || !target) return 'Nothing to open';
  if (replays > 0) return 'Nothing opens while the image replays';
  if (globalThis.EdCursors?.replaying()) return 'Nothing opens during multiple-cursor replay';
  return Ed.host.openUrl(target, opts.confirmed === true);
}
/* Scheme's one-shot process helpers can use native pipes. The shared daemon process registry is
   a different interface: its process objects represent hub PTYs, never these local children. */
if (Ed.host.kind === 'native' && !globalThis.EdBootAttach) {
  const S = L.S, who = 'call-process';
  L.D<SchemeProcedure>('%local-call-process', 'command &rest :shell :cwd :env :timeout', 'Run a shell command on the desktop, with stdout and stderr collected together.', () =>
    signal('cannot-block', 'call-process: use a command or the Scheme REPL')).gen = function* ([command, ...rest]) {
    const input = S.str(command, who), opts = new Map<string, SchemeValue>();
    for (let i = 0; i < rest.length; i += 2) {
      const key = S.sym(rest[i], who).name;
      if (i + 1 >= rest.length) signal('wrong-number-of-arguments', `${who}: ${key} needs a value`);
      if (key === ':size') signal('user-error', `${who}: :size needs a hub PTY; start edwind with \`edwin --daemon\`, configure hubSocket, then use edwinclient`);
      if (![':shell', ':cwd', ':env', ':timeout'].includes(key)) signal('user-error', `${who}: unknown option ${key}`);
      opts.set(key, rest[i + 1]);
    }
    const option = (key: string) => opts.get(key), shell = option(':shell'), cwd = option(':cwd'), timeout = option(':timeout');
    const program = L.absent(shell) ? 'sh' : S.str(shell, who);
    const dir = L.absent(cwd) ? Ed.compile?.directory(Ed.E.current) : S.str(cwd, who);
    if (dir && Ed.hooks.remoteFiles?.isPath(dir)) signal('process-error', 'Local processes cannot run in an SSH directory');
    const limit = L.absent(timeout) ? undefined : S.num(timeout, who) * 1000;
    if (limit !== undefined && (!Number.isFinite(limit) || limit < 0)) signal('range-error', `${who}: timeout must be finite and non-negative`);
    const env: Env = { TERM: 'dumb' }, given = option(':env');
    const put = (k: SchemeValue, v: SchemeValue) => { env[k instanceof S.Sym ? k.name : String(k)] = String(v); };
    if (given instanceof Map) for (const [k, v] of given) put(k, v);
    else if (!L.absent(given)) for (const pair of S.arr(given)) {
      if (pair instanceof S.Pair) put(pair.car, pair.cdr);
      else if (typeof pair === 'string' && pair.includes('=')) { const i = pair.indexOf('='); put(pair.slice(0, i), pair.slice(i + 1)); }
      else signal('wrong-type-argument', `${who}: :env needs an alist or strings of the form NAME=value`);
    }
    // A synchronous Scheme evaluation must not launch a child just before its wait is refused.
    allowed();
    yield new S.Block(Promise.resolve(), 'a local process');
    const out: string[] = [];
    const p = spawn([program, '-c', input], { cwd: dir ? Ed.host.files?.resolve(dir) : undefined, env, timeout: limit,
      merge: true, lossy: true, maxBytes: RUN_MAX_BYTES, onOut: chunk => { out.push(chunk); } });
    let complete = false;
    try {
      p.closeStdin();
      const exit = (yield new S.Block(p.exit, 'a local process')) as EdProcExit;
      complete = true;
      if (exit.timedOut) signal('process-error', `${who}: command timed out`);
      if (exit.error || exit.truncated || exit.stdoutComplete === false || exit.code === null)
        signal('process-error', `${who}: ${exit.error || (exit.truncated ? 'command output exceeded 16 MiB' : exit.signal ? `command killed by ${exit.signal}` : 'incomplete command output')}`);
      const text = out.join('').replace(/\x1b\[[0-?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1bP[^\x1b]*(?:\x1b\\)?|\x1b[ -\/]*[0-~]?|[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/g, '')
        .replace(/\r\n/g, '\n').replace(/\r/g, '');
      return S.cons(exit.code, text);
    } finally {
      if (!complete) p.kill('KILL');
    }
  };
  for (const name of [
    'make-process', 'process-list', 'get-process', 'get-buffer-process', '%process-list-refresh', '%process-summary',
    'process?', 'processp', 'process-name', 'process-id', 'process-sid', 'process-command', 'process-shell', 'process-cwd',
    'process-buffer', 'set-process-buffer', 'process-mark', 'process-filter', 'set-process-filter', 'process-sentinel',
    'set-process-sentinel', 'process-status', 'process-exit-status', 'process-live-p', 'process-live?', 'process-type',
    'process-get', 'process-put', 'process-plist', 'process-query-on-exit-flag', 'set-process-query-on-exit-flag',
    'process-send-string', 'process-send-eof', 'interrupt-process', 'kill-process', 'delete-process', 'accept-process-output', 'process-wait',
  ]) L.D(name, '&rest args', 'Operate on the edwind hub PTY registry.', () =>
    signal('server-only', name === '%process-list-refresh' ? 'list-processes' : name,
      'the shared process registry belongs to edwind. Start it with `edwin --daemon`, configure hubSocket for PTY sessions, then attach with `edwinclient`. For local one-shot commands use call-process or M-!'));
}


Ed.proc = { available: () => refusal() === null, refusal, replaying: () => replays > 0, spawn, run, envFor,
  projectTrusted, requestProjectTrust, toolFor, replay };
Ed.openUrl = openUrl;
})();
