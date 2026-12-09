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

test('language deletions at both ends of an inline body leave its delimiter lines alone', async () => {
  const code = ['value = 1'];
  const { b, check } = await fence('inline', 'python', code);
  ev('(evil-emacs-state)');
  place(b, code[0]); await keys('DEL'); check(code);
  place(b, code[0], code[0].length); await keys('C-d'); check(code);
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
