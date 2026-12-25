import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { existsSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bodyProject } from './lsp-body-project.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, L, trace, sent, until, command, put, close } = await bodyProject(mode);
after(close);
// Tests drive disk and document changes explicitly. A verified file in the
// formatting cases has a real stamp, but doesn't need a background poller.
L.evalText('(global-auto-revert-mode 0)');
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
      documentFormattingProvider: true, documentRangeFormattingProvider: true,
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
    Ed.message('New owner after relocation');
    await reply(HOVER, 0, { contents: 'relocated hover', range: range(1, position!.character, position!.character + 3) });
    await Ed.whenIdle();
    assert.equal(E.echo, 'New owner after relocation', 'a response for the old projection is silent');
    answer({ [HOVER]: { contents: 'fresh hover', range: range(1, position!.character, position!.character + 3) }, [SIG]: 'hold' });
    await key('K');
    assert.equal(E.echo, 'fresh hover');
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
    await until(() => E.echo === 'call(a, ‹b›)', 'the decoded signature page at the new caret');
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
    answer({ [COMPLETE]: [{ label: 'print', textEdit: edit }] });
    await command('completion-at-point');
    await key('RET');
    assert.match(E.echo, /around where it was asked/);
    assert.equal(note.text, exact);

    for (const result of [
      [{ label: 'print', additionalTextEdits: [{ range: edit.range }] }],
      [{ label: 'print', command: { title: 'server write', command: 'server-write' } }],
      [{ label: 'print', insertText: 'print', insertTextMode: 2 }],
      { items: [{ label: 'print' }], itemDefaults: { editRange: edit.range } },
    ]) {
      answer({ [COMPLETE]: result });
      place('priNT', 3);
      await command('completion-at-point');
      assert.match(E.corfu?.cands[0].ann ?? '', /read-only/);
      await key('RET');
      assert.match(E.echo, /read-only/);
      if (Array.isArray(result) && 'command' in result[0]) assert.match(E.echo, /server commands are not run/);
      assert.equal(note.text, exact);
    }
    assert.equal(sent('workspace/executeCommand').length, 0);

    const column = 'value = "😀"; '.length;
    answer({ [COMPLETE]: [{ label: 'print', textEdit: { range: range(0, column, column + 3), newText: 'print' } }] });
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

  test(`${surface}: snippet InsertReplaceEdit with out-of-order imports is one CRLF-preserving body edit`, async () => {
    const code = ['# start', 'value = "😀"; priNT', '# end'], name = `snippet-${surface}`;
    const { note, b, place } = await noteCase(name, false, code);
    const raw = ['Prose', '> - ~~~python', '>   ' + code[0], '  >   ' + code[1], '>   ' + code[2], '>   ~~~', 'Tail', ''].join('\r\n');
    note.text = raw; // Visiting decodes CRLF; exercise CRLF in the wire text and physical source.
    place('priNT', 3);
    const observer = Ed.makeFenceExcerpt(note, note.pt, `Observer ${surface}`);
    if (focused) await command('markdown-edit-code-body');
    const active = focused ? E.current : b;
    active.pt = active.text.indexOf('priNT') + 3;
    const start = 'value = "😀"; '.length;
    answer({ [COMPLETE]: [{
      label: 'print', insertTextFormat: 2,
      textEdit: {
        insert: range(1, start, start + 3), replace: range(1, start, start + 5),
        newText: 'print(${2:right}, ${1:left}, $1)\r\n$0done()',
      },
      additionalTextEdits: [
        { range: range(2, 0, 0), newText: 'import late\r\n' },
        { range: range(0, 0, 0), newText: 'import early\r\n' },
      ],
    }] });
    await command('completion-at-point');
    assert.equal(E.corfu?.cands[0].text, 'print');
    const request = sent(COMPLETE).at(-1)!;
    const uri = request.textDocument!.uri;
    assert.deepEqual(request.position, pos(1, start + 3));
    assert.equal(sent('textDocument/didOpen', uri).at(-1)?.textDocument?.text, code.join('\r\n'));
    Ed.feedKey('RET');
    await until(() => E.mini?.prompt === 'Snippet field 1 (left): ', 'first snippet field');
    await key('C-u');
    await key('z');
    await key('RET');
    assert.equal(E.mini?.prompt, 'Snippet field 2 (right): ');
    assert.equal(note.text, raw, 'neither the main edit nor imports are published while fields are open');
    await key('RET');

    const logical = ['import early', '# start', 'value = "😀"; print(right, z, z)', 'done()NT', 'import late', '# end'].join('\r\n');
    assert.equal(observer.text, logical, 'the second view observes the whole transaction');
    assert.equal(note.text, raw.replace('>   # start', '>   import early\r\n>   # start')
      .replace('priNT', 'print(right, z, z)\r\n>   done()NT').replace('>   # end', '>   import late\r\n>   # end'), E.echo);
    assert.equal(active.pt, active.text.indexOf('done()NT'), 'point is at $0, adjusted for preceding imports and CRLF');
    assert.equal(existsSync(fileURLToPath(uri)), false);
    await command('undo');
    assert.equal(note.text, raw, 'one undo restores the exact note, including quote prefixes and endings');
    assert.equal(observer.text, code.join('\r\n'));
  });

  test(`${surface}: completion rejects overlapping and invalid edits without an import or partial replacement`, async () => {
    const { note, place } = await noteCase(`invalid-completion-${surface}`, focused, ['"😀"; priNT', '# end']);
    const exact = note.text, ver = note.ver, start = '"😀"; '.length;
    const edit = { range: range(0, start, start + 3), newText: 'print' };
    const extra = { range: range(1, 0, 0), newText: 'import io\n' };
    for (const [textEdit, additional, reason] of [
      [edit, [{ range: range(0, start + 1, start + 2), newText: '?' }, extra], /overlap/],
      [edit, [extra, extra], /overlap/],
      [edit, [extra, { range: range(2, 0, 0), newText: 'prose?' }], /invalid range|last line/],
      [edit, [extra, { range: range(0, 2, 3), newText: '?' }], /invalid range|UTF-16/],
      [{ newText: 'print', insert: edit.range, replace: range(0, start + 1, start + 5) }, [extra], /prefix of its replace range/],
    ] as const) {
      place('priNT', 3);
      answer({ [COMPLETE]: [{ label: 'print', textEdit, additionalTextEdits: additional }] });
      await command('completion-at-point');
      assert.equal(E.corfu?.cands[0].text, 'print');
      await key('RET');
      assert.match(E.echo, reason);
      assert.equal(note.text, exact);
      assert.equal(note.ver, ver, 'reject before publishing any source revisions');
    }
    answer({ [COMPLETE]: [{ label: 'print', insertTextFormat: 2, insertText: 'p\r$0\nr', additionalTextEdits: [extra] }] });
    await command('completion-at-point');
    await key('RET');
    assert.match(E.echo, /tabstop splits/);
    assert.equal(note.ver, ver);
  });

  for (const where of ['primary', 'additional']) {
    for (const [field, value] of [['annotationId', 'confirmation-required'], ['snippet', { value: '$1' }]] as const) {
      test(`${surface}: completion refuses ${field} metadata on the ${where} edit`, async () => {
        const { note, place } = await noteCase(`${surface}-${where}-${field}`, focused, ['priNT', '# end']);
        const exact = note.text, ver = note.ver;
        const primary = { range: range(0, 0, 3), newText: 'print' };
        const additional = { range: range(1, 0, 0), newText: 'import io\n' };
        const metadata = { [field]: value };
        place('priNT', 3);
        answer({ [COMPLETE]: [{ label: 'print',
          textEdit: { ...primary, ...(where === 'primary' ? metadata : {}) },
          additionalTextEdits: [{ ...additional, ...(where === 'additional' ? metadata : {}) }],
        }] });
        await command('completion-at-point');
        assert.equal(E.corfu?.cands[0].text, 'print');
        await key('RET');
        assert.equal(note.text, exact, 'neither the completion nor its additional edit may run');
        assert.equal(note.ver, ver);
        assert.match(E.echo, /read-only/);
      });
    }
  }

  test(`${surface}: a pending snippet cannot edit another identical occurrence`, async () => {
    const { note } = await noteCase(`wrong-completion-${surface}`, false, ['pri!']);
    const exact = note.text + note.text;
    note.text = exact;
    const first = exact.indexOf('pri!') + 3, second = exact.lastIndexOf('pri!') + 3;
    note.pt = first;
    const other = focused ? Ed.makeFenceExcerpt(note, second, `Wrong ${surface}`) : note;
    if (focused) {
      await command('markdown-edit-code-body');
      E.current.pt = 3;
    }
    answer({ [COMPLETE]: [{
      label: 'print', insertText: '${1:field}$0', insertTextFormat: 2,
      additionalTextEdits: [{ range: range(0, 4, 4), newText: ' # import' }],
    }] });
    await command('completion-at-point');
    Ed.feedKey('RET');
    await until(() => E.mini?.prompt === 'Snippet field 1 (field): ', 'snippet field over original occurrence');
    if (focused) {
      other.pt = 3;
      Ed.setWindowBuffer(other, E.sel);
    } else {
      note.pt = second;
      Ed.frameEvent('point', E.frame, note);
    }
    await until(() => E.mini === null && E.running === 0, 'snippet prompt release');
    assert.match(E.echo, /changed|cancelled/i);
    assert.equal(note.text, exact, 'neither the original occurrence nor the second one may be edited');
  });
}

