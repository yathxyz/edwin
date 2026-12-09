// Structural editing of Lisp code (lang-lispy-structural): scm/lispy.scm's lispy-mode, on in every Lisp buffer, and
// its commands, slurp, barf, raise, raise-list, splice, split, join, convolute, clone and wrap (src/extras.ts's
// lispy--edit), each on fixtures by its key in Normal state, each refusal, . and u, and a property: every command at
// random points of random balanced Lisp text, with random counts, leaves the text balanced or refuses, changing
// nothing, and leaves point in the buffer.
// One Edwin per process, so the cases run in order on fresh buffers.
// Run: node --test test/lispy.test.mts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';

const ed = await startEdwin();
const ev = (src: string) => ed.eval(src);
ev('(set! corfu-auto #f)');
const stateOf = () => (globalThis as typeof globalThis & { EvilCore: { stateOf(b: unknown): string } }).EvilCore.stateOf(ed.E.current);
let n = 0;
/* A fresh buffer visiting NAME.EXT holding TEXT, where ‸ marks point (the Normal-state cursor is on the character
   after it), in Normal state. */
async function buffer(text: string, ext = 'scm') {
  if (stateOf() !== 'normal') await ed.keys('ESC');
  await ed.type(`:e ly${++n}.${ext}\n`);
  assert.equal(ed.text(), '');
  const k = text.indexOf('‸');
  ev(`(insert ${JSON.stringify(text.slice(0, k) + text.slice(k + 1))})`);
  ed.E.current.pt = k;
  return ed.E.current;
}
/* KEYS typed in Normal state, "M-x NAME RET" among them. */
async function press(keys: string) {
  for (const part of keys.split(/(M-x \S+ RET)/)) {
    const m = /^M-x (\S+) RET$/.exec(part);
    if (m) { await ed.keys('M-x'); await ed.type(m[1] + '\n'); } else if (part.trim()) await ed.keys(part.trim());
  }
}
const shown = () => { const t = ed.text(), p = ed.point(); return t.slice(0, p) + '‸' + t.slice(p); };
/* TEXT after KEYS, typed in Normal state, with point shown. */
async function at(text: string, keys: string, ext = 'scm') {
  await buffer(text, ext);
  await press(keys);
  return shown();
}
/* KEYS in TEXT refused with MESSAGE, the text and point unchanged. */
async function refused(text: string, keys: string, message: string, ext = 'scm') {
  await buffer(text, ext);
  ed.E.echo = '';
  await press(keys);
  assert.equal(shown(), text, `${keys} in ${JSON.stringify(text)}`);
  assert.equal(ed.E.echo, message, `${keys} in ${JSON.stringify(text)}`);
}

test('lispy-mode: on in every Lisp buffer, including a Scheme scratch buffer, and off elsewhere', async () => {
  assert.equal(ev('(with-current-buffer "*scratch*" (scheme-interaction-mode) lispy-enabled)'), true);
  for (const ext of ['scm', 'el', 'clj', 'lisp', 'rkt']) { await buffer('‸', ext); assert.equal(ev('lispy-enabled'), true, ext); }
  for (const ext of ['txt', 'md', 'py']) { await buffer('‸', ext); assert.equal(ev('lispy-enabled'), false, ext); }
  await buffer('‸', 'scm');
  ev('(text-mode)');
  assert.equal(ev('lispy-enabled'), false);
  ev('(scheme-mode)');
  assert.equal(ev('lispy-enabled'), true);
  assert.equal(ed.L.pr(ev('(key-binding (kbd "M-r"))')), 'lispy-raise-sexp');
  // Outside a Lisp buffer > and < shift lines, as before.
  assert.equal(await at('‸a\nb', '> >', 'txt'), '\t‸a\nb'.replace('\t', ' '.repeat(Number(ev('evil-shift-width')))));
  // Turned off, > and < shift lines again.
  await buffer('‸(a b)');
  ev('(lispy-mode -1)');
  await ed.keys('> >');
  assert.equal(ed.text(), ' '.repeat(Number(ev('evil-shift-width'))) + '(a b)');
  // In Visual state they shift the lines of the region, in a Lisp buffer too.
  const w = ' '.repeat(Number(ev('evil-shift-width')));
  assert.equal(await at('‸(a b)\n(c d)', 'V j > ESC'), `${w}‸(a b)\n${w}(c d)`);
  assert.equal(await at(`${w}‸(a b)\n(c d)`, 'V < ESC'), '‸(a b)\n(c d)');
  // The M- keys reach Visual state through the Normal-state map: they act at point and Visual state stays.
  assert.equal(await at('(f (a ‸b c))', 'V M-r'), '(f ‸b)');
  assert.equal(stateOf(), 'visual');
});

