// The real editor and second-brain client, with an in-memory filesystem and no external program.
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { createHost, loadEdwin } from './headless.mts';
import type { Edwin } from './headless.mts';
import { FakeBrain } from './fake-brain.mts';

interface ProgramResult { status: 'exited' | 'missing'; code?: number; stdout: string; stderr: string }
const said = (answer: unknown): ProgramResult => ({ status: 'exited', code: 0, stdout: JSON.stringify(answer), stderr: '' });
const missing: ProgramResult = { status: 'missing', stdout: '', stderr: '' };
const calls: { program: string; args: string[]; input: string | null; timeout: number }[] = [];
let agenda: Promise<ProgramResult> = Promise.resolve(missing), init: string | null = null;
const HOST_DATE = '2026-11-10';
const FIND = '/v1/find?', service = new FakeBrain();
const TASK = '00000000-0000-4000-8000-000000000001';
service.request('POST', '/v1/save', { id: TASK, body: { title: 'Pay the invoice', tags: ['issue'], text: 'Due today.\n', state: 'todo', due: HOST_DATE } });
service.request('POST', '/v1/save', { body: { title: 'Prepare tomorrow', tags: ['issue'], state: 'next' } });
service.request('POST', '/v1/save', { body: { title: 'Forgotten', tags: ['issue'], state: 'todo', due: '2026-11-01' } });
const tasks = () => said(service.request('GET', FIND + 'tag=issue&full=1&limit=1000')), none = said({ code: 200, answer: { found: [] } });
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
    assert.deepEqual(args.slice(0, 2), ['request', 'GET']);
    return args[2].startsWith(FIND) ? agenda : said(service.request('GET', args[2]));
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

test('saved visits render immediately without a directory scan; Enter and digits open files even while second-brain answers', async () => {
  const pending = Promise.withResolvers<ProgramResult>();
  agenda = pending.promise;
  const from = calls.length, previousScans = scans;
  const screen = show(['/w/deleted.txt', '/w/alpha/deep/first.txt', '/w/alpha/older.txt', '/w/beta/last.txt']);
  assert.equal(scans, previousScans);
  assert.equal(screen.readOnly, true);
  assert.equal(screen.modified, false);
  assert.match(screen.text, /Recent files\n  1\. alpha\/deep\/first\.txt\n  2\. alpha\/older\.txt\n  3\. beta\/last\.txt/);
  assert.match(screen.text, /Recent projects\n  4\. alpha\/\n  5\. beta\//);
  assert.doesNotMatch(screen.text, /deleted|unvisited|Today's second-brain/);
  assert.match(screen.text, /second-brain agenda unavailable\./);
  const point = screen.pt;
  await key('RET');
  assert.equal(E.current.file, '/w/alpha/deep/first.txt');
  assert.equal(E.current.text, 'First file\n');
  Ed.setWindowBuffer(screen);
  await key('2');
  assert.equal(E.current.file, '/w/alpha/older.txt');
  assert.equal(E.current.text, 'Older file\n');

  pending.resolve(tasks());
  await setImmediate();
  assert.equal(E.current.file, '/w/alpha/older.txt', 'a late agenda must not steal focus');
  assert.equal(screen.pt, point);
  assert.match(screen.text, /Today's second-brain agenda\n  6\. Pay the invoice/);
  assert.match(screen.text, /Next second-brain tasks\n  7\. Prepare tomorrow/);
  assert.equal(screen.text.match(/Pay the invoice/g)?.length, 1);
  assert.doesNotMatch(screen.text, /Forgotten/, 'what is overdue is for the agenda');
  assert.equal(calls.length, from + 1); assert.deepEqual([calls[from].program, calls[from].input, calls[from].timeout], ['second-brain', null, 1000]);
  Ed.setWindowBuffer(screen);
  await key('6');
  assert.equal(E.current.brainNote.id, TASK);
  assert.match(E.current.text, /\ntitle: Pay the invoice\n[\s\S]*Due today\./);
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
  assert.match(screen.text, /^second-brain agenda unavailable\.$/m);
  assert.doesNotMatch(screen.text, /Today's second-brain agenda|Next second-brain tasks/);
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

test('an empty available agenda is distinct from an unavailable second-brain', async () => {
  agenda = Promise.resolve(none);
  const screen = show([]);
  assert.match(screen.text, /Recent files\n  \(none yet\)/);
  assert.match(screen.text, /Recent projects\n  \(none yet\)/);
  await setImmediate();
  assert.match(screen.text, /Today's second-brain agenda\n  \(nothing scheduled\)/);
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
  assert.equal(calls.length, from, 'a skipped start screen does not query second-brain');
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

test('Scheme sections can move second-brain above a custom command without moving point off that command', async () => {
  const original = L.get('edwin-start-screen-sections'), pending = Promise.withResolvers<ProgramResult>();
  agenda = pending.promise;
  L.evalText(`(set! edwin-start-screen-sections '(brain ("Workspace" ("Scratch" edwin-start-screen-scratch)) keys))`);
  try {
    const screen = show([]);
    assert.match(screen.text, /second-brain agenda unavailable\.\n\nWorkspace\n  Scratch\n\nKeys/);
    assert.doesNotMatch(screen.text, /Recent files/);
    pending.resolve(tasks());
    await setImmediate();
    assert.match(screen.text, /Next second-brain tasks\n  2\. Prepare tomorrow\n\nWorkspace/);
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
