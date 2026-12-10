import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { startEdwin, type Edwin } from './headless.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, keys, type, eval: ev } = await startEdwin({ mode, workers: false });
afterEach(async () => { if (E.current.visual) await keys('ESC'); });
let serial = 0;
function buffer(text: string) {
  const b = Ed.getBufferCreate(`review-block-${++serial}.txt`);
  b.text = text;
  return b;
}
function show(b: Edwin, point = 0) {
  Ed.setWindowBuffer(b); b.pt = point; ev('(evil-normal-state)');
  return b;
}
const piece = (source: Edwin) => ({ source, start: 0, end: source.text.length });

test('a block yank includes its last empty row', async () => {
  show(buffer('abc\n\n'), 4);
  await keys('C-v k y');
  assert.equal(ev('(evil-get-register #\\")'), 'a\n', E.echo);
});
for (const op of ['d', 'r X', 'U', 'y']) {
  test(`a block crossing into an empty row of another occurrence refuses ${op}`, async () => {
    const source = buffer('abc\n'), empty = buffer('\n');
    const list = show(Ed.makeExcerptList('seam', [piece(source), piece(empty)]));
    ev('(evil-set-register #\\" "previous")');
    // Keep the command's active occurrence on the first row. Walking from
    // the other occurrence instead would already cancel the modal lease.
    await keys('C-v'); ev('(set-mark 5)');
    await keys(op);
    assert.equal(source.text, 'abc\n', E.echo);
    assert.equal(empty.text, '\n');
    assert.equal(ev('(evil-get-register #\\")'), 'previous');
    assert.match(E.echo, /occurrence|seam|cross|source/i);
    assert.equal(list.visual, 'block');
  });
}
for (const selection of ['v l', 'V']) {
  test(`Visual ${selection} r refuses a captured range after a peer edits`, async () => {
    const b = show(buffer('abc\nxyz'));
    await keys(`${selection} r`);
    Ed.applyOps(b, [[0, 0, '!']], 'remote');
    await keys('X');
    assert.equal(b.text, '!abc\nxyz', E.echo);
    assert.match(E.echo, /target changed/i);
  });
}
for (const cluster of ['😀', 'a\u0301', '👩‍💻']) {
  test(`a one-cell block covers the entire grapheme ${cluster}`, async () => {
    const b = show(buffer(cluster + 'z'));
    await keys('C-v d');
    assert.equal(b.text, 'z', E.echo);
    assert.equal(ev('(evil-get-register #\\")'), cluster);
  });
}
test('a block edge inside a wide glyph covers it, without taking the next glyph', async () => {
  const b = show(buffer('abc\n界z\nabc'), 1);
  await keys('C-v 2 j d');
  assert.equal(b.text, 'ac\nz\nac', E.echo);
});

