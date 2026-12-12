import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';
import type { Edwin } from './headless.mts';

const { Ed, E, L, ev, openNote } = await excerptFixture();
const buffer = (name: string, text: string) => {
  const b = Ed.getBufferCreate(name); b.text = text; b.modified = false; return b;
};
const protect = (b: Edwin, beg: number, end: number) => L.call('put-text-property', [beg + 1, end + 1, L.intern('read-only'), true, b]);
const state = (b: Edwin) => [b.ver, b.text, b.pt, b.mark, b.modified, b.log.length, b.pendingUndo, b._history?.tree?.current?.id];

test('no earlier document, pending undo, marker or observer changes when a later range is refused', t => {
  const a = buffer('checked first', 'abcd'), z = buffer('checked last', 'A😀B\r\nCD!');
  a.pt = 2; const marker = a.marker(1); a.pendingUndo = { ver: a.ver, mark: null, modified: false };
  Ed.restrictBuffer(z, 1, 8); protect(z, 6, 8);
  const seen: unknown[] = [], edited = Ed.hooks.edited;
  Ed.hooks.edited = (b: Edwin, ...args: unknown[]) => { if (b === a || b === z) seen.push(b); return edited?.(b, ...args); };
  t.after(() => { Ed.hooks.edited = edited; });
  for (const op of [[0, 1, 'X'], [2, 1, '?'], [4, 1, '?'], [3, 0, '\ud800'], [7, 0, '!'], [6, 1, 'c'], [1, 'xx', 'X']]) {
    const before = [state(a), state(z)];
    assert.throws(() => Ed.applyWorkspaceOps([{ b: a, ops: [[0, 2, 'x']] }, { b: z, ops: [op] }], null));
    assert.deepEqual([state(a), state(z)], before); assert.equal(marker.pos, 1);
  }
  assert.deepEqual(seen, []);
});

test('a later target-local before-change hook can invalidate an earlier document or its external authority', t => {
  const a = buffer('checked earlier', 'text A'), z = buffer('checked with hook', 'text Z');
  Ed.setWindowBuffer(z);
  ev(`(define checked-hook-runs 0)
      (setq-local before-change-functions (list (lambda (a z)
        (set! checked-hook-runs (+ checked-hook-runs 1))
        (put-text-property 2 4 'read-only #t (get-buffer "checked earlier")))))`);
  Ed.setWindowBuffer(a);
  const rejected = () => Ed.applyWorkspaceOps([{ b: a, ops: [[2, 0, '+']] }, { b: z, ops: [[0, 1, '-']] }], null);
  const before = [state(a), state(z)];
  assert.throws(rejected, /read.only/i); assert.equal(ev('checked-hook-runs'), 1);
  assert.deepEqual([state(a), state(z)], before);
  const prior = Ed.hooks.checkEdit;
  let leased = true;
  Ed.hooks.checkEdit = (b: Edwin, ...args: unknown[]) => { prior?.(b, ...args); if (b === z) leased = false; };
  t.after(() => { Ed.hooks.checkEdit = prior; });
  assert.throws(() => Ed.applyWorkspaceOps([{ b: a, ops: [[4, 0, '!']] }, { b: z, ops: [[0, 1, '-']] }], null,
    () => { if (!leased) throw Error('expired lease'); }), /expired lease/);
  assert.deepEqual([state(a), state(z)], before);
});

test('a signalled before-change refuses the batch, including with ordinary hook inhibition', () => {
  const a = buffer('checked unless vetoed', 'abc'), z = buffer('checked veto', 'xyz');
  Ed.setWindowBuffer(z);
  ev(`(setq-local before-change-functions (list (lambda (a z) (user-error "document locked"))))`);
  const before = [state(a), state(z)], inhibit = E.inhibitModHooks;
  E.inhibitModHooks = true;
  try {
    assert.throws(() => Ed.applyWorkspaceOps([{ b: a, ops: [[0, 1, 'A']] }, { b: z, ops: [[0, 1, 'Z']] }], null), /document locked/);
  } finally { E.inhibitModHooks = inhibit; }
  assert.deepEqual([state(a), state(z)], before);
});

test('a direct checked apply to the current buffer owns one undo group, and an identical plan owns none', async () => {
  const a = buffer('checked direct undo', 'ab cd'); Ed.setWindowBuffer(a);
  const before = state(a);
  Ed.applyWorkspaceOps([{ b: a, ops: [[3, 2, 'cd']] }], a);
  assert.deepEqual(state(a), before);
  Ed.applyWorkspaceOps([{ b: a, ops: [[3, 2, 'C'], [0, 2, 'A']] }], a);
  assert.equal(a.text, 'A C');
  await Ed.runCommand(L.intern('undo'));
  assert.equal(a.text, 'ab cd');
});

for (const kind of ['fence', 'list']) test(`${kind}: checked callback sees published point, narrowing, properties and text after source hooks`, async t => {
  const raw = '> ```scheme\n> alpha\n> beta\n> ```\n';
  const { source, view: fence } = await openNote(raw, raw.indexOf('alpha'));
  const start = raw.indexOf('alpha'), view = kind === 'fence' ? fence : Ed.makeExcerptList('checked range', [{ source, start, end: start + 5 }]);
  Ed.setWindowBuffer(view); view.pt = 4; Ed.restrictBuffer(view, 1, 5);
  const before = state(source), text = view.text;
  const edited = Ed.hooks.checkEdit;
  let checked = false, callbackSawHook = false;
  Ed.hooks.checkEdit = (b: Edwin, ...args: unknown[]) => { edited?.(b, ...args); if (b === source) checked = true; };
  t.after(() => { Ed.hooks.checkEdit = edited; });
  const writer = kind === 'fence' ? Ed.applyCheckedExcerptOps : Ed.applyCheckedListOps;
  assert.throws(() => writer(view, [[1, 0, 'long']], () => {
    assert.equal(view.text, text); assert.equal(view.pt, 4); assert.deepEqual(view.restriction, { s: 1, e: 5 });
    Ed.checkDocumentRange(view, 1, 5);
    if (checked) { callbackSawHook = true; throw Error('stale authority'); }
  }), /stale authority/);
  assert.ok(callbackSawHook); assert.deepEqual(state(source), before); assert.equal(view.pt, 4);
});

test('protected hidden row prefix cannot be crossed by an original fence range or rewritten by whole-row projection', async () => {
  const raw = '> ```scheme\n> alpha\n> beta\n> gamma\n> ```\n';
  const { view, source } = await openNote(raw, raw.indexOf('alpha'));
  const prefix = raw.indexOf('> beta'); protect(source, prefix, prefix + 2);
  assert.throws(() => Ed.checkDocumentRange(view, 0, view.text.indexOf('gamma')), /read.only/i);
  // Row-start/row-start replacement physically consumes the first prefix too,
  // even when encoding puts the same bytes back.
  const before = state(source);
  E.inhibitRO = true;
  try { assert.throws(() => Ed.applyCheckedExcerptOps(view, [[6, 5, 'xx\n']], () => {}), /read.only/i); }
  finally { E.inhibitRO = false; }
  assert.deepEqual(state(source), before);
});
