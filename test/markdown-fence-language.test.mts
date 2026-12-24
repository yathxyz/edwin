// Run the same command paths in each evaluator: EDWIN_TEST_MODE=gen selects the generator image.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin, type Edwin } from './headless.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, L, keys, type, eval: ev } = await startEdwin({ mode, workers: false });
assert.equal(L.S.mode, mode);
ev('(set! corfu-auto #f) (set! indent-tabs-mode #f) (set! electric-pair-enabled #t)');

const before = '# Introduction\n\nProse with an unmatched double quote ".\n\n';
const after = '\n\n# Next heading\n\nProse below.\n';
const tick = '```';
let id = 0;
function note(text: string) {
  Ed.deleteOtherWindows(E.sel);
  const source = L.call('find-file', [`fence-language-${++id}.md`]);
  source.text = text;
  ev('(evil-normal-state)');
  return { source, main: E.sel };
}
function pos(b: Edwin, needle: string, off = 0) {
  const start = b.text.indexOf(needle);
  assert.notEqual(start, -1, needle);
  return start + off;
}
function place(b: Edwin, needle: string, off = 0) { b.pt = pos(b, needle, off); }
async function openExcerpt() {
  const source = E.current;
  await keys("C-c C-v '");
  assert.notEqual(E.current, source, E.echo);
  ev('(evil-normal-state)');
  return E.current;
}

type Surface = 'inline' | 'excerpt';
const indented = (lang: string, code: string[]) =>
  before + [`  ${tick}${lang}`, ...code.map(l => '  ' + l), `  ${tick}`].join('\n') + after;
async function fence(surface: Surface, lang: string, code: string[]) {
  const { source, main } = note(indented(lang, code));
  place(source, code[0]);
  const b = surface === 'excerpt' ? await openExcerpt() : source;
  return { b, source, main, check: (lines: string[]) => {
    assert.equal(source.text, indented(lang, lines));
    if (surface === 'excerpt') assert.equal(b.text, lines.join('\n'));
  } };
}

// Model the native host's offside capture for these tiny Python bodies. The editor still runs its real
// indent rules and every edit through the key path. Other tests exercise the grammar and edit protocol itself.
function pythonSyntax() {
  let next = 0;
  const lengths = new Map<number, number>();
  return {
    parse(grammar: string, text: string) {
      if (grammar !== 'python') return null;
      lengths.set(++next, text.length);
      return next;
    },
    edit(id: number, _at: number, del: number, ins: string) {
      lengths.set(id, lengths.get(id)! - del + ins.length);
    },
    query(id: number, kind: string) {
      return kind === 'indents'
        ? { names: ['offside'], captures: [0, 0, lengths.get(id)!, 0] }
        : { names: [], captures: [] };
    },
    free(id: number) { lengths.delete(id); },
  };
}

