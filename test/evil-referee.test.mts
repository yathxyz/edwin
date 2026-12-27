// Edwin's Vim keys against real Evil and real Neovim: the shortest cases of the differences the key referee found
// (random texts and keys typed into all three editors). Every expected result is what Evil (28 July 2026) on Emacs 31 and Neovim
// 0.13 both gave, except where the name says whose it is. ‸ is the cursor, ⏎ a newline, ⇥ a tab, and · ends a command.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin, type Edwin } from './headless.mts';

interface More { state?: string; mark?: number; register?: [string, [string, string] | null]; marks?: Record<string, number> }
type Row = [text: string, keys: string, expected: string, more?: More];

const CAUSES: Record<string, Row[]> = {
  'a search offset puts the cursor in or beside the match, and an operator takes the text up to there': [
    ['‸x foo bar foo baz foo⏎', '/ f o o / e RET', 'x fo‸o bar foo baz foo⏎'],
    ['‸x foo bar foo baz foo⏎', '/ f o o / e RET · n', 'x foo bar fo‸o baz foo⏎'],
    ['‸x foo bar foo baz foo⏎', '/ f o o / e + 1 RET · n', 'x foo bar foo‸ baz foo⏎'],
    ['‸x foo bar foo baz foo⏎', '/ f o o / s + 1 RET · n', 'x foo bar f‸oo baz foo⏎'],
    ['‸x foo bar foo baz foo⏎', '/ f o o / b - 1 RET', 'x‸ foo bar foo baz foo⏎'],
    ['x‸x foo bar foo⏎', '/ f o o / b - 2 RET', 'x‸x foo bar foo⏎'],
    ['‸x / 7⏎', '/ [ [ : d i g i t : ] / ] / e RET', 'x ‸/ 7⏎'],
    ['‸foo[ x⏎', ': s / \\ V f o o [ / x ] / RET', '‸x] x⏎'],
    ['a⏎  ‸b⏎foo⏎c⏎  d⏎foo⏎g⏎  h⏎', '/ f o o / + 2 RET · n', 'a⏎  b⏎foo⏎c⏎  d⏎foo⏎g⏎‸  h⏎'],
    ['a⏎  ‸b⏎foo⏎c⏎  d⏎foo⏎g⏎  h⏎', '/ f o o / 1 RET · n · N', 'a⏎  b⏎foo⏎c⏎  d⏎foo⏎‸g⏎  h⏎'],
    ['a⏎  ‸b⏎foo⏎c⏎', '/ f o o / - 1 RET', 'a⏎‸  b⏎foo⏎c⏎'],
    ['x foo bar foo ba‸z foo⏎', '? f o o ? e RET', 'x foo bar fo‸o baz foo⏎'],
    ['x foo bar foo ba‸z foo⏎', '? f o o ? e RET · N', 'x foo bar foo baz fo‸o⏎'],
    ['‸a?b foo a?b⏎', '? a \\ ? b ? e RET', 'a?b foo a?‸b⏎'],
    ['‸x foo bar foo baz foo⏎', '2 / f o o / e RET · n', 'x foo bar foo baz fo‸o⏎'],
    ['‸x foo bar foo baz foo⏎', '/ f o o / e RET · / RET', 'x foo bar fo‸o baz foo⏎'],
    ['‸x foo bar foo baz foo⏎', '/ f o o / e RET · / / RET', 'x foo bar ‸foo baz foo⏎'],
    ['‸x foo bar foo baz foo⏎', '/ f o o / e RET · 0 · * · n', '‸x foo bar foo baz foo⏎'],
    ['‸x foo bar foo baz foo⏎', 'd / f o o / e RET', '‸ bar foo baz foo⏎'],
    ['‸x foo bar foo baz foo⏎', 'd / f o o / e RET · .', '‸ baz foo⏎'],
    ['‸x foo bar foo baz foo⏎', '/ f o o / e RET · d n', 'x fo‸ baz foo⏎'],
    ['x foo bar foo ba‸z foo⏎', 'd ? f o o ? e RET', 'x foo bar fo‸ foo⏎'],
    ['a⏎  ‸b⏎foo⏎c⏎  d⏎', 'd / f o o / + 1 RET', 'a⏎  ‸d⏎'],
    ['‸x foo bar foo⏎', 'v / f o o / e RET d', '‸ bar foo⏎'],
  ],
  'a search offset: Neovim, where n or N of Evil finds the same match again': [
    ['‸x foo bar foo baz foo⏎', '/ f o o / b - 1 RET · n', 'x foo bar‸ foo baz foo⏎'],
    ['‸x foo bar foo baz foo⏎', '/ f o o / e RET · n · N', 'x fo‸o bar foo baz foo⏎'],
    ['x foo bar foo ba‸z foo⏎', '? f o o ? e + 1 RET · n', 'x foo‸ bar foo baz foo⏎'],
    ['‸a a/b foo a/b⏎', '/ [ / ] / e RET', 'a a‸/b foo a/b⏎'],
  ],
  'a search offset: Evil, where Neovim takes the match at the cursor, and for s and b not the character reached': [
    ['‸foo bar foo baz foo⏎', '/ f o o / e RET', 'foo bar fo‸o baz foo⏎'],
    ['‸x foo bar foo⏎', 'd / f o o / s + 1 RET', '‸o bar foo⏎'],
  ],
  'a macro is one undo step, with its count, its repetitions and the macros in it': [
    ['‸abcdef⏎', 'q a x x q · @ a · u', '‸cdef⏎'],
    ['‸abcdefgh⏎', 'q a x q · 3 @ a · u', '‸bcdefgh⏎'],
    ['‸abcdefgh⏎', 'q a x q · 3 @ a · u · C-r', '‸efgh⏎'],
    ['‸abcdefgh⏎', 'q a x q · @ a · 2 @ @ · u · u', '‸bcdefgh⏎'],
    ['‸abcdefgh⏎', 'q a x q · 2 @ a · @ a · 2 u · C-r', '‸defgh⏎'],
    ['‸abcdefgh⏎', 'q a x q · q b @ a x q · @ b · u', '‸defgh⏎'],
    ['‸abcdefgh⏎', 'q a x . q · @ a · u', '‸cdefgh⏎'],
    ['‸abcdefgh⏎', 'q a x q · 3 @ a · . · u', '‸efgh⏎'],
    ['‸abcdefgh⏎', 'q a x q · 3 @ a · u · x · u · u', '‸abcdefgh⏎'],
    ['‸ab⏎cd⏎ef⏎gh⏎', 'q a A z ESC j q · 9 @ a · u', 'abz⏎c‸d⏎ef⏎gh⏎'],
    ['‸ab⏎cd⏎ef⏎', ': s / $ / z / RET · j · 2 @ : · u', 'abz⏎‸cd⏎ef⏎'],
  ],
  'a macro is one undo step: Evil, where Neovim leaves the cursor at the first change, or cannot be asked': [
    ['‸ab⏎cd⏎ef⏎gh⏎', 'q a A z ESC j q · 2 @ a · u · C-r', 'abz⏎cdz⏎ef‸z⏎gh⏎'],
    ['‸abcdefgh⏎', 'q a x x u q · @ a', '‸cdefgh⏎'],
    ['‸xAz⏎cd⏎ef⏎', '" a y $ · j · @ a · y ESC · u', 'xAz⏎d‸z⏎ef⏎'],
    ['‸xAz⏎cd⏎ef⏎', '" a y $ · j · @ a · y ESC · u · u', 'xAz⏎‸cd⏎ef⏎'],
    ['‸xAz⏎cd⏎ef⏎', '" a y $ · j · @ a · y ESC · u · C-r', 'xAz⏎dz‸y⏎ef⏎'],
  ],
  'C-o runs the whole of a macro or a repeated change in Normal state, then goes back to inserting': [
    ['foo ‸bar baz⏎', 'q a x q · i C-o 3 @ a z ESC', 'foo ‸zbaz⏎'],
    ['foo ‸bar baz⏎', 'q a A y ESC q · 0 · i C-o @ a z ESC', 'foo bar bazy‸zy⏎'],
    ['‸ab cd ef⏎', 'q a d w q · i C-o @ a z ESC · u', '‸ef⏎'],
    ['‸abc def ghi⏎', 'q a w x q · 0 · R C-o @ a z ESC', 'abc ‸z ghi⏎'],
    ['‸abc def ghi⏎', 'q a x q · a C-o @ a z C-o @ a y ESC', 'bz‸ydef ghi⏎'],
    ['‸abc def ghi⏎', 'q a v e d q · i C-o @ a z ESC', '‸z ghi⏎'],
    ['‸a b c d⏎e f g h⏎', 'q b x q · q a i C-o @ b y ESC q · j · i C-o @ a z ESC', 'yb c d⏎‸zy f g h⏎'],
    ['‸abc def⏎', 'q a x q · A C-o @ a z ESC', 'bc de‸z⏎'],
    ['‸abc def⏎', 'q a A k ESC q · A C-o @ a z ESC', 'abc defkk‸z⏎'],
    ['‸abc def⏎', 'q a b q · A C-o @ a z ESC', 'abc ‸zdef⏎'],
  ],
  'C-o with a macro or a repeated change: one witness': [
    ['‸abc def ghi⏎', 'x · i C-o 2 . z ESC', '‸z def ghi⏎'], // Neovim; in Evil . does nothing here
    ['‸abc def ghi⏎', 'A q ESC · 0 · i C-o . z ESC', 'abc def ghiq‸zq⏎'],
    ['‸abc def ghi⏎', 'q a f z x q · i C-o @ a z ESC', '‸zbc def ghi⏎'], // Evil; Neovim does not insert z
  ],
  'C-o works in :norm too, and is over with it': [
    ['‸abc def⏎', 'q a i C-o x y ESC q · : n o r m SPC @ a RET · x', '‸bc def⏎'],
    ['‸abc def⏎', 'q a A C-o 0 y ESC q · : n o r m SPC 2 @ a RET', '‸yyyabc def⏎'],
    ['‸abc def ghi⏎', 'q b d w q · q a i C-o @ b y ESC q · : n o r m SPC @ a RET', '‸y⏎'],
    ['‸abc def⏎', 'q a i C-o f z y ESC q · : n o r m SPC @ a RET · x', '‸abc def⏎'],
    ['‸abc def⏎', 'q a i C-o x y ESC q · : n o r m SPC @ a RET · i z ESC', '‸zybc def⏎'],
  ],
  'deleted lines go to register 1 also when a register is named': [
    ['‸one⏎two⏎x⏎y⏎', '" a d d · " 1 p', 'two⏎‸one⏎x⏎y⏎', { register: ['a', ['one\n', 'line']] }],
    ['‸one⏎two⏎x⏎y⏎', '" a d d · . · " 2 p', 'x⏎‸one⏎y⏎'],
    ['‸one⏎two⏎x⏎y⏎', '" a y y · j · " A d d · " 1 p', 'one⏎x⏎‸two⏎y⏎', { register: ['a', ['one\ntwo\n', 'line']] }],
    ['‸one⏎two⏎x⏎y⏎', '" a c c Q ESC · j · " 1 p', 'Q⏎two⏎‸one⏎x⏎y⏎'],
    ['‸one⏎two⏎x⏎y⏎', 'd d · " + d d · " 2 p', 'x⏎‸one⏎y⏎'],
    ['‸one⏎two⏎x⏎y⏎', 'd d · " 1 d d · " 2 p', 'x⏎‸two⏎y⏎'],
    ['‸one⏎two⏎x⏎y⏎', 'd d · " 3 d d · " 1 p', 'x⏎‸two⏎y⏎', { register: ['3', null] }],
    ['‸one⏎two⏎x⏎y⏎', ': d SPC a RET · " 1 p', 'two⏎‸one⏎x⏎y⏎'],
    ['‸one⏎two⏎x⏎y⏎', 'C-v j · " a d · " 1 p', 'n‸oe⏎wto⏎x⏎y⏎'],
    ['‸one⏎two⏎x⏎', '" a v j d · " 1 p', 'w‸one⏎to⏎x⏎'],
    ['‸one⏎two⏎x⏎', '" _ d d · " 1 p', '‸two⏎x⏎'],
  ],
  '~ changes one letter into one letter': [
    ['‸ß x⏎', '~', 'ẞ‸ x⏎'],
    ['‸ẞ x⏎', '~', 'ß‸ x⏎'],
    ['‸straße x⏎', 'g ~ i w', '‸STRAẞE x⏎'],
    ['‸straße x⏎', 'v e ~', '‸STRAẞE x⏎'],
    ['‸ß⏎ß⏎', 'C-v j ~', '‸ẞ⏎ẞ⏎'],
    ['‸ßß x⏎', '2 ~', 'ẞẞ‸ x⏎'],
    ['‸ﬁx⏎', '~', 'ﬁ‸x⏎'],
    ['‸ŉx⏎', '~', 'ŉ‸x⏎'],
    ['‸ᾳx⏎', '~', 'ᾼ‸x⏎'],
    ['‸𐐨x⏎', '~', '𐐀‸x⏎'],
  ],
  'words end where the script changes, for Han, kana and Hangul': [
    ['‸日本語abc def⏎', 'w', '日本語‸abc def⏎'],
    ['‸日本語abc def⏎', 'e', '日本‸語abc def⏎'],
    ['‸日本語abc def⏎', 'd w', '‸abc def⏎'],
    ['‸カタカナ漢字ひらがな x⏎', 'w · w', 'カタカナ漢字‸ひらがな x⏎'],
    ['‸ラーメン屋 x⏎', 'd i w', '‸屋 x⏎'],
    ['‸人々は x⏎', 'w · w', '人々‸は x⏎'],
    ['‸漢2字 b⏎', 'w', '漢‸2字 b⏎'],
    ['‸ｱｲｳabc x⏎', 'w', 'ｱｲｳabc ‸x⏎'],
    ['‸ｱｲｳ漢 x⏎', 'w', 'ｱｲｳ‸漢 x⏎'],
    ['‸한국어漢字 x⏎', 'w', '한국어‸漢字 x⏎'],
    ['‸aーb x⏎', 'w', 'a‸ーb x⏎'],
    ['‸か゛き x⏎', 'w', 'か゛き ‸x⏎'],
    ['漢é字‸ x⏎', 'b · b', '漢‸é字 x⏎'],
    ['漢é字 ‸x⏎', 'g e · g e', '漢‸é字 x⏎'],
    ['‸東京abc語 x⏎', 'c i w Q ESC', '‸Qabc語 x⏎'],
    ['‸漢字ab x⏎', 'c 2 w Q ESC', '‸Q x⏎'],
    ['‸漢字かな x⏎', '2 d a w', '‸x⏎'],
    ['‸漢字かな x⏎', 'v i w i w d', '‸ x⏎'],
    ['漢字ab‸ x⏎', 'i C-w ESC', '漢‸字 x⏎'],
    ['‸漢字 かなx⏎', 'W', '漢字 ‸かなx⏎'],
  ],
  'words end where the script changes: Evil, where Neovim differs, and the alphabets that stay one kind (Neovim)': [
    ['‸あーa x⏎', 'w', 'あー‸a x⏎'],
    ['‸アーあ x⏎', 'w', 'アーあ ‸x⏎'],
    ['‸々。a x⏎', 'w', '々‸。a x⏎'],
    ['‸abcабв x⏎', 'w', 'abcабв ‸x⏎'],
  ],
  'a letter of two units, or with a combining mark, is one letter of its word': [
    ['‸𠮷野家 x⏎', 'd i w', '‸ x⏎'],
    ['‸か́な漢 x⏎', 'd i w', '‸漢 x⏎'],
    ['‸カﾞナ x⏎', 'd i w', '‸ x⏎'],
    ['カﾞナ‸ x⏎', 'b', '‸カﾞナ x⏎'],
    ['‸é́a x⏎', 'd i w', '‸ x⏎'],
  ],
  'visual block: r over a tab or a wide letter fills its width, and what stands beside the block keeps its column': [
    ['‸a⇥b⏎cdefghijkl⏎', 'l C-v r x', 'a‸xxxxxxxb⏎cdefghijkl⏎'],
    ['‸a漢b⏎cdef⏎', 'l C-v r x', 'a‸xxb⏎cdef⏎'],
    ['‸a⇥b⏎cd⏎', 'l C-v r 界', 'a‸界界界 b⏎cd⏎'],
    ['‸abZ⏎abZ⏎', 'C-v j l r 界', '‸界Z⏎界Z⏎'],
    ['‸abcZ⏎', 'C-v 2 l r 界', '‸界 Z⏎'],
    ['‸abc⏎x⇥Z⏎abc⏎', '2 l C-v 2 j r 界', 'ab‸界⏎x 界    Z⏎ab界⏎'],
    ['‸abcdefghijkl⏎a⇥b⏎abcdefghijkl⏎', 'l l C-v j j r x', 'ab‸xdefghijkl⏎a x     b⏎abxdefghijkl⏎'],
    ['‸abcdefghijkl⏎a⇥b⏎abcdefghijkl⏎', 'l l C-v j j l r x', 'ab‸xxefghijkl⏎a xx    b⏎abxxefghijkl⏎'],
    ['‸abcdefghijkl⏎a⇥b⏎abcdefghijkl⏎', 'l l C-v j j r x · .', 'ab‸xdefghijkl⏎a x     b⏎abxdefghijkl⏎'],
    ['‸a⇥b⏎cd⏎', 'l C-v j $ r x', 'a‸xxxxxxxx⏎cx⏎'],
    ['‸ab⏎⏎abcdefghijkl⏎', 'l C-v j j r x', 'a‸x⏎⏎axcdefghijkl⏎'],
  ],
  'visual block: r over a part of a wide letter leaves a blank for the rest (Neovim; Evil counts letters)': [
    ['‸abcd⏎a漢b⏎abcd⏎', 'l l C-v j j r x', 'ab‸xd⏎a xb⏎abxd⏎'],
    ['‸abcd⏎a漢b⏎abcd⏎', 'C-v j j l r x', '‸xxcd⏎xx b⏎xxcd⏎'],
  ],
  'a count or a register among the keys of :g … :norm is for one command on one line': [
    ['‸foobar⏎foobar⏎foobar⏎', ': g / f o o / n o r m SPC 2 x RET', 'obar⏎obar⏎‸obar⏎'],
    ['‸foobar⏎foobar⏎foobar⏎', ': g / f o o / n o r m SPC 2 x x RET', 'bar⏎bar⏎‸bar⏎'],
    ['‸a b c d⏎a b c d⏎', ': g / a / n o r m SPC 3 l x RET', 'a bc d⏎a b‸c d⏎'],
    ['‸foobar⏎foobar⏎', ': g / f o o / n o r m SPC " a x l x RET', 'obar⏎o‸bar⏎', { register: ['a', ['f', 'char']] }],
  ],
  'a count or a register that :norm leaves without a command is forgotten': [
    ['‸foobar⏎foobar⏎', ': % n o r m SPC 2 x 3 RET', 'obar⏎‸obar⏎'],
    ['‸foobar⏎foobar⏎', ': g / f o o / n o r m SPC 2 x 3 RET', 'obar⏎‸obar⏎'],
    ['‸foobar⏎foobar⏎', ': n o r m SPC 2 x " a 3 RET · x', '‸bar⏎foobar⏎', { register: ['a', null] }],
  ],
  '. repeats the change :g typed with :norm': [
    ['‸abcd⏎fooXYZ⏎', 'r Z i C-o : g / ^ f o o / n o r m SPC x . RET ESC', 'Zbcd⏎‸oXYZ⏎'],
    ['‸foo⏎bar⏎foo⏎', ': g / f o o / n o r m SPC x RET · g g · .', '‸o⏎bar⏎oo⏎'],
    ['‸foo⏎bar⏎foo⏎', ': g / f o o / n o r m SPC 2 x RET · 2 G · .', 'o⏎‸r⏎o⏎'],
    ['‸foo⏎bar⏎foo⏎', ': g / f o o / n o r m SPC v l d RET · 2 G · .', 'o⏎‸r⏎o⏎'],
    ['‸foo⏎bar⏎foo⏎', ': g / f o o / n o r m SPC x . RET · 2 G · .', 'o⏎‸ar⏎o⏎'],
    ['‸foo⏎bar⏎foo⏎', 'r z · : g / f o o / n o r m SPC 0 RET · 2 G · .', 'zoo⏎‸zar⏎foo⏎'],
    ['‸foo⏎bar⏎foo⏎', 'r z · : g / b a r / d RET · g g · .', '‸zoo⏎foo⏎'],
  ],
  'an emoji is a word of its own beside punctuation': [
    ['‸⌚! x⏎', 'w', '⌚‸! x⏎'],
    ["‸😀' x⏎", 'w', "😀‸' x⏎"],
    ["‸😀' x⏎", 'd w', "‸' x⏎"],
    ["‸😀🎉' x⏎", 'w', "😀🎉‸' x⏎"],
    ["‸❤️' x⏎", 'w', "❤️‸' x⏎"],
    ["‸👍🏽' x⏎", 'w', "👍🏽‸' x⏎"],
    ["‸🇩🇪' x⏎", 'w', "🇩🇪‸' x⏎"],
    ['.😀‸ x⏎', 'b', '.‸😀 x⏎'],
    ["‸👨‍👩‍👧' x⏎", 'w', "👨‍👩‍👧‸' x⏎"], // Neovim; Evil stops inside the family
  ],
  ':g … :norm takes m, R, and o and O with a count': [
    ['‸foo⏎bar⏎foo⏎', ': g / o / n o r m SPC m a RET', 'foo⏎bar⏎‸foo⏎', { marks: { a: 8 } }],
    ['‸foo⏎bar⏎foo⏎', ': g / o / n o r m SPC R z RET', 'zoo⏎bar⏎‸zoo⏎'],
    ['‸foo⏎bar⏎foo⏎', ': g / o / n o r m SPC 2 O z RET', 'z⏎z⏎foo⏎bar⏎z⏎‸z⏎foo⏎'],
    ['‸foo⏎bar⏎foo⏎', ': g / o / n o r m SPC 2 o z RET', 'foo⏎z⏎z⏎bar⏎foo⏎z⏎‸z⏎'],
  ],
  ':g … :norm keeps a blank at the end of its keys': [
    ['‸foo⏎bar⏎foo⏎', ': g / o / n o r m SPC A SPC RET', 'foo ⏎bar⏎foo‸ ⏎'],
    ['‸foo⏎bar⏎foo⏎', ': g / o / d SPC RET', '‸bar⏎'],
  ],
  ':g … :norm: a selection reaches the line end': [
    ['‸foo abcdef⏎foo a⏎x⏎', ': g / f $ / n o r m SPC C-v C-v j $ d RET', '‸⏎⏎x⏎'],
    ['‸foo a⏎foo abcdef⏎x⏎', ': g / a $ / n o r m SPC C-v C-v $ j d RET', '‸⏎⏎x⏎'],
    ['‸foo a⏎foo abcdef⏎x⏎', ': g / a $ / n o r m SPC v $ d RET', '‸foo abcdef⏎x⏎'],
    ['‸foo a⏎foo abcdef⏎x⏎', ': g / a $ / n o r m SPC v $ h d RET', '‸⏎foo abcdef⏎x⏎'],
    ['‸foo a⏎foo b⏎', ': g / o / n o r m SPC v l l d RET', ' a⏎‸ b⏎'],
  ],
  ':g … :norm: a key that fails ends the keys of its line only (Neovim)': [
    ['‸foo⏎bar⏎fox⏎', ': g / o / n o r m SPC f x x RET', 'foo⏎bar⏎f‸o⏎'],
    ['‸foo⏎bar⏎fox⏎', ': g / o / n o r m SPC x f x x RET', 'oo⏎bar⏎‸o⏎'],
    ['‸foo⏎bar⏎fox⏎', ': g / o / n o r m SPC x f x x RET · u', '‸foo⏎bar⏎fox⏎'],
    ['‸foo⏎bar⏎fox⏎', ': g / o / n o r m SPC d f x RET', 'foo⏎bar⏎‸⏎'],
    ['‸foo⏎bar⏎fox⏎', ': g / o / n o r m SPC 2 d f x RET · x', 'foo⏎bar⏎‸ox⏎'],
    ['‸foo⏎bar⏎fox⏎', ': g / o / n o r m SPC v f x d RET', 'foo⏎bar⏎‸⏎'], // Neovim leaves the selection open on the next line
    ['‸foo⏎bar⏎fox⏎', ': g / o / n o r m SPC x f x x RET · 2 G · .', 'oo⏎‸ar⏎o⏎'],
    ['‸foo⏎bar⏎foo⏎', ': g / o / n o r m SPC x " q p x RET', 'oo⏎bar⏎‸oo⏎'], // an empty register stops Neovim's whole :g
    ['‸foo⏎bar⏎fox⏎', 'q a f x x q · : g / o / n o r m SPC @ a A y RET', 'oo⏎bar⏎fo‸y⏎'],
  ],
  ':g … :norm: a command that its keys leave unfinished is dropped, what came before it stays (Neovim)': [
    ['‸abc⏎abd⏎', ': g / a / n o r m SPC x 3 d RET', 'bc⏎‸bd⏎'],
    ['‸abc⏎abd⏎', ': g / a / n o r m SPC x f RET', 'bc⏎‸bd⏎'],
    ['‸abc⏎abd⏎', ': g / a / n o r m SPC x " RET · x', 'bc⏎‸d⏎'],
    ['‸abc⏎abd⏎', ': g / a / n o r m SPC x g RET', 'bc⏎‸bd⏎'],
    ['‸abc⏎abd⏎', ': g / a / n o r m SPC x r RET · u', '‸abc⏎abd⏎'],
    ['‸abc⏎abd⏎', ': g / a / n o r m SPC x d i RET · .', 'bc⏎‸d⏎'],
    ['‸a()⏎', ': g / a / n o r m SPC ~ % X y i " RET', 'A‸)⏎'],
  ],
  'a key that fails in an insertion fails in its copies too, and they go on (Neovim); . stops there, in Normal state': [
    ['‸⏎', '2 i C-r a w ESC', 'w‸w⏎'],
    ['‸⏎', '2 i w C-r a x ESC', 'wxw‸x⏎'],
    ['‸⏎', ': n o r m SPC 3 i Z C-v C-r a y RET', 'ZZ‸Z⏎'],
    ['‸ab⏎', 'i C-r z x ESC · .', '‸xab⏎'],
    ['‸a b⏎', 'i C-o f z x ESC · .', '‸xa b⏎'],
    ['‸ab⏎', 'x · i C-o . Z ESC', '‸Z⏎'],
  ],
  ':norm: of a command that its keys leave unfinished nothing is repeated': [
    ['‸⏎', ': n o r m SPC 3 i Z C-v C-v RET', 'ZZ‸Z⏎'], // Neovim quotes the ESC that ends the insertion
    ['‸⏎', ': n o r m SPC 2 A Z C-v C-v RET · .', 'ZZZ‸Z⏎'],
    ['‸⏎', ': n o r m SPC 3 i Z C-v C-r RET', 'ZZ‸Z⏎'],
  ],
  ':g … :norm: I and A on a Visual block (Neovim)': [
    ['‸abc⏎abd⏎xyz⏎', ': g / d / n o r m SPC C-v C-v j I X RET', 'abc⏎‸Xabd⏎Xxyz⏎'],
    ['‸abc⏎abd⏎xyz⏎', ': g / d / n o r m SPC C-v C-v j $ A X RET', 'abc⏎abd‸X⏎xyzX⏎'],
    ['‸abc⏎abd⏎xyz⏎', ': g / d / n o r m SPC C-v C-v j I X RET · u', '‸abc⏎abd⏎xyz⏎'],
    ['‸abc⏎abd⏎xyz⏎qd⏎z⏎', ': g / d / n o r m SPC C-v C-v j I X RET', 'abc⏎Xabd⏎Xxyz⏎‸Xqd⏎Xz⏎'],
  ],
  'on a bracket that is never closed a bracket object is nothing, not the next pair': [
    ['‸(a (b) c', 'd a )', '‸(a (b) c'],
    ['‸(a⏎(b) c', 'd i )', '‸(a⏎(b) c'],
    ['‸((())', 'd a )', '‸((())'],
    ['‸{ {a}', 'd i B', '‸{ {a}'],
    ['‸(a (b) c', 'v a )', '‸(a (b) c', { state: 'visual-char', mark: 0 }],
    ['(‸a (b) c', 'd i )', '(a (‸) c'],
  ],
  ':g … :norm and :norm go on with a line that an earlier one changed but left there (Neovim)': [
    ['‸foo⏎foo⏎bar⏎', ': g / f o o / n o r m SPC g ~ j RET', 'FOO⏎‸foo⏎BAR⏎'],
    ['‸foo⏎foo⏎bar⏎', ': 1 , 2 n o r m SPC g ~ j RET', 'FOO⏎‸foo⏎BAR⏎'],
    ['‸foo⏎foo⏎bar⏎', ': g / f o o / n o r m SPC V j ~ A y RET', 'FOOy⏎foo‸y⏎BAR⏎'],
    ['‸foo⏎foo⏎bar⏎', ': g / f o o / n o r m SPC j c c n e w RET', 'foo⏎new⏎ne‸w⏎'],
    ['‸foo⏎foo⏎foo⏎', ': g / f o o / n o r m SPC j d d RET', 'foo⏎‸foo⏎'],
    ['‸foo⏎foo⏎bar⏎', ': g / f o o / n o r m SPC J x RET', 'foo‸foo⏎bar⏎'],
    ['‸ab⏎cd⏎ef⏎', ': g / [ a c ] / n o r m SPC ~ > j RET', '  Ab⏎    ‸cd⏎  ef⏎'], // each starts in the first column
  ],
  '; repeats the f or t of an operator also among the keys of :norm': [
    ['‸axbxcx⏎', ': n o r m SPC d f x ; x RET', 'b‸cx⏎'],
    ['‸axbxcx⏎', ': g / a / n o r m SPC d f x ; x RET', 'b‸cx⏎'],
  ],
  '. repeats the insertion :g typed with :norm (Neovim; Evil forgets it)': [
    ['‸foo⏎bar⏎foo⏎', ': g / f o o / n o r m SPC c w q RET · 2 G · .', 'q⏎‸q⏎q⏎'],
    ['‸foo⏎bar⏎foo⏎', ': g / f o o / n o r m SPC A x RET · g g · .', 'foox‸x⏎bar⏎foox⏎'],
  ],
  'C-o : norm goes back to inserting (Neovim; Evil stays in Normal state)': [
    ['‸abc def⏎', 'A C-o : n o r m SPC x RET z ESC', 'abc de‸z⏎'],
    ['‸abc def⏎', 'R C-o : n o r m SPC w x RET z ESC', 'abc ‸zf⏎'],
  ],
  '@@ runs the macro asked for last, also when it was still empty then': [
    ['‸abc⏎', '@ b · q b x q · @ @', '‸c⏎'],
    ['‸abcdef⏎', 'q a x q · @ b · q b x x q · @ @', '‸f⏎'],
  ],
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
  'g p and g P put text and go to the place after it': [
    ['‸a⏎b⏎', 'y y · g p', 'a⏎a⏎‸b⏎', { register: ['"', ['a\n', 'line']] }],
    ['‸a⏎b⏎', 'y y · g P', 'a⏎‸a⏎b⏎', { register: ['"', ['a\n', 'line']] }],
    ['a⏎‸b', 'y y · g p', 'a⏎b⏎‸b', { register: ['"', ['b\n', 'line']] }],
    ['a⏎‸b⏎', 'y y · g P', 'a⏎b⏎‸b⏎', { register: ['"', ['b\n', 'line']] }],
    ['a‸bc⏎', 'y l · g p', 'abb‸c⏎', { register: ['"', ['b', 'char']] }],
    ['a‸bc⏎', 'y l · g P', 'ab‸bc⏎', { register: ['"', ['b', 'char']] }],
    ['a‸bc⏎', 'y l · 3 g p', 'abbbb‸c⏎', { register: ['"', ['b', 'char']] }],
    ['ab‸c⏎d⏎', 'y l · g p', 'abc‸c⏎d⏎', { register: ['"', ['c', 'char']] }],
    ['ab‸c⏎d⏎', 'y l · g P', 'abc‸c⏎d⏎', { register: ['"', ['c', 'char']] }],
    ['a‸bc⏎d⏎', 'y w · g p · x', 'abb‸c⏎d⏎', { register: ['"', ['c', 'char']] }],
    ['a‸b c⏎d e⏎', 'y j · g p', 'ab c⏎ab c⏎d e⏎‸d e⏎', { register: ['"', ['ab c\nd e\n', 'line']] }],
    ['a‸b⏎cd⏎', 'C-v · j · y · g p', 'abb⏎cd‸d⏎', { register: ['"', ['b\nd', 'block']] }],
    ['a‸b⏎cd⏎', 'C-v · j · y · g P', 'abb⏎cd‸d⏎', { register: ['"', ['b\nd', 'block']] }],
    ['a‸bcd⏎', 'y l · v · g p', 'ab‸cd⏎', { register: ['"', ['b', 'char']] }],
    ['a⏎‸bcd', 'y y · g p', 'a⏎bcd⏎‸bcd', { register: ['"', ['bcd\n', 'line']] }],
    ['a⏎‸bcd', 'y y · g P', 'a⏎bcd⏎‸bcd', { register: ['"', ['bcd\n', 'line']] }],
    ['x‸ab⏎', 'y l · 2 g P · x', 'xaa‸b⏎', { register: ['"', ['a', 'char']] }],
    ['‸ab⏎cd⏎ef⏎', 'y y · j · V · g p', 'ab⏎ab⏎‸ef⏎', { register: ['"', ['cd\n', 'line']] }],
    ['a‸b⏎', 'g p', 'a‸b⏎'],
    ['a‸b⏎', 'y l · " _ y y · g p · u', 'a‸b⏎', { register: ['"', ['b', 'char']] }],
    ['abc‸def⏎', 'y l · q a g p q · @ a', 'abcdded‸f⏎', { register: ['"', ['d', 'char']] }],
    ['‸ab⏎cd⏎', 'y y · V · g P · p', 'ab⏎cd⏎‸ab⏎', { register: ['"', ['ab\n', 'line']] }],
  ],
  'g * and g # search the word, also within words': [
    ['‸foo b foobar⏎', 'g * · x', 'foo b ‸oobar⏎', { register: ['"', ['f', 'char']] }],
    ['a ‸foo xfoo⏎', 'g * · n · x', 'a ‸oo xfoo⏎', { register: ['"', ['f', 'char']] }],
    ['‸foo foobar foo⏎', 'd g *', '‸foobar foo⏎', { register: ['"', ['foo ', 'char']] }],
    ['‸foo foobar foo⏎', 'g * · * · x', 'foo ‸oobar foo⏎', { register: ['"', ['f', 'char']] }],
    ['‸foo xfoo⏎', 'v · g * · d', '‸oo⏎', { register: ['"', ['foo xf', 'char']] }],
  ],
  'g I inserts in the first column': [
    ['foo ‸b⏎', 'g I x ESC', '‸xfoo b⏎'],
    ['foo ‸b⏎', '3 g I x ESC · .', 'xx‸xxxxfoo b⏎'],
    ['ab ‸c⏎', 'v · g I', '‸ab c⏎', { state: 'visual-char', mark: 3 }],
  ],
  'g M, g o, g 0, g ^ and [ [': [
    ['‸abc', 'g M', 'a‸bc'],
    ['‸abcdefghij⏎', 'g M', 'abcde‸fghij⏎'],
    ['‸abcdefghij⏎', '3 0 g M', 'abc‸defghij⏎'],
    ['‸abcdefghij⏎', '1 0 0 g M', 'abcdefghi‸j⏎'],
    ['‸⏎', 'g M', '‸⏎'],
    ['‸abcdefghij⏎', 'd g M', '‸fghij⏎', { register: ['"', ['abcde', 'char']] }],
    ['ab c‸d', 'g o', '‸ab cd'],
    ['ab⏎cd⏎e‸f⏎', '5 g o', 'ab⏎c‸d⏎ef⏎'],
    ['ab⏎cd⏎e‸f⏎', '4 g o', 'ab⏎‸cd⏎ef⏎'],
    ['ab⏎cd⏎e‸f⏎', '3 g o', 'a‸b⏎cd⏎ef⏎'],
    ['ab⏎cd⏎e‸f⏎', 'g o · ` `', 'ab⏎cd⏎e‸f⏎'],
    ['ab⏎c‸d⏎', 'd g o', '‸d⏎', { register: ['"', ['ab\nc', 'char']] }],
    ['a‸bc⏎', 'g 0', '‸abc⏎'],
    ['a‸bc⏎', 'd g 0', '‸bc⏎', { register: ['"', ['a', 'char']] }],
    ['ab‸c⏎', 'g ^', '‸abc⏎'],
    ['ab⏎‸cd⏎', '[ [', '‸ab⏎cd⏎'],
  ],
  '[ ( ] ) [ { ] } go to the bracket that is open here': [
    ['{⏎ (a ‸b)⏎}', '[ (', '{⏎ ‸(a b)⏎}'],
    ['{⏎ (a ‸b)⏎}', '[ {', '‸{⏎ (a b)⏎}'],
    ['{⏎ (‸a b)⏎}', '] )', '{⏎ (a b‸)⏎}'],
    ['{⏎ (‸a b)⏎}', '] }', '{⏎ (a b)⏎‸}'],
    ['((a) ‸(b) c)', '[ (', '‸((a) (b) c)'],
    ['((a) ‸(b) c)', '] )', '((a) (b‸) c)'],
    ['((a) (b‸) c)', '[ (', '((a) ‸(b) c)'],
    ['((a) (b‸) c)', '] )', '((a) (b) c‸)'],
    ['(((‸a)))', '2 [ (', '(‸((a)))'],
    ['(((‸a)))', '2 ] )', '(((a)‸))'],
    ['(((‸a)))', '5 [ (', '‸(((a)))'],
    ['(((‸a)))', '5 ] )', '(((a))‸)'],
    ['a ‸b', '[ (', 'a ‸b'],
    ['f(a, ‸b, c)', 'd [ (', 'f‸b, c)', { register: ['"', ['(a, ', 'char']] }],
    ['f(a, ‸b, c)', 'd ] )', 'f(a, ‸)', { register: ['"', ['b, c', 'char']] }],
    ['f(a, ‸b, c)', 'c ] ) x ESC · u', 'f(a, ‸b, c)', { register: ['"', ['b, c', 'char']] }],
    ['f(a, ‸b, c)', 'v · ] ) · d', 'f(a,‸ ', { register: ['"', ['b, c)', 'char']] }],
    ['f(a, ‸b, c)', '] ) · ` `', 'f(a, ‸b, c)'],
    ['{ a ‸b }', 'd ] }', '{ a ‸}', { register: ['"', ['b ', 'char']] }],
  ],
  'a count before a search counts matches': [
    ['‸a x x x⏎', '2 / x RET', 'a x ‸x x⏎'],
    ['‸a x x x⏎', '/ x RET · 2 n', 'a x x ‸x⏎'],
    ['‸a x x x⏎', '2 / x RET · n', 'a x x ‸x⏎'],
    ['‸a x x x⏎', '3 *', '‸a x x x⏎'],
    ['‸a x x x⏎', 'd 2 / x RET', '‸x x⏎', { register: ['"', ['a x ', 'char']] }],
    ['‸x a x⏎', '2 / x RET', '‸x a x⏎'],
    ['‸x a x⏎', '/ x RET · n', '‸x a x⏎'],
    ['‸x a x⏎', '/ x RET · 2 n', 'x a ‸x⏎'],
    ['x a ‸x⏎', '3 ? x RET', '‸x a x⏎'],
    ['x‸ ⏎', '2 ? x RET', '‸x ⏎'],
    ['x‸ ', '2 ? x RET', '‸x '],
    ['‸x a x⏎', '3 / x RET', 'x a ‸x⏎'],
    ['x a ‸x⏎', '2 ? x RET', 'x a ‸x⏎'],
    ['‸⏎⏎⏎', '1 0 / $ RET', '⏎‸⏎⏎'],
    ['‸a b a b a b⏎', 'd 2 f b', '‸ a b⏎', { register: ['"', ['a b a b', 'char']] }],
    ['‸ab ab ab⏎', '3 / a b RET', '‸ab ab ab⏎'],
  ],
  'n goes on from a match at the end of a line': [
    ['‸(a⏎⏎', '/ $ RET · n', '(a⏎‸⏎'],
    ['‸(a⏎⏎', '/ $ RET', '(‸a⏎⏎'],
    ['‸ab⏎cd⏎ef⏎', '/ $ RET · n · n', 'ab⏎cd⏎e‸f⏎'],
    ['‸ab⏎cd⏎ef', '/ ^ RET · n · n', '‸ab⏎cd⏎ef'],
    ['‸⏎⏎⏎', '/ $ RET', '⏎‸⏎⏎'],
    ['‸ab', '/ $ RET', 'a‸b'],
    ['a‸b', '/ $ RET', 'a‸b'],
    ['a‸b', '/ $ RET · n', 'a‸b'],
    ['‸ab⏎c⏎⏎d⏎', '/ $ RET · n · n', 'ab⏎c⏎‸⏎d⏎'],
    ['‸ab⏎cd⏎', '/ b $ RET · n', 'a‸b⏎cd⏎'],
    ['‸a a⏎b⏎a a⏎', '/ a $ RET · n', 'a a⏎b⏎a ‸a⏎'],
  ],
  'a jump that ends where it began is remembered': [
    ['aa⏎b‸b⏎cc⏎dd⏎', 'y G · g g · C-o', 'aa⏎b‸b⏎cc⏎dd⏎', { register: ['"', ['bb\ncc\ndd\n', 'line']] }],
    ['aa⏎b‸b⏎cc⏎dd⏎', 'm a · ` a · j · ` `', 'aa⏎b‸b⏎cc⏎dd⏎'],
    ['aa⏎b‸b⏎cc⏎dd⏎', 'm a · ` a · j · C-o', 'aa⏎b‸b⏎cc⏎dd⏎'],
    ['aa⏎b‸b⏎cc⏎dd⏎', "m a · ' a · j · C-o", 'aa⏎b‸b⏎cc⏎dd⏎'],
    ['aa⏎b‸b⏎cc⏎dd⏎', '2 G · j · ` `', 'aa⏎b‸b⏎cc⏎dd⏎'],
    ['‸aa⏎bb⏎', 'g g · j · ` `', '‸aa⏎bb⏎'],
    ['‸aa⏎bb⏎', 'g g · j · C-o', '‸aa⏎bb⏎'],
    ['aa⏎b‸b⏎cc⏎dd⏎', 'y b · ` `', 'aa⏎‸bb⏎cc⏎dd⏎', { register: ['"', ['b', 'char']] }],
    ['aa⏎b‸b⏎cc⏎dd⏎', 'y ? a RET · j · ` `', 'aa⏎b‸b⏎cc⏎dd⏎', { register: ['"', ['a\nb', 'char']] }],
    ['aa⏎b‸b⏎cc⏎dd⏎', 'd ? a RET · G · ` `', 'a‸b⏎cc⏎dd⏎', { register: ['"', ['a\nb', 'char']] }],
    ['aa⏎bb⏎cc⏎d‸d⏎', "m a · 2 G · g g · y ' a · ` `", 'aa⏎‸bb⏎cc⏎dd⏎', { register: ['"', ['aa\nbb\ncc\ndd\n', 'line']] }],
    ['aa⏎bb⏎cc⏎d‸d⏎', '2 G · g g · C-o · C-o · TAB · TAB', '‸aa⏎bb⏎cc⏎dd⏎'],
    ['aa⏎bb⏎cc⏎d‸d⏎', '2 G · 2 G · C-o', 'aa⏎bb⏎cc⏎d‸d⏎'],
    ['aa⏎bb⏎cc⏎d‸d⏎', '2 G · g g · C-o · 3 G · C-o · C-o', '‸aa⏎bb⏎cc⏎dd⏎'],
    ['aa⏎bb⏎cc⏎d‸d⏎', '2 G · g g · C-o · C-o · 3 G · C-o · C-o', '‸aa⏎bb⏎cc⏎dd⏎'],
    ['aa⏎bb⏎cc⏎d‸d⏎', '2 G · ` ` · ` `', 'aa⏎‸bb⏎cc⏎dd⏎'],
    ['aa⏎bb⏎cc⏎d‸d⏎', '2 G · j · ` ` · ` `', 'aa⏎bb⏎‸cc⏎dd⏎'],
    ['aa⏎bb⏎cc⏎d‸d⏎', '2 G · j · ` ` · C-o', 'aa⏎bb⏎‸cc⏎dd⏎'],
    ['aa⏎bb⏎cc⏎d‸d⏎', '2 G · i x ESC · ` `', 'aa⏎xbb⏎cc⏎d‸d⏎'],
    ['aa⏎bb⏎cc⏎d‸d⏎', '2 G · O x ESC · ` `', 'aa⏎x⏎bb⏎cc⏎d‸d⏎'],
    ['aa⏎bb⏎cc⏎d‸d⏎', 'g g · d d · C-o', 'bb⏎cc⏎d‸d⏎', { register: ['"', ['aa\n', 'line']] }],
    ['aa⏎bb⏎cc⏎d‸d⏎', 'g g · d ` `', '‸d⏎', { register: ['"', ['aa\nbb\ncc\nd', 'char']] }],
    ['aa⏎bb⏎cc⏎d‸d⏎', 'g g · v ` ` · d', '‸⏎', { register: ['"', ['aa\nbb\ncc\ndd', 'char']] }],
    ['aa⏎bb⏎cc⏎d‸d⏎', 'H · ` `', 'aa⏎bb⏎cc⏎d‸d⏎'],
    ['aa⏎bb⏎cc⏎d‸d⏎', 'H · C-o', 'aa⏎bb⏎cc⏎d‸d⏎'],
    ['aa⏎bb⏎cc⏎d‸d⏎', '{ · ` `', 'aa⏎bb⏎cc⏎d‸d⏎'],
    ['aa⏎bb⏎cc⏎d‸d⏎', 'g g · C-o · j · ` `', '‸aa⏎bb⏎cc⏎dd⏎'],
    ['a‸a⏎', "m a · ` a · ' `", '‸aa⏎'],
    ['a‸a⏎', "m a · ` a · ' '", '‸aa⏎'],
    ['a‸a⏎', "m a · 0 · ` a · ' '", '‸aa⏎'],
    ['a‸a⏎bb⏎cc⏎', "m a · j · ' a · ' ' · ' '", '‸aa⏎bb⏎cc⏎'],
    ['a‸a⏎bb⏎cc⏎', "m a · j · d ' a · ' '", '‸cc⏎', { register: ['"', ['aa\nbb\n', 'line']] }],
  ],
  ': with a line number after the last goes to the last line': [
    ['a‸b ', ': 2 RET', '‸ab '],
    ['a‸ab⏎  cc⏎', ': 2 RET', 'aab⏎  ‸cc⏎'],
    ['a‸ab⏎cc⏎dd⏎', ': g / c / p RET', 'aab⏎‸cc⏎dd⏎'],
    ['a‸ab⏎cc⏎dd', ': 9 RET', 'aab⏎cc⏎‸dd'],
  ],
  '[ ( ] ) [ { ] } find a bracket that has no partner': [
    ['f(a‸b', '[ (', 'f‸(ab'],
    ['f(a, g(b)‸, c', '[ (', 'f‸(a, g(b), c'],
    ['a‸b) c', '] )', 'ab‸) c'],
    ['‸(a) b) c', '] )', '(a‸) b) c'],
    ['if (x) {⏎  ‸a⏎', '[ {', 'if (x) ‸{⏎  a⏎'],
    ['‸a⏎} b⏎', '] }', 'a⏎‸} b⏎'],
    ['f(a‸b', 'd [ (', 'f‸b', { register: ['"', ['(a', 'char']] }],
    ['‸ab) c', 'd ] )', '‸) c', { register: ['"', ['ab', 'char']] }],
    ['‸ab) c', 'c ] ) x ESC', '‸x) c', { register: ['"', ['ab', 'char']] }],
    ['((a‸b', '2 [ (', '‸((ab'],
    ['(a) ‸b', '[ (', '(a) ‸b'],
  ],
  ':p goes to the line it shows': [
    ['a‸ab⏎cc⏎', ': $ p RET', 'aab⏎‸cc⏎'],
    ['aa⏎bb⏎c‸c⏎', ': 1 p RET', '‸aa⏎bb⏎cc⏎'],
  ],
  'g I in a visual block ends a selection up to the ends of the lines': [
    ['ab‸cd', 'C-v · $ · g I · y', '‸abcd', { register: ['"', ['abc', 'block']] }],
    ['ab‸cd⏎efghij⏎', 'C-v · j · $ · g I · y', '‸abcd⏎efghij⏎', { register: ['"', ['abc\nefg', 'block']] }],
    ['ab‸cd⏎efghij⏎', 'C-v · j · $ · g I · d', '‸d⏎hij⏎', { register: ['"', ['abc\nefg', 'block']] }],
  ],
  // Emacs without a screen has no displayed rows, so Evil could not be asked.
  'g $ with a count takes the last character too (Neovim)': [
    ['a‸bcd⏎efgh⏎', 'd 2 g $', '‸a⏎', { register: ['"', ['bcd\nefgh', 'char']] }],
    ['a‸bcd⏎efgh⏎', 'c 2 g $ X ESC', 'a‸X⏎'],
    ['a‸bcd⏎efgh⏎', 'y 2 g $', 'a‸bcd⏎efgh⏎', { register: ['"', ['bcd\nefgh', 'char']] }],
  ],
  // Evil goes one character on when nothing was put, and keeps the end of a last line that has no line break.
  'g p and g P after nothing, and over whole lines (Neovim; Evil differs)': [
    ['‸abc', '" _ g p', '‸abc'],
    ['‸abc def⏎', 'y w · $ · " _ g p', 'abc de‸f⏎'],
    ['‸abc def⏎', 'y w · $ · " _ g P', 'abc de‸f⏎'],
    ['‸abcd⏎XYZ', '" a y 2 l · j · V · " a g P', 'abcd⏎‸ab'],
    ['‸abcd⏎XYZ', '" a y 2 l · j · V · " a g p', 'abcd⏎‸ab'],
    ['‸abcd⏎XYZ⏎uv⏎', 'j · V · " _ g P', 'abcd⏎⏎‸uv⏎'],
  ],
  // Evil goes to the row after the final line break, where Edwin's Normal state does not stop.
  'g o past the end goes to the last character (Neovim; Evil goes after it)': [
    ['‸ab⏎cd⏎', '9 9 g o', 'ab⏎c‸d⏎'],
    ['‸ab⏎⏎', '9 9 g o', 'ab⏎‸⏎'],
    ['‸ab⏎cd⏎', 'v 9 9 g o · y', '‸ab⏎cd⏎', { register: ['"', ['ab\ncd', 'char']] }],
  ],
  'it and at take the text between two tags': [
    ['<a>x‸y</a>', 'd i t', '<a>‸</a>', { register: ['"', ['xy', 'char']] }],
    ['<a>x‸y</a>', 'd a t', '‸', { register: ['"', ['<a>xy</a>', 'char']] }],
    ['<a>x‸y</a>', 'c i t z ESC', '<a>‸z</a>', { register: ['"', ['xy', 'char']] }],
    ['‸<a>xy</a>', 'd i t', '<a>‸</a>', { register: ['"', ['xy', 'char']] }],
    ['<a>xy</a‸>', 'd i t', '<a>‸</a>', { register: ['"', ['xy', 'char']] }],
    ['q ‸ <a>xy</a>', 'd i t', 'q ‸ <a>xy</a>'],
    ['<a>xy</a> q‸q', 'd a t', '<a>xy</a> q‸q'],
    ['<a>x<b>y‸z</b>w</a>', 'd 2 i t', '<a>‸</a>', { register: ['"', ['x<b>yz</b>w', 'char']] }],
    ['<a>x</a>‸b<a>y</a>', 'd i t', '<a>x</a>‸b<a>y</a>'],
    ['<a><a>x</a>y‸z<a>w</a></a>', 'd i t', '<a>‸</a>', { register: ['"', ['<a>x</a>yz<a>w</a>', 'char']] }],
    ['<a>⏎x‸y⏎</a>⏎', 'y i t', '<a‸>⏎xy⏎</a>⏎', { register: ['"', ['\nxy\n', 'char']] }],
    ['<a>⏎<b>⏎x‸y⏎</b>⏎</a>⏎', 'd a t', '<a>⏎‸</a>⏎', { register: ['"', ['<b>\nxy\n</b>\n', 'line']] }],
    ['<a h="x>y">z‸w</a>', 'd i t', '<a h="x>y">‸</a>', { register: ['"', ['zw', 'char']] }],
    ['<a⏎ h="u">x‸y</a>', 'd i t', '<a⏎ h="u">‸</a>', { register: ['"', ['xy', 'char']] }],
    ['<a>x<br/>y‸z<br></b></A>', 'd i t', '<a>‸</A>', { register: ['"', ['x<br/>yz<br></b>', 'char']] }],
    ['a < b‸c > d', 'd i t', 'a < b‸c > d'],
    ['<a>x‸y</a> <a>pq</a>', 'd i t · 8 l · .', '<a></a> <a>‸</a>', { register: ['"', ['pq', 'char']] }],
    ['<a>x‸y</a>', 'V i t · y', '<a>‸xy</a>', { register: ['"', ['xy', 'char']] }],
    ['<a>x<b>y‸zq</b>w</a>', 'v l l i t · y', '<a>x<b>‸yzq</b>w</a>', { register: ['"', ['yzq', 'char']] }],
    ['<a>x<b>y‸zq</b>w</a>', 'v h h a t · y', '<a>x‸<b>yzq</b>w</a>', { register: ['"', ['<b>yzq</b>', 'char']] }],
    ['<a>x<b>y‸z</b>w</a>', 'v i t i t · y', '<a>x‸<b>yz</b>w</a>', { register: ['"', ['<b>yz</b>', 'char']] }],
    ['<a>x<b>y‸z</b>w</a>', 'v a t a t · y', '‸<a>x<b>yz</b>w</a>', { register: ['"', ['<a>x<b>yz</b>w</a>', 'char']] }],
  ],
  'it and at take the text between two tags (Neovim; Evil differs)': [
    ['<‸a></a>', 'd i t', '<a>‸</a>'],
    ['<‸a></a>', 'c i t z ESC', '<a>‸z</a>'],
    ['<a>x<b>y‸z</b>w</a>', 'v i t i t i t · y', '<a>‸x<b>yz</b>w</a>', { register: ['"', ['x<b>yz</b>w', 'char']] }],
    ['<a>x<b>y‸z</b>w</a>', 'v i t 2 i t · y', '<a>‸x<b>yz</b>w</a>', { register: ['"', ['x<b>yz</b>w', 'char']] }],
    ['<a><b>x</a>‸y</b>', 'd i t', '<a><b>x</a>‸y</b>'],
    ["<a h='>'>x‸y</a>", 'd i t', "<a h='>'>‸</a>", { register: ['"', ['xy', 'char']] }],
    ['<a h=u/v>x‸y</a>', 'd i t', '<a h=u/v>‸</a>', { register: ['"', ['xy', 'char']] }],
  ],
  'it and at take the text between two tags (Evil; Neovim differs)': [
    ['⏎‸  <a>xy</a>⏎', 'd i t', '⏎‸  <a>xy</a>⏎'],
    ['<a >x‸y</a >', 'd i t', '<a >‸</a >', { register: ['"', ['xy', 'char']] }],
  ],
  '( and ) go by sentences, is and as take them': [
    ['ab‸ cd.  ef⏎gh. ij', ')', 'ab cd.  ‸ef⏎gh. ij'],
    ['‸ab.c d... e', ')', 'ab.c d... ‸e'],
    ['ab c‸d⏎⏎ef. gh⏎', ')', 'ab cd⏎‸⏎ef. gh⏎'],
    ['ab cd⏎‸⏎ef. gh⏎', ')', 'ab cd⏎⏎‸ef. gh⏎'],
    ['ab. c‸d', ')', 'ab. c‸d'],
    ['ab. ‸cd ef. gh', '(', '‸ab. cd ef. gh'],
    ['ab⏎⏎‸cd. ef⏎', '(', 'ab⏎‸⏎cd. ef⏎'],
    ['ab.  c‸d ef.  gh.', 'd i s', 'ab.  ‸  gh.', { register: ['"', ['cd ef.', 'char']] }],
    ['ab.  c‸d ef.  gh.', 'd a s', 'ab.  ‸gh.', { register: ['"', ['cd ef.  ', 'char']] }],
    ['ab.‸  cd ef.  gh.', 'd i s', 'ab.‸cd ef.  gh.', { register: ['"', ['  ', 'char']] }],
    ['ab.‸  cd ef.  gh.', 'd a s', 'ab.‸  gh.', { register: ['"', ['  cd ef.', 'char']] }],
  ],
  '( and ) go by sentences, is and as take them (Neovim; Evil differs)': [
    ['‸ab cd. ef gh! ij', ')', 'ab cd. ‸ef gh! ij'],
    ['ab cd‸. ef', ')', 'ab cd. ‸ef'],
    ['‸ab. "cd ef?" gh.) ij', '3 )', 'ab. "cd ef?" gh.) ‸ij'],
    ['ab. cd e‸f. gh', '(', 'ab. ‸cd ef. gh'],
    ['ab. cd⏎⏎‸⏎ef⏎', '(', 'ab. ‸cd⏎⏎⏎ef⏎'],
    ['‸ab. cd. ef', 'd )', '‸cd. ef', { register: ['"', ['ab. ', 'char']] }],
    ['ab. cd‸ ef. gh', 'd (', 'ab. ‸ ef. gh', { register: ['"', ['cd', 'char']] }],
    ['ab. cd. ef. g‸h', '2 (', 'ab. cd. ‸ef. gh'],
    ['ab. cd. e‸f.', 'd a s', 'ab. cd‸.', { register: ['"', [' ef.', 'char']] }],
    ['a‸b. cd. ef. gh', 'd 3 i s', '‸ ef. gh', { register: ['"', ['ab. cd.', 'char']] }],
    ['a‸b. cd. ef. gh', 'd 2 a s', '‸ef. gh', { register: ['"', ['ab. cd. ', 'char']] }],
    ['ab. c‸d⏎ef. gh⏎', 'c i s z ESC', 'ab. ‸z gh⏎', { register: ['"', ['cd\nef.', 'char']] }],
    ['ab cd.⏎e‸f gh.⏎ij⏎', 'd a s', 'ab cd.⏎‸ij⏎', { register: ['"', ['ef gh.\n', 'line']] }],
    ['ab. c‸d. ef gh. ij', 'v i s · y', 'ab. ‸cd. ef gh. ij', { register: ['"', ['cd.', 'char']] }],
    ['ab. c‸d. ef gh. ij', 'v i s i s i s · y', 'ab. ‸cd. ef gh. ij', { register: ['"', ['cd. ef gh.', 'char']] }],
    ['ab. c‸d. ef gh. ij', 'v a s a s · y', 'ab. ‸cd. ef gh. ij', { register: ['"', ['cd. ef gh. ', 'char']] }],
    ['ab. cd. ef g‸h. ij', 'v h i s i s · y', 'ab. cd.‸ ef gh. ij', { register: ['"', [' ef gh', 'char']] }],
    ['ab. cd. ef g‸h. ij', 'v h a s · y', 'ab. cd.‸ ef gh. ij', { register: ['"', [' ef gh', 'char']] }],
    ['ab. c‸d. ef gh. ij', 'v 3 i s · y', 'ab. ‸cd. ef gh. ij', { register: ['"', ['cd. ef gh.', 'char']] }],
    ['ab. c‸d. ef gh. ij', 'y i s · w · .', 'ab. cd‸. ef gh. ij', { register: ['"', ['cd.', 'char']] }],
  ],
  '} and { stop at a line with only blanks': [
    ['ab⏎ ‸ ⏎cd⏎⏎ef⏎', '}', 'ab⏎  ⏎cd⏎‸⏎ef⏎'],
    ['ab⏎  ⏎ ‸ ⏎cd⏎', '{', '‸ab⏎  ⏎  ⏎cd⏎'],
    ['‸ab⏎ ', '}', 'ab⏎‸ '],
    ['ab⏎  ⏎c‸d⏎ef⏎  ⏎', 'd i p', 'ab⏎  ⏎ ‸ ⏎', { register: ['"', ['cd\nef\n', 'line']] }],
    ['ab⏎  ⏎c‸d⏎ef⏎  ⏎gh⏎', 'd a p', 'ab⏎  ⏎‸gh⏎', { register: ['"', ['cd\nef\n  \n', 'line']] }],
    ['ab⏎⏎‸cd⏎ef⏎⏎gh⏎', 'v } · y', 'ab⏎⏎‸cd⏎ef⏎⏎gh⏎', { register: ['"', ['cd\nef\n\n', 'char']] }],
  ],
  '} and { stop at a line with only blanks (Evil; Neovim differs)': [
    ['‸ab⏎  ⏎cd⏎', '}', 'ab⏎‸  ⏎cd⏎'],
    ['ab⏎  ⏎c‸d⏎', '{', 'ab⏎‸  ⏎cd⏎'],
    ['‸ab⏎  ⏎cd⏎', 'd }', ' ‸ ⏎cd⏎', { register: ['"', ['ab\n', 'line']] }],
    ['ab⏎  ⏎c‸d⏎', 'd {', 'ab⏎‸d⏎', { register: ['"', ['  \nc', 'char']] }],
    ['‸ab⏎  ⏎cd⏎ ⇥ ⏎ef⏎', '2 }', 'ab⏎  ⏎cd⏎‸ ⇥ ⏎ef⏎'],
    ['ab⏎⏎  ⏎cd⏎  ⏎⏎e‸f⏎', '2 {', 'ab⏎⏎‸  ⏎cd⏎  ⏎⏎ef⏎'],
    ['  ⏎  ⏎c‸d⏎', '{', '  ⏎‸  ⏎cd⏎'],
    ['‸ab⏎  ⏎', '}', 'ab⏎‸  ⏎'],
  ],
  ':p over several lines goes to the last of them (Neovim; Evil differs)': [
    ['a‸b⏎cd⏎ef⏎', ': 1 , 2 p RET', 'ab⏎‸cd⏎ef⏎'],
    ['ab⏎  cd⏎ef‸g⏎', ': 1 , 2 p RET', 'ab⏎  ‸cd⏎efg⏎'],
    ['ab⏎  c‸d⏎ef⏎', ': 1 , 2 p RET', 'ab⏎  ‸cd⏎ef⏎'],
    ['a‸b⏎cd⏎  ef', ': % p RET', 'ab⏎cd⏎  ‸ef'],
    ['a‸b⏎cd⏎ef⏎', 'V j : p RET', 'ab⏎‸cd⏎ef⏎'],
  ],
  'a yank of whole lines leaves the cursor': [
    ['ab⏎cd⏎e‸f⏎', "m a · g g · j · l · y ' a", 'ab⏎c‸d⏎ef⏎', { register: ['"', ['cd\nef\n', 'line']] }],
    ['ab⏎c‸d⏎ef⏎', 'y b', 'ab⏎‸cd⏎ef⏎', { register: ['"', ['c', 'char']] }],
    ['ab⏎c‸d⏎ef⏎', 'V k y', 'a‸b⏎cd⏎ef⏎', { register: ['"', ['ab\ncd\n', 'line']] }],
    ['ab⏎c‸d⏎ef⏎', 'y j', 'ab⏎c‸d⏎ef⏎', { register: ['"', ['cd\nef\n', 'line']] }],
  ],
  'a yank of whole lines leaves the cursor (Evil; Neovim differs)': [
    ['ab⏎c‸d⏎ef⏎', 'y k', 'ab⏎c‸d⏎ef⏎', { register: ['"', ['ab\ncd\n', 'line']] }],
    ['ab⏎cd⏎e‸f⏎', 'y 2 k', 'ab⏎cd⏎e‸f⏎', { register: ['"', ['ab\ncd\nef\n', 'line']] }],
    ['ab⏎c‸d⏎ef⏎', 'y -', 'ab⏎c‸d⏎ef⏎', { register: ['"', ['ab\ncd\n', 'line']] }],
    ['ab⏎cd⏎e‸f⏎', 'y g g', 'ab⏎cd⏎e‸f⏎', { register: ['"', ['ab\ncd\nef\n', 'line']] }],
    ['ab⏎cd⏎e‸f⏎', 'y i p', 'ab⏎cd⏎e‸f⏎', { register: ['"', ['ab\ncd\nef\n', 'line']] }],
    ['{⏎cd⏎e‸f⏎}⏎', 'y i {', '{⏎cd⏎e‸f⏎}⏎', { register: ['"', ['cd\nef\n', 'line']] }],
  ],
  'j and k into a tab land after it': [
    ['⇥ab⏎‸cd⏎', 'k', '‸⇥ab⏎cd⏎'],
    ['⇥⏎cde‸f⏎', 'k', '‸⇥⏎cdef⏎'],
    ['c‸d⏎⇥ab⏎cd⏎', 'j · j', 'cd⏎⇥ab⏎c‸d⏎'],
    ['⇥ab⏎cde‸f⏎', '$ · k · j', '⇥ab⏎cde‸f⏎'],
  ],
  'j and k into a tab land after it (Evil; Neovim differs)': [
    ['⇥ab⏎c‸d⏎', 'k', '⇥‸ab⏎cd⏎'],
    ['⇥ab⏎cdefghi‸j⏎', 'k', '⇥‸ab⏎cdefghij⏎'],
    ['⇥⇥ab⏎cdefghijkl‸m⏎', 'k', '⇥⇥‸ab⏎cdefghijklm⏎'],
    ['  ⇥ab⏎cde‸f⏎', 'k', '  ⇥‸ab⏎cdef⏎'],
    ['⇥ab⏎cd⏎ef‸g⏎', '2 k', '⇥‸ab⏎cd⏎efg⏎'],
    ['⇥ab⏎cd‸ef⏎', 'g k', '⇥‸ab⏎cdef⏎'],
    ['⇥ab⏎cd‸ef⏎', 'v k · d', '⇥‸f⏎', { register: ['"', ['ab\ncde', 'char']] }],
    ['cd‸ef⏎⇥ab⏎', 'C-v j · A X ESC', 'cdef     ‸X⏎⇥aXb⏎'],
    ['abcd‸efghijk⏎a⇥xy⏎', 'C-v j · A z ESC', 'abcdefghi‸zjk⏎a⇥xzy⏎'],
    ['abcdefg‸hij⏎⇥xy⏎', 'C-v j · d', 'abcdefg‸j⏎y⏎'],
    ['a‸bcdefghij⏎⇥xy⏎', 'C-v j · d', 'a‸j⏎y⏎'],
  ],
  'tags with blanks around =, and names with a slash': [
    ['<a h = ">">x‸y</a>⏎', 'd i t', '<a h = ">">‸</a>⏎', { register: ['"', ['xy', 'char']] }],
    ['<a h=>x‸y</a>⏎', 'd i t', '<a h=>‸</a>⏎', { register: ['"', ['xy', 'char']] }],
    ['<a/h>x‸y</a>⏎', 'd i t', '<a/h>x‸y</a>⏎'],
    ['<a/>x‸y</a>⏎', 'd i t', '<a/>x‸y</a>⏎'],
    ['<a⏎h>x‸y</a>⏎', 'd i t', '<a⏎h>‸</a>⏎', { register: ['"', ['xy', 'char']] }],
    ['<b><c><c>x‸y</a></b>⏎', 'd i t', '<b>‸</b>⏎', { register: ['"', ['<c><c>xy</a>', 'char']] }],
  ],
  'tags with blanks around =, and names with a slash (Neovim; Evil differs)': [
    ["<a h = '>'>x‸y</a>⏎", 'd i t', "<a h = '>'>‸</a>⏎", { register: ['"', ['xy', 'char']] }],
    ["<a h= '>'>x‸y</a>⏎", 'd i t', "<a h= '>'>‸</a>⏎", { register: ['"', ['xy', 'char']] }],
  ],
  'is and as with counts beyond the end': [
    ['A. B. C‸.⏎', 'v h 9 9 i s d', '‸⏎', { register: ['"', ['A. B. C.', 'char']] }],
    ['A. B. C‸.⏎', 'v h 4 a s d', '‸⏎', { register: ['"', ['A. B. C.', 'char']] }],
  ],
  'is and as with counts beyond the end (Neovim; Evil differs)': [
    ['‸A.   ⏎', 'd 9 9 i s', '‸   ⏎', { register: ['"', ['A.', 'char']] }],
    ['‸A.   ⏎', 'd 9 8 i s', '‸⏎', { register: ['"', ['A.   ', 'char']] }],
    ['A. ‸B. C.⏎', 'd 9 9 a s', 'A‸.⏎', { register: ['"', [' B. C.', 'char']] }],
    ['A.  ‸B.  C.⏎', 'v l 9 9 i s d', 'A. ‸ ⏎', { register: ['"', ['B.  C.', 'char']] }],
  ],
  'it on the whole text of an element takes the element, also for one letter or an emoji': [
    ['<a>‸x</a>⏎', 'v i t d', '‸⏎', { register: ['"', ['<a>x</a>', 'char']] }],
    ['<a>‸😀</a>⏎', 'v i t d', '‸⏎', { register: ['"', ['<a>😀</a>', 'char']] }],
    ['<a>‸x😀</a>⏎', 'v i t i t d', '‸⏎', { register: ['"', ['<a>x😀</a>', 'char']] }],
    ['<a>‸xy</a>⏎', 'v i t i t d', '‸⏎', { register: ['"', ['<a>xy</a>', 'char']] }],
  ],
  'it on the whole text of an element takes the element, also for one letter or an emoji (Neovim; Evil differs)': [
    ['<b><a>‸x</a></b>⏎', 'v i t i t d', '‸⏎', { register: ['"', ['<b><a>x</a></b>', 'char']] }],
  ],
  ':g with an addressed :p goes to the last line shown': [
    ['‸hit⏎second⏎third⏎', ': g / h i t / + 1 p RET', 'hit⏎‸second⏎third⏎'],
    ['‸a⏎hit⏎b⏎', ': g / h i t / 1 p RET', '‸a⏎hit⏎b⏎'],
    ['‸a⏎hit⏎b⏎', ': g / h i t / p RET', 'a⏎‸hit⏎b⏎'],
  ],
  ':g with an addressed :p goes to the last line shown (Neovim; Evil differs)': [
    ['‸hit⏎second⏎third⏎', ': g / h i t / + 1 , + 2 p RET', 'hit⏎second⏎‸third⏎'],
    ['‸hit⏎second⏎third⏎hit⏎a⏎  b⏎c⏎', ': g / h i t / + 1 , + 2 p RET', 'hit⏎second⏎third⏎hit⏎a⏎  ‸b⏎c⏎'],
    ['hit⏎  s‸econd⏎third⏎', ': g / h i t / . , + 1 p RET', 'hit⏎  ‸second⏎third⏎'],
  ],
  'a :normal that types letters is an undo step of its own': [
    ['a‸b⏎cd⏎', ': n o r m SPC A z RET · u', 'a‸b⏎cd⏎'],
    ['a‸b⏎cd⏎', 'x · : n o r m SPC A z RET · u', '‸a⏎cd⏎', { register: ['"', ['b', 'char']] }],
    ['a‸b⏎cd⏎', 'x · : n o r m SPC i z y RET · u', '‸a⏎cd⏎', { register: ['"', ['b', 'char']] }],
    ['a‸b⏎cd⏎', 'x · : n o r m SPC c c z RET · u', '‸a⏎cd⏎', { register: ['"', ['a\n', 'line']] }],
    ['a‸b⏎cd⏎', ': n o r m SPC A z RET · : n o r m SPC A y RET · u', 'ab‸z⏎cd⏎'],
    ['a‸b⏎cd⏎', 'x · : % n o r m SPC A z RET · u', '‸a⏎cd⏎', { register: ['"', ['b', 'char']] }],
    ['a‸b⏎cd⏎', 'x · : g / . / n o r m SPC A z RET · u', '‸a⏎cd⏎', { register: ['"', ['b', 'char']] }],
    ['a‸b⏎cd⏎', 'x · : n o r m SPC f q A z RET · u', 'a‸b⏎cd⏎', { register: ['"', ['b', 'char']] }],
    ['a‸b⏎cd⏎', ': n o r m SPC A z RET · A y ESC · u', 'ab‸z⏎cd⏎'],
    ['a‸b⏎cd⏎', 'q a : n o r m SPC A z RET q · x · @ a · u', 'a‸b⏎cd⏎', { register: ['"', ['z', 'char']] }],
  ],
  ":normal puts the cursor back on the line's last letter between its commands": [
    ['abc‸d⏎cd⏎', ': n o r m SPC $ x x RET', 'a‸b⏎cd⏎', { register: ['"', ['c', 'char']] }],
    ['abc‸d⏎cd⏎', ': n o r m SPC $ x x x RET', '‸a⏎cd⏎', { register: ['"', ['b', 'char']] }],
    ['a‸bcd⏎cd⏎', ': n o r m SPC j $ a x RET', 'abcd⏎cd‸x⏎'],
  ],
  ":normal puts the cursor back on the line's last letter between its commands (Neovim; Evil differs)": [
    ['abc‸d⏎cd⏎', ': n o r m SPC x x RET', 'a‸b⏎cd⏎', { register: ['"', ['c', 'char']] }],
    ['abc‸d⏎cd⏎', ': n o r m SPC D x RET', 'a‸b⏎cd⏎', { register: ['"', ['c', 'char']] }],
    ['abc‸d⏎cd⏎', ': n o r m SPC x i z RET', 'ab‸zc⏎cd⏎', { register: ['"', ['d', 'char']] }],
    ['abc‸d⏎cd⏎', ': n o r m SPC x p RET', 'abc‸d⏎cd⏎', { register: ['"', ['d', 'char']] }],
  ],
  ':g with :normal shifts, puts, joins, selects and repeats': [
    ['a‸b⏎cd⏎', 'A z ESC · : g / . / n o r m SPC . RET · u', 'ab‸z⏎cd⏎'],
    ['a‸b⏎cd⏎', 'q a A z ESC q · : g / . / n o r m SPC @ a RET · u', 'ab‸z⏎cd⏎'],
  ],
  ':g with :normal shifts, puts, joins, selects and repeats (Neovim; Evil differs)': [
    ['a‸b⏎cd⏎', 'A z ESC · : g / . / n o r m SPC . RET', 'abzz⏎cd‸z⏎'],
    ['a‸b⏎cd⏎', 'q a A z ESC q · : g / . / n o r m SPC 2 @ a RET', 'abzzz⏎cdz‸z⏎'],
    ['a‸b⏎cd⏎', ': g / . / n o r m SPC > > RET', '  ab⏎  ‸cd⏎'],
    ['a‸b⏎cd⏎', ': g / . / n o r m SPC > > RET · u', 'a‸b⏎cd⏎'],
    ['  ab⏎  c‸d⏎', ': g / . / n o r m SPC < < RET', 'ab⏎‸cd⏎'],
    ['a‸b⏎cd⏎', ': g / . / n o r m SPC y l p RET', 'aab⏎c‸cd⏎', { register: ['"', ['c', 'char']] }],
    ['a‸b⏎cd⏎', ': g / . / n o r m SPC y y P RET', 'ab⏎ab⏎‸cd⏎cd⏎', { register: ['"', ['cd\n', 'line']] }],
    ['a‸b⏎cd⏎', ': g / . / n o r m SPC d d p RET', 'ab⏎‸cd⏎', { register: ['"', ['cd\n', 'line']] }],
    ['a‸b⏎cd⏎', ': g / . / n o r m SPC v U RET', 'Ab⏎‸Cd⏎'],
    ['a‸b⏎cd⏎', ': g / . / n o r m SPC V r x RET', 'xx⏎‸xx⏎'],
    ['a‸b⏎cd⏎', ': g / . / n o r m SPC g U U RET', 'AB⏎‸CD⏎'],
    ['a‸b⏎cd⏎ef⏎gh⏎', ': g / [ a e ] / n o r m SPC J RET', 'ab cd⏎ef‸ gh⏎'],
    ['f(a,b)⏎g(‸c)⏎', ': g / ( / n o r m SPC f ( d i ( RET', 'f()⏎g(‸)⏎', { register: ['"', ['c', 'char']] }],
    ['f(a,b)⏎g(‸c)⏎', ': g / ( / n o r m SPC f ( l v i ( r x RET', 'f(xxx)⏎g(‸x)⏎'],
    ['a‸b cd ef⏎gh ij kl⏎', ': g / . / n o r m SPC w v e c X RET', 'ab X ef⏎gh ‸X kl⏎', { register: ['"', ['ij', 'char']] }],
    ['a‸b cd ef⏎gh ij kl⏎', ': g / . / n o r m SPC f SPC ; r _ RET', 'ab cd_ef⏎gh ij‸_kl⏎'],
    ['a‸b cd⏎gh ij⏎', ': g / . / n o r m SPC W y w 0 P RET', 'cdab cd⏎i‸jgh ij⏎', { register: ['"', ['ij', 'char']] }],
  ],
  'the mark ] after a delete is where the text went': [
    ['ab c‸d ef gh⏎ij⏎', 'd w · 0 · ` ]', 'ab c‸ef gh⏎ij⏎', { register: ['"', ['d ', 'char']] }],
    ['ab⏎c‸d⏎ef⏎gh⏎', 'd d · 0 · ` ]', 'ab⏎‸ef⏎gh⏎', { register: ['"', ['cd\n', 'line']] }],
    ['f(a‸b cd) e⏎', 'd i ( · 0 · ` ]', 'f(‸) e⏎', { register: ['"', ['ab cd', 'char']] }],
    ['ab‸cdefgh⏎', '3 x · 0 · ` ]', 'ab‸fgh⏎', { register: ['"', ['cde', 'char']] }],
    ['a‸bc⏎de⏎', "D · ' ]", '‸a⏎de⏎', { register: ['"', ['bc', 'char']] }],
    ['ab‸cd⏎ef⏎gh⏎', 'v j d · 0 · ` ]', 'ab‸gh⏎', { register: ['"', ['cd\nef\n', 'char']] }],
    ['ab‸cdefgh⏎', 'c w x ESC · 0 · ` ]', 'ab‸x⏎', { register: ['"', ['cdefgh', 'char']] }],
  ],
  'the mark ] after a delete is where the text went (Evil; Neovim differs)': [
    ['ab‸cd efgh⏎', 'c w x y z ESC · 0 · ` ]', 'ab‸xyz efgh⏎', { register: ['"', ['cd', 'char']] }],
  ],
  'the marks [ and ] stand around a change of case, letters or indentation': [
    ['ab‸cd efgh⏎', 'r x · $ · ` [', 'ab‸xd efgh⏎'],
    ['ab‸cd efgh⏎', '~ · $ · ` [', 'ab‸Cd efgh⏎'],
    ['ab‸cd efgh⏎', 'g U w · $ · ` [', 'ab‸CD efgh⏎'],
    ['ab‸cd efgh⏎', 'g U w · 0 · ` ]', 'abCD‸ efgh⏎'],
    ['ab‸cd efgh⏎', 'g U U · 0 · ` ]', 'ABCD EFG‸H⏎'],
    ['ab‸cd efgh⏎', 'g ? ? · $ · ` [', '‸nopq rstu⏎'],
    ['ab‸cd⏎ef⏎gh⏎', '> j · G · ` ]', '  abcd⏎  e‸f⏎gh⏎'],
    ['ab‸cd⏎ef⏎gh⏎', '> > · G · ` ]', '  abc‸d⏎ef⏎gh⏎'],
  ],
  'the marks [ and ] stand around a change of case, letters or indentation (Neovim; Evil differs)': [
    ['ab‸cd efgh⏎', '3 r x · 0 · ` ]', 'abxx‸xefgh⏎'],
  ],
  'the marks [ and ] stand around a change of case, letters or indentation (Evil; Neovim differs)': [
    ['    ab‸cd⏎ef⏎gh⏎', '< < · G · ` [', '‸  abcd⏎ef⏎gh⏎'],
    ['ab‸cd⏎ef⏎gh⏎', '> j · G · ` [', '‸  abcd⏎  ef⏎gh⏎'],
  ],
  'marks stay on their letters when the case or the letters change': [
    ['abc‸d efgh⏎', 'm b · 0 · R x y z x y z ESC · 0 · ` b', 'xyz‸xyzfgh⏎'],
    ['abc‸d efgh⏎', 'm b · 0 · R x y DEL ESC · 0 · ` b', 'xbc‸d efgh⏎'],
    ['abc‸d efgh⏎', 'm b · 0 · R x y z x y z ESC · u · 0 · ` b', 'abc‸d efgh⏎'],
    ['ab‸c de⏎', 'm b · g U U · 0 · ` b', 'AB‸C DE⏎'],
    ['abc d‸e⏎', 'm b · g U U · 0 · ` b', 'ABC D‸E⏎'],
    ['abc d‸e⏎', 'm b · 0 · g U $ · ` b', 'ABC D‸E⏎'],
    ['abc d‸e⏎', 'm b · 0 · v $ U · ` b', 'ABC D‸E⏎'],
    ['abc d‸e⏎', 'm b · V U · 0 · ` b', 'ABC D‸E⏎'],
    ['abc‸d efgh⏎', 'm b · 0 · C-v l l l l U · 0 · ` b', 'ABC‸D efgh⏎'],
    ['ab‸cd efgh⏎', 'R x y DEL DEL DEL z ESC', 'a‸zcd efgh⏎'],
    ['ab‸cd⏎', '2 R x y z ESC · u', 'ab‸cd⏎'],
    ['ab‸cd efgh⏎', 'R x y ESC · w · .', 'abxy x‸ygh⏎'],
  ],
  'marks stay on their letters when the case or the letters change (Neovim; Evil differs)': [
    ['abc‸d efgh⏎', 'm b · 0 · C-v l l l l r x · 0 · ` b', 'xxx‸xxefgh⏎'],
    ['abc‸d efgh⏎', 'm b · g U U · u · 0 · ` b', 'abc‸d efgh⏎'],
  ],
  '. repeats the last change of :normal and of a macro': [
    ['‸abcdef⏎', ': n o r m SPC x RET · .', '‸cdef⏎', { register: ['"', ['b', 'char']] }],
    ['‸abcdef⏎', ': n o r m SPC x . RET', '‸cdef⏎', { register: ['"', ['b', 'char']] }],
    ['‸abcdef⏎', ': n o r m SPC 2 x RET · .', '‸ef⏎', { register: ['"', ['cd', 'char']] }],
    ['‸ab⏎cd⏎', ': n o r m SPC > > RET · .', '    ‸ab⏎cd⏎'],
    ['‸abcdef⏎', 'x · : n o r m SPC . RET', '‸cdef⏎', { register: ['"', ['b', 'char']] }],
    ['‸abcdef⏎', 'x · : n o r m SPC r z RET · l .', 'z‸zdef⏎', { register: ['"', ['a', 'char']] }],
    ['‸abcdef⏎', ': n o r m SPC l RET · .', 'a‸bcdef⏎'],
    ['‸abcdef⏎', 'r z · : n o r m SPC l RET · .', 'z‸zcdef⏎'],
    ['‸abcdef⏎', 'q a x l q · @ a · .', 'bd‸f⏎', { register: ['"', ['e', 'char']] }],
    ['‸ab cd ef⏎', ': n o r m SPC d w RET · . · u', '‸cd ef⏎', { register: ['"', ['cd ', 'char']] }],
    ['‸ab⏎cd⏎', ': n o r m SPC v l U RET · j .', 'AB⏎‸CD⏎'],
    ['‸abcdefgh⏎', 'q a r z q · u · x · @ a · l .', 'z‸zdefgh⏎', { register: ['"', ['a', 'char']] }],
    ['‸ab cd ef gh⏎', 'q a d w q · x · @ a · .', '‸gh⏎', { register: ['"', ['ef ', 'char']] }],
    ['‸ab⏎cd⏎ef⏎', 'q a A x ESC q · g g · x · @ a · j .', 'bxx⏎cd‸x⏎ef⏎', { register: ['"', ['a', 'char']] }],
    ['‸abcdefgh⏎', 'q a r z l q · x · 3 @ a · .', 'zzzz‸zgh⏎', { register: ['"', ['b', 'char']] }],
    ['‸abcdefgh⏎', 'q a v l d q · x · @ a · .', '‸h⏎', { register: ['"', ['fg', 'char']] }],
    ['‸abcdef⏎', ': n o r m SPC 2 x x RET', '‸def⏎', { register: ['"', ['c', 'char']] }],
    ['‸abcdef⏎', ': n o r m SPC " a x x RET · " a P', '‸acdef⏎', { register: ['"', ['b', 'char']] }],
    ['‸abcdef⏎', ': n o r m SPC 2 l x RET', 'ab‸def⏎', { register: ['"', ['c', 'char']] }],
    ['‸ab⏎cd⏎', ': n o r m SPC 3 i x y RET', 'xyxyx‸yab⏎cd⏎'],
    ['‸ab⏎cd⏎', ': 1 , 2 n o r m SPC I x RET · u', '‸ab⏎cd⏎'],
    ['‸abcdef⏎', 'x · : n o r m SPC R x y RET · u · u', '‸abcdef⏎', { register: ['"', ['a', 'char']] }],
    ['‸abc abc⏎', 'x · : s / b / z RET · .', '‸c abc⏎', { register: ['"', ['z', 'char']] }],
    ['‸abcdef⏎', 'q a 2 x q · u · @ a · .', '‸ef⏎', { register: ['"', ['cd', 'char']] }],
    ['‸abcdef⏎', 'q a x . q · u · u · @ a', '‸cdef⏎', { register: ['"', ['b', 'char']] }],
    ['‸ab⏎cd⏎ef⏎', 'q a A x ESC j q · @ a · . · u', 'abx⏎cdx⏎e‸f⏎'],
    ['‸ab⏎cd⏎ef⏎', 'q a 2 A x ESC j q · @ a · .', 'abxx⏎cdxx⏎efx‸x⏎'],
  ],
  '. repeats the last change of :normal and of a macro (Neovim; Evil differs)': [
    ['‸ab⏎cd⏎', ': n o r m SPC A x RET · j .', 'abx⏎cd‸x⏎'],
    ['‸ab⏎cd⏎', ': n o r m SPC c l x y RET · j .', 'xyb⏎cx‸y⏎', { register: ['"', ['d', 'char']] }],
    ['‸ab⏎cd⏎', ': n o r m SPC 2 A x RET · j .', 'abxx⏎cdx‸x⏎'],
    ['‸abcdef⏎', ': n o r m SPC R x y RET · l .', 'xyx‸yef⏎'],
    ['‸abcdefgh⏎', 'x · 3 . · .', '‸h⏎', { register: ['"', ['efg', 'char']] }],
  ],
  'a Visual block goes to the far side of the tab or wide letter at its corner': [
    ['a‸bcd⏎a⇥xy⏎', 'C-v j I z ESC', 'a‸zbcd⏎az⇥xy⏎'],
    ['a‸bcd⏎a⇥xy⏎', 'C-v j U', 'a‸BCD⏎a⇥xy⏎'],
    ['a‸bcd⏎a漢y⏎', 'C-v j d', 'a‸d⏎ay⏎', { register: ['"', ['bc\n漢', 'block']] }],
  ],
  'a Visual block goes to the far side of the tab or wide letter at its corner (Neovim; Evil differs)': [
    ['a‸bcd⏎a⇥xy⏎', 'C-v j c z ESC', 'a‸z⏎azxy⏎', { register: ['"', ['bcd\n\t', 'block']] }],
    ['a‸bcd⏎a⇥xy⏎', 'C-v j o d', '‸a⏎axy⏎', { register: ['"', ['bcd\n\t', 'block']] }],
  ],
  'gM counts a tab as one, and :pu with an empty register stays': [
    ['⇥‸abc⇥d⏎', 'g M', '⇥‸abc⇥d⏎'],
    ['‸⇥⇥abcdefgh⏎', 'g M', '⇥‸⇥abcdefgh⏎'],
    ['‸abcdefghi⏎', 'g M', 'abcd‸efghi⏎'],
    ['⇥‸abc⇥d⏎', '5 0 g M', '⇥‸abc⇥d⏎'],
    ['ab⏎‸cd⏎', ': p u SPC z RET', 'ab⏎‸cd⏎'],
  ],
};

