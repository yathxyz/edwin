import assert from 'node:assert/strict';
import { test } from 'node:test';
import '../src/babel-core.ts';

const babel = globalThis.EdBabelCore;
function plan(note: string, expected: [string, string][]) {
  const parsed = babel.parse(note);
  assert.deepEqual(babel.tangleTargetNames(parsed, 'book'), expected.map(([name]) => name));
  assert.deepEqual(babel.tangleFiles(parsed, 'book'), expected);
  assert.deepEqual(babel.babelTanglePlan({ text: note, base: 'book' }), { files: expected });
  const out = babel.tangleProjection(note, 'book');
  assert.deepEqual(out.map(({ name, text }) => [name, text]), expected);
  for (const { text, runs } of out) {
    let next = 0;
    for (const r of runs) {
      assert.equal(r.from, next);
      assert.ok(r.to > r.from);
      const block = parsed.blocks.find(b => b.begin === r.block);
      assert.ok(block && r.origin >= block.begin && r.origin <= block.end);
      if (r.kind === 'literal') {
        assert.ok(block.closed && r.origin >= block.bodyStart && r.origin + (r.to - r.from) <= block.bodyEnd);
        assert.equal(text.slice(r.from, r.to), note.slice(r.origin, r.origin + (r.to - r.from)));
      }
      next = r.to;
    }
    assert.equal(next, text.length);
  }
  return out;
}
function at(out: BabelTangleOutput, pos: number) {
  const run = out.runs.find(r => pos >= r.from && pos < r.to);
  assert.ok(run, `missing output position ${pos}`);
  return [run.kind, run.kind === 'literal' ? run.origin + pos - run.from : run.origin, run.block];
}

test('two targets: prefixed, nested and joined references share export bytes, not write authority', () => {
  const note = [
    '---', '~~~sh tangle=hidden', '~~~', '---', '😀 note',
    '> - ~~~sh {tangle=yes noweb}', '>   echo 😀', '>   $&<<leaf>> | <<outer>>', '>   done', '>   ~~~',
    '~~~python {tangle=other.py noweb=eval}', 'one', '<<ignored>>', '~~~',
    '~~~sh {#leaf noweb-ref=leaf}', 'L1', 'L2', '~~~',
    '~~~sh noweb-ref=leaf', 'L3', '~~~', '~~~sh #outer', 'O<<leaf>>;', 'END', '~~~',
    '  ~~~sh tangle', '  tail', '  ', '  ~~~', '~~~python tangle=other.py', 'z', '', '', '~~~',
  ].join('\r\n');
  const [sh, py] = plan(note, [
    ['book.sh', 'echo 😀\n$&L1\n$&L2\n$&L3 | OL1\n$&<<leaf>> | OL2\n$&<<leaf>> | OL3;\n$&<<leaf>> | END\ndone\n\ntail\n'],
    ['other.py', 'one\n<<ignored>>\n\nz\n'],
  ]);
  const opener = note.indexOf('> -'), prefix = note.indexOf('$&'), leaf = note.indexOf('<<leaf>>'), outer = note.indexOf('<<outer>>');
  assert.deepEqual(at(sh, sh.text.indexOf('😀') + 1), ['literal', note.indexOf('echo 😀') + 'echo '.length + 1, opener]);
  assert.deepEqual(at(sh, sh.text.indexOf('\n')), ['generated', note.indexOf('\r\n', note.indexOf('echo 😀')), opener]);
  assert.deepEqual(at(sh, sh.text.indexOf('L1')), ['expansion', leaf, opener]);
  assert.deepEqual(at(sh, sh.text.indexOf('$&L2')), ['generated', prefix, opener]);
  assert.deepEqual(at(sh, sh.text.indexOf('L2') + 2), ['generated', leaf, opener], 'join between noweb-ref blocks');
  assert.deepEqual(at(sh, sh.text.indexOf('OL2') + 1), ['expansion', outer, opener], 'nested body jumps to this outer reference');
  assert.deepEqual(at(sh, sh.text.indexOf('<<leaf>>')), ['generated', prefix, opener], 'repeated prefix is the unexpanded text');
  const tailOpen = note.indexOf('  ~~~sh tangle'), tail = note.indexOf('tail');
  assert.deepEqual(at(sh, sh.text.indexOf('done') + 4), ['generated', tailOpen, tailOpen]);
  assert.deepEqual(at(sh, sh.text.indexOf('tail')), ['literal', tail, tailOpen]);
  assert.deepEqual(at(sh, sh.text.length - 1), ['generated', tail + 4, tailOpen]);
  assert.deepEqual(at(py, py.text.indexOf('<<ignored>>')), ['literal', note.indexOf('<<ignored>>'), note.indexOf('~~~python')]);
});

