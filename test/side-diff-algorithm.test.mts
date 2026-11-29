import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { test } from 'node:test';
import { runInNewContext, runInThisContext } from 'node:vm';
import { 'side-diff' as job } from '../server/jobs.mts';

const { lineStarts, limits } = globalThis.EdSideDiffAlgorithm;
function diff(left: string, right: string, options: Omit<SideDiffArgs, 'left' | 'right'> = {}): SideDiffSuccess {
  const result = job({ left, right, ...options });
  assert.ok(result.status === 'ok', JSON.stringify(result));
  return result;
}
const rows = (result: SideDiffSuccess) => result.hunks.flatMap(h => h.rows);
const physicalLines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

function editDistance(left: string[], right: string[]) {
  // Independent dynamic-programming oracle: one deletion or insertion costs one.
  const row = Array.from({ length: right.length + 1 }, (_, j) => j);
  for (const l of left) {
    let diag = row[0]++;
    for (let j = 1; j < row.length; j++) {
      const old = row[j];
      row[j] = l === right[j - 1] ? diag : 1 + Math.min(old, row[j - 1]);
      diag = old;
    }
  }
  return row[right.length];
}
function checkScript(left: string, right: string) {
  const a = physicalLines(left), b = physicalLines(right), result = diff(left, right);
  assert.equal(result.leftLines, a.length);
  assert.equal(result.rightLines, b.length);
  let l = 0, r = 0, distance = 0, reconstructed = '';
  for (const h of result.hunks) {
    assert.ok(l <= h.leftFrom && h.leftFrom <= h.leftTo && h.leftTo <= a.length);
    assert.ok(r <= h.rightFrom && h.rightFrom <= h.rightTo && h.rightTo <= b.length);
    const common = a.slice(l, h.leftFrom);
    assert.deepEqual(common, b.slice(r, h.rightFrom));
    reconstructed += common.join('') + b.slice(h.rightFrom, h.rightTo).join('');
    let i = h.leftFrom, j = h.rightFrom;
    for (const row of h.rows) {
      assert.ok(row.left !== -1 || row.right !== -1);
      if (row.left !== -1) assert.equal(row.left, i++);
      if (row.right !== -1) assert.equal(row.right, j++);
    }
    assert.equal(i, h.leftTo);
    assert.equal(j, h.rightTo);
    assert.equal(h.rows.length, Math.max(h.leftTo - h.leftFrom, h.rightTo - h.rightFrom));
    distance += h.leftTo - h.leftFrom + h.rightTo - h.rightFrom;
    l = h.leftTo; r = h.rightTo;
  }
  assert.deepEqual(a.slice(l), b.slice(r));
  assert.equal(reconstructed + a.slice(l).join(''), right);
  assert.equal(distance, editDistance(a, b), `${JSON.stringify(left)} → ${JSON.stringify(right)}`);
}

test('short edit scripts are minimal and reconstruct both pane coordinates through repeated lines', () => {
  let level = [''];
  const cases = [...level];
  for (let i = 0; i < 4; i++) {
    level = level.flatMap(prefix => [prefix + 'a\n', prefix + 'b\n']);
    cases.push(...level);
  }
  cases.push('\n', '\r\n', '\n\r\n', 'a', 'b', 'a\r', 'a\r\nb', 'b\na');
  for (const left of cases) for (const right of cases) checkScript(left, right);
});

test('empty texts, final newlines, bare CR, CRLF, and blank lines have exact boundaries', () => {
  assert.deepEqual(lineStarts(''), [0]);
  assert.deepEqual(lineStarts('x\r\n\nlast\r'), [0, 3, 4, 9]);
  assert.deepEqual(lineStarts('x\n'), [0, 2]);
  assert.deepEqual(diff('', ''), { status: 'ok', leftLines: 0, rightLines: 0, hunks: [] });
  assert.deepEqual(diff('', 'x\n').hunks, [
    { leftFrom: 0, leftTo: 0, rightFrom: 0, rightTo: 1, rows: [{ left: -1, right: 0 }] },
  ]);
  const eolOnly = [{ left: 0, right: 0, leftSpans: [], rightSpans: [] }];
  assert.deepEqual(rows(diff('x\n', 'x')), eolOnly);
  assert.deepEqual(rows(diff('x\n', 'x\r\n', { ignoreWhitespace: true })), eolOnly);
  assert.deepEqual(rows(diff('x\n', 'x\n\n')), [{ left: -1, right: 1 }]);
  assert.deepEqual(rows(diff('x\r', 'x')), [{ left: 0, right: 0, leftSpans: [1, 2], rightSpans: [] }]);
});