test('slurp (>): from the closing bracket, inside, the opening bracket, counts and comments', async () => {
  assert.equal(await at('(a b‸) c d', '>'), '(a b c‸) d');
  assert.equal(await at('(a ‸b) c d', '>'), '(a ‸b c) d');
  assert.equal(await at('(a ‸b) c d e', '2 >'), '(a ‸b c d) e');
  assert.equal(await at('(a ‸b) c', '5 >'), '(a ‸b c)');
  assert.equal(await at('(‸) c', '>'), '(c‸)');
  assert.equal(await at('(a b‸) (c d)', '>'), '(a b (c d)‸)');
  assert.equal(await at("(a b‸) 'c", '>'), "(a b 'c‸)");
  assert.equal(await at('(a b‸) "s )"', '>'), '(a b "s )"‸)');
  assert.equal(await at('x y ‸(a b) c', '>'), 'x ‸(y a b) c');
  assert.equal(await at('x y ‸(a b) c', '2 >'), '‸(x y a b) c');
  assert.equal(await at("x '‸(a b)", '>'), "'‸(x a b)");
  assert.equal(await at('x ‸()', '>'), '‸(x)');
  assert.equal(await at('[a‸] b', '>'), '[a b‸]');
  // What starts its own line goes in on it, indented.
  assert.equal(await at('(let ((x 1))‸)\n(f x)', '>'), '(let ((x 1))\n  (f x)‸)');
  assert.equal(await at('(f a‸) ; c\nb', '>'), '(f a ; c\n   b‸)');
});

test('barf (<): from the closing bracket, inside, the opening bracket, counts and comments', async () => {
  assert.equal(await at('(a b c‸)', '<'), '(a b‸) c');
  assert.equal(await at('(a ‸b c)', '<'), '(a ‸b) c');
  assert.equal(await at('(a b c d‸)', '2 <'), '(a b‸) c d');
  assert.equal(await at('(a b‸)', '5 <'), '(‸) a b');
  assert.equal(await at('(a (b c)‸)', '<'), '(a‸) (b c)');
  assert.equal(await at('‸(a b c)', '<'), 'a ‸(b c)');
  assert.equal(await at('‸(a b c)', '2 <'), 'a b ‸(c)');
  assert.equal(await at("'‸(a b)", '<'), "a '‸(b)");
  assert.equal(await at('‸(a)', '<'), 'a ‸()');
  // The comments before the last element go out with it; its line stays its own.
  assert.equal(await at('(f a\n   ;; c\n   b‸)', '<'), '(f a‸)\n;; c\nb');
  // An element with a trailing comment goes out with it, and the line after its newline is indented again.
  assert.equal(await at('(a ‸b ; c\n) d', '<'), '(a) ‸b ; c\nd');
  assert.equal(await at('(a b ; c\n‸)', '<'), '(a‸) b ; c\n');
});

test('raise (M-r) and raise-list (M-R)', async () => {
  assert.equal(await at('(f (a ‸b c))', 'M-r'), '(f ‸b)');
  assert.equal(await at('(f (a ‸b c))', '2 M-r'), '‸b');
  assert.equal(await at('(f (a b‸c d))', 'M-r'), '(f b‸c)');
  assert.equal(await at('(f (a ‸(g x) c))', 'M-r'), '(f ‸(g x))');
  assert.equal(await at('(f (a (g x‸) c))', 'M-r'), '(f (g x‸))');
  assert.equal(await at('(f (a "s‸t" c))', 'M-r'), '(f "s‸t")');
  assert.equal(await at("(f '(a ‸'b c))", 'M-r'), "(f '‸'b)");
  assert.equal(await at('(when t\n  (if a\n      ‸(b c)\n      d))', 'M-r'), '(when t\n  ‸(b c))');
  assert.equal(await at('(f (a ‸b c))', 'M-R'), '(a ‸b c)');
  assert.equal(await at('(g (f (a ‸b c)))', '2 M-R'), '(a ‸b c)');
  assert.equal(await at('(let ((x 1))\n  (when x\n    (f ‸x)))', 'M-R'), '(let ((x 1))\n  (f ‸x))');
});