for (const surface of ['inline', 'excerpt'] as const) {
  for (const lang of ['python', 'scheme'] as const) {
    const scheme = lang === 'scheme';
    test(`${surface} ${lang}: TAB, RET, comment toggling, balanced motion, pairs and an Evil text object`, async () => {
      const old = Ed.host.syntax;
      Ed.host.syntax = scheme ? undefined : pythonSyntax();
      try {
        const head = scheme ? '(begin' : 'if ready:';
        let line = scheme ? '(display (list ")" needle)))' : 'answer = call(")", needle)';
        const { b, check } = await fence(surface, lang, [head, line]);
        const pad = scheme ? '  ' : '    ';
        place(b, line);
        await keys('i TAB ESC');
        line = pad + line; check([head, line]);

        place(b, line, pad.length);
        await keys('M-;');
        check([head, pad + (scheme ? ';; ' : '# ') + line.slice(pad.length)]);
        await keys('M-;'); check([head, line]);

        ev('(evil-emacs-state)');
        place(b, scheme ? '(list ")"' : '(")"');
        await keys('C-M-f');
        assert.equal(b.pt, pos(b, 'needle)', 'needle)'.length), 'motion skips the quoted closing paren');

        place(b, 'needle', 'needle'.length);
        await keys('SPC (');
        line = line.replace('needle', 'needle ()'); check([head, line]);
        assert.equal(b.pt, pos(b, 'needle ()', 'needle ('.length));
        await keys(')');
        check([head, line]);
        assert.equal(b.pt, pos(b, 'needle ()', 'needle ()'.length), 'typing the closer moves over the inserted pair');

        ev('(evil-normal-state)');
        place(b, 'needle');
        await type('di(');
        line = line.replace(scheme ? '(list ")" needle ())' : '(")", needle ())', '()');
        check([head, line]);

        place(b, head);
        await keys('A RET'); await type('0'); await keys('ESC');
        check([head, pad + '0', line]);
      } finally { Ed.host.syntax = old; }
    });

    test(`${surface} ${lang}: accept the second local completion in the body without inserting a newline`, async () => {
      const prefix = scheme ? 'fence-qx-' : 'fence_qx_';
      const alpha = scheme ? `(define ${prefix}alpha 1)` : `${prefix}alpha = 1`;
      const zulu = scheme ? `(define ${prefix}zulu 2)` : `${prefix}zulu = 2`;
      const use = scheme ? `(list ${prefix})` : `result = ${prefix}`;
      const { b, check } = await fence(surface, lang, [alpha, zulu, use]);
      place(b, use, use.indexOf(prefix) + prefix.length);
      await keys('i C-SPC'); await keys('C-n RET ESC');
      check([alpha, zulu, use.replace(prefix, prefix + 'zulu')]);
    });
  }

  test(`${surface} Python without host syntax uses its four-column TAB fallback and copies indentation on RET`, async () => {
    const { b, check } = await fence(surface, 'python', ['if ready:', 'result = 1']);
    place(b, 'result'); await keys('i TAB ESC');
    check(['if ready:', '    result = 1']);
    place(b, 'result'); await keys('A RET'); await type('next_value'); await keys('ESC');
    check(['if ready:', '    result = 1', '    next_value']);
  });
}

test('RET on an under-indented Scheme line preserves its existing prefix and supplies one on the new line', async () => {
  const top = before + '  ```scheme\n (begin\n', bottom = '  (display 1))\n  ```' + after;
  const { source } = note(top + bottom);
  place(source, '(begin'); const b = await openExcerpt();
  place(b, '(begin'); await keys('A RET'); await type('0'); await keys('ESC');
  assert.equal(source.text, top + '    0\n' + bottom);
  assert.equal(b.text, '(begin\n  0\n(display 1))');
});

test('a pair typed into an empty Scheme excerpt opens a code line inside its quote and list', async () => {
  const top = '# Quoted example\n\n> - ```scheme\n', bottom = '>   ```' + after;
  const { source } = note(top + bottom);
  place(source, '```scheme'); const b = await openExcerpt();
  await keys('i (');
  assert.equal(b.text, '()'); assert.equal(b.pt, 1);
  assert.equal(source.text, top + '>   ()\n' + bottom);
  await keys(') ESC');
  assert.equal(source.text, top + '>   ()\n' + bottom);
  b.pt = 1;
  await keys('<cmd:excerpt-visit-source>');
  assert.equal(E.current, source);
  assert.equal(source.pt, pos(source, '()', 1));
});

test('editing in prose, result and unknown-language bodies still uses Markdown comment delimiters', async () => {
  const text = ['# Note', '', 'outside prose', '', '```sample-language', 'unknown code', '```', '', '```result', 'stored result', '```'].join('\n');
  const { source } = note(text);
  for (const plain of ['outside prose', 'unknown code', 'stored result']) {
    place(source, plain); await keys('M-;');
    assert.equal(source.text, text.replace(plain, `<!-- ${plain} -->`));
    await keys('M-;'); assert.equal(source.text, text);
  }
});

test('unknown-language commenting in a focused excerpt uses the same delimiter as in the note', async () => {
  const { b, source } = await fence('excerpt', 'mystery', ['x']);
  const original = source.text;
  place(b, 'x');
  await keys('M-;'); assert.equal(source.text, original.replace('  x\n', '  <!-- x -->\n'));
  await keys('M-;'); assert.equal(source.text, original);
});

test('language deletions at both ends of an inline body leave its delimiter lines alone', async () => {
  const code = ['value = 1'];
  const { b, check } = await fence('inline', 'python', code);
  ev('(evil-emacs-state)');
  place(b, code[0]); await keys('DEL'); check(code);
  place(b, code[0], code[0].length); await keys('C-d'); check(code);
});

