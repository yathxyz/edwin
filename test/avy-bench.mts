import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import type { HeadlessEdwin } from './headless.mts';

// Run the same real command/argument/label keys on each checkout, excluding setup and idle time between keys.
const mode = process.argv[2];
assert.ok(mode === 'direct' || mode === 'gen');
const root = process.env.EDWIN_ROOT;
const { startEdwin }: { startEdwin(opts: { mode: typeof mode; workers: boolean }): Promise<HeadlessEdwin> } =
  await import(root ? pathToFileURL(`${root}/test/headless.mts`).href : './headless.mts');
const { Ed, E, keys, eval: ev } = await startEdwin({ mode, workers: false });
Ed.makeFrame(null, { backend: { size: () => ({ cols: 100, rows: 22 }), draw() {} } });
const b = Ed.getBufferCreate('avy-bench'); Ed.setWindowBuffer(b);
const outside = 'out of sight\n'.repeat(10_000), row = '  Tok tok ToK (tok) ' + 'alpha beta '.repeat(5) + '\n';
ev('(set! corfu-auto #f) (set! display-line-numbers #f) (evil-normal-state)');
for (const [command, trigger, query] of [
  ['char', 'SPC a', 'k'], ['char-2', '<cmd:avy-goto-char-2>', 'ok'], ['line', 'SPC l', ''],
  ['symbol-1', 'SPC s', 't'], ['word-1', '<cmd:avy-goto-word-1>', 't'],
  ['dense char (660 labels)', 'SPC a', 'o'],
] as const) {
  const dense = command.startsWith('dense'), text = dense ? 'o'.repeat(33) + '\n' : row;
  b.text = outside + text.repeat(20) + outside;
  const offsets = dense ? Array.from({ length: 33 }, (_, i) => i) : command === 'line' ? [0] :
    command === 'char' ? [4, 8, 12, 17] : command === 'char-2' ? [3, 7, 11, 16] : [2, 6, 10, 15];
  const expected = Array.from({ length: 20 }, (_, i) => offsets.map(p => outside.length + i * text.length + p)).flat();
  const target = expected.at(-1)!;
  const steps: number[][] = [];
  for (let i = -4; i < 21; i++) {
    b.pt = outside.length; E.recenter = 'top'; Ed.render(); let step = 0;
    async function key(k: string) {
      const start = performance.now(); await keys(k); const ms = performance.now() - start;
      if (i >= 0) (steps[step] ??= []).push(ms);
      step++;
    }
    await key(trigger);
    for (const c of query) await key(c);
    const candidates: Map<number, string> | undefined = E.avy?.labels;
    assert.deepEqual(candidates && [...candidates.keys()], expected, `${command}: ${E.echo}`);
    const label = candidates!.get(target)!;
    for (const c of label) await key(c);
    assert.equal(b.pt, target + (command === 'line' ? 2 : 0));
  }
  console.log(mode, command, '(trigger, query keys, label keys) p50/p95 ms:',
    steps.map(a => { a.sort((x, y) => x - y); return `${a[10].toFixed(3)}/${a[19].toFixed(3)}`; }).join(' '));
}