test('splice (M-s), split (M-S) and join (M-J)', async () => {
  assert.equal(await at('(f (a ‸b c))', 'M-s'), '(f a ‸b c)');
  assert.equal(await at('(f ‸(a b c))', 'M-s'), '(f ‸a b c)');
  assert.equal(await at('(f (a b c‸))', 'M-s'), '(f a b ‸c)');
  assert.equal(await at("(f '‸( a b ))", 'M-s'), '(f ‸a b)');
  assert.equal(await at('(f x‸())', 'M-s'), '(f x‸)');
  assert.equal(await at('a(‸b)c', 'M-s'), 'a ‸b c');
  assert.equal(await at('(f (a ‸b c))', 'M-S'), '(f (a)\n   ‸(b c))');
  assert.equal(await at('(f (a b‸c d))', 'M-S'), '(f (a)\n   ‸(bc d))');
  assert.equal(await at("(f '(a ‸b))", 'M-S'), "(f '(a)\n   ‸'(b))");
  assert.equal(await at('(f "ab‸cd")', 'M-S'), '(f "ab"\n   ‸"cd")');
  assert.equal(await at('(f "ab\\‸"cd")', 'M-S'), '(f "ab\\""\n   ‸"cd")');
  assert.equal(await at('(a b) ‸(c d)', 'M-J'), '‸(a b c d)');
  assert.equal(await at('(a b‸) (c d)', 'M-J'), '(a b c d‸)');
  assert.equal(await at('(a b‸)(c d)', 'M-J'), '(a b c d‸)');
  assert.equal(await at('(a b‸) ()', 'M-J'), '(a b‸)');
  assert.equal(await at('(f (a)\n   ‸(b c))', 'M-J'), '(f ‸(a\n    b c))');
  assert.equal(await at('(f "ab"\n   ‸"cd")', 'M-J'), '(f "ab‸cd")');
  assert.equal(await at('(f "a‸b" "cd")', 'M-J'), '(f "a‸bcd")');
  // Split and join are inverses where split leaves the line.
  assert.equal(await at('(f (a ‸b c))', 'M-S M-J'), '(f ‸(a\n    b c))');
  // On a closing bracket split cuts there, before it: the list's second half is empty.
  assert.equal(await at('(f (a b‸))', 'M-S'), '(f (a b)\n   ‸())');
  // A line comment before the cut, with and without trailing blanks: the first list closes on the line after it,
  // never inside the comment.
  assert.equal(await at('(f (a ; c\n   ‸b))', 'M-S'), '(f (a ; c\n    )\n   ‸(b))');
  assert.equal(await at('(f (a ; c \n   ‸b))', 'M-S'), '(f (a ; c \n    )\n   ‸(b))');
  assert.equal(await at('(f (a ; c \n   ‸))', 'M-S'), '(f (a ; c \n    )\n   ‸())');
  assert.equal(await at('(a ; c  \n ‸b)', 'M-S', 'el'), '(a ; c  \n )\n‸(b)');
  assert.equal(await at('(a #;(z) \n ‸b)', 'M-S', 'clj'), '(a #;(z) \n   )\n‸(b)');
});

test('an escaped space (?\\ , #\\ , \\ ) is a character, not a blank to trim, before or after a bracket', async () => {
  for (const [ext, ch] of [['el', '?\\ '], ['scm', '#\\ '], ['clj', '\\ ']]) {
    assert.equal(await at(`(f ‸(a ${ch}))`, 'M-s', ext), `(f ‸a ${ch})`, ext);
    assert.equal(await at(`(f ${ch} ‸())`, '>', ext), `(f ‸(${ch}))`, ext);
    assert.equal(await at(`(f ${ch}‸(a))`, '>', ext), `(f ‸(${ch} a))`, ext);
    assert.equal(await at(`(f ${ch}‸(a))`, 'M-s', ext), `(f ${ch} ‸a)`, ext);
    assert.equal(await at(`(f (‸a ${ch})b)`, 'M-s', ext), `(f ‸a ${ch} b)`, ext);
    assert.equal(await at(`(f (a ${ch} ‸b))`, 'M-S', ext), `(f (a ${ch})\n   ‸(b))`, ext);
    assert.equal(await at(`(f (a ${ch} ‸b))`, '<', ext), `(f (a ${ch}) ‸b)`, ext);
    assert.equal(await at(`(f ‸(${ch}))`, '<', ext), `(f ${ch} ‸())`, ext);
  }
  // The trims at a list's end keep the newline that ends a comment.
  assert.equal(await at('(f ‸(a ; c\n   ))', 'M-s'), '(f ‸a ; c\n)');
  assert.equal(await at('(f x ; c\n   ‸())', '>'), '(f ‸(x ; c\n    ))');
});

