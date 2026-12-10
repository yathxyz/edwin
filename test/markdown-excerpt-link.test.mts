import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, L, ev, command, openNote, groups } = await excerptFixture();
const label = 'λ[part]\\😀!',
  body = `keep\n${label} stays\nother line\ntail`,
  note = `before\n> ~~~scheme\n> ${body.replaceAll('\n', '\n> ')}\n> ~~~\nafter\n`;
const file = 'z link (sample).md';
const link = '[λ\\[part\\]\\\\😀!](z%20link%20%28sample%29.md)';
afterEach(async () => { if (E.mini) await ed.keys('C-g'); });

for (const inline of [false, true]) {
  const surface = inline ? 'inline' : 'excerpt';
  test(`${surface}: insert a saved file link from the selection with one source undo step`, async t => {
    const { source, main, view, pane } = await openNote(note, note.indexOf(label));
    // The test fixture visits notes on disk; link candidates use the actual in-memory saved-file store.
    const files = Ed.host.files;
    Ed.host.files = null;
    Ed.Store.set(file, 'saved destination');
    t.after(() => { Ed.Store.del(file); Ed.host.files = files; });
    const origin = inline ? main : pane;
    Ed.selectWindow(origin);
    const buffer = origin.buffer, at = buffer.text.indexOf(label);
    if (inline) {
      const policy = L.get('fence-editing-commands');
      // Test a command selected for the logical body without changing the container's map.
      ev(`(let ((old fence-editing-commands))
             (set! fence-editing-commands (lambda () (cons 'markdown-insert-link (old)))))`);
      t.after(() => L.set('fence-editing-commands', policy));
    } else {
      ev(`(narrow-to-region ${at + 1} ${body.indexOf('tail') + 1})`);
    }
    const sibling = inline ? pane : Ed.splitWindow(pane, 'below');
    sibling.pt = view.text.indexOf('other line');
    const history = groups(source);

    async function promptFromSelection() {
      buffer.pt = at;
      if (inline) {
        ev('(evil-normal-state)');
        await ed.keys('v');
        buffer.pt = at + label.length - 1;
      } else {
        ev('(evil-emacs-state)');
        L.call('set-mark', [at + label.length + 1]);
      }
      await command('markdown-insert-link');
      assert.equal(E.mini?.prompt, 'Link: ');
      await ed.keys('z');
      assert.equal(Ed.miniCandidates()[E.mini.index], file);
      await ed.keys('RET');
      assert.equal(E.mini?.prompt, 'Description: ');
      assert.equal(E.minibuf.text, label);
      assert.equal(source.text, note);
    }

    await promptFromSelection();
    source.readOnly = true;
    await ed.keys('RET');
    assert.match(E.echo, /read.only/i);
    assert.equal(source.text, note);
    assert.equal(groups(source), history);
    source.readOnly = false;

    await promptFromSelection();
    await ed.keys('RET');
    assert.equal(source.text, note.replace(label, link), E.echo);
    assert.equal(view.text, body.replace(label, link));
    assert.equal(buffer.pt, at + link.length);
    assert.equal(buffer.markActive, false);
    if (inline) assert.equal(buffer.evilState, 'normal');
    assert.equal(E.sel, origin);
    assert.equal(sibling.buffer, view);
    assert.equal(view.text.slice(sibling.pt, sibling.pt + 'other line'.length), 'other line');
    assert.equal(groups(source), history + 1);
    await command('undo');
    assert.equal(source.text, note);
    assert.equal(view.text, body);
  });
}

test('Markdown link prompts can be quit independently and keep accepted targets in completion history', async () => {
  const { source, main } = await openNote(note, note.indexOf(label));
  Ed.selectWindow(main);
  ev('(evil-emacs-state)');
  source.pt = 0;
  const target = 'https://links.example/unique(a)';

  await ed.keys('C-c C-l');
  assert.equal(E.mini?.prompt, 'Link: ');
  await ed.keys('C-g');
  assert.equal(source.text, note);

  await ed.keys('C-c C-l');
  await ed.type(target + '\n');
  assert.equal(E.mini?.prompt, 'Description: ');
  await ed.keys('C-g');
  assert.equal(source.text, note);

  await ed.keys('C-c C-l');
  assert.ok(Ed.miniCandidates().includes(target));
  await ed.keys('M-p');
  assert.equal(E.minibuf.text, target);
  await ed.keys('RET');
  assert.equal(E.minibuf.text, '');
  await ed.keys('RET');
  assert.equal(source.text, `[${target}](https://links.example/unique%28a%29)` + note);
});

test('a fence link waiting for its description cannot edit a changed source', async () => {
  const { source, view } = await openNote(note, note.indexOf(label));
  view.pt = view.text.indexOf(label);
  await command('markdown-insert-link');
  await ed.type('a-new-target\n');
  assert.equal(E.mini?.prompt, 'Description: ');
  Ed.replaceText(source, 0, 'before'.length, 'changed');
  await ed.type('a new label\n');
  assert.equal(source.text, note.replace('before', 'changed'));
  assert.match(E.echo, /cancel|changed/i);
});

test('an editor-I/O caller can read link arguments and a direct caller can bypass the prompts', async () => {
  const { source, main } = await openNote(note, note.indexOf(label));
  Ed.selectWindow(main);
  ev('(evil-emacs-state)');
  source.pt = 0;
  ev(`(define-command (test-link-through-editor-io)
         (interactive)
         (call-with-editor-io call-interactively 'markdown-insert-link))
       (set-command-cooperative! 'test-link-through-editor-io)`);
  await command('test-link-through-editor-io');
  assert.equal(E.mini?.prompt, 'Link: ');
  await ed.type('async.md\n');
  await ed.type('async label\n');
  const inserted = '[async label](async.md)';
  assert.equal(source.text, inserted + note);
  assert.equal(source.pt, inserted.length);

  assert.equal(L.call('markdown-insert-link', ['dir/λ\t(a).md', '', 1, inserted.length + 1]), false);
  const replaced = '[dir/λ\t(a).md](dir/λ%09%28a%29.md)';
  assert.equal(source.text, replaced + note);
  assert.equal(source.pt, replaced.length);
  assert.equal(L.call('markdown-insert-link', ['end.md', false]), false);
  assert.equal(source.text, replaced + '[end.md](end.md)' + note);
  assert.equal(E.mini, null);
});
