// The real editor and Brain client, with an in-memory filesystem and no external program.
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { createHost, loadEdwin } from './headless.mts';
import type { Edwin } from './headless.mts';

interface ProgramResult { status: 'exited' | 'missing'; code?: number; stdout: string; stderr: string }
const json = (body: unknown): ProgramResult => ({ status: 'exited', code: 0, stdout: JSON.stringify(body), stderr: '' });
const missing: ProgramResult = { status: 'missing', stdout: '', stderr: '' };
const calls: { program: string; args: string[]; input: string | null; timeout: number }[] = [];
let agenda: Promise<ProgramResult> = Promise.resolve(missing), init: string | null = null;
const HOST_DATE = '2026-11-10';
const TASK = { id: '00000000-0000-4000-8000-000000000001', kind: 'task', title: 'Pay the invoice', revision: 1, number: 1, body: 'Due today.\n', props: { state: 'todo', due: HOST_DATE }, tags: [], trust: 'owner' };
const NEXT = { ...TASK, id: '00000000-0000-4000-8000-000000000002', title: 'Prepare tomorrow', number: 2, props: { state: 'next' } };
const disk = new Map<string, string>([
  ['/w/alpha/deep/first.txt', 'First file\n'], ['/w/alpha/older.txt', 'Older file\n'],
  ['/w/beta/last.txt', 'Last file\n'], ['/w/unvisited/new.txt', 'Not visited\n'],
]);
let scans = 0;
const absolute = (name: string) => name.startsWith('/') ? name : '/w/' + name;
const label = (name: string) => name.startsWith('/w/') ? name.slice(3) : name;
const host = createHost({ workers: false });
Object.assign(host, {
  kind: 'native',
  userConfig: () => init,
  files: {
    cwd: '/w', resolve: absolute, label, truename: absolute,
    read: (name: string) => disk.get(absolute(name)) ?? null,
    preview: async (name: string) => disk.get(absolute(name)) ?? null,
    write: (name: string, text: string) => disk.set(absolute(name), text),
    remove: (name: string) => disk.delete(absolute(name)),
    list: () => { ++scans; return [...disk.keys()].map(label).sort(); },
    async projectFiles(dir: string | null, publish: (names: string[], count: number) => void) {
      const prefix = absolute(dir ?? '').replace(/\/?$/, '/');
      const names = [...disk.keys()].filter(name => name.startsWith(prefix)).map(label);
      if (names.length) publish(names, names.length);
    },
    exists: (name: string) => disk.has(absolute(name)),
  },
  async runProgram(program: string, args: string[], input: string | null, timeout: number) {
    calls.push({ program, args, input, timeout });
    if (args[1] === 'agenda') return agenda;
    if (args[1] === 'show' && args[3] === TASK.id) return json(TASK);
    throw new Error('Unexpected Brain argv: ' + JSON.stringify(args));
  },
});
const Ed = loadEdwin(host), E = Ed.E;
const { L, EdStartScreen } = globalThis as typeof globalThis & { L: Edwin; EdStartScreen: Edwin };
Ed.boot({ host, deferUserInit: true });
Ed.loadDeferredConfig(); // The native frame has restored its shipped commands before it shows the start screen.
await Ed.whenIdle();
L.evalText(`(define (current-time) ${+new Date(2026, 10, 10, 9) / 1000})`);

function show(recent: string[]) {
  host.storage.set('edwin:recentf', JSON.stringify(recent));
  Ed.reloadPersistent();
  Ed.setWindowBuffer(Ed.getBuffer('*scratch*'));
  const b = EdStartScreen.show();
  assert.equal(E.current, b);
  assert.equal(b.name, '*Edwin*');
  return b;
}
async function key(k: string) { Ed.feedKey(k); await Ed.whenIdle(); }