const { Ed, E, L, keys, eval: ev } = await startEdwin({ workers: false });
const history = (globalThis as Edwin).EdHistory;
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

test('the keys of :g … :norm do on each line what they do when typed there', async () => {
  const LINE = 'foo a1 b(c d) e f g h i j k l m n o p q r s t u v w x y z\n', TEXT = `${LINE}  keep\n`.repeat(4), wrong: string[] = [];
  let MACRO = '';
  const start = async () => {
    await run(['‸xy', '~', '']); // the change . repeats until there is another
    const b = E.current; b.text = TEXT; b.pt = 0; Ed.clearUndo(b);
    E.registers = { q: { text: MACRO, type: 'char' }, z: { text: 'Z', type: 'char' } };
    return b;
  };
  const registers = () => JSON.stringify(Object.entries(E.registers).filter(([, r]: Edwin) => r).map(([k, r]: Edwin) => [k, r.text, r.type]).sort());
  for (const [typed, macro = ''] of [
    ['2dw'], ['d2w'], ['2d3w'], ['12x'], ['10x'], ['x10x'], ['"add'], ['"a2dd'], ['2"add'], ['dd'], ['"adwdw'], ['"ayw"aP'], ['"Ayw'],
    ['x3.'], ['2x.'], ['2x3.'], ['d2w.'], ['d2w3.'], ['"adw.'], ['2"adw3.'], ['ihi\x1b2.'], ['3.'],
    ['@q', '2x'], ['2@q', '2x'], ['3@qx', '2x'], ['@qx', 'd2w'], ['2@q', '2d2w'], ['2@q', '"ayw2w"aP'], ['@q2@@', '2x'], ['@q', '2"add'], ['2@q3.', '2x'],
    ['2ihi\x1bx'], ['3Aq\x1b'], ['2rz'], ['3~'], ['g~2w'], ['2gUw'], ['c2wX\x1bx'], ['2cwX\x1bx'], ['2J'], ['J'], ['2>>'], ['>2>'],
    ['2fc'], ['d2f x'], ['2t x'], ['2f 3;x'], ['5|x'], ['3wx'], ['3w2bx'], ['0x'], ['20|x'], ['v2ld'], ['v2l"ad'], ['V"ay'], ['wv2wd'], ['2wdiw'], ['2wdiw.'],
    ['fc"zP'], ['3"zp'], ['"zyl3p'], ['w2\x01'], ['w3\x18x'], ['2yy'], ['"a2yy"aP'], ['D'], ['w2D'], ['2C!\x1b'], ['3clz\x1bx'], ['S!\x1b'], ['2X'], ['5l2X'],
    ['fcdi('], ['2w"adib"aP'], ['"_2dwx'], ['g_x'], ['3w2gex'], ['2x3'], ['x3'], ['x"a'], ['2x"a3'], ['3u'], ['2x\x1bx'], ['2\x1bx'], ['"a\x1bx'],
  ] as [string, string?][]) {
    MACRO = macro;
    const typedText = await start(), marks: Edwin[] = [];
    for (let at = 0; at >= 0; at = TEXT.indexOf('foo', at + 1)) marks.push(new Ed.Marker(null, null).set(typedText, at));
    for (const m of marks) {
      typedText.pt = m.pos;
      for (const ch of `${typed}\x1b`) await keys(ch === '\x1b' ? 'ESC' : ch === ' ' ? 'SPC' : ch < ' ' ? `C-${String.fromCharCode(ch.charCodeAt(0) + 96)}` : ch);
    }
    const want = typedText.text, held = registers(), b = await start();
    await keys(':'); Ed.insertText(E.minibuf, `g/foo/norm ${typed}`); await keys('RET');
    if (b.text !== want || registers() !== held || E.countStr || E.register || E.prefixArg !== null)
      wrong.push(`${JSON.stringify([typed, macro])} ${E.echo}\n  typed ${JSON.stringify(want)} ${held}\n  :g    ${JSON.stringify(b.text)} ${registers()}`);
  }
  assert.equal(wrong.length, 0, `${wrong.length} differ\n${wrong.join('\n')}`);
});

