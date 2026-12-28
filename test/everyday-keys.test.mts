// What a hand trained by Vim types without thinking, on the Node host with real files.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';
import { freshFrame } from './frame-runtime.mts';

const { ed, Ed, E, L, ev, files } = await excerptFixture({ checkedFiles: true });
const keys = ed.keys, type = ed.type;
const open = (name: string, text?: string) => {
  const file = files.resolve(name);
  if (text !== undefined) writeFileSync(file, text);
  const b = L.call('find-file', [file]);
  Ed.setWindowBuffer(b); ev('(evil-normal-state)');
  return b;
};
const rest = () => E.current.text.slice(E.current.pt);

test('ESC in a help or list buffer cancels and is no prefix; a real Meta key stays one', async () => {
  const file = open('escape.txt', 'text\n');
  ev('(define-command (test-meta) (message "meta")) (global-set-key "M-s-e" \'test-meta)');
  for (const list of ['list-buffers', 'evil-ex-registers']) {
    await keys(`<cmd:${list}>`);
    const b = E.current;
    assert.notEqual(b, file); assert.equal(ev('(evil-motion-state?)'), true);
    await keys('2 ESC');
    assert.equal(E.echo, ''); assert.equal(E.countStr, '');
    assert.equal(E.current, b); assert.equal(ev('(evil-motion-state?)'), true);
    await keys('ESC : r e g RET');
    assert.match(E.current.text, /^Type Name Content/, E.echo);
    if (list === 'evil-ex-registers') assert.equal(E.current, b);
    await keys('M-s-e'); assert.equal(E.echo, 'meta');
    Ed.setWindowBuffer(file);
  }
});

test('C-^, C-6 and :e # go to the last file, past lists; with none there is E23', async () => {
  const one = open('one.txt', 'one\n'), two = open('two.txt', 'two\n');
  await keys('C-^'); assert.equal(E.current, one);
  await keys('C-^'); assert.equal(E.current, two);
  Ed.setWindowBuffer(Ed.getBufferCreate('*list*')); Ed.setWindowBuffer(two);
  await keys('C-6'); assert.equal(E.current, one);
  await type(':e #\n'); assert.equal(E.current, two);
  await type(':pwd\n'); assert.equal(E.echo, files.cwd);
  assert.equal(files.exists(files.resolve('#')), false);
});

