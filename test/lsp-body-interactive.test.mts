import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bodyProject } from './lsp-body-project.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, L, sent, until, command, put, close } = await bodyProject(mode);
after(close);
const script = put('interactive.cjs', String.raw`
const fs = require('node:fs');
const answers = process.argv[2];
const pending = new Map();
const send = (id, result) => {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result }));
  process.stdout.write('Content-Length: ' + body.length + '\r\n\r\n');
  process.stdout.write(body);
};
let buf = Buffer.alloc(0);
process.stdin.on('data', data => {
  buf = Buffer.concat([buf, data]);
  for (;;) {
    const head = buf.indexOf('\r\n\r\n');
    if (head < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buf.subarray(0, head).toString('ascii'))[1]);
    if (buf.length < head + 4 + length) return;
    const m = JSON.parse(buf.subarray(head + 4, head + 4 + length).toString('utf8'));
    buf = buf.subarray(head + 4 + length);
    if (m.method === 'initialize') send(m.id, { capabilities: {
      textDocumentSync: JSON.parse(fs.readFileSync(answers, 'utf8')).sync ?? 1, hoverProvider: true, signatureHelpProvider: {}, completionProvider: {},
    } });
    else if (m.method === 'exit') process.exit(0);
    else if (m.method === 'test/reply') {
      const { method, index, result } = m.params;
      send(pending.get(method)[index], result);
    } else if (m.id !== undefined) {
      const response = JSON.parse(fs.readFileSync(answers, 'utf8'))[m.method];
      if (response !== 'hold') send(m.id, response ?? null);
      else {
        if (!pending.has(m.method)) pending.set(m.method, []);
        pending.get(m.method).push(m.id);
      }
    }
  }
});
`);
const answers = put('interactive-answers.json', '{}');
const answer = (replies: Record<string, unknown>) => writeFileSync(answers, JSON.stringify(replies));
const HOVER = 'textDocument/hover', SIG = 'textDocument/signatureHelp', COMPLETE = 'textDocument/completion';
const key = async (k: string) => { Ed.feedKey(k); await Ed.whenIdle(); };
const pos = (line: number, character: number) => ({ line, character });
const range = (line: number, a: number, z: number) => ({ start: pos(line, a), end: pos(line, z) });

async function extensionCase(name: string, mode: string, info: string, code: string) {
  await Ed.lsp.shutdownAll();
  Ed.deleteOtherWindows(E.sel);
  answer({});
  Ed.lsp.define('fake-fence-extension', [mode], [process.execPath, script, answers]);
  const file = put(name + '.md', ['~~~' + info, code, '~~~', ''].join('\n'));
  const b = L.call('find-file', [file]);
  b.pt = b.text.indexOf(code);
  return { b, file };
}

for (const [info, editingMode, languageId, suffix, code] of [
  ['c#', 'csharp-mode', 'csharp', '.cs', 'class Example {}'],
  ['bash', 'sh-mode', 'shellscript', '.sh', 'printf "%s\\n" "$HOME"'],
  ['{.JSONC file=../../other.py}', 'json-mode', 'json', '.jsonc', '{"a": 1 /* comment */}'],
  ['cljs', 'clojure-mode', 'clojure', '.cljs', '(js/alert "hello")'],
  ['cljc', 'clojure-mode', 'clojure', '.cljc', '#?(:clj 1 :cljs 2)'],
  ['edn', 'clojure-mode', 'clojure', '.edn', '{:key 7}'],
  ['zsh', 'sh-mode', 'shellscript', '.zsh', 'print -l *.txt(N)'],
  ['hcl', 'terraform-mode', 'terraform', '.hcl', 'a = 1'],
]) {
  test(`fence extension: ${info} uses ${suffix} independently of languageId`, async () => {
    const { b, file } = await extensionCase(`extension-${suffix.slice(1)}`, editingMode, info, code);
    await command('eglot');
    const s = Ed.lsp.sessionOf(b);
    assert.ok(s, E.echo);
    await Ed.lsp.ready(s);
    const doc = sent('textDocument/didOpen').find(m => m.textDocument?.text === code)?.textDocument;
    assert.ok(doc, E.echo);
    assert.equal(doc.languageId, languageId);
    const path = fileURLToPath(doc.uri);
    assert.equal(dirname(path), dirname(file));
    assert.equal(extname(path), suffix);
    assert.equal(existsSync(path), false);
  });
}

