import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeFileSync } from 'node:fs';
import { excerptFixture } from './excerpt-fixture.mts';
import type { Edwin } from './headless.mts';

const { ed, Ed, E, L, ev, command } = await excerptFixture();
const { EdExcerptLists: maps, Rope } = globalThis as unknown as { EdExcerptLists: Edwin; Rope: Edwin };
let serial = 0;
function owner(text: string) {
  const b = Ed.getBufferCreate(`list-owner-${++serial}`);
  b.text = text;
  return b;
}
const piece = (source: Edwin, start: number, end: number) => ({ source, start, end });
const viewOf = (...pieces: (string | ReturnType<typeof piece>)[]) => Ed.makeExcerptList('Ordered slices', pieces);

test('ordered overlapping occurrences, synthetic seams and lexical gaps share one UTF-16 reader', () => {
  const a = owner('hideA😀\r\nbc!tail'), b = owner('XY!');
  const before = E.current;
  const view = viewOf('#', piece(a, 4, 11), '|', piece(b, 1, 3), piece(a, 9, 11));
  assert.equal(E.current, before);
  const r = view.excerptList, expected = '#A😀\r\nbc|Y!bc';
  assert.equal(r.toString(), expected);
  assert.equal(r.slice(-7), expected.slice(-7));
  assert.equal(r.substring(9, 6), expected.substring(9, 6));
  assert.equal(r.codePointAt(2), expected.codePointAt(2));
  assert.equal(r.indexOf('\r\nbc|Y'), 4);
  assert.equal(r.lastIndexOf('bc'), 11);
  assert.equal(r.indexOf('\n', 5), 5);
  assert.equal(r.lastIndexOf('\n', 4), -1);
  assert.equal(r.newlines(), 1);
  assert.equal(r.lineOf(5), 1);
  assert.equal(r.lineOf(6), 2);
  assert.equal(r.lineStart(10), 6);
  assert.deepEqual(r.positions(a, 10), [7, 12]);
  assert.deepEqual(r.positions(a, 6), []); // gap between emoji halves
  assert.deepEqual(r.positions(a, 8), []); // gap inside CRLF
  for (const p of [-1, 0, 3, 5, 8, 14]) assert.equal(r.location(p), null);
  const first = r.location(7), second = r.location(12);
  assert.equal(first.source, a);
  assert.equal(second.source, a);
  assert.equal(first.pos, second.pos);
  assert.notEqual(first.id, second.id);
  assert.deepEqual(r.location(8, 'left'), { ...first, pos: 11 });
  assert.equal(r.location(11, 'left').source, b);
  assert.deepEqual(r.location(13), { ...second, pos: 11 });
  const spans: unknown[][] = [];
  r.spans(6, 13, (...span: unknown[]) => spans.push(span));
  assert.deepEqual(spans, [[a, 9, 6, 2], [null, 0, 8, 1], [b, 1, 9, 2], [a, 9, 11, 2]]);

  const seams = viewOf('\r', '\n', '\ud83d', '\ude00');
  assert.equal(seams.text, '\r\n😀');
  assert.equal(seams.rope.indexOf('\n😀'), 1);
  assert.equal(seams.rope.codePointAt(2), 0x1f600);
  assert.equal(seams.rope.newlines(), 1);
});

test('source batches preserve biased endpoints, ordered repeats, empty anchors and view point', () => {
  const a = owner('0abc!'), b = owner('XYZ');
  const view = viewOf(piece(a, 1, 4), '|', piece(b, 1, 2), '|', piece(a, 1, 4));
  const r = view.excerptList, first = r.location(1).id, last = r.location(7).id;
  const empty = viewOf(piece(b, 3, 3));
  const emptyId = empty.excerptList.location(0).id;
  view.pt = 7;
  Ed.applyOps(a, [[0, 0, '\n'], [2, 0, '<'], [6, 0, '>'], [4, 1, 'BB']], 'remote');
  assert.equal(view.text, '<aBBc>|Y|<aBBc>');
  assert.equal(view.rope.lineOf(12), 1);
  assert.equal(view.pt, 13);
  assert.deepEqual(r.positions(a, 4), [2, 11]);
  assert.equal(r.location(2).id, first);
  assert.equal(r.location(11).id, last);
  Ed.applyWorkspaceOps([{ b, ops: [[3, 0, '?'], [1, 0, ':']] }], null);
  assert.equal(empty.text, '?');
  assert.equal(empty.excerptList.location(0).id, emptyId);
  assert.equal(view.text, '<aBBc>|:Y|<aBBc>');
});

