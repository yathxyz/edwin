import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { bodyProject } from './lsp-body-project.mts';
import type { Edwin } from './headless.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, L, put, sent, until, opened, command, close } = await bodyProject(mode);
after(close);
const ev = (text: string) => L.evalText(text);
const keys = async (text: string) => {
  for (const key of Ed.kbd(text).split(' ')) Ed.feedKey(key);
  await Ed.whenIdle();
};
const groups = (buffer: Edwin) => (globalThis as typeof globalThis & { EdHistory: Edwin }).EdHistory.nodes(buffer).length;
const server = put('rectangle-lsp.cjs', String.raw`
let input = Buffer.alloc(0);
process.stdin.on('data', chunk => {
  input = Buffer.concat([input, chunk]);
  for (;;) {
    const head = input.indexOf('\r\n\r\n');
    if (head < 0) return;
    const size = Number(/Content-Length: (\d+)/i.exec(input.subarray(0, head).toString('ascii'))[1]);
    if (input.length < head + 4 + size) return;
    const { id, method } = JSON.parse(input.subarray(head + 4, head + 4 + size));
    input = input.subarray(head + 4 + size);
    if (method === 'exit') process.exit(0);
    if (id === undefined) continue;
    const result = method === 'initialize' ? { capabilities: { textDocumentSync: 1 } } : null;
    const reply = JSON.stringify({ jsonrpc: '2.0', id, result });
    process.stdout.write('Content-Length: ' + Buffer.byteLength(reply) + '\r\n\r\n' + reply);
  }
});`);
const prefix = 'outside\n```python\n', suffix = '\n```\nafter\n';
let count = 0;
async function openFence(body: string, focused: boolean, at: number) {
  await Ed.lsp.shutdownAll();
  Ed.deleteOtherWindows(E.sel);
  Ed.lsp.define('fake-rectangle', ['python-mode'], [process.execPath, server]);
  const note = prefix + body + suffix;
  const source = L.call('find-file', [put(`rectangle-${++count}.md`, note)]);
  const main = E.sel;
  source.pt = prefix.length + at;
  if (focused) await command('markdown-edit-code-body');
  const origin = E.sel, b = E.current;
  if (focused) assert.notEqual(origin, main, E.echo);
  b.pt = (focused ? 0 : prefix.length) + at;
  await command('eglot');
  const session = Ed.lsp.sessionOf(b);
  assert.ok(session, E.echo);
  await Ed.lsp.ready(session);
  const doc = await opened('python');
  assert.equal(doc.text, body);
  ev('(evil-normal-state)');
  return { source, main, origin, b, note, doc, base: focused ? 0 : prefix.length };
}

for (const focused of [false, true]) {
  const surface = focused ? 'focused' : 'inline';
  test(`${surface}: Visual append preflights every row and publishes the padded copy to LSP`, async () => {
    const body = 'abcde alpha\nq\nabcde charlie';
    const { source, main, origin, b, note, doc, base } = await openFence(body, focused, 1);
    const sibling = Ed.splitWindow(origin, 'right');
    sibling.pt = base + body.indexOf('charlie');
    if (focused) ev(`(narrow-to-region 2 ${body.length})`);
    const place = () => { b.pt = base + 1; };
    const revisions = () => sent('textDocument/didChange', doc.uri);
    const q = note.indexOf('\nq\n') + 1;
    Ed.selectWindow(main);
    ev(`(put-text-property ${q + 1} ${q + 2} 'read-only #t)`);
    // At end of the short row, insertions at the protected boundary are legal;
    // protect the actual insertion site on the last row, inside its run.
    const last = note.lastIndexOf('abcde');
    ev(`(put-text-property ${last + 1} ${last + 6} 'read-only #t)`);
    Ed.selectWindow(origin);
    const before = groups(source), changes = revisions().length;
    place(); await keys('C-v 2 j l A');
    assert.match(E.echo, /read.only/i);
    assert.equal(source.text, note);
    assert.equal(groups(source), before);
    assert.equal(revisions().length, changes);
    await keys('ESC');
    Ed.selectWindow(main);
    ev(`(put-text-property ${q + 1} ${q + 2} 'read-only #f) (put-text-property ${last + 1} ${last + 6} 'read-only #f)`);
    Ed.selectWindow(origin);
    place(); await keys('C-v 2 j l A X ESC');
    const result = 'abcXde alpha\nq  X\nabcXde charlie';
    assert.equal(source.text, prefix + result + suffix, E.echo);
    assert.equal(sibling.buffer, b);
    assert.equal(b.text.slice(sibling.pt, sibling.pt + 7), 'charlie');
    await until(() => revisions().some(m => m.contentChanges?.[0]?.text === result), 'replicated edit on the attached document');
    assert.ok(revisions().every(m => m.contentChanges?.every(c => !c.text.includes('outside'))));
    await command('undo');
    assert.equal(source.text, prefix + 'abcXde alpha\nq\nabcde charlie' + suffix);
    await command('undo');
    assert.equal(source.text, note);
  });

  test(`${surface}: a rejected block replacement changes neither text nor registers`, async () => {
    const body = 'abcd one\nabcd two';
    const { source, main, origin, b, note, base } = await openFence(body, focused, 1);
    ev('(evil-set-register #\\a "K\\nY" \'block) (evil-set-register #\\" "untouched")');
    const second = note.lastIndexOf('abcd');
    Ed.selectWindow(main); ev(`(put-text-property ${second + 2} ${second + 4} 'read-only #t)`);
    Ed.selectWindow(origin);
    b.pt = base + 1;
    const before = groups(source);
    await keys('C-v j l " a p');
    assert.match(E.echo, /read.only/i);
    assert.equal(source.text, note);
    assert.equal(groups(source), before);
    assert.equal(ev('(evil-get-register #\\")'), 'untouched');
    if (b.visual) await keys('ESC');
  });
}