for (const [label, mode, text] of [
  ['meson', 'meson-mode', "project('example')"],
  ['fencedemo', 'fencedemo-mode', 'extensionless-demo'],
]) {
  test(`fence extension: ${label} without a known sibling extension starts no server`, async () => {
    if (label === 'fencedemo') L.evalText(String.raw`
      (define-language fencedemo-mode "Fence demo" :files '("\\.demo$"))`);
    const { b } = await extensionCase(`extension-unsupported-${label}`, mode, label, text);
    const starts = sent('initialize').length, opens = sent('textDocument/didOpen').length;
    await command('eglot');
    assert.equal(sent('initialize').length, starts, 'refusal must precede server startup');
    assert.equal(sent('textDocument/didOpen').length, opens);
    assert.ok(!Ed.lsp.sessionOf(b));
    assert.match(E.echo, /no safe file extension for this fence mode/i);
  });
}

async function noteCase(name: string, focused: boolean, code: string[]) {
  await Ed.lsp.shutdownAll();
  Ed.deleteOtherWindows(E.sel);
  L.evalText('(set! corfu-auto #f)');
  Ed.lsp.timing.eldoc = 30;
  Ed.lsp.timing.completion = 30;
  Ed.lsp.define('fake-body', ['python-mode'], [process.execPath, script, answers]);
  const file = put(name + '.md', ['Prose', '  ```python', ...code.map(l => '  ' + l), '  ```', 'Tail', ''].join('\r\n'));
  const note = L.call('find-file', [file]);
  note.pt = note.text.indexOf(code[0]);
  await key('ESC');
  if (focused) await command('markdown-edit-code-body');
  const b = E.current;
  if (focused) { assert.notEqual(b, note, E.echo); assert.ok(!b.file); }
  const place = (part: string, offset = 0) => { b.pt = b.text.indexOf(part) + offset; };
  const session = () => Ed.lsp.sessionOf(b);
  const reply = async (method: string, index: number, result: unknown) => {
    const conn = session().conn;
    conn.notify('test/reply', { method, index, result });
    await conn.request('test/barrier');
  };
  return { b, note, place, reply };
}

async function realCase(name: string, text: string) {
  await Ed.lsp.shutdownAll();
  await key('ESC');
  Ed.deleteOtherWindows(E.sel);
  L.evalText('(set! corfu-auto #f)');
  Ed.lsp.timing.completion = 30;
  Ed.lsp.define('fake-markdown', ['markdown-mode'], [process.execPath, script, answers]);
  const b = L.call('find-file', [put(name + '.md', text)]);
  const s = Ed.lsp.sessionOf(b);
  assert.ok(s, E.echo);
  await Ed.lsp.ready(s);
  return { b, s };
}

