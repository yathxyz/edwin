// markdown-mode (spec §10.1 parity table, R10.1-R10.5) in the headless runtime: faces at positions, the
// ((reference)) overlays, folding, every command of the table, the task keyword table used by the notes index,
// journal-today's file name and incremental font-lock work in a 10,000-line page.
// One Edwin per process, so the cases run in order on fresh buffers.
// Run: node --test test/markdown.test.mts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startEdwin, FILES } from './headless.mts';
import type { Edwin } from './headless.mts';
import { parseFile } from '../src/notes-parse.mts';

type Globals = typeof globalThis & { L: Edwin; Ed: Edwin; EvilCore: Edwin; Markdown: Edwin };
const ed = await startEdwin();
const ev = (src: string) => ed.eval(src);
// The dabbrev popup would take RET after three word characters; the wiki-capf case turns it back on.
ev('(set! corfu-auto #f)');
const EC = (globalThis as Globals).EvilCore, MK = (globalThis as Globals).Markdown;
let n = 0;
/* A fresh Markdown page named NAME (the page name is the file name without its extension) holding TEXT, point at its start, Normal state. */
async function page(text = '', name?: string) {
  const file = (name || `page${++n}`) + '.md';
  if (EC.stateOf(ed.E.current) !== 'normal') await ed.keys('ESC');
  await ed.type(`:e ${file.replace(/[%#]/g, '\\$&')}\n`);
  assert.equal(ed.text(), '');
  if (text) ev(`(insert ${JSON.stringify(text)})`);
  ev('(goto-char 1)');
  assert.equal(ed.E.current.mode, 'markdown-mode');
  return ed.E.current;
}
const face = (pos: number) => { const f = ev(`(markdown-face-at ${pos})`); return f === false ? null : f.name; };
/* The face at the first character of NEEDLE in the buffer (plus OFF), 1-based positions for the Scheme side. */
const faceOf = (needle: string, off = 0) => { const i = ed.text().indexOf(needle); assert.ok(i >= 0, needle); return face(i + 1 + off); };
const posOf = (needle: string, off = 0) => { const i = ed.text().indexOf(needle); assert.ok(i >= 0, needle); return i + off; };
const line = () => { const t = ed.text(), p = ed.point(); return t.slice(t.lastIndexOf('\n', p - 1) + 1, t.indexOf('\n', p) < 0 ? t.length : t.indexOf('\n', p)); };

test('the Markdown runtime precedes its outline and notes modules', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const tags = [...html.matchAll(/<script src="src\/([\w-]+)\.js"><\/script>/g)].map(m => m[1]);
  assert.equal(tags.indexOf('markdown-outline'), tags.indexOf('markdown') + 1);
  assert.equal(FILES.indexOf('markdown-outline'), FILES.indexOf('markdown') + 1);
});

test('boot: markdown.scm, notes-syntax.scm and address.scm are loaded through require with no error', () => {
  const feats = ev('(features)');
  const names = (globalThis as Globals).L.arr(feats).map((s: Edwin) => s.name);
  for (const f of ['markdown', 'notes-syntax', 'address', 'brain']) assert.ok(names.includes(f), f);
  assert.doesNotMatch(ed.Ed.getBuffer('*Messages*').text, /Error in/);
  for (const c of ['markdown-mode', 'markdown-outline-enter', 'markdown-demote', 'markdown-outdent-list', 'markdown-todo-cycle', 'markdown-todo-cycle-backward',
    'wiki-follow', 'wiki-copy-ref', 'wiki-capf', 'journal-today', 'markdown-unlinked-mentions', 'markdown-ret', 'markdown-tab', 'markdown-follow-ref', 'consult-imenu'])
    assert.ok(ed.L.isCommand(ed.L.intern(c)), c);
  assert.equal(ev('(command-where \'markdown-unlinked-mentions)').name, 'server');
  assert.equal(ev('(command-where \'markdown-todo-cycle)').name, 'frame');
});

test('a visited file runs markdown-mode-hook, so a setting made there holds for it', async () => {
  ev(`(add-hook! 'markdown-mode-hook (lambda () (setq-local page-name "from the hook")))`);
  try {
    await ed.type(':e notes/hooked.md\n');
    assert.deepEqual([ed.E.current.mode, ev('page-name')], ['markdown-mode', 'from the hook']);
  } finally { ev("(set! markdown-mode-hook '())"); }
});

test('markdown-comment-regexp shortens the comments it matches until point is on them', async () => {
  const b = await page('<!-- ai:one name="x" -->\ntext\n<!-- ai:end -->\n<!-- ai:other -->\n```\n<!-- ai:one -->\n```\n');
  const shown = () => { // the text a reader sees, a line a row
    const faces = MK.facesOf(b, 0, b.text.length) as string[];
    return [...b.text].filter((c: string, i: number) => c === '\n' || faces[i] !== 'markdown-hidden').join('').split('\n').slice(0, 6);
  };
  const plain = b.text.split('\n').slice(0, 6);
  ev('(goto-char 27)');
  assert.deepEqual(shown(), plain, 'nothing is hidden in Markdown itself');
  ev('(set! markdown-comment-regexp "^<!-- ai:(?:end|(one)(?: name(=\\"[^\\"]*\\"))?) -->$")');
  assert.deepEqual(shown(), ['one="x"', 'text', '', '<!-- ai:other -->', '```', '<!-- ai:one -->'], 'a comment that does not match and one in code stay');
  assert.equal(faceOf('one name'), 'markdown-markup');
  ev('(goto-char 1)');
  assert.deepEqual(shown().slice(0, 3), [plain[0], 'text', ''], 'point on the line shows it');
  assert.equal(faceOf('<!-- ai:one name'), 'markdown-markup');
  ev('(goto-char (- (point-max) 1)) (define test-comments "^<!-- ai:(other) -->$") (set! markdown-comment-regexp (lambda () test-comments))');
  assert.deepEqual(shown().slice(0, 4), [plain[0], 'text', plain[2], 'other'], 'a procedure can give it');
  ev('(set! test-comments "(")');
  assert.deepEqual(shown(), plain, 'a regexp that is none hides nothing');
  ev('(set! markdown-comment-regexp #f)');
  assert.deepEqual(shown(), plain);
});

test('R10.1 .md files open in markdown-mode through auto-mode-alist; the mode derives from text-mode', async () => {
  await ed.type(':e notes/a.markdown\n');
  assert.equal(ed.E.current.mode, 'markdown-mode');
  await ed.type(':e notes/b.md\n');
  assert.equal(ed.E.current.mode, 'markdown-mode');
  assert.equal(ev('(derived-mode-p \'text-mode)').name, 'text-mode');
  assert.equal(ed.Ed.MODE_NAMES['markdown-mode'], 'Markdown');
  await ed.type(':e notes/d.txt\n');
  assert.notEqual(ed.E.current.mode, 'markdown-mode');
});