test('n with one match, at the end of the line the cursor is on, goes round to it', async () => {
  const [seen] = await run(['a‸b', '/ $ RET · n', 'a‸b']);
  assert.equal(seen, 'a‸b');
  assert.match(E.echo, /continuing at TOP/);
  await run(['a‸b', '/ $ RET · N', 'a‸b']);
  assert.match(E.echo, /continuing at BOTTOM/);
});

test('the pattern and offset of a search stay as typed in the history and the "/ register; a wrong offset moves nothing', async () => {
  const [seen] = await run(['‸x a/b a/b⏎', '/ a \\ / b / e RET · / b / z RET', '']);
  assert.equal(seen, 'x a/‸b a/b⏎');
  assert.match(E.echo, /Invalid search offset: z/);
  await keys('/ C-g'); assert.deepEqual(Ed.historyFor('vim-search').slice(0, 2), ['b/z', 'a\\/b/e']);
  await keys(': s / C-r / / - / RET'); assert.equal(E.current.text, 'x - a/b\n', E.echo);
  // After ? the marks are those of ?, so the same prompt takes it again.
  const [again] = await run(['a?b a?b ‸z⏎', '? a \\ ? b ? e RET · $ · ? M-p RET', '']);
  assert.equal(again, 'a?b a?‸b z⏎', E.echo);
});