for (const focused of [false, true]) {
  const surface = focused ? 'focused' : 'inline';
  test(`${surface}: K and signature help use the compact body and UTF-16 caret`, async () => {
    const { note, b, place, reply } = await noteCase(surface + '-hover', focused, ['value = "😀"', 'call("😀", arg)']);
    const n = sent(HOVER).length;
    answer({ [HOVER]: 'hold', [SIG]: 'hold' });
    place('arg');
    Ed.feedKey('K');
    await until(() => sent(HOVER).length === n + 1, 'hover request');
    const { textDocument, position } = sent(HOVER).at(-1)!;
    assert.ok(textDocument);
    const uri = textDocument.uri;
    assert.deepEqual(position, pos(1, 'call("😀", '.length));
    assert.equal(sent('textDocument/didOpen', uri)[0].textDocument?.text?.replaceAll('\r\n', '\n'), 'value = "😀"\ncall("😀", arg)');
    assert.equal(existsSync(fileURLToPath(uri)), false);
    Ed.applyOps(note, [[0, 0, 'Intro\n']]);
    place('arg');
    await reply(HOVER, 0, { contents: 'relocated hover', range: range(1, position!.character, position!.character + 3) });
    await Ed.whenIdle();
    assert.equal(E.echo, 'relocated hover');
    assert.equal(sent('textDocument/didChange', uri).length, 0);

    answer({ [HOVER]: { contents: 'invalid range', range: range(0, 'value = "'.length + 1, 'value = "😀'.length) }, [SIG]: 'hold' });
    await key('K');
    assert.doesNotMatch(E.echo, /invalid range/);

    await key('i');
    await until(() => sent(SIG, uri).length === 1, 'initial signature request');
    await key('x');
    await until(() => sent(SIG, uri).length === 2, 'signature after typing');
    assert.deepEqual(sent(SIG, uri).at(-1)?.position, pos(1, 'call("😀", x'.length));
    assert.equal(sent('textDocument/didChange', uri).length, 1, 'the edit was flushed before signature help');
    await reply(SIG, 0, { signatures: [{ label: 'wrong old signature' }] });
    assert.doesNotMatch(E.echo, /wrong old signature/);
    await reply(SIG, 1, { signatures: [{ label: 'call(a, b)', parameters: [{ label: 'a' }, { label: 'b' }] }], activeParameter: 1 });
    assert.match(E.echo, /^call\(a, ‹b›\)$/);
    await key('ESC');
    assert.notEqual(note.file, fileURLToPath(uri));
    if (focused) assert.ok(!b.file);
  });

  test(`${surface}: plain completion is explicit; server edits cannot escape or fall through`, async () => {
    const { note, place } = await noteCase(surface + '-completion', focused, ['value = "😀"; priNT']);
    const exact = note.text;
    place('priNT', 3);
    answer({ [COMPLETE]: [{ label: 'print', insertText: 'printer' }] });
    await command('completion-at-point');
    assert.equal(note.text, exact, 'request must not insert the sole candidate');
    assert.equal(E.corfu?.cands[0].text, 'print');
    const request = sent(COMPLETE).at(-1)!;
    assert.deepEqual(request.position, pos(0, 'value = "😀"; pri'.length));
    await key('RET');
    assert.equal(note.text, exact.replace('priNT', 'printerNT'));
    await command('undo');
    assert.equal(note.text, exact);

    const edit = { range: range(0, 0, 5), newText: 'outside prefix' };
    for (const result of [
      [{ label: 'print', textEdit: edit }],
      [{ label: 'print', additionalTextEdits: [edit] }],
      [{ label: 'print', command: { title: 'server write', command: 'server-write' } }],
      [{ label: 'print', insertText: '${1:snippet}', insertTextFormat: 2 }],
      { items: [{ label: 'print' }], itemDefaults: { editRange: edit.range } },
    ]) {
      answer({ [COMPLETE]: result });
      place('priNT', 3);
      await command('completion-at-point');
      assert.match(E.corfu?.cands[0].ann ?? '', /read-only/);
      await key('RET');
      assert.match(E.echo, /read-only/);
      assert.equal(note.text, exact);
    }
    assert.equal(sent('workspace/executeCommand').length, 0);

    answer({ [COMPLETE]: [{ label: 'print' }] });
    note.readOnly = true;
    await command('completion-at-point');
    assert.equal(E.corfu?.cands[0].text, 'print', 'showing a candidate does not require writability');
    await key('RET');
    assert.match(E.echo, /read.only/i);
    assert.equal(note.text, exact);
    note.readOnly = false;
    await command('completion-at-point');
    assert.ok(E.corfu);
    Ed.applyOps(note, [[0, 0, 'Changed prose\n']]);
    place('priNT', 3);
    await key('RET');
    assert.equal(note.text, 'Changed prose\n' + exact, 'same logical prefix is not an exact source revision');

    await command('completion-at-point');
    assert.ok(E.corfu);
    const here = E.sel, there = Ed.windowList().find((w: { buffer: unknown }) => w !== here) ?? Ed.splitWindow(here, 'above');
    Ed.selectWindow(there);
    Ed.selectWindow(here);
    place('priNT', 3);
    await key('RET');
    assert.equal(note.text, 'Changed prose\n' + exact, 'leaving and returning to the same window invalidates selection');

    L.evalText('(set! corfu-auto #t)');
    answer({ [COMPLETE]: [{ label: 'prixChosen' }] });
    const n = sent(COMPLETE).length;
    await key('i');
    await key('x');
    await until(() => E.corfu?.cands[0].text === 'prixChosen', 'automatic body candidates');
    assert.equal(sent(COMPLETE).length, n + 1);
    assert.equal(note.text, 'Changed prose\n' + exact.replace('priNT', 'prixNT'), 'an automatic candidate also waits for selection');
    await key('RET');
    assert.equal(note.text, 'Changed prose\n' + exact.replace('priNT', 'prixChosenNT'));
    await key('ESC');
  });
}