test('normalization affects equality and word marks but does not rewrite either text', () => {
  const left = '  ÉCHO ος\t\u2003WORD\r\n', right = 'écho ΟΣword\r\n';
  assert.equal(diff(left, right).hunks.length, 1);
  assert.equal(diff(left, right, { ignoreCase: true }).hunks.length, 1);
  assert.equal(diff(left, right, { ignoreWhitespace: true }).hunks.length, 1);
  assert.equal(diff(left, right, { ignoreCase: true, ignoreWhitespace: true }).hunks.length, 0);
  assert.equal(diff(' CAFÉ\n', 'cafe\u0301\n', { ignoreCase: true, ignoreWhitespace: true }).hunks.length, 1);
  assert.deepEqual(rows(diff('HELLO red  world\n', 'hello\tblue world\n', { ignoreCase: true, ignoreWhitespace: true })), [
    { left: 0, right: 0, leftSpans: [6, 9], rightSpans: [6, 10] },
  ]);
});

test('word spans index original UTF-16 and preserve extended emoji and combining marks', () => {
  const left = 'say 🌍 now e\u0301\r\n', right = 'say 🧑🏽‍💻 now e\u0301\r\n';
  assert.deepEqual(rows(diff(left, right)), [{ left: 0, right: 0, leftSpans: [4, 6], rightSpans: [4, 11] }]);
  assert.deepEqual(rows(diff('éclair\n', 'e\u0301clair\n')), [{ left: 0, right: 0, leftSpans: [0, 6], rightSpans: [0, 7] }]);
});

test('unequal replacement pairs similar changed rows and leaves a preceding insertion unpaired', () => {
  const left = 'call(alpha)\ncall(beta)\nfixed\n';
  const right = 'new heading\ncall(ALPHA)\ncall(BETA)\nfixed\n';
  assert.deepEqual(diff(left, right).hunks, [{ leftFrom: 0, leftTo: 2, rightFrom: 0, rightTo: 3, rows: [
    { left: -1, right: 0 },
    { left: 0, right: 1, leftSpans: [5, 10], rightSpans: [5, 10] },
    { left: 1, right: 2, leftSpans: [5, 9], rightSpans: [5, 9] },
  ] }]);
  assert.deepEqual(rows(diff(right, left)).map(row => [row.left, row.right]), [[0, -1], [1, 0], [2, 1]]);
});

test('long common runs are implicit and matches between distant edits stay in the shortest script', () => {
  const lead = 'prefix\n'.repeat(70_000), middle = 'same\n'.repeat(70_000), tail = 'suffix\n'.repeat(70_000);
  const result = diff(lead + 'red\n' + middle + 'blue\n' + tail, lead + 'green\n' + middle + 'violet\n' + tail);
  assert.equal(result.leftLines, 210_002);
  assert.equal(result.rightLines, 210_002);
  assert.deepEqual(result.hunks.map(h => [h.leftFrom, h.leftTo, h.rightFrom, h.rightTo]), [
    [70_000, 70_001, 70_000, 70_001], [140_001, 140_002, 140_001, 140_002],
  ]);
});

test('worker-local prepared lines follow changed mirror versions and never re-read the unchanged pane', () => {
  const left = 'a\r\nb\nlast';
  const cases = [left, `${left}\r\n`, 'a\r\nnew\nb\nlast\n', 'b\nlast\n', 'xb\nlast\n', 'last', '', '\n', 'a\n', 'a', 'a\r\nb\nlast'];
  let right = left, version = 0, leftReads = 0, rightReads = 0;
  const leftRope = { length: left.length }, rightRope = { length: right.length };
  const ctx: SideDiffJobCtx = {
    state: new Map(),
    version: id => id === 0 ? 0 : version,
    rope: id => id === 0 ? leftRope : rightRope,
    buffer: id => id === 0 ? (++leftReads, left) : (++rightReads, right),
  };
  for (const [i, text] of cases.entries()) {
    right = text; rightRope.length = text.length; version = i;
    const options = { ignoreWhitespace: i % 2 === 0 };
    assert.deepEqual(job({ left: { id: 0 }, right: { id: 'mutable' }, ...options }, ctx), diff(left, right, options));
  }
  assert.equal(leftReads, 1);
  assert.equal(rightReads, cases.length);
  // A different buffer ID must not reuse the prior parse, even with the same rope and version.
  right = 'replacement'; rightRope.length = right.length;
  assert.deepEqual(job({ left: { id: 0 }, right: { id: 'different' } }, ctx), diff(left, right));
});