test('scrolling and line motion leave an inline body as they leave any text', async () => {
  const lines = [...Array.from({ length: 30 }, (_, i) => `above ${i}`), tick + 'python',
    ...Array.from({ length: 12 }, (_, i) => `x${i} = ${i}`), tick, ...Array.from({ length: 60 }, (_, i) => `below ${i}`)];
  const text = lines.join('\n'), first = lines.indexOf(tick + 'python') + 1, last = lines.lastIndexOf(tick) + 1;
  const { source, main } = note(text);
  const rows = main.rows;
  main.rows = 20;
  try {
    for (const [state, down, up] of [['evil-normal-state', ['C-d', 'C-f', 'C-e'], ['C-u', 'C-b', 'C-y']],
      ['evil-emacs-state', ['C-v', 'C-n', '<down>'], ['M-v', 'C-p', '<up>']]] as const) {
      for (const key of [...down, ...up]) {
        ev(`(${state})`);
        place(source, 'x6'); main.start = pos(source, 'above 25'); Ed.render();
        for (let i = 0; i < 24; i++) await keys(key);
        const line = text.slice(0, source.pt).split('\n').length;
        assert.ok((down as readonly string[]).includes(key) ? line > last : line < first, `${state} ${key}: line ${line}`);
      }
    }
  } finally { main.rows = rows; }
  assert.equal(source.text, text);
});

test('a restricted and read-only excerpt does not write past its bounds; a multi-line command undoes as one source edit', async () => {
  const code = ['(list 10)', '(list 20)'];
  const { b, source, main, check } = await fence('excerpt', 'scheme', code);
  const pane = E.sel;
  ev('(evil-emacs-state) (narrow-to-region 2 6) (goto-char (point-min))');
  await keys('DEL');
  ev('(goto-char (point-max))'); await keys('C-d');
  assert.equal(source.text, indented('scheme', code));

  ev('(widen) (goto-char (point-min))');
  source.readOnly = true;
  try { await keys('M-;'); check(code); } finally { source.readOnly = false; }

  ev('(goto-char (point-min)) (set-mark (point-max))'); await keys('M-;');
  const commented = code.map(l => ';; ' + l);
  check(commented);
  Ed.selectWindow(main); place(source, 'Prose below'); await keys('<cmd:undo>'); check(code);
  Ed.selectWindow(pane); await keys('<cmd:undo-redo>'); check(commented);
});

test('changing a fence language retires its focused view and the inline keys immediately use the new language', async () => {
  const { b, source, main } = await fence('excerpt', 'scheme', ['(list 42)']);
  const oldPane = E.sel;
  await keys('M-;'); assert.equal(source.text, indented('scheme', [';; (list 42)']));
  await keys('M-;');
  Ed.selectWindow(main); place(source, 'scheme'); await keys('c i w'); await type('python'); await keys('ESC');
  const updated = indented('python', ['(list 42)']);
  assert.equal(source.text, updated);
  Ed.selectWindow(oldPane); assert.equal(b.text, '');
  await keys('i'); await type('BAD'); await keys('ESC');
  assert.equal(source.text, updated);
  Ed.selectWindow(main); place(source, '(list 42)'); await keys('M-;');
  assert.equal(source.text, indented('python', ['# (list 42)']));
});

