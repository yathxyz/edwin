/* The no-files buffer, shown only by a standalone host after its own startup. */
(function () {
'use strict';
const Ed = globalThis.Ed, L = globalThis.L, E = Ed.E, H = Ed.hooks;
const NAME = '*Edwin*', MODE = 'edwin-start-screen-mode';
const { CMD, intern } = L;

type Action = { kind: 'file' | 'project' | 'task'; target: string } | { kind: 'command'; command: SchemeValue };
type Row = { text: string; action?: Action; hint?: boolean };
interface Screen { sections: Row[][]; rows: Row[]; digits: Action[] }
const screens = new WeakMap<EdBuffer, Screen>();
const line = (text: string, action?: Action): Row => ({ text: text.replace(/[\r\n]+/g, ' '), action });
const command = (name: string): Action => ({ kind: 'command', command: intern(name) });

L.defvar('edwin-start-screen', true, 'Show the start screen when Edwin starts without a file or standard input.');
L.defvar('edwin-start-screen-sections', L.listOf(['files', 'projects', 'project', 'brain', 'keys', 'changes'].map(intern)),
  'Ordered start screen sections. An entry is a built-in section symbol or (TITLE (LABEL COMMAND) ...).');
Ed.MODE_NAMES[MODE] = 'Start Screen';
Ed.modeParents.set(MODE, 'special-mode');

function recentProjects(files: readonly string[]): string[] {
  const fs = Ed.host.files, root = L.get('project-root'), roots = new Set<string>();
  const configured = typeof root === 'string' && root ? (fs && !H.remoteFiles?.isPath(root) ? fs.resolve(root) : root).replace(/\/?$/, '/') : '';
  const repos = new Map<string, VcRepo | null>();
  for (const f of files) {
    const remote = H.remoteFiles?.isPath(f), path = fs && !remote ? fs.resolve(f) : f;
    const slash = f.indexOf('/');
    if (configured && path.startsWith(configured) && typeof root === 'string') roots.add(root);
    else {
      const dir = path.slice(0, path.lastIndexOf('/')) || '/';
      let repo = repos.get(dir);
      if (fs && !remote && repo === undefined) {
        repo = Vc.repo(dir);
        repos.set(dir, repo);
      }
      if (repo) {
        const label = fs!.label(repo.root);
        roots.add((label === '.' ? repo.root : label).replace(/\/?$/, '/'));
      } else if (!remote && slash > 0 && !(fs && /^(?:~\/|[a-z]:\/)/i.test(f))) roots.add(f.slice(0, slash + 1));
    }
    if (roots.size === 3) break;
  }
  return [...roots];
}
function section(title: string, rows: Row[], empty?: string) {
  return [line(''), line(title), ...(rows.length || !empty ? rows : [line('  ' + empty)])];
}
function numbered(view: Screen, kind: 'file' | 'project' | 'task', target: string, label: string) {
  const action: Action = { kind, target };
  const key = view.digits.length < 9 ? `${view.digits.push(action)}. ` : '';
  return line(`  ${key}${label}`, action);
}
function paint(b: EdBuffer, view: Screen) {
  const oldLine = Ed.lineNoB(b, b.pt), oldRow = view.rows[oldLine - 1];
  const col = b.pt - Ed.lineStartB(b, oldLine);
  view.rows = view.sections.flat();
  b.text = view.rows.map(row => row.text).join('\n') + '\n';
  const row = oldRow ? view.rows.indexOf(oldRow) : -1;
  if (row >= 0) b.pt = Ed.lineStartB(b, row + 1) + col;
  else if (!oldRow) {
    const first = view.rows.findIndex(r => r.action && !r.hint);
    b.pt = first < 0 ? 0 : Ed.lineStartB(b, first + 1);
  }
  b.modified = false;
  Ed.scheduleRender();
}
function keyRows(b: EdBuffer) {
  const evil = globalThis.EvilCore.stateOf(b) !== null && b.evilState !== 'emacs';
  return [
    ['Find file', 'find-file', 'SPC f f', 'C-x C-f'],
    ['Project file', 'project-find-file', 'SPC p f', 'C-x p f'],
    ['Getting started', 'edwin-getting-started', 'M-x edwin-getting-started', 'M-x edwin-getting-started'],
    ['Project search', 'project-find-regexp', 'SPC p g', 'C-x p g'],
    ['Command palette', 'command-palette', 'SPC SPC', 'C-]'],
    ['Help', evil ? 'evil-help' : 'describe-bindings', 'SPC h h', 'C-h b'],
    ['Quit', evil ? 'evil-quit-all' : 'save-buffers-kill-terminal', 'SPC q q', 'C-x C-c'],
  ].map(([label, name, ek, mk]) => {
    const sym = intern(name), preferred = Ed.kbd(evil ? ek : mk);
    const bound = (key: string) => Ed.lookupKey(key, b) === sym;
    const key = bound(preferred) ? preferred : Ed.whereIs(sym, Ed.activeMaps(b)).find(bound) ?? `M-x ${name}`;
    return { ...line(`  ${label} — ${key}`, { kind: 'command', command: sym }), hint: true };
  });
}
function values(value: SchemeValue): SchemeValue[] {
  return L.S.isList(value) ? L.arr(value) : [];
}
function build() {
  const b = Ed.getBufferCreate(NAME);
  b.mode = MODE; b.readOnly = true; b.evilState = undefined; b.pt = 0;
  if (globalThis.EvilCore.stateOf(b) !== 'emacs') b.evilState = 'normal';
  Ed.makeLocal(b, 'truncate-lines'); b.locals!.set('truncate-lines', false);
  const changes = (Ed.host.config('changes.md') ?? '').split(/\r?\n/);
  const release = changes.findIndex(s => /^## \d/.test(s));
  const title = release < 0 ? 'Edwin' : `Edwin ${changes[release].slice(3)}`;
  const view: Screen = { sections: [[line(title), line('RET opens a line; 1–9 open numbered items.'), line('q opens *scratch*.')]], rows: [], digits: [] };
  const files = H.recentVisits?.() ?? [];
  const fs = Ed.host.files, repo = fs ? Vc.repo(fs.cwd) : null;
  const configured = L.get('project-root');
  const root = typeof configured === 'string' && configured ? configured : repo?.root;
  let brain: number | undefined;
  for (const entry of values(L.get('edwin-start-screen-sections') ?? false)) {
    let rows: Row[] | undefined;
    if (entry === intern('files')) rows = section('Recent files', files.slice(0, 4).map(f => numbered(view, 'file', f, f)), '(none yet)');
    else if (entry === intern('projects')) rows = section('Recent projects', recentProjects(files).map(p => numbered(view, 'project', p, p)), '(none yet)');
    else if (entry === intern('project') && root) rows = section(`Project: ${root}`, [
      line('  Find project file', command('project-find-file')),
      line('  Search project', command('project-find-regexp')),
      ...(fs && Vc.repo(fs.cwd, 'git') ? [line('  Git status', command('git-status'))] : []),
    ]);
    else if (entry === intern('brain') && brain === undefined) {
      brain = view.sections.length;
      rows = [line(''), line('Brain agenda unavailable.')];
    } else if (entry === intern('keys')) rows = section('Keys', keyRows(b));
    else if (entry === intern('changes') && release >= 0) {
      const highlights: Row[] = [];
      for (let i = release + 1; i < changes.length && !changes[i].startsWith('## ') && highlights.length < 3; i++) {
        if (changes[i].startsWith('- ')) highlights.push(line('  ' + changes[i].slice(2)));
      }
      rows = section("What's new", highlights);
    } else if (entry instanceof L.S.Pair) {
      const [heading, ...items] = values(entry);
      if (typeof heading !== 'string') continue;
      rows = section(heading, items.flatMap(item => {
        const [label, cmd] = values(item);
        return typeof label === 'string' && Ed.isCommand(cmd) ? [line('  ' + label, { kind: 'command', command: cmd })] : [];
      }));
    }
    if (rows) view.sections.push(rows);
  }
  screens.set(b, view);
  paint(b, view);
  if (brain !== undefined) {
    const index = brain;
    void Promise.resolve().then(() => EdBrainPicker.startAgenda()).then(agenda => {
      if (!agenda || Ed.getBuffer(NAME) !== b || b.mode !== MODE || screens.get(b) !== view) return;
      const task = (t: BrainStartTask) => numbered(view, 'task', t.id, t.title);
      view.sections[index] = [
        ...section("Today's Brain agenda", agenda.today.map(task), '(nothing scheduled)'),
        ...section('Next Brain tasks', agenda.next.map(task), '(none)'),
      ];
      paint(b, view);
    }).catch(() => { /* An optional CLI never interrupts startup. */ });
  }
  return b;
}
function show() {
  if (!L.truthy(L.get('edwin-start-screen')) || !E.sel || E.current !== Ed.getBuffer('*scratch*')) return false;
  const b = build();
  Ed.setWindowBuffer(b);
  return b;
}
H.startScreenBuffer = name => name === NAME ? build() : undefined;

CMD('edwin-start-screen-open', '', '', 'Open the numbered item or the item on the current line.', async () => {
  const b = E.current, view = screens.get(b);
  if (b.mode !== MODE || !view) return false;
  const digit = /^[1-9]$/.test(E.thisKeys) ? Number(E.thisKeys) : 0;
  const item = digit ? view.digits[digit - 1] : view.rows[Ed.lineNoB(b, b.pt) - 1]?.action;
  if (!item) { Ed.message('No item to open'); return false; }
  if (item.kind === 'file') await Ed.visit(item.target);
  else if (item.kind === 'task') await EdBrainPicker.open(item.target);
  else if (item.kind === 'command') await Ed.callInteractively(item.command);
  else if (!Ed.tabs.switchProject(item.target)) {
    await Ed.callInteractively(intern('project-find-file'));
  }
  return false;
});
CMD('edwin-start-screen-scratch', '', '', 'Leave the start screen for the scratch buffer.', () => { Ed.setWindowBuffer(Ed.getBufferCreate('*scratch*')); return false; });
const map = new Ed.Keymap(MODE + '-map');
L.set(MODE + '-map', map);
E.aux.set(MODE + ':motion', map);
E.aux.set(MODE + ':normal', map);
for (const k of '123456789') Ed.defineKey(map, k, intern('edwin-start-screen-open'));
Ed.defineKey(map, Ed.kbd('RET'), intern('edwin-start-screen-open'));
Ed.defineKey(map, 'q', intern('edwin-start-screen-scratch'));
/* Evil normally consumes digits as counts before keymap lookup. These are direct bindings here. */
const beforeKey = H.beforeKey;
H.beforeKey = k => E.current.mode === MODE && /^[1-9]$/.test(k) ? false : beforeKey?.(k);

globalThis.EdStartScreen = { show };
})();
