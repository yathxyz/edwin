import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';
import { fakeProc } from './fake-proc.mts';

const { ed, Ed, E, L, ev, command, paste, openNote, groups } = await excerptFixture();
const prefix = 'before\n```text\n', suffix = '\n```\nafter';
const note = (body: string) => openNote(prefix + body + suffix, prefix.length);
const bothSaveHooks = (op: 'add' | 'remove', fn: string) =>
  ev(`(${op}-hook! 'before-save-hook ${fn}) (${op}-hook! 'after-save-hook ${fn})`);

ev(`(define excerpt-save-condition #f)
    (define excerpt-save-hooks-ran 0)
    (define (excerpt-count-save-hook) (set! excerpt-save-hooks-ran (+ excerpt-save-hooks-ran 1)))
    (define-command (excerpt-insert-then-save) (interactive) (insert "!") (save-buffer))
    (define-command (excerpt-insert-then-catch-save) (interactive)
      (insert "!") (set! excerpt-save-condition (guard (e (else (error-message e))) (save-buffer) #f)))
    (define-command (excerpt-insert-then-save-interactively) (interactive)
      (insert "!") (call-interactively 'save-buffer))`);

for (const name of ['excerpt-insert-then-save', 'excerpt-insert-then-catch-save']) {
  test(`${name}: a clean owner's save cannot run inside a draft`, async () => {
    const { file, source, view } = await note('body');
    const text = source.text, count = groups(source), point = view.pt;
    assert.equal(source.modified, false);
    ev('(set! excerpt-save-condition #f) (set! excerpt-save-hooks-ran 0)');
    bothSaveHooks('add', 'excerpt-count-save-hook');
    try { await command(name); } finally { bothSaveHooks('remove', 'excerpt-count-save-hook'); }
    assert.equal(view.text, 'body', 'none of the draft was applied');
    assert.equal(view.pt, point);
    assert.equal(source.text, text);
    assert.equal(source.modified, false);
    assert.equal(groups(source), count);
    assert.equal(readFileSync(file, 'utf8'), text);
    assert.equal(ev('excerpt-save-hooks-ran'), 0);
    if (name.endsWith('catch-save')) assert.match(ev('excerpt-save-condition'), /sav/i);
    else assert.match(E.echo, /sav/i);
  });
}

test('interactive save cannot launch the source formatter from inside a draft', async () => {
  const { file, source, main, pane, view } = await note('body');
  const disk = source.text;
  const proc = fakeProc(), previous = Ed.host.proc;
  const program = `process.stdout.write(require('node:fs').readFileSync(0, 'utf8').replace('before', 'BEFORE'));`;
  const started = () => proc.calls.filter(call => call.argv[2] === program).length;
  Ed.host.proc = proc;
  Ed.host.storage.set(`project-trust:${Ed.host.files.cwd}`, 'yes');
  Ed.selectWindow(main);
  ev(`(define-formatter '${source.mode} '(${JSON.stringify(process.execPath)} "-e" ${JSON.stringify(program)}))
      (format-on-save-mode 1)`);
  Ed.selectWindow(pane);
  try {
    await paste('dirty ');
    const dirty = source.text, count = groups(source);
    await command('excerpt-insert-then-save-interactively');
    assert.equal(started(), 0, 'the formatter must not start');
    assert.equal(view.text, 'dirty body');
    assert.equal(source.text, dirty);
    assert.equal(groups(source), count);
    assert.equal(readFileSync(file, 'utf8'), disk);
    source.readOnly = true;
    await ed.keys('C-x C-s');
    assert.equal(started(), 0, 'a read-only owner must not be formatted');
    assert.equal(readFileSync(file, 'utf8'), disk);
    assert.match(E.echo, /read.only/i);
    source.readOnly = false;
    await ed.keys('C-x C-s');
    assert.equal(started(), 1, 'a standalone save from the view still formats the owner');
    assert.equal(readFileSync(file, 'utf8'), dirty.replace('before', 'BEFORE'));
  } finally {
    source.readOnly = false;
    Ed.host.proc = previous;
    ev(`(define-formatter '${source.mode} #f)`);
  }
});

