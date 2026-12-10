import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { Ed, E, L, ev, command, paste, openNote, groups } = await excerptFixture();
const open = (eol: string) => 'prose' + eol + '```js' + eol;
const close = '```';

for (const [label, eol] of [['LF', '\n'], ['CRLF', '\r\n']]) {
  for (const replay of ['undo', 'undo-redo']) {
    test(`${label}: a newly opened excerpt cannot ${replay === 'undo' ? 'undo' : 'redo'} a source-created separator`, async () => {
      const prefix = open(eol), adjacent = prefix + close;
      const { source, main, view } = await openNote(adjacent, prefix.indexOf('```'));
      L.call('kill-buffer', [view]);
      Ed.selectWindow(main);
      source.pt = prefix.length;
      // For redo, an insertion at the excerpt's empty point-max looks like an ordinary body edit.
      const added = replay === 'undo' ? eol : 'parent' + eol;
      await paste(added);
      const separated = prefix + added + close;
      assert.equal(source.text, separated);
      if (replay === 'undo-redo') await command('undo');
      const before = replay === 'undo' ? separated : adjacent;
      assert.equal(source.text, before);
      source.pt = prefix.indexOf('```');
      await command('markdown-edit-code-body');
      assert.notEqual(E.current, source, E.echo);
      assert.equal(E.current.text, '');
      await command(replay);
      assert.equal(source.text, before, 'a structural change belongs to source history');
      assert.match(E.echo, /excerpt-visit-source/);
      Ed.selectWindow(main);
      await command(replay);
      assert.equal(source.text, replay === 'undo' ? adjacent : separated, 'the refused group remains available in the source');
    });
  }

  test(`${label}: excerpt undo and redo can replay its own materialization`, async () => {
    const prefix = open(eol), adjacent = prefix + close;
    const { source, view } = await openNote(adjacent, prefix.indexOf('```'));
    const count = groups(source);
    await paste('first');
    assert.equal(source.text, prefix + 'first' + eol + close);
    assert.equal(groups(source), count + 1);
    await command('undo');
    assert.equal(source.text, adjacent);
    assert.equal(view.text, '');
    await command('undo-redo');
    assert.equal(source.text, prefix + 'first' + eol + close);
    assert.equal(view.text, 'first');
  });
}

ev(`(define history-test-after #f)
    (define (history-test-insert beg end old-len)
      (let ((action history-test-after))
        (when action
          (set! history-test-after #f)
          (save-excursion
            (goto-char end) (insert (if (eq? action 'separator) "\\n" "!"))
            (when (eq? action 'body-and-prose) (goto-char (point-min)) (insert "!"))))))`);
const installHook = (source: typeof E.current) => {
  const inSource = (body: string) => L.call('%with-current-buffer', [source, ev(`(lambda () ${body})`)]);
  inSource("(make-local-variable 'after-change-functions) (add-hook! 'after-change-functions history-test-insert)");
  return () => inSource("(remove-hook! 'after-change-functions history-test-insert) (set! history-test-after #f)");
};
const prefix = open('\n'), suffix = '\n' + close, note = prefix + 'abc' + suffix;

test('a source after-change hook edits body and prose in the same source group as the excerpt command', async t => {
  const { source, view, main, pane } = await openNote(note, prefix.length);
  Ed.selectWindow(main); source.pt = 0;
  await paste('prior ');
  const before = 'prior ' + note, priorCount = groups(source);
  assert.equal(source.text, before);
  Ed.selectWindow(pane); view.pt = 0;
  t.after(installHook(source));
  ev("(set! history-test-after 'body-and-prose)");
  await paste('X');
  const changed = '!prior ' + prefix + 'X!abc' + suffix;
  assert.equal(source.text, changed);
  assert.equal(view.text, 'X!abc');
  await command('undo');
  assert.equal(source.text, changed);
  assert.match(E.echo, /outside the accessible fence body.*excerpt-visit-source/);
  assert.equal(groups(source), priorCount + 1, 'none of the prior source history was lost');
  Ed.selectWindow(main);
  await command('undo');
  assert.equal(source.text, before, 'one source undo removes both hook edits and the draft');
  Ed.selectWindow(pane);
  await command('undo-redo');
  assert.equal(source.text, before, 'the view also refuses redo of the whole group');
  assert.match(E.echo, /outside the accessible fence body.*excerpt-visit-source/);
  Ed.selectWindow(main);
  await command('undo-redo');
  assert.equal(source.text, changed, 'source redo includes the actual hook edits');
  await command('undo');
  await command('undo');
  assert.equal(source.text, note, 'the preceding source edit is still undoable');
});