test('a user-defined mode has its own bounded locals and keymap, while a second window keeps the note mode', async () => {
  ev(`(define fence-ink-count 0)
      (define-language fence-ink-mode "Fence Ink" :files '("\\\\.fenceink$") :indent 3)
      (define-command (fence-ink-stamp) (interactive "*")
        (setq-local fence-ink-count (+ fence-ink-count 1))
        (let ((stamp (format #f "[~a/~a/~a/~a]" (if (buffer-file-name) "file" "body")
                             tab-width fence-ink-count (buffer-size))))
          (goto-char (point-max)) (insert stamp)))
      (define-key fence-ink-mode-map "C-c i" 'fence-ink-stamp)
      (define-key fence-ink-mode-map "C-c C-v s" 'fence-ink-stamp)`);
  type Model = { lines: { text: string }[][]; windows: { y: number; h: number }[] };
  let model: Model | undefined;
  Ed.makeFrame(null, { backend: { size: () => ({ cols: 100, rows: 24 }), draw: (m: Model) => { model = m; } } });
  const { source, main } = note(indented('fence-ink', ['alpha']) + indented('fence-ink', ['beta']));
  assert.ok(source.file);
  place(source, 'alpha');
  const prose = Ed.splitWindow(main, 'below');
  prose.pt = pos(source, 'Prose below');
  Ed.render();
  assert.ok(model);
  const modelines = model.windows.map(w => model!.lines[w.y + w.h - 1].map(s => s.text).join(''));
  assert.equal(modelines.length, 2);
  assert.match(modelines[0], /\bFence Ink\b/);
  assert.match(modelines[1], /\(Markdown\)/);

  Ed.selectWindow(main); await keys('C-c i');
  const first = 'alpha[body/3/1/5]';
  assert.equal(source.text, indented('fence-ink', [first]) + indented('fence-ink', ['beta']));
  const moved = pos(source, 'Prose below');
  assert.equal(prose.pt, moved, 'an inline edit does not move the other window into the body');
  Ed.selectWindow(prose); await keys('C-c i');
  assert.equal(source.text, indented('fence-ink', [first]) + indented('fence-ink', ['beta']));

  Ed.selectWindow(main); place(source, 'alpha'); await keys('C-c i');
  const again = first + `[body/3/2/${first.length}]`;
  place(source, 'beta'); await keys('C-c i');
  assert.equal(source.text, indented('fence-ink', [again]) + indented('fence-ink', ['beta[body/3/1/4]']));

  place(source, 'alpha'); await keys('C-c C-v s');
  assert.equal(ev('(buffer-substring (region-beginning) (region-end))'), '  ' + again, 'the note binding wins over a language-map collision');
  await keys('C-c C-n'); assert.equal(source.pt, pos(source, '# Next heading'));
  assert.equal(ev('fence-ink-count'), 0, 'body-local settings did not change the note');

  place(source, 'alpha');
  ev(`(narrow-to-region ${pos(source, 'alpha') + 1} (point-max))`);
  const narrowed = source.text;
  await keys('C-c i');
  assert.equal(source.text, narrowed, 'a restriction hiding the opener disables the language key');
  ev('(widen)');
});

test('inline Visual block deletion maps each displayed row before deleting', async () => {
  const { source } = note('> ~~~python\n>abc\n> xyz\n> ~~~\n');
  place(source, 'abc', 1);
  await keys('C-v j d');
  assert.equal(source.text, '> ~~~python\n>ac\n> yz\n> ~~~\n');
});

test('inline Visual block refuses the whole deletion if an intermediate row crosses a quote prefix', async () => {
  const text = '> ~~~python\n>abc\n  > xyz\n>def\n> ~~~\n';
  const { source } = note(text);
  place(source, 'abc', 1);
  await keys('C-v 2 j d');
  assert.equal(source.text, text);
  assert.match(E.echo, /block.*logical fence body/i);
});

test('inline block change repeats on Escape and a following deletion stays in the body', async () => {
  const { source } = note('~~~python\nab\ncd\n~~~\n');
  place(source, 'ab');
  await keys('C-v j c X ESC');
  assert.equal(source.text, '~~~python\nXb\nXd\n~~~\n');
  assert.equal(source.pt, pos(source, 'Xb'));
  await keys('x');
  assert.equal(source.text, '~~~python\nb\nXd\n~~~\n');
});

test('inline block change repeats at each row’s translated column after a wide deletion', async () => {
  const { source } = note('> ~~~python\n>abcd\n> xyzq\n> ~~~\n');
  place(source, 'abcd', 1);
  await keys('C-v j l c X ESC');
  assert.equal(source.text, '> ~~~python\n>aXd\n> Xzq\n> ~~~\n');
});

test('inline block insertion and append repeat at displayed columns on each quoted row', async () => {
  const { source } = note('> ~~~python\n>abc\n> xyz\n> ~~~\n');
  place(source, 'abc', 1);
  await keys('C-v j I X ESC');
  assert.equal(source.text, '> ~~~python\n>aXbc\n> Xxyz\n> ~~~\n');
  await keys('C-v j A Y ESC');
  assert.equal(source.text, '> ~~~python\n>aXYbc\n> XYxyz\n> ~~~\n');
});

test('inline block change does not carry typed text or Escape into another window on the same note', async () => {
  const { source, main } = note('~~~python\nab\ncd\n~~~\n\n~~~python\nef\ngh\n~~~\n');
  place(source, 'ab');
  const other = Ed.splitWindow(main, 'below');
  other.pt = pos(source, 'ef');
  await keys('C-v j c X');
  const changed = '~~~python\nXb\nd\n~~~\n\n~~~python\nef\ngh\n~~~\n';
  assert.equal(source.text, changed);
  Ed.selectWindow(other);
  await keys('Q ESC');
  assert.equal(source.text, changed);
  Ed.selectWindow(main);
  await keys('ESC');
  assert.equal(source.text, changed);
});

