import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';
import type { Edwin } from './headless.mts';

const { ed, Ed, E, L, ev, command, groups } = await excerptFixture();
const piece = (source: Edwin, start: number, end: number) => ({ source, start, end });
let id = 0;
function open(label: string, text: string) {
  const file = join(Ed.host.files.cwd, `${label}-${++id}.txt`);
  writeFileSync(file, text);
  return L.call('find-file', [file]);
}
function show(buffer: Edwin, point = 0, normal = true) {
  Ed.setWindowBuffer(buffer);
  buffer.pt = point;
  ev(normal ? '(evil-normal-state)' : '(evil-emacs-state)');
}
function hit(label: string, text: string, start: number, end: number) {
  const source = open(label, text), other = open(label + '-other', 'XYZ');
  const list = Ed.makeExcerptList(label, [piece(source, start, end), '|', piece(other, 0, 3)]);
  return { source, other, list };
}

for (const [label, text, start, end, point, keys, normal] of [
  ['dd at an excerpt suffix', 'p\nabcdef\n', 0, 4, 2, 'd d', true],
  ['dd at an excerpt prefix', 'abcdef\np\n', 2, 9, 0, 'd d', true],
  ['counted dd past a complete line', 'p\nabcdef\n', 0, 4, 0, '2 d d', true],
  ['D at an excerpt suffix', 'p\nabcdef\n', 0, 4, 2, 'D', true],
  ['C-k at an excerpt suffix', 'p\nabcdef\n', 0, 4, 2, 'C-k', false],
  ['C-k before a hidden newline', 'p\nabc  \nend', 0, 7, 5, 'C-k', false],
  ['d$ at an excerpt suffix', 'p\nabcdef\n', 0, 4, 2, 'd $', true],
  ['dj onto a partial second line', 'p\nabcdef\n', 0, 4, 0, 'd j', true],
  ['counted C-k past a complete line', 'p\nabcdef\n', 0, 4, 0, 'C-u 2 C-k', false],
] as const) {
  test(`${label} refuses the entire deletion`, async () => {
    const { source, other, list } = hit('partial-line', text, start, end);
    show(list, point, normal);
    const count = groups(source);
    await ed.keys(keys);
    assert.equal(source.text, text);
    assert.equal(groups(source), count);
    assert.equal(list.text, text.slice(start, end) + '|XYZ');
    assert.equal(other.text, 'XYZ');
    assert.match(E.echo, /partial-line-\d+\.txt/i);
  });
}

test('ordinary Evil end-of-line motion in a list still uses the displayed line', async () => {
  const { list } = hit('display-motion', 'p\nabcdef\n', 0, 4);
  show(list, 2);
  await ed.keys('$');
  assert.equal(list.pt, list.text.indexOf('Z'));
});

test('dd deletes an entire visible final line at true unterminated EOF', async () => {
  const { source, list } = hit('actual-eof', 'p\nabc', 0, 5);
  show(list, 2);
  await ed.keys('d d');
  assert.equal(source.text, 'p');
  assert.equal(list.text, 'p|XYZ');
  await command('undo');
  assert.equal(source.text, 'p\nabc');
});

test('C-k can delete to a natural EOL without deleting the hidden newline', async () => {
  const { source, list } = hit('actual-eol', 'prefix abc\nend', 7, 10);
  show(list, 0, false);
  await ed.keys('C-k');
  assert.equal(source.text, 'prefix \nend');
  assert.equal(list.text, '|XYZ');
  assert.equal(ev('(evil-get-register #\\")'), 'abc');
  assert.equal(E.killRing[0], 'abc');
  assert.equal(ed.host.clipboard, 'abc');
});

test('dd includes a visible CRLF before a true unterminated EOF', async () => {
  const source = open('crlf-eof', '');
  show(source);
  ev('(insert "p\\r\\nabc")');
  const list = Ed.makeExcerptList('CRLF at EOF', [piece(source, 0, 6), '|']);
  show(list, 3);
  await ed.keys('d d');
  assert.equal(source.text, 'p');
});