test('focused completion refuses an unused replace range outside the restriction', async () => {
  const { note, b } = await noteCase('completion-narrow-replace', true, ['priNT']);
  const exact = note.text, ver = note.ver;
  L.evalText('(evil-insert-state) (narrow-to-region 1 4) (goto-char 4)');
  answer({ [COMPLETE]: [{ label: 'print',
    textEdit: { insert: range(0, 0, 3), replace: range(0, 0, 5), newText: 'print' },
  }] });
  await command('completion-at-point');
  assert.equal(E.corfu?.cands[0].text, 'print');
  assert.deepEqual(sent(COMPLETE).at(-1)?.position, pos(0, 3));
  await key('RET');
  assert.equal(note.text, exact);
  assert.equal(note.ver, ver);
  assert.equal(b.pt, 3);
  assert.match(E.echo, /outside the accessible fence range/);
});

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
    // Advance the debounce clock, not the editor's input turns. Resetting the
    // fake timeout clock would silently discard an unrelated scheduled page.
    t.mock.method(Ed.host, 'idle', (f: () => void) => setImmediate(f));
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
  Ed.lsp.define('fake-markdown', ['markdown-mode'], [process.execPath, script, answers]);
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

const FORMAT = 'textDocument/formatting', REGION = 'textDocument/rangeFormatting';
const formatHistory = (b: unknown) =>
  (globalThis as typeof globalThis & { EdHistory: { nodes(b: unknown): { id: number }[] } }).EdHistory.nodes(b).map(n => n.id);

