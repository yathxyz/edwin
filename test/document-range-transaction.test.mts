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

test('a later physical splice failure restores both sources and publishes no change', t => {
  const raw = 'abcd\r\n'.repeat(3200) + 'tail\rfin\n';
  const a = buffer('physical atomic A', raw), z = buffer('physical atomic Z', raw);
  Ed.setWindowBuffer(a);
  const marker = a.marker(2), before = [state(a), state(z)], observed: string[] = [];
  const metadata = (b: Edwin) => [b.log.slice(), b.rope.ch.slice(), b.rope.nl.slice(), b.rope.cr.slice(),
    b.rope.lineOf(16000, true), b.rope.lineStart(3190, true), b.rope.newlines()];
  const original = [metadata(a), metadata(z)];
  const edited = Ed.hooks.edited;
  Ed.hooks.edited = (b: Edwin, ...args: unknown[]) => { if (b === a || b === z) observed.push(b.text); edited?.(b, ...args); };
  t.after(() => { Ed.hooks.edited = edited; });
  const splice = z.rope.splice;
  // Fail *after* mutating the second rope, even its line index. Replaying only
  // the successful earlier splice would still leave this target inconsistent.
  z.rope.splice = (...args: unknown[]) => { splice.apply(z.rope, args); z.rope.fix(); throw Error('injected splice failure'); };
  try {
    assert.throws(() => Ed.applyWorkspaceOps([{ b: a, ops: [[0, 9000, '!']] }, { b: z, ops: [[600, 9000, '?\r\n']] }], a), /injected/);
  } finally { z.rope.splice = splice; }
  assert.deepEqual([state(a), state(z)], before); assert.equal(marker.pos, 2); assert.deepEqual(observed, []);
  assert.deepEqual([metadata(a), metadata(z)], original);
});

for (const initiator of [0, 1]) test(`linked workspace undo from participant ${initiator}, redo from its peer`, () => {
  const a = buffer(`linked A${initiator}`, 'abc'), z = buffer(`linked Z${initiator}`, 'xyz'), members = [a, z];
  Ed.setWindowBuffer(a);
  const marker = z.marker(2);
  Ed.applyWorkspaceOps([{ b: a, ops: [[1, 2, '!']] }, { b: z, ops: [[1, 2, '?']] }], a);
  Ed.undoStep(members[initiator]);
  assert.deepEqual([a.text, z.text, marker.pos], ['abc', 'xyz', 2]);
  Ed.redoStep(members[1 - initiator]);
  assert.deepEqual([a.text, z.text, marker.pos], ['a!', 'x?', 1]);
});

test('linked undo refuses with the divergent buffer name, without moving either member', () => {
  const a = buffer('linked clean', 'abc'), z = buffer('linked divergent', 'xyz');
  Ed.setWindowBuffer(a);
  Ed.applyWorkspaceOps([{ b: a, ops: [[0, 1, 'A']] }, { b: z, ops: [[0, 1, 'X']] }], a);
  Ed.applyWorkspaceOps([{ b: z, ops: [[0, 0, '.']] }], null);
  const before = [state(a), state(z)];
  assert.throws(() => Ed.undoStep(a), /linked divergent/);
  assert.deepEqual([state(a), state(z)], before);
  Ed.undoStep(z); Ed.undoStep(a);
  assert.deepEqual([a.text, z.text], ['abc', 'xyz']);
});

test('a checked before-hook cannot leave an insertion, even in a third buffer', () => {
  const a = buffer('hook refusal A', 'abc'), z = buffer('hook refusal Z', 'xyz'), other = buffer('hook third', 'text');
  Ed.setWindowBuffer(a);
  ev(`(setq-local before-change-functions (list (lambda args
    (with-current-buffer "hook third" (insert "!"))
    (insert "?"))))`);
  const m = other.marker(2), before = [a, z, other].map(state);
  assert.throws(() => Ed.applyWorkspaceOps([{ b: a, ops: [[0, 1, 'A']] }, { b: z, ops: [[0, 1, 'X']] }], a));
  assert.deepEqual([a, z, other].map(state), before); assert.equal(m.pos, 2);
});

