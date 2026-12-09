import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, L, ev, command, openNote } = await excerptFixture();
const body = '(define alpha 1)\n  needle-line\n(define omega 2)\nend';
const fence = '```text\n' + body + '\n```\n';
const text = fence + '\n' + fence;
const omega = body.indexOf('(define omega');
const unavailable = /excerpt.*no longer available/i;

for (const [name, prompt, query, preview, landing] of [
  ['consult-line', 'Go to line: ', 'needle-line', body.indexOf('  needle-line'), body.indexOf('needle-line')],
  ['consult-imenu', 'Go to definition: ', 'omega', omega, omega],
] as const) {
  async function startPicker() {
    await command(name);
    assert.equal(E.mini?.prompt, prompt);
  }

  for (const excerpt of [true, false]) {
    test(`${name} previews, cancels and lands in ${excerpt ? 'a live excerpt' : 'an ordinary buffer'}, including when narrowed`, async () => {
      const { source, view, pane } = await openNote(text, text.indexOf(body));
      const buffer = excerpt ? view : Ed.getBufferCreate(`*ordinary ${name}*`);
      if (!excerpt) {
        buffer.text = body;
        Ed.setWindowBuffer(buffer, pane);
      }
      ev('(scheme-mode) (evil-emacs-state)');
      const originalPoint = 4;
      buffer.pt = originalPoint;
      await startPicker();
      await ed.type(query);
      assert.equal(buffer.pt, preview);
      await ed.keys('C-g');
      assert.equal(buffer.pt, originalPoint);

      await startPicker();
      await ed.type(query);
      await ed.keys('RET');
      assert.equal(E.current, buffer);
      assert.equal(buffer.pt, landing);

      const narrowStart = omega + 2;
      ev(`(narrow-to-region ${narrowStart + 1} (point-max)) (goto-char (point-max))`);
      await startPicker();
      await ed.type('alpha'); // The excluded line/definition is still a choice, but point stays in bounds.
      assert.equal(buffer.pt, narrowStart);
      await ed.keys('RET');
      assert.equal(buffer.pt, narrowStart);
      assert.equal(source.text, text);
    });
  }

  for (const accept of [false, true]) {
    test(`${name} ${accept ? 'cannot land' : 'cannot preview or restore scroll'} in a same-named replacement excerpt`, async () => {
      const { source, view, pane } = await openNote(text, text.indexOf(body));
      ev('(scheme-mode) (evil-emacs-state)');
      Ed.deleteOtherWindows(pane); // Killing the excerpt reuses this window instead of closing it.
      await startPicker();
      L.call('kill-buffer', [view]);
      const later = L.call('make-fence-excerpt', [source, text.lastIndexOf(body) + 1, view.name]);
      assert.notEqual(later, view);
      assert.equal(later.name, view.name);
      const point = omega + 4;
      later.pt = point;
      later.lastStart = omega;
      Ed.setWindowBuffer(later, pane);

      await ed.type(query);
      assert.equal(later.pt, point, 'preview does not move point in the replacement');
      assert.equal(pane.start, omega);
      await ed.keys(accept ? 'RET' : 'C-g');
      assert.equal(E.current, later);
      assert.equal(later.pt, point, 'leaving the picker does not move point in the replacement');
      assert.equal(pane.start, omega, 'leaving the picker does not restore scroll from the old excerpt');
      assert.match(E.echo, accept ? unavailable : /quit/i);
      assert.equal(source.text, text);
    });
  }

  for (const killOwner of [false, true]) {
    test(`${name} stops previewing and rejects a choice after ${killOwner ? 'the owner is killed' : 'the delimiter is replaced byte-for-byte'}`, async () => {
      const { source, view } = await openNote(text, text.indexOf(body));
      ev('(scheme-mode) (evil-emacs-state)');
      await startPicker();
      if (killOwner) L.call('kill-buffer', [source]);
      else Ed.applyOps(source, [[1, '`', ''], [1, '', '`']]);
      assert.equal(view.text, '');
      L.call('evil-scroll-line-to-top', []);
      await ed.type(query);
      assert.equal(E.recenter, 'top', 'a preview does not recenter the unavailable view');
      await ed.keys('RET');
      assert.equal(E.current, view);
      assert.match(E.echo, unavailable);
      assert.equal(source.text, text);
    });
  }
}