test('switching windows or removing a fence drops a pending hover', async () => {
  const { note, place, reply } = await noteCase('removed-hover', false, ['call(arg)']);
  const n = sent(HOVER).length;
  answer({ [HOVER]: 'hold' });
  place('arg');
  Ed.feedKey('K');
  await until(() => sent(HOVER).length === n + 1, 'hover before changing windows');
  const here = E.sel, there = Ed.splitWindow(here, 'above');
  Ed.selectWindow(there);
  Ed.selectWindow(here);
  place('arg');
  await reply(HOVER, 0, { contents: 'wrong initiating window' });
  await Ed.whenIdle();
  assert.doesNotMatch(E.echo, /wrong initiating window/);

  Ed.feedKey('K');
  await until(() => sent(HOVER).length === n + 2, 'hover before removing the fence');
  const conn = Ed.lsp.sessionOf(note).conn;
  const start = note.text.indexOf('  ```');
  Ed.applyOps(note, [[start, note.text.indexOf('Tail') - start, '']]);
  conn.notify('test/reply', { method: HOVER, index: 1, result: { contents: 'obsolete hover' } });
  await conn.request('test/barrier');
  await Ed.whenIdle();
  assert.doesNotMatch(E.echo, /obsolete hover/);
  assert.equal(note.text.includes('call(arg)'), false);
});

const realCandidates = [
  { label: 'print', additionalTextEdits: [{ range: range(0, 0, 0), newText: 'Inserted header\n' }] },
  { label: 'printf' },
];

test('real completion cannot edit an identical note in a different window', async () => {
  const exact = 'Header\npri!\n';
  const { b: a } = await realCase('completion-origin', exact);
  const here = E.sel, there = Ed.splitWindow(here, 'above');
  Ed.selectWindow(there);
  const b = L.call('find-file', [put('completion-other.md', exact)]);
  Ed.selectWindow(here);
  a.pt = exact.indexOf('!'); 
  answer({ [COMPLETE]: realCandidates });
  await command('completion-at-point');
  assert.equal(E.corfu?.cands[0].text, 'print');
  Ed.selectWindow(there);
  b.pt = a.pt;
  await key('RET');
  assert.equal(b.text, exact, `neither the main edit nor the header may be applied to B: ${E.echo}`);
  assert.equal(a.text, exact);
});

test('real completion cannot outlive a round trip between windows showing the same note', async () => {
  const exact = 'Header\npri!\n';
  const { b } = await realCase('completion-window-generation', exact);
  b.pt = exact.indexOf('!');
  const here = E.sel, there = Ed.splitWindow(here, 'above');
  answer({ [COMPLETE]: realCandidates });
  await command('completion-at-point');
  assert.equal(E.corfu?.cands[0].text, 'print');
  Ed.selectWindow(there);
  Ed.selectWindow(here);
  await key('RET');
  assert.equal(b.text, exact, `returning to the same window and point cannot revive its popup: ${E.echo}`);
});

test('real completion cannot edit a document reopened in the same language server', async () => {
  const exact = 'Header\npri!\n';
  const { b, s } = await realCase('completion-doc-incarnation', exact);
  b.pt = exact.indexOf('!');
  answer({ [COMPLETE]: realCandidates });
  await command('completion-at-point');
  assert.equal(E.corfu?.cands[0].text, 'print');
  const uri = sent(COMPLETE).at(-1)?.textDocument?.uri;
  assert.ok(uri);
  L.call('eglot-mode', [0]);
  L.call('eglot-mode', [1]);
  assert.equal(Ed.lsp.sessionOf(b), s);
  assert.equal(sent('textDocument/didClose', uri).length, 1);
  assert.equal(sent('textDocument/didOpen', uri).length, 2);
  await key('RET');
  assert.equal(b.text, exact, `the old popup cannot edit the new document incarnation: ${E.echo}`);
});

test('a pending explicit real completion is dropped after leaving and returning to its window', async () => {
  const { b, s } = await realCase('completion-pending-explicit', 'Header\npri\n');
  b.pt = b.text.lastIndexOf('\n');
  const here = E.sel, there = Ed.splitWindow(here, 'above');
  const n = sent(COMPLETE).length;
  answer({ [COMPLETE]: 'hold' });
  Ed.feedKey('<cmd:completion-at-point>');
  await until(() => sent(COMPLETE).length === n + 1, 'explicit completion request');
  Ed.selectWindow(there);
  Ed.selectWindow(here);
  s.conn.notify('test/reply', { method: COMPLETE, index: 0, result: realCandidates });
  await s.conn.request('test/barrier');
  await Ed.whenIdle();
  assert.equal(E.corfu, null, 'the explicit reply belongs to the old window selection');
});