/* Read once for each tag, or once more for each count, these take from half a minute to hours. */
test('texts full of tags that nothing closes, and counts beyond the end of the text, take no time', async () => {
  const start = performance.now();
  for (const text of ['<a>'.repeat(66_000) + '‸x' + '</b>'.repeat(50_000), `${'<'}${'a'.repeat(400_000)}<b>‸x</b>`, `<a '"='`.repeat(60_000) + '‸x'])
    await run([text, 'd i t', '']);
  assert.equal(stateOf(E.current), 'normal');
  for (const typed of ['9 9 9 9 9 9 9 9 9 9 9 9 9 9 9 9 9 9 9 9 )', 'd 1 0 0 0 0 0 i s', 'v l 1 0 0 0 0 0 i s d', 'v h 1 0 0 0 0 0 i s d'])
    await run(['A. B‸.' + ' '.repeat(100_000), typed, '']);
  const took = performance.now() - start;
  assert.ok(took < 10_000, `${Math.round(took)} ms`);
});

test('is and as take the same of a text with CR LF line ends', async () => {
  for (const [text, typed] of [['‸A.⏎B.⏎', 'd i s'], ['‸A.⏎B.⏎', 'v i s d'], ['x. ‸A.⏎B.⏎', 'd i s'], ['a⏎‸⏎⏎⏎b.⏎', 'd i s'], ['‸A. B.⏎C.⏎', 'd a s'], ['a‸.  ⏎⏎b.⏎', 'd 2 i s']] as const) {
    const [lf] = await run([text, typed, '']), [crlf] = await run([text.replaceAll('⏎', '\r\n'), typed, '']);
    assert.equal(crlf.replaceAll('\r', ''), lf, `${text}  ${typed}`);
  }
});