test('convolute (M-v), clone and wrap (M-()', async () => {
  assert.equal(await at('(a (b ‸(s) c) d)', 'M-v'), '(b ‸(a (s) d) c)');
  assert.equal(await at('(a (b (s ‸x) c) d)', 'M-v'), '(b ‸(a (s x) d) c)');
  assert.equal(await at('(let ((x 1))\n  (when x\n    ‸(bar)))', 'M-v'), '(when x\n  ‸(let ((x 1))\n    (bar)))');
  assert.equal(await at('(f (g ‸(h)))', 'M-v'), '(g ‸(f (h)))');
  assert.equal(await at('(f (a ‸b))', 'M-x lispy-clone RET'), '(f (a ‸b\n      b))');
  assert.equal(await at('‸(f x)\n', 'M-x lispy-clone RET'), '‸(f x)\n\n(f x)\n');
  await buffer('(f ‸(a b))');
  ev('(lispy-clone 2)');
  assert.equal(shown(), '(f ‸(a b)\n   (a b)\n   (a b))');
  assert.equal(await at('(f fo‸o)', 'M-( g'), '(f (g‸ foo))');
  assert.equal(stateOf(), 'insert');
  assert.equal(await at('(f fo‸o)', 'M-( g ESC'), '(f (‸g foo))');
  assert.equal(await at("(f '‸(a))", 'M-( g'), "(f (g‸ '(a)))");
  assert.equal(await at('(f a ‸"s")', 'M-( g'), '(f a (g‸ "s"))');
  // A backslash keeps the bracket after it in its atom: Emacs Lisp's a\(b, Clojure's \(.
  assert.equal(await at('(f ‸a\\(b)', 'M-( g', 'el'), '(f (g‸ a\\(b))');
  assert.equal(await at('(f ‸\\( x)', 'M-( g', 'clj'), '(f (g‸ \\() x)');
  assert.equal(await at('(f x‸) \\[', '>', 'clj'), '(f x \\[‸)');
  // but not one in a comment: the line after `; x \` starts afresh.
  assert.equal(await at('(f ; x \\\n‸foo)', 'M-( g'), '(f ; x \\\n(g‸ foo))');
});

test('each command is one undo step and the Normal-state ones repeat with .', async () => {
  assert.equal(await at('(a ‸b) c d', '> .'), '(a ‸b c d)');
  assert.equal(await at('(a b c d‸)', '< .'), '(a b‸) c d');
  await at('(a ‸b) c d', '2 > u');
  assert.equal(ed.text(), '(a b) c d');
  await at('(let ((x 1))\n  (when x\n    ‸(bar)))', 'M-v u');
  assert.equal(ed.text(), '(let ((x 1))\n  (when x\n    (bar)))');
  assert.equal(await at('(f (g (a ‸b c)))', 'M-r .'), '(f ‸b)');
  assert.equal(await at('(f (g (a ‸b c)))', 'M-R .'), '(a ‸b c)');
  assert.equal(await at('(f (g (a ‸b c)))', 'M-s .'), '(f g a ‸b c)');
  assert.equal(await at('(a b c ‸d)', 'M-S .'), '(a b c)\n‸(d)');
  assert.equal(await at('(a‸) (b) (c)', 'M-J .'), '(a b c‸)');
  assert.equal(await at('(x (a (b ‸(s) c) d))', 'M-v .'), '(b ‸(x (a (s) d)) c)');
  assert.equal(await at('(f ‸x)', 'M-x lispy-clone RET .'), '(f ‸x\n   x\n   x)');
});