test('# is the last file and % this one in a file argument, with modifiers; \\# and \\% are the characters', async () => {
  const one = open('one.tar.gz', 'one\n'), two = open('two.txt', 'two\n'), only = E.sel;
  const at = (name: string) => files.resolve(name), split = async (line: string) => { await type(`:${line}\n`); const b = E.current; Ed.deleteOtherWindows(only); Ed.setWindowBuffer(two); return b; };
  Ed.setWindowBuffer(one); Ed.setWindowBuffer(two);
  for (const line of ['sp #', 'sp#', 'vs #', 'e #', 'b #', 'b#']) assert.equal(await split(line), one, line);
  assert.equal(files.exists(at('#')), false);
  mkdirSync(at('sub'), { recursive: true });
  for (const [arg, name] of [['%', 'two.txt'], ['%:p', 'two.txt'], ['%:h/sub/new.txt', 'sub/new.txt'], ['%:r.md', 'two.md'], ['%:h/x-%:t', 'x-two.txt'], ['%:h/%:e', 'txt'],
    ['#:r', 'one.tar'], ['#:r:r', 'one'], ['%:h/#:e', 'gz'], ['%:h/#:e:e', 'tar.gz'], ['%:h/#:t:r', 'one.tar'],
    ['%:h/50\\%', '50%'], ['%:h/\\#a', '#a']]) {
    assert.equal((await split(`e ${arg}`)).file, at(name), arg);
    Ed.setWindowBuffer(one); Ed.setWindowBuffer(two);
  }
  await type(':w %:r.bak\n'); assert.equal(readFileSync(at('two.bak'), 'utf8'), 'two\n', E.echo);
  await keys('G'); await type(':r #\n'); assert.equal(two.text, 'two\none\n', E.echo); await keys('u');
  // A file with CR LF: the last line's break is what stood there.
  writeFileSync(at('crlf'), 'x\r\ny\r\n');
  for (const [text, want] of [['A', 'A\nx\r\ny'], ['A\nB\n', 'A\nx\r\ny\r\nB\n']]) {
    const c = open(`reads-${text.length}.txt`, text); await type(':r crlf\n'); assert.equal(c.text, want, E.echo); Ed.markSaved(c); Ed.setWindowBuffer(two);
  }
  // A file of one empty line gives one, also after a last line without a break.
  writeFileSync(at('empty-line'), '\n'); const bare = open('bare.txt', 'A'); await type(':r empty-line\n'); assert.equal(bare.text, 'A\n\n', E.echo); Ed.markSaved(bare); Ed.setWindowBuffer(two);
  await type(':r none.txt\n'); assert.match(E.echo, /^E484/); assert.equal(two.text, 'two\n');
  // A page has no file name, but # by itself shows it.
  const page = Ed.getBufferCreate('a page'); Ed.setWindowBuffer(page); Ed.setWindowBuffer(two);
  assert.equal(await split('vs #'), page);
  Ed.setWindowBuffer(page); Ed.setWindowBuffer(two);
  await type(':w #\n'); assert.match(E.echo, /^E194/);
  Ed.setWindowBuffer(page); await type(':e %:h/x\n'); assert.match(E.echo, /^E499/); assert.equal(E.current, page);
  // An SSH address has a port after #.
  Ed.setWindowBuffer(one); Ed.setWindowBuffer(two);
  for (const [arg, name] of [['/ssh:me@host#22:/a/#:t', '/ssh:me@host#22:/a/one.tar.gz'], ['/ssh:me@[::1]#22:/a', '/ssh:me@[::1]#22:/a'],
    ['/ssh:host\\#22:/a\\#b', '/ssh:host#22:/a#b'], ['/ssh:host:%:t', '/ssh:host:two.txt']]) {
    const { ex } = E; E.ex = { arg } as never;
    try { assert.deepEqual(await Ed.specCodes.f(), [name]); } finally { E.ex = ex; }
  }
  // Completion offers the escaped name.
  open('100%', 'all\n'); Ed.setWindowBuffer(two);
  await type(`:e ${files.cwd}/100`); await keys('TAB RET'); assert.equal(E.current.file, at('100%'), E.echo);
});

test(':wq and :x write no part of a file over the whole, take a file name, and stay when changes are left', async () => {
  const b = open('part.txt', 'a\nb\nc\n'), read = (name: string) => readFileSync(files.resolve(name), 'utf8');
  await keys('x');
  for (const line of ['2wq', '2,3x', '2w', '2wq!']) {
    await type(`:${line}\n`);
    assert.match(E.echo, /^E140: Only a part/, line); assert.equal(E.current, b); assert.equal(b.modified, true); assert.equal(read('part.txt'), 'a\nb\nc\n');
  }
  for (const line of ['2wa', '1,2wqa', '%xa']) { await type(`:${line}\n`); assert.match(E.echo, /^E481/, line); assert.equal(b.modified, true); }
  for (const line of ['w >>more.txt', '2,3w >>more.txt', 'wq >> more.txt']) { await type(`:${line}\n`); assert.match(E.echo, /does not append/, line); }
  assert.equal(files.exists(files.resolve('>>more.txt')), false);
  await type(':2,3wq %:r.some\n'); assert.equal(read('part.some'), 'b\nc\n'); assert.match(E.echo, /^E37/); assert.equal(E.current, b);
  await type(':wq %:r.all\n'); assert.equal(read('part.all'), '\nb\nc\n'); assert.equal(read('part.txt'), 'a\nb\nc\n'); assert.equal(E.current, b);
  await type(':%wq\n'); assert.equal(read('part.txt'), '\nb\nc\n', E.echo); assert.equal(E.buffers.includes(b), false);
  const c = open('part.txt'); await type(':2x %:r.x\n'); assert.equal(read('part.x'), 'b\n', E.echo); assert.equal(E.buffers.includes(c), false);
  // Not even its window goes away while something is unsaved.
  const s = open('split.txt', 'a\nb\n'); await keys('x : s p RET'); await type(':2wq %:r.some\n');
  assert.equal(E.current, s); assert.match(E.echo, /^E37/); await keys(': o n l y RET'); await type(':w\n');
  const d = open('part.txt'); await keys('j x : x RET'); assert.equal(read('part.txt'), '\n\nc\n', E.echo); assert.equal(E.buffers.includes(d), false);
});