test('dd refuses when deleting the true final line would also delete its hidden preceding newline', async () => {
  const { source, list } = hit('hidden-preceding-break', 'p\nabc', 2, 5);
  show(list);
  await ed.keys('d d');
  assert.equal(source.text, 'p\nabc');
  assert.match(E.echo, /hidden-preceding-break-\d+\.txt/);
});

test('each macro command binds at its own point and creates a separate source undo group', async () => {
  const { source, other, list } = hit('macro-owners', 'abc', 0, 3);
  show(list);
  ev('(evil-set-register #\\q "xlllx")');
  const before = [groups(source), groups(other)];
  await ed.keys('@ q');
  assert.equal(source.text, 'bc');
  assert.equal(other.text, 'YZ');
  assert.equal(list.text, 'bc|YZ');
  assert.deepEqual([groups(source), groups(other)], before.map(n => n + 1));
  await ed.keys('u');
  assert.equal(list.text, 'bc|XYZ');
  list.pt = 0;
  await ed.keys('u');
  assert.equal(list.text, 'abc|XYZ');
});

test('successive macro deletes in the same occurrence are separate undo steps', async () => {
  const { source, list } = hit('macro-one-owner', 'abc', 0, 3);
  show(list);
  ev('(evil-set-register #\\q "xx")');
  await ed.keys('@ q');
  assert.equal(source.text, 'c');
  await ed.keys('u');
  assert.equal(source.text, 'bc');
  await ed.keys('u');
  assert.equal(source.text, 'abc');
});

test('a later refused macro command preserves earlier history and stops the remaining keys', async () => {
  const source = open('macro-first', 'abc'), other = open('macro-refusal', '😀Y');
  const list = Ed.makeExcerptList('Refused macro', [piece(source, 0, 3), '|', piece(other, 0, 3)]);
  show(list);
  ev('(evil-set-register #\\q "xllrZlx")');
  const before = [groups(source), groups(other)];
  await ed.keys('@ q');
  assert.match(E.echo, /Not enough characters to replace/);
  assert.equal(list.text, 'bc|😀Y');
  assert.deepEqual([groups(source), groups(other)], [before[0] + 1, before[1]]);
  list.pt = 0;
  await ed.keys('u');
  assert.equal(source.text, 'abc');
});

test('a counted replay of the last Ex command produces one undo step per invocation', async () => {
  const { source, list } = hit('macro-last-ex', 'abc\ndef\nghi\n', 0, 12);
  show(list);
  E.lastEx = 'd';
  await ed.keys('2 @ :');
  assert.equal(source.text, 'ghi\n');
  await ed.keys('u');
  assert.equal(source.text, 'def\nghi\n');
  await ed.keys('u');
  assert.equal(source.text, 'abc\ndef\nghi\n');
});

for (const kind of ['late validation', 'ordinary late validation', 'kill-line late validation'] as const) {
  test(`refused deletion (${kind}) preserves registers, kill ring and clipboard`, async () => {
    const text = 'abc';
    const { source, list } = hit('refused-delete', text, 0, text.length);
    const priorWrite = ed.host.setClipboard, priorCheck = Ed.hooks.checkEdit;
    const writes: string[] = [];
    ed.host.setClipboard = value => { writes.push(value); priorWrite.call(ed.host, value); };
    try {
      show(kind === 'ordinary late validation' ? source : list, 0, kind !== 'kill-line late validation');
      ev('(kill-new "useful yank")');
      ev('(evil-set-register #\\- "previous small delete")');
      const state = () => ({
        unnamed: ev('(evil-get-register #\\")'),
        smallDelete: ev('(evil-get-register #\\-)'),
        ring: [...E.killRing], clipboard: ed.host.clipboard, writes: [...writes],
      });
      const before = state(), count = groups(source);
      Ed.hooks.checkEdit = (b: Edwin, p: number, n: number, s: string) => {
        if (b === source) throw new Error('test late refusal');
        priorCheck?.(b, p, n, s);
      };
      await ed.keys(kind === 'kill-line late validation' ? 'C-k' : 'x');
      assert.equal(source.text, text);
      assert.equal(groups(source), count);
      assert.match(E.echo, /test late refusal/);
      assert.deepEqual(state(), before);
    } finally {
      Ed.hooks.checkEdit = priorCheck;
      ed.host.setClipboard = priorWrite;
    }
  });
}