/* A # right before a bracket (#( #'( #s( #?( #{) is part of the bracket's token: raise replaces a list from its #
   and the raised form keeps its own, join takes only lists of one bracket and one #, and no edit leaves a lone #
   before what it put there (##( #| #_). The other quote prefixes (' ` , ,@) stand apart, as before an atom. */
test('a # before a bracket goes with the bracket: raise, raise-list with counts, join', async () => {
  for (const ext of ['scm', 'clj', 'el']) {
    assert.equal(await at('(x #(a #(b ‸c)))', 'M-r', ext), '(x #(a ‸c))', ext);
    assert.equal(await at('(x #(a #(b ‸c)))', 'M-R', ext), '(x #(b ‸c))', ext);
    assert.equal(await at('(f #(a ‸|p|))', 'M-r', ext), '(f ‸|p|)', ext);
    assert.equal(await at('(f (g #(a #(b c d e ‸f))) h)', '2 M-r', ext), '(f (g ‸f) h)', ext);
    assert.equal(await at('(f (g #(a #(b c d e ‸f))) h)', '3 M-r', ext), '(f ‸f h)', ext);
    assert.equal(await at('(f (g #(a #(b c d e ‸f))) h)', '2 M-R', ext), '(f #(b c d e ‸f) h)', ext);
    assert.equal(await at('(f (g #(a #(b c d e ‸f))) h)', '3 M-R', ext), '#(b c d e ‸f)', ext);
    assert.equal(await at('(y #(x #(a ‸b)))', '2 M-R', ext), '#(a ‸b)', ext);
    assert.equal(await at('(y #(x #(a ‸b)))', '2 M-r', ext), '(y ‸b)', ext);
    // The quotes before the # stay, as before a list without one.
    assert.equal(await at("(f '#(a ‸b))", 'M-r', ext), "(f '‸b)", ext);
    assert.equal(await at('`(f ,@#(a ‸b))', 'M-r', ext), '`(f ,@‸b)', ext);
    assert.equal(await at('#(a b) #‸(c d)', 'M-J', ext), '#‸(a b c d)', ext);
    assert.equal(await at('#(a b‸) #(c d)', 'M-J', ext), '#(a b c d‸)', ext);
    assert.equal(await at('#(a b‸) #(|p| d)', 'M-J', ext), '#(a b |p| d‸)', ext);
    assert.equal(await at("#(a b‸) '#(c d)", 'M-J', ext), "#(a b 'c d‸)", ext);
  }
  // Clojure's fn literal and set, Emacs Lisp's #' and #s.
  assert.equal(await at('(filter #(contains? ‸#{:a :b} %) xs)', 'M-r', 'clj'), '(filter ‸#{:a :b} xs)');
  assert.equal(await at('(f #{#{:a ‸:b}})', 'M-R', 'clj'), '(f #{:a ‸:b})');
  assert.equal(await at('(f #{:a ‸:b})', 'M-r', 'clj'), '(f ‸:b)');
  assert.equal(await at('(f #?(:clj ‸a :cljs b))', 'M-r', 'clj'), '(f ‸a)');
  assert.equal(await at('#{a‸} #{b}', 'M-J', 'clj'), '#{a b‸}');
  assert.equal(await at("(mapcar #'(lambda ‸(x) x) l)", 'M-r', 'el'), '(mapcar ‸(x) l)');
  assert.equal(await at("(f #'(a ‸b))", 'M-r', 'el'), '(f ‸b)');
  assert.equal(await at("#'(a‸) #'(b)", 'M-J', 'el'), "#'(a b‸)");
  assert.equal(await at('(f #s(a ‸b))', 'M-r', 'el'), '(f ‸b)');
  // The other commands move the # with its bracket.
  assert.equal(await at('(f x #‸(a b))', 'M-s'), '(f x ‸a b)');
  assert.equal(await at('(f #(a ‸b))', 'M-S'), '(f #(a)\n   ‸#(b))');
  assert.equal(await at('x #‸(a)', '>'), '#‸(x a)');
  assert.equal(await at('#‸(|p| a)', '<'), '|p| #‸(a)');
  assert.equal(await at('(a #(b #‸(s) c) d)', 'M-v'), '#(b ‸(a #(s) d) c)');
});

/* Two the widened property found: an atom right after a block comment starts after it (the comment's |# is no
   delimiter), and splice puts a blank after a quote character left before the list, which is an atom's. */
