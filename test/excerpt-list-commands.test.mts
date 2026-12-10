import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, L, ev, command, paste, groups } = await excerptFixture();
const file = (name: string) => join(Ed.host.files.cwd, name);

test('no file identity, dirty flag override or writable override can cross from one occurrence into another', async () => {
  const aFile = file('a.txt'), bFile = file('b.txt'), output = file('out.txt');
  writeFileSync(aFile, 'shown-hidden'); writeFileSync(bFile, 'context');
  const a = L.call('find-file', [aFile]), b = L.call('find-file', [bFile]);
  Ed.setWindowBuffer(a); ev('(evil-emacs-state)'); a.pt = a.rope.length;
  await paste('!'); // A real, undoable change not shown in the list.
  const aGroups = groups(a), bGroups = groups(b);
  const v = L.call('compose-excerpts', ['Readings', L.list([a, 1, 6], ' + ', [b, 2, 5])]);
  const other = Ed.splitWindow(E.sel, 'right'); Ed.selectWindow(other); Ed.setWindowBuffer(v);
  ev('(evil-emacs-state) (narrow-to-region 3 10)');
  assert.equal(ev('(buffer-file-name)'), false);
  assert.equal(ev('(buffer-modified-p)'), true);
  const dirty = L.arr(ev('(modified-buffers)'));
  assert.ok(dirty.includes(a)); assert.ok(!dirty.includes(v));
  ev(`(define saves-from-list 0)
      (define (count-list-save) (set! saves-from-list (+ saves-from-list 1)))
      (add-hook! 'before-save-hook count-list-save)`);
  try {
    // Narrowed point is in A. Disabling read-only never authorizes a
    // cross-piece edit, including across two ordinary source buffers.
    ev('(set-buffer-read-only! #f)');
    for (const expression of ['(parameterize ((inhibit-read-only #t)) (delete-region 3 10))',
      '(apply-buffer-edits! #(#(3 4 "x") #(9 10 "y")))', '(set-buffer-modified-p #f)',
      `(write-region #f #f ${JSON.stringify(output)})`, `(write-file ${JSON.stringify(output)})`,
      `(evil-write ${JSON.stringify(output)} #t)`]) {
      assert.throws(() => ev(expression), /excerpt|source|occurrence|write/i, expression);
    }
    for (const name of ['undo', 'undo-redo', 'write-file']) {
      await command(name);
      assert.match(E.echo, /source|excerpt|newest|a\.txt/i, name); assert.ok(!E.mini, name);
    }
    assert.equal(ev('saves-from-list'), 0);
    assert.equal(v.text, 'shown + ont');
    assert.equal(a.text, 'shown-hidden!'); assert.equal(b.text, 'context');
    assert.equal(groups(a), aGroups); assert.equal(groups(b), bGroups);
    assert.equal(readFileSync(aFile, 'utf8'), 'shown-hidden'); assert.equal(readFileSync(bFile, 'utf8'), 'context');
    assert.equal(existsSync(output), false); assert.ok(a.modified); assert.ok(!b.modified);
  } finally { ev(`(remove-hook! 'before-save-hook count-list-save)`); }
  Ed.setWindowBuffer(a); await command('undo'); assert.equal(a.text, 'shown-hidden');
  assert.equal(v.text, 'shown + ont'); assert.equal(v.modified, false);
});

test('a narrowed list cannot jump through its seam into an inaccessible neighboring occurrence', () => {
  const a = Ed.getBufferCreate('left'), b = Ed.getBufferCreate('right');
  a.text = 'the first'; b.text = 'the second';
  const v = L.call('compose-excerpts', ['Seam', L.list([a, 5, 10], [b, 5, 11])]);
  Ed.setWindowBuffer(v); ev('(narrow-to-region 1 6)');
  const locate = (p: number, ...side: string[]) => L.call('projection-location', [v, p, ...side.map(s => L.intern(s))]);
  assert.equal(locate(6).car, a); assert.equal(locate(6).cdr, 10);
  assert.equal(locate(6, 'right'), false); assert.equal(locate(7), false);
  ev('(widen)'); assert.equal(locate(6).car, b); assert.equal(locate(6).cdr, 5);
  assert.equal(locate(6, 'left').car, a);
});

