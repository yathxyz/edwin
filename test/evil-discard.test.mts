import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, L, ev, files, command } = await excerptFixture({ checkedFiles: true });
ev('(global-auto-revert-mode 0)');
let visit = 0;
ev(`(define-command (test-synthetic-ex) (interactive) (evil-ex-execute "q!"))
    (set-command-cooperative! 'test-synthetic-ex)`);
function dirty() {
  const file = files.resolve(`discard-${++visit}.txt`);
  writeFileSync(file, 'original\n');
  const b = L.call('find-file', [file]); Ed.setWindowBuffer(b); ev('(evil-normal-state)');
  Ed.insertText(b, 'draft ');
  return b;
}
function browserDraft(b: ReturnType<typeof dirty>) {
  assert.ok(Ed.bufferLive(b), E.echo);
  assert.equal(b.text, 'draft original\n');
  assert.equal(readFileSync(b.file, 'utf8'), 'original\n');
}

test('hiding the modified flag does not authorize an unnamed draft to be discarded by Scheme', t => {
  const draft = Ed.getBufferCreate('unnamed process draft'), before = Ed.hooks.killEmacs;
  Ed.setWindowBuffer(draft); Ed.insertText(draft, 'only copy');
  const exits: number[] = [];
  Ed.hooks.killEmacs = (code: number) => exits.push(code);
  t.after(() => { Ed.hooks.killEmacs = before; Ed.markSaved(draft); });
  ev('(set-buffer-modified-p #f)');
  assert.throws(() => ev('(kill-emacs 17)'), /unnamed process draft: unsaved changes/);
  assert.equal(draft.text, 'only copy'); assert.deepEqual(exits, []);
});

for (const keys of [': q ! RET', 'Z Q']) {
  test(`browser ${keys} closes a dirty file without saving it`, async () => {
    const b = dirty(); await ed.keys(keys);
    assert.equal(Ed.bufferLive(b), false, E.echo);
    assert.equal(readFileSync(b.file, 'utf8'), 'original\n');
  });
  test(`terminal ${keys} exits without saving`, async t => {
    const b = dirty(), exits: number[] = [];
    const frame = Ed.makeFrame(null, { backend: { tty: true, size: () => ({ cols: 80, rows: 24 }), draw() {} }, buffer: b });
    const before = Ed.hooks.killEmacs;
    Ed.hooks.killEmacs = (code: number) => exits.push(code);
    t.after(() => { Ed.hooks.killEmacs = before; frame.destroy(); });
    for (const key of keys.split(' ')) Ed.display.input(frame, { type: 'key', key });
    await Ed.whenIdle();
    assert.deepEqual(exits, [0], E.echo);
    assert.equal(readFileSync(b.file, 'utf8'), 'original\n');
  });
}

const replays: [string, () => unknown][] = [
  ['direct quit', () => ev('(evil-quit #t)')],
  ['direct ZQ command', () => ev('(evil-quit-without-saving)')],
  ['synthetic ex', () => command('test-synthetic-ex')],
  ['direct process exit', () => ev('(kill-emacs 17)')],
  ['Scheme-injected ZQ', () => ev('(unread-editor-key! "Q" #t) (unread-editor-key! "Z" #t)')],
  ['a real Z and an injected Q', async () => { await ed.keys('Z'); ev('(unread-editor-key! "Q" #t)'); }],
  ['an injected : with a real ex line', async () => { await command('evil-ex'); await ed.keys('q ! RET'); }],
  ['a real : accepting an injected ex line', async () => {
    await ed.keys(':'); ev('(unread-editor-key! "RET" #t) (unread-editor-key! "!" #t) (unread-editor-key! "q" #t)');
  }],
  ['a prompt button submitting a typed ex line', async () => {
    await ed.keys(': q !'); Ed.feedKey('RET', true); await Ed.whenIdle();
  }],
];

for (const [label, invoke] of replays) {
  test(`${label} cannot discard on either surface`, async t => {
    const b = dirty(), exits: number[] = [];
    const before = Ed.hooks.killEmacs;
    t.after(() => { Ed.hooks.killEmacs = before; });
    for (const terminal of [false, true]) {
      Ed.hooks.killEmacs = terminal ? (code: number) => exits.push(code) : undefined;
      try { await invoke(); } catch (e) { assert.match(String(e), /physical|unsaved changes/i); }
      await Ed.whenIdle(); browserDraft(b); assert.deepEqual(exits, [], E.echo);
    }
  });
}