test('R10.1 faces: headings (ATX and Setext), lists, tasks, emphasis, code, links, images, tables, front matter', async () => {
  await page([
    '---', 'title: A page', 'tags: [x]', '---', '# Heading one', '## Heading two ^h2', '### Three', 'Setext one', '=====', 'Setext two', '---',
    '- plain item', '1. numbered', '- [ ] open box', '- [x] done box', '- TODO write **bold** and *italic* and ~~gone~~ and `code`',
    '- DONE finished thing', '- NEXT urgent', '- WAITING on #tag', 'key:: value', '- field:: in item', 'scheduled:: 2026-10-11',
    'See [label](https://example.org/x) and <https://example.org/y> and https://example.org/z', '![alt text](img.png)',
    '> a quote', '| a | b |', '|---|:-:|', '| 1 | 2 |', '***', '```js', '# not a heading', 'code();', '```', 'after the fence',
  ].join('\n') + '\n');
  assert.equal(faceOf('---'), 'markdown-front-matter');
  assert.equal(faceOf('title:'), 'markdown-front-matter');
  assert.equal(faceOf('# Heading one'), 'markdown-markup');
  assert.equal(faceOf('Heading one'), 'markdown-heading-1');
  assert.equal(faceOf('Heading two'), 'markdown-heading-2');
  assert.equal(faceOf('^h2'), 'markdown-anchor');
  assert.equal(faceOf('Three'), 'markdown-heading-3');
  assert.equal(faceOf('Setext one'), 'markdown-heading-1');
  assert.equal(faceOf('====='), 'markdown-markup');
  assert.equal(faceOf('Setext two'), 'markdown-heading-2');
  assert.equal(face(posOf('Setext two') + 'Setext two\n'.length + 1), 'markdown-markup');
  assert.equal(faceOf('- plain item'), 'markdown-list');
  assert.equal(faceOf('plain item'), null);
  assert.equal(faceOf('1. numbered'), 'markdown-list');
  assert.equal(faceOf('[ ] open'), 'markdown-checkbox');
  assert.equal(faceOf('[x] done'), 'markdown-checkbox-done');
  assert.equal(faceOf('TODO write'), 'markdown-task-todo');
  assert.equal(faceOf('write **bold**'), null);
  assert.equal(faceOf('**bold**'), 'markdown-markup');
  assert.equal(faceOf('bold**'), 'markdown-bold');
  assert.equal(faceOf('italic*'), 'markdown-italic');
  assert.equal(faceOf('gone~~'), 'markdown-strike');
  assert.equal(faceOf('code`'), 'markdown-code');
  assert.equal(faceOf('DONE finished'), 'markdown-task-done');
  assert.equal(faceOf('finished thing'), 'markdown-task-done-text');
  assert.equal(faceOf('NEXT urgent'), 'markdown-task-next');
  assert.equal(faceOf('WAITING on'), 'markdown-task-waiting');
  assert.equal(faceOf('#tag'), 'markdown-tag');
  assert.equal(faceOf('key:: value'), 'markdown-field-key');
  assert.equal(faceOf(':: value'), 'markdown-markup');
  assert.equal(faceOf('value'), null);
  assert.equal(faceOf('field:: in item'), 'markdown-field-key');
  assert.equal(faceOf('scheduled::'), 'markdown-field-key');
  assert.equal(faceOf('label](https'), 'markdown-link');
  assert.equal(faceOf('https://example.org/x'), 'markdown-url');
  assert.equal(faceOf('<https://example.org/y>'), 'markdown-url');
  assert.equal(faceOf('https://example.org/z'), 'markdown-url');
  assert.equal(faceOf('![alt text]'), 'markdown-image');
  assert.equal(faceOf('a quote'), 'markdown-quote');
  assert.equal(faceOf('| a | b |', 2), 'markdown-table');
  assert.equal(faceOf('|---|:-:|'), 'markdown-table-delimiter');
  assert.equal(faceOf('***'), 'markdown-hr');
  assert.equal(faceOf('```js'), 'markdown-fence');
  assert.equal(faceOf('# not a heading'), 'markdown-code-block');
  assert.equal(faceOf('code();'), 'markdown-code-block');
  assert.equal(faceOf('after the fence'), null);
  const faces = (globalThis as Globals).L.arr(ev('(markdown-faces)')).map((s: Edwin) => s.name);
  for (const f of ['markdown-heading-1', 'markdown-heading-6', 'markdown-bold', 'markdown-italic', 'markdown-code', 'markdown-link', 'markdown-wiki-link', 'markdown-block-ref',
    'markdown-task-todo', 'markdown-task-done', 'markdown-field-key', 'markdown-anchor']) assert.ok(faces.includes(f), f);
  assert.ok(faces.every((f: string) => f.startsWith('markdown-')));
});

test('shared Markdown rows render editable source with styled headings, emphasis, links, lists and tables', async () => {
  const text = [
    '# Sample ###', 'Subtitle', '========', '',
    String.raw`***both*** **outer and *inner*** *near \* escaped* foo_bar_baz`,
    'Use ``a ` b`` and [read `literal`](https://example.test).',
    '1) ordered', '- [x] checked', '- [x]ordinary', '',
    'Name | Value', ':--- | ---:', String.raw`plain | **bold cell**`, String.raw`escaped \| pipe | [cell](https://example.test)`,
    '| `x | y` | ~~strike~~ |', '', 'not | a table',
  ].join('\n') + '\n';
  const b = await page(text);
  const rows = ed.Ed.renderBuffer(b, { active: false, runs: true });
  const styled = (line: string, word: string, name: string, shown = rows) => {
    const row = shown.find((r: Edwin) => r.text === line);
    assert.ok(row, line);
    const cls = `markdown-${name}`;
    assert.ok(row.runs.some((r: Edwin) => r.cls === cls && row.text.slice(r.s, r.e).includes(word)), `${word}: ${cls}`);
    assert.ok(row.html.includes(`class="${cls}"`), `${word}: ${cls} in HTML`);
  };
  styled('# Sample ###', 'Sample', 'heading-1');
  styled('# Sample ###', '###', 'markup');
  styled('Subtitle', 'Subtitle', 'heading-1');
  styled(rows[4].text, 'both', 'bold-italic');
  const modelFace = ed.Ed.display.resolveFace('default markdown-bold-italic', 'light');
  assert.equal(modelFace.weight, 700);
  assert.equal(modelFace.italic, true);
  styled(rows[4].text, 'outer', 'bold');
  styled(rows[4].text, 'inner', 'bold-italic');
  styled(rows[4].text, 'near \\* escaped', 'italic');
  assert.equal(faceOf('foo_bar_baz', 4), null);
  styled(rows[5].text, 'a ` b', 'code');
  styled(rows[5].text, 'read', 'link');
  styled(rows[5].text, 'literal', 'code');
  styled('1) ordered', '1)', 'list');
  styled('- [x] checked', '[x]', 'checkbox-done');
  assert.equal(faceOf('[x]ordinary'), null);
  styled('Name | Value', 'Value', 'table');
  styled(':--- | ---:', ':--- | ---:', 'table-delimiter');
  styled('plain | **bold cell**', 'bold cell', 'bold');
  const body = String.raw`escaped \| pipe | [cell](https://example.test)`;
  styled(body, 'escaped \\| pipe', 'table');
  styled(body, 'cell', 'link', ed.Ed.renderBuffer(b, { from: posOf(body), active: false, runs: true }));
  styled('| `x | y` | ~~strike~~ |', 'x | y', 'code');
  styled('| `x | y` | ~~strike~~ |', 'strike', 'strike');
  assert.equal(faceOf('not | a table', 4), null);
});

test('Markdown applies deeply nested emphasis in one sweep', async () => {
  const count = 100_001, run = '*'.repeat(count);
  const b = await page(`${run}x${run}\n`);
  ev('(markdown-reset-stats)');
  assert.equal(MK.faceAt(b, count), 'markdown-bold-italic');
  const work = stats();
  assert.ok(work['emphasis-paint'] > count && work['emphasis-paint'] <= 2 * count + 1, 'one face sweep of the paired region');
  assert.ok(work['emphasis-lookups'] <= 6 * Math.ceil(count / 2), 'constant opener work for each consumed pair');
});

test('Markdown skips mismatched and rule-of-three opener buckets without scanning the stack', async () => {
  const count = 5_000, text = '*p '.repeat(count) + 'q_ '.repeat(count) + 'a**b '.repeat(count) + 'end*';
  const b = await page(text);
  ev('(markdown-reset-stats)');
  assert.equal(MK.faceAt(b, text.indexOf('q_')), 'markdown-italic');
  const lookups = stats()['emphasis-lookups'];
  assert.ok(lookups >= 6 * 2 * count && lookups <= 6 * (2 * count + 1), 'constant opener work for each closer');
  assert.equal(faceOf('*p', 1), null, 'the closer uses the latest of the remaining eligible openers');
  assert.equal(faceOf('a**b', 3), 'markdown-bold-italic', 'a size-two closer skips size-one dual matches');
});

test('a new Markdown viewport reuses table context until the buffer changes', async () => {
  const header = 'left | right', rows = Array.from({ length: 1_250 }, (_, i) => `row ${i} | data ${i}`);
  const b = await page([header, '--- | ---', ...rows].join('\n'));
  const tableFace = (i: number) => MK.faceAt(b, posOf(rows[i]));
  ev('(markdown-reset-stats)');
  assert.equal(tableFace(1_200), 'markdown-table');
  assert.ok(stats()['table-rows'] >= 1_200);
  ev('(markdown-reset-stats)');
  for (let i = 1_190; i <= 1_210; i++) assert.equal(tableFace(i), 'markdown-table');
  assert.equal(stats()['table-rows'], 10, 'only newly encountered rows are read');
  ed.Ed.replaceText(b, 0, header.length, 'left - right');
  assert.equal(tableFace(1_210), '', 'changing the header invalidates context for the old version');
});

