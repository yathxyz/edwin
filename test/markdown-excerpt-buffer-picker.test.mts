import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, L, command, openNote } = await excerptFixture();
const text = '~~~js\nx\n~~~\n';

afterEach(async () => { if (E.mini) await ed.keys('C-g'); });

async function hideExcerpt() {
  const { source, main, view } = await openNote(text, text.indexOf('x'));
  Ed.deleteOtherWindows(main);
  return { source, view };
}

for (const [picker, prefix] of [['consult-buffer', 'b '], ['switch-to-buffer', '']]) {
  async function select(name: string) {
    await command(picker);
    assert.ok(E.mini);
    await ed.type(name);
    assert.equal(Ed.miniCandidates()[E.mini.index], prefix + name);
  }

  test(`${picker} can select a live excerpt`, async () => {
    const { view } = await hideExcerpt();
    await select(view.name);
    await ed.keys('RET');
    assert.ok(E.current === view, E.echo);
  });

  test(`${picker} does not select a replacement for a killed excerpt choice`, async () => {
    const { source, view } = await hideExcerpt();
    const name = view.name;
    await select(name);
    L.call('kill-buffer', [view]);
    const replacement = Ed.getBufferCreate(name);
    await ed.keys('RET');
    assert.equal(E.mini, null);
    assert.ok(E.current === source, 'the picker must not display the replacement');
    assert.ok(Ed.getBuffer(name) === replacement);
    assert.match(E.echo, /buffer.*(gone|no longer|not live)/i);
  });
}

test('switch-to-buffer still creates a typed new buffer name', async () => {
  const name = 'new-buffer-from-an-excerpt-picker';
  await command('switch-to-buffer');
  await ed.type(name + '\n');
  assert.equal(E.current.name, name);
});

test('programmatic switch-to-buffer cannot redisplay a killed excerpt object', async () => {
  const { source, view } = await hideExcerpt();
  const name = view.name;
  L.call('kill-buffer', [view]);
  const replacement = Ed.getBufferCreate(name);
  assert.throws(() => L.call('switch-to-buffer', [view]), /buffer.*(gone|no longer|not live)/i);
  assert.ok(E.current === source);
  assert.ok(Ed.getBuffer(name) === replacement);
  assert.ok(L.call('switch-to-buffer', [name]) === replacement, 'an explicit name still resolves to the current buffer');
});