test('inline block change does not resume against a replacement occurrence', async () => {
  const original = '~~~python\nab\ncd\n~~~\n';
  const { source } = note(original);
  place(source, 'ab');
  await keys('C-v j c X');
  source.text = '~~~scheme\nab\ncd\n~~~\n';
  place(source, 'ab');
  await keys('Q ESC');
  assert.equal(source.text, '~~~scheme\nab\ncd\n~~~\n');
});

test('block insert Escape does not finish in another window displaying the same excerpt', async () => {
  const { source } = note('~~~python\nab\ncd\n~~~\n');
  place(source, 'ab');
  const view = await openExcerpt(), pane = E.sel;
  Ed.deleteOtherWindows(pane);
  const other = Ed.splitWindow(pane, 'below');
  view.pt = 0;
  await keys('C-v j c X');
  await keys('C-x o');
  assert.equal(E.sel, other);
  await keys('ESC');
  assert.equal(source.text, '~~~python\nXb\nd\n~~~\n');
  assert.equal(view.evilState, 'normal');
});

test('inline Visual history restores the original displayed corners and marks after yank', async () => {
  const { source } = note('> ~~~python\n>abc\n> xyz\n> ~~~\n');
  const b = pos(source, 'abc', 1), x = pos(source, 'xyz');
  source.pt = x;
  await keys('C-v k y');
  assert.equal(ev("(evil-get-marker #\\<)"), b + 1);
  assert.equal(ev("(evil-get-marker #\\>)"), x + 1);
  await keys('g v');
  assert.equal(source.visual, 'block');
  assert.equal(source.mark, x);
  assert.equal(source.pt, b);
  await keys('d');
  assert.equal(source.text, '> ~~~python\n>ac\n> yz\n> ~~~\n');
});

for (const invalidated of ['other window', 'focus round trip', 'replaced opener'] as const) {
  test(`inline Visual history refuses to restore after ${invalidated}`, async () => {
    const text = '~~~python\nabcd\n~~~\n';
    const { source, main } = note(text);
    place(source, 'abcd');
    const other = Ed.splitWindow(main, 'below');
    other.pt = source.pt;
    await keys('v l ESC'); // A prior note-level entry must not be used as a fallback.
    await keys('v l y');
    if (invalidated === 'replaced opener') {
      Ed.applyOps(source, [[0, '~~~', ''], [0, '', '~~~']]);
    } else {
      Ed.selectWindow(other);
      if (invalidated === 'focus round trip') Ed.selectWindow(main);
    }
    place(source, 'abcd');
    await keys('g v');
    assert.equal(source.visual, null);
    assert.equal(source.text, text);
  });
}

// Compare the user-visible answers across the entire note, not just the edited delimiter.
// The fresh copy does not have any of the original's warm parser state or edit log.
const markdown = (globalThis as typeof globalThis & { Markdown: Edwin }).Markdown;
function fenceAnswers(b: Edwin) {
  const rows = [];
  for (let p = 0; p <= b.rope.length; p = Ed.eol(b.rope, p) + 1)
    rows.push([markdown.fenceBounds(b, p), Ed.hooks.fenceBody(b, p)]);
  return { delimiters: markdown.fenceIndex(b), rows };
}
function assertFreshFences(source: Edwin) {
  const actual = fenceAnswers(source);
  assert.deepEqual(actual, fenceAnswers(note(source.text).source));
}
const containerNote = [
  '```python', 'before-body', '```',
  '- parent', '    list continuation', '', '    ```scheme', '    list-body', '    ```',
  'prose resets inheritance', '> ```python', '> after-body', '> ```', '',
].join('\n');

test('changing a preceding list item changes the strict fence without changing its delimiter rows', () => {
  const { source } = note(containerNote);
  const list = pos(source, 'list-body');
  assert.equal(Ed.hooks.fenceBody(source, list)?.lang, 'scheme');
  Ed.replaceText(source, pos(source, '- parent'), pos(source, '- parent') + 1, 'x');
  assert.equal(Ed.hooks.fenceBody(source, list), null);
  assert.equal(Ed.hooks.fenceBody(source, pos(source, 'after-body'))?.lang, 'python');
  assertFreshFences(source);
});

