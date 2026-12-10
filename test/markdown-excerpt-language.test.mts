// The same logical editing cases in the direct and generated evaluators. See excerpt-fixture.mts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, ev, openNote } = await excerptFixture();
const originalSyntax = Ed.host.syntax;
const prefix = (lang: string) => `prose (not code)\n\n  \`\`\`${lang}\n`;
const suffix = '\n  ```\n\nmore prose (not code)\n';
const physical = (body: string) => body.replace(/^/gm, '  ');

/* A Python syntax host whose query supplies @offside. The editor must send only the logical text. */
function offsideHost() {
  const parsed: string[] = [], trees = new Map<number, string>();
  let serial = 0;
  return { parsed, syntax: {
    parse(grammar: string, text: string) {
      assert.equal(grammar, 'python');
      parsed.push(text); trees.set(++serial, text); return serial;
    },
    edit(id: number, at: number, n: number, text: string) {
      const old = trees.get(id)!;
      trees.set(id, old.slice(0, at) + text + old.slice(at + n));
      return true;
    },
    free(id: number) { trees.delete(id); },
    query(id: number, kind: string) {
      return kind === 'indents' ? { names: ['offside'], captures: [0, 0, trees.get(id)!.length, 0] }
        : { names: [], captures: [] };
    },
  } };
}

for (const withSyntax of [false, true]) test(`Python offside RET/o and Scheme defun motion stay in an indented body (host syntax: ${withSyntax})`, async () => {
  const { syntax, parsed } = offsideHost();
  Ed.host.syntax = withSyntax ? syntax : undefined;
  try {
    const py = prefix('PY'), before = 'def f(): # trailing comment';
    const { source, view } = await openNote(py + physical(before) + suffix, py.length + 2);
    assert.equal(view.text, before);
    const expect = (body: string) => {
      assert.equal(view.text, body);
      assert.equal(source.text, py + physical(body) + suffix);
    };
    view.pt = view.rope.length;
    await ed.keys('RET');
    expect(before + '\n    ');
    await ed.type('return value');
    ev('(evil-normal-state)');
    await ed.keys('o');
    await ed.type('tail = 2');
    expect(before + '\n    return value\ntail = 2');
    if (withSyntax) assert.ok(parsed.includes(before + '\n'), 'Python grammar was asked about the logical body with the new line');

    const scm = prefix('scheme'), forms = '(define (f)\n  (+ 1 2))\n()';
    const scheme = await openNote(scm + physical(forms) + suffix, scm.length + 2);
    scheme.view.pt = scheme.view.text.indexOf('(+');
    await ed.keys('C-M-a');
    assert.equal(scheme.view.pt, 0);
    await ed.keys('C-M-f');
    assert.equal(scheme.view.pt, scheme.view.text.lastIndexOf('\n'));
    await ed.keys('C-M-e');
    assert.equal(scheme.view.pt, scheme.view.text.lastIndexOf('\n') + 1);
    await ed.keys('C-M-e');
    assert.equal(scheme.view.pt, scheme.view.rope.length);
    scheme.view.pt = 0;
    await ed.keys('C-M-b');
    assert.equal(scheme.view.pt, 0);
    assert.equal(scheme.source.text, scm + physical(forms) + suffix);
    Ed.selectWindow(scheme.main);
    ev('(evil-emacs-state)');
    scheme.source.pt = scm.length + 2 + forms.indexOf('\n');
    await ed.keys('RET');
    const opened = '(define (f)\n  \n  (+ 1 2))\n()';
    assert.equal(scheme.view.text, opened);
    assert.equal(scheme.source.text, scm + physical(opened) + suffix);
  } finally { Ed.host.syntax = originalSyntax; }
});

test('Python motion skips a triple-quoted false defun header and moves over whole lexical expressions', async () => {
  const py = prefix('python');
  const body = 'class C:\n    async def meth(\n        self\n    ):\n        label = """\ndef fake():\n"""\n'
    + "        return ('[', {'ok': 1})\n    𐐀member = 1\n\ndef other(): pass";
  const text = py + physical(body) + suffix;
  const { source, view } = await openNote(text, py.length + 2);
  const atReturn = body.indexOf('return (');
  view.pt = atReturn;
  await ed.keys('C-M-a');
  assert.equal(view.pt, body.indexOf('    async def'));
  view.pt = atReturn;
  await ed.keys('C-M-e');
  assert.equal(view.pt, body.indexOf('    𐐀member'));
  await ed.keys('C-M-e');
  assert.equal(view.pt, body.indexOf('\n\ndef other') + 1);
  await ed.keys('C-M-e');
  assert.equal(view.pt, body.length);
  view.pt = atReturn + 'return '.length;
  await ed.keys('C-M-f');
  assert.equal(view.pt, body.indexOf("1})\n") + 3);
  await ed.keys('C-M-b');
  assert.equal(view.pt, atReturn + 'return '.length);
  view.pt = body.indexOf('𐐀member');
  await ed.keys('C-M-f');
  assert.equal(view.pt, body.indexOf('𐐀member') + '𐐀member'.length);
  await ed.keys('C-M-b');
  assert.equal(view.pt, body.indexOf('𐐀member'));
  assert.equal(source.text, text);
});