test('a range is refused by every command that would ignore it, and :r takes it', async () => {
  const other = open('other.txt', 'other\n'), b = open('lines.txt', 'a\nb\nc\n'), windows = Ed.windowList().length;
  for (const line of ['3e other.txt', '2q', '%b other.txt', '.sp', '2,3noh', '$pwd', '1bn', '1,2make', '2tabnew x', '3diffsplit x', '1set nu', '2cc', '1reg'])
    { await type(`:${line}\n`); assert.match(E.echo, /^E481: No range allowed/, line); assert.equal(E.current, b); assert.equal(Ed.windowList().length, windows); }
  for (const [line, want] of [['2r other.txt', 'a\nb\nother\nc\n'], ['0r other.txt', 'other\na\nb\nc\n'], ['1,3r other.txt', 'a\nb\nc\nother\n'], ['2d', 'a\nc\n'], ['1,2join', 'a b\nc\n'], ['1t$', 'a\nb\nc\na\n'],
    ['2,3normal Ax', 'a\nbx\ncx\n'], ['1,2>', '  a\n  b\nc\n'], ['1,2s/$/;', 'a;\nb;\nc\n'], ['1,2g/a/d', 'b\nc\n'], ['3m0', 'c\na\nb\n'], ['1,3sort!', 'c\nb\na\n']] as const) {
    await type(`:${line}\n`); assert.equal(b.text, want, `${line}: ${E.echo}`); await keys('u'); assert.equal(b.text, 'a\nb\nc\n', line);
  }
  for (const line of [',u', '2u', '2mark q', '2ka', '1,2y', '2p', '1,2w ! true', '2&&']) { await type(`:${line}\n`); assert.doesNotMatch(E.echo, /^E481/, line); }
  // A command of the user's own is not refused: it may find the lines by itself, as from the region in Visual state.
  for (const spec of ['"r"', '(list (region-beginning) (region-end))', '', '"p"', '"<c>"', '"<a>"', '(list (point) (mark))']) {
    L.evalText(`(begin (define-command (my-up . args) "Up." (interactive ${spec}) (upcase-region (region-beginning) (region-end))) (evil-ex-define-cmd "MyUp" 'my-up))`);
    b.pt = 0; const before = b.text; await keys('v j'); await type(':MyUp\n'); assert.equal(b.text, before[0].toUpperCase() + before.slice(1), `${spec}: ${E.echo}`); await keys('u');
  }
  L.evalText('(evil-ex-define-cmd "MyUp" my-up)'); b.pt = 0; const before = b.text; await keys('v j'); await type(':MyUp\n'); assert.equal(b.text, before[0].toUpperCase() + before.slice(1), E.echo); await keys('u');
  Ed.markSaved(other);
});