for (const stage of ['debounce', 'request'] as const) {
  test(`real completion discards a pending automatic ${stage} from the old window`, async t => {
    const { b, s } = await realCase('completion-pending-' + stage, 'Header\n\n');
    b.pt = b.text.lastIndexOf('\n');
    const here = E.sel, there = Ed.splitWindow(here, 'above');
    const n = sent(COMPLETE).length;
    answer({ [COMPLETE]: 'hold' });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    L.evalText('(set! corfu-auto #t)');
    await key('i');
    for (const k of 'pri') await key(k);
    if (stage === 'request') {
      t.mock.timers.tick(Ed.lsp.timing.completion);
      assert.equal(sent(COMPLETE).length, n + 1);
    }
    Ed.selectWindow(there, true);
    Ed.selectWindow(here, true);
    if (stage === 'debounce') {
      t.mock.timers.tick(Ed.lsp.timing.completion);
      assert.equal(sent(COMPLETE).length, n, 'the debounce belongs to the old window selection');
    } else {
      s.conn.notify('test/reply', { method: COMPLETE, index: 0, result: realCandidates });
      await s.conn.request('test/barrier');
      assert.equal(E.corfu, null, 'the automatic reply belongs to the old window selection');
    }
    await key('ESC');
  });
}

for (const surface of ['real', 'excerpt']) {
  const setup = async (id: string, word: string, rest = '') => {
    const line = word + '!';
    if (surface === 'excerpt') {
      const { note, place } = await noteCase('unicode-excerpt-' + id, true, rest ? [line, rest] : [line]);
      place(line, word.length);
      return note;
    }
    const { b } = await realCase('unicode-real-' + id, `Header\n${line}\n${rest}\n`);
    b.pt = b.text.indexOf('!');
    return b;
  };
  for (const [id, word, leading] of [
    ['astral', '𝒜b', ''],
    ['exact-limit', '𝒜' + 'b'.repeat(254), ''],
    ['after-delimiter', 'b'.repeat(256), '😀'],
  ] as const) {
    test(`Unicode completion (${surface}): replace the whole ${id} prefix using UTF-16 offsets`, async () => {
      const note = await setup(id, leading + word);
      const before = note.text;
      answer({ [COMPLETE]: [{ label: 'suggestion', filterText: word, insertText: word + 'eta' }] });
      await command('completion-at-point');
      assert.deepEqual(sent(COMPLETE).at(-1)?.position, pos(surface === 'excerpt' ? 0 : 1, leading.length + word.length));
      if (surface === 'excerpt') await key('RET');
      assert.equal(note.text, before.replace(word + '!', word + 'eta!'));
    });
  }

  test(`Unicode completion (${surface}): an overlong ASCII word cannot be replaced from its tail`, async () => {
    const tail = 'q'.repeat(256);
    const note = await setup('overlong-ascii', 'a' + tail);
    const before = note.text, n = sent(COMPLETE).length;
    answer({ [COMPLETE]: [{ label: 'suggestion', filterText: tail, insertText: 'wrong tail' }] });
    await command('completion-at-point');
    if (E.corfu) await key('RET');
    assert.equal(note.text, before);
    assert.equal(sent(COMPLETE).length, n);
  });

  test(`Unicode completion (${surface}): a cutoff inside a surrogate pair cannot fall back to a tail candidate`, async () => {
    const tail = 'x'.repeat(255);
    const note = await setup('overlong-astral', '𝒜' + tail, tail + 'Wrong');
    const before = note.text, n = sent(COMPLETE).length;
    answer({ [COMPLETE]: [] });
    await command('completion-at-point');
    if (E.corfu) await key('RET');
    assert.equal(note.text, before, 'local completion must not replace the tail of the long identifier');
    assert.equal(sent(COMPLETE).length, n);
  });

  test(`Unicode completion (${surface}): local fallback uses the full astral prefix`, async () => {
    const word = '𝒞qaedz';
    const note = await setup('fallback', word, `${word}Right qaedzWrong`);
    const before = note.text;
    answer({ [COMPLETE]: [] });
    await command('completion-at-point');
    assert.equal(note.text, before.replace(word + '!', word + 'Right!'));
  });
}