test('Markdown image faces cover balanced and angle destinations but not literal examples', async () => {
  const balanced = '![plot](plot(1(nested)).png)', angle = '![angle](<some) file.png> "a (title)")';
  const escaped = String.raw`\![escaped](escaped.png)`, code = '`![span](code.png)`';
  const bad = '![broken](unbalanced(1.png)', fenced = '![fenced](block.png)';
  const recovered = '![recovered](valid.png)', repeated = '![bad]('.repeat(2_000) + recovered;
  await page([`# ${balanced} ${angle} ###`, `${escaped} ${code} ${bad}`, '````md', '```', fenced, '````', repeated].join('\n'));
  for (const token of [balanced, angle]) {
    assert.equal(faceOf(token), 'markdown-image');
    assert.equal(faceOf(token, token.length - 1), 'markdown-image');
  }
  assert.equal(faceOf(escaped, 1), null);
  assert.equal(faceOf(code, 1), 'markdown-code');
  assert.equal(faceOf(bad), null);
  assert.equal(faceOf(fenced), 'markdown-code-block');
  assert.equal(faceOf(recovered), 'markdown-image', 'unterminated candidates do not swallow a later valid image');
});

test('Markdown follows only link tokens, leaving punctuation, escaped text and code literal', async () => {
  await page([
    'A [read `this`](notes.md), https://example.test/path.',
    String.raw`\[escaped](notes.md) and \[[wiki]] and \((ref))`,
    '`[inline code](notes.md)`', '~~~', '[code block](notes.md)', '~~~', '',
  ].join('\n'));
  const at = (s: string, off = 0) => ev(`(markdown-link-at ${posOf(s, off) + 1})`);
  assert.deepEqual(at('this').slice(0, 2).map(String), ['inline', 'notes.md']);
  assert.deepEqual(at('https://').slice(0, 2).map(String), ['url', 'https://example.test/path']);
  for (const s of ['.\n', 'escaped', 'wiki', 'ref', 'inline code', 'code block']) assert.equal(at(s), false, s);
});

test('R10.2 wiki links and block references: faces, raw on the point\'s line, display text elsewhere', async () => {
  await page('# Other\n\n## Plan\n\nfirst para of the plan\n- item one ^blk1\n- item two\n', 'Other');
  const other = ed.E.current;
  await page('# Page\n\nSee [[Other]] and [[Other|the label]] here.\n((Other › Plan ¶1)) is shown\nAnd ((Other#blk1)) and ((^blk1)) and ((Nowhere › Here))\n', 'Page');
  assert.equal(faceOf('[[Other]]'), 'markdown-markup');
  assert.equal(faceOf('Other]] and'), 'markdown-wiki-link');
  assert.equal(faceOf('|the label'), 'markdown-markup');
  assert.equal(faceOf('the label]]'), 'markdown-wiki-link');
  assert.equal(faceOf(' here.'), null);
  // Point is on line 1: every reference on another line is shown as its text.
  assert.equal(faceOf('((Other › Plan ¶1))'), 'markdown-block-ref-display');
  assert.equal(ev('(markdown-resolve-ref "Other › Plan ¶1")'), 'first para of the plan');
  assert.equal(ev('(markdown-resolve-ref "Other › Plan")'), 'Plan');
  assert.equal(ev('(markdown-resolve-ref "Other#blk1")'), 'item one ^blk1');
  assert.equal(ev('(markdown-resolve-ref "^blk1")'), 'item one ^blk1');
  assert.equal(ev('(markdown-resolve-ref "Other")'), 'Other');
  assert.equal(ev('(markdown-resolve-ref "Nowhere › Here")'), false);
  const ov = (globalThis as Globals).L.arr(ev('(markdown-ref-overlays)'));
  assert.equal(ov.length, 4);
  assert.deepEqual(ov.map((v: Edwin) => v[2]), ['first para of the plan', 'item one ^blk1', 'item one ^blk1', 'Nowhere › Here · not found']);
  assert.equal(ed.text().slice(ov[0][0] - 1, ov[0][1] - 1), '((Other › Plan ¶1))');
  // On the point's line the reference is raw text, and no overlay covers it.
  ev(`(goto-char ${posOf('((Other › Plan ¶1))') + 3})`);
  assert.equal(faceOf('((Other › Plan ¶1))'), 'markdown-block-ref');
  assert.equal((globalThis as Globals).L.arr(ev('(markdown-ref-overlays)')).length, 3);
  // The resolution follows edits of the other page.
  const save = ed.E.current;
  ed.Ed.setWindowBuffer(other); ed.E.current = other;
  ev('(goto-char (point-max)) (insert "- item three ^blk1\\n")');
  ed.Ed.setWindowBuffer(save); ed.E.current = save;
  assert.equal(ev('(markdown-resolve-ref "Other#blk1")'), 'item one ^blk1');
  ed.Ed.setWindowBuffer(other); ed.E.current = other;
  ev(`(goto-char 1) (search-forward "item one ^blk1") (replace-match "item one")`);
  ed.Ed.setWindowBuffer(save); ed.E.current = save;
  assert.equal(ev('(markdown-resolve-ref "Other#blk1")'), 'item three ^blk1');
  // Pages that are not open resolve through resolve-ref-function (the frame runtime binds it).
  ev('(set! resolve-ref-function (lambda (a) (and (equal? a "Nowhere › Here") "from the index")))');
  assert.equal(ev('(markdown-resolve-ref "Nowhere › Here")'), 'from the index');
  ev('(set! resolve-ref-function #f)');
  // The link at point.
  ev(`(goto-char ${posOf('Other|the label') + 1})`);
  const lk = ev('(markdown-link-at)');
  assert.equal(lk[0].name, 'wiki'); assert.equal(lk[1], 'Other');
  ev(`(goto-char ${posOf('((Other#blk1))') + 4})`);
  assert.equal(ev('(markdown-link-at)')[0].name, 'ref');
  ev(`(goto-char ${posOf('here.') + 1})`);
  assert.equal(ev('(markdown-link-at)'), false);
});

test('wiki-follow: RET on a link calls wiki-follow-function; the default switches to an open page; a reference jumps to its block', async () => {
  ev('(define wiki-follow-log \'())');
  ev('(set! wiki-follow-function (lambda (t) (set! wiki-follow-log (cons t wiki-follow-log))))');
  await page('# Follow\n\nGo to [[Other|the other page]] now.\nThen ((Other › Plan ¶1)) here.\nplain line\n', 'Follow');
  ev(`(goto-char ${posOf('the other page') + 1})`);
  await ed.keys('RET');
  assert.deepEqual((globalThis as Globals).L.arr(ev('wiki-follow-log')), ['Other']);
  assert.equal(ed.E.current.name, 'Follow.md');
  // RET elsewhere is Vim's RET: the next line.
  ev(`(goto-char ${posOf('Then') + 1})`);
  await ed.keys('RET');
  assert.equal(line(), 'plain line');
  // A reference jumps into the other page, at the block.
  ev(`(goto-char ${posOf('((Other › Plan ¶1))') + 3})`);
  await ed.keys('RET');
  assert.equal(ed.E.current.name, 'Other.md');
  assert.equal(line(), 'first para of the plan');
  // The default follower switches to an open page of that name.
  ev('(set! wiki-follow-function #f)');
  await ed.type(':b Follow.md\n');
  ev(`(goto-char ${posOf('the other page') + 1})`);
  await ed.keys('RET');
  assert.equal(ed.E.current.name, 'Other.md');
  await ed.type(':b Follow.md\n');
  ev('(goto-char 1) (insert "[[Nobody]] ") (goto-char 3)');
  await ed.keys('RET');
  assert.equal(ed.E.current.name, 'Follow.md');
  assert.match(ed.Ed.getBuffer('*Messages*').text, /No page opener for \[\[Nobody\]\]/);
});