test('plain LF is contiguous; CRLF, bare CR, skipped indentation and normalized suffixes are not', () => {
  const note = '~~~js tangle=x\na\nb\r\nc\rd\n\n\n~~~\n  ~~~js tangle=y\n one\n  two\n\tthree\n~~~';
  const [x, y] = plan(note, [['x', 'a\nb\nc\nd\n'], ['y', 'one\ntwo\n\tthree\n']]);
  assert.deepEqual(x.runs[0], { from: 0, to: 3, kind: 'literal', block: 0, origin: note.indexOf('a\nb') });
  assert.deepEqual(at(x, 3), ['generated', note.indexOf('\r\n'), 0]);
  assert.deepEqual(at(x, 5), ['generated', note.indexOf('\rd'), 0]);
  assert.deepEqual(at(x, 7), ['generated', note.indexOf('d\n') + 1, 0]);
  const open = note.indexOf('  ~~~');
  assert.deepEqual(at(y, 3), ['generated', note.indexOf('one\n') + 3, open]);
  assert.deepEqual(at(y, 4), ['literal', note.indexOf('two'), open]);
  assert.deepEqual(at(y, 8), ['literal', note.indexOf('\tthree'), open]);
});

test('empty expansion leaves a physical seam; empty targets and unterminated blocks have no writable runs', () => {
  const note = [
    '~~~js #empty', '~~~', '~~~js tangle=empty', '~~~', '~~~js tangle=cut noweb', 'x<<empty>>y', '~~~',
    '> ~~~js tangle=open', '> lost quote', 'outside', '~~~js #v', 'referenced', '~~~', '~~~js tangle=open noweb', '<<v>>tail', '',
  ].join('\n');
  const [empty, cut, open] = plan(note, [['empty', '\n'], ['cut', 'xy\n'], ['open', 'lost quote\n\nreferencedtail\n']]);
  assert.deepEqual(at(empty, 0), ['generated', note.indexOf('~~~\n~~~js tangle=cut'), note.indexOf('~~~js tangle=empty')]);
  assert.deepEqual(cut.runs.map(r => [r.kind, r.origin]), [
    ['literal', note.indexOf('x<<')], ['literal', note.indexOf('>>y') + 2], ['generated', note.indexOf('>>y') + 3],
  ]);
  assert.ok(open.runs.every(r => r.kind !== 'literal'));
  assert.deepEqual(at(open, 0), ['generated', note.indexOf('lost quote'), note.indexOf('> ~~~')]);
  assert.deepEqual(at(open, open.text.indexOf('referenced')), ['expansion', note.indexOf('<<v>>'), note.lastIndexOf('~~~js')]);
  assert.deepEqual(at(open, open.text.indexOf('tail')), ['generated', note.indexOf('tail'), note.lastIndexOf('~~~js')]);
  assert.deepEqual(at(open, open.text.length - 1), ['generated', note.length - 1, note.lastIndexOf('~~~js')]);
});

test('errors reach both planners, while target discovery does not expand noweb', () => {
  const chain = (levels: number, double: boolean) => Array.from({ length: levels }, (_, i) =>
    `~~~js #n${i}${i === 0 ? ' noweb=tangle tangle=yes' : ''}\n` +
    (i + 1 === levels ? 'x' : `<<n${i + 1}>>`.repeat(double ? 2 : 1)) + '\n~~~').join('\n');
  plan(chain(65, false), [['book.js', 'x\n']]);
  for (const [note, reason] of [
    ['~~~js noweb tangle=yes\n<<absent>>\n~~~', /no block named absent/],
    ['~~~js #start noweb tangle=yes\n<<other>>\n~~~\n~~~js #other\n<<start>>\n~~~', /cycle through start/],
    [chain(66, false), /nest too deep/],
    ['~~~js noweb tangle=yes\n<<n5>>\n~~~\n' + chain(66, false), /nest too deep/], // A cached subtree still counts towards depth.
    [chain(25, true), /expands past/],
    ['~~~js noweb tangle=yes\n' + '$'.repeat(2048) + '<<many>>\n~~~\n~~~js #many\n' + '\n'.repeat(2100) + 'x\n~~~', /expands past/],
  ] as const) {
    assert.deepEqual(babel.tangleTargetNames(babel.parse(note), 'book'), ['book.js']);
    assert.throws(() => babel.tangleProjection(note, 'book'), reason);
    const result = babel.babelTanglePlan({ text: note, base: 'book' });
    assert.ok('error' in result);
    assert.match(result.error, reason);
  }
});