test('a queued or prepared recipe cannot authorize a different occurrence after a yield', () => {
  const b = Ed.getBufferCreate('duplicate lines'); b.text = 'same\nsame\n';
  const token = L.call('excerpt-source-token', [b]);
  const pieces = L.list([b, 1, 5, token]);
  Ed.applyOps(b, [[0, 5, '']], 'remote');
  assert.throws(() => L.call('compose-excerpts', ['Stale', pieces]), /source changed/i);
  assert.equal(Ed.getBuffer('Stale'), null);
});

test('search reports use a live excerpt list but replacing commands refuse even on a miss', async () => {
  const a = Ed.getBufferCreate('search list source');
  a.text = 'hit here\nhidden hit\n';
  const peer = Ed.getBufferCreate('other search list source');
  peer.text = 'hit elsewhere\n';
  const v = L.call('compose-excerpts', ['Search List', L.list([a, 1, 10], '---\n', [a, 1, 10], [peer, 1, 5])]);
  Ed.setWindowBuffer(v);
  ev('(evil-emacs-state)');
  const before = a.text, history = groups(a), peerHistory = groups(peer);
  const refusal = /visit the source to run replacements/i;
  await ed.keys('C-s h i t C-s RET');
  assert.equal(v.pt, 16, 'isearch can move across a separator to the repeated occurrence');
  await ed.keys('<cmd:highlight-all> h i t RET');
  assert.equal(Ed.windowState(E.sel).opts.search.spans.length, 3);
  await ed.keys('<cmd:occur> h i t RET');
  assert.deepEqual(Ed.miniCandidates(), ['1: hit here', '3: hit here', '4: hit ']);
  await ed.keys('C-n RET');
  assert.equal(v.pt, 13);
  for (const name of ['query-replace', 'replace-string']) {
    await command(name);
    assert.match(E.echo, refusal, name);
    assert.equal(E.mini, null);
  }
  for (const name of ['query-replace', 'replace-string'])
    for (const needle of ['absent', 'hit']) assert.throws(() => L.call(name, [needle, 'new']), refusal);
  assert.throws(() => L.call('replace-match', ['new']), refusal);
  assert.throws(() => ev(`(let ((it (search-open (search-compile "hit" 'literal 'sensitive) 1 (point-max) 1 1)))
                           (unwind-protect (apply-buffer-edits! #(#(1 4 "no")) it) (search-close! it)))`), refusal);
  ev('(evil-normal-state)');
  for (const input of [':%s/hit/new/gc\n', ':%s/absent/new/e\n', ':%s/hit/new/n\n', ':&\n']) {
    await ed.type(input);
    const observed = [E.echo, E.prompt];
    if (E.prompt !== null) await ed.keys('C-g');
    assert.match(observed[0], refusal, input);
    assert.equal(observed[1], null, 'must not offer confirmation');
  }
  assert.equal(v.text, 'hit here\n---\nhit here\nhit ');
  assert.equal(peer.text, 'hit elsewhere\n');
  assert.equal(groups(peer), peerHistory);
  assert.equal(a.text, before);
  assert.equal(groups(a), history);
});

test('retiring an empty or left-focused endpoint does not move typing into its neighbour', async () => {
  for (const width of [0, 3]) {
    const a = Ed.getBufferCreate(`retired-${width}`), b = Ed.getBufferCreate(`neighbour-${width}`);
    a.text = 'abc'; b.text = 'NEXT';
    const v = Ed.makeExcerptList('joined', [{ source: a, start: 0, end: width }, { source: b, start: 0, end: 4 }]);
    Ed.setWindowBuffer(v); ev('(evil-emacs-state)'); v.pt = width;
    await command('excerpt-list-focus-left');
    Ed.releaseExcerpt(a);
    await paste('!');
    assert.equal(b.text, 'NEXT');
    assert.equal(v.text, '[unavailable]NEXT');
    assert.match(E.echo, /excerpt|live source/i);
  }
});
