import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { bodyProject } from './lsp-body-project.mts';
import type { Edwin } from './headless.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, L, put, sent, command, close } = await bodyProject(mode);
after(close);
const ev = (text: string) => { L.resetOps(); return L.evalText(text); };
const type = async (text: string) => {
  for (const char of text) Ed.feedKey(char === ' ' ? 'SPC' : char === '\n' ? 'RET' : char);
  await Ed.whenIdle();
};
const ex = (text: string) => type(`:${text}\n`);
const groups = (b: Edwin) => (globalThis as typeof globalThis & { EdHistory: Edwin }).EdHistory.nodes(b).length;
const cursorPoints = () => L.arr(ev('(cursors)')).map((c: unknown) => L.arr(c)[0]);
const prefix = 'outside hit\n\n```scheme\n', suffix = '\n```\n\noutside hit\n';
let id = 0;

function show(text: string, point = 0) {
  Ed.deleteOtherWindows(E.sel);
  const b = Ed.getBufferCreate(`ex-line-test-${++id}`);
  Ed.setWindowBuffer(b);
  b.text = text;
  b.pt = point;
  ev('(evil-normal-state)');
  return b;
}

async function openFence(body: string, focused: boolean, at = 0) {
  Ed.deleteOtherWindows(E.sel);
  const note = prefix + body + suffix;
  const source = L.call('find-file', [put(`ex-line-test-${++id}.md`, note)]);
  source.pt = prefix.length + at;
  if (focused) await command('markdown-edit-code-body');
  const b = E.current, origin = E.sel, base = focused ? 0 : prefix.length;
  assert.equal(b === source, !focused, E.echo);
  b.pt = base + at;
  ev('(evil-normal-state)');
  return { b, origin, source, note, base };
}

const server = put('ex-editing-lsp.cjs', String.raw`
let input = Buffer.alloc(0);
process.stdin.on('data', chunk => {
  input = Buffer.concat([input, chunk]);
  for (;;) {
    const head = input.indexOf('\r\n\r\n');
    if (head < 0) return;
    const len = Number(/Content-Length: (\d+)/i.exec(input.subarray(0, head).toString('ascii'))[1]);
    if (input.length < head + 4 + len) return;
    const { id, method } = JSON.parse(input.subarray(head + 4, head + 4 + len));
    input = input.subarray(head + 4 + len);
    if (method === 'exit') process.exit(0);
    if (id === undefined) continue;
    const reply = JSON.stringify({ jsonrpc: '2.0', id, result: method === 'initialize' ? {
      capabilities: { textDocumentSync: 1 },
    } : null });
    process.stdout.write('Content-Length: ' + Buffer.byteLength(reply) + '\r\n\r\n' + reply);
  }
});
`);
Ed.lsp.define('fake-ex-editing', ['scheme-mode'], [process.execPath, server]);

test('Ex line addresses: decimal, dot, dollar, offset chains, marks, and comma versus semicolon', async () => {
  const text = 'first\nsecond\nthird\nfourth\nlast\n', b = show(text, text.indexOf('third'));
  ev("(evil-set-marker #\\a 7)");
  for (const [address, printed] of [
    ['::%p', text.trimEnd()], ['0p', 'first'], ['$p', 'last'], ['+p', 'fourth'], ['-1+-p', 'second'],
    ['1,.+1p', 'first\nsecond\nthird\nfourth'], ['1;.+1p', 'first\nsecond'], ['1,p', 'first\nsecond\nthird'],
    ['2;p', 'second'], ['4,2p', 'second\nthird\nfourth'], ["'a+2-p", 'third'],
  ]) {
    b.pt = text.indexOf('third');
    await ex(address);
    assert.equal(E.echo, printed, address);
    assert.equal(b.pt, text.indexOf(printed.split('\n').at(-1)!), `${address} goes to the last line it prints`);
  }
  await ex('4');
  assert.equal(b.pt, text.indexOf('fourth'));
  await ex("''p");
  assert.equal(E.echo, 'third');
  for (const [address, error] of [["'qp", /E20/], ['-9p', /E16/], ['6p', /E16/]] as const) {
    await ex(address);
    assert.match(E.echo, error, address);
    assert.equal(b.text, text);
  }
  ev('(narrow-to-region 1 (point-max))');
  await ex('0p');
  assert.match(E.echo, /E16/, 'even a full-span explicit restriction excludes zero');
  ev('(narrow-to-region 7 19)');
  ev("(evil-set-marker #\\b 1)");
  await ex("'b+1p");
  assert.equal(E.echo, 'second', 'a hidden mark may be offset to an accessible line');
});