test('a source undo restores exact marker bounds after a partially overlapping deletion', async () => {
  const a = owner('0123456789');
  Ed.setWindowBuffer(a);
  const view = viewOf(piece(a, 4, 8));
  const point = view.excerptList.location(0);
  ev('(define-command (ordered-map-delete) (interactive) (delete-region 3 7))');
  await command('ordered-map-delete');
  assert.equal(view.text, '67');
  await command('undo');
  assert.equal(view.text, '4567');
  assert.deepEqual(view.excerptList.location(0), point);
});

test('a whole-text diff cannot distinguish the first of two identical hits', () => {
  const a = owner('intro\nbody\nbody\nout\n'), view = viewOf(piece(a, 6, 11));
  Ed.applyLineDiff(a, 'intro\nbody\nout\n', 'disk');
  Ed.applyOps(a, [[6, 0, '!']], 'remote');
  assert.equal(view.text, '[unavailable]');
  assert.equal(view.excerptList.location(0), null);
});

test('restriction masks only inaccessible units and clipping never exposes half a pair', () => {
  const a = owner('!a😀\r\nbc?');
  const view = viewOf(piece(a, 1, 8), '/', piece(a, 1, 8)), r = view.excerptList;
  const id = r.location(5).id;
  Ed.restrictBuffer(a, 3, 7); // after the high surrogate, through b
  assert.equal(view.text, '   \r\nb /   \r\nb ');
  assert.equal(r.location(2), null);
  assert.equal(r.location(3).pos, 4);
  assert.equal(r.newlines(), 2);
  assert.equal(r.lineStart(3), 13);
  assert.deepEqual(r.positions(a, 6), [5, 13]);
  Ed.restrictBuffer(a, 5, 8); // after CR, through c
  assert.equal(view.text, '     bc/     bc');
  assert.equal(r.indexOf('\n'), -1);
  assert.equal(r.newlines(), 0);
  assert.equal(r.location(5).id, id);
  Ed.restrictBuffer(a);
  assert.equal(view.text, 'a😀\r\nbc/a😀\r\nbc');
  assert.equal(r.location(5).id, id);
});

test('remembered affinity does not make the last gap of a fully masked occurrence editable', async () => {
  const a = owner('body tail'), view = viewOf(piece(a, 0, 4));
  Ed.setWindowBuffer(view);
  ev('(evil-emacs-state)');
  view.pt = 4;
  const occ = view.excerptList.occurrenceAt(4, 'left');
  Ed.focusListSide(view, 'left');
  Ed.restrictBuffer(a, 4, a.rope.length); // the remembered gap now touches only inaccessible units
  assert.equal(view.excerptList.occurrence(occ.id), null);
  assert.equal(Ed.listOccurrence(view), null);
  await ed.type('X');
  assert.equal(a.text, 'body tail');
  assert.equal(view.text, '    ');
});

test('early source hooks see a coherent synthetic mask instead of unpublished coordinates', t => {
  const a = owner('one\ntwo'), b = owner('keep\n'), view = viewOf(piece(a, 0, 7), piece(b, 0, 5));
  Ed.setWindowBuffer(a);
  L.set('ordered-map-hook-view', view);
  const inOwner = (body: string) => L.call('%with-current-buffer', [a, ev(`(lambda () ${body})`)]);
  ev(`(define ordered-map-hook-values #f)
      (define (ordered-map-look . args)
        (set! ordered-map-hook-values
          (with-current-buffer ordered-map-hook-view
            (list (buffer-string) (line-number-at-pos (point-max)) (projection-location ordered-map-hook-view 1)))))`);
  inOwner("(make-local-variable 'after-change-functions) (add-hook! 'after-change-functions ordered-map-look)");
  t.after(() => inOwner("(remove-hook! 'after-change-functions ordered-map-look)"));
  Ed.applyOps(a, [[4, 0, '!']], 'remote');
  assert.deepEqual(L.arr(ev('ordered-map-hook-values')), ['       keep\n', 2, false], E.echo);
  assert.equal(view.text, 'one\n!twokeep\n');
  assert.equal(view.excerptList.location(4).source, a);
});