test('an atom right after #| |#, and splice after an atom ending in a quote character', async () => {
  assert.equal(await at('(o #| c |#‸k)', 'M-S'), '(o #| c |#)\n‸(k)');
  assert.equal(await at('(f #| c |#‸k)', 'M-( g'), '(f #| c |#(g‸ k))');
  assert.equal(await at('(f #?@‸(#| c |# a))', 'M-s', 'lisp'), '(f #?@ ‸#| c |# a)');
  assert.equal(await at('(f a#‸(b))', 'M-s'), '(f a# ‸b)');
});

test('join refuses lists of another bracket or # before changing anything', async () => {
  for (const ext of ['scm', 'clj', 'el']) {
    await refused('(a b‸) #(c d)', 'M-J', 'The lists are of different kinds', ext);
    await refused('(a b‸) #(|p| d)', 'M-J', 'The lists are of different kinds', ext);
    await refused('#(a b) ‸(c d)', 'M-J', 'The lists are of different kinds', ext);
    await refused('(a b‸) [c d]', 'M-J', 'The lists are of different kinds', ext);
  }
  await refused('(a b‸) #{c d}', 'M-J', 'The lists are of different kinds', 'clj');
  await refused('{a 1‸} #{b}', 'M-J', 'The lists are of different kinds', 'clj');
  await refused('[a‸] #(b %)', 'M-J', 'The lists are of different kinds', 'clj');
  await refused("#'(a‸) (b)", 'M-J', 'The lists are of different kinds', 'el');
  await refused('#s(a‸) #(b)', 'M-J', 'The lists are of different kinds', 'el');
});

/* Each refusal, text and point unchanged. */
test('refusals: nothing to act on, a comment, and outside a Lisp buffer', async () => {
  await refused('a ‸b', '>', 'Not in a list');
  await refused('(a b‸)', '>', 'Nothing to slurp');
  await refused('(a b‸) ; c', '>', 'Nothing to slurp');
  await refused('‸(a b)', '>', 'Nothing to slurp');
  await refused('a ‸b', '<', 'Not in a list');
  await refused('(‸)', '<', 'Nothing to barf');
  await refused('(; c\n ‸)', '<', 'Nothing to barf');
  await refused('(‸ ; c\n)', '<', 'Nothing to barf');
  await refused('a ‸b', 'M-r', 'No list to raise out of');
  await refused('‸a', 'M-r', 'No list to raise out of');
  await refused('(a)‸ ', 'M-r', 'No expression here');
  await refused('(a ‸b)', 'M-R', 'No list to raise out of');
  await refused('a ‸b', 'M-R', 'Not in a list');
  await refused('a ‸b', 'M-s', 'Not in a list');
  await refused('a ‸b', 'M-S', 'Not in a list');
  await refused('(a ; c‸d\n b)', 'M-S', 'Cannot split a comment');
  await refused('(a ‸b)', 'M-J', 'Nothing to join here');
  await refused('‸(a b)', 'M-J', 'No list to join with');
  await refused('x ‸(a b)', 'M-J', 'No list to join with');
  await refused('(a b‸) x', 'M-J', 'No list to join with');
  await refused('(a b‸) [c]', 'M-J', 'The lists are of different kinds');
  await refused('(f "a‸b")', 'M-J', 'Nothing to join here');
  await refused('(a (‸b))', 'M-v', 'Not enough depth to convolute');
  await refused('(‸b)', 'M-v', 'Not enough depth to convolute');
  await refused('‸b', 'M-v', 'Not enough depth to convolute');
  await refused('(a)‸ ', 'M-x lispy-clone RET', 'No expression here');
  await refused('(a)‸ ', 'M-(', 'No expression here');
  assert.equal(stateOf(), 'normal');
  await refused('(a ‸b c', '>', 'Unbalanced parentheses');
  await refused('a b‸) c', '>', 'Unbalanced parentheses');
  await buffer('(a ‸b) c', 'txt');
  assert.throws(() => ev("(lispy--edit 'slurp 1)"), /Not a Lisp buffer/);
  assert.equal(shown(), '(a ‸b) c');
  await buffer('(a ‸b) c');
  assert.throws(() => ev("(lispy--edit 'nonsense 1)"), /no such edit/);
  // The minibuffer's mode reads as Scheme, but it is not a Lisp buffer to edit.
  await ed.keys('M-x');
  assert.equal(ed.E.current.minibuf, true);
  ev('(insert "(a b) c")');
  ed.E.current.pt = 2;
  assert.throws(() => ev("(lispy--edit 'slurp 1)"), /Not a Lisp buffer/);
  assert.equal(ed.text(), '(a b) c');
  await ed.keys('C-g');
});

