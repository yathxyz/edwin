import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, L, ev, openNote, paste } = await excerptFixture();
const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
assert.equal(L.S.mode, mode);
ev('(set! electric-pair-enabled #t)');
const open = 'note\r\n```python\r\n', close = '\r\n```\r\nmore\r\n';

for (const inline of [false, true]) {
  const surface = inline ? 'inline' : 'focused';
  async function fence(body: string, offset: number, language = 'python') {
    const opener = open.replace('python', language);
    const { source, main, view } = await openNote(opener + body + close, opener.length + offset);
    if (inline) Ed.selectWindow(main);
    const buffer = inline ? source : view;
    buffer.pt = (inline ? opener.length : 0) + offset;
    return {
      check(expected: string, at?: number) {
        assert.equal(source.text, opener + expected + close);
        assert.equal(view.text, expected);
        if (at !== undefined) assert.equal(buffer.pt, (inline ? opener.length : 0) + at);
      },
    };
  }

  for (const [command, evil] of [['RET', false], ['RET', true], ['o', true], ['O', true]] as const) {
    test(`${surface}: ${evil ? 'Evil ' : ''}${command} creates a CRLF row`, async () => {
      const head = 'alpha🚀', tail = 'omega\r\nbeta';
      const { check } = await fence(head + tail, head.length);
      if (evil) ev(command === 'RET' ? '(evil-insert-state)' : '(evil-normal-state)');
      await ed.keys(command);
      if (command === 'o' || command === 'O') {
        await ed.type('new');
        check(command === 'o' ? head + 'omega\r\nnew\r\nbeta' : 'new\r\n' + head + tail);
      } else {
        check(head + '\r\n' + tail, head.length + 2);
      }
      if (evil) await ed.keys('ESC');
    });
  }

  test(`${surface}: open-line stays before the whole inserted CRLF`, async () => {
    const { check } = await fence('alpha\r\nbeta', 2);
    await ed.keys('C-o');
    check('al\r\npha\r\nbeta', 2);
  });

  for (const [key, pos] of [['DEL', 'alpha🚀\r\n'.length], ['C-d', 'alpha🚀'.length]] as const) {
    test(`${surface}: ${key} joins two CRLF rows without disturbing adjacent Unicode`, async () => {
      const { check } = await fence('alpha🚀\r\nβeta', pos);
      await ed.keys(key);
      check('alpha🚀βeta', 'alpha🚀'.length);
    });
  }

  for (const [key, pos] of [['DEL', 'a🚀'.length], ['C-d', 1]] as const) {
    test(`${surface}: ${key} deletes the whole emoji`, async () => {
      const { check } = await fence('a🚀b', pos);
      await ed.keys(key);
      check('ab', 1);
    });
  }

  test(`${surface}: Lisp electric deletion counts a CRLF and an emoji as two characters`, async () => {
    const { check } = await fence('(a\r\n🚀b)', 2, 'scheme');
    await ed.keys('C-u 2 C-d');
    check('(ab)', 2);
  });

  test(`${surface}: forward deletion joins a CRLF after an end-of-line motion`, async () => {
    const { check } = await fence('alpha\r\nbeta', 2);
    await ed.keys('C-e C-d');
    check('alphabeta', 'alpha'.length);
  });

  test(`${surface}: explicit paste keeps mixed line endings`, async () => {
    const { check } = await fence('alpha\r\nbeta', 2);
    const raw = '🚀\nLF\r\nCRLF';
    await paste(raw);
    check('al' + raw + 'pha\r\nbeta');
  });
}

test('focused: character deletion never edits a CRLF split by narrowing', async () => {
  const body = 'a\r\nb';
  const { source, view } = await openNote(open + body + close, open.length);
  ev('(narrow-to-region 1 3) (goto-char 2)'); // Only CR is accessible.
  await ed.keys('C-d');
  assert.equal(ev('(buffer-string)'), 'a\r');
  ev('(widen) (narrow-to-region 3 5) (goto-char 4)'); // Only LF is accessible.
  await ed.keys('DEL');
  assert.equal(ev('(buffer-string)'), '\nb');
  assert.equal(view.text, body);
  assert.equal(source.text, open + body + close);
});

test('focused: RET in an adjacent empty fence uses the opener CRLF', async () => {
  const end = '```\r\nmore\r\n';
  const { source, view } = await openNote(open + end, open.indexOf('```'));
  assert.equal(view.text, '');
  await ed.keys('RET');
  assert.equal(view.text, '\r\n');
  assert.equal(view.pt, 2);
  assert.equal(source.text, open + '\r\n\r\n' + end);
});

test('focused: an unterminated logical final row uses its physical end, not the preceding row', async () => {
  const body = 'alpha\nbeta';
  const { source, view } = await openNote(open + body + close, open.length + 'alpha\nbe'.length);
  view.pt = 'alpha\nbe'.length;
  await ed.keys('RET');
  assert.equal(view.text, 'alpha\nbe\r\nta');
  assert.equal(source.text, open + 'alpha\nbe\r\nta' + close);
});
