// What a hand trained by Vim types without thinking, on the Node host with real files.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, L, ev, files } = await excerptFixture({ checkedFiles: true });
const keys = ed.keys, type = ed.type;
const open = (name: string, text?: string) => {
  const file = files.resolve(name);
  if (text !== undefined) writeFileSync(file, text);
  const b = L.call('find-file', [file]);
  Ed.setWindowBuffer(b); ev('(evil-normal-state)');
  return b;
};

test('ESC in a help or list buffer cancels and is no prefix; a real Meta key stays one', async () => {
  const file = open('escape.txt', 'text\n');
  ev('(define-command (test-meta) (message "meta")) (global-set-key "M-s-e" \'test-meta)');
  for (const list of ['list-buffers', 'evil-ex-registers']) {
    await keys(`<cmd:${list}>`);
    const b = E.current;
    assert.notEqual(b, file); assert.equal(ev('(evil-motion-state?)'), true);
    await keys('2 ESC');
    assert.equal(E.echo, ''); assert.equal(E.countStr, '');
    assert.equal(E.current, b); assert.equal(ev('(evil-motion-state?)'), true);
    await keys('ESC : r e g RET');
    assert.match(E.current.text, /^Type Name Content/, E.echo);
    if (list === 'evil-ex-registers') assert.equal(E.current, b);
    await keys('M-s-e'); assert.equal(E.echo, 'meta');
    Ed.setWindowBuffer(file);
  }
});