/* In a read-only buffer each command refuses before anything moves: text and point unchanged, Normal state. */
test('a read-only buffer refuses every command with buffer-read-only, point unchanged', async () => {
  const cases: [string, string][] = [
    ['(x (f (a ‸b) (c d)))', '>'], ['(x (f (a ‸b) (c d)))', '<'], ['(x (f (a ‸b) (c d)))', 'M-r'],
    ['(x (f (a ‸b) (c d)))', 'M-R'], ['(x (f (a ‸b) (c d)))', 'M-s'], ['(x (f (a ‸b) (c d)))', 'M-S'],
    ['(x (f (a ‸b) (c d)))', 'M-v'], ['(x (f (a ‸b) (c d)))', 'M-x lispy-clone RET'], ['(x (f (a ‸b) (c d)))', 'M-('],
    ['(a‸) (b)', 'M-J']];
  for (const [text, keys] of cases) {
    const b = await buffer(text);
    b.readOnly = true;
    ed.E.echo = '';
    await press(keys);
    assert.equal(shown(), text, keys);
    assert.match(ed.E.echo, /^Buffer is read-only/, keys);
    assert.equal(stateOf(), 'normal', keys);
  }
});

/* A small deterministic generator, so a failure names its seed. */
function rng(seed: number) { return () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x80000000; }; }
/* The opening brackets of the Lisp text T, read as DIALECT, left open at its end, innermost last; null when a
   bracket closes one of another kind or none, or a string, #| comment or #; datum runs on to the end. */
const CLOSER: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
function openers(t: string, dialect: string) {
  const info: { dirty?: boolean } = {}, cls = ed.Ed.lex(t, info, dialect) as Uint8Array, open: string[] = [];
  for (let k = 0; k < t.length; k++) {
    if (cls[k] !== ed.Ed.C.PAR) continue;
    if (CLOSER[t[k]]) open.push(t[k]); else if (CLOSER[open.pop() ?? ''] !== t[k]) return null;
  }
  return info.dirty ? null : open;
}
/* Whether the Lisp text T, read as DIALECT, is balanced: every bracket closed by one of its kind. */
const balanced = (t: string, dialect: string) => openers(t, dialect)?.length === 0;
/* A random balanced Lisp text of 24 pieces drawn with R, as test/prog.test.mts draws them: lists, vectors and
   Clojure's maps and sets, strings with escapes, character literals (escaped spaces among them), comments, quote
   prefixes (a bracket's # among them, alone and after other quotes: #( '#( ,@#( #'( #{ #?@( #s( ), |symbols| and
   lists in column 0. A piece DIALECT reads as leaving the text unbalanced is left out; CLOSE closes the innermost
   list open, on a new line when a comment (Clojure reads #; as one) runs to the end of this one. */
const CLOSE = ')';
const PIECES = ['(a ', '(b ', '[c ', '{k ', '#{s ', CLOSE, CLOSE, CLOSE, ' "x)y" ', ' "(" ', ' #\\( ', ' #\\) ', ' #\\" ',
  ' ?\\  ', ' #\\  ', ' \\  ', ' ; )\n', ' ;; "\n', ' #;(z) ', ' #| ( |# ', ' "b\\"c" ', ' w ', 'v', '\n(d ', " '(e) ",
  " '(", ' `(f ,', '\n', '()', ' ; \\\n', ' #(g ', ' #{', ' ,@(h ', " #'fn ", ' |p q| ', ' |p| ', " '#(i ", " #'(j ",
  ' ,@#(m ', ' `#{n ', ' #s(o ', ' #?(:p ', ' #?@(q ', ' #(|r| '];