test('saved visits render immediately without a directory scan; Enter and digits open files even while Brain answers', async () => {
  const pending = Promise.withResolvers<ProgramResult>();
  agenda = pending.promise;
  const from = calls.length, previousScans = scans;
  const screen = show(['/w/deleted.txt', '/w/alpha/deep/first.txt', '/w/alpha/older.txt', '/w/beta/last.txt']);
  assert.equal(scans, previousScans);
  assert.equal(screen.readOnly, true);
  assert.equal(screen.modified, false);
  assert.match(screen.text, /Recent files\n  1\. alpha\/deep\/first\.txt\n  2\. alpha\/older\.txt\n  3\. beta\/last\.txt/);
  assert.match(screen.text, /Recent projects\n  4\. alpha\/\n  5\. beta\//);
  assert.doesNotMatch(screen.text, /deleted|unvisited|Today's Brain/);
  assert.match(screen.text, /Brain agenda unavailable\./);
  const point = screen.pt;
  await key('RET');
  assert.equal(E.current.file, '/w/alpha/deep/first.txt');
  assert.equal(E.current.text, 'First file\n');
  Ed.setWindowBuffer(screen);
  await key('2');
  assert.equal(E.current.file, '/w/alpha/older.txt');
  assert.equal(E.current.text, 'Older file\n');

  pending.resolve(json({ from: HOST_DATE, days: 1, dated: [{ date: HOST_DATE, tasks: [TASK] }], overdue: [], next: [TASK, NEXT] }));
  await setImmediate();
  assert.equal(E.current.file, '/w/alpha/older.txt', 'a late agenda must not steal focus');
  assert.equal(screen.pt, point);
  assert.match(screen.text, /Today's Brain agenda\n  6\. Pay the invoice/);
  assert.match(screen.text, /Next Brain tasks\n  7\. Prepare tomorrow/);
  assert.equal(screen.text.match(/Pay the invoice/g)?.length, 1);
  assert.deepEqual(calls.slice(from), [{ program: 'brain', args: ['--json', 'agenda', '--from=' + HOST_DATE, '--days=1'], input: null, timeout: 1000 }]);
  Ed.setWindowBuffer(screen);
  await key('6');
  assert.equal(E.current.mode, 'brain-mode');
  assert.match(E.current.text, /^# Pay the invoice\n[\s\S]*Due today\./);
  assert.deepEqual(calls.at(-1)?.args, ['--json', 'show', '--', TASK.id]);
});

test('Enter on a recent project opens the scoped project picker and visits the selected file', async () => {
  agenda = Promise.resolve(missing);
  L.set('project-root', 'alpha/deep/');
  const screen = show(['/w/alpha/deep/first.txt', '/w/beta/last.txt']);
  assert.match(screen.text, /Recent projects\n  3\. alpha\/deep\/\n  4\. beta\//);
  const line = screen.text.split('\n').indexOf('  4. beta/') + 1;
  screen.pt = Ed.lineStartB(screen, line);
  await key('RET');
  assert.equal(L.get('project-root'), 'beta/');
  assert.equal(E.mini.prompt, 'Find file in beta/: ');
  assert.deepEqual(Ed.miniCandidates(), ['beta/last.txt']);
  await key('RET');
  assert.equal(E.current.file, '/w/beta/last.txt');
  assert.equal(E.current.text, 'Last file\n');
  await setImmediate();
  assert.match(screen.text, /^Brain agenda unavailable\.$/m);
  assert.doesNotMatch(screen.text, /Today's Brain agenda|Next Brain tasks/);
  L.set('project-root', false);
});

test('SPC p p lists the projects of the recent files but the current one, the latest first', async () => {
  show(['/w/beta/last.txt', '/w/alpha/deep/first.txt', '/w/alpha/older.txt']);
  const listed = async () => {
    Ed.feedKey('<cmd:project-switch-project>'); await Ed.whenIdle();
    const names = Ed.miniCandidates();
    await key('C-g');
    return names;
  };
  assert.deepEqual(await listed(), ['beta/', 'alpha/', '/']);
  await Ed.visit('alpha/older.txt');
  assert.deepEqual(await listed(), ['beta/', '/']);
  L.set('project-root', 'beta/');
  try { assert.deepEqual(await listed(), ['alpha/', '/']); }
  finally { L.set('project-root', false); }
});

test('an empty available agenda is distinct from an unavailable Brain', async () => {
  agenda = Promise.resolve(json({ from: HOST_DATE, days: 1, dated: [], overdue: [], next: [] }));
  const screen = show([]);
  assert.match(screen.text, /Recent files\n  \(none yet\)/);
  assert.match(screen.text, /Recent projects\n  \(none yet\)/);
  await setImmediate();
  assert.match(screen.text, /Today's Brain agenda\n  \(nothing scheduled\)/);
  await key('q');
  assert.equal(E.current.name, '*scratch*');
});

test('startup respects user init opt-out and never replaces an already selected file', async () => {
  const from = calls.length;
  init = '(set! edwin-start-screen #f)';
  assert.equal(Ed.loadUserInit(), null);
  assert.equal(EdStartScreen.show(), false);
  assert.equal(E.current.name, '*scratch*');
  init = null;
  L.set('edwin-start-screen', true);
  const open = Ed.visit('beta/last.txt');
  assert.equal(EdStartScreen.show(), false);
  assert.equal(E.current, open);
  await setImmediate();
  assert.equal(calls.length, from, 'a skipped start screen does not query Brain');
});

test('recent projects open their own tabs and reuse a project tab without reopening the picker', async () => {
  L.set('project-switch-use-tabs', true);
  const screen = show(['/w/alpha/deep/first.txt', '/w/beta/last.txt']);
  const start = E.sel;
  await key('4');
  assert.notEqual(E.sel, start);
  assert.equal(E.mini.prompt, 'Find file in beta/: ');
  await key('RET');
  assert.equal(E.current.file, '/w/beta/last.txt');
  const project = E.sel;
  L.call('tab-first', []);
  assert.equal(E.current, screen);
  await key('4');
  assert.equal(E.sel, project);
  assert.equal(E.current.file, '/w/beta/last.txt');
  assert.equal(E.mini, null);
});

test('project rows use the working directory repository and are interactive', async () => {
  const files = Ed.host.files, original = files.tree;
  files.tree = {
    entry: (name: string) => name === '/w/.git' ? { kind: 'dir' } : null,
    names: () => [],
  };
  L.set('project-root', false);
  try {
    const screen = show([]);
    assert.match(screen.text, /Project: \/w\n  Find project file\n  Search project\n  Git status/);
    screen.pt = Ed.lineStartB(screen, screen.text.split('\n').indexOf('  Search project') + 1);
    await key('RET');
    assert.match(E.mini.prompt, /^Find regexp/);
    await key('C-g');
    screen.pt = Ed.lineStartB(screen, screen.text.split('\n').indexOf('  Find project file') + 1);
    await key('RET');
    assert.match(E.mini.prompt, /^Find file/);
    await key('C-g');
  } finally {
    files.tree = original;
  }
});

test('Scheme sections can move Brain above a custom command without moving point off that command', async () => {
  const original = L.get('edwin-start-screen-sections'), pending = Promise.withResolvers<ProgramResult>();
  agenda = pending.promise;
  L.evalText(`(set! edwin-start-screen-sections '(brain ("Workspace" ("Scratch" edwin-start-screen-scratch)) keys))`);
  try {
    const screen = show([]);
    assert.match(screen.text, /Brain agenda unavailable\.\n\nWorkspace\n  Scratch\n\nKeys/);
    assert.doesNotMatch(screen.text, /Recent files/);
    pending.resolve(json({ from: HOST_DATE, dated: [], next: [NEXT] }));
    await setImmediate();
    assert.match(screen.text, /Next Brain tasks\n  1\. Prepare tomorrow\n\nWorkspace/);
    await key('RET');
    assert.equal(E.current.name, '*scratch*');
  } finally {
    L.set('edwin-start-screen-sections', original);
  }
});

test('Getting started in Keys opens the former scratch guide as read-only help', async () => {
  agenda = Promise.resolve(missing);
  const screen = show([]);
  await setImmediate();
  assert.match(screen.text, /^Keys\n(?:  [^\n]+\n)*  Getting started\b/m);
  const row = screen.text.split('\n').findIndex((line: string) => /^  Getting started\b/.test(line));
  screen.pt = Ed.lineStartB(screen, row + 1);
  await key('RET');
  const help = E.current;
  assert.equal(help.readOnly, true);
  assert.match(help.text, /^Edwin: a small Emacs in the browser, scripted in Scheme, driven by Vim keys\.$/m);
  assert.match(help.text, /^\(\+ 1 2 3\)$/m);
  assert.match(help.text, /^\(define-command \(shout count\)$/m);
  assert.match(help.text, /^\(evil-define-key 'normal 'global "SPC s" 'shout\)$/m);
});
