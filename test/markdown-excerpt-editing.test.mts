import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, ev, command, openNote, groups } = await excerptFixture();
const prefix = 'outside\n```scheme\n', body = '- untouched\n- group\n  - [ ] child\n- TODO entry\n- tail', suffix = '\n```\nafter\n';

for (const inline of [false, true]) {
  const surface = inline ? 'inline' : 'excerpt';
  test(`${surface}: Markdown task edits respect the accessible body and make one source undo step`, async () => {
    const note = prefix + body + suffix;
    const { source, main, view, pane } = await openNote(note, note.indexOf('[ ]'));
    const origin = inline ? main : pane;
    Ed.selectWindow(origin);
    ev('(evil-emacs-state)');
    const buffer = origin.buffer;
    if (inline) {
      // A language command selected for the logical body, not the Markdown note's container binding.
      ev(`(let ((old fence-editing-commands))
             (set! fence-editing-commands
               (lambda () (append '(markdown-toggle-checkbox markdown-todo-cycle markdown-outline-enter markdown-outdent-list) (old)))))`);
    } else {
      ev(`(narrow-to-region ${body.indexOf('- group') + 1} ${body.indexOf('- tail') + 1})`);
    }
    const sibling = Ed.splitWindow(origin, 'below');
    sibling.pt = (inline ? prefix.length : 0) + body.indexOf('- TODO');
    const history = groups(source);
    buffer.pt = buffer.text.indexOf('[ ]');
    source.readOnly = true;
    await command('markdown-toggle-checkbox');
    assert.match(E.echo, /read.only/i);
    assert.equal(source.text, note);
    assert.equal(groups(source), history);
    source.readOnly = false;

    await command('markdown-toggle-checkbox');
    assert.equal(source.text, note.replace('- group', '- group (1/1)').replace('[ ]', '[x]'));
    assert.equal(groups(source), history + 1);
    assert.equal(sibling.buffer, buffer);
    assert.equal(buffer.text.slice(sibling.pt, sibling.pt + 6), '- TODO');
    await command('undo');
    assert.equal(source.text, note);
    buffer.pt = buffer.text.indexOf('TODO');
    await command('markdown-todo-cycle');
    assert.equal(source.text, note.replace('TODO', 'NEXT'));
    assert.equal(view.text, body.replace('TODO', 'NEXT'));
    assert.equal(E.sel, origin);
    buffer.pt = buffer.text.indexOf('child') + 'child'.length;
    await command('markdown-outline-enter');
    assert.equal(source.text, note.replace('TODO', 'NEXT').replace('child\n', 'child\n  - [ ] \n'));
    await command('undo');
    buffer.pt = buffer.text.indexOf('child');
    await command('markdown-outdent-list');
    assert.equal(source.text, note.replace('TODO', 'NEXT').replace('  - [ ]', '- [ ]'));
  });
}
