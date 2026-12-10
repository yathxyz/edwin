import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, L, ev, command } = await excerptFixture();

test('a source language key and M-x see the bounded Scheme reader and its source locals, not adjacent pieces', async () => {
  const owner = Ed.getBufferCreate('excerpt-language.scm');
  owner.text = 'excluded\n(code)\noutside';
  owner.pt = 0;
  const peer = Ed.getBufferCreate('excerpt-peer.txt');
  peer.text = 'peer';
  Ed.setWindowBuffer(owner);
  ev(`(defvar-local excerpt-test-prefix ">")
      (setq-local excerpt-test-prefix "!")
      (define-command (excerpt-test-language-command)
        (interactive)
        (unless (and (eq? (major-mode) 'scheme-mode) (not (buffer-file-name)))
          (user-error "Not in a private Scheme reader"))
        (goto-char (point-max))
        (insert excerpt-test-prefix))
      (define-key scheme-mode-map "C-c C-q" 'excerpt-test-language-command)`);
  const list = L.call('compose-excerpts', ['Language hits', L.list('head:', [owner, 10, 16], [peer, 1, 5])]);
  Ed.setWindowBuffer(list);
  ev('(evil-emacs-state)');
  list.pt = 'head:'.length + 1;
  await ed.keys('C-c C-q');
  assert.equal(owner.text, 'excluded\n(code)!\noutside', E.echo);
  assert.equal(list.text, 'head:(code)!peer');
  assert.equal(list.pt, 'head:(code)!'.length);
  assert.equal(E.current, list);
  assert.equal(owner.pt, 0);
  assert.equal(peer.text, 'peer');

  ev(`(with-current-buffer (get-buffer "excerpt-language.scm") (setq-local excerpt-test-prefix "?"))`);
  await ed.keys(`M-x ${[...'excerpt-test-language-command'].join(' ')} RET`);
  assert.equal(owner.text, 'excluded\n(code)!?\noutside', E.echo);
  await command('forward-char');
  assert.equal(list.pt, 'head:(code)!?p'.length);
  assert.equal(ev('(major-mode)'), L.intern('excerpt-list-mode'));

  list.mark = list.pt;
  list.markActive = true;
  list.pt = 'head:('.length;
  await command('excerpt-test-language-command');
  assert.match(E.echo, /selection crosses/i);
  assert.equal(owner.text, 'excluded\n(code)!?\noutside');
  assert.equal(peer.text, 'peer');
});

test('a listed nested fence dispatches language commands without treating its structural prefix as code', async () => {
  const owner = Ed.getBufferCreate('excerpt-language-note.md');
  owner.text = 'Prose\n\n> - ~~~scheme\n>   (a)\n>   (b)\n>   ~~~\n\nAfter';
  const start = owner.text.indexOf('(a)'), end = owner.text.indexOf('(b)') + '(b)'.length;
  const list = L.call('compose-excerpts', ['Listed code', L.list('fence:', [owner, start + 1, end + 1])]);
  Ed.setWindowBuffer(list);
  ev('(evil-emacs-state)');
  list.pt = 'fence:('.length;
  // The actual Scheme command finds only the deindented body.
  await command('excerpt-test-language-command');
  assert.equal(owner.text, 'Prose\n\n> - ~~~scheme\n>   (a)\n>   (b)>\n>   ~~~\n\nAfter', E.echo);
  assert.equal(list.text, 'fence:(a)\n>   (b)>');
  assert.equal(list.pt, list.rope.length);
});

test('local completion at a raw seam uses the source word and does not index synthetic text', async () => {
  const owner = Ed.getBufferCreate('excerpt-local-completion.scm');
  owner.text = 'prefix string-app suffix';
  const start = owner.text.indexOf('string-app'), end = start + 'string-app'.length;
  const list = L.call('compose-excerpts', ['Completion hits', L.list('header', [owner, start + 1, end + 1])]);
  Ed.setWindowBuffer(list);
  ev('(evil-emacs-state)');
  list.pt = list.rope.length;
  await command('completion-at-point');
  if (E.corfu) await command('corfu-insert');
  assert.equal(owner.text, 'prefix string-append suffix', E.echo);
  assert.equal(list.text, 'headerstring-append');
});

for (const nested of [false, true]) test(`local completion keeps the third ${nested ? 'projected fence' : 'raw'} hit for the next key`, async () => {
  const word = 'ab', completed = 'abthirdcandidate';
  ev(`(define ${completed} 0)`);
  const raw = nested ? `prose\r\n\r\n> - ~~~scheme\r\n>   (${word} tail)\r\n>   ~~~\r\n` : `(${word} tail)`;
  const owner = Ed.getBufferCreate(nested ? 'third-local-hit.md' : 'third-local-hit.scm');
  owner.text = raw;
  const start = raw.indexOf(word);
  const hit = [owner, start + 1, start + word.length + 1];
  const list = L.call('compose-excerpts', [`Third local hit ${nested}`, L.list(hit, '|', hit, '|', hit)]);
  Ed.setWindowBuffer(list);
  ev('(evil-emacs-state)');
  list.pt = list.text.lastIndexOf(word) + word.length;
  await command('completion-at-point');
  if (E.corfu) {
    const index = E.corfu.cands.findIndex((c: { text: string }) => c.text === completed);
    assert.ok(index >= 0, 'local candidate is offered');
    E.corfu.index = index;
    await command('corfu-insert');
  }
  const copies = (text: string) => Array(3).fill(text).join('|');
  assert.equal(owner.text, raw.replace(word, completed), E.echo);
  assert.equal(list.text, copies(completed));
  const expectedPoint = copies(completed).lastIndexOf(completed) + completed.length;
  const completionPoint = list.pt, completionWindowPoint = E.sel.pt;
  await ed.keys('Z');
  assert.deepEqual({ completionPoint, completionWindowPoint, text: owner.text, display: list.text, point: list.pt }, {
    completionPoint: expectedPoint, completionWindowPoint: expectedPoint,
    text: raw.replace(word, completed + 'Z'), display: copies(completed + 'Z'), point: expectedPoint + 3,
  });
});