function randomLisp(r: () => number, dialect: string) {
  let text = '';
  const close = (open: string[]) => {
    const c = CLOSER[open[open.length - 1]];
    text += openers(text + c, dialect)?.length === open.length - 1 ? c : '\n' + c;
  };
  for (let i = 0; i < 24; i++) {
    const piece = PIECES[Math.floor(r() * PIECES.length)], open = openers(text, dialect)!;
    if (piece === CLOSE) { if (open.length) close(open); }
    else if (openers(text + piece, dialect)) text += piece;
  }
  for (let open = openers(text, dialect)!; open.length; open = openers(text, dialect)!) close(open);
  text += '\n';
  assert.ok(balanced(text, dialect), JSON.stringify(text));
  return text;
}
/* The seeds the property runs: LISPY_SEEDS (FROM-TO, or a comma-separated list) when set, for a wider run. */
const seedsFrom = (v: string | undefined, dflt: number[]) => {
  const m = v && /^(\d+)-(\d+)$/.exec(v);
  if (m) return Array.from({ length: Number(m[2]) - Number(m[1]) + 1 }, (_, k) => Number(m[1]) + k);
  return v ? v.split(',').map(Number) : dflt;
};
test('property: every command at random points of random balanced Lisp text, with random counts, keeps it balanced or refuses', async () => {
  const keys = ['>', '<', 'M-r', 'M-R', 'M-s', 'M-S', 'M-J', 'M-v', 'M-x lispy-clone RET', 'M-( ESC'];
  let changed = 0, refusals = 0, runs = 0, braces = 0, spaces = 0;
  const rounds = Number(process.env.LISPY_ROUNDS) || 30;
  // 19 and 29 reach split after a comment whose piece ends in a blank (Clojure's ` #;(z) `).
  for (const seed of seedsFrom(process.env.LISPY_SEEDS, [19, 29, 41, 42, 43, 44, 45, 46])) {
    const r = rng(seed), pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)];
    for (let round = 0; round < rounds; round++) {
      const ext = pick(['scm', 'el', 'clj', 'rkt', 'lisp']);
      await buffer('‸', ext);
      const dialect = ed.Ed.lispDialect(ed.E.current), text = randomLisp(r, dialect), cls = ed.Ed.lex(text, {}, dialect) as Uint8Array;
      // How many texts hold Clojure's { } and #{ } as brackets, and an escaped space (?\ , #\  or \ ) as code.
      if ([...text].some((c, k) => c === '{' && cls[k] === ed.Ed.C.PAR)) braces++;
      if ([...text].some((c, k) => c === ' ' && cls[k] !== ed.Ed.C.CMT && ed.Ed.escapingAt(text, cls, k - 1))) spaces++;
      ev(`(insert ${JSON.stringify(text)})`);
      const typed: string[] = [];
      for (let k = 0; k < 6; k++) {
        const before = ed.text();
        // Off a line's newline, as Normal state keeps the cursor, so a refusal leaves point exactly where it was.
        let pt = Math.floor(r() * before.length);
        if (pt > 0 && before[pt] === '\n' && before[pt - 1] !== '\n') pt--;
        ed.E.current.pt = pt;
        const k0 = pick(keys), key = (r() < 0.3 && !k0.startsWith('M-x') ? `${1 + Math.floor(r() * 3)} ` : '') + k0;
        typed.push(`${pt}:${key}`);
        ed.E.echo = '';
        await press(key);
        runs++;
        const after = ed.text(), where = `seed ${seed} round ${round} (${ext}): ${typed.join(' ')} from ${JSON.stringify(text)} gave ${JSON.stringify(after)} with point ${ed.point()}`;
        if (after !== before) changed++; else if (ed.E.echo) refusals++;
        assert.ok(ed.point() >= 0 && ed.point() <= after.length, where);
        if (ed.E.echo) assert.ok(after === before && ed.point() === pt, `refused with ${ed.E.echo} but changed: ${where}`);
        assert.ok(balanced(after, dialect), where);
        assert.equal(stateOf(), 'normal', typed.join(' '));
      }
    }
  }
  console.log(`lispy property: ${runs} commands, ${changed} changed the text, ${refusals} refused; ${braces} texts with { }, ${spaces} with an escaped space`);
  assert.ok(changed >= 500, `${changed} of ${runs} changed the text`);
  assert.ok(refusals >= 50, `${refusals} refused`);
  assert.ok(braces >= 10 && spaces >= 50, `${braces} texts with { }, ${spaces} with an escaped space`);
});