for (const language of [false, true]) {
  test(`put marks stay on the duplicate hit through the ${language ? 'source keymap' : 'list command'}`, async () => {
    const source = buffer('abc');
    const list = show(Ed.makeExcerptList('duplicate', [piece(source), '|', piece(source)]), 4);
    ev('(evil-set-register #\\a "Q")');
    if (language) await keys('" a P');
    else {
      ev('(define-command (review-list-put) (interactive "") (evil-paste-before 1 #\\a))');
      await keys('<cmd:review-list-put>');
    }
    assert.equal(list.text, 'Qabc|Qabc', E.echo);
    assert.deepEqual([list.marks['['], list.marks[']']], [5, 5]);
  });
}
for (const mapped of [false, true]) {
  test(`refused ${mapped ? 'list' : 'ordinary'} delete keeps the Visual selection and its previous history`, async () => {
    const source = buffer('abc\ndef');
    const b = show(mapped ? Ed.makeExcerptList('refusal', [piece(source)]) : source, 1);
    await keys('v l ESC');
    const history = b.lastVisual, marks = [b.marks['<'], b.marks['>']];
    b.pt = 0; await keys('C-v j');
    const selected = [b.pt, b.mark];
    const prior = Ed.hooks.checkEdit;
    try {
      Ed.hooks.checkEdit = (target: Edwin, p: number, del: number, ins: string) => {
        if (target === source) throw new Error('test late refusal');
        prior?.(target, p, del, ins);
      };
      await keys('d');
    } finally { Ed.hooks.checkEdit = prior; }
    assert.match(E.echo, /test late refusal/);
    assert.equal(source.text, 'abc\ndef');
    assert.deepEqual([b.evilState, b.visual, b.markActive, b.pt, b.mark], ['visual', 'block', true, ...selected]);
    assert.deepEqual([b.lastVisual, b.marks['<'], b.marks['>']], [history, ...marks]);
    await keys('d');
    assert.equal(source.text, 'bc\nef', 'the same selection can be retried without re-entering Visual state');
  });
}
for (const visual of [false, true]) {
  test(`counted ${visual ? 'Visual' : 'normal'} block put repeats each row horizontally`, async () => {
    const b = show(buffer('ab\ncd'));
    ev('(evil-set-register #\\a "X\\nY" \'block)');
    await keys(`${visual ? 'C-v j ' : ''}" a 2 p`);
    assert.equal(b.text, visual ? 'XXb\nYYd' : 'aXXb\ncYYd', E.echo);
  });
}
test('a block put into the middle of a tab splits its occupied cells', async () => {
  const b = show(buffer('ab\n\tZ'));
  ev('(evil-set-register #\\a "X\\nY" \'block)');
  await keys('" a p');
  assert.equal(b.text, 'aXb\n Y       Z', E.echo);
  assert.equal(b.marks[']'], b.text.indexOf('Y'));
});
test('a $ block and its dot repeat use the end of each selected row', async () => {
  const b = show(buffer('abcdef\nxy\nabqrstuv\nzyz'), 1);
  await keys('C-v j $ d');
  assert.equal(b.text, 'a\nx\nabqrstuv\nzyz', E.echo);
  b.pt = b.text.indexOf('q'); await keys('.');
  assert.equal(b.text, 'a\nx\nab\nzy', E.echo);
});
for (const op of ['dd', 'global']) {
  test(`${op} on an unterminated final line consumes its complete preceding CRLF`, async () => {
    const b = show(buffer('keep\r\ndrop'), 6);
    if (op === 'dd') await keys('d d'); else await type(':g/^drop/d\n');
    assert.equal(b.text, 'keep', E.echo);
  });
}
test('display scans reject inaccessible, reversed and fractional gaps and invalid columns', () => {
  show(buffer('abcd')); ev('(narrow-to-region 2 4)');
  for (const args of ['4 2 0 0', '1 3 0 0', '2 5 0 0', '2.5 4 0 0', '2 4 -1 0', '2 4 0 0.1', '2 4 +inf.0 0']) {
    assert.throws(() => ev(`(scan-display-column ${args})`), args);
  }
  assert.deepEqual(ev('(scan-display-column 2 4 0 +inf.0)'), [4, 2]);
});

test('a refused list command discards an Evil yank performed before its first splice', async () => {
  const source = buffer('abcd'), list = show(Ed.makeExcerptList('copy', [piece(source)]));
  ev(`(kill-new "keep") (evil-set-marker #\\[ 3) (evil-set-marker #\\] 4)
      (define-command (review-caught-evil-yank)
        (evil-yank 1 2 'exclusive #f)
        (guard (e (else #f)) (kill-region 0 2)))`);
  const snapshot = () => [[...E.killRing], { ...E.registers }, Ed.host.clipboard, { ...list.marks }];
  const before = snapshot(), write = Ed.host.setClipboard, writes: string[] = [];
  Ed.host.setClipboard = (s: string) => { writes.push(s); write.call(Ed.host, s); };
  try {
    await keys('<cmd:review-caught-evil-yank>');
    assert.deepEqual(snapshot(), before, E.echo);
    assert.deepEqual(writes, []);
    await keys('y l');
    assert.equal(ev('(evil-get-register #\\")'), 'a', E.echo);
    assert.deepEqual([list.marks['['], list.marks[']']], [0, 0]);
    assert.deepEqual(writes, ['a']);
  } finally { Ed.host.setClipboard = write; }
});