test('saving through a view refuses a dirty read-only owner before hooks or final LF', async () => {
  const { file, source, main } = await note('body');
  const disk = source.text;
  await paste('dirty ');
  const dirty = source.text, count = groups(source);
  ev(`(set! require-final-newline #t)
      (set! excerpt-save-hooks-ran 0)
      (define (excerpt-mutating-save-hook)
        (excerpt-count-save-hook)
        (parameterize ((inhibit-read-only #t)) (goto-char (point-min)) (insert "hook ran\n")))
      (add-hook! 'before-save-hook excerpt-mutating-save-hook)`);
  source.readOnly = true;
  try {
    try { await ed.keys('C-x C-s'); }
    finally { ev(`(remove-hook! 'before-save-hook excerpt-mutating-save-hook)`); }
    assert.equal(source.text, dirty, 'neither hook text nor a final newline may be added');
    assert.equal(readFileSync(file, 'utf8'), disk);
    assert.equal(source.modified, true);
    assert.equal(groups(source), count);
    assert.equal(ev('excerpt-save-hooks-ran'), 0);
    assert.match(E.echo, /read.only/i);
    source.readOnly = false;
    Ed.selectWindow(main);
    await ed.keys('C-x C-s');
    assert.equal(source.text, dirty + '\n', 'a writable source still gets its final newline');
    assert.equal(readFileSync(file, 'utf8'), dirty + '\n');
  } finally { source.readOnly = false; ev('(set! require-final-newline #f)'); }
});

for (const direct of [true, false]) {
  test(`save ${direct ? 'directly' : 'from the excerpt'} rechecks writability after before-save-hook`, async () => {
    const { file, source, main } = await note('body');
    const disk = source.text;
    await paste('dirty ');
    const dirty = source.text, count = groups(source);
    if (direct) Ed.selectWindow(main);
    // A direct save must check the actual LF edit; an excerpt should refuse the whole save.
    ev(`(set! require-final-newline ${direct ? '#t' : '#f'})
        (define (excerpt-make-save-buffer-read-only) (read-only-mode 1))
        (add-hook! 'before-save-hook excerpt-make-save-buffer-read-only)`);
    try {
      await ed.keys('C-x C-s');
      assert.equal(source.text, dirty);
      assert.equal(readFileSync(file, 'utf8'), disk);
      assert.equal(source.modified, true);
      assert.equal(groups(source), count);
      assert.match(E.echo, /read.only/i);
    } finally {
      source.readOnly = false;
      ev(`(set! require-final-newline #f) (remove-hook! 'before-save-hook excerpt-make-save-buffer-read-only)`);
    }
  });
}

test('excerpt auto-fill joins the self-insert history group before post-command observers', async () => {
  const { source, view } = await note('alpha beta');
  const count = groups(source), prior = Ed.hooks.postCommand;
  const observer = L.toFn(ev(`(lambda () (insert "not part of the command"))`));
  let observed = '', refused = false;
  view.pt = view.rope.length;
  ev('(auto-fill-mode 1) (set! fill-column 10)');
  Ed.hooks.postCommand = (def: unknown, b: unknown, failed: boolean) => {
    prior?.(def, b, failed);
    if (b !== view) return;
    observed = source.text;
    try { L.callProc(observer, []); } catch { refused = true; }
  };
  try { await ed.type(' '); } finally { Ed.hooks.postCommand = prior; ev('(set! fill-column 70)'); }
  const wrapped = 'alpha\nbeta ';
  assert.equal(view.text, wrapped);
  assert.equal(observed, prefix + wrapped + suffix);
  assert.equal(refused, true, 'the ordinary post-command observer must not join the draft');
  assert.equal(groups(source), count + 1);
  await command('undo');
  assert.equal(view.text, 'alpha beta');
  await command('undo-redo');
  assert.equal(view.text, wrapped);
});

test('auto-fill that would introduce a fence closer also rolls back the typed space', async () => {
  const body = 'word ```';
  const { source, view } = await note(body);
  const count = groups(source);
  view.pt = body.length;
  ev('(auto-fill-mode 1) (set! fill-column 8)');
  try { await ed.type(' '); } finally { ev('(set! fill-column 70)'); }
  assert.equal(view.text, body);
  assert.equal(source.text, prefix + body + suffix);
  assert.equal(view.pt, body.length);
  assert.equal(groups(source), count);
  assert.match(E.echo, /fence/i);
});

test('auto-fill still wraps an ordinary buffer typed in Emacs state', async () => {
  const { source, main } = await note('body');
  Ed.selectWindow(main);
  source.pt = source.text.indexOf('\n');
  ev('(auto-fill-mode 1) (set! fill-column 10)');
  try { await ed.type(' alpha '); } finally { ev('(set! fill-column 70)'); }
  assert.equal(source.text, 'before\nalpha ' + prefix.slice('before'.length) + 'body' + suffix);
});