test('markdown-outline-enter: RET in Insert state makes a sibling bullet, counts numbers, keeps [ ], outdents or ends an empty item', async () => {
  await page();
  await ed.type('i- one\n'); assert.equal(ed.text(), '- one\n- ');
  await ed.type('two\n\n'); assert.equal(ed.text(), '- one\n- two\n');
  await ed.type('1. a\nb\n'); assert.equal(ed.text(), '- one\n- two\n1. a\n2. b\n3. ');
  await ed.type('\n'); assert.equal(ed.text(), '- one\n- two\n1. a\n2. b\n');
  await ed.type('- [ ] task\n'); assert.equal(ed.text(), '- one\n- two\n1. a\n2. b\n- [ ] task\n- [ ] ');
  await ed.type('\n'); assert.equal(ed.text(), '- one\n- two\n1. a\n2. b\n- [ ] task\n');
  await ed.type('  - nested\n'); assert.equal(ed.text(), '- one\n- two\n1. a\n2. b\n- [ ] task\n  - nested\n  - ');
  await ed.type('\n'); assert.equal(ed.text(), '- one\n- two\n1. a\n2. b\n- [ ] task\n  - nested\n- ');
  // The ended item's line is emptied and typing goes on there, as in app.js.
  await ed.type('\nplain text\nmore'); assert.equal(ed.text(), '- one\n- two\n1. a\n2. b\n- [ ] task\n  - nested\nplain text\nmore');
  await ed.keys('ESC');
  // Enter in the middle of an item splits it into two items.
  await page('- alpha beta\n');
  ev('(goto-char 9)'); await ed.type('i\n'); await ed.keys('ESC');
  assert.equal(ed.text(), '- alpha \n- beta\n');   // the first half keeps its trailing space, as app.js leaves it
  await page('7) parenthesized');
  await ed.type('A\n'); await ed.keys('ESC');
  assert.equal(ed.text(), '7) parenthesized\n8) ');
  // Emacs state has the same RET.
  await page('- x\n');
  await ed.keys('C-z'); assert.equal(EC.stateOf(ed.E.current), 'emacs');
  ev('(goto-char 4)'); await ed.keys('RET');
  assert.equal(ed.text(), '- x\n- \n');
  await ed.keys('RET'); assert.equal(ed.text(), '- x\n\n');
  await ed.keys('C-z');
});

test('markdown-demote and markdown-promote: TAB and S-TAB indent list items by two, in Insert, Visual and Normal state', async () => {
  await page('- one\n- two\n- three\nparagraph\n');
  await ed.type('A'); await ed.keys('TAB'); assert.equal(ed.text(), '  - one\n- two\n- three\nparagraph\n');
  await ed.keys('TAB'); assert.equal(ed.text(), '    - one\n- two\n- three\nparagraph\n');
  await ed.keys('S-TAB'); assert.equal(ed.text(), '  - one\n- two\n- three\nparagraph\n');
  await ed.keys('S-TAB'); await ed.keys('S-TAB'); assert.equal(ed.text(), '- one\n- two\n- three\nparagraph\n');
  await ed.keys('ESC');
  await ed.type('jVj'); await ed.keys('TAB'); assert.equal(ed.text(), '- one\n  - two\n  - three\nparagraph\n');
  assert.equal(EC.stateOf(ed.E.current), 'normal');
  await ed.type('Vj'); await ed.keys('S-TAB'); assert.equal(ed.text(), '- one\n- two\n- three\nparagraph\n');
  // Normal state TAB on a list item indents it too (headings fold instead, below).
  await ed.type('gg'); await ed.keys('TAB'); assert.equal(ed.text(), '  - one\n- two\n- three\nparagraph\n');
  await ed.keys('S-TAB'); assert.equal(ed.text(), '  - one\n- two\n- three\nparagraph\n');   // S-TAB in Normal state cycles the outline
  await ed.type('A'); await ed.keys('S-TAB'); assert.equal(ed.text(), '- one\n- two\n- three\nparagraph\n');
  await ed.keys('ESC');
  ev(`(goto-char ${posOf('paragraph') + 1})`);
  assert.equal(ev('(%markdown-shift-lines 1)'), false);  // not a list item: the paragraph line
  ev('(goto-char (point-max))');
  assert.equal(ev('(%markdown-shift-lines 1)'), false);
});

test('markdown-todo-cycle: C-c C-t and S-<right>/S-<left> step TODO, NEXT, WAITING, DONE; aliases join their column', async () => {
  await page('- TODO write\n- plain item\n- DOING now\n# HOLD heading\nSOMEDAY text\n');
  await ed.keys('C-c C-t'); assert.equal(line(), '- NEXT write');
  await ed.keys('S-<right>'); assert.equal(line(), '- WAITING write');
  await ed.keys('S-<right>'); assert.equal(line(), '- DONE write');
  await ed.keys('S-<right>'); assert.equal(line(), '- TODO write');
  await ed.keys('S-<left>'); assert.equal(line(), '- DONE write');
  assert.match(ed.Ed.getBuffer('*Messages*').text, /TODO state: DONE/);
  await ed.type('j'); await ed.keys('C-c C-t'); assert.equal(line(), '- TODO plain item');
  await ed.keys('S-<left>'); await ed.keys('S-<left>'); assert.equal(line(), '- WAITING plain item');
  await ed.type('j'); await ed.keys('C-c C-t'); assert.equal(line(), '- WAITING now');
  await ed.type('j'); await ed.keys('C-c C-t'); assert.equal(line(), '# DONE heading');
  await ed.type('j'); await ed.keys('C-c C-t'); assert.equal(line(), 'NEXT text');
  ev('(goto-char (point-max))'); assert.throws(() => ev('(%markdown-todo-cycle #f)'), /Not on a task line/);
  ev('(define todo-hook-ran 0) (add-hook! \'markdown-after-todo-state-change-hook (lambda () (set! todo-hook-ran (+ todo-hook-ran 1))))');
  await ed.type('gg'); await ed.keys('C-c C-t');
  assert.equal(ev('todo-hook-ran'), 1);
});

test('R10.3 folding by heading: TAB on a heading folds, S-TAB cycles the buffer, zc zo za fold', async () => {
  await page('# One\n\nbody one\n\n## Two\n\nbody two\n\n# Three\n\nbody three\n');
  const b = ed.E.current;
  await ed.keys('TAB');
  assert.equal(ed.Ed.getBufferFolds(b).length, 1, 'folded');
  assert.equal(ev(`(fold-hidden-p ${posOf('body one') + 1})`), true);
  assert.equal(ev(`(fold-hidden-p ${posOf('body three') + 1})`), false);
  await ed.keys('TAB');   // children
  assert.equal(ev(`(fold-hidden-p ${posOf('body one') + 1})`), false);
  assert.equal(ev(`(fold-hidden-p ${posOf('body two') + 1})`), true);
  await ed.keys('TAB');   // subtree
  assert.deepEqual(ed.Ed.getBufferFolds(b), []);
  await ed.keys('S-TAB'); // overview
  assert.equal(ed.Ed.getBufferFolds(b).length, 2);
  assert.equal(ev(`(fold-hidden-p ${posOf('body three') + 1})`), true);
  await ed.keys('S-TAB'); // contents
  assert.equal(ev(`(fold-hidden-p ${posOf('## Two') + 1})`), false);
  assert.equal(ev(`(fold-hidden-p ${posOf('body two') + 1})`), true);
  await ed.keys('S-TAB'); // show all
  assert.deepEqual(ed.Ed.getBufferFolds(b), []);
  await ed.type('zc'); assert.equal(ev(`(fold-hidden-p ${posOf('body one') + 1})`), true);
  await ed.type('zo'); assert.equal(ev(`(fold-hidden-p ${posOf('body one') + 1})`), false);
  await ed.type('za'); assert.equal(ev(`(fold-hidden-p ${posOf('body one') + 1})`), true);
  await ed.type('za'); assert.equal(ev(`(fold-hidden-p ${posOf('body one') + 1})`), false);
  // Folded lines are skipped by the lexer: the shown segment has no classes for hidden text.
  await ed.type('zc');
  const faces = MK.facesOf(b, 0, b.rope.length);
  assert.equal(faces[posOf('body one')], '');
});

