// Edwin's Vim keys against real Evil and real Neovim: the shortest cases of the differences the key referee found
// (random texts and keys typed into all three editors). Every expected result is what Evil (28 July 2026) on Emacs 31 and Neovim
// 0.13 both gave. ‸ is the cursor, ⏎ a newline, ⇥ a tab, and · ends a command.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin, type Edwin } from './headless.mts';

interface More { state?: string; mark?: number; register?: [string, [string, string] | null]; marks?: Record<string, number> }
type Row = [text: string, keys: string, expected: string, more?: More];

const CAUSES: Record<string, Row[]> = {
  'visual block: D, X, C and Y take the block': [
    ['a‸a', 'C-v · " A C ESC', '‸a'],
    ['a‸]', 'C-v · " a D', '‸a'],
    ['a‸a', 'C-v · " A X', '‸a'],
    ['‸a', 'C-v · Y', '‸a', { register: ['"', ['a', 'block']] }],
    ['‸⏎', 'C-v · X', '‸⏎'],
    ['a‸bcd⏎efg⏎hij⏎', 'C-v · j · D', '‸a⏎e⏎hij⏎'],
    ['a‸bcd⏎efg⏎hij⏎', 'C-v · j · C ESC', '‸a⏎e⏎hij⏎'],
    ['a‸bcd⏎efg⏎hij⏎', 'C-v · j · l · Y', 'a‸bcd⏎efg⏎hij⏎', { register: ['"', ['bc\nfg', 'block']] }],
  ],
  'visual block: ESC after a change steps back as always': [
    ['a‸bcd⏎efg⏎', 'C-v · j · c ESC', '‸acd⏎eg⏎'],
    ["‸'", 'C-v · " A c j x ESC', 'j‸x'],
    ['‸⏎', 'C-v · I RET ESC', '⏎‸⏎'],
  ],
  'visual block: text put over it goes on every row, lines below it': [
    ['x‸ya⏎cd⏎', 'y l · C-v · j · p', 'x‸ya⏎cy⏎', { register: ['"', ['y\nd', 'block']] }],
    ['x‸ya⏎cde⏎', 'y l · C-v · j · l · p', 'x‸y⏎cy⏎'],
    ['x‸y⏎cd⏎ef⏎', 'y y · C-v · j · p', 'x⏎c⏎‸xy⏎ef⏎'],
    ['x‸y⏎cd', 'y y · C-v · j · p', 'x⏎c⏎‸xy'],
    ['x‸y⏎cd⏎  ef⏎', 'y y · C-v · j · 2 p', 'x⏎c⏎‸xy⏎xy⏎  ef⏎'],
    ['x‸ya⏎cd⏎', 'y l · C-v · j · P', 'x‸ya⏎cy⏎', { register: ['"', ['y', 'char']] }],
  ],
  'visual P leaves the registers': [
    ['‸a', 'v · d · v · P', '‸a', { register: ['"', ['a', 'char']] }],
    ['‸a', 'C-v · " _ P', '‸', { register: ['"', null] }],
    ['x y a‸b⏎cd⏎', 'y y · V · P', '‸x y ab⏎cd⏎', { register: ['"', ['x y ab\n', 'line']] }],
  ],
  'visual g J joins without blanks': [
    ['‸a⏎b⏎', 'V · j · g J', 'a‸b⏎'],
    ['‸a⏎ b⏎', 'v · j · g J', 'a‸ b⏎'],
    ['‸a⏎  b⏎c⏎d⏎', 'v · 2 j · g J · .', 'a  bc‸d⏎'],
  ],
  'visual: h, j, k and l may stand on the end of the line': [
    ['‸a', 'v · l', 'a‸', { state: 'visual-char', mark: 0 }],
    ['a⏎a‸ ', 'v · k', 'a‸⏎a ', { state: 'visual-char', mark: 3 }],
    ['ab⏎e‸fgh⏎', 'l · l · v · k · d', 'a‸b⏎'],
    ['a‸b⏎cd⏎', 'v · 9 l · y', 'a‸b⏎cd⏎', { register: ['"', ['b\n', 'char']] }],
    ['a‸bcd⏎e⏎efg⏎', 'C-v · j · d', 'a‸cd⏎e⏎efg⏎'],
    ['a‸bcd⏎e⏎efg⏎', 'C-v · j · c Z ESC', 'a‸Zcd⏎eZ⏎efg⏎'],
  ],
  'an empty pair over two lines has no line inside': [
    ['f {‸⏎}⏎', 'd i {', 'f {⏎‸}⏎'],
    ['(‸⏎)', 'd i (', '(⏎‸)'],
  ],
  'a closing bracket alone on its line stays there': [
    ['f { ‸a⏎  b⏎  }⏎', 'd i {', 'f ‸{⏎  }⏎', { register: ['"', [' a\n  b', 'char']] }],
    ['f { ‸a⏎  b⏎  }⏎', 'c i { x ESC', 'f {‸x⏎  }⏎'],
    ['f {⏎  ‸a⏎  b }⏎', 'd i {', 'f {⏎‸}⏎'],
    ['f (‸a,⏎  b⏎)', 'd i (', 'f ‸(⏎)'],
    ['f {⏎  ‸a⏎  b⏎  }⏎', 'v i { · y', 'f {⏎‸  a⏎  b⏎  }⏎', { register: ['"', ['  a\n  b\n', 'char']] }],
  ],
  'bracket objects look ahead for a pair': [
    ['‸ ()', 'c i ( x ESC', ' (‸x)'],
    ['‸a(a)', 'd i (', 'a(‸)'],
    ['‸⏎[]⏎', 'd a [', '⏎‸⏎'],
    ['‸ {a}', 'g U i {', ' {‸A}'],
    ['‸a<>', '> a >', '  ‸a<>'],
    ['‸⏎(a)', 'v i (', '⏎(‸a)', { state: 'visual-char', mark: 2 }],
    ['‸⏎(()', 'c 2 i b x ESC', '⏎((‸x)'],
    ['a‸a{}', '< a }', '‸aa{}'],
    ['fo‸o(bar(baz), qux)', 'd i (', 'foo(‸)'],
    ['f(a)‸ b (c) d', 'd a (', 'f(a) b ‸ d'],
    ['‸(a [b]', 'd i (', '‸(a [b]'],
  ],
  'change on nothing starts inserting': [
    ['‸', 'c w e ESC', '‸e'],
    ['‸', 'c l e ESC', '‸e'],
    ['‸', 'c W SPC ESC', '‸ '],
    ['‸ ', 'c e ESC', '‸'],
    ['‸a', 'c e ESC', '‸'],
    ['‸⏎  ', 'c w ESC', '‸⏎  '],
  ],
  'D and C with a count leave the last line break': [
    ['a‸ ⏎⏎', '3 D', '‸a⏎'],
    ['a‸ ⏎⏎', '4 C ESC', '‸a⏎'],
    ['a‸b⏎cd⏎ef⏎', '9 D', '‸a⏎'],
  ],
  'visual A on an empty last line stays on it': [
    ['‸⏎⏎', 'j · v · A ) ESC', '⏎‸)⏎'],
  ],
  'a counted insert ends with ESC': [
    ['‸a', '7 a DEL ESC', '‸'],
    [' a‸ ', '5 i DEL ESC', '‸ '],
    ['‸', '2 a C-o k ESC', '‸'],
    ['‸', '2 R C-o ; ESC', '‸'],
    ['‸', '5 i DEL C-d ESC', '‸'],
    ['‸⏎', '3 i C-o x RET ESC', '⏎‸⏎'],
  ],
  'C-o in a counted insert ends the count': [
    ['‸', '2 i x C-o w ESC', '‸x'],
    ['‸', '7 O C-o 0 ESC', '‸⏎'],
    ['‸', '7 R x C-o b ESC', '‸x'],
  ],
  'replace: C-u and C-w go back over what was typed': [
    ['{‸a', 'R C-u ESC', '‸{a'],
    ['a‸a', 'R C-w ESC', '‸aa'],
    ['‸>', 'R ) C-u ESC', '‸>'],
    ['‸', 'R w x ESC · R C-w ESC', '‸wx'],
    ['⏎‸⏎', 'R C-u ESC', '‸⏎⏎'],
    ['‸a', 'R x RET DEL ESC', '‸x'],
    ['‸a b c d', 'R x C-o w y DEL DEL ESC', '‸x b c d'],
  ],
  'replace: C-o comes back to replace': [
    ['‸a', 'R C-o e ) ESC', '‸)'],
    ['‸a', 'R C-o $ DEL ESC', '‸a'],
    ['‸aa', 'R C-o g _ DEL ESC', '‸aa'],
    ['‸a b', 'R C-o l x ESC', 'a‸xb'],
  ],
  'insert: C-u at the start of a line joins it': [
    ['‸(', 'o C-u ESC', '‸('],
    ['⏎‸a', 'I C-u ESC', '‸a'],
    ['⏎‸⏎', 'i C-u ESC', '‸⏎'],
    ['‸', '5 o C-u ESC', '‸'],
  ],
  'insert: C-w over blanks and line starts': [
    ['‸ "⏎', 'o C-w ESC', ' "⏎‸⏎'],
    ['⏎ ‸ ', 'i C-w ESC', '⏎‸ '],
    ['‸ "', 'o C-w DEL ESC', ' ‸"'],
    ['⏎ ‸a', 'I C-w SPC ESC', '⏎‸ a'],
  ],
  'insert: C-o at the end of the line': [
    ['‸a', 'A C-o | e ESC', 'a‸e'],
    ['‸', 'i e C-o , x ESC', 'e‸x'],
    ['‸', 'o C-o e e ESC', '⏎‸e'],
    ['‸aa', 'i C-o } ESC', '‸aa'],
    ['ab‸c⏎de⏎', 'A C-o k x ESC', 'abc‸x⏎de⏎'],
    ['ab‸c⏎', 'A C-o y y x ESC', 'abc‸x⏎'],
    ['a‸b c', 'A C-o F c x ESC', 'ab c‸x'],
    ['a‸b c', 'i C-o } x ESC', 'ab ‸xc'],
  ],
  'indentation is not left on an empty line': [
    ['‸⇥⏎', 'o ESC', '⇥⏎‸⏎'],
    ['‸ ⏎', 'o RET ESC', ' ⏎⏎‸⏎'],
    [' ‸a⏎', 'C RET ESC', ' ⏎‸⏎'],
    ['‸ ', 'O RET ESC', '⏎‸⏎ '],
    ['‸ ⏎', 'c c ESC', '‸⏎'],
    ['‸ ⏎', 'A RET ESC', ' ⏎‸⏎'],
    [' ‸b⏎', 'o C-o k ESC', '‸ b⏎⏎'],
    [' ‸b⏎', 'o C-o z z x ESC', ' b⏎‸x⏎'],
  ],
  'r RET takes the blanks after it': [
    ['‸  ⏎', 'r RET', '⏎‸⏎'],
    ['⇥‸a⏎', 'r RET', '⇥⏎‸⏎'],
  ],
  'insert: C-t and C-d go to whole steps': [
    ['‸', 'i C-t ESC', ' ‸ '],
    ['‸   a', 'I C-t ESC', '   ‸ a'],
    ['‸   a', 'I C-d ESC', ' ‸ a'],
    ['‸', 'o C-t x ESC', '⏎  ‸x'],
  ],
  'visual text objects choose their kind and start afresh': [
    ['‸a()', 'V · a (', 'a(‸)', { state: 'visual-char', mark: 1 }],
    ['‸(a)', 'C-v · i )', '(‸a)', { state: 'visual-char', mark: 1 }],
    ['‸', 'V · i W', '‸', { state: 'visual-char', mark: 0 }],
    ['a"a‸"', 'v · 4 % · i "', '‸a"a"', { state: 'visual-char', mark: 3 }],
    ['a‸ ', 'v · 0 · a W', '‸a ', { state: 'visual-char', mark: 1 }],
  ],
  'visual: cursor after y and gv': [
    ['‸aa', 'V · E · y', '‸aa'],
    ['‸aa', 'v · i p · y', '‸aa'],
    ['‸\'a', 'v · e · Y', '‸\'a'],
  ],
  'visual: motions at the end of the line': [
    ['‸a', 'v · l', 'a‸', { state: 'visual-char', mark: 0 }],
    ['‸a', 'C-v · l', 'a‸', { state: 'visual-block', mark: 0 }],
    ['‸ ⏎', 'v · e', ' ‸⏎', { state: 'visual-char', mark: 0 }],
    ['a⏎a‸ ', 'v · k', 'a‸⏎a ', { state: 'visual-char', mark: 3 }],
  ],
  'e and E at the end, ge and gE at an empty first line': [
    ['‸  ', 'e', ' ‸ '],
    ['‸⏎⏎', 'e', '⏎‸⏎'],
    ['‸ ⇥', 'E', ' ‸⇥'],
    ['‸a⏎', 'C-v · E', 'a‸⏎', { state: 'visual-block', mark: 0 }],
    ['⏎‸⏎', 'g e', '‸⏎⏎'],
    ['⏎‸⏎', 'g E', '‸⏎⏎'],
    ['‸⏎⏎', 'd E', '‸'],
  ],
  'operators over a blank last line': [
    ['‸⏎ ', 'd W', '‸ '],
    ['‸⏎⏎', 'd 3 $', '‸'],
    ['‸a⏎', 'y 2 W', '‸a⏎', { register: ['"', ['a', 'char']] }],
    ['‸)', '3 > {', '‸)'],
    ['‸⏎a', '> a W', '‸⏎  a'],
  ],
  'repeat of a visual change, of ~ and of a paste': [
    ['‸a', 'v · > · 3 .', '    ‸a'],
    ['‸ a', '~ · .', ' ‸A'],
    ['‸ --', '~ · .', ' -‸-'],
    ['‸aa', 'x · < i p · .', '‸a'],
  ],
  'RET and + begin a new column for j and k': [
    ['[‸ ⏎⏎', 'RET · k', '‸[ ⏎⏎'],
  ],
  'f F t T that find nothing are remembered': [
    ['‸(x', 'F x · ,', '(‸x'],
    ['‸aa', 'F a · g _ · ;', '‸aa'],
    ['‸ o', 'F o · ,', ' ‸o'],
  ],
  'visual: iw, aw, ip and ap again take the next one along': [
    ['‸aa bb cc dd⏎', 'v · i w · i w', 'aa‸ bb cc dd⏎', { state: 'visual-char', mark: 0 }],
    ['‸aa bb cc dd⏎', 'v · i w · 2 i w', 'aa b‸b cc dd⏎', { state: 'visual-char', mark: 0 }],
    ['‸aa bb cc dd⏎', 'v · a w · a w', 'aa bb‸ cc dd⏎', { state: 'visual-char', mark: 0 }],
    ['aa bb cc d‸d⏎', 'v · 2 h · i w', 'aa bb ‸cc dd⏎', { state: 'visual-char', mark: 10 }],
    ['a⏎‸b⏎⏎c⏎⏎d⏎', 'v · i p · i p', 'a⏎b⏎‸⏎c⏎⏎d⏎', { state: 'visual-line', mark: 0 }],
    ['a⏎‸b⏎⏎c⏎⏎d⏎', 'v · a p · a p', 'a⏎b⏎⏎c⏎‸⏎d⏎', { state: 'visual-line', mark: 0 }],
  ],
  'visual: a pair or string ahead takes the place of the selection': [
    ['‸x (ab) y⏎', 'v · e · i (', 'x (a‸b) y⏎', { state: 'visual-char', mark: 3 }],
    ['‸x (ab) y⏎', 'v · l · l · l · i (', 'x (a‸b) y⏎', { state: 'visual-char', mark: 3 }],
    ['‸x "ab" y⏎', 'v · l · i "', 'x "a‸b" y⏎', { state: 'visual-char', mark: 3 }],
  ],
  'undo puts the cursor back where it was before the command': [
    ['a‸a', 'g U _ · u', 'a‸a'],
    ['‸⏎a', 'g ~ + · u', '‸⏎a'],
    ['a‸ ', 'X · u', 'a‸ '],
    ['‸⇥', 'A SPC ESC · 4 u', '‸⇥'],
    ['ab c‸d ef⏎', 'd d · u', 'ab c‸d ef⏎'],
    ['a (b‸c) d⏎', 'd i ( · u', 'a (b‸c) d⏎'],
    ['a‸b⏎cd⏎', 'J · u', 'a‸b⏎cd⏎'],
    ['a‸b⏎cd⏎', 'x · j · x · 2 u', 'a‸b⏎cd⏎'],
  ],
  'visual block: a pair makes it characters, a paragraph lines': [
    ['(a‸b) c⏎', 'C-v · i (', '(a‸b) c⏎', { state: 'visual-char', mark: 1 }],
    ['(a‸b) c⏎', 'C-v · a (', '(ab‸) c⏎', { state: 'visual-char', mark: 0 }],
    ['a‸a⏎⏎b⏎', 'C-v · a p · d', '‸b⏎'],
  ],
  'typing goes on at the end of the line after C-o has shortened it': [
    ['‸abcd⏎next⏎', 'A C-o x Z ESC', 'abc‸Z⏎next⏎'],
    ['‸abcd⏎next⏎', 'A C-o D Z ESC', 'abc‸Z⏎next⏎'],
    ['‸a⏎next⏎', 'A C-o x Z ESC', '‸Z⏎next⏎'],
    ['‸ab cd⏎next⏎', 'A C-o d b Z ESC', 'ab d‸Z⏎next⏎'],
  ],
};

