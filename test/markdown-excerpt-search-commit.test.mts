import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin } from './headless.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, L, keys, type, eval: ev } = await startEdwin({ mode });
let serial = 0;
function fresh(text: string, suffix = '') {
  const b = Ed.getBufferCreate(`search-commit-${++serial}${suffix}`);
  Ed.setWindowBuffer(b);
  b.text = text;
  b.pt = 0;
  ev('(evil-normal-state)');
  return b;
}

test('substitution larger than the rolling log keeps one undo group and the earlier edit', async () => {
  const raw = 'x'.repeat(4097), b = fresh(raw);
  await keys('A ! ESC');
  assert.equal(b.text, raw + '!');
  await type(':%s/x/y/g\n');
  assert.equal(b.text, 'y'.repeat(4097) + '!');
  await keys('u');
  assert.equal(b.text, raw + '!', E.echo);
  await keys('u');
  assert.equal(b.text, raw, E.echo);
});

test('an atomic splice that cannot fit in history is refused before publication', async () => {
  const b = fresh('x');
  await keys('A ! ESC');
  const before = b.ver;
  assert.throws(() => ev('(apply-buffer-edits! (vector (vector 1 1 (make-string 67108864))) )'), /undo budget/i);
  assert.equal(b.ver, before);
  assert.equal(b.text, 'x!');
  await keys('u');
  assert.equal(b.text, 'x');
});

for (const second of [false, true])
  test(`the pinned replacement rejects synchronous mutation during the ${second ? 'last' : 'first'} preflight`, async () => {
    const b = fresh('hit');
    const original = Ed.hooks.checkEdit;
    let preflights = 0;
    if (second) ev("(set! before-change-functions (list (lambda (beg end) #f)))");
    Ed.hooks.checkEdit = (target: typeof b, pos: number, del: number, ins: string) => {
      original?.(target, pos, del, ins);
      if (target !== b || ++preflights !== (second ? 2 : 1)) return;
      Ed.hooks.checkEdit = original;
      Ed.editText(b, 0, 0, '!');
    };
    try {
      await keys('<cmd:query-replace> h i t RET X RET !');
      assert.equal(b.text, '!hit', E.echo);
      assert.match(E.echo, /target changed|modified the buffer/i);
    } finally {
      Ed.hooks.checkEdit = original;
      if (second) ev("(set! before-change-functions '())");
    }
  });

test('read-only text in the middle of a replacement plan refuses every splice', async () => {
  const b = fresh('x x x');
  ev("(put-text-property 3 4 'read-only #t)");
  const version = b.ver;
  await keys('<cmd:query-replace> x RET y RET !');
  assert.match(E.echo, /read.only/i);
  assert.equal(b.text, 'x x x');
  assert.equal(b.ver, version);
});

for (const focused of [false, true]) {
  test(`protected source text aborts the entire ${focused ? 'focused' : 'inline'} fence replacement`, async () => {
    const raw = '> ~~~scheme\r\n> (hit hit)\r\n> ~~~\r\n';
    const source = fresh(raw, '.md');
    ev('(markdown-mode)');
    const protectedAt = raw.lastIndexOf('hit') + 1;
    ev(`(put-text-property ${protectedAt} ${protectedAt + 3} 'read-only #t)`);
    const revision = source.ver;
    source.pt = raw.indexOf('hit');
    if (focused) await keys('<cmd:markdown-edit-code-body>');
    await type(':%s/hit/new/g\n');
    assert.match(E.echo, /read.only/i);
    assert.equal(source.ver, revision);
    assert.equal(source.text, raw);
  });
}

test('an identical source reload invalidates the search continuation as well as its composition token', () => {
  const source = fresh('hit hit');
  const run = (name: string, ...args: unknown[]) => L.call(name, args);
  const p = run('search-compile', 'hit', L.intern('literal'), L.intern('sensitive'));
  const iter = run('search-open', p, 1, 8, 1, 1, source);
  const [more, rows, live, token, cursor] = run('search-next', iter, 1, 1000);
  assert.equal(more.name, 'more');
  const revision = source.ver, rope = source.rope;
  // The byte-identical auto-revert path retires occurrences without touching the rope.
  Ed.releaseExcerpt(source);
  assert.equal(source.ver, revision);
  assert.equal(source.rope, rope);
  assert.throws(() => run('compose-excerpts', 'old search result', L.list([live, rows[0][0], rows[0][1], token])), /changed/i);
  assert.throws(() => run('search-next', cursor, 1, 1000), { kind: 'search-stale' });
});

test('a worker result cannot publish a source batch after its incarnation is retired', async () => {
  const source = fresh('hit ' + ' '.repeat(20000));
  const p = L.call('search-compile', ['\\v(h.t)', L.intern('vim'), L.intern('sensitive')]);
  const iter = L.call('search-open', [p, 1, source.rope.length + 1, 1, 1, source]);
  const result = Ed.callWithEditorIO(L.intern('search-next'), [iter, 2, 1000]);
  Ed.releaseExcerpt(source);
  await assert.rejects(result, { kind: 'search-stale' });
});