for (const region of [false, true]) test(`direct formatting call defers on the original ${region ? 'selection' : 'fence'}`, async () => {
  const { b, note } = await noteCase(`direct-format-${region}`, true, ['abc def']);
  const method = region ? REGION : FORMAT, cmd = region ? 'eglot-format-region' : 'eglot-format-buffer';
  answer({ [method]: [{ range: range(0, 0, 3), newText: 'ABC' }] });
  if (region) { b.pt = 0; b.mark = 3; b.markActive = true; }
  L.evalText(`(${cmd})`);
  await Ed.whenIdle();
  assert.equal(note.text.includes('ABC def'), true, E.echo);
  assert.equal(b.text, 'ABC def');
  if (region) assert.deepEqual(sent(method).at(-1)?.range, range(0, 0, 3));
});

test('direct region formatting cannot adopt a changed selection before the deferred command runs', async () => {
  const { b, note } = await noteCase('direct-format-replaced-selection', true, ['abc def']);
  const text = note.text, n = sent(REGION).length, history = formatHistory(note);
  answer({ [REGION]: [{ range: range(0, 0, 7), newText: 'wrong' }] });
  b.pt = 0; b.mark = 3; b.markActive = true;
  L.evalText('(eglot-format-region)');
  b.mark = 7;
  await Ed.whenIdle();
  assert.equal(sent(REGION).length, n); assert.equal(note.text, text);
  assert.deepEqual(formatHistory(note), history);
});