test('JavaScript motion takes definition and expression bounds from the body grammar, not prose or false headers', async () => {
  const js = prefix('js');
  const body = '// function commented() {}\nconst fake = "function quoted() {}";\n'
    + 'function actual() {\n  return /[)]/;\n}\nconst after = 1;';
  const text = js + physical(body) + suffix;
  const fn = body.indexOf('function actual'), name = body.indexOf('actual');
  const end = body.indexOf('\nconst after'), regex = '/[)]/', rx = body.indexOf(regex);
  const trees = new Map<number, string>();
  let serial = 0;
  Ed.host.syntax = {
    parse(grammar: string, input: string) {
      assert.equal(grammar, 'javascript');
      assert.equal(input, body);
      trees.set(++serial, input); return serial;
    },
    free(id: number) { trees.delete(id); },
    query(id: number, kind: string) {
      assert.ok(trees.has(id));
      return kind === 'tags' ? { names: ['definition.function', 'name'],
        captures: [0, fn, end, 0, 1, name, name + 'actual'.length, 0], matches: [1, 1] }
        : { names: [], captures: [] };
    },
    nodes(id: number, s: number, e: number) {
      assert.ok(trees.has(id));
      if (s >= rx && e <= rx + regex.length) return [rx, rx + regex.length, fn, end, 0, body.length];
      return [0, body.length];
    },
  };
  try {
    const { source, view } = await openNote(text, js.length + 2);
    view.pt = rx;
    await ed.keys('C-M-a');
    assert.equal(view.pt, fn);
    view.pt = rx;
    await ed.keys('C-M-e');
    assert.equal(view.pt, end + 1);
    view.pt = rx;
    await ed.keys('C-M-f');
    assert.equal(view.pt, rx + regex.length);
    await ed.keys('C-M-b');
    assert.equal(view.pt, rx);
    ev(`(narrow-to-region ${fn + 2} (point-max))`);
    await ed.keys('C-M-a');
    assert.equal(view.pt, fn + 1, 'a definition crossing the accessible range cannot be adopted');
    assert.equal(source.text, text);
  } finally { Ed.host.syntax = originalSyntax; }
});

test('consecutive Python TABs cycle across a committed indentation change', async () => {
  const py = prefix('python'), body = 'if ready:\n    work()\n    again()';
  const { source, view } = await openNote(py + physical(body) + suffix, py.length + 2);
  view.pt = body.indexOf('again');
  await ed.keys('TAB TAB');
  assert.equal(view.text, 'if ready:\n    work()\nagain()');
  await ed.keys('TAB');
  assert.equal(view.text, body);
  assert.equal(source.text, py + physical(body) + suffix);
});

test('a declared language gives a fileless fence its settings without running mode bodies or hooks', async () => {
  ev(`(define fence-setup-ran 0)
      (define (record-fence-setup) (set! fence-setup-ran (+ fence-setup-ran 1)))
      (define-language fence-test-mode "Fence Test" :files '("[.]fence-test$") :indent 3
        :indent-tabs #t :comment '("--") (record-fence-setup))
      (add-hook! 'fence-test-mode-hook record-fence-setup)
      (add-hook! 'prog-mode-hook record-fence-setup)`);
  try {
    const pre = prefix('fence-test'), { source } = await openNote(pre + '  example' + suffix, pre.length + 2);
    assert.equal(ev('fence-setup-ran'), 0);
    assert.equal(ev('(major-mode)').name, 'fence-test-mode');
    assert.equal(ev('(buffer-file-name)'), false);
    assert.equal(ev('tab-width'), 3);
    assert.equal(ev('indent-tabs-mode'), true);
    await ed.keys('M-;');
    assert.equal(source.text, pre + '  -- example' + suffix);
  } finally {
    ev(`(remove-hook! 'fence-test-mode-hook record-fence-setup) (remove-hook! 'prog-mode-hook record-fence-setup)`);
  }
});