test('a signalled after-hook rolls back the plan and all hook writes before observers', t => {
  const a = buffer('post refusal A', 'abc'), z = buffer('post refusal Z', 'xyz'), other = buffer('post third', 'other');
  Ed.setWindowBuffer(a);
  ev(`(setq-local after-change-functions (list (lambda args
    (insert "!") (with-current-buffer "post third" (insert "?")) (user-error "post veto"))))`);
  const before = [a, z, other].map(state), marker = other.marker(2), notices: string[] = [];
  const edited = Ed.hooks.edited;
  Ed.hooks.edited = (b: Edwin, ...args: unknown[]) => { if ([a, z, other].includes(b)) notices.push(b.text); edited?.(b, ...args); };
  t.after(() => { Ed.hooks.edited = edited; });
  assert.throws(() => Ed.applyWorkspaceOps([{ b: a, ops: [[0, 1, 'A']] }, { b: z, ops: [[0, 1, 'Z']] }], a), /post veto/);
  assert.deepEqual([a, z, other].map(state), before); assert.equal(marker.pos, 2); assert.deepEqual(notices, []);
});

test('an off-current checked edit keeps prior history and includes synchronous after-hook edits', () => {
  const a = buffer('single owner', 'owner'), z = buffer('single target', 'xyz');
  Ed.setWindowBuffer(z);
  Ed.applyWorkspaceOps([{ b: z, ops: [[0, 0, '-']] }], null);
  ev(`(setq-local after-change-functions (list (lambda args
    (setq-local after-change-functions '()) (goto-char (point-max)) (insert "!"))))`);
  Ed.setWindowBuffer(a);
  Ed.applyWorkspaceOps([{ b: z, ops: [[1, 1, 'X']] }], a);
  assert.equal(z.text, '-Xyz!');
  Ed.undoStep(z); assert.equal(z.text, '-xyz');
  Ed.undoStep(z); assert.equal(z.text, 'xyz');
});

for (const kind of ['fence', 'list']) test(`${kind}: failed checked source hook leaves source and display untouched`, async () => {
  const raw = '```scheme\nalpha\n```\n', start = raw.indexOf('alpha');
  const { source, view: fence } = await openNote(raw, start);
  const view = kind === 'fence' ? fence : Ed.makeExcerptList('failed checked range', [{ source, start, end: start + 5 }]);
  Ed.setWindowBuffer(source);
  ev(`(setq-local after-change-functions (list (lambda args (insert "!") (user-error "mapped veto"))))`);
  Ed.setWindowBuffer(view); view.pt = 3;
  const marker = view.marker(3), before = [state(source), state(view)];
  const writer = kind === 'fence' ? Ed.applyCheckedExcerptOps : Ed.applyCheckedListOps;
  assert.throws(() => writer(view, [[1, 2, '.']], () => {}), /mapped veto/);
  assert.deepEqual([state(source), state(view)], before); assert.equal(marker.pos, 3);
});

test('a failed linked replay preserves both undo positions and marker recovery for retry', () => {
  const a = buffer('linked retry A', 'abcd'), z = buffer('linked retry Z', 'wxyz');
  const ma = a.marker(2), mz = z.marker(2);
  Ed.applyWorkspaceOps([{ b: a, ops: [[1, 2, 'A']] }, { b: z, ops: [[1, 2, 'Z']] }], null);
  const before = [state(a), state(z)], splice = z.rope.splice;
  z.rope.splice = () => { throw Error('undo splice'); };
  try { assert.throws(() => Ed.undoStep(a), /undo splice/); }
  finally { z.rope.splice = splice; }
  assert.deepEqual([state(a), state(z)], before); assert.deepEqual([ma.pos, mz.pos], [1, 1]);
  Ed.undoStep(z); assert.deepEqual([a.text, z.text, ma.pos, mz.pos], ['abcd', 'wxyz', 2, 2]);
});

for (const context of ['command', 'callback']) test(`${context}: refusal cannot finalize an earlier pending insert group`, async () => {
  const b = buffer('pending ' + context, 'abc'); Ed.setWindowBuffer(b);
  const pending = b.pendingUndo = Ed.snap(b);
  Ed.applyOps(b, [[0, 0, 'earlier ']]); b.modified = true;
  const before = state(b);
  ev(`(setq-local before-change-functions (list (lambda args (insert "no"))))`);
  const write = () => { Ed.applyWorkspaceOps([{ b, ops: [[0, 1, 'E']] }], b); return false; };
  if (context === 'command') {
    L.CMD('refused-pending-document-edit', '', '', '', write);
    await Ed.runCommand(L.intern('refused-pending-document-edit'));
  } else Ed.runCallback(write);
  assert.deepEqual(state(b), before); assert.equal(b.pendingUndo, pending);
});

