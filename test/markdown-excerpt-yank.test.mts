import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { bodyProject } from './lsp-body-project.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, L, put, sent, until, command, close } = await bodyProject(mode);
after(close);
const server = put('yank-server.cjs', String.raw`
let pending = Buffer.alloc(0);
process.stdin.on('data', chunk => {
  pending = Buffer.concat([pending, chunk]);
  for (;;) {
    const end = pending.indexOf('\r\n\r\n');
    if (end < 0) return;
    const length = Number(/^Content-Length: (\d+)/i.exec(pending.subarray(0, end).toString())[1]);
    if (pending.length < end + 4 + length) return;
    const { method, id } = JSON.parse(pending.subarray(end + 4, end + 4 + length));
    pending = pending.subarray(end + 4 + length);
    if (method === 'exit') process.exit(0);
    if (id === undefined) continue;
    const body = JSON.stringify({ jsonrpc: '2.0', id, result: method === 'initialize'
      ? { capabilities: { textDocumentSync: 1, hoverProvider: true } } : null });
    process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body);
  }
});`);
Ed.lsp.define('fake-yank-body', ['python-mode'], [process.execPath, server]);

const ev = (code: string) => { L.resetOps(); return L.evalText(code); };
const keys = async (...input: string[]) => {
  for (const key of input) Ed.feedKey(key);
  await Ed.whenIdle();
};
const backend = { size: () => ({ cols: 80, rows: 24 }), draw() {} };
const local = Ed.makeFrame(null, { backend });
let readClipboard: () => Promise<string | null> = async () => 'new';
const native = Ed.makeFrame(null, { backend: { ...backend, clipboard: { read: () => readClipboard() } } });
const note = 'pre\n> ~~~python\n> x\n> ~~~\npost\n';
let serial = 0;
const open = (text: string, suffix: string, frame = local) => {
  Ed.selectFrame(frame);
  Ed.deleteOtherWindows(E.sel);
  const b = L.call('find-file', [put(`yank-${++serial}.${suffix}`, text)]);
  ev('(evil-emacs-state) (set! kill-ring (list "new" "old"))');
  return b;
};
async function openNote(text: string, focused: boolean, frame = local) {
  const source = open(text, 'md', frame), main = E.sel;
  source.pt = text.indexOf('\n> ', text.indexOf('~~~')) + 3;
  if (focused) await command('markdown-edit-code-body');
  const view = E.current, pane = E.sel;
  assert.equal(view !== source, focused, E.echo);
  ev('(evil-emacs-state)');
  return { source, main, view, pane };
}

async function startNativeYank() {
  const pair = await openNote(note, true, native);
  pair.view.pt = 0;
  await keys('C-y');
  assert.equal(pair.source.text, note.replace('> x', '> newx'), E.echo);
  return pair;
}

test('native C-y M-y replaces just the committed excerpt yank and can rotate again', async () => {
  const { source } = await startNativeYank();
  await keys('M-y'); assert.equal(source.text, note.replace('> x', '> oldx'), E.echo);
  await keys('M-y'); assert.equal(source.text, note.replace('> x', '> newx'), E.echo);
});

for (const interrupt of ['source edit', 'focus out and back', 'native blur and refocus']) {
  test(`native yank-pop does not outlive its target: ${interrupt}`, async () => {
    const { main, pane, source } = await startNativeYank();
    if (interrupt === 'source edit') Ed.editText(source, 0, 0, 'extra ');
    else if (interrupt === 'native blur and refocus') {
      Ed.display.input(native, { type: 'focus', focused: false });
      Ed.display.input(native, { type: 'focus', focused: true });
    } else { Ed.selectWindow(main); Ed.selectWindow(pane); }
    const text = source.text;
    await keys('M-y');
    assert.equal(source.text, text);
    assert.match(E.echo, /last yank|cancel/i);
  });
}

test('local yank-pop refuses the other window even when both display the same buffer', async () => {
  const b = open('left\nright', 'txt');
  const right = Ed.splitWindow(E.sel, 'right');
  b.pt = 0;
  await keys('C-y');
  Ed.selectWindow(right);
  b.pt = b.text.length;
  await keys('M-y');
  assert.equal(b.text, 'newleft\nright');
  assert.match(E.echo, /last yank|cancel/i);
});

test('local yank edits the active minibuffer and leaves its invoking buffer alone', async () => {
  const b = open('outside the prompt', 'txt');
  const pending = keys('M-x');
  try {
    await until(() => E.mini, 'command prompt');
    Ed.feedKey('C-y');
    await until(() => E.minibuf.text === 'new' || /target changed/i.test(E.echo), 'minibuffer yank');
    assert.equal(E.minibuf.text, 'new', E.echo);
    assert.equal(b.text, 'outside the prompt');
  } finally { Ed.feedKey('C-g'); await pending; }
});