test(':g with :normal changes nothing and names the command when one may not run there', async () => {
  for (const [typed, name] of [
    [': g / . / n o r m SPC x u RET', 'evil-undo'],
    ['q a x : d RET q · : g / . / n o r m SPC @ a RET', 'evil-ex'],
  ]) {
    const [seen] = await run(['‸ab⏎cd⏎ef⏎', typed, '']);
    assert.equal(seen, typed.startsWith(':') ? '‸ab⏎cd⏎ef⏎' : '‸cd⏎ef⏎', typed);
    assert.match(E.echo, new RegExp(`^${name} is not available`));
  }
});

test('a change of case is one undo step with marks in it, and 1 MB with every mark set takes no time', async () => {
  const letters = [...'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'], text = 'word and word. '.repeat(70_000);
  await run([`‸${text}`, 'ESC', '']);
  const b = E.current, places = letters.map((_, i) => 1 + i * 20_011);
  letters.forEach((m, i) => { b.marks[m] = places[i]; });
  const kept = (what: string) => assert.deepEqual(letters.map(m => b.marks[m]), places, what);
  for (const change of ['g U G', 'v G r x', 'g ~ G']) {
    b.pt = 0;
    const start = performance.now();
    await keys(change);
    assert.ok(performance.now() - start < 3000, `${change}: ${Math.round(performance.now() - start)} ms`);
    assert.notEqual(b.text, text); kept(change);
    await keys('u');
    assert.equal(b.text, text, `one undo of ${change}`); kept(`undo of ${change}`);
    await keys('C-r'); kept(`redo of ${change}`); await keys('u');
  }
  b.mark = 0; b.pt = text.length; b.markActive = true;
  await keys('M-x u p c a s e - r e g i o n RET');
  assert.equal(b.text, text.toUpperCase());
  await keys('u');
  assert.equal(b.text, text);
});

