/* Desktop commands and CLI share the same plan, approval and application flow. */
declare var EdNativeModules: { cli(argv: string[]): void };

(function () {
'use strict';
const N = globalThis.__n;
type EdModuleAction = 'install' | 'update' | 'remove' | 'list' | 'index-update';
interface EdModuleUi {
  confirm(prompt: string): Promise<boolean>;
  progress(message: string): void;
}
const Ed = globalThis.Ed, L = globalThis.L, CMD = L.CMD;
const attached = globalThis.EdBootAttach || N.client() || N.edwind() !== null;
const indexUrls = 'module-index-urls';

interface Entry { description: string; source: string; version: string; sha256: string }
interface Installed { entry: Entry; index: string | null }
interface Row { name: string; available?: Entry; installed?: Installed }
interface Plan extends Installed { name: string; old: Installed | null }
type Request = { action: 'list' | 'index-update' }
  | { action: 'plan'; name: string; update: boolean; indexes: string[] }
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
  const id = N.moduleManageStart(JSON.stringify(args));
  op.job = { id, action: args.action };
  const pending = poll<T>(id);
  try {
    // Only wrap native work: C-g in a confirmation prompt belongs to the minibuffer.
    return await globalThis.EdPool.interruptible(Object.assign(pending, { cancel }));
  } catch (e) {
    if (!L.isQuit(e)) throw e;
    // The pool rejects immediately on C-g, but a cancelled job must still finish cleaning up.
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

function indexes(): string[] {
  const urls = L.S.arr(L.get(indexUrls));
  if (!urls.every((url): url is string => typeof url === 'string')) return L.signal('wrong-type-argument', `${indexUrls} must be a list of URL strings`);
  return urls;
}

// Keep controls and bidi overrides from changing what a terminal or approval buffer shows.
function quote(s: string) {
  return JSON.stringify(s).replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
    c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function describePlan(plan: Plan, update: boolean) {
  const { name, entry, index, old } = plan;
  const lines = [`${update ? 'Update' : 'Install'} module ${quote(name)}?`];
  if (old) lines.push(`Current version: ${quote(old.entry.version)}`, `Current SHA-256: ${old.entry.sha256}`);
  lines.push(`${update ? 'New version' : 'Version'}: ${quote(entry.version)}`, `${update ? 'New SHA-256' : 'SHA-256'}: ${entry.sha256}`,
    `Source: ${quote(entry.source)}`, `Index: ${index === null ? 'built-in' : quote(index)}`);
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

async function run(action: EdModuleAction, name: string | null, ui: EdModuleUi): Promise<string> {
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
    const plan = await request<Plan>(op, { action: 'plan', name, update, indexes: indexes() });
    if (!await confirm(op, ui, describePlan(plan, update))) return `${update ? 'Update' : 'Installation'} cancelled.`;
    ui.progress(`${update ? 'Updating' : 'Installing'} module ${label}…`);
    const version = await request<string>(op, { action: 'apply', plan });
    return update ? `Updated module ${label} to ${quote(version)}.` : `Installed module ${label} ${quote(version)}.`;
  } finally { active = null; }
}

function textBuffer(name: string, text: string) {
  const b = Ed.getBufferCreate(name);
  b.mode = 'special-mode'; b.readOnly = true; b.evilState = 'motion';
  b.text = text + '\n'; b.pt = 0; b.lastStart = 0; b.mark = null; b.markActive = false; b.modified = false;
  Ed.clearUndo(b);
  return b;
}

const editorUi: EdModuleUi = {
  async confirm(prompt) {
    // Native redisplay clips the minibuffer prompt to one row. Keep every approved field readable in a buffer.
    const w = Ed.E.sel!, previous = w.buffer, start = w.start;
    const b = textBuffer('*Module Approval*', prompt);
    Ed.makeLocal(b, 'visual-line-enabled');
    b.locals!.set('visual-line-enabled', true);
    Ed.setWindowBuffer(b, w); w.start = 0;
    try { return (await Ed.readMini('Approve this operation? (yes or no) ', '', null, { history: [] })).trim() === 'yes'; }
    finally { if (w.buffer === b && previous !== b) { Ed.setWindowBuffer(previous, w); w.start = start; } }
  },
  progress(message) { Ed.message(message); Ed.scheduleRender(); },
};

function execute(action: EdModuleAction, name: string | null) {
  // Fail synchronously when called from attached Scheme, including the remote init.
  requireStandalone();
  if (!Ed.E.frames.length) L.signal('user-error', 'Run module commands from an editor frame or from the command line.');
  return run(action, name, editorUi).then(text => {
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
  ['update', 'Update the installed native module NAME after approving the old and new versions and hashes.'],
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
CMD('module-list', '', '', 'Show installed modules and local index entries without contacting any index.', () => execute('list', null));
CMD('module-index-update', '', '', 'Refresh the local cache of the built-in native module index.', () => execute('index-update', null));

function cli([option, ...args]: string[]) {
  const action = option.slice('--module-'.length);
  const named = action === 'install' || action === 'update' || action === 'remove';
  if (named ? args.length !== 1 : args.length !== 0 || (action !== 'list' && action !== 'index-update')) {
    N.eprint('edwin: expected --module-install NAME, --module-update NAME, --module-remove NAME, --module-list or --module-index-update\n');
    N.exit(2);
    return;
  }
  void (async () => {
    let declined = false, signal = 0;
    try {
      const host = globalThis.EdHost;
      host.init!();
      globalThis.__native.thaw();
      L.set('load-path', L.listOf(host.loadPath));
      // Only name lookup needs the additional indexes from the user's Scheme.
      if (action === 'install' || action === 'update') {
        const error = Ed.loadUserInit();
        if (error) throw new Error(error);
      }
      globalThis.__native.handlers.signal = name => {
        const code = ({ HUP: 1, INT: 130, QUIT: 131, TERM: 143 } as Record<string, number>)[name];
        if (code) { signal = code; cancel(); }
      };
      const result = await run(action as EdModuleAction, args[0] ?? null, {
        progress: message => N.eprint(message + '\n'),
        async confirm(prompt) {
          N.eprint(prompt + '\nApprove? (yes or no) ');
          const yes = await poll<boolean>(N.moduleManageStart('{"action":"confirm-cli"}'));
          declined = !yes;
          return yes;
        },
      });
      N.print(result + '\n');
      N.exit(declined ? 1 : 0);
    } catch (e) {
      N.eprint(`edwin: ${L.isQuit(e) ? 'Quit' : Ed.errorText(e)}\n`);
      N.exit(signal || 1);
    }
  })();
}

globalThis.EdNativeModules = { cli };
})();