test('a line number after the last goes to the last line of a narrowed buffer', async () => {
  const text = 'aa\nbb\ncc\n', b = show(text);
  ev('(narrow-to-region 1 7)');
  await ex('99');
  assert.equal(b.pt, text.indexOf('bb'));
  ev('(narrow-to-region 4 7)');
  await ex('1');
  assert.match(E.echo, /E16/, 'a hidden line above is still refused');
});

test('Ex regexp addresses wrap in both directions, handle escapes and reuse the search register', async () => {
  const text = 'alpha/two\ntwo\nliteral?thing\nlast\n', b = show(text, text.indexOf('last'));
  await ex(String.raw`/alpha\/two/p`);
  assert.equal(E.echo, 'alpha/two');
  b.pt = 0;
  await ex(String.raw`?literal\?thing?p`);
  assert.equal(E.echo, 'literal?thing');
  await ex(String.raw`g/literal?thing/p`);
  await ex('//-p');
  assert.equal(E.echo, 'two');
  b.pt = 0;
  await ex('?^?');
  assert.equal(b.pt, text.indexOf('last'), 'wrapped zero-width match cannot land on the phantom row');
  await ex('/alpha');
  assert.equal(b.pt, 0, 'an address without its closing delimiter still resolves');
  await ex('0;/two/p');
  assert.equal(E.echo, 'alpha/two\ntwo', 'the zero address uses the first line as the search base');
  await ex(String.raw`3t/alpha\/two/`);
  assert.equal(b.text, 'alpha/two\nliteral?thing\ntwo\nliteral?thing\nlast\n');
});

test('a pair of backslashes before the address delimiter matches a literal backslash', async () => {
  show('start\nfoo\\\nlast');
  await ex(String.raw`/foo\\/p`);
  assert.equal(E.echo, 'foo\\');
});

test('global print preserves an accessible CR even when the matcher clips a split CRLF', async () => {
  show('first\r\nnext');
  ev('(narrow-to-region 1 7)');
  await ex('g/^first$/p');
  assert.equal(E.echo, 'first\r');
});

test('global matches each real line separately and preserves CRLF echo and inversion', async () => {
  const text = 'hit\r\nfood\r\nhit\n', b = show(text), before = groups(b);
  await ex('g/^hit$/p');
  assert.equal(E.echo, 'hit\r\nhit');
  await ex('g/^hit$/.g/^hit$/p');
  assert.equal(E.echo, 'hit\r\nhit', 'nested global prints in the outer replay order');
  await ex('v/^hit$/');
  assert.equal(E.echo, 'food\r');
  await ex('g!//p');
  assert.equal(E.echo, 'food\r');
  for (const pattern of [String.raw`hit\nfood`, '^$']) {
    await ex(`g/${pattern}/d`);
    assert.match(E.echo, /E486/, pattern);
    assert.equal(b.text, text);
  }
  assert.equal(groups(b), before);
});