test('repair starts before a fence whose quote was lost at the changed row', () => {
  const { source } = note('> ```scheme\n> quote-body\noutside quote\n> ```\n# Later\n```python\nafter-body\n```\n');
  const point = pos(source, 'quote-body'), outside = pos(source, 'outside quote');
  assert.equal(Ed.hooks.fenceBody(source, point), null);
  Ed.replaceText(source, outside, outside, '> ');
  assert.equal(Ed.hooks.fenceBody(source, point)?.close, pos(source, '\n> ```\n', 1));
  assert.equal(Ed.hooks.fenceBody(source, pos(source, 'after-body'))?.lang, 'python');
  assertFreshFences(source);
});

test('an atomic batch changes delimiter pairing until a later fence reestablishes parser state', () => {
  const text = [
    '```scheme', 'before-body', '```',
    '~~~scheme', 'first-body', '~~~', '```python', 'second-body', '```',
    '~~~', 'bridge', '~~~', 'prose', '> ```python', '> after-body', '> ```', '',
  ].join('\n');
  const { source } = note(text);
  assert.equal(Ed.hooks.fenceBody(source, pos(source, 'second-body'))?.lang, 'python');
  const firstClose = pos(source, 'first-body\n', 'first-body\n'.length);
  const lastTilde = pos(source, '\n~~~\nprose', 1);
  Ed.applyWorkspaceOps([{ b: source, ops: [[lastTilde, 3, 'plain bridge end'], [firstClose, 1, '']] }], source);
  assert.equal(Ed.hooks.fenceBody(source, pos(source, 'second-body'))?.lang, 'scheme');
  assert.equal(Ed.hooks.fenceBody(source, pos(source, 'after-body'))?.lang, 'python');
  assertFreshFences(source);
});

test('front matter edits remask or reveal earlier fences under the two front matter policies', () => {
  const text = [
    '---', 'summary: note', '...', '```scheme', 'metadata-body', '```',
    '---', '```python', 'visible-body', '```', '',
  ].join('\n');
  const { source } = note(text);
  assert.equal(Ed.hooks.fenceBody(source, pos(source, 'metadata-body')), null);
  assert.equal(Ed.hooks.fenceBody(source, pos(source, 'visible-body'))?.lang, 'python');
  const boundary = pos(source, '\n---\n```python', 1);
  Ed.replaceText(source, boundary, boundary + 3, '...');
  assert.equal(Ed.hooks.fenceBody(source, pos(source, 'visible-body')), null);
  assertFreshFences(source);
  const early = pos(source, '...');
  Ed.replaceText(source, early, early + 3, '---');
  assert.equal(Ed.hooks.fenceBody(source, pos(source, 'metadata-body'))?.lang, 'scheme');
  assertFreshFences(source);
});

test('changing only the Babel front matter boundary restores a visible editable fence', () => {
  const { source } = note('---\n...\n~~~scheme\nmetadata body\n---\n```python\nvisible body\n```\n~~~\n');
  const point = pos(source, 'visible body'), boundary = pos(source, '...');
  assert.equal(Ed.hooks.fenceBody(source, point), null, 'the visible fence is inside a Babel-only tilde block');
  Ed.replaceText(source, boundary, boundary + 3, 'env');
  assert.equal(Ed.hooks.fenceBody(source, point)?.lang, 'python');
  assertFreshFences(source);
});

test('source change hooks can edit inheritance inside an outer batch', () => {
  const { source } = note(containerNote);
  assert.equal(Ed.hooks.fenceBody(source, pos(source, 'list-body'))?.lang, 'scheme');
  ev(`(define (fence-test-alter-list beg end old-len)
         (remove-hook! 'after-change-functions fence-test-alter-list)
         (save-excursion (goto-char ${pos(source, '- parent') + 1}) (delete-char 1) (insert "x")))
      (make-local-variable 'after-change-functions)
      (add-hook! 'after-change-functions fence-test-alter-list)`);
  Ed.applyOps(source, [[pos(source, 'after-body'), 1, 'A'], [pos(source, 'before-body'), 1, 'B']]);
  assert.match(source.text, /\nx parent\n/);
  assert.equal(Ed.hooks.fenceBody(source, pos(source, 'list-body')), null);
  assertFreshFences(source);
});