for (const change of ['window generation', 'restriction'] as const) {
  test(`a clipboard read cannot put after the ${change} changes`, async () => {
    const b = open('left\nright', 'txt', native), original = E.sel;
    const other = Ed.splitWindow(original, 'right');
    b.pt = 0;
    ev('(evil-normal-state)');
    let release!: (text: string) => void;
    readClipboard = () => new Promise(resolve => { release = resolve; });
    try {
      const pending = keys('"', '+', 'p');
      await until(() => release, 'native register read');
      if (change === 'restriction') ev('(narrow-to-region 1 4)');
      else { Ed.selectWindow(other); Ed.selectWindow(original); }
      release('desktop');
      await pending;
      assert.equal(b.text, 'left\nright');
      assert.equal(b.pt, 0);
    } finally { readClipboard = async () => 'new'; }
  });
}

test('a narrowed yank can be rotated but cannot delete protected text or widen its old range', async () => {
  const b = open('OhlH', 'txt');
  ev('(narrow-to-region 2 4) (goto-char 2)');
  await keys('C-y');
  assert.equal(b.text, 'OnewhlH');
  await keys('M-y');
  assert.equal(b.text, 'OoldhlH');
  ev("(put-text-property 3 4 'read-only #t)");
  await keys('M-y');
  assert.equal(b.text, 'OoldhlH');
  assert.match(E.echo, /read.only/i);
  ev("(put-text-property 3 4 'read-only #f) (set! last-command 'yank)");
  ev('(narrow-to-region 3 5)');
  await keys('M-y');
  assert.equal(b.text, 'OoldhlH');
  assert.match(E.echo, /last yank|cancel/i);
});

test('yank-pop validates the replacement before deleting, and wraps a negative argument', async () => {
  const b = open('rest', 'txt');
  b.pt = 0;
  ev('(set! kill-ring (list "new" "older" "oldest"))');
  await keys('C-y');
  ev('(yank-pop -1)');
  assert.equal(b.text, 'oldestrest');
  ev("(set! kill-ring '())");
  await keys('M-y');
  assert.equal(b.text, 'oldestrest');
  assert.match(E.echo, /kill ring is empty/i);
});

test('Visual put on protected text leaves the selection bytes and the unnamed register intact', async () => {
  const b = open('abc xyz', 'txt');
  ev(`(evil-normal-state) (evil-set-register #\\" "previous")
      (evil-set-register #\\a "PUT") (put-text-property 2 3 'read-only #t)`);
  b.pt = 0;
  await keys('v', 'l', '"', 'a', 'p');
  assert.equal(b.text, 'abc xyz');
  assert.equal(ev('(evil-get-register #\\")'), 'previous');
  assert.match(E.echo, /read.only/i);
});

test('Visual line put on the last unterminated row preserves a preceding CRLF as one unit', async () => {
  const b = open('first\r\nsecond\r\nlast', 'txt');
  ev(`(evil-normal-state) (evil-set-register #\\a "  PUT\\r\\n" 'line)`);
  b.pt = b.text.indexOf('last');
  await keys('V', '"', 'a', 'p');
  assert.equal(b.text, 'first\r\nsecond\r\n  PUT', E.echo);
  assert.equal(b.pt, b.text.indexOf('PUT'));
  await keys('u');
  assert.equal(b.text, 'first\r\nsecond\r\nlast', E.echo);
});

test('a read-only list supports explicit copying but never turns a refused kill into a copy', async () => {
  const source = open('alpha beta', 'txt');
  const list = L.call('compose-excerpts', ['Readings', L.list([source, 1, 6], ' + ', [source, 7, 11])]);
  list.readOnly = true;
  Ed.setWindowBuffer(list);
  ev('(evil-emacs-state) (goto-char 2) (set-mark 5)');
  await keys('C-w');
  assert.equal(ev('(current-kill 0)'), 'new');
  assert.match(E.echo, /read.only|writable local occurrence/i);
  ev('(goto-char 7) (set-mark 9)');
  await command('kill-ring-save');
  assert.equal(ev('(current-kill 0)'), '+ ');
  list.pt = 0;
  await keys('C-y');
  assert.match(E.echo, /read.only/i);
  ev('(evil-normal-state) (evil-set-register #\\a "NO")');
  await keys('"', 'a', 'P');
  assert.match(E.echo, /read.only/i);
  assert.equal(source.text, 'alpha beta');
  assert.equal(list.text, 'alpha + beta');
});

