/* The no-files buffer, shown only by a standalone host after its own startup. */
(function () {
'use strict';
const Ed = globalThis.Ed, L = globalThis.L, E = Ed.E, H = Ed.hooks;
const NAME = '*Edwin*', MODE = 'edwin-start-screen-mode';
const { CMD, intern } = L;

type Item = { kind: 'file' | 'project' | 'task'; target: string; label: string };
interface Screen { lines: string[]; actions: Map<number, Item>; digits: Item[] }
const screens = new WeakMap<EdBuffer, Screen>();

L.defvar('edwin-start-screen', true, 'Show the start screen when Edwin starts without a file or standard input.');
Ed.MODE_NAMES[MODE] = 'Start Screen';
Ed.modeParents.set(MODE, 'special-mode');

/* Recent files keep their actual paths. Use project-find-file's label prefixes: the configured project,
   when applicable, and otherwise the first folder under the working directory. */
function recentProjects(files: readonly string[]): string[] {
  const root = L.get('project-root'), roots = new Set<string>();
  for (const f of files) {
    const slash = f.indexOf('/');
    if (typeof root === 'string' && root && f.startsWith(root)) roots.add(root);
    else if (slash > 0 && !(Ed.host.files && /^(?:~\/|[a-z]:\/)/i.test(f))) roots.add(f.slice(0, slash + 1));
    if (roots.size === 3) break;
  }
  return [...roots];
}
function section(view: Screen, title: string, items: readonly Item[], empty: string) {
  view.lines.push('', title);
  if (!items.length) view.lines.push('  ' + empty);
  for (const item of items) {
    const digit = view.digits.length < 9 ? view.digits.push(item) : null;
    view.actions.set(view.lines.length + 1, item);
    view.lines.push(`  ${digit === null ? '  ' : digit + '.'} ${item.label.replace(/[\r\n]+/g, ' ')}`);
  }
}
function paint(b: EdBuffer, view: Screen) {
  const pt = b.pt;
  b.text = view.lines.join('\n') + '\n';
  b.pt = pt;
  b.modified = false;
}
function build() {
  const b = Ed.getBufferCreate(NAME);
  b.mode = MODE; b.readOnly = true; b.evilState = 'motion'; b.pt = 0;
  const files = H.recentVisits?.() ?? [];
  const view: Screen = { lines: ['Edwin', 'RET opens the current line; 1–9 open numbered items; q opens *scratch*.'], actions: new Map(), digits: [] };
  section(view, 'Recent files', files.slice(0, 4).map(file => ({ kind: 'file', target: file, label: file })), '(none yet)');
  section(view, 'Recent projects', recentProjects(files).map(root => ({ kind: 'project', target: root, label: root })), '(none yet)');
  screens.set(b, view);
  paint(b, view);
  const first = view.actions.keys().next().value;
  if (first !== undefined) b.pt = Ed.lineStartB(b, first);
  Ed.scheduleRender();
  void Promise.resolve().then(() => EdBrainPicker.today()).then(tasks => {
    if (tasks === null || Ed.getBuffer(NAME) !== b || b.mode !== MODE || screens.get(b) !== view) return;
    section(view, "Today's Brain agenda", tasks.map(task => ({ kind: 'task', target: task.id, label: task.title || task.id })), '(nothing scheduled)');
    paint(b, view);
    Ed.scheduleRender();
  }, () => { /* Brain is optional; the local start screen is already available. */ });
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
  const digit = Number(E.thisKeys), item = digit ? view.digits[digit - 1] : view.actions.get(Ed.lineNoB(b, b.pt));
  if (!item) { Ed.message('No item to open'); return false; }
  if (item.kind === 'file') await Ed.visit(item.target);
  else if (item.kind === 'task') await EdBrainPicker.open(item.target);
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