test('a late formatting reply cannot write or add undo after its fence reopens', async () => {
  const { b, note } = await noteCase('format-reopened-fence', true, ['unchanged']);
  const before = note.text, ver = note.ver, history = formatHistory(note), n = sent(FORMAT).length;
  answer({ [FORMAT]: 'hold' });
  Ed.feedKey('<cmd:eglot-format-buffer>');
  await until(() => sent(FORMAT).length === n + 1, 'held fence formatting request');
  const s = Ed.lsp.sessionOf(b), uri = sent(FORMAT).at(-1)!.textDocument!.uri;
  const opens = sent('textDocument/didOpen').length;
  L.call('eglot-mode', [-1]);
  L.call('eglot-mode', [1]);
  assert.equal(Ed.lsp.sessionOf(b), s);
  assert.equal(sent('textDocument/didClose', uri).length, 1);
  assert.equal(sent('textDocument/didOpen').length, opens + 1);
  s.conn.notify('test/reply', { method: FORMAT, index: 0, result: [{ range: range(0, 0, 9), newText: 'wrong' }] });
  await s.conn.request('test/barrier');
  await Ed.whenIdle();
  assert.equal(note.text, before, E.echo);
  assert.equal(note.ver, ver);
  assert.deepEqual(formatHistory(note), history);
});

test('a selection changed while the formatting server starts cannot substitute a larger range', async () => {
  const { note } = await noteCase('format-startup-selection', false, ['abc']);
  const before = note.text, history = formatHistory(note), n = sent(REGION).length;
  note.markActive = true; note.mark = note.pt + 1;
  answer({ [REGION]: [{ range: range(0, 1, 3), newText: 'BC' }] });
  let widened = false;
  trace.onSend = m => {
    if (m.method === 'initialize') { widened = true; note.mark = note.pt + 3; }
  };
  try { await command('eglot-format-region'); }
  finally { delete trace.onSend; }
  assert.ok(widened, 'changed the physical mark during on-demand preparation');
  assert.equal(sent(REGION).length, n, 'the substituted range never goes on the wire');
  assert.equal(note.text, before, E.echo);
  assert.deepEqual(formatHistory(note), history);
});

for (const nested of [false, true]) test(`list formatting edits only the selected ${nested ? 'fence' : 'real file'} range`, async t => {
  const files = Ed.host.files;
  const stamp = files.stamp;
  t.after(() => { files.stamp = stamp; });
  files.stamp = (file: string) => {
    const st = statSync(file, { throwIfNoEntry: false });
    return st && `${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}`;
  };
  const note = nested ? (await noteCase('format-list-fence', false, ['abc def'])).note :
    (await realCase('format-list-file', 'abc def\nother')).b;
  const before = note.text, start = before.indexOf('abc');
  const hit = { source: note, start, end: start + 7 };
  const list = Ed.makeExcerptList('Formatting occurrences', ['hit: ', hit, ' | ', hit]);
  Ed.setWindowBuffer(list);
  const select = () => { list.pt = list.text.lastIndexOf('abc') + 1; list.mark = list.pt + 2; list.markActive = true; };
  select();
  const whole = sent(FORMAT).length, history = formatHistory(note);
  await command('eglot-format-buffer');
  assert.match(E.echo, /format a range in the excerpt/);
  assert.equal(sent(FORMAT).length, whole);
  answer({ [REGION]: [{ range: range(0, 0, 3), newText: 'aBC' }] });
  await command('eglot-format-region');
  assert.match(E.echo, /outside the accessible fence range/i);
  assert.deepEqual(formatHistory(note), history);
  assert.equal(note.text, before);
  select();
  answer({ [REGION]: [{ range: range(0, 1, 3), newText: 'BC!' }] });
  await command('eglot-format-region');
  assert.deepEqual(sent(REGION).at(-1)?.range, range(0, 1, 3));
  assert.equal(note.text, before.replace('abc def', 'aBC! def'), E.echo);
  assert.equal(list.text, 'hit: aBC! def | aBC! def');
  assert.match(E.echo, /Formatted excerpt; source not saved/);
  await command('undo');
  assert.equal(note.text, before, E.echo);
});

test('formatting honors an inclusive Evil selection without accepting a block as a linear range', async () => {
  const { note, b } = await noteCase('format-visual', true, ['abc']);
  const before = note.text;
  b.pt = 0;
  await command('evil-visual-block');
  try {
    const count = sent(REGION).length, history = formatHistory(note);
    await command('eglot-format-region');
    assert.match(E.echo, /select one continuous range of code/i);
    assert.equal(sent(REGION).length, count);
    assert.deepEqual(formatHistory(note), history);
    await key('ESC');
    await command('evil-visual-char');
    await key('l'); // both endpoints are selected: a and b
    answer({ [REGION]: [{ range: range(0, 0, 2), newText: 'AB' }] });
    await command('eglot-format-region');
    assert.deepEqual(sent(REGION).at(-1)?.range, range(0, 0, 2));
    assert.equal(note.text, before.replace('abc', 'ABc'), E.echo);
  } finally { await key('ESC'); }
});