test('cursor-local consecutive kills append and yank-pop remaps each published range', async () => {
  const b = open('aX!\nbY!', 'txt');
  ev('(set! kill-ring (list "old")) (goto-char 2) (set-mark 3) (add-cursor 6 7)');
  await keys('C-w');
  assert.equal(b.text, 'a!\nb!');
  await keys('C-k');
  assert.equal(b.text, 'a\nb');
  await keys('C-y');
  assert.equal(b.text, 'aX!\nbY!', E.echo);
  await keys('M-y');
  assert.equal(b.text, 'aold\nbold', E.echo);
  await keys('M-y');
  assert.equal(b.text, 'aX!\nbY!', E.echo);
});

test('cursor yanks replace active selections only after the replacement is known', async () => {
  const setup = () => {
    const b = open('ab\ncd', 'txt');
    ev('(goto-char 1) (set-mark 2) (add-cursor 4 5)');
    return b;
  };
  const refused = setup();
  ev("(set! kill-ring '())");
  await keys('C-y');
  assert.equal(refused.text, 'ab\ncd');
  assert.match(E.echo, /kill ring is empty/i);

  const allowed = setup();
  await keys('C-y');
  assert.equal(allowed.text, 'newb\nnewd', E.echo);
});

test('a backward Emacs kill prepends to the previous kill', async () => {
  const plain = open('abXYZ', 'txt');
  plain.pt = 2;
  ev('(set-mark 4)');
  await keys('C-w');
  plain.pt = 2;
  ev('(set-mark 1)');
  await keys('C-w');
  assert.equal(plain.text, 'YZ');
  assert.equal(ev('(current-kill 0)'), 'abX');
});

for (const focused of [false, true]) {
  test(`${focused ? 'focused' : 'inline'} fence with LSP publishes yank-pop and put without rewriting Markdown`, async () => {
    const original = 'pre\r\n> ~~~python\r\n> axbc\r\n>   keep\r\n> ~~~\r\npost\r\n';
    const { source, view } = await openNote(original, focused);
    const opens = sent('textDocument/didOpen').length;
    await command('eglot');
    await until(() => sent('textDocument/didOpen').length > opens, 'LSP opens the current fence');
    const doc = sent('textDocument/didOpen').at(-1)?.textDocument;
    assert.ok(doc);
    const session = Ed.lsp.sessionOf(view);
    assert.ok(session, E.echo);
    await Ed.lsp.ready(session);
    assert.equal(doc.text, 'axbc\r\n  keep');
    if (focused) ev('(narrow-to-region 2 4) (goto-char 2)');
    else {
      ev(`(narrow-to-region ${original.indexOf('> ~~~') + 1} ${original.indexOf('post') + 1})`);
      source.pt = original.indexOf('xbc');
    }
    ev('(set! kill-ring (list "Y\\nZ" "O"))');
    await keys('C-y');
    assert.equal(source.text, original.replace('axbc', 'aY\n> Zxbc'), E.echo);
    await keys('M-y');
    assert.equal(source.text, original.replace('axbc', 'aOxbc'), E.echo);
    ev('(evil-normal-state) (evil-set-register #\\a "!" \'char)');
    await keys('"', 'a', 'P');
    const result = 'aO!xbc';
    assert.equal(source.text, original.replace('axbc', result), E.echo);
    Ed.lsp.flush(source);
    const latest = sent('textDocument/didChange', doc.uri).at(-1)?.contentChanges;
    assert.deepEqual(latest, [{ text: `${result}\r\n  keep` }]);
  });
}

test('yank-pop uses occurrence-local offsets when an earlier duplicate also grows', async () => {
  Ed.selectFrame(local);
  const owner = Ed.getBufferCreate('repeated yank hit');
  owner.text = 'prefix:abcdefghijk:suffix';
  const piece = { source: owner, start: 7, end: 18 };
  const v = Ed.makeExcerptList('duplicate yank', [piece, '|', piece]);
  Ed.setWindowBuffer(v); ev('(evil-emacs-state)');
  v.pt = 12 + 5;
  L.call('kill-new', ['old']); L.call('kill-new', ['new']);
  await keys('C-y');
  assert.equal(owner.text, 'prefix:abcdenewfghijk:suffix', E.echo);
  await keys('M-y');
  assert.equal(owner.text, 'prefix:abcdeoldfghijk:suffix', E.echo);
  assert.equal(v.text, 'abcdeoldfghijk|abcdeoldfghijk');
  Ed.editText(owner, 0, 0, '!');
  await keys('M-y');
  assert.equal(owner.text, '!prefix:abcdeoldfghijk:suffix');
});
