import test from 'node:test';
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';
import '../src/fuzzy.ts';

const ranked = (labels: string[], query: string) => [...EdFuzzy.rank({ labels }, { query })].map(i => labels[i]);
const markedSpans = (label: string, query: string) => EdFuzzy.rankWithMarks({ labels: [label] }, { query, highlight: true }).spans;

test('orderless fuzzy terms reward word, path, camel-case and consecutive matches', () => {
  assert.deepEqual(ranked(['file-find-notes', 'ordinary', 'notes/findFile'], 'ff nt'), ['notes/findFile', 'file-find-notes']);
  assert.deepEqual(ranked(['xxfile', 'src/file'], 'file'), ['src/file', 'xxfile']);
  assert.deepEqual(ranked(['xxfoo', 'xx-foo'], 'foo'), ['xx-foo', 'xxfoo']);
  assert.deepEqual(ranked(['parsebuffer', 'parseBuffer'], 'pb'), ['parseBuffer', 'parsebuffer']);
  assert.deepEqual(ranked(['file', 'find-file'], 'fil'), ['file', 'find-file']);
  assert.deepEqual(ranked(['axb', 'a.b'], 'a.b'), ['a.b'], 'punctuation is literal');
  assert.deepEqual(ranked(['findFile', 'findfile'], 'F'), ['findFile'], 'explicit capitals are case-sensitive');
  assert.deepEqual(markedSpans('find-file', 'fle find'), Int32Array.of(0, 4, 5, 6, 7, 9));
  assert.deepEqual(markedSpans('İş/🐈cat', 'i 🐈t'), Int32Array.of(0, 1, 3, 5, 7, 8), 'display marks use UTF-16 offsets');
});

test('fuzzy matching does not retry the same suffix from every start in a long line', () => {
  const n = 200_000, label = 'a'.repeat(n) + 'x'.repeat(n) + 'b';
  const indexOf = String.prototype.indexOf;
  let suffixSearches = 0;
  // Count the repeated search from the old algorithm rather than using a wall-clock limit.
  String.prototype.indexOf = function (this: string, search: string, position?: number) {
    if (this === label && search === 'b') assert.ok(++suffixSearches <= 4, 'repeatedly rescanned the long suffix');
    return indexOf.call(this, search, position);
  };
  try {
    assert.deepEqual(markedSpans(label, 'ab'), Int32Array.of(0, 1, 2 * n, 2 * n + 1));
  } finally {
    String.prototype.indexOf = indexOf;
  }
});

test('fuzzy highlights preserve tightened alignments and long contiguous boundary matches', () => {
  assert.deepEqual(markedSpans('a..b----bc', 'abc'), Int32Array.of(0, 1, 8, 10));
  const term = 'a'.repeat(32);
  assert.deepEqual(markedSpans('xx' + 'a'.repeat(36) + '/' + term, term), Int32Array.of(39, 71));
});

test('Unicode folding equates final and medial sigma without shifting UTF-16 spans', () => {
  assert.deepEqual(ranked(['ΟΣ', 'ος', 'οσ'], 'σ'), ['ΟΣ', 'ος', 'οσ']);
  assert.deepEqual(ranked(['ΟΣ', 'ος', 'οσ'], 'Σ'), ['ΟΣ'], 'smart case still applies to Greek');
  assert.deepEqual(markedSpans('İ🐈ΟΣ/𐐀ς', 'i οσ 𐐨ς'), Int32Array.of(0, 1, 3, 5, 6, 9));
});

test('ranked rows carry compact display highlights independently of search labels', () => {
  const list = {
    labels: ['x/a-b-c', 'abc', 'skip', 'ab-c'],
    display: ['🐈a-b', 'hidden', 'b-c', 'ab-c'],
    groups: Int32Array.of(1, 0, 0, 2),
  };
  const query = 'ab c', indices = Int32Array.of(1, 0, 3);
  assert.deepEqual(EdFuzzy.rankWithMarks(list, { query }), { indices });
  assert.deepEqual(EdFuzzy.rank(list, { query, highlight: true }), indices);
  assert.deepEqual(EdFuzzy.rankWithMarks(list, { query, highlight: true }), {
    indices, offsets: Int32Array.of(0, 0, 4, 8), spans: Int32Array.of(2, 3, 4, 5, 0, 2, 3, 4),
  });
  assert.deepEqual(EdFuzzy.rankWithMarks({ labels: ['n'], keys: ['needle'], display: ['x-needle'] },
    { query: 'needle', exact: 'needle', highlight: true }), {
    indices: Int32Array.of(0), offsets: Int32Array.of(0, 2), spans: Int32Array.of(2, 8),
  });
});

const ed = await startEdwin({ workers: true });
const { Ed, E, L } = ed;
const choose = async (query: string) => { Ed.feedKey('<cmd:fuzzy-fixture>'); await ed.type(query); await ed.keys('RET'); };

test('the picker boosts past choices by both frequency and recency', async () => {
  const choices = ['foo-kit', 'foo-lid', 'foo-rod'];
  let picked = '';
  L.CMD('fuzzy-fixture', '', '', 'Fuzzy test picker.', async () => {
    picked = await Ed.readMini('Choose: ', '', () => choices, { kind: 'fuzzy-fixture', require: true });
    return false;
  });
  for (let i = 0; i < 8; i++) await choose('foo-lid');
  await choose('foo-rod');
  await choose('foo');
  assert.equal(picked, 'foo-lid', 'a frequent choice wins even though another one was used more recently');
  await choose('foo-rod');
  ed.eval('(set! prescient-history-length 0)');
  Ed.feedKey('<cmd:fuzzy-fixture>'); await ed.type('foo');
  const withoutRecency = Ed.miniCandidates();
  await ed.keys('C-g');
  assert.deepEqual(withoutRecency, ['foo-lid', 'foo-rod', 'foo-kit']);
  ed.eval('(set! prescient-history-length 100)');
  await choose('foo-kit');
  Ed.feedKey('<cmd:fuzzy-fixture>'); await ed.type('foo');
  assert.ok(Ed.miniCandidates().indexOf('foo-kit') < Ed.miniCandidates().indexOf('foo-rod'), 'recent use can reverse frequency order');
  await ed.keys('C-g');
});

test('RET during a cold worker query uses the current input, not an obsolete answer', async () => {
  const choices = Array.from({ length: 100_000 }, (_, i) => `packages/feature-${i}/resource-file.ts`);
  choices.push('zebra/quick-start.ts');
  const picked = Promise.withResolvers<string>();
  L.CMD('fuzzy-fixture', '', '', 'A large test picker.', async () => {
    picked.resolve(await Ed.readMini('Choose: ', '', () => choices, { kind: 'large-fuzzy', require: true, onSelect() {} }));
    return false;
  });
  Ed.feedKey('<cmd:fuzzy-fixture>'); await ed.type('zbr qkst');
  assert.equal(E.minibuf.text, 'zbr qkst', 'typing does not wait for the worker');
  await ed.keys('RET');
  assert.equal(await picked.promise, 'zebra/quick-start.ts');
});