for (const focused of [false, true]) {
  const surface = focused ? 'focused' : 'inline';
  test(`${surface}: LSP formatting preserves the note's actual CRLF and nonuniform quote/list prefixes`, async () => {
    await Ed.lsp.shutdownAll();
    Ed.deleteOtherWindows(E.sel);
    answer({});
    Ed.lsp.define('fake-body', ['python-mode'], [process.execPath, script, answers]);
    const raw = ['Prose 😀', '> - ~~~python', '>   a="😀"', '  >   b=2', '>   ~~~', 'Tail', ''].join('\r\n');
    const note = L.call('find-file', [put(`format-${surface}.md`, raw)]);
    // Visiting decodes CRLF; exercise CRLF in the actual logical document too.
    note.text = raw;
    note.pt = raw.indexOf('b=2');
    const sibling = Ed.makeFenceExcerpt(note, note.pt, `Observer ${surface}`);
    if (focused) await command('markdown-edit-code-body');
    const b = E.current;
    assert.equal(sibling.text, 'a="😀"\r\nb=2');
    answer({ [FORMAT]: [
      { range: range(1, 1, 2), newText: ' = ' },
      { range: range(0, 1, 2), newText: ' = ' },
    ] });
    await command('eglot-format-buffer');
    assert.equal(note.text, raw.replace('a=', 'a = ').replace('b=', 'b = '), E.echo);
    assert.equal(sibling.text, 'a = "😀"\r\nb = 2');
    await command('undo');
    assert.equal(note.text, raw, 'one undo restores both original physical rows');
    assert.equal(sibling.text, 'a="😀"\r\nb=2');
    answer({ [FORMAT]: [{ range: { start: pos(0, 0), end: pos(1, 3) }, newText: 'a = "😀"\nb = 2' }] });
    await command('eglot-format-buffer');
    assert.equal(note.text, raw.replace('a=', 'a = ').replace('b=', 'b = '), 'whole-body LF response must not normalize the note');
    await command('undo');
    assert.equal(note.text, raw);

    const select = () => { b.pt = b.text.indexOf('b=2') + 1; b.mark = b.pt + 1; b.markActive = true; };
    select();
    const before = note.ver;
    // The change after trimming would fit, but the specified range does not.
    answer({ [REGION]: [{ range: range(1, 0, 3), newText: 'b = 2' }] });
    await command('eglot-format-region');
    assert.equal(note.ver, before, E.echo);
    assert.match(E.echo, /outside the accessible fence range/i);
    select();
    answer({ [REGION]: [{ range: range(1, 1, 2), newText: ' = ' }] });
    await command('eglot-format-region');
    assert.deepEqual(sent(REGION).at(-1)?.range, range(1, 1, 2));
    assert.equal(note.text, raw.replace('b=2', 'b = 2'), E.echo);
    await command('undo');
    assert.equal(note.text, raw);

    const ver = note.ver;
    for (const [invalid, reason] of [
      [{ range: range(0, 4, 5), newText: '?' }, /UTF-16/], // inside 😀
      [{ range: range(0, 99, 99), newText: 'x' }, /UTF-16/],
      [{ range: range(1, 0, 2), newText: 'three' }, /overlap/],
      [{ range: range(0, 0, 0), newText: '~~~\r\n' }, /fence|delimiter/i],
    ] as const) {
      answer({ [FORMAT]: [{ range: range(1, 1, 2), newText: ' = ' }, invalid] });
      await command('eglot-format-buffer');
      assert.equal(note.ver, ver, E.echo);
      assert.equal(note.text, raw);
      assert.match(E.echo, reason);
    }
    note.readOnly = true;
    answer({ [FORMAT]: [{ range: range(1, 1, 2), newText: ' = ' }] });
    await command('eglot-format-buffer');
    assert.equal(note.ver, ver);
    assert.match(E.echo, /read.only/i);
  });
}

