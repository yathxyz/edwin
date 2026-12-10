import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import type { Edwin } from './headless.mts';
import { bodyProject } from './lsp-body-project.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, L, put, sent, until, command, close } = await bodyProject(mode);
after(close);
const server = put('cursor-table-server.cjs', String.raw`
let input = Buffer.alloc(0);
const send = message => {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
  process.stdout.write('Content-Length: ' + body.length + '\r\n\r\n');
  process.stdout.write(body);
};
process.stdin.on('data', chunk => {
  input = Buffer.concat([input, chunk]);
  for (;;) {
    const head = input.indexOf('\r\n\r\n');
    if (head < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(input.subarray(0, head).toString('ascii'))[1]);
    if (input.length < head + 4 + length) return;
    const { method, id, params } = JSON.parse(input.subarray(head + 4, head + 4 + length));
    input = input.subarray(head + 4 + length);
    if (method === 'exit') process.exit(0);
    if (method === 'textDocument/didOpen' || method === 'textDocument/didChange') {
      const { uri, version } = params.textDocument;
      const lines = (params.contentChanges?.[0].text ?? params.textDocument.text).split('\n');
      const line = lines.findIndex(row => row.includes('sentinel'));
      const character = lines[line]?.indexOf('sentinel');
      send({ method: 'textDocument/publishDiagnostics', params: { uri, version, diagnostics: line < 0 ? [] : [{
        range: { start: { line, character }, end: { line, character: character + 'sentinel'.length } },
        message: 'sentinel at version ' + version,
      }] } });
    }
    if (id !== undefined) send({ id, result: method === 'initialize' ? {
      capabilities: { textDocumentSync: 1, hoverProvider: true },
    } : method === 'textDocument/hover' ? { contents: 'fence hover' } : null });
  }
});
`);
Ed.lsp.define('fake-body-cursor-table', ['scheme-mode'], [process.execPath, server]);

const OPEN = 'textDocument/didOpen', CHANGE = 'textDocument/didChange', HOVER = 'textDocument/hover';
const key = async (k: string) => { Ed.feedKey(k); await Ed.whenIdle(); };
const ev = (code: string) => { L.resetOps(); return L.evalText(code); };
const point = (b: Edwin, part: string) => {
  const p = b.text.indexOf(part);
  assert.notEqual(p, -1, part);
  return p;
};
const cursors = () => L.arr(ev('(cursors)')).map((cursor: unknown) => L.arr(cursor));
const cursorState = (pt: number, mark: number | false, primary: boolean) =>
  [pt + 1, mark === false ? false : mark + 1, mark !== false, primary];
const prose = 'target before\n\n', opener = '  ~~~scheme\n';
const noteText = (lines: string[]) => prose + opener + lines.map(line => '  ' + line + '\n').join('') + '  ~~~\n\ntarget after\n';

async function openFence(name: string, excerpt: boolean, lines: string[], at: string) {
  Ed.deleteOtherWindows(E.sel);
  const note = L.call('find-file', [put(name + '.md', noteText(lines))]);
  note.pt = point(note, at);
  if (excerpt) await command('markdown-edit-code-body');
  const b = E.current;
  if (excerpt) {
    assert.notEqual(b, note, E.echo);
    assert.equal(b.file, null);
  } else assert.equal(b, note);
  const window = E.sel;
  const before = sent(OPEN).length;
  await command('eglot');
  const session = Ed.lsp.sessionOf(b);
  assert.ok(session, E.echo);
  await Ed.lsp.ready(session);
  const opened = sent(OPEN).slice(before).find(m => m.textDocument?.languageId === 'scheme')?.textDocument;
  assert.ok(opened, E.echo);
  const uri = opened.uri;
  assert.notEqual(uri, pathToFileURL(note.file).href);
  assert.equal(opened.text, lines.join('\n'));

  const checkText = (code: string[]) => {
    assert.equal(note.text, noteText(code));
    if (excerpt) assert.equal(b.text, code.join('\n'));
    assert.equal(E.current, b);
    assert.equal(E.sel, window);
  };
  const checkDiagnostics = async (version: number) => {
    const message = 'sentinel at version ' + version;
    await until(() => Ed.lsp.diagnostics(note).some((d: { message: string }) => d.message === message), message);
    for (const surface of new Set([note, b])) {
      const start = point(surface, 'sentinel');
      assert.deepEqual(Ed.lsp.diagnostics(surface).map((d: { start: number; end: number; message: string }) =>
        [d.start, d.end, d.message]), [[start, start + 'sentinel'.length, message]]);
    }
  };
  const changes = () => {
    Ed.lsp.flush(note);
    return sent(CHANGE, uri);
  };
  const checkChange = async (code: string[]) => {
    const [change, ...extra] = changes();
    assert.deepEqual(extra, []);
    assert.ok(typeof change?.textDocument?.version === 'number');
    assert.deepEqual(change?.contentChanges, [{ text: code.join('\n') }]);
    await checkDiagnostics(change.textDocument.version);
  };
  const checkHover = async (line: number, character: number) => {
    const pt = b.pt, before = sent(HOVER, uri).length;
    await command('eldoc');
    assert.equal(sent(HOVER, uri).length, before + 1, E.echo);
    assert.deepEqual(sent(HOVER, uri).at(-1)?.position, { line, character });
    assert.equal(b.pt, pt);
    assert.equal(Ed.lsp.sessionOf(b), session);
    assert.equal(sent(OPEN, uri).length, 1);
    assert.equal(sent('textDocument/didClose', uri).length, 0);
  };
  assert.ok(typeof opened.version === 'number');
  await checkDiagnostics(opened.version);
  return { b, checkText, changes, checkChange, checkHover };
}