test('an edit reentered before publication comes after the edit it followed', t => {
  const a = owner('xxbody'), view = viewOf(piece(a, 2, 6));
  Ed.setWindowBuffer(a);
  ev(`(define (ordered-map-reenter . args) (save-excursion (goto-char (point-max)) (insert "!")))
      (make-local-variable 'after-change-functions)
      (add-hook! 'after-change-functions ordered-map-reenter)`);
  t.after(() => ev("(remove-hook! 'after-change-functions ordered-map-reenter)"));
  Ed.applyOps(a, [[0, 0, '?']], 'remote');
  assert.equal(a.text, '?xxbody!');
  const b = owner('xxbody'), apart = viewOf(piece(b, 2, 6));
  Ed.applyOps(b, [[0, 0, '?']], 'remote'); Ed.applyOps(b, [[7, 0, '!']], 'remote');
  assert.equal(view.text, apart.text);
  assert.equal(view.excerptList.location(0).pos, 3);
});

test('destructive replacement never retargets an adjacent occurrence or the caret', () => {
  const a = owner('gone stay'), view = viewOf(piece(a, 0, 4), piece(a, 5, 9));
  const r = view.excerptList, survivor = r.location(4);
  view.pt = 2;
  Ed.applyOps(a, [[0, 5, 'gone again ']], 'remote');
  assert.equal(view.text, '[unavailable]stay');
  assert.equal(view.pt, 0);
  assert.equal(r.location(view.pt), null);
  assert.equal(r.location(13).id, survivor.id);
  assert.equal(r.location(13).pos, 'gone again '.length);
});

test('killing views frees anchors, and reinstalling or reopening a source never revives a retired piece', () => {
  const a = owner('body');
  const before = a.markers.size;
  const discarded = viewOf(piece(a, 0, 4), piece(a, 0, 4));
  const view = viewOf(piece(a, 0, 4));
  L.call('kill-buffer', [discarded]);
  assert.equal(a.markers.size, before + 2);
  Ed.resetLocalText(a, new Rope('body'));
  assert.equal(view.text, '[unavailable]');
  assert.equal(a.markers.size, before);
  const live = viewOf(piece(a, 0, 4));
  const name = a.name;
  L.call('kill-buffer', [a]);
  const reopened = Ed.getBufferCreate(name);
  reopened.text = 'body';
  assert.equal(live.text, '[unavailable]');
  assert.equal(live.excerptList.location(0), null);
  assert.deepEqual(live.excerptList.positions(reopened, 0), []);
});

test('explicit disk reload retires even a byte-identical occurrence', async () => {
  const path = Ed.host.files.resolve('list-reload.txt');
  writeFileSync(path, 'body');
  const a = L.call('find-file', [path]), view = viewOf(piece(a, 0, 4));
  await command('revert-buffer');
  assert.equal(a.text, 'body');
  assert.equal(view.text, '[unavailable]');
});

test('invalid recipes install no anchors, do not split lexical units and cannot nest', () => {
  const a = owner('a😀\r\nb'), before = a.markers.size;
  for (const start of [2, 4, 7]) assert.throws(() => viewOf(piece(a, 0, 1), piece(a, start, start)), /Invalid excerpt bounds/);
  assert.equal(a.markers.size, before);
  const view = viewOf(piece(a, 0, 1));
  assert.throws(() => viewOf(piece(view, 0, 1)), /ordinary live source/);
  assert.throws(() => viewOf(...Array.from({ length: maps.limits.occurrences + 1 }, () => piece(a, 0, 1))), /Too many excerpt list occurrences/);
  assert.throws(() => viewOf('x'.repeat(maps.limits.literalUnits), '!'), /Too much excerpt list literal text/);
  assert.throws(() => viewOf(...Array(maps.limits.pieces + 1).fill('')), /Too many excerpt list pieces/);
});