test('only the materializing operation may replay a separator in a mixed group', async t => {
  const adjacent = prefix + close;
  const { source, view, main, pane } = await openNote(adjacent, prefix.indexOf('```'));
  t.after(installHook(source));
  ev("(set! history-test-after 'separator)");
  await paste('first');
  const changed = prefix + 'first\n\n' + close;
  assert.equal(source.text, changed);
  assert.equal(view.text, 'first\n');
  await command('undo');
  assert.equal(source.text, changed);
  assert.match(E.echo, /outside the accessible fence body.*excerpt-visit-source/);
  Ed.selectWindow(main);
  await command('undo');
  assert.equal(source.text, adjacent);
  Ed.selectWindow(pane);
  await command('undo-redo');
  assert.equal(source.text, adjacent);
  assert.match(E.echo, /outside the accessible fence body.*excerpt-visit-source/);
  Ed.selectWindow(main);
  await command('undo-redo');
  assert.equal(source.text, changed);
});

for (const where of ['source', 'excerpt']) {
  test(`a source after-change hook editing during ${where} undo does not erase prior history`, async t => {
    const { source, view, main } = await openNote(note, prefix.length);
    const pane = E.sel;
    Ed.selectWindow(main); source.pt = 0;
    await paste('prior ');
    Ed.selectWindow(pane); view.pt = 0;
    await paste('X');
    const count = groups(source);
    if (where === 'source') Ed.selectWindow(main);
    t.after(installHook(source));
    ev("(set! history-test-after 'body)");
    await command('undo');
    const changed = 'prior ' + prefix + '!abc' + suffix;
    assert.equal(source.text, changed, E.echo);
    assert.equal(groups(source), count + 1, 'the hook edit branches from the replay destination');
    Ed.selectWindow(main);
    await command('undo');
    assert.equal(source.text, 'prior ' + note, 'undo the hook edit without undoing an older group');
    await command('undo');
    assert.equal(source.text, note, 'the prior source edit is still present in history');
  });
}

test('whole-row paste keeps before markers at logical BOL in both views of the same fence', async () => {
  const opener = '> ~~~python\n', closer = '\n> ~~~\n';
  const note = opener + ' >abc' + closer;
  const { source, view } = await openNote(note, opener.length);
  const sibling = Ed.makeFenceExcerpt(source, opener.length, 'Sibling of quoted body');
  const before = [view.marker(0, 'before'), sibling.marker(0, 'before')];
  const after = [view.marker(0, 'after'), sibling.marker(0, 'after')];
  await paste('X\n');
  assert.equal(source.text, opener + '> X\n >abc' + closer);
  assert.equal(view.text, 'X\nabc');
  assert.equal(sibling.text, view.text);
  assert.deepEqual(before.map(m => m.pos), [0, 0]);
  assert.deepEqual(after.map(m => m.pos), [2, 2]);
});

for (const surface of ['source', 'excerpt']) {
  test(`undo via the ${surface} restores displaced view markers without reattaching a released marker`, async () => {
    const note = prefix + 'abcdef' + suffix, changed = prefix + 'af' + suffix;
    const { source, view, main } = await openNote(note, prefix.length);
    const sibling = Ed.makeFenceExcerpt(source, prefix.length, 'Sibling for marker history');
    const markers = [view.marker(3, 'before'), sibling.marker(3, 'before')];
    const detached = sibling.marker(3, 'before'), moved = sibling.marker(3, 'before');
    const reattached = sibling.marker(3, 'before');
    ev('(delete-region 2 6)');
    assert.equal(source.text, changed);
    assert.deepEqual(markers.map(m => [m.pos, !!m.dead]), [[1, true], [1, true]]);
    detached.release();
    moved.set(sibling, 0);
    reattached.release();
    reattached.set(sibling, 1);
    if (surface === 'source') Ed.selectWindow(main);
    await command('undo');
    assert.equal(source.text, note, E.echo);
    assert.deepEqual(markers.map(m => [m.pos, !!m.dead]), [[3, false], [3, false]]);
    assert.equal(detached.pos, null);
    assert.equal(moved.pos, 0);
    assert.equal(reattached.pos, 1);
    await command('undo-redo');
    assert.equal(source.text, changed, E.echo);
    assert.deepEqual(markers.map(m => [m.pos, !!m.dead]), [[1, true], [1, true]]);
    assert.equal(detached.pos, null);
    assert.equal(moved.pos, 0);
    assert.equal(reattached.pos, 1);
  });
}