for (const focused of [false, true]) {
  const surface = focused ? 'focused' : 'inline';
  test(`${surface}: global edits only the narrowed lines and permits read-only printing`, async () => {
    const body = 'hidden hit first\nhit middle\nhit tail visible', middle = body.indexOf('hit middle');
    const { b, source, note, base } = await openFence(body, focused, middle);
    const low = base + 'hidden '.length + 1, high = base + body.indexOf(' visible') + 1;
    ev(`(narrow-to-region ${low} ${high})`);
    source.readOnly = true;
    const history = groups(source), version = source.ver;
    await ex('%p');
    assert.equal(E.echo, 'hit first\nhit middle\nhit tail');
    assert.equal(b.pt, base + body.indexOf('hit tail'), '%p goes to the last line it prints');
    b.pt = base + middle;
    for (const [address, printed, at] of [['-p', 'hit first', 'hit first'], ['$p', 'hit tail', 'hit tail'], ['-p', 'hit middle', 'hit middle']]) {
      await ex(address);
      assert.equal(E.echo, printed, address);
      assert.equal(b.pt, base + body.indexOf(at), `${address} stays within the text that is open`);
    }
    await ex('g/^hit/p');
    assert.equal(E.echo, 'hit first\nhit middle\nhit tail');
    await ex('g/^hit/d');
    assert.match(E.echo, /read.only/i);
    assert.equal(source.text, note);
    assert.equal(source.ver, version);
    assert.equal(groups(source), history);
    source.readOnly = false;
    b.pt = base + middle;
    await ex('g/^hit/s/hit/seen/');
    assert.equal(source.text, prefix + 'hidden seen first\nseen middle\nseen tail visible' + suffix, E.echo);
    assert.equal(groups(source), history + 1);
    await command('undo');
    assert.equal(source.text, note);
  });

  test(`${surface}: failed global publishes no LSP change; a successful replay publishes only one`, async t => {
    t.after(() => Ed.lsp.shutdownAll());
    const body = 'hit ok\nhit bad\nhit ok', { b, origin, source, note } = await openFence(body, focused);
    const opens = sent('textDocument/didOpen').length;
    await command('eglot');
    const session = Ed.lsp.sessionOf(b);
    assert.ok(session, E.echo);
    await Ed.lsp.ready(session);
    const doc = sent('textDocument/didOpen').slice(opens).find(m => m.textDocument?.text === body)?.textDocument;
    assert.ok(doc?.uri, E.echo);
    const changes = () => { Ed.lsp.flush(source); return sent('textDocument/didChange', doc.uri); };
    ev('(evil-normal-state)');
    const history = groups(source), version = source.ver, originPoint = b.pt;
    for (const [operation, error] of [['s/ok/edited/', /E486/], ['not-an-ex-command', /E492/]] as const) {
      await ex(`g/^hit/${operation}`);
      assert.match(E.echo, error);
      assert.equal(source.text, note, 'a successful first nested match must not escape a later failure');
      assert.equal(b.pt, originPoint);
      assert.equal(source.ver, version);
      assert.equal(groups(source), history);
      assert.deepEqual(changes(), []);
    }
    await ex('g/^hit/normal A;');
    const edited = 'hit ok;\nhit bad;\nhit ok;';
    assert.equal(source.text, prefix + edited + suffix, E.echo);
    assert.equal(E.sel, origin);
    assert.equal(groups(source), history + 1);
    assert.deepEqual(changes().map(m => m.contentChanges), [[{ text: edited }]]);
    await command('undo');
    assert.equal(source.text, note);
    assert.deepEqual(changes().map(m => m.contentChanges), [[{ text: edited }], [{ text: body }]]);
  });

  test(`${surface}: changing windows discards a global with a confirmed draft edit`, async () => {
    const body = 'hit first\nhit second', { origin, source, note } = await openFence(body, focused);
    const other = Ed.splitWindow(origin, 'below'), destination = Ed.getBufferCreate(`ex-destination-${++id}`);
    destination.text = 'destination';
    destination.pt = 0;
    Ed.setWindowBuffer(destination, other);
    Ed.selectWindow(other); ev('(evil-emacs-state)'); Ed.selectWindow(origin);
    const history = groups(source), version = source.ver;
    await ex('g/^hit/s/hit/edited/c');
    assert.match(E.prompt ?? '', /Replace/);
    await type('y');
    assert.match(E.prompt ?? '', /Replace/, 'the next original line asks after accepting the first');
    assert.equal(source.text, note, 'accepting a nested edit does not publish it');
    Ed.selectWindow(other);
    await type('x');
    assert.equal(E.current, destination);
    assert.equal(destination.text, 'xdestination');
    assert.equal(source.text, note);
    assert.equal(source.ver, version);
    assert.equal(groups(source), history);
    assert.equal(E.prompt, null);
  });

  test(`${surface}: Ex cannot use a second caret to replay a fence edit`, async () => {
    const body = 'hit first\nhit second', { b, source, note, base } = await openFence(body, focused);
    const history = groups(source), version = source.ver;
    ev(`(add-cursor ${base + body.indexOf('hit second') + 1})`);
    const points = cursorPoints();
    assert.equal(points.length, 2);
    await ex('g/hit/d');
    assert.match(E.echo, /caret|cursor/i);
    assert.equal(source.text, note);
    assert.equal(source.ver, version);
    assert.equal(groups(source), history);
    assert.deepEqual(cursorPoints(), points);
    assert.equal(E.current, b);
  });
}

test('global skips deleted targets, but adjacent copies do not retarget the original lines', async () => {
  const before = 'hit A\nhit B\nkeep\nhit C\nlast\ntail\n', b = show(before), history = groups(b);
  await ex('g/^hit/.,.+1d');
  assert.equal(b.text, 'keep\ntail\n', E.echo);
  assert.equal(groups(b), history + 1);
  await command('undo');
  assert.equal(b.text, before);
  await ex('g/^hit/t.');
  assert.equal(b.text, 'hit A\nhit A\nhit B\nhit B\nkeep\nhit C\nhit C\nlast\ntail\n', E.echo);
});

test('global can run line sort, move, and repeat substitute against the evolving draft', async () => {
  const b = show('hit z\nbbb\nhit a\naaa\nkeeper A\n');
  await ex('g/^hit/.,.+1sort');
  assert.equal(b.text, 'bbb\nhit z\naaa\nhit a\nkeeper A\n', E.echo);
  await ex('g/^hit z$/m$');
  assert.equal(b.text, 'bbb\naaa\nhit a\nkeeper A\nhit z\n', E.echo);
  b.pt = b.text.indexOf('keeper');
  await ex('s/A/Z/');
  await ex('g/^hit/&&i');
  assert.match(E.echo, /E486/);
  assert.equal(b.text, 'bbb\naaa\nhit a\nkeeper Z\nhit z\n', 'repeat with a late miss rolls back its first successful hit');
  await ex('g/^hit/&&ie');
  assert.equal(b.text, 'bbb\naaa\nhit Z\nkeeper Z\nhit z\n', E.echo);
});