const { Ed, E, L, keys, eval: ev } = await startEdwin({ workers: false });
const stateOf: (b: Edwin) => string = (globalThis as unknown as { EvilCore: Edwin }).EvilCore.stateOf;
ev('(set! electric-pair-enabled #f) (set! corfu-auto #f)');
const raw = (s: string) => s.replace(/⏎/g, '\n').replace(/⇥/g, '\t');
const shown = (text: string, pt: number) => (text.slice(0, pt) + '‸' + text.slice(pt)).replace(/\n/g, '⏎').replace(/\t/g, '⇥');

let n = 0;
async function run([text, typed, , more = {}]: Row): Promise<[string, More]> {
  const old = E.current, b = Ed.getBufferCreate(`referee-${++n}`), t = raw(text);
  b.mode = 'fundamental-mode';
  Ed.setWindowBuffer(b);
  if (old.name.startsWith('referee-')) { Ed.markSaved(old); L.call('kill-buffer', [old]); }
  b.text = t.replace('‸', ''); b.pt = t.indexOf('‸');
  Ed.clearUndo(b); Ed.markSaved(b);
  E.registers = {}; E.killRing.length = 0; E.search = { pattern: null, dir: 1 }; E.dotLast = null; E.lastMacro = null;
  ev('(set! evil-last-find #f) (set! evil--last-substitution #f)');
  for (const command of typed.split(' · ')) await keys(command);
  const state = stateOf(b), end: More = {};
  if (state !== 'normal') { end.state = state === 'visual' ? `visual-${b.visual}` : state; if (state === 'visual') end.mark = b.mark; }
  if (more.register) { const r = E.registers[more.register[0]]; end.register = [more.register[0], r ? [r.text, r.type] : null]; }
  if (more.marks) end.marks = Object.fromEntries(Object.keys(more.marks).map(m => [m, b.marks[m]]));
  const seen = shown(b.text, b.pt);
  if (state !== 'normal') await keys('ESC ESC'); // the next row begins in Normal state
  return [seen, end];
}

for (const [cause, rows] of Object.entries(CAUSES)) {
  test(cause, async () => {
    const wrong: string[] = [];
    for (const row of rows) {
      const [seen, end] = await run(row), [text, typed, expected, more = {}] = row;
      try { assert.deepEqual([seen, end], [expected, more]); } catch { wrong.push(`${text}  ${typed}\n    Edwin ${seen} ${JSON.stringify(end)}\n    Evil  ${expected} ${JSON.stringify(more)}`); }
    }
    assert.equal(wrong.length, 0, `${wrong.length} of ${rows.length} rows differ\n${wrong.join('\n')}`);
  });
}