test('prepared text is refreshed on a same-ID, same-version mirror reset or without rope identity', () => {
  const left = 'header\nab\ncd\ntail\n', replacement = 'header\nabc\nd\ntail\n';
  const args = { left, right: { id: 'reset' } };
  const expected = diff(left, replacement);
  for (const identity of ['present', 'missing', 'null']) {
    let right = left, rope = { length: right.length }, reads = 0;
    const ctx: SideDiffJobCtx = {
      state: new Map(), version: () => 0, buffer: () => (++reads, right),
    };
    if (identity !== 'missing') ctx.rope = () => identity === 'present' ? rope : null;
    assert.deepEqual(job(args, ctx), diff(left, left), identity);
    right = replacement; rope = { length: right.length };
    assert.deepEqual(job(args, ctx), expected, identity);
    assert.deepEqual(job(args, ctx), expected, identity);
    assert.equal(reads, identity === 'present' ? 2 : 3, identity);
  }
});

test('physical line limit counts UTF-16 content rather than code points or terminators', () => {
  const atLimit = '😀'.repeat(Math.floor(limits.lineChars / 2)) + 'x'.repeat(limits.lineChars % 2);
  const overflow = { status: 'limit', reason: 'line' };
  for (const terminator of ['', '\n', '\r\n']) {
    const valid = `header\n${atLimit}${terminator}`;
    const invalid = `header\n${atLimit}x${terminator}`;
    assert.equal(diff(valid, valid).leftLines, 2);
    assert.deepEqual(job({ left: '', right: invalid }), overflow);
  }
  const bareCR = `${atLimit}\r`;
  assert.deepEqual(job({ left: bareCR, right: bareCR }), overflow);
});

test('incremental scans recheck line length on a same-length replacement between reused lines', () => {
  const atLimit = 'a'.repeat(limits.lineChars);
  const left = `header\n${atLimit}\r\nfooter\n`;
  const args = { left, right: { id: 'editable' } };
  let right = left, version = 0;
  const rope = { get length() { return right.length; } };
  const ctx: SideDiffJobCtx = {
    state: new Map(), version: () => version, rope: () => rope, buffer: () => right,
  };
  assert.deepEqual(job(args, ctx), diff(left, left));
  right = `header\n${atLimit}x\nfooter\n`;
  version++;
  assert.equal(right.length, left.length);
  assert.deepEqual(job(args, ctx), { status: 'limit', reason: 'line' });
  right = `header\n${atLimit.slice(1)}x\nfooter\n`;
  version++;
  assert.deepEqual(job(args, ctx), diff(left, right));
});

test('size, edit work, output rows, and binary input terminate without partial hunks', () => {
  const size = { status: 'limit', reason: 'size' }, work = { status: 'limit', reason: 'work' };
  assert.deepEqual(job({ left: '', right: '\n'.repeat(limits.lines + 1) }), size);
  assert.deepEqual(job({ left: '', right: '\n'.repeat(limits.rows + 1) }), work);
  assert.deepEqual(job({ left: 'old\n'.repeat(3000), right: 'new\n'.repeat(3000) }), work);
  assert.deepEqual(job({ left: '\0', right: '\0' }), { status: 'binary' });
  assert.deepEqual(job({ left: 'text', right: 'before\0after' }), { status: 'binary' });
  const ctx: SideDiffJobCtx = {
    state: new Map(), version: () => 0, rope: () => ({ length: limits.chars + 1 }),
    buffer() { assert.fail('oversized mirror must not be flattened'); },
  };
  assert.deepEqual(job({ left: { id: 'huge' }, right: '' }, ctx), size);
  const word = 'a'.repeat(limits.wordChars);
  assert.deepEqual(rows(diff(word, 'b')), [{ left: 0, right: 0, leftSpans: [0, word.length], rightSpans: [0, 1] }]);
});

test('classic host registration ships the same standalone function as the named Node job', () => {
  let shippedSource = '';
  const source = readFileSync(new URL('../src/side-diff-algorithm.ts', import.meta.url), 'utf8');
  runInNewContext(stripTypeScriptTypes(source), { EdPool: {
    define(name: string, fn: typeof job, deps: Function[]) {
      assert.equal(name, 'side-diff');
      shippedSource = `(function () { ${deps.map(d => d.toString()).join('\n')}\nreturn (${fn.toString()}); })()`;
    },
  } });
  assert.ok(shippedSource);
  const shipped: typeof job = runInThisContext(shippedSource);
  const args = { left: 'left 🌍\r\n', right: 'new line\r\nright 🌍\r\n' };
  assert.deepEqual(shipped(args), job(args));
});