test('Markdown toggles the owner’s exact range, not its enclosing headline, alongside ordinary folds', async () => {
  const b = await page('# Native\nbody\n# Next\ntool call\noutput\ntrailer\n# End\n');
  const { Ed } = ed, folds = () => Ed.getBufferFolds(b);
  const native = { s: posOf('\nbody'), e: posOf('\n# Next') }, owner = { s: posOf('\noutput'), e: posOf('\ntrailer') };
  await ed.type('zc'); assert.deepEqual(folds(), [native]);
  Ed.setBufferFolds(b, [owner]);
  assert.deepEqual(folds(), [owner], 'installation replaces even mode-created folds');

  b.pt = posOf('tool call', 3);
  await ed.type('za'); assert.deepEqual(folds(), []);
  await ed.type('za'); assert.deepEqual(folds(), [owner]);
  await ed.keys('TAB'); assert.deepEqual(folds(), []);
  await ed.keys('TAB'); assert.deepEqual(folds(), [owner]);
  b.pt = posOf('output', 1);
  await ed.type('zo'); assert.deepEqual(folds(), []);
  await ed.type('zc'); assert.deepEqual(folds(), [owner]);

  b.pt = 0;
  await ed.type('zc'); assert.deepEqual(folds(), [native, owner]);
  await ed.type(':%s/End/Done/\n');
  assert.match(ed.text(), /# Done/);
  assert.deepEqual(folds(), [native], 'substitution preserves untouched Markdown folds but not owner folds');
});

test('Markdown fold-all closes owner targets and only disjoint outline folds', async () => {
  const b = await page('tool\nresult\n\n# Native\nbody\n# Shared\npartial\nrest\n# End\n');
  const preamble = { s: posOf('\nresult'), e: posOf('\n\n# Native') };
  const native = { s: posOf('\nbody'), e: posOf('\n# Shared') };
  const shorter = { s: posOf('\npartial'), e: posOf('\nrest') };
  ed.Ed.setBufferFolds(b, [preamble, shorter]);
  await ed.type('zM');
  assert.deepEqual(ed.Ed.getBufferFolds(b), [preamble, native, shorter]);
  await ed.type('zR');
  assert.deepEqual(ed.Ed.getBufferFolds(b), []);
  await ed.type('zm');
  assert.deepEqual(ed.Ed.getBufferFolds(b), [preamble, native, shorter], 'also restores opened owner targets');
  await ed.keys('S-TAB'); await ed.keys('S-TAB'); // overview, then contents
  assert.deepEqual(ed.Ed.getBufferFolds(b), [preamble, native, shorter]);
});

test('Markdown za distinguishes an owner target from a longer closed fold on the same heading', async () => {
  const b = await page('# Shared\npartial\nrest\n# End\n');
  const owner = { s: posOf('\npartial'), e: posOf('\nrest') };
  ed.Ed.setBufferFolds(b, [owner]);
  b.pt = posOf('rest'); // Outside the owner target: zc closes the outline subtree.
  await ed.type('zc');
  assert.deepEqual(ed.Ed.getBufferFolds(b), [{ s: owner.s, e: posOf('\n# End') }]);
  await ed.type('za'); // zc moved point to the shared heading.
  assert.deepEqual(ed.Ed.getBufferFolds(b), [owner]);
  await ed.type('za');
  assert.deepEqual(ed.Ed.getBufferFolds(b), []);
});

for (const key of ['zo', 'zO']) test(`Markdown ${key} opens a native subtree over a shorter owner target`, async () => {
  const b = await page('# H\nshort\nrest\n## Child\ninside\n# End\n');
  const owner = { s: posOf('\nshort'), e: posOf('\nrest') };
  ed.Ed.setBufferFolds(b, [owner]);
  b.pt = posOf('rest');
  await ed.type('zc');
  assert.equal(b.pt, 0);
  const end = posOf('\n# End');
  assert.deepEqual(ed.Ed.getBufferFolds(b), [{ s: owner.s, e: end }]);
  await ed.type(key);
  assert.deepEqual(ed.Ed.getBufferFolds(b), key === 'zo' ? [{ s: posOf('\ninside'), e: end }] : []);
});

for (const key of ['zo', 'zO']) test(`Markdown ${key} opens the current native heading inside an open owner target`, async () => {
  const b = await page('# P\nhandle\n## C\nshort\nrest\n### G\ninner\n# Q\n');
  const owner = { s: posOf('\n## C'), e: posOf('\nrest') }, end = posOf('\n# Q');
  ed.Ed.setBufferFolds(b, [owner]);
  b.pt = posOf('rest');
  await ed.type('zc');
  assert.equal(b.pt, posOf('## C'));
  assert.deepEqual(ed.Ed.getBufferFolds(b), [{ s: posOf('\nshort'), e: end }]);
  await ed.type(key);
  assert.deepEqual(ed.Ed.getBufferFolds(b), key === 'zo' ? [{ s: posOf('\ninner'), e: end }] : []);
});

test('Markdown zo opens a native child with the same bounds as an owner target one level at a time', async () => {
  const b = await page('# P\npreface\n## C\nshort\n### G\ninner\n# Q\n');
  const child = { s: posOf('\nshort'), e: posOf('\n# Q') };
  ed.Ed.setBufferFolds(b, [child]);
  await ed.type('zczo'); // Opening P creates a native fold for C, superseding the owner fold.
  assert.deepEqual(ed.Ed.getBufferFolds(b), [child]);
  b.pt = posOf('## C');
  await ed.type('zo');
  assert.deepEqual(ed.Ed.getBufferFolds(b), [{ s: posOf('\ninner'), e: child.e }]);
});

test('native zO on an open subtree replaces the fold list and advances its version', async () => {
  const b = await page('# Open\none\n# Closed\ntwo\n# End\n');
  b.pt = posOf('# Closed');
  await ed.type('zc');
  const before = b.folds, version = b._foldVer;
  b.pt = 0;
  await ed.type('zO');
  assert.deepEqual(ed.Ed.getBufferFolds(b), [{ s: posOf('\ntwo'), e: posOf('\n# End') }]);
  assert.equal(b._foldVer, version + 1);
  assert.notEqual(b.folds, before);
});

test('plain major-mode za takes precedence; an owner-only fallback toggles supplied targets', async () => {
  const b = await page('tool\nresult\nrest');
  ev(`(define-derived-mode fold-key-test-mode text-mode "Fold keys" "Plain text with a local za.")
      (define fold-key-count 0)
      (define-command (count-fold-key) (interactive) (set! fold-key-count (+ 1 fold-key-count)))
      (define-key fold-key-test-mode-map "z a" 'count-fold-key)
      (fold-key-test-mode)`);
  await ed.type('za');
  assert.equal(ev('fold-key-count'), 1, 'without supplied folds the major-mode command is not shadowed');
  const owner = { s: posOf('\nresult'), e: posOf('\nrest') };
  ed.Ed.setBufferFolds(b, [owner]);
  await ed.type('za');
  assert.equal(ev('fold-key-count'), 2, 'even with an owner target an explicit binding wins');
  ev(`(define-key fold-key-test-mode-map "z a" #f)`);
  await ed.type('za');
  assert.deepEqual(ed.Ed.getBufferFolds(b), []);
  await ed.type('za');
  assert.deepEqual(ed.Ed.getBufferFolds(b), [owner]);
  ed.Ed.setBufferFolds(b, []);
  assert.equal(ev('(key-binding "z a")'), false, 'no fallback without supplied targets');
});

test('R10.4 motions: ]] and [[ move by heading, gj and gk by visual line', async () => {
  await page('# One\nline a\nline b\n## Two\nline c\n# Three\n');
  await ed.type(']]'); assert.equal(line(), '## Two');
  await ed.type(']]'); assert.equal(line(), '# Three');
  await ed.type('[['); assert.equal(line(), '## Two');
  await ed.type('[['); assert.equal(line(), '# One');
  await ed.type('gj'); assert.equal(line(), 'line a');
  await ed.type('gj'); assert.equal(line(), 'line b');
  await ed.type('gk'); assert.equal(line(), 'line a');
});

test('R10.2 one task keyword table: notes-syntax.scm drives Markdown highlighting', async () => {
  assert.deepEqual((globalThis as Globals).L.arr(ev('notes-task-keywords')), ['TODO', 'NEXT', 'WAITING', 'HOLD', 'SOMEDAY', 'DONE', 'CANCELLED', 'DOING', 'NOW', 'LATER']);
  assert.deepEqual((globalThis as Globals).L.arr(ev('notes-done-keywords')), ['DONE', 'CANCELLED']);
  assert.equal(ev('(notes-task-keyword-base "DOING")'), 'NEXT');
  const saved = ev('notes-task-keyword-table');
  try {
    ev('(notes-set-task-keywords! \'(("TODO" #f #f) ("BLOCKED" #f #f) ("DONE" #t #f) ("SHIPPED" #t #f) ("NOW" #f "TODO")))');
    assert.deepEqual((globalThis as Globals).L.arr(ev('notes-task-keywords')), ['TODO', 'BLOCKED', 'DONE', 'SHIPPED', 'NOW']);
    assert.deepEqual((globalThis as Globals).L.arr(ev('notes-done-keywords')), ['DONE', 'SHIPPED']);
    // Markdown reads the new set at once.
    await page('- BLOCKED by x\n- SHIPPED done\n- WAITING gone\n');
    assert.equal(faceOf('BLOCKED'), 'markdown-task-other');
    assert.equal(faceOf('SHIPPED'), 'markdown-task-other-done');
    assert.equal(faceOf('done'), 'markdown-task-done-text');
    assert.equal(faceOf('WAITING'), null);
  } finally {
    (globalThis as Globals).L.set('saved-task-table', saved);
    ev('(notes-set-task-keywords! saved-task-table)');
  }
  assert.deepEqual((globalThis as Globals).L.arr(ev('notes-task-keywords')), ['TODO', 'NEXT', 'WAITING', 'HOLD', 'SOMEDAY', 'DONE', 'CANCELLED', 'DOING', 'NOW', 'LATER']);
  const g = Object.fromEntries((globalThis as Globals).L.arr(ev('(notes-grammar)')).map((p: Edwin) => [p.car.name, p.cdr]));
  assert.deepEqual((globalThis as Globals).L.arr(g['task-keywords']), ['TODO', 'NEXT', 'WAITING', 'HOLD', 'SOMEDAY', 'DONE', 'CANCELLED', 'DOING', 'NOW', 'LATER']);
  assert.equal(g['task-keyword-table'], undefined);   // the grammar keeps the index's keys; the table is notes-task-keyword-table
  assert.equal((globalThis as Globals).L.arr(ev('notes-task-keyword-table')).length, 10);
});

test('wiki-copy-ref puts ((Name › Heading ¶N "quote")) on the kill ring and the clipboard', async () => {
  await page('# Notes\n\n## Plan\n\nfirst para\n- item "one"\n- item two\n', 'Notes');
  ev(`(goto-char ${posOf('item two') + 1})`);
  assert.equal(ev('(markdown-page-name)'), 'Notes');
  await ed.keys('C-c C-w');
  assert.equal(ed.E.killRing[0], '((Notes › Plan ¶3 "item two"))');
  assert.equal(ed.host.clipboard, '((Notes › Plan ¶3 "item two"))');
  assert.equal(ev('(format-address (block-address "Notes" (buffer-string) (- (point) 1)))'), 'Notes › Plan ¶3 "item two"');
  // The copied reference resolves back to its line.
  assert.equal(ev('(markdown-resolve-ref "Notes › Plan ¶3 \\"item two\\"")'), 'item two');
  // A buffer-local page name wins over the file name (the board binds the card's name).
  ev('(setq-local page-name "The Board Card")');
  assert.equal(ev('(markdown-page-name)'), 'The Board Card');
  assert.equal(ev('(markdown-block-ref-at-point)'), '((The Board Card › Plan ¶3 "item two"))');
  ev('(setq-local page-name #f)');
  assert.equal(ev('(markdown-page-name)'), 'Notes');
});

test('Return after a word that begins another one makes a new line, and takes a proposal only when you moved to it', async () => {
  ev('(set! corfu-auto #t)');
  try {
    await page();
    await ed.type('iTwo turnings');
    await ed.keys('RET'); await ed.type('and one turn');
    assert.equal(ed.E.corfu.cands[0].text, 'turnings', 'the popup is there');
    await ed.keys('RET'); await ed.type('x');
    assert.equal(ed.text(), 'Two turnings\nand one turn\nx');
    await ed.type(' turn'); await ed.keys('TAB');
    assert.equal(ed.text(), 'Two turnings\nand one turn\nx turnings');
    await ed.type(' tur');
    const second = ed.E.corfu.cands[1].text;
    await ed.keys('C-n RET');
    assert.equal(ed.text(), `Two turnings\nand one turn\nx turnings ${second}`);
    await ed.keys('ESC');
  } finally { ev('(set! corfu-auto #f)'); }
});

test('wiki-capf: candidates from wiki-candidates and the open pages after [[, closed with ]], also by itself while typing', async () => {
  ev('(set! wiki-candidates \'("Alpha" "Alps" "Beta"))');
  ev('(set! corfu-auto #t) (set! electric-pair-enabled #f)');
  await page();
  await ed.type('iSee [[Al');
  assert.ok(ed.E.corfu && ed.E.corfu.wiki, 'the popup opened by itself after [[Al');
  assert.deepEqual(ed.E.corfu.cands.map((c: Edwin) => c.text), ['Alpha]]', 'Alps]]']);
  await ed.keys('RET');
  assert.equal(ed.text(), 'See [[Alpha]]');
  assert.equal(ed.E.corfu, null);
  // With electric pairs (the default) the brackets are already closed, so the name alone is inserted.
  ev('(set! electric-pair-enabled #t)');
  await ed.type(' and [[');
  assert.equal(ed.text(), 'See [[Alpha]] and [[]]');
  assert.ok(ed.E.corfu && ed.E.corfu.wiki);
  assert.ok(ed.E.corfu.cands.some((c: Edwin) => c.text === 'Notes' && c.ann === 'page'), 'open pages are offered');
  await ed.type('be'); assert.deepEqual(ed.E.corfu.cands.map((c: Edwin) => c.text), ['Beta']);
  await ed.keys('TAB'); assert.equal(ed.text(), 'See [[Alpha]] and [[Beta]]');
  // The command itself, with the automatic popup off.
  ev('(set! corfu-auto #f)');
  await ed.keys('<right>'); await ed.keys('<right>');
  await ed.type(' [[alp'); assert.equal(ed.E.corfu, null);
  ev('(wiki-capf)');
  assert.deepEqual(ed.E.corfu.cands.map((c: Edwin) => c.text), ['Alpha', 'Alps']);
  await ed.keys('RET'); assert.equal(ed.text(), 'See [[Alpha]] and [[Beta]] [[Alpha]]');
  await ed.keys('ESC');
  ev('(goto-char 1)');
  assert.throws(() => ev('(wiki-capf)'), /No \[\[link to complete/);
  ev('(set! wiki-candidates \'()) (set! corfu-auto #f)');
});

test('wiki-capf: a host adds names through the linkNames hook (the board\'s cards and folders), once each', async () => {
  const H = (globalThis as Globals).Ed.hooks;
  H.linkNames = () => [{ name: 'Board Card', ann: 'shell' }, { name: 'Bookmarks', ann: 'folder' }, { name: 'Notes', ann: 'shell' }];
  try {
    await page();
    await ed.type('i[[Bo'); ev('(wiki-capf)');
    assert.deepEqual(ed.E.corfu.cands.map((c: Edwin) => [c.text, c.ann]), [['Board Card', 'shell'], ['Bookmarks', 'folder']]);
    await ed.keys('ESC'); await ed.type('a [[No'); ev('(wiki-capf)');
    assert.deepEqual(ed.E.corfu.cands.map((c: Edwin) => c.ann), ['page'], 'an open page keeps its own annotation');
    await ed.keys('ESC');
  } finally { H.linkNames = null; }
});

test('journal-today opens notes-directory/journal/YYYY-MM-DD.md', async () => {
  const today = ev('(journal-day-string)');
  assert.match(today, /^\d{4}-\d{2}-\d{2}$/);
  const d = new Date(); assert.equal(today, `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
  assert.equal(ev('(journal-day-string 0)'), new Date(0).getFullYear() + '-01-01');
  assert.equal(ev('(journal-file-name "2026-10-14")'), 'journal/2026-10-14.md');
  ev('(set! notes-directory "/home/u/roam")');
  assert.equal(ev('(journal-file-name "2026-10-14")'), '/home/u/roam/journal/2026-10-14.md');
  ev('(set! notes-directory "/home/u/roam/")');
  assert.equal(ev('(journal-file-name "2026-10-14")'), '/home/u/roam/journal/2026-10-14.md');
  ev('(set! notes-directory "")');
  await ed.keys('C-c C-j');
  assert.equal(ed.E.current.file, `journal/${today}.md`);
  assert.equal(ed.E.current.mode, 'markdown-mode');
  assert.equal(ed.text(), '');
});

test('imenu lists the headings (not those inside fences); consult-imenu uses them in Markdown buffers', async () => {
  await page('# One\ntext\n## Two\n```\n# not this\n```\n### Three\n');
  const items = (globalThis as Globals).L.arr(ev('(markdown-imenu-items)')).map((p: Edwin) => [p.car, p.cdr.car.name, p.cdr.cdr]);
  assert.deepEqual(items, [['One', 'heading', 1], ['  Two', 'heading', 12], ['    Three', 'heading', 38]]);
  assert.ok(ed.L.isCommand(ed.L.intern('consult-imenu')));
  await ed.keys('M-g i');            // consult-imenu (SPC i in Normal state); the prompt lists the headings
  assert.ok(ed.E.mini, 'the heading prompt is open');
  await ed.type('Three\n');
  assert.equal(ed.E.mini, null);
  assert.equal(line(), '### Three');
});

test('unlinked mentions in a frame without an index directs the user to standalone Edwin', async () => {
  const note = await page('# Target\n');
  await ed.keys('C-c C-u');
  assert.equal(ed.E.echo, 'This frame has no Markdown notes index. Open the note in standalone desktop Edwin to find unlinked mentions.');
  assert.equal(ed.E.current, note);
  assert.equal(ed.Ed.getBuffer('*Unlinked Mentions*'), null, 'no index is not an empty result');
});

test('an insertion at a closed subtree boundary stays visible and has Markdown faces', async () => {
  const b = await page('# H\n```text\nhidden\n```\n# Next\n');
  const fold = { s: posOf('\n```text'), e: posOf('\n# Next') };
  await ed.type('zc');
  assert.deepEqual(ed.Ed.getBufferFolds(b), [fold]);
  ed.Ed.replaceText(b, fold.e, fold.e, '\n**visible**');
  assert.deepEqual(ed.Ed.getBufferFolds(b), [fold]);
  assert.equal(faceOf('visible'), 'markdown-bold');
});

test('native and owner folds leave visible Markdown fence context unchanged', async () => {
  const b = await page('# H\n```text\nhidden\n```\n\n\n# Next\n~~~text\nshown code\n~~~\n');
  const owner = { s: posOf('\n~~~text'), e: posOf('\nshown code') };
  ed.Ed.setBufferFolds(b, [owner]);
  await ed.type('zc');
  assert.equal(ed.Ed.getBufferFolds(b).length, 2);
  const rows = ed.Ed.renderBuffer(b, { from: 0, runs: true });
  assert.deepEqual(rows.find((row: Edwin) => row.text === 'shown code').runs.map((run: Edwin) => run.cls), ['markdown-code-block']);
  assert.ok(rows.find((row: Edwin) => row.text === '# Next').runs.some((run: Edwin) => run.cls === 'markdown-heading-1'));
});


test('the shipped Markdown renderer keeps visible faces across a folded opener', async () => {
  const b = await page('# H\n```\ncode\n```\n# Next\n');
  ed.Ed.setBufferFolds(b, [{ s: 3, e: 7 }]);
  for (const from of [0, posOf('code')]) {
    const rows = ed.Ed.renderBuffer(b, { from, active: false, runs: true });
    const classes = (line: string) => rows.find((row: Edwin) => row.text === line).runs.map((run: Edwin) => run.cls);
    assert.deepEqual(classes('code'), ['markdown-code-block']);
    assert.deepEqual(classes('```'), ['markdown-fence']);
    assert.ok(classes('# Next').includes('markdown-heading-1'));
    assert.equal(rows.filter((row: Edwin) => row.text === '```').length, 1, 'only the closer is shown');
  }
});

test('matching fences agree with imenu and outline motion after scrolling and edits', async () => {
  const b = await page([
    '---', 'summary: |', '  ```', '---',
    '# First', '````js', '```', '# literal short', '~~~~', '# literal tilde', '````text', '# literal suffix',
    '`````', '## Second ###', '~~~sh', '```', '# literal tick', '~~~', '# Third', '',
  ].join('\n'));
  for (const s of ['# literal short', '# literal tilde', '````text', '# literal suffix', '# literal tick'])
    assert.equal(faceOf(s), 'markdown-code-block', s);
  assert.equal(faceOf('`````'), 'markdown-fence');
  assert.equal(faceOf('## Second', 3), 'markdown-heading-2');
  assert.equal(faceOf('# Third', 2), 'markdown-heading-1');
  const items = () => MK.imenuItems(b).map((x: Edwin) => x.name);
  assert.deepEqual(items(), ['First', '  Second', 'Third']);
  ev(`(goto-char ${posOf('# First') + 1})`);
  await ed.type(']]'); assert.equal(line(), '## Second ###');
  await ed.type(']]'); assert.equal(line(), '# Third');
  const start = posOf('# literal short'), shown = () => ed.Ed.renderBuffer(b, { from: start, active: false, runs: true })[0];
  assert.equal(shown().runs[0].cls, 'markdown-code-block');
  ev('(markdown-reset-stats)');
  const opener = posOf('````js');
  ed.Ed.replaceText(b, opener, opener + 1, '');
  assert.equal(faceOf('# literal short', 2), 'markdown-heading-1');
  assert.equal(faceOf('# Third'), 'markdown-code-block', 'the formerly literal long tilde line now opens a fence');
  assert.deepEqual(items(), ['First', 'literal short']);
  assert.equal(stats()['fence-scans'], 0);
});

test('R10.5 font-lock reuses the fence index and lexes only the shown lines after edits in a 10,000-line page', async () => {
  const lines = [];
  for (let i = 0; i < 10000; i++) {
    if (i % 50 === 0) lines.push(`# Section ${i / 50}`);
    else if (i % 97 === 1) lines.push('```js');
    else if (i % 97 === 6) lines.push('```');
    else lines.push(`- TODO item ${i} with **bold** text, [[Page ${i % 40}]] and ((Other › Plan ¶1)) key:: v${i} ^a${i}`);
  }
  const b = await page(lines.join('\n') + '\n', 'big');
  assert.ok(b.rope.length > 500000);
  // The first fences close before Section 3. Farther down, headings sometimes replace an opener or closer.
  const r0 = b.rope, mid = r0.indexOf('item 5001'); assert.ok(mid > 0);
  const from = Ed_bol(b, mid - 2000), to = Ed_eol(b, mid + 2000) + 1;
  ev('(markdown-reset-stats)');
  ev(`(goto-char ${mid + 1})`);
  await ed.type('A');   // Insert state at the end of the line of point
  // Key dispatch and rendering share one index; either can be its first reader.
  (globalThis as Globals).Ed.hooks.lexSeg(b, from, to, b.rope.slice(from, to));
  let st = stats(); assert.ok(st['fence-scans'] <= 1, 'warmup builds at most one index'); assert.ok(st.lexed <= to - from);
  ev('(markdown-reset-stats)');
  for (let i = 0; i < 50; i++) {
    await ed.type(i % 10 === 9 ? '`' : 'x');          // backticks too: the fence index must not be rebuilt
    const seg = b.rope.slice(from, to);
    const lx = (globalThis as Globals).Ed.hooks.lexSeg(b, from, to, seg);
    assert.equal(lx.cls.length, seg.length);
  }
  st = stats();
  assert.equal(st['fence-updates'], 50, 'each keystroke updates the existing fence index');
  assert.equal(st['fence-scans'], 0, 'the fence index was updated from the edits, never rebuilt');
  assert.equal(st['lex-calls'], 50);
  assert.equal(st.lexed, 50 * (to - from), 'only the shown segment is lexed per keystroke, not the buffer');
  assert.ok(st.lexed < b.rope.length, 'fifty keystrokes lexed less than one pass over the buffer');
  await ed.keys('ESC');
  // Check the incrementally updated index against a straight scan of this fixture's two delimiter
  // forms. If a heading replaced the closer, the next ```js line is literal, not a new delimiter.
  const fresh: number[] = [];
  let start = 0, inside = false;
  for (const text of b.text.split('\n')) {
    if (text === '```' || (!inside && text === '```js')) { fresh.push(start); inside = !inside; }
    start += text.length + 1;
  }
  assert.deepEqual(MK.fenceIndex(b), fresh);
  // An edit that opens a fence changes the context of the lines after it, from the changed line on.
  ev(`(goto-char ${b.rope.indexOf('# Section 3') + 1})`);
  await ed.type('O```'); await ed.keys('ESC');
  assert.equal(faceOf('# Section 3'), 'markdown-code-block');
  assert.equal(stats()['fence-scans'], 0);
  await ed.type('dd');
  assert.equal(faceOf('# Section 3', 2), 'markdown-heading-1');   // the # marker itself is markup
});
const Ed_bol = (b: Edwin, p: number) => (globalThis as Globals).Ed.bol(b.rope, p), Ed_eol = (b: Edwin, p: number) => (globalThis as Globals).Ed.eol(b.rope, p);
const stats = () => Object.fromEntries((globalThis as Globals).L.arr(ev('(markdown-stats)')).map((p: Edwin) => [p.car.name, p.cdr]));

test('C-c C-c on a Markdown block explains how to run it on a host without Babel', async () => {
  const b = await page('```scheme {#n}\n(+ 1 2)\n```\n');
  ev('(goto-char 15)');
  await ed.keys('C-c C-c');
  assert.equal(ed.E.echo, 'This frame cannot run Babel blocks. Open the note in standalone desktop Edwin to run them.');
  assert.equal(b.text, '```scheme {#n}\n(+ 1 2)\n```\n', 'nothing ran');
  const text = '# H\n```scheme name=n\n(+ 1 2)\n```\n\n- [ ] item\n';
  await page(text);
  for (const p of [text.indexOf('```scheme'), text.indexOf('(+ 1'), text.lastIndexOf('```')]) {
    ev(`(goto-char ${p + 2})`); ed.E.echo = '';
    await ed.keys('C-c C-c');
    assert.match(ed.E.echo, /Open the note in standalone desktop Edwin/);
  }
  ev(`(goto-char ${ed.text().indexOf('item') + 1})`);
  await ed.keys('C-c C-c');
  assert.match(ed.text(), /- \[x\] item/, 'after the block, C-c C-c toggles the checkbox');
});

test('fenced blocks fold from the body and reopen at their delimiter', async () => {
  const b = await page('# H\n~~~~scheme\n# literal\n~~~\n(+ 1 2)\n~~~~\nAfter');
  b.pt = posOf('(+ 1 2)'); await ed.type('zc');
  const rows = () => ed.Ed.renderBuffer(b, {from: 0, runs: true}).map((row: Edwin) => row.text);
  assert.deepEqual(rows(), ['# H', '~~~~scheme', 'After']);
  await ed.keys('TAB');
  assert.deepEqual(rows(), ['# H', '~~~~scheme', '# literal', '~~~', '(+ 1 2)', '~~~~', 'After']);
});

test('subtree narrowing restricts display and edits without truncating the file', async () => {
  const b = await page('# Before\nno\n# Keep\nyes\n## Child\nalso\n# After\nno\n');
  b.pt = posOf('# Keep'); await ed.keys('C-x n s');
  const visible = () => ed.Ed.renderBuffer(b, {from: 0, runs: true}).map((row: Edwin) => row.text);
  assert.deepEqual(visible(), ['# Keep', 'yes', '## Child', 'also']);
  assert.equal(ev('(point-min)'), posOf('# Keep') + 1);
  assert.equal(ev('(point-max)'), posOf('\n# After') + 1);
  ev('(goto-char 1)'); assert.equal(b.pt, posOf('# Keep'));
  assert.equal(ev('(buffer-string)'), '# Keep\nyes\n## Child\nalso');
  assert.equal(ev('(search-forward "After" #f #t)'), false);
  await ed.type('/After\n'); assert.match(ed.E.echo, /Pattern not found/);
  assert.throws(() => ed.Ed.replaceText(b, 0, 1, 'oops'), /Outside the narrowed buffer/);
  b.pt = posOf('also') + 4; ev('(insert "!")');
  assert.deepEqual(visible(), ['# Keep', 'yes', '## Child', 'also!']);
  await ed.keys('C-x n w');
  assert.equal(ed.text(), '# Before\nno\n# Keep\nyes\n## Child\nalso!\n# After\nno\n');
  assert.equal(visible()[0], '# Before');
});

test('checkbox keys count direct children and leave a fence literal', async () => {
  const b = await page('- Plan\n  - [ ] a\n    - [x] grandchild\n  - [x] b\n\n~~~text\n- [ ] code\n~~~');
  b.pt = posOf('] a') + 2; await ed.keys('C-c C-c');
  assert.match(ed.text(), /^- Plan \(2\/2\)\n  - \[x\] a/);
  await ed.keys('C-c C-x C-b');
  assert.match(ed.text(), /^- Plan \(1\/2\)\n  - \[ \] a/);
  b.pt = posOf('code'); await ed.keys('C-c C-x C-b');
  assert.match(ed.text(), /- \[ \] code/);
});

test('Tab aligns a Markdown table without rewriting alignment markers or escaped pipes', async () => {
  const b = await page('Name | Count\n:---|---:\nA\\|B|2\nLong name|100\n');
  b.pt = posOf('100'); await ed.keys('TAB');
  const expected = '| Name      | Count |\n| :-------- | ----: |\n| A\\|B      |     2 |\n| Long name |   100 |\n';
  assert.equal(ed.text(), expected);
  await ed.keys('TAB'); assert.equal(ed.text(), expected);
});

test('an inserted link can be followed whatever its label and its file name hold', async () => {
  for (const name of ['Shot 1 2 (a).md', 'wide　blank.md', '100%.md', '5%-off.md', '100%ab (é)b.md']) {
    ed.Ed.Store.set('nested/' + name, 'found ' + name);
    await page('see \n', 'nested/from ' + name.length);
    ev(`(goto-char 5) (markdown-insert-link ${JSON.stringify(name)} "a [b] c\\\\d")`);
    const text = ed.text();
    ed.E.current.pt = 6; await ed.keys('C-c C-o');
    assert.equal(ed.text(), 'found ' + name, text);
  }
  await page('[by hand\\](100%.md)', 'nested/by-hand');
  ed.E.current.pt = 3; await ed.keys('C-c C-o');
  assert.equal(ed.text(), 'found 100%.md');
  await page('[by hand](100%ab%20(%c3%a9%29b.md)', 'nested/by-hand 2');
  ed.E.current.pt = 3; await ed.keys('C-c C-o');
  assert.equal(ed.text(), 'found 100%ab (é)b.md', 'the bytes beside a stray % are still decoded');
});

test('a link to a file chosen from the list opens that file, whatever its name looks like', async () => {
  for (const [name, other, link] of [['report%20final.md', 'report final.md', 'report%2520final.md'],
    ['plan#2.md', 'plan', 'plan%232.md'], ['100%25.md', '100%.md', '100%2525.md']]) {
    ed.Ed.Store.set(name, 'right'); ed.Ed.Store.set(other, 'wrong');
    await page('', 'from ' + name); ev('(evil-emacs-state)');
    await ed.keys('C-c C-l'); await ed.type(name + '\n'); await ed.type('\n');
    assert.equal(ed.text(), `[${name}](${link})`);
    ed.E.current.pt = 2; await ed.keys('C-c C-o');
    assert.equal(ed.text(), 'right', name);
  }
  await page('', 'from a URL'); ev('(evil-emacs-state)');
  await ed.keys('C-c C-l'); await ed.type('https://a.example/b%20c#d\n'); await ed.type('x\n');
  assert.equal(ed.text(), '[x](https://a.example/b%20c#d)', 'a typed URL stays as it is');
  ev('(evil-normal-state)');
});

const grammar = JSON.parse(readFileSync(new URL('./fixtures/notes/golden/grammar.json', import.meta.url), 'utf8'));
test('an escaped bracket before a link does not take the link from the line', async () => {
  for (const before of ['\\[note\\] see ', '`[a\\]` ', '\\[ x \\] ', '[C:\\dir\\](c.md) ']) {
    const text = before + '[b](two.md)';
    await page(text, 'nested/escaped ' + before.length);
    assert.equal(ev(`(vector-ref (or (markdown-link-at ${text.lastIndexOf('b') + 1}) #(#f #f)) 1)`), 'two.md', text);
    assert.deepEqual(parseFile('n.md', text, grammar).links.map(l => l.dst).slice(-1), ['two.md'], text);
  }
});

test('a long line of link openings is read once, not once for each of them', async () => {
  for (const [text, target] of [['[a](x[b](two.md)', 'two.md'], ['\\[a](two.md)', null]] as const) {
    await page(text, 'nested/openings of ' + target);
    assert.equal(ev(`(vector-ref (or (markdown-link-at ${text.lastIndexOf('](')}) #(#f #f)) 1)`) || null, target, text);
    assert.deepEqual(parseFile('n.md', text, grammar).links.map(l => l.dst), target ? [target] : [], text);
  }
  for (const opening of ['[a](', '[](', '\\[', '[a](x]', '<http:', 'http://a' + '.'.repeat(300000)]) {
    const text = opening.repeat(Math.ceil(300000 / opening.length)) + 'x', start = performance.now();
    MK.lexSeg(ed.E.current, 0, text.length, text); parseFile('n.md', text, grammar);
    const ms = performance.now() - start;
    assert.ok(ms < 1500, `${opening.slice(0, 10)}: ${ms} ms`);
  }
});

test('Markdown follows relative file links to explicit and slugged headings', async () => {
  ed.Ed.Store.set('nested/two.md', '# Another heading\n\n## An explicit heading {#here}\n\n[back](#another-heading)\n');
  const b = await page('# One\n\n[other](two.md#here)\n', 'nested/one');
  b.pt = posOf('other'); await ed.keys('C-c C-o');
  assert.equal(ed.E.current.file, 'nested/two.md'); assert.equal(line(), '## An explicit heading {#here}');
  ed.E.current.pt = posOf('[back]') + 1; await ed.keys('C-c C-o');
  assert.equal(line(), '# Another heading');
});