for (const excerpt of [false, true]) {
  const surface = excerpt ? 'excerpt' : 'inline';
  test(`${surface}: incremental search remains in the LSP document and publishes no change`, async t => {
    t.after(() => Ed.lsp.shutdownAll());
    const start = ['(display "😀 sentinel")', '(target first)'];
    const { b, checkText, changes, checkHover } = await openFence(surface + '-search', excerpt, start, 'sentinel');
    ev('(evil-emacs-state)');
    b.pt = point(b, 'sentinel');
    await key('<cmd:isearch-forward>');
    for (const k of 'target') await key(k);
    await key('RET');
    checkText(start);
    assert.equal(b.pt, point(b, 'target first') + 'target'.length);
    assert.deepEqual(changes(), []);
    await checkHover(1, 7);
  });

  test(`${surface}: query-replace and Ex publish only committed logical edits to the server`, async t => {
    t.after(() => Ed.lsp.shutdownAll());
    const start = ['(list sentinel sentinel sentinel)'];
    const { b, checkText, changes, checkChange, checkHover } = await openFence(surface + '-replace', excerpt, start, 'sentinel');
    ev('(evil-emacs-state)');
    await key('<cmd:query-replace>');
    for (const k of [...'sentinel', 'RET', ...'first', 'RET', 'y', 'q']) await key(k);
    const queried = ['(list first sentinel sentinel)'];
    checkText(queried);
    await checkChange(queried);
    ev('(evil-normal-state)');
    for (const k of [...':%s/sentinel/final/gc', 'RET', 'y', 'C-g']) await key(k);
    checkText(queried);
    assert.equal(changes().length, 1);
    for (const k of [...':%s/sentinel/final/gc', 'RET', 'a']) await key(k);
    const replaced = ['(list first final final)'];
    checkText(replaced);
    const sentChanges = changes();
    assert.equal(sentChanges.length, 2);
    assert.deepEqual(sentChanges[1].contentChanges, [{ text: replaced[0] }]);
    b.pt = point(b, 'final');
    await checkHover(0, 12);
  });

  test(`${surface}: indentation publishes one logical revision to the attached server`, async t => {
    t.after(() => Ed.lsp.shutdownAll());
    const { checkText, checkChange } = await openFence(surface + '-indent', excerpt, ['(begin', 'sentinel)'], '(begin');
    ev('(evil-normal-state)');
    await key('='); await key('j');
    const expected = ['(begin', '  sentinel)'];
    checkText(expected);
    await checkChange(expected);
  });

  test(`${surface}: fill-paragraph sends only the wrapped logical document to the attached server`, async t => {
    t.after(() => Ed.lsp.shutdownAll());
    const { checkText, checkChange } = await openFence(surface + '-fill', excerpt,
      [';; sentinel alpha beta gamma', ';; delta'], 'sentinel');
    ev('(set! fill-column 16)');
    try {
      await command('fill-paragraph');
      const expected = [';; sentinel', ';; alpha beta', ';; gamma delta'];
      checkText(expected);
      await checkChange(expected);
    } finally { ev('(set! fill-column 70)'); }
  });

  test(`${surface}: transpose-words commits one logical edit to an attached document`, async t => {
    t.after(() => Ed.lsp.shutdownAll());
    const { b, checkText, checkChange } = await openFence(surface + '-transpose', excerpt,
      ['sentinel alpha'], 'sentinel');
    ev('(evil-emacs-state)');
    b.pt = point(b, 'sentinel') + 'sentinel'.length;
    await command('transpose-words');
    const expected = ['alpha sentinel'];
    checkText(expected);
    await checkChange(expected);
  });

  test(`${surface}: Vim search stays inside the attached logical document`, async t => {
    t.after(() => Ed.lsp.shutdownAll());
    const start = ['(list sentinel target)', '(target)'];
    const { b, checkText, changes, checkHover } = await openFence(surface + '-vim-search', excerpt, start, 'sentinel');
    ev('(evil-normal-state)');
    for (const k of [...'/target', 'RET']) await key(k);
    assert.equal(b.pt, point(b, 'target)'), E.echo);
    await key('n');
    assert.equal(b.pt, point(b, '(target)') + 1);
    await key('n');
    assert.equal(b.pt, point(b, 'target)'), E.echo);
    checkText(start);
    assert.deepEqual(changes(), []);
    await checkHover(0, 15);
  });

  test(`${surface}: occur and highlight-all enumerate only the attached logical document`, async t => {
    t.after(() => Ed.lsp.shutdownAll());
    const start = ['(list sentinel target)', '(target)'];
    const { b, checkText, changes, checkHover } = await openFence(surface + '-search-reports', excerpt, start, 'sentinel');
    ev('(evil-emacs-state)');
    await key('<cmd:highlight-all>');
    for (const k of [...'target', 'RET']) await key(k);
    assert.equal(Ed.windowState(E.sel).opts.search.spans.length, 2, E.echo);
    await key('<cmd:occur>');
    for (const k of [...'target', 'RET']) await key(k);
    assert.deepEqual(Ed.miniCandidates(), ['1: (list sentinel target)', '2: (target)'], E.echo);
    await key('C-n');
    await key('RET');
    assert.equal(b.pt, point(b, '(target)') + 1);
    checkText(start);
    assert.deepEqual(changes(), []);
    await checkHover(1, 1);
  });

  test(`${surface}: cursor sets use visible coordinates without granting a fence edit`, async t => {
    t.after(() => Ed.lsp.shutdownAll());
    const start = ['(display "😀 sentinel")', '  target first', '  target second', '  target third'];
    const { b, checkText, changes, checkChange, checkHover } = await openFence(surface + '-cursors', excerpt, start, 'target first');
    ev('(evil-emacs-state)');
    const [first, second, third] = ['first', 'second', 'third'].map(s => point(b, `target ${s}`));
    const match = (p: number, primary = false) => cursorState(p + 'target'.length, p, primary);
    b.pt = first + 'target'.length;
    await command('cursor-add-next-match');
    assert.deepEqual(cursors(), [match(first, true), match(second)]);
    await command('cursor-skip-match');
    assert.deepEqual(cursors(), [match(first, true), match(third)]);
    await command('cursor-add-all-matches');
    assert.deepEqual(cursors(), excerpt ? [match(first, true), match(second), match(third)] :
      [match(first, true), match(point(b, 'target before')), match(second), match(third), match(point(b, 'target after'))]);
    const rejectedEdit = async () => {
      const positions = cursors();
      await key('x');
      assert.match(E.echo, /one active caret|multiple.cursor editing is not available in a fence view/i);
      assert.deepEqual(cursors(), positions, 'refusal leaves the primary point and other carets in place');
      checkText(start);
      assert.deepEqual(changes(), []);
      await key('C-g');
      assert.equal(cursors().length, 1);
    };
    await rejectedEdit();

    b.pt = first;
    ev(`(set-mark ${third + 2})`);
    await command('cursor-add-region-lines');
    assert.deepEqual(cursors(), [cursorState(first, false, true), cursorState(second, false, false), cursorState(third, false, false)]);
    await rejectedEdit();
    await key('x');
    const edited = [start[0], '  xtarget first', ...start.slice(2)];
    checkText(edited);
    assert.equal(b.pt, first + 1);
    await checkChange(edited);
    await checkHover(1, 3);
  });

  test(`${surface}: TAB and Markdown alignment preserve table-shaped Scheme code and its server`, async t => {
    t.after(() => Ed.lsp.shutdownAll());
    const start = ['(begin', 'sentinel|Count', '---|---:', 'Long label|100', ')'];
    const { b, checkText, changes, checkChange, checkHover } = await openFence(surface + '-table', excerpt, start, 'sentinel');
    ev('(evil-normal-state)');
    b.pt = point(b, 'sentinel');
    await key('i');
    await key('TAB');
    const indented = [start[0], '  sentinel|Count', ...start.slice(2)];
    checkText(indented);
    assert.equal(b.pt, point(b, 'sentinel'), 'TAB moves point past only the Scheme indentation');
    await checkChange(indented);
    await checkHover(1, 2);
    await key('ESC');

    b.pt = point(b, 'sentinel');
    await command('markdown-tab');
    checkText(indented);
    assert.equal(changes().length, 1, 'Markdown alignment cannot publish a body rewrite');
    if (!excerpt) {
      // The note's explicit Markdown command may fold the fence, but not format it.
      assert.equal(b.pt, point(b, '  ~~~scheme'));
      await command('markdown-tab'); // Reopen before checking logical point.
    } else assert.equal(b.pt, point(b, 'sentinel'));
    b.pt = point(b, 'sentinel');
    await checkHover(1, 2);
  });
}
