// Vim's keys and Ex commands against what Vim 9.2 does with the same text, position and keys.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';

const ed = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
const { Ed, E } = ed;

interface Outcome { text?: string; at?: [number, number]; reg?: string }
let buffers = 0;
/* KEYS typed on TEXT with point at [line, column]; a KEYS that starts with : is one Ex line. */
async function check(text: string, at: [number, number], keys: string, want: Outcome) {
  const b = Ed.getBufferCreate(`vim-${++buffers}`);
  Ed.setWindowBuffer(b);
  Ed.insertText(b, text);
  ed.eval('(evil-normal-state)');
  Ed.clearUndo(b);
  E.registers = { '"': { text: 'before', type: 'char' } };
  E.dotLast = null;
  b.pt = Ed.lineStartOf(b.rope, at[0]) + at[1];
  if (keys[0] === ':') { await ed.type(keys); await ed.keys('RET'); } else await ed.keys(keys);
  const line = b.text.slice(0, b.pt).split('\n');
  const got: Outcome = {};
  if (want.text !== undefined) got.text = b.text;
  if (want.at) got.at = [line.length, line.at(-1)!.length];
  if (want.reg !== undefined) got.reg = E.registers['"'].text;
  assert.deepEqual(got, want, `${JSON.stringify(text)} at ${at}: ${keys}`);
  return b;
}

test(':m leaves the marks and the :g targets of the lines it passes', async () => {
  await check('a1\nb\na2\nc\na3\nd\n', [1, 0], ':g/a/m$', { text: 'b\nc\nd\na1\na2\na3\n', at: [6, 0] });
  await check('a1\nb\na2\nc', [1, 0], ':g/a/m$', { text: 'b\nc\na1\na2', at: [4, 0] });
  await check('a1\na2\na3\na4\n', [1, 0], ':g/a/m2', { text: 'a1\na2\na4\na3\n', at: [3, 0] });
  await check('\nb', [2, 0], ':m0', { text: 'b\n', at: [1, 0] });
  await check('one\ntwo\nthree\n', [2, 1], "m a : 1 m $ RET ' a", { text: 'two\nthree\none\n', at: [1, 0] });
});