test('a neutral completion restores markers but honors its explicit final tabstop', async () => {
  const { b, note, place } = await noteCase('neutral-completion', true, ['a']);
  place('a', 1);
  const bytes = note.text, ver = note.ver, mark = b.marker(0, 'before');
  answer({ [COMPLETE]: [{ label: 'apple', insertTextFormat: 2, textEdit: { range: range(0, 1, 1), newText: '$0a' },
    additionalTextEdits: [{ range: range(0, 0, 1), newText: '' }] }] });
  await command('completion-at-point');
  assert.equal(E.corfu?.cands[0].text, 'apple');
  await key('RET');
  assert.equal(note.text, bytes);
  assert.equal(note.ver, ver);
  assert.equal(b.pt, 0, E.echo);
  assert.deepEqual([mark.pos, !!mark.dead], [0, false]);
});

for (const focused of [false, true]) {
  test(`format publication checks the ${focused ? 'focused restriction' : 'inline source caret'} after edit hooks`, async () => {
    const { note, b } = await noteCase('format-publish-' + focused, focused, ['abc', 'second']);
    if (!focused) {
      note.text += note.text;
      note.pt = note.text.indexOf('abc');
    }
    const original = note.text, ver = note.ver, prev = Ed.hooks.checkEdit;
    const history = formatHistory(note);
    answer({ [FORMAT]: [{ range: range(0, 0, 3), newText: 'ABC' }] });
    let hooks = 0;
    Ed.hooks.checkEdit = (owner: unknown, _pos: number, _del: number, ins: string) => {
      if (owner !== note || ins !== 'ABC') return;
      hooks++;
      if (focused) Ed.restrictBuffer(b, b.text.indexOf('second'), b.text.length);
      else note.pt = note.text.lastIndexOf('abc');
    };
    try { await command('eglot-format-buffer'); }
    finally { Ed.hooks.checkEdit = prev; }
    assert.equal(hooks, 1, E.echo);
    assert.equal(note.text, original, E.echo);
    assert.equal(note.ver, ver);
    assert.deepEqual(formatHistory(note), history);
    assert.match(E.echo, /changed|cancelled/i);
  });

  test(`format publication checks the ${focused ? 'focused' : 'inline'} range after edit hooks`, async () => {
    const { note, b } = await noteCase('format-commit-selection-' + focused, focused, ['abc']);
    const before = note.text, history = formatHistory(note), prev = Ed.hooks.checkEdit;
    b.pt = b.text.indexOf('abc'); b.mark = b.pt + 3; b.markActive = true;
    answer({ [REGION]: [{ range: range(0, 0, 3), newText: 'ABC' }] });
    Ed.hooks.checkEdit = (owner: unknown) => { if (owner === note) b.mark = b.pt + 1; };
    try { await command('eglot-format-region'); }
    finally { Ed.hooks.checkEdit = prev; }
    assert.equal(note.text, before, E.echo);
    assert.deepEqual(formatHistory(note), history);
    assert.match(E.echo, /selection changed/);
  });
}

test('checked publication revalidates the allocated URI after source edit hooks', async () => {
  const { note } = await noteCase('format-commit-collision', true, ['code']);
  await command('eglot');
  const conn = Ed.lsp.sessionOf(E.current);
  await Ed.lsp.ready(conn);
  const doc = sent('textDocument/didOpen').at(-1)!.textDocument!;
  const exact = note.text, orig = Ed.hooks.checkEdit;
  Ed.hooks.checkEdit = () => writeFileSync(fileURLToPath(doc.uri), 'real file at allocated path');
  try {
    answer({ [FORMAT]: [{ range: range(0, 0, 4), newText: 'changed' }] });
    await command('eglot-format-buffer');
    assert.ok(existsSync(fileURLToPath(doc.uri)), 'collision occurred between planning and publication');
    assert.equal(note.text, exact, E.echo);
    assert.equal(sent('textDocument/didClose', doc.uri).length, 1);
  } finally { Ed.hooks.checkEdit = orig; }
});