async function quotedNote(name: string) {
  await Ed.lsp.shutdownAll();
  Ed.deleteOtherWindows(E.sel);
  answer({ [HOVER]: { contents: 'code hover' }, [SIG]: { signatures: [{ label: 'call(arg)' }] } });
  Ed.lsp.timing.eldoc = 30;
  Ed.lsp.define('fake-body', ['python-mode'], [process.execPath, script, answers]);
  return L.call('find-file', [put(name, 'Before\n\n> ```python\n> call(arg)\n> ```\n')]);
}

test('explicit hover on a quote prefix does not start a fence server', async () => {
  const note = await quotedNote('prefix-hover.md');
  // A declared Markdown server can already be opening the real note. Take the
  // baseline after its didOpen; the prefix must ask neither it nor Python.
  const markdown = Ed.lsp.sessionOf(note);
  if (markdown) await Ed.lsp.ready(markdown);
  const sessions = Ed.lsp.sessions().slice();
  const starts = sent('initialize').length, opens = sent('textDocument/didOpen').length;
  const hovers = sent(HOVER).length;
  note.pt = note.text.indexOf('> call');
  await command('eldoc');
  assert.equal(sent('initialize').length, starts, 'refusal must precede server startup');
  assert.equal(sent('textDocument/didOpen').length, opens, 'refusal must precede document attachment');
  assert.deepEqual(Ed.lsp.sessions(), sessions, 'no fence session was allocated');
  assert.equal(sent(HOVER).length, hovers);
  assert.match(E.echo, /outside the logical fence body/i);

  note.pt += 2;
  await command('eldoc');
  assert.equal(E.echo, 'code hover');
  assert.deepEqual(sent(HOVER).at(-1)?.position, pos(0, 0));
});

test('motion onto a quote prefix neither errors nor asks for signature help', async () => {
  const note = await quotedNote('prefix-signature.md');
  const prefix = note.text.indexOf('> call');
  note.pt = prefix + 2;
  await command('eglot');
  await Ed.lsp.ready(Ed.lsp.sessionOf(note));
  const signatures = sent(SIG).length;

  note.evilState = 'insert';
  note.pt = prefix - 1;
  await command('forward-char');
  assert.equal(note.pt, prefix);
  assert.doesNotMatch(E.echo, /outside the logical fence body/i);
  assert.equal(sent(SIG).length, signatures);
  note.pt = prefix + 2;
  await command('forward-char');
  await until(() => sent(SIG).length > signatures, 'signature inside the logical body');
  assert.equal(sent(SIG).length, signatures + 1);
  assert.deepEqual(sent(SIG).at(-1)?.position, pos(0, 1));
});

test('explicit formatting in an inline fence never gives the formatter the Markdown file', async () => {
  const { note, place } = await noteCase('format-note', false, ['abc']);
  const original = note.text;
  L.evalText(`(define-formatter 'markdown-mode '("sh" "-c" "printf overwritten"))`);
  Ed.host.storage.set(`project-trust:${Ed.host.files.cwd}`, 'yes');
  place('abc', 1);
  await command('format-buffer');
  assert.equal(note.text, original, 'explicit format-buffer must not replace the note');
  assert.match(E.echo, /source.*formatter/i);
  // An unknown language has no inline editing facade to intercept M-x.
  Ed.replaceText(note, note.text.indexOf('python'), note.text.indexOf('python') + 6, 'unrecognized');
  place('abc', 1);
  const unknown = note.text;
  await command('format-buffer');
  assert.equal(note.text, unknown);
  assert.match(E.echo, /source.*formatter/i);
});

test('real-file hover refuses unsent changes instead of mixing the caret and didOpen snapshots', async () => {
  await Ed.lsp.shutdownAll();
  answer({ sync: { openClose: true, change: 0 }, [HOVER]: { contents: 'old bytes' } });
  Ed.lsp.define('no-changes', ['python-mode'], [process.execPath, script, answers]);
  const b = L.call('find-file', [put('unsent.py', 'abc')]);
  await Ed.lsp.ready(Ed.lsp.sessionOf(b));
  const u = Ed.lsp.uri(b.file), before = sent(HOVER, u).length;
  Ed.applyOps(b, [[0, 0, '\n']]); b.pt = b.text.length;
  await command('eldoc');
  assert.equal(sent(HOVER, u).length, before, 'no position from bytes the server never received');
  assert.match(E.echo, /not synchroni[sz]ed/i);
  Ed.applyOps(b, [[0, 1, '']]); b.pt = 3;
  await command('eldoc');
  assert.deepEqual(sent(HOVER, u).at(-1)?.position, pos(0, 3));
});