test('ordinary Visual block insert retains one anchored rectangle per editing cursor', async () => {
  Ed.deleteOtherWindows(E.sel);
  const b = Ed.getBufferCreate('rectangle-cursors.txt');
  Ed.setWindowBuffer(b); b.text = 'ab\ncd\nef\ngh\n'; b.pt = 0;
  ev('(evil-normal-state) (add-cursor 7)');
  await keys('C-v j I X ESC');
  assert.equal(b.text, 'Xab\nXcd\nXef\nXgh\n', E.echo);
  assert.equal(ev('(vector-length (vector-ref (cursor-set) 1))'), 2);
  await command('undo');
  assert.equal(b.text, 'ab\ncd\nef\ngh\n');
});

test('a block insertion is cancelled by a window round trip before Escape', async () => {
  Ed.deleteOtherWindows(E.sel);
  const b = Ed.getBufferCreate('rectangle-window.txt');
  Ed.setWindowBuffer(b); b.text = 'ab\ncd\n'; b.pt = 0;
  const origin = E.sel, sibling = Ed.splitWindow(origin, 'right');
  ev('(evil-normal-state)');
  await keys('C-v j I X');
  assert.equal(b.text, 'Xab\ncd\n', E.echo);
  Ed.selectWindow(sibling); Ed.selectWindow(origin);
  await keys('ESC');
  assert.match(E.echo, /window changed/i);
  assert.equal(b.text, 'Xab\ncd\n');
});

test('display tabs and CRLF stay outside the replaced parts of a block', async () => {
  Ed.deleteOtherWindows(E.sel);
  const b = Ed.getBufferCreate('rectangle-display.txt');
  Ed.setWindowBuffer(b);
  b.text = '\tabc\r\nq\r\n12345678abc\r\n'; b.pt = 1;
  ev('(evil-normal-state)');
  await keys('C-v 2 j d');
  assert.equal(b.text, '\tbc\r\nq\r\n12345678bc\r\n', E.echo);
  await command('undo');
  assert.equal(b.text, '\tabc\r\nq\r\n12345678abc\r\n');
});

test('a block replace awaiting its character cannot use a later revision', async () => {
  Ed.deleteOtherWindows(E.sel);
  const b = Ed.getBufferCreate('rectangle-revision.txt');
  Ed.setWindowBuffer(b); b.text = 'abc\nabc\n'; b.pt = 0;
  ev('(evil-normal-state)');
  await keys('C-v j r');
  Ed.applyOps(b, [[b.text.length, 0, 'later\n']], 'remote');
  await keys('X');
  assert.match(E.echo, /edit target changed/i);
  assert.equal(b.text, 'abc\nabc\nlater\n');
});

test('block insertion, append and change in an excerpt list ask to visit the source', async () => {
  Ed.deleteOtherWindows(E.sel);
  const source = Ed.getBufferCreate('rectangle-list-source.txt'), text = 'left\nright\n';
  source.text = text;
  const view = L.call('compose-excerpts', ['Rectangle List', L.list([source, 1, text.length + 1])]);
  Ed.setWindowBuffer(view); view.pt = 0;
  ev('(evil-normal-state)');
  const before = groups(source);
  assert.equal(view.readOnly, false);
  for (const key of ['I', 'A', 'c']) {
    await keys('ESC'); view.pt = 0;
    await keys(`C-v j ${key}`);
    assert.match(E.echo, /Visit the source.*visual block/i);
    assert.notEqual(view.evilState, 'insert');
  }
  assert.equal(view.text, text);
  assert.equal(source.text, text);
  assert.equal(groups(source), before);
});