test('gf visits the file named at point: beside this one, then in the working directory; C-o comes back', async () => {
  mkdirSync(files.resolve('src'));
  writeFileSync(files.resolve('src/part.h'), 'beside\n'); writeFileSync(files.resolve('top.txt'), 'top\n');
  const b = open('src/main.c', '#include "part.h"\nsee top.txt, or none.txt:3\n');
  await keys('w w g f'); assert.equal(E.current.text, 'beside\n', E.echo);
  await keys('C-o'); assert.equal(E.current, b);
  await keys('j 0 w g f'); assert.equal(E.current.text, 'top\n', E.echo);
  await keys('C-o'); assert.equal(E.current, b);
  await keys('$ g f'); assert.equal(E.current, b); assert.match(E.echo, /^E447: Can't find file "3"/);
  await keys('T n h g f'); assert.match(E.echo, /none\.txt/);
});

test('g; and g, walk the places of the changes, one for changes near each other', async () => {
  const b = open('changes.txt', 'a one\nb two\nc three\nd four\n');
  await keys('g ;'); assert.match(E.echo, /^E664/);
  await keys('x G'); await keys('A ! ESC'); await keys('A ? ESC'); await keys('g g j 0 x');
  assert.equal(b.text, ' one\n two\nc three\nd four!?\n');
  await keys('G g ;'); assert.equal(Ed.lineNo(b.rope, b.pt), 2);
  await keys('g ;'); assert.equal(Ed.lineNo(b.rope, b.pt), 4);
  await keys('g ;'); assert.equal(Ed.lineNo(b.rope, b.pt), 1);
  await keys('g ;'); assert.match(E.echo, /^E662/);
  await keys('2 g ,'); assert.equal(Ed.lineNo(b.rope, b.pt), 2);
  await keys('g ,'); assert.match(E.echo, /^E663/);
  await keys('9 g ;'); assert.equal(Ed.lineNo(b.rope, b.pt), 1, 'a count past the oldest goes to it');
  await keys('9 g ,'); assert.equal(Ed.lineNo(b.rope, b.pt), 2);
});

test('g; takes the lines typed in one insertion for one change', async () => {
  const b = open('insertion.txt', 'a\nb\nc\nd\n');
  await keys('x 3 G o'); await type('one\ntwo\nthree\n'); await keys('ESC G');
  await keys('g ;'); assert.equal(Ed.lineNo(b.rope, b.pt), 7);
  await keys('g ;'); assert.equal(Ed.lineNo(b.rope, b.pt), 1);
});

test('cgn changes the match at point or the next one, . the one after; dgn deletes it, gn selects it', async () => {
  const b = open('next.txt', 'cat dog cat dog cat\n');
  await type('/dog\n'); await keys('g g 0');
  await keys('c g n'); await type('hen'); await keys('ESC');
  assert.equal(b.text, 'cat hen cat dog cat\n');
  await keys('.'); assert.equal(b.text, 'cat hen cat hen cat\n');
  await keys('u u 0 w l d g n'); assert.equal(b.text, 'cat  cat dog cat\n');
  await keys('g n'); assert.equal(ev('(evil-visual-state?)'), true);
  await keys('d'); assert.equal(b.text, 'cat  cat  cat\n');
  await keys('g n'); assert.match(E.echo, /^E486/);
});

test('gn in Visual state extends the selection to the end of the next match', async () => {
  const b = open('extend.txt', 'a cat b cat c\n');
  await type('/cat\n');
  await keys('0 v g n'); assert.deepEqual([b.mark, b.pt], [0, 4]);
  await keys('g n'); assert.deepEqual([b.mark, b.pt], [0, 10]);
  await keys('d'); assert.equal(b.text, ' c\n');
});

test('gn searches a line once, however many matches stand before point', async () => {
  const b = open('many.txt', 'x' + 'ab'.repeat(500) + ' ab\n');
  await type('/[ab]b\n');
  ev('(define searches 0) (define search-open-original search-open) (define (search-open . args) (set! searches (+ searches 1)) (apply search-open-original args))');
  try {
    await keys('$ d g n');
    assert.equal(b.text, 'x' + 'ab'.repeat(500) + ' \n', E.echo);
    assert.equal(ev('searches'), 1);
  } finally { ev('(define search-open search-open-original)'); }
});

test('C-o comes back from a note link and from a block reference', async () => {
  const target = open('Target.md', '# Target\n\nfirst para\n');
  const from = open('from.md', 'one\ntwo\nsee [[Target]]\nthen ((Target ¶1))\n');
  for (const word of ['[[Target', '((Target']) {
    const at = from.pt = from.text.indexOf(word) + 3;
    await keys('RET'); assert.equal(E.current, target, E.echo);
    await keys('C-o');
    assert.equal(E.current, from); assert.equal(from.pt, at);
  }
});

test('notes-tasks with nothing to show says what a task is', async () => {
  ev(`(for-each (lambda (name) (unless (bound? name) (global-set! name (lambda args '()))))
         '(notes-backlinks notes-grep notes-tasks notes-rebuild notes-find))`);
  L.call('%install-local-note-commands', []);
  await keys('<cmd:notes-tasks>');
  assert.equal(E.current.name, '*Notes Tasks*'); assert.match(E.current.text, /^No tasks\..*- \[ \] TODO/);
});

for (const mode of ['direct', 'gen'] as const) test(`the welcome names a key that toggles Emacs keys, also where C-z suspends (${mode})`, async () => {
  for (const suspends of [false, true]) {
    const { Ed, EdHost, L } = freshFrame(mode);
    if (suspends) Ed.hooks.beforeUserInit = () => L.evalText(`(for-each (lambda (m) (define-key m "C-z" 'suspend-frame)) (list evil-normal-state-map evil-motion-state-map))`);
    Ed.boot({ host: EdHost }); await Ed.whenIdle();
    assert.match(Ed.getBuffer('*Messages*').text, suspends ? /; M-x evil-toggle-emacs-state toggles Emacs keys/ : /; C-z toggles Emacs keys/);
  }
});

test(':w with a range writes those lines to the file named, and never the whole buffer', async () => {
  const b = open('range.txt', 'one\ntwo\nthree\nfour\n'), part = files.resolve('part.txt');
  await type('x'); assert.equal(b.modified, true);
  await type(':2,3w part.txt\n');
  assert.equal(readFileSync(part, 'utf8'), 'two\nthree\n', E.echo);
  await type(':2w\n');
  assert.match(E.echo, /E140/); assert.equal(b.modified, true);
  assert.equal(readFileSync(b.file, 'utf8'), 'one\ntwo\nthree\nfour\n');
  await type(':1,4w\n');
  assert.equal(b.modified, false, E.echo); assert.equal(readFileSync(b.file, 'utf8'), 'ne\ntwo\nthree\nfour\n');
});

test('completion inside a word does not offer that word, whose end it would double', async () => {
  open('inside.txt', 'last\nlaaster\n');
  ev('(set! corfu-auto #t)');
  await keys('l l i a');
  assert.deepEqual(E.corfu?.cands.map((c: { text: string }) => c.text), ['laaster']);
  await keys('ESC ESC');
  const b = open('alone.txt', 'qzst\n');
  await keys('l l i x'); assert.equal(E.corfu, null);
  await keys('RET b ESC'); assert.equal(b.text, 'qzx\nbst\n');
  ev('(set! corfu-auto #f)');
});

test('a range that is all of a narrowed text is still only a part of the buffer', async () => {
  const b = open('narrowed.txt', 'hidden\npublic\nhidden\n'), copy = files.resolve('copy.txt');
  ev('(narrow-to-region 8 15)');
  for (const range of ['2', '%']) {
    await type(`:${range}w! copy.txt\n`); assert.equal(readFileSync(copy, 'utf8'), 'public\n', E.echo);
    await type(`:${range}w\n`); assert.match(E.echo, /E140/);
    writeFileSync(copy, '');
  }
  await type('x'); await type(':w\n');
  assert.equal(readFileSync(b.file, 'utf8'), 'hidden\nublic\nhidden\n', 'without a range the file is saved whole');
});