for (const kind of ['fence', 'list']) test(`${kind}: checked source hook and plan undo together without losing earlier history`, async () => {
  const raw = '```scheme\nalpha\n```\n', start = raw.indexOf('alpha');
  const { source, view: fence } = await openNote(raw, start);
  Ed.applyWorkspaceOps([{ b: source, ops: [[start + 5, 0, 's']] }], null);
  const view = kind === 'fence' ? fence : Ed.makeExcerptList('checked hook undo', [{ source, start, end: start + 6 }]);
  Ed.setWindowBuffer(source);
  ev(`(setq-local after-change-functions (list (lambda args
    (setq-local after-change-functions '()) (goto-char ${start + 2}) (insert "!"))))`);
  Ed.setWindowBuffer(view); view.pt = 4;
  const marker = view.marker(4), writer = kind === 'fence' ? Ed.applyCheckedExcerptOps : Ed.applyCheckedListOps;
  writer(view, [[2, 1, '.']], () => {});
  assert.equal(view.text.trimEnd(), 'a!l.has'); assert.equal(marker.pos, 5);
  Ed.setWindowBuffer(source); Ed.undoStep(source);
  assert.equal(source.text, raw.replace('alpha', 'alphas')); assert.equal(marker.pos, 4);
  Ed.undoStep(source); assert.equal(source.text, raw);
});

test('a shared participant is refused before hooks; a hook cannot leak writes into a replica', () => {
  const a = buffer('checked local participant', 'a'), replica = buffer('checked replica', 'replica');
  Ed.setWindowBuffer(a);
  ev(`(define local-check-count 0)
      (setq-local before-change-functions (list (lambda args (set! local-check-count (+ 1 local-check-count)))))
      (setq-local after-change-functions (list (lambda args (with-current-buffer "checked replica" (insert "!")))))`);
  replica.shared = true;
  const before = [state(a), state(replica)];
  try {
    assert.throws(() => Ed.applyWorkspaceOps([{ b: a, ops: [[0, 1, 'A']] }, { b: replica, ops: [[0, 1, 'R']] }], a));
    assert.equal(ev('local-check-count'), 0); assert.deepEqual([state(a), state(replica)], before);
    assert.throws(() => Ed.applyWorkspaceOps([{ b: a, ops: [[0, 1, 'A']] }], a), /local source/);
    assert.equal(ev('local-check-count'), 1); assert.deepEqual([state(a), state(replica)], before);
  } finally { replica.shared = false; }
});

test('a hook-only local participant has the same linked undo and redo as a named source', () => {
  const a = buffer('checked named participant', 'a'), other = buffer('checked hook participant', 'other');
  Ed.setWindowBuffer(a);
  ev(`(setq-local after-change-functions (list (lambda args (setq-local after-change-functions '())
    (with-current-buffer "checked hook participant" (goto-char 2) (insert "!")))))`);
  Ed.applyWorkspaceOps([{ b: a, ops: [[0, 1, 'A']] }], a);
  assert.deepEqual([a.text, other.text], ['A', 'o!ther']);
  Ed.undoStep(other); assert.deepEqual([a.text, other.text], ['a', 'other']);
  Ed.redoStep(a); assert.deepEqual([a.text, other.text], ['A', 'o!ther']);
});

test('a neutral pending group does not replace the earlier undo tree at publication', () => {
  const b = buffer('checked neutral pending', 'start');
  Ed.applyWorkspaceOps([{ b, ops: [[0, 0, 'old ']] }], null);
  b.pendingUndo = Ed.snap(b);
  Ed.applyOps(b, [[0, 0, 'x'], [0, 1, '']]);
  Ed.applyWorkspaceOps([{ b, ops: [[0, 0, 'new ']] }], null);
  Ed.undoStep(b); assert.equal(b.text, 'old start');
  Ed.undoStep(b); assert.equal(b.text, 'start');
});

test('a caught before-hook refusal restores explicit marker bindings and third-buffer point', () => {
  const a = buffer('checked bindings', 'one'), other = buffer('checked bindings other', 'other');
  Ed.setWindowBuffer(a);
  const m = a.marker(2), mark = other.pt; L.set('checked-binding-marker', m);
  ev(`(setq-local before-change-functions (list (lambda args
    (with-current-buffer "checked bindings other"
      (goto-char 2) (set-marker checked-binding-marker (point))
      (set-marker-insertion-type checked-binding-marker #t)
      (guard (e (else #f)) (insert "no"))))))`);
  assert.throws(() => Ed.applyWorkspaceOps([{ b: a, ops: [[0, 1, 'O']] }], a), /may not modify text/);
  assert.deepEqual([a.text, other.text, other.pt], ['one', 'other', mark]);
  assert.equal(m.buffer, a); assert.equal(m.pos, 2); assert.equal(m.type, 'before');
  assert.ok(a.markers.has(m)); assert.ok(!other.markers.has(m));
});