test('a successful Evil delete publishes the same text in a list and its real source', async () => {
  const { source, list } = hit('delete-publish', 'abc', 0, 3);
  for (const [buffer, removed] of [[list, 'a'], [source, 'b']] as const) {
    show(buffer);
    await ed.keys('x');
    assert.equal(ev('(evil-get-register #\\")'), removed);
    assert.equal(ev('(evil-get-register #\\-)'), removed);
    assert.equal(E.killRing[0], removed);
    assert.equal(ed.host.clipboard, removed);
  }
  assert.equal(source.text, 'c');
});

for (const [label, keys, result] of [
  ['delete', 'C-v j d', 'bc\nde\n'],
  ['delete to the line ends', 'l C-v j D', 'a\na\n'],
  ['case', 'C-v j g U', 'Abc\nAde\n'],
  ['replace', 'C-v j r X', 'Xbc\nXde\n'],
  ['put', '" a p', 'aKbc\naLde\n'],
  ['visual put', 'C-v j " a p', 'Kbc\nLde\n'],
] as const) {
  test(`Visual block ${label} stays in one occurrence and source undo group`, async () => {
    const body = 'abc\nade\n', text = `before\n${body}after\n`;
    const { source, other, list } = hit('mapped-block', text, 7, 7 + body.length);
    show(list);
    ev('(evil-set-register #\\a "K\\nL" \'block)');
    const before = [groups(source), groups(other)];
    await ed.keys(keys);
    assert.equal(source.text, `before\n${result}after\n`, E.echo);
    assert.equal(list.text, `${result}|XYZ`);
    assert.deepEqual([groups(source), groups(other)], [before[0] + 1, before[1]]);
    list.pt = 0;
    await command('undo');
    assert.equal(source.text, text);
    assert.equal(other.text, 'XYZ');
  });
}

for (const key of ['c', 'C']) test(`Visual block ${key} in a list is refused and changes nothing`, async () => {
  const text = 'abc\nade\n', { source, list } = hit('block-change', text, 0, text.length);
  show(list);
  await ed.keys(`l C-v j ${key}`);
  assert.match(E.echo, /Visit the source/);
  assert.equal(source.text, text);
  await ed.keys('ESC');
});

for (const refusal of ['seam', 'source hook', 'read-only text'] as const) {
  test(`refused visual block delete (${refusal}) publishes neither text nor yank`, async () => {
    const text = 'abc\nade\n', source = open('refused-block', text), other = open('refused-block-peer', 'xyz\n');
    const list = Ed.makeExcerptList('Refused block', [piece(source, 0, refusal === 'seam' ? 4 : text.length), piece(other, 0, 4)]);
    show(list);
    ev('(kill-new "keep") (evil-set-register #\\- "small") (evil-set-register #\\1 "numbered") (evil-set-register #\\a "named")');
    if (refusal === 'read-only text')
      L.call('put-text-property', [5, 6, L.intern('read-only'), true, source]);
    const before = [groups(source), groups(other)];
    const clip = ed.host.clipboard, priorWrite = ed.host.setClipboard, priorCheck = Ed.hooks.checkEdit;
    const writes: string[] = [];
    ed.host.setClipboard = value => { writes.push(value); priorWrite.call(ed.host, value); };
    if (refusal === 'source hook') Ed.hooks.checkEdit = (b: Edwin, pos: number, del: number, ins: string) => {
      if (b === source && pos === 0) throw new Error('test late rectangle refusal');
      priorCheck?.(b, pos, del, ins);
    };
    try {
      await ed.keys('C-v j');
      assert.equal(list.pt, 4, `block end for ${refusal}: ${E.echo}`);
      await ed.keys('" a d');
      assert.match(E.echo, /boundary|late rectangle refusal|text is read.only/i);
      assert.deepEqual([source.text, other.text], [text, 'xyz\n']);
      assert.deepEqual([groups(source), groups(other)], before);
      assert.deepEqual([ev('(evil-get-register #\\")'), ev('(evil-get-register #\\-)'),
        ev('(evil-get-register #\\1)'), ev('(evil-get-register #\\a)'), E.killRing[0], ed.host.clipboard, writes],
        ['keep', 'small', 'numbered', 'named', 'keep', clip, []]);
    } finally { Ed.hooks.checkEdit = priorCheck; ed.host.setClipboard = priorWrite; }
    if (list.visual) await ed.keys('ESC');
  });
}