test('a letter that is read-only is not typed over in part, nor changed in case, and no marker is left', async () => {
  await run(['‸abcdef', 'ESC', '']);
  const b = E.current;
  L.evalText("(put-text-property 3 5 'read-only #t)");
  await keys('R X Y Z'); assert.match(E.echo, /read-only/); assert.equal(b.text, 'XYcdef'); await keys('ESC');
  const { size } = b.markers;
  for (let i = 0; i < 3; i++) { await keys('0 g ~ $'); assert.match(E.echo, /read-only/); }
  assert.equal(b.text, 'XYcdef'); assert.equal(b.markers.size, size);
});

test('Replace types over the same letter when a change hook puts text before it', async () => {
  await run(['‸abc', 'ESC', '']);
  L.evalText("(define (hash . _) (remove-hook! 'after-change-functions hash) (save-excursion (goto-char 1) (insert \"!\"))) (add-hook! 'after-change-functions hash)");
  await keys('R X ESC'); assert.equal(E.current.text, '!Xbc');
});

test(':g … :norm says once on how many lines its keys failed, and a refused command cancels all of it', async () => {
  for (const [typed, text, said] of [
    ['x f x x', 'oo⏎bar⏎‸o⏎oo⏎', 'Keys failed on 2 lines: Search failed: x'], ['f a x', 'foo⏎bar⏎fox⏎‸foo⏎', 'Keys failed on 3 lines: Search failed: a'],
    ['d i C-v ESC x', 'foo⏎bar⏎fox⏎‸foo⏎', ''],
    ['x d i X x', 'oo⏎bar⏎ox⏎oo⏎', 'Keys failed on 3 lines: diX is undefined'], ['x r C-v C-a', 'oo⏎bar⏎ox⏎oo⏎', 'Keys failed on 3 lines: Non-character input event: C-a'],
    ['x u', '‸foo⏎bar⏎fox⏎foo⏎', 'evil-undo is not available in a checked buffer replay']]) {
    await run(['‸foo⏎bar⏎fox⏎foo⏎', `: g / o / n o r m SPC ${typed} RET`, '']);
    assert.equal(E.current.text, text.replace('‸', '').replaceAll('⏎', '\n')); assert.equal(E.echo, said);
  }
});
test('a refused edit, a broken command or C-g in the keys of :g … :norm cancels all of it', async () => {
  ev('(define-command (test-broken) (interactive) (car 1)) (put \'test-broken \'checked-edit-replay #t) (define-key evil-normal-state-map "Q" \'test-broken)');
  try {
    for (const [typed, said] of [['R Z', /read-only/], ['x Q', /./], ['x d C-v C-g', /^Quit$/], ['x f C-v C-g', /^Quit$/], ['x " C-v C-g', /^Quit$/], ['x C-v C-g', /^keyboard-quit is not available/]] as const) {
      await run(['‸ab⏎cd⏎ef⏎', 'x', '']); const b = E.current; b.text = 'ab\ncd\nef\n'; b.pt = 0; Ed.clearUndo(b);
      if (typed === 'R Z') ev("(put-text-property 4 5 'read-only #t)");
      await keys(`: g / . / n o r m SPC ${typed} RET`);
      assert.equal(b.text, 'ab\ncd\nef\n', typed); assert.match(E.echo, said, typed); assert.equal(stateOf(b), 'normal');
    }
  } finally { ev('(define-key evil-normal-state-map "Q" #f)'); }
});
test('an insertion that a failed key of a macro or of its copies ends, ends in its own buffer', async () => {
  await run(['‸ab⏎', 'q a i C-r z X ESC q', '']); assert.equal(E.current.text, 'Xab\n');
  const b = E.current; b.text = 'ab\n'; b.pt = 0; await keys('@ a x'); assert.equal(b.text, 'b\n'); assert.equal(stateOf(b), 'normal');
  const other = Ed.getBufferCreate('referee-other'); other.text = 'bbb\n';
  ev(`(define test-calls 0) (define-command (test-leave) (interactive) (set! test-calls (+ test-calls 1)) (when (= test-calls 2) (switch-to-buffer "referee-other") (car 1)))
    (define-key evil-insert-state-map "C-c z" 'test-leave)`);
  Ed.setWindowBuffer(other); await keys('i'); Ed.setWindowBuffer(b);
  b.text = '\n'; b.pt = 0; await keys('3 i a'); await keys('C-c z'); await keys('b ESC');
  assert.equal(b.text, 'aba\n'); assert.equal(stateOf(b), 'normal'); assert.equal(E.current, other); assert.equal(stateOf(other), 'insert'); assert.equal(other.text, 'bbb\n');
  Ed.setWindowBuffer(b); await keys('x u'); assert.equal(b.text, 'aba\n', 'the insertion is a step of its own'); await keys('u'); assert.equal(b.text, '\n'); Ed.setWindowBuffer(other);
  ev(`(define-command (test-leave) (interactive) (set! test-calls (+ test-calls 1)) (when (= test-calls 4) (switch-to-buffer "referee-other") (user-error "stop")))`);
  Ed.setWindowBuffer(b); b.text = '\n'; b.pt = 0; await keys('2 i a'); await keys('C-c z'); await keys('b ESC');
  assert.equal(b.text, 'aba\n'); assert.equal(stateOf(b), 'normal'); assert.equal(stateOf(other), 'insert'); assert.equal(other.text, 'bbb\n');
  await keys('ESC'); Ed.setWindowBuffer(b); Ed.markSaved(other); L.call('kill-buffer', [other]);
  // A key without a command ends the macro too.
  b.text = 'ab\n'; b.pt = 0; E.registers = { a: { text: 'i\x18q', type: 'char' } }; await keys('@ a x'); assert.equal(b.text, 'b\n'); assert.equal(stateOf(b), 'normal');
});
test('a change of case that makes a line longer leaves the other lines to :g, and a count of lines does not hide a failure', async () => {
  for (const [text, typed, want] of [['ß\r\nab\r\ncd\r\n', '/ ^ [ ß a ]', 'SS\r\nAB\r\nCD\r\n'], ['ß\nab\ncd\n', '/ ^ [ ß a ]', 'SS\nAB\nCD\n']]) {
    await run(['‸x⏎', 'x', '']); const b = E.current; b.text = text; b.pt = 0;
    await keys(`: g ${typed} / n o r m SPC g U j RET`); assert.equal(b.text, want, E.echo);
  }
  // Letters of more than one unit, a mark within the lines, and one undo step.
  for (const [text, typed, want] of [['ae\u0301\u0308\r\nb', 'l m a 0 V j r 😀', '😀😀\r\n😀'], ['a\ne\u0301\u0308', 'V j r 😀', '😀\n😀'], ['ß\r\n\r\nab', 'V G g U', 'SS\r\n\r\nAB'], ['a😀b\u0301\u0308\n', ': ( e v i l - s e t - m a r k e r SPC # \\ a SPC 3 ) RET V r 😀', '😀😀😀\n']]) {
    await run(['‸x⏎', 'x', '']); const b = E.current; b.text = text; b.pt = 0; Ed.clearUndo(b);
    await keys(typed); assert.equal(b.text, want, E.echo); await keys('u'); assert.equal(b.text, text);
  }
  await run(['‸x⏎', 'x', '']); E.current.text = 'a\r\nb'; ev('(apply-buffer-edits! (list->vector (text--replacement-edits 1 5 "xy\nz")))'.replace('\n', '\\n')); assert.equal(E.current.text, 'xy\nz');
  await run(['‸a⏎b⏎a⏎b⏎a⏎b⏎', ': g / ^ a / n o r m SPC d d f z RET', '']); assert.equal(E.current.text, 'b\nb\nb\n'); assert.match(E.echo, /^Keys failed on 3 lines/);
  await run(['‸a⏎b⏎a⏎b⏎a⏎b⏎', ': g / ^ a / n o r m SPC d d RET', '']); assert.equal(E.echo, '3 fewer lines');
});
test('the : line takes a bracket or a quote as typed: no other half is put after it', async () => {
  ev('(set! electric-pair-enabled #t)');
  try {
    for (const [typed, text] of [['n o r m SPC f ( d', 'foo(a, b) x. y\nend\n'], ['s / a / "', 'foo(", b) x. y\nend\n'], ['s / ( / [ /', 'foo[a, b) x. y\nend\n']]) {
      await run(['‸foo(a, b) x. y⏎end⏎', `: ${typed} RET`, '']); assert.equal(E.current.text, text, typed);
    }
    await keys(': f ( DEL'); assert.equal(E.minibuf!.text, 'f'); await keys('C-g');
  } finally { ev('(set! electric-pair-enabled #f)'); }
});
const paired = (name: string, rows: [string, string, string][]) => test(name, async () => {
  ev('(set! electric-pair-enabled #t)');
  try { for (const row of rows) assert.equal((await run(row))[0], row[2], row[1]); } finally { ev('(set! electric-pair-enabled #f)'); }
});
paired('a search takes a bracket or a quote as typed', [
  ['‸a (b()⏎', '/ ( RET', 'a ‸(b()⏎'], ['b( b‸()⏎', '? ( RET', 'b‸( b()⏎'], ['‸a (b()⏎', 'd / ( RET', '‸(b()⏎'], ['‸a "b""⏎', '/ " RET', 'a ‸"b""⏎'],
]);
paired('o and O with a count open each new line below the pair typed before, not in it', [
  ['‸ab⏎', '2 o ( ESC', 'ab⏎()⏎‸()⏎'], ['‸', '3 O ( ESC', '()⏎()⏎‸()⏎'], ['‸ab⏎', 'o [ e ESC · 2 .', 'ab⏎[e]⏎[e]⏎[‸e]⏎'], ['‸ab⏎', '2 o ( RET x ESC', 'ab⏎(⏎x)⏎(⏎‸x)⏎'],
]);
paired('I, A and c on a block put both halves of a pair on every line', [
  ['‸ab⏎ab⏎', 'C-v j I ( ESC', '‸()ab⏎()ab⏎'], ['‸ab⏎ab⏎', 'C-v j c ( e ESC', '(‸e)b⏎(e)b⏎'], ['‸ab⏎ab⏎', 'C-v j $ A [ " ESC', 'ab[‸""]⏎ab[""]⏎'],
  ['‸ab⏎ab⏎', 'C-v j I ( DEL ESC', '‸ab⏎ab⏎'], ['‸ab⏎ab⏎', 'C-v j I ( e ) x ESC', '(e)‸xab⏎(e)xab⏎'],
]);
test('C-g cancels a whole :g … :norm: it is not a key that fails', { timeout: 20_000 }, async () => {
  await run(['‸ab⏎cd⏎', 'x', '']);
  E.registers = { a: { text: 'xiz\x1b@a', type: 'char' } };
  const quit = setTimeout(() => Ed.feedKey('C-g'), 30);
  await keys(': g / . / n o r m SPC @ a RET');
  clearTimeout(quit);
  assert.equal(E.current.text, 'b\ncd\n'); assert.doesNotMatch(E.echo, /Keys failed/);
});
test('a macro of 600 commands is one of the steps kept, and u and C-r go to its ends from its middle', async () => {
  await run([`‸${'x'.repeat(700)}⏎`, '~ · q a x q', '']);
  const b = E.current, first = history.current(b);
  await keys('6 0 0 @ a'); assert.equal(b.text.length, 100);
  const states = history.nodes(b), middle = states[states.findIndex((n: { id: number }) => n.id === first) + 200].id;
  await keys('u'); assert.equal(b.text.length, 700); assert.equal(history.current(b), first);
  await keys('C-r'); assert.equal(b.text.length, 100);
  for (const [key, length] of [['u', 700], ['C-r', 100]] as const) {
    await history.checkout(b, middle); assert.equal(b.text.length, 500);
    await keys(key); assert.equal(b.text.length, length, key);
  }
  await history.checkout(b, middle);
  await keys('x x u'); assert.equal(b.text.length, 499, 'new changes there are steps of their own');
  await keys('u u'); assert.equal(b.text.length, 700);
  await keys('u u'); assert.equal(b.text, 'x'.repeat(700) + '\n');
});
