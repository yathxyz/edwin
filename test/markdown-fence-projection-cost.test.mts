import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { Edwin } from './headless.mts';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, ev, command, openNote } = await excerptFixture();
const count = 4_096, mid = count / 2, sep = '\r\n';
const header = `> ~~~python${sep}`, footer = `${sep}> ~~~${sep}`;
const code = Array.from({ length: count }, (_, i) => `value_${i} = ${i} # text`);
const quote = (i: number) => i % 2 ? '  > ' : '> ';
const physical = (rows: string[]) => header + rows.map((row, i) => quote(i) + row).join(sep) + footer;
const note = physical(code), logical = code.join(sep);
const fixture = () => openNote(note, note.indexOf(code[mid]));

// Count source text read, not time; a changed row with delimiters needs only a few small slices.
async function readUnits(source: Edwin, operation: () => void | Promise<void>) {
  let units = 0;
  const rope = source.rope, stage = rope.stage;
  const meter = (r: Edwin) => {
    const slice = r.slice;
    r.slice = function (...args: number[]) { const out = slice.apply(this, args); units += out.length; return out; };
  };
  meter(rope);
  rope.stage = function (...args: number[]) { const draft = stage.apply(this, args); meter(draft); return draft; };
  try { await operation(); } finally { delete rope.slice; delete rope.stage; }
  return units;
}

test('repeated editable-bounds lookups reuse the CR proof', async () => {
  const { source } = await fixture();
  const pos = note.indexOf(code[mid]), expected = Ed.hooks.fenceBody(source, pos);
  const read = await readUnits(source, () => {
    for (let i = 0; i < 10; i++) assert.deepEqual(Ed.hooks.fenceBody(source, pos + i), expected);
  });
  assert.ok(read < 2_000, `warm fence lookups read ${read} UTF-16 units`);
});

test('a source keypress updates a visible projection and a reader without rereading the body', async () => {
  const { source, view, main } = await fixture();
  const reader = Ed.observeFence(source, Ed.excerptBounds(view), () => {});
  const next = [...code]; next[mid] += 'x';
  try {
    Ed.selectWindow(main);
    source.pt = note.indexOf(code[mid]) + code[mid].length;
    const read = await readUnits(source, () => ed.keys('x'));
    assert.equal(source.text, physical(next));
    assert.equal(view.text, next.join(sep));
    assert.equal(reader.text, view.text);
    const tail = code.at(-1)!;
    assert.equal(Ed.excerptPoint(reader, source.text.indexOf(tail)), view.text.indexOf(tail));
    assert.equal(Ed.excerptSourcePoint(reader, view.text.indexOf(tail)), source.text.indexOf(tail));
    assert.ok(read < 2_000, `source keypress read ${read} UTF-16 units`);
    await command('save-buffer');
    assert.equal(readFileSync(source.file, 'utf8'), physical(next));
  } finally { Ed.releaseExcerpt(reader); }
});

test('reading an updated reader snapshot only materializes changed rows', async () => {
  const { source, view, main } = await fixture();
  const reader = Ed.observeFence(source, Ed.excerptBounds(view), () => {});
  const next = [...code]; next[mid] += 'xy';
  try {
    assert.equal(reader.text, logical);
    Ed.selectWindow(main);
    source.pt = note.indexOf(code[mid]) + code[mid].length;
    await ed.keys('x y'); // Coalesce two published edits before the reader is flushed.
    let text: string;
    const read = await readUnits(source, () => { text = reader.text; });
    assert.equal(text!, next.join(sep));
    assert.ok(read < 2_000, `reader synchronization read ${read} UTF-16 units`);
  } finally { Ed.releaseExcerpt(reader); }
});

test('one draft command edits distant CRLF rows without rereading intervening rows', async () => {
  const { source, view } = await fixture();
  assert.equal(view.text, logical);
  ev(`(define-command (projection-cost-edges) (interactive)
        (goto-char (point-min)) (insert "α")
        (goto-char (point-max)) (insert "ω"))`);
  const read = await readUnits(source, () => command('projection-cost-edges'));
  const next = [...code]; next[0] = 'α' + next[0]; next[count - 1] += 'ω';
  assert.equal(source.text, physical(next));
  let text: string;
  const materialized = await readUnits(source, () => { text = view.text; });
  assert.equal(text!, next.join(sep));
  assert.ok(materialized < 2_000, `two-splice snapshot read ${materialized} UTF-16 units`);
  assert.equal(Ed.excerptPoint(view, source.text.indexOf(code[mid])), view.text.indexOf(code[mid]));
  assert.equal(Ed.excerptPoint(view, source.text.indexOf(code[mid]) - 1), null);
  assert.ok(read < 2_000, `two-splice draft read ${read} UTF-16 units`);
});

test('a bare CR formed at a splice boundary retires the occurrence and draft edits refuse it atomically', async () => {
  const { source, view, main } = await fixture();
  const pos = note.indexOf(code[mid]), before = view.text.indexOf(code[mid]);
  view.pt = before + 2;
  assert.throws(() => ev('(insert "\\r> x")'), /fence/i);
  assert.equal(source.text, note);
  assert.equal(view.text, logical);
  Ed.selectWindow(main);
  const lf = pos + code[mid].length + 1;
  Ed.editText(source, lf, 0, '> extra');
  assert.equal(Ed.hooks.fenceBody(source, pos), null, 'the formerly paired CR is now bare');
  assert.equal(Ed.excerptBounds(view), null);
  Ed.editText(source, lf, '> extra'.length, '');
  assert.ok(Ed.hooks.fenceBody(source, pos));
  assert.equal(Ed.excerptBounds(view), null, 'restoring the bytes must not revive the old view');
});