test('kill, yank and yank-pop edit only one visible hit and create separate source undo groups', async () => {
  const { source, other, list } = hit('mapped-yank', 'xxabcdefyy', 2, 8);
  show(list, 1, false);
  ev('(kill-new "old") (set-mark 5)');
  const count = groups(source), peer = groups(other);
  await ed.keys('C-w');
  assert.equal(source.text, 'xxaefyy', E.echo);
  assert.equal(E.killRing[0], 'bcd');
  await ed.keys('C-y');
  assert.equal(source.text, 'xxabcdefyy', E.echo);
  await ed.keys('M-y');
  assert.equal(source.text, 'xxaoldefyy', E.echo);
  assert.equal(groups(source), count + 3);
  assert.equal(groups(other), peer);
  await command('undo');
  assert.equal(source.text, 'xxabcdefyy');
});

test('a seam-crossing kill and a paste on a separator publish no text, history or yank', async () => {
  const { source, other, list } = hit('mapped-yank-seam', 'abcdef', 0, 6);
  show(list, 2, false);
  ev('(kill-new "keep") (set-mark 9)');
  const history = [groups(source), groups(other)], clip = ed.host.clipboard;
  await ed.keys('C-w');
  assert.match(E.echo, /crosses|boundary/i);
  list.pt = 6;
  await ed.keys('C-y');
  assert.match(E.echo, /No writable live excerpt|separator/i);
  assert.deepEqual([source.text, other.text], ['abcdef', 'XYZ']);
  assert.deepEqual([groups(source), groups(other)], history);
  assert.equal(E.killRing[0], 'keep');
  assert.equal(ed.host.clipboard, clip);
});

test('multiple cursors kill, yank and undo inside one occurrence', async () => {
  const { source, other, list } = hit('mapped-multi-yank', 'xabc\ndefy', 1, 8);
  show(list, 1, false);
  ev('(kill-new "keep") (set-mark 3) (add-cursor 6 7)');
  const before = [groups(source), groups(other)];
  await ed.keys('C-w');
  assert.equal(source.text, 'xac\ndfy', E.echo);
  assert.equal(ed.host.clipboard, 'b');
  await ed.keys('C-y');
  assert.equal(source.text, 'xabc\ndefy', E.echo);
  assert.deepEqual([groups(source), groups(other)], [before[0] + 2, before[1]]);
  ev("(cursor-set 'set #())"); // Source history is traversed by one caret.
  await command('undo');
  assert.equal(source.text, 'xac\ndfy', E.echo);
});

test('catching a refused Scheme kill still discards an earlier mapped splice', async () => {
  const { source, list } = hit('caught-kill', 'abc', 0, 3);
  show(list, 0, false);
  const before = groups(source);
  ev(`(kill-new "keep")
      (define-command (caught-mapped-kill)
        (insert "Z")
        (guard (e (else #f)) (kill-region 0 2)))`);
  await command('caught-mapped-kill');
  assert.match(E.echo, /not applied/i);
  assert.equal(source.text, 'abc');
  assert.equal(groups(source), before);
  assert.equal(E.killRing[0], 'keep');
});