test('review 1: a whole-body format keeps shifted rows, their prefix and EOL, and both views’ markers', async () => {
  await Ed.lsp.shutdownAll();
  Ed.deleteOtherWindows(E.sel);
  answer({});
  Ed.lsp.define('fake-body', ['python-mode'], [process.execPath, script, answers]);
  const opener = '> ~~~python\r\n', closer = '\r\n> ~~~\r\n';
  const raw = opener + '> a\r\n  > keep\n> z' + closer;
  const note = L.call('find-file', [put('format-shifted-row.md', raw)]);
  note.text = raw;
  note.pt = raw.indexOf('keep') + 1;
  const sibling = Ed.makeFenceExcerpt(note, note.pt, 'Observer of shifted row');
  await command('markdown-edit-code-body');
  const b = E.current;
  const logical = 'a\r\nkeep\nz';
  assert.equal(b.text, logical);
  const offset = logical.indexOf('keep') + 2;
  const markers = [b.marker(offset, 'before'), sibling.marker(offset, 'after')];
  answer({ [FORMAT]: [{ range: { start: pos(0, 0), end: pos(2, 1) }, newText: 'A\nnew\nkeep\nZ' }] });
  await command('eglot-format-buffer');
  const formatted = 'A\r\nnew\r\nkeep\nZ';
  assert.equal(note.text, opener + '> A\r\n> new\r\n  > keep\n> Z' + closer, E.echo);
  assert.equal(b.text, formatted);
  assert.equal(sibling.text, formatted);
  assert.deepEqual(markers.map(m => [m.pos, !!m.dead]), markers.map(() => [formatted.indexOf('keep') + 2, false]));
  await command('undo');
  assert.equal(note.text, raw);
  assert.deepEqual(markers.map(m => [m.pos, !!m.dead]), markers.map(() => [offset, false]));

  answer({ [FORMAT]: [{ range: { start: pos(0, 0), end: pos(2, 1) }, newText: 'a\nkeep\nz\n' }] });
  await command('eglot-format-buffer');
  assert.equal(b.text, logical + '\r\n', E.echo);
  assert.equal(note.text, raw.slice(0, -closer.length) + '\r\n> ' + closer);
});

test('review 2: formatting extends a compact quote prefix without dropping its indentation', async () => {
  await Ed.lsp.shutdownAll();
  Ed.deleteOtherWindows(E.sel);
  answer({});
  Ed.lsp.define('fake-body', ['python-mode'], [process.execPath, script, answers]);
  const opener = '> ~~~python\n', closer = '\n> ~~~\n';
  const raw = opener + '  >x' + closer;
  const note = L.call('find-file', [put('format-compact-prefix.md', raw)]);
  note.pt = raw.indexOf('x');
  await command('markdown-edit-code-body');
  const b = E.current;
  assert.equal(b.text, 'x');
  answer({ [FORMAT]: [{ range: range(0, 0, 0), newText: ' ' }] });
  await command('eglot-format-buffer');
  assert.equal(note.text, opener + '  >  x' + closer, E.echo);
  assert.equal(b.text, ' x');
  await command('undo');
  assert.equal(note.text, raw);
});

test('snippet 12: real completion renders mirrors and places point at $0 after earlier edits', async () => {
  const exact = 'Header\npri!\n';
  const { b } = await realCase('real-snippet-mirrors', exact);
  b.pt = exact.indexOf('!');
  answer({ [COMPLETE]: [{
    label: 'print', insertTextFormat: 2, insertText: '${1:x} = $1;$0tail',
    additionalTextEdits: [{ range: range(0, 0, 0), newText: 'Import\n' }],
  }] });
  await command('completion-at-point');
  assert.equal(b.text, 'Import\nHeader\nx = x;tail!\n');
  assert.equal(b.pt, b.text.indexOf('tail'));
  await command('undo');
  assert.equal(b.text, exact);
});

test('snippet 12: real completion refuses a final tabstop inside CRLF', async () => {
  const exact = 'pri!\n';
  const { b } = await realCase('real-snippet-boundary', exact);
  b.pt = exact.indexOf('!');
  answer({ [COMPLETE]: [{ label: 'print', insertTextFormat: 2, insertText: 'p\r$0\nr' }] });
  await command('completion-at-point');
  assert.equal(b.text, exact);
  assert.match(E.echo, /tabstop splits/);
});

