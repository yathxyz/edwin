// Small values a command keeps for the next start.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshFrame } from './frame-runtime.mts';

for (const mode of ['direct', 'gen'] as const) test(`${mode}: a kept value is given back as what it was, and nothing else can be kept`, () => {
  const { L } = freshFrame(mode) as any; // any: the frame's runtime is outside this program's types
  const says = (text: string) => L.write(L.evalText(text));
  assert.equal(says('(kept-value "none")'), '#f'); assert.equal(says("(kept-value \"none\" 'as-given)"), 'as-given');
  for (const value of ['"text"', '12', '#t', '#f', 'context']) assert.equal(says(`(begin (kept-value! "k" '${value}) (kept-value "k" 'other))`), value);
  assert.throws(() => L.evalText("(kept-value! \"k\" '(1 2))"), /can be kept/);
});