test('a physical return does not authorize recalled ex history', async t => {
  const b = dirty(), exits: number[] = [];
  const before = Ed.hooks.killEmacs;
  Ed.hooks.killEmacs = (code: number) => exits.push(code);
  t.after(() => { Ed.hooks.killEmacs = before; });
  await ed.keys(': q ! RET'); assert.deepEqual(exits.splice(0), [0], E.echo);
  await ed.keys(': M-p'); assert.equal(E.minibuf.text, 'q!');
  await ed.keys('RET'); assert.deepEqual(exits, [], E.echo);
});

test('playing a recorded ZQ does not authorize terminal exit', async t => {
  const b = dirty(), exits: number[] = [];
  const before = Ed.hooks.killEmacs;
  Ed.hooks.killEmacs = (code: number) => exits.push(code);
  t.after(() => { Ed.hooks.killEmacs = before; });
  await ed.keys('q a Z Q q'); assert.deepEqual(exits.splice(0), [0], E.echo);
  await ed.keys('@ a'); assert.deepEqual(exits, [], E.echo); browserDraft(b);
});

test('a newer revision cannot be discarded by an earlier : or Z', async t => {
  const b = dirty(), exits: number[] = [];
  const before = Ed.hooks.killEmacs;
  Ed.hooks.killEmacs = (code: number) => exits.push(code);
  t.after(() => { Ed.hooks.killEmacs = before; });
  for (const [first, rest] of [[':', 'q ! RET'], ['Z', 'Q']]) {
    await ed.keys(first);
    Ed.insertText(b, 'changed');
    await ed.keys(rest);
    assert.ok(Ed.bufferLive(b)); assert.deepEqual(exits.splice(0), [], E.echo);
  }
});

test('native discard cannot cover unsaved changes that arrived in a hidden buffer', async t => {
  const b = dirty(), exits: number[] = [];
  const background = Ed.getBufferCreate('background discard draft');
  const before = Ed.hooks.killEmacs;
  Ed.hooks.killEmacs = (code: number) => exits.push(code);
  t.after(() => { Ed.hooks.killEmacs = before; });
  await ed.keys('Z');
  Ed.insertText(background, 'a new draft');
  await ed.keys('Q');
  assert.deepEqual(exits, [], E.echo);
  assert.equal(background.text, 'a new draft');
  browserDraft(b);
  await ed.keys('Z Q');
  assert.deepEqual(exits, [0], E.echo);
});

test('a later native shutdown check still rejects edits arriving after the chord', async t => {
  const b = dirty(), exits: number[] = [];
  const background = Ed.getBufferCreate('draft during native shutdown');
  const ready = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>(), checked = Promise.withResolvers<void>();
  const before = Ed.hooks.killEmacs;
  Ed.hooks.killEmacs = async (code: number, check?: () => void) => {
    ready.resolve();
    await finish.promise;
    try { check?.(); exits.push(code); }
    finally { checked.resolve(); }
  };
  t.after(() => { Ed.hooks.killEmacs = before; });
  const quitting = ed.keys('Z Q');
  await ready.promise;
  Ed.insertText(background, 'a draft during shutdown');
  finish.resolve();
  await Promise.all([quitting, checked.promise]);
  assert.deepEqual(exits, [], E.echo);
  assert.equal(background.text, 'a draft during shutdown');
  browserDraft(b);
});

test('a same-name replacement in a pre-command hook cannot inherit discard', async t => {
  const b = dirty(), label = b.name, replacement = dirty();
  Ed.setWindowBuffer(b);
  const previous = Ed.hooks.preCommand;
  t.after(() => { Ed.hooks.preCommand = previous; });
  Ed.hooks.preCommand = (def: unknown, buffer: unknown) => {
    previous?.(def, buffer);
    if (def === L.intern('evil-quit-without-saving')) {
      L.call('rename-buffer', [`${label}-original`, b]);
      L.call('rename-buffer', [label, replacement]);
      Ed.setWindowBuffer(replacement);
    }
  };
  await ed.keys('Z Q');
  assert.equal(E.current, replacement);
  assert.equal(replacement.name, label);
  browserDraft(b); browserDraft(replacement);
});

test('force closes only the split, while a last-window browser scratch stays open', async () => {
  const b = dirty();
  await ed.keys('C-w s Z Q');
  assert.equal(Ed.windowList().length, 1); browserDraft(b);
  const scratch = Ed.getBufferCreate('*scratch*');
  Ed.setWindowBuffer(scratch); ev('(evil-normal-state)');
  await ed.keys(': q ! RET');
  assert.equal(E.current, scratch); assert.match(E.echo, /close the tab/);
});