test('global normal invert toggles each original target', async () => {
  const b = show('x one\nkeep\nx two');
  await ex('g/^x/normal ~');
  assert.equal(b.text, 'X one\nkeep\nX two', E.echo);
});

test('plain global deletion rotates registers in order and leaves unterminated EOF to the last delete', async () => {
  const text = 'drop A\nkeep\ndrop B\ndrop C', b = show(text), before = groups(b);
  const regs = () => ['1', '2', '3'].map(n => ev(`(evil-get-register #\\${n} #t)`));
  const saved = regs(), blocked = text.indexOf('drop C') + 1;
  ev(`(put-text-property ${blocked} ${blocked + 1} 'read-only #t)`);
  await ex('g/^drop/d');
  assert.match(E.echo, /read.only/i);
  assert.equal(b.text, text);
  assert.deepEqual(regs(), saved);
  assert.equal(groups(b), before);
  ev(`(put-text-property ${blocked} ${blocked + 1} 'read-only #f)`);
  await ex('g/^drop/d');
  assert.equal(b.text, 'keep');
  assert.deepEqual(regs(), ['drop C\n', 'drop B\n', 'drop A\n']);
  assert.equal(groups(b), before + 1);
  await command('undo');
  assert.equal(b.text, text);
});

test('ordinary global edits the range once and keeps the secondary caret attached to its text', async () => {
  const text = 'hit A\nkeep B\nhit C\nkeep D\n', b = show(text), history = groups(b);
  const secondary = text.indexOf('keep D') + 3;
  ev(`(add-cursor ${secondary})`);
  await ex('g/^hit/s/hit/seen/');
  assert.equal(b.text, 'seen A\nkeep B\nseen C\nkeep D\n', E.echo);
  assert.equal(groups(b), history + 1);
  assert.equal(cursorPoints().length, 2);
  assert.equal(cursorPoints()[1], secondary + 2);
});

test('global print can read a composed excerpt list without acquiring edit authority', async () => {
  const a = show('hidden hit\nhit shown\nafter'), z = Ed.getBufferCreate('ex-list-second');
  z.text = 'hit second\nhidden hit';
  const list = L.call('compose-excerpts', ['Ex List', L.list([a, 12, 21], '\n', [z, 1, 11])]);
  const histories = [groups(a), groups(z)], versions = [a.ver, z.ver], text = list.text;
  Ed.setWindowBuffer(list); ev('(evil-normal-state)');
  await ex('g/hit/p');
  assert.equal(E.echo, 'hit shown\nhit second');
  assert.equal(list.readOnly, false);
  for (const [command, echo] of [['g/hit/.p', 'hit shown\nhit second'], ['g/hit/1p', 'hit shown\nhit shown'],
    ['g/hit/.d', /Visit the source/], ['v/missing/p', 'hit shown\nhit second'], ['g/hit/d', /Visit the source/],
    ['v/missing/d', /Visit the source/]] as const) {
    await ex(command);
    if (typeof echo === 'string') assert.equal(E.echo, echo);
    else assert.match(E.echo, echo);
  }
  assert.equal(list.text, text);
  assert.deepEqual([a.text, z.text], ['hidden hit\nhit shown\nafter', 'hit second\nhidden hit']);
  assert.deepEqual([groups(a), groups(z)], histories);
  assert.deepEqual([a.ver, z.ver], versions);
});

test('Ex regexp wrap spends one 500 ms search budget; global line selection has it for each batch of lines', async () => {
  const text = 'hit\ncurrent\n' + 'miss\n'.repeat(1600), b = show(text, text.indexOf('current')), history = groups(b);
  ev('(define ex-test-real-clock performance-now)');
  const slowly = async (input: string) => {
    // Advance the policy clock, not the worker/iterator clock. A real match
    // is reachable on the next probe, but cannot start with the budget spent.
    ev('(set! performance-now (let ((ms 0)) (lambda () (set! ms (+ ms 300)) ms)))');
    try { await ex(input); }
    finally { ev('(set! performance-now ex-test-real-clock)'); }
  };
  await slowly('/hit/s/hit/edited/');
  assert.match(E.echo, /Search timed out/);
  assert.equal(b.text, text);
  assert.equal(b.pt, text.indexOf('current'));
  assert.equal(groups(b), history);
  await slowly('g/miss/d');
  assert.equal(b.text, 'hit\ncurrent\n', E.echo);
});
