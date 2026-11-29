import test from 'node:test';
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';
import '../src/fuzzy.ts';

const ranked = (labels: string[], query: string) => [...EdFuzzy.rank({ labels }, { query })].map(i => labels[i]);

test('orderless fuzzy terms reward word, path, camel-case and consecutive matches', () => {
  assert.deepEqual(ranked(['file-find-notes', 'ordinary', 'notes/findFile'], 'ff nt'), ['notes/findFile', 'file-find-notes']);
  assert.deepEqual(ranked(['xxfile', 'src/file'], 'file'), ['src/file', 'xxfile']);
  assert.deepEqual(ranked(['xxfoo', 'xx-foo'], 'foo'), ['xx-foo', 'xxfoo']);
  assert.deepEqual(ranked(['parsebuffer', 'parseBuffer'], 'pb'), ['parseBuffer', 'parsebuffer']);
  assert.deepEqual(ranked(['file', 'find-file'], 'fil'), ['file', 'find-file']);
  assert.deepEqual(ranked(['axb', 'a.b'], 'a.b'), ['a.b'], 'punctuation is literal');
  assert.deepEqual(ranked(['findFile', 'findfile'], 'F'), ['findFile'], 'explicit capitals are case-sensitive');
  assert.deepEqual(EdFuzzy.marks('find-file', 'fle find'), [[0, 4], [5, 6], [7, 9]]);
  assert.deepEqual(EdFuzzy.marks('İş/🐈cat', 'i 🐈t'), [[0, 1], [3, 5], [7, 8]], 'display marks use UTF-16 offsets');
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
  let picked = '';
  L.CMD('fuzzy-fixture', '', '', 'A large test picker.', async () => {
    picked = await Ed.readMini('Choose: ', '', () => choices, { kind: 'large-fuzzy', require: true, onSelect() {} });
    return false;
  });
  Ed.feedKey('<cmd:fuzzy-fixture>'); await ed.type('zbr qkst');
  assert.equal(E.minibuf.text, 'zbr qkst', 'typing does not wait for the worker');
  await ed.keys('RET');
  assert.equal(picked, 'zebra/quick-start.ts');
});