test('accessibility and seam affinity resolve occurrence identity, including coincident empty slots', () => {
  const a = owner('abc'), b = owner('xyz'), c = owner('789');
  const list = viewOf(piece(a, 0, 3), piece(a, 3, 3), piece(c, 1, 1), piece(b, 0, 3), '|', piece(a, 0, 1)).excerptList;
  const left = list.occurrenceAt(3, 'left'), right = list.occurrenceAt(3);
  assert.equal(left.source, a);
  assert.equal(right.source, b);
  assert.deepEqual(list.occurrence(left.id), { source: a, id: left.id, start: 0, end: 3, base: 0, lo: 0, hi: 3 });
  const e1 = list.emptyOccurrenceAt(3), e2 = list.emptyOccurrenceAt(3, 'left');
  assert.deepEqual(e1, { source: a, id: e1.id, start: 3, end: 3, base: 3, lo: 3, hi: 3 });
  assert.equal(e2.source, c);
  assert.equal(list.emptyOccurrenceAt(2), null);
  assert.deepEqual(list.occurrenceAt(3, 'left', e2.id), e2);
  assert.deepEqual(list.occurrenceAt(2, 'left', e2.id), left);
  assert.equal(list.occurrenceAt(6), null);
  assert.deepEqual(list.sources(), [a, c, b]);
  Ed.restrictBuffer(c, 2, 3);
  assert.equal(list.occurrence(e2.id), null);
  assert.deepEqual(list.occurrenceAt(3, 'right', e2.id), right);
  assert.deepEqual(list.emptyOccurrenceAt(3, 'left'), e1);

  const ordered = viewOf(piece(a, 0, 1), piece(b, 0, 1), piece(a, 2, 3)).excerptList;
  assert.deepEqual(ordered.sources(), [a, b]);
  Ed.applyOps(a, [[0, 1, '']], 'remote');
  assert.deepEqual(ordered.sources(), [b, a]); // discard A's old first hit, keep its last
});

function assertReader(reader: Edwin, text: string) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === '\n') starts.push(i + 1);
  assert.equal(reader.length, text.length);
  assert.equal(reader.valueOf(), text);
  assert.equal(reader.slice(1, -1), text.slice(1, -1));
  assert.equal(reader.substring(5, 1), text.substring(5, 1));
  assert.equal(reader.newlines(), starts.length - 1);
  for (let p = -1; p <= text.length + 1; p++) {
    assert.equal(reader.charAt(p), text.charAt(p));
    assert.equal(reader.at(p), text[p]);
    assert.equal(reader.charCodeAt(p), text.charCodeAt(p));
    assert.equal(reader.codePointAt(p), text.codePointAt(p));
    assert.equal(reader.lineOf(p), starts.filter(at => at <= Math.max(0, p)).length);
    assert.equal(reader.indexOf('\n', p), text.indexOf('\n', p));
    assert.equal(reader.lastIndexOf('\n', p), text.lastIndexOf('\n', p));
  }
  for (let n = 0; n <= starts.length + 1; n++) {
    assert.equal(reader.lineStart(n), starts[Math.min(starts.length, Math.max(1, n)) - 1]);
  }
}

test('a live draft reader replaces only one occurrence and searches through its moving seams', () => {
  const a = owner('P\nb😀\rQ');
  const list = viewOf('H\r', piece(a, 1, 6), '\n/', piece(a, 1, 6), '!').excerptList;
  const body = a.rope.stage(1, 6).local, draft = list.draftReader(list.occurrenceAt(3), body);
  assertReader(draft, 'H\r\nb😀\r\n/\nb😀\r!');
  assert.equal(draft.indexOf('\r\nb'), 1);
  assert.equal(draft.lastIndexOf('😀\r\n/'), 4);
  body.splice(0, body.length, 'X\r\n');
  assertReader(draft, 'H\rX\r\n\n/\nb😀\r!');
  assert.equal(draft.indexOf('\rX'), 1);
  assert.equal(draft.lastIndexOf('\n\n/'), 4);
  body.splice(0, body.length, '');
  assertReader(draft, 'H\r\n/\nb😀\r!');
  assert.equal(draft.lastIndexOf('\r\n/'), 1);
  assert.equal(list.toString(), 'H\r\nb😀\r\n/\nb😀\r!');

  const empty = viewOf('L', piece(a, 0, 0), 'R').excerptList;
  const slot = new Rope(), filling = empty.draftReader(empty.emptyOccurrenceAt(1), slot);
  assertReader(filling, 'LR');
  slot.splice(0, 0, '😀\r\n');
  assertReader(filling, 'L😀\r\nR');
  assert.equal(filling.indexOf('\nR'), 4);
});