for (const surface of ['real', 'inline', 'focused'] as const) {
  test(`snippet 13: ${surface} completion refuses a transform without prompts or edits`, async () => {
    const { b, note } = surface === 'real'
      ? { ...await realCase('real-snippet-transform', 'pri!\n'), note: undefined }
      : await noteCase(`${surface}-snippet-transform`, surface === 'focused', ['pri!']);
    const source = note ?? b, exact = source.text, version = source.ver;
    b.pt = b.text.indexOf('pri!') + 3;
    answer({ [COMPLETE]: [{
      label: 'print', insertTextFormat: 2, insertText: '${1:foo}-${1/(.*)/X/}',
      additionalTextEdits: [{ range: range(0, 4, 4), newText: ' # import' }],
    }, { label: 'printf' }] });
    await command('completion-at-point');
    assert.equal(E.corfu?.cands[0].text, 'print');
    try {
      await key('RET');
      assert.equal(E.mini?.prompt ?? null, null, 'unsupported syntax must be refused before reading any field');
      assert.equal(source.text, exact);
      assert.equal(source.ver, version);
      assert.match(E.echo, /read-only.*snippet/i);
    } finally { if (E.mini) await key('ESC'); }
  });
}

for (const focused of [false, true]) {
  const surface = focused ? 'focused' : 'inline';
  for (const [part, insertText, want, firstKeys, second] of [
    ['explicit empty', '${1:name} = $1', ' = ', ['C-u'], false],
    ['discarded nested field', '${1:${2:x}}', 'z', ['C-u', 'z'], false],
    ['kept nested default', '${1:${2:x}}', 'y', [], true],
    ['surviving mirror', '${1:${2:x}}-$2', 'z-y', ['C-u', 'z'], true],
  ] as const) {
    test(`snippet 14: ${surface} completion handles ${part}`, async () => {
      const { note, place } = await noteCase(`${surface}-snippet-${part.replaceAll(' ', '-')}`, focused, ['pri!']);
      const exact = note.text;
      place('pri!', 3);
      answer({ [COMPLETE]: [{ label: 'print', insertTextFormat: 2, insertText }] });
      await command('completion-at-point');
      try {
        await key('RET');
        assert.match(E.mini?.prompt ?? '', /^Snippet field 1 /);
        for (const k of firstKeys) await key(k);
        await key('RET');
        if (second) {
          assert.match(E.mini?.prompt ?? '', /^Snippet field 2 /);
          await key('C-u');
          await key('y');
          await key('RET');
        }
        assert.equal(E.mini?.prompt ?? null, null, 'only reachable fields may be prompted');
        assert.equal(note.text, exact.replace('pri!', want + '!'));
      } finally { if (E.mini) await key('ESC'); }
    });
  }

  test(`${surface}: a completed function goes in with empty parentheses and asks for no parameter`, async () => {
    const { note, place } = await noteCase(`${surface}-call`, focused, ['pri!']);
    const exact = note.text;
    place('pri!', 3);
    answer({ [COMPLETE]: [{ label: 'print', kind: 3, insertTextFormat: 2, insertText: 'print(${1:value})$0' }] });
    await command('completion-at-point');
    await key('RET');
    assert.equal(E.mini, null);
    assert.equal(note.text, exact.replace('pri!', 'print()!'));
    assert.equal(E.current.text.slice(E.current.pt - 6, E.current.pt + 2), 'print()!');
  });

  for (const cause of ['window change', 'fence retirement'] as const) {
    test(`snippet 15: ${surface} field closes without input on ${cause}`, async () => {
      const { note, place } = await noteCase(`${surface}-snippet-${cause.replaceAll(' ', '-')}`, focused, ['pri!']);
      const other = Ed.splitWindow(E.sel, 'above');
      place('pri!', 3);
      answer({ [COMPLETE]: [{
        label: 'print', insertTextFormat: 2, insertText: '${1:field}$0',
        additionalTextEdits: [{ range: range(0, 4, 4), newText: ' # import' }],
      }] });
      await command('completion-at-point');
      try {
        await key('RET');
        assert.match(E.mini?.prompt ?? '', /^Snippet field 1 /);
        const exact = cause === 'window change' ? note.text : note.text.replace('```python', 'not a fence');
        const ver = note.ver;
        if (cause === 'window change') Ed.selectWindow(other);
        else note.text = exact;
        await until(() => E.mini === null && E.running === 0, `snippet release after ${cause}`, 500);
        assert.equal(note.text, exact);
        if (cause === 'window change') assert.equal(note.ver, ver);
      } finally { if (E.mini) await key('ESC'); }
    });
  }
}
