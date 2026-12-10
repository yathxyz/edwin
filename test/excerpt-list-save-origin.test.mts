import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

// Observe the successful checked-write boundary, not the current value of this-command.
test('only the directly dispatched source save has a publication receipt; its Scheme hooks and callees do not', async () => {
  const { Ed, E, L, ed, ev, files, command } = await excerptFixture({ checkedFiles: true });
  const open = (name: string) => {
    const path = files.resolve(name); writeFileSync(path, 'before\n');
    const b = L.call('find-file', [path]); Ed.insertText(b, 'changed '); return b;
  };
  const other = open('hook.md'), source = open('source.md'), receipts: string[] = [];
  Ed.hooks.localExplicitSaved = (b: typeof source) => receipts.push(b.file);
  try {
    ev('(save-buffer)'); assert.equal(readFileSync(source.file, 'utf8'), 'changed before\n');
    assert.deepEqual(receipts, [], 'an ordinary Scheme save does not publish');
    Ed.insertText(source, 'again ');
    ev('(define-command (test-programmatic-save) (interactive) (save-buffer))');
    await command('test-programmatic-save'); assert.deepEqual(receipts, [], 'a key that runs Scheme is not a direct save');
    Ed.insertText(source, 'replay ');
    await Ed.executeKeys(['C-x', 'C-s']); assert.deepEqual(receipts, [], 'replayed keys do not publish');
    Ed.insertText(source, 'direct ');
    ev(`(setq-local before-save-hook (list (lambda () (with-current-buffer (get-buffer ${JSON.stringify(other.name)}) (save-buffer)))))`);
    await ed.keys('C-x C-s'); assert.deepEqual(receipts, [source.file], E.echo);
    assert.equal(readFileSync(other.file, 'utf8'), 'changed before\n', 'the nested save still saves its own file');
  } finally { delete Ed.hooks.localExplicitSaved; }
});