test('drafts keep the original mask widths and index a long unflattened body', () => {
  const row = '0123456789\r\n', count = 8192, head = 'hidden\r\n', tail = '\r\nsecret';
  const a = owner(head + row.repeat(count) + tail);
  Ed.restrictBuffer(a, head.length, a.rope.length - tail.length);
  const list = viewOf('before\n', piece(a, 0, a.rope.length), '\nafter').excerptList;
  const base = 'before\n'.length, first = base + head.length;
  const occ = list.occurrenceAt(first), body = a.rope.stage(occ.start, occ.end).local;
  assert.equal(list.occurrenceAt(first, 'left'), null);
  assert.equal(occ.lo, head.length);
  assert.equal(occ.hi, head.length + count * row.length);
  const vis = list.draftReader(occ, body), flattens = Rope.flattens;
  body.splice(head.length, row.length, 'NEW\n\n');
  assert.equal(vis.slice(base - 2, first + 7), 'e\n' + ' '.repeat(head.length) + 'NEW\n\n01');
  assert.equal(vis.charAt(first - 1), ' ');
  assert.equal(vis.lineStart(4), first + 5);
  assert.equal(vis.newlines(), count + 3);
  assert.equal(vis.lineOf(vis.length), count + 4);
  assert.equal(vis.lastIndexOf('9\r\n '), vis.length - '\nafter'.length - tail.length - 3);
  assert.equal(vis.slice(-tail.length - 6), ' '.repeat(tail.length) + '\nafter');
  assert.equal(vis.indexOf('hidden'), -1);
  assert.equal(vis.indexOf('secret'), -1);
  assert.equal(Rope.flattens, flattens);
});

test('only an exact authorized publication retains a deliberately deleted slot and its duplicates', t => {
  const a = owner('!whole?'), b = owner('other');
  const view = viewOf(piece(a, 1, 6), '/', piece(a, 1, 6), '|', piece(a, 2, 5), '|', piece(b, 0, 5));
  const list = view.excerptList, first = list.occurrenceAt(0), last = list.occurrenceAt(6);
  const notices: unknown[] = [];
  const sibling = maps.create([piece(a, 1, 6)], (edits: unknown) => notices.push(edits));
  t.after(() => sibling.dispose());
  const other = sibling.occurrenceAt(0);
  const previous = Ed.hooks.edited;
  Ed.hooks.edited = (buffer: unknown, edit: unknown, batch?: { ops: unknown }) => {
    previous?.(buffer, edit, batch);
    if (buffer === a && batch) maps.authorize(batch.ops, first.id);
  };
  try { Ed.applyWorkspaceOps([{ b: a, ops: [[1, 5, '']] }], null); }
  finally { Ed.hooks.edited = previous; }
  assert.equal(view.text, '/|[unavailable]|other');
  assert.equal(list.occurrenceAt(0, 'right', first.id).end, 1);
  assert.equal(list.occurrenceAt(1, 'right', last.id).end, 1);
  assert.equal(sibling.occurrence(other.id).end, 1);
  assert.deepEqual(notices, [[[0, 5, 0, other.id]]]);

  Ed.applyOps(a, [[1, 0, 'new']], 'remote');
  assert.equal(view.text, 'new/new|[unavailable]|other');
  maps.authorize([[1, 'new', 'replacement']], first.id); // same values, not the array being published
  Ed.applyOps(a, [[1, 3, 'replacement']], 'remote');
  assert.equal(view.text, '[unavailable]/[unavailable]|[unavailable]|other');
  assert.equal(list.occurrence(first.id), null);
  assert.equal(sibling.occurrence(other.id), null);
});

test('a different whole replacement reentered from publication gets no grant', t => {
  const a = owner('<body>'), seen: string[] = [];
  const list = maps.create([piece(a, 1, 5)], () => {
    if (seen.length) return;
    seen.push(list.toString());
    Ed.applyOps(a, [[1, 3, 'external']], 'remote');
  });
  t.after(() => list.dispose());
  const original = list.occurrenceAt(0), previous = Ed.hooks.edited;
  Ed.hooks.edited = (buffer: unknown, edit: unknown, batch?: { ops: unknown }) => {
    previous?.(buffer, edit, batch);
    if (buffer === a && batch) maps.authorize(batch.ops, original.id);
  };
  try { Ed.applyWorkspaceOps([{ b: a, ops: [[1, 4, 'new']] }], null); }
  finally { Ed.hooks.edited = previous; }
  assert.deepEqual(seen, ['new']);
  assert.equal(a.text, '<external>');
  assert.equal(list.toString(), '[unavailable]');
  assert.equal(list.occurrence(original.id), null);
});

test('retirement after a disk merge keeps a single-line reason, without retaining live membership', () => {
  const a = Ed.getBufferCreate(`merged\nowner-${++serial}`);
  a.text = 'a\nb';
  const list = viewOf(piece(a, 0, 3), '\nkeep').excerptList;
  maps.release(a, true);
  assert.equal(list.toString(), `[unavailable: ${a.name.replace('\n', ' ')} merged on disk; refresh]\nkeep`);
  assert.equal(list.lineStart(2), list.length - 'keep'.length);
  assert.equal(list.newlines(), 1);
  assert.deepEqual(list.sources(), []);
});
