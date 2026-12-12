import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, L, ev, files } = await excerptFixture({ checkedFiles: true });
ev('(global-auto-revert-mode 0)');

test('exit discard is for the named draft revision; a newer edit survives', async t => {
  const b = Ed.getBufferCreate('unnamed exit draft'), prior = Ed.hooks.killEmacs;
  Ed.setWindowBuffer(b); ev('(evil-emacs-state)'); Ed.insertText(b, 'draft');
  const exits: number[] = []; Ed.hooks.killEmacs = (code: number) => exits.push(code);
  t.after(() => { Ed.hooks.killEmacs = prior; Ed.markSaved(b); });
  await ed.keys('C-x C-c'); assert.match(E.prompt, /Exit and discard unsaved changes in .*unnamed exit draft/);
  Ed.insertText(b, ' after question'); await ed.keys('y');
  assert.deepEqual(exits, []); assert.ok(b.modified);
});

test('terminal ! saves only the original modified owners; a later modified file prevents exit', async t => {
  const f = files.resolve('exit-approved'), g = files.resolve('exit-unapproved');
  writeFileSync(f, 'one'); writeFileSync(g, 'two');
  const a = L.call('find-file', [f]), b = L.call('find-file', [g]);
  Ed.setWindowBuffer(a); ev('(evil-emacs-state)'); Ed.insertText(a, 'A');
  const exits: number[] = [], prior = Ed.hooks.killEmacs; Ed.hooks.killEmacs = (code: number) => exits.push(code);
  t.after(() => { Ed.hooks.killEmacs = prior; Ed.markSaved(b); });
  await ed.keys('C-x C-c'); assert.match(E.prompt, /Save file .*exit-approved/); assert.doesNotMatch(E.prompt, /exit-unapproved/);
  Ed.insertText(b, 'B'); await ed.keys('!');
  assert.equal(readFileSync(g, 'utf8'), 'two'); assert.ok(b.modified); assert.deepEqual(exits, []);
});

test('noncooperative Scheme save followed by kill-emacs waits for the checked write and never exits on failure', async t => {
  const prior = Ed.hooks.killEmacs, host = Ed.host.files;
  const exits: number[] = []; Ed.hooks.killEmacs = (code: number) => exits.push(code);
  t.after(() => { Ed.hooks.killEmacs = prior; delete host.diskStateAsync; delete host.writeCheckedAsync; });
  ev('(define (compound-save-and-exit) (save-buffer) (kill-emacs 3))');
  for (const fail of [false, true]) {
    const file = files.resolve(`compound-${fail}`); writeFileSync(file, 'original');
    const b = L.call('find-file', [file]); Ed.setWindowBuffer(b); Ed.insertText(b, 'updated ');
    const reading = Promise.withResolvers<void>(), writing = Promise.withResolvers<void>(),
      read = Promise.withResolvers<void>(), write = Promise.withResolvers<void>();
    host.diskStateAsync = async (name: string, hint?: Parameters<typeof files.diskState>[2]) => {
      reading.resolve(); await read.promise; return files.diskState(name, false, hint);
    };
    host.writeCheckedAsync = async (name: string, rope: { toString(): string }, format: Parameters<typeof files.writeChecked>[2],
        expected: Parameters<typeof files.writeChecked>[3], allowReadOnly: boolean, check: () => void) => {
      writing.resolve(); await write.promise; check();
      if (fail) throw new Error('test write refused');
      return files.writeChecked(name, rope.toString(), format, expected, allowReadOnly);
    };
    const done = Promise.resolve(ev('(compound-save-and-exit)'));
    await reading.promise; assert.deepEqual(exits, []); read.resolve();
    await writing.promise; assert.deepEqual(exits, []); write.resolve();
    if (fail) {
      await assert.rejects(done, /test write refused/); assert.ok(b.modified);
      assert.deepEqual(exits, []); assert.equal(readFileSync(file, 'utf8'), 'original');
    } else {
      await done; assert.deepEqual(exits.splice(0), [3]); assert.equal(readFileSync(file, 'utf8'), 'updated original');
    }
  }
});
