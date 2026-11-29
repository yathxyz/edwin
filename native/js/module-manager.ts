/* Desktop commands and CLI share the same plan, approval and application flow. */
declare var EdNativeModules: { cli(argv: string[]): void };

(function () {
'use strict';
const N = globalThis.__n;
type EdModuleAction = 'install' | 'update' | 'remove' | 'list' | 'index-update';
interface EdModuleUi {
  confirm(prompt: string): Promise<boolean>;
  progress(message: string): void;
  indexes(): string[];
}
const Ed = globalThis.Ed, L = globalThis.L, CMD = L.CMD;
const attached = globalThis.EdBootAttach || N.client() || N.edwind() !== null;
const indexUrls = 'module-index-urls';

interface Entry { description: string; source: string; version: string; sha256: string }
interface Installed { entry: Entry; index: string | null }
interface Row { name: string; available?: Entry; installed?: Installed }
type Provenance = { kind: 'embedded' } | { kind: 'refreshed'; url: string; fetched_at: number | null }
  | { kind: 'additional'; url: string } | { kind: 'retained' };
interface Plan extends Installed { name: string; old: Installed | null; provenance: Provenance; requested_version: string | null }
type Request = { action: 'list' | 'index-update' }
  | { action: 'plan'; name: string; update: boolean; indexes: string[]; version?: string }
  | { action: 'apply'; plan: Plan }
  | { action: 'remove'; name: string };
interface Operation {
  cancelled: boolean;
  job?: { id: number; action: Request['action'] };
  cancelConfirm?: () => void;
}
let active: Operation | null = null;

function requireStandalone() {
  if (attached) L.signal('user-error', 'Module management is only available in standalone desktop Edwin, not in an attached frame.');
}

function cancel() {
  const op = active;
  if (!op || op.cancelled) return;
  if (op.job) {
    // Even if a lookup has finished, quit before using its plan. A commit that has already begun cannot be undone.
    if (N.moduleManageCancel(op.job.id) || op.job.action === 'plan') op.cancelled = true;
  } else {
    op.cancelled = true;
    op.cancelConfirm?.();
  }
}

async function poll<T>(id: number): Promise<T> {
  for (;;) {
    const result = N.moduleManagePoll(id);
    if (result !== null) return JSON.parse(result) as T;
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 25);
    await promise;
  }
}

async function request<T>(op: Operation, args: Request): Promise<T> {
  if (op.cancelled) L.quit();
  let pending: Promise<T> | undefined;
  const job = Ed.jobs.start({
    name: `Modules: ${args.action}`,
    kind: args.action === 'plan' || args.action === 'apply' || args.action === 'index-update' ? 'network' : 'work',
    foreground: !!Ed.E.frames.length, quiet: true,
  }, ctx => {
    const id = N.moduleManageStart(JSON.stringify(args));
    op.job = { id, action: args.action };
    const operation = pending = poll<T>(id);
    ctx.onCancel(() => { cancel(); return operation.then(() => {}, () => {}); });
    return operation.then(value => { if (op.cancelled) L.quit(); return value; });
  });
  try {
    return await Ed.jobs.wait(job);
  } catch (e) {
    if (!L.isQuit(e)) throw e;
    if (!pending) { job.cancel(); throw e; }
    // Keep the module manager's explicit C-g abort; an atomic commit already in progress must finish.
    cancel();
    return await pending;
  } finally {
    op.job = undefined;
    if (op.cancelled) L.quit();
  }
}

async function confirm(op: Operation, ui: EdModuleUi, prompt: string) {
  if (op.cancelled) L.quit();
  const stopped = Promise.withResolvers<boolean>();
  op.cancelConfirm = () => stopped.resolve(false);
  try {
    const approved = await Promise.race([ui.confirm(prompt), stopped.promise]);
    if (op.cancelled) L.quit();
    return approved;
  } finally { op.cancelConfirm = undefined; }
}

function schemeIndexes(): string[] {
  const urls = L.S.arr(L.get(indexUrls));
  if (!urls.every((url): url is string => typeof url === 'string')) return L.signal('wrong-type-argument', `${indexUrls} must be a list of URL strings`);
  return urls;
}

function cliIndexes(): string[] {
  const name = 'module-indexes.json';
  const path = globalThis.EdNativeHost.join(globalThis.EdHost.dirs!.config, name);
  let file: (EdDecodedFile & { bytes: number }) | null;
  try { file = globalThis.EdHost.files!.readRegularDisk!(path, 32 * 1024); }
  catch (e) { throw new Error(`${name}: ${Ed.errorText(e)}`); }
  if (file === null) return [];
  if (file.binary) throw new Error(`${name}: expected a text file`);
  let urls: unknown;
  try { urls = JSON.parse(file.text); }
  catch { throw new Error(`${name}: invalid JSON`); }
  if (!Array.isArray(urls) || urls.length > 8 || !urls.every(url => typeof url === 'string')) {
    throw new Error(`${name}: expected a JSON array of at most eight URL strings`);
  }
  return urls;
}

// Keep controls and bidi overrides from changing what a terminal or approval buffer shows.
function literal(s: string) {
  return s.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
    c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
function quote(s: string) { return literal(JSON.stringify(s)); }

function describePlan(plan: Plan, update: boolean) {
  const { name, entry, old, provenance } = plan;
  const lines = [`${update ? 'Update' : 'Install'} module ${quote(name)}?`];
  let origin: string;
  switch (provenance.kind) {
    case 'embedded': origin = 'embedded (built-in)'; break;
    case 'refreshed': {
      const { fetched_at } = provenance;
      const date = fetched_at === null ? 'fetch date unavailable'
        : `fetched ${new Date(fetched_at * 1000).toISOString().split('T', 1)[0]} UTC`;
      origin = `refreshed (${date})`;
      break;
    }
    case 'additional': origin = 'additional (configured index)'; break;
    case 'retained': origin = 'retained (local version)'; break;
  }
  // The native manager has validated a credential-free HTTPS URL. Surface its authority before either URL.
  lines.push(`Index provenance: ${origin}`, `Source authority: ${quote(entry.source.slice(8).split(/[/?#]/, 1)[0])}`);
  if ('url' in provenance) lines.push(`Index authority: ${quote(provenance.url.slice(8).split(/[/?#]/, 1)[0])}`);
  if (old) lines.push(`Current version: ${quote(old.entry.version)}`, `Current SHA-256: ${old.entry.sha256}`);
  lines.push(`${update ? 'New version' : 'Version'}: ${quote(entry.version)}`, `${update ? 'New SHA-256' : 'SHA-256'}: ${entry.sha256}`,
    `Source URL: ${quote(entry.source)}`);
  if ('url' in provenance) lines.push(`Index URL: ${quote(provenance.url)}`);
  return lines.join('\n');
}

function describeList(rows: Row[]) {
  if (!rows.length) return 'No native modules are installed or available locally.';
  return rows.map(({ name, available, installed }) => {
    const status = installed ? `installed ${quote(installed.entry.version)}` : 'not installed';
    const version = available ? `; available ${quote(available.version)}` : '';
    const description = (available ?? installed?.entry)?.description;
    return `${name}  ${status}${version}${description ? `  ${quote(description).slice(1, -1)}` : ''}`;
  }).join('\n');
}

async function run(action: EdModuleAction, name: string | null, ui: EdModuleUi, version?: string): Promise<string> {
  requireStandalone();
  if (active) L.signal('user-error', 'Another module operation is in progress.');
  const op: Operation = active = { cancelled: false };
  try {
    if (action === 'list') return describeList(await request<Row[]>(op, { action }));
    if (action === 'index-update') {
      ui.progress('Refreshing the built-in module index…');
      const count = await request<number>(op, { action });
      return `Module index refreshed (${count} ${count === 1 ? 'module' : 'modules'}).`;
    }
    if (name === null) return L.signal('user-error', `module-${action} requires a module name.`);
    const label = quote(name);
    if (action === 'remove') {
      if (!await confirm(op, ui, `Remove all installed versions of module ${label}?`)) return 'Removal cancelled.';
      ui.progress(`Removing module ${label}…`);
      const versions = await request<string[]>(op, { action, name });
      return `Removed module ${label} (${versions.map(quote).join(', ')}).`;
    }
    ui.progress(`Looking up module ${label}…`);
    const update = action === 'update';
    const plan = await request<Plan>(op, { action: 'plan', name, update, indexes: ui.indexes(), version });
    if (!await confirm(op, ui, describePlan(plan, update))) return `${update ? 'Update' : 'Installation'} cancelled.`;
    ui.progress(`${update ? 'Updating' : 'Installing'} module ${label}…`);
    const applied = await request<string>(op, { action: 'apply', plan });
    return update ? `Updated module ${label} to ${quote(applied)}.` : `Installed module ${label} ${quote(applied)}.`;
  } finally { active = null; }
}

function textBuffer(name: string, text: string) {
  const b = Ed.getBufferCreate(name);
  b.mode = 'special-mode'; b.readOnly = true; b.evilState = 'motion';
  b.text = text + '\n'; b.pt = 0; b.lastStart = 0; b.mark = null; b.markActive = false; b.modified = false;
  Ed.clearUndo(b);
  return b;
}

function pageApproval(w: EdWindow, direction: number) {
  const pane = Ed.E.frame?.lastModel?.windows.find(p => p.id === w.id);
  if (!pane) return;
  const b = w.buffer, height = Math.max(1, pane.h - 1), state = Ed.windowState(w);
  const gutter = state.numbers ? Math.max(2, String(Ed.lineCountB(b)).length) + 1 : 0;
  let width = pane.w - (gutter < pane.w ? gutter : 0);
  if (state.centered) width = Math.min(width, Math.max(1, Math.floor(Number(Ed.host.page.getVar('center-cols')) || 100)));
  const lines = Ed.renderBuffer(b, { ...state.opts, pt: -1, runs: true, html: false });
  const pages: { start: number; point: number }[] = [];
  let remaining = 0;
  for (const line of lines) {
    const rows = Ed.display.wrap(Ed.display.glyphsOf(line), width);
    if (rows.length > remaining) {
      pages.push({ start: line.o, point: line.o });
      remaining = height;
    }
    if (rows.length > height) {
      // The viewport starts at a logical line; inside a long URL, point puts the desired wrapped row at the bottom.
      const step = Math.max(1, height - 1);
      for (let row = height - 1; row < rows.length - 1;) {
        row = Math.min(row + step, rows.length - 1);
        pages.push({ start: line.o, point: line.o + rows[row][0].p });
      }
      remaining = 0;
    } else remaining -= rows.length;
  }
  const current = pages.findLastIndex(page => page.point <= b.pt);
  const target = pages[Math.max(0, Math.min(pages.length - 1, current + direction))];
  if (target) {
    w.start = target.start;
    w.pt = b.pt = target.point;
    Ed.scheduleRender();
  }
}

const editorUi: EdModuleUi = {
  indexes: schemeIndexes,
  async confirm(prompt) {
    // Native redisplay clips the minibuffer prompt to one row. Keep every approved field readable in a buffer.
    const w = Ed.E.sel!, previous = w.buffer, start = w.start;
    const b = textBuffer('*Module Approval*', prompt);
    Ed.makeLocal(b, 'visual-line-enabled');
    b.locals!.set('visual-line-enabled', true);
    Ed.setWindowBuffer(b, w); w.start = 0;
    try {
      return (await Ed.readMini('Approve this operation? (yes or no; PgUp/PgDn to review) ', '', null, {
        history: [],
        onKey(key) {
          if ((key !== '<prior>' && key !== '<next>') || w.buffer !== b) return false;
          pageApproval(w, key === '<prior>' ? -1 : 1);
          return true;
        },
      })).trim() === 'yes';
    } finally { if (w.buffer === b && previous !== b) { Ed.setWindowBuffer(previous, w); w.start = start; } }
  },
  progress(message) { Ed.message(message); Ed.scheduleRender(); },
};

function execute(action: EdModuleAction, name: string | null, version?: string) {
  // Fail synchronously when called from attached Scheme, including the remote init.
  requireStandalone();
  if (!Ed.E.frames.length) L.signal('user-error', 'Run module commands from an editor frame or from the command line.');
  return run(action, name, editorUi, version).then(text => {
    if (action === 'list') Ed.setWindowBuffer(textBuffer('*Modules*', text));
    else Ed.message(text);
    Ed.scheduleRender();
    return false;
  }, e => {
    if (e instanceof Error && !(e instanceof L.SchemeError)) L.signal('user-error', e.message);
    throw e;
  });
}

L.defvar(indexUrls, L.NIL, 'Additional module index URLs (strings), read only when looking up a module to install or update.');
const named = [
  ['install', 'Install a native module by NAME after approving its source, version and SHA-256.'],
  ['remove', 'Remove all managed versions of the native module NAME after confirmation.'],
] as const;
for (const [action, doc] of named) {
  CMD(`module-${action}`, () => {
    requireStandalone();
    return Ed.readMini(`Module to ${action}: `).then(name => [name]);
  }, 'NAME', doc, ([name]: SchemeValue[]) => {
    requireStandalone();
    if (typeof name !== 'string') return L.signal('wrong-type-argument', 'expected a module name string', name);
    return execute(action, name);
  });
}
CMD('module-update', async () => {
  requireStandalone();
  const name = await Ed.readMini('Module to update: ');
  const version = await Ed.readMini('Version (empty for newest): ');
  return version === '' ? [name] : [name, version];
}, 'NAME &optional VERSION', 'Update the installed native module NAME to VERSION (default: the indexed version) after approval.', ([name, version]: SchemeValue[]) => {
  requireStandalone();
  if (typeof name !== 'string') return L.signal('wrong-type-argument', 'expected a module name string', name);
  if (version !== undefined && typeof version !== 'string') return L.signal('wrong-type-argument', 'expected a module version string', version);
  return execute('update', name, version);
});
CMD('module-list', '', '', 'Show installed modules and local index entries without contacting any index.', () => execute('list', null));
CMD('module-index-update', '', '', 'Refresh the local cache of the built-in native module index.', () => execute('index-update', null));

function cli([option, ...args]: string[]) {
  const action = option.slice('--module-'.length);
  const named = action === 'install' || action === 'update' || action === 'remove';
  if (named ? args.length !== 1 && (action !== 'update' || args.length !== 2) : args.length !== 0 || (action !== 'list' && action !== 'index-update')) {
    N.eprint('edwin: expected --module-install NAME, --module-update NAME [VERSION], --module-remove NAME, --module-list or --module-index-update\n');
    N.exit(2);
    return;
  }
  void (async () => {
    let declined = false, signal = 0;
    try {
      globalThis.EdHost.init!();
      globalThis.__native.thaw();
      globalThis.__native.handlers.signal = name => {
        const code = ({ HUP: 1, INT: 130, QUIT: 131, TERM: 143 } as Record<string, number>)[name];
        if (code) { signal = code; cancel(); }
      };
      const result = await run(action as EdModuleAction, args[0] ?? null, {
        indexes: cliIndexes,
        progress: message => N.eprint(message + '\n'),
        async confirm(prompt) {
          N.eprint(prompt + '\nApprove? (yes or no) ');
          const yes = await poll<boolean>(N.moduleManageStart('{"action":"confirm-cli"}'));
          declined = !yes;
          return yes;
        },
      }, args[1]);
      N.print(result + '\n');
      N.exit(declined ? 1 : 0);
    } catch (e) {
      const message = L.isQuit(e) ? 'Quit' : e instanceof Error ? e.message : Ed.errorText(e);
      N.eprint(`edwin: ${literal(message)}\n`);
      N.exit(signal || 1);
    }
  })();
}

globalThis.EdNativeModules = { cli };
})();
