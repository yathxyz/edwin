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
const b = Ed.getBufferCreate('avy-bench'); Ed.setWindowBuffer(b);
const outside = 'out of sight\n'.repeat(10_000), row = '  Tok tok ToK (tok) ' + 'alpha beta '.repeat(5) + '\n';
const w = E.sel; w.start = outside.length; w.lastLine = 10_020; w.rows = 20;
ev('(set! corfu-auto #f) (evil-normal-state)');
for (const [command, trigger, query] of [
  ['char', 'SPC a', 'k'], ['char-2', '<cmd:avy-goto-char-2>', 'ok'], ['line', 'SPC l', ''],
  ['symbol-1', 'SPC s', 't'], ['word-1', '<cmd:avy-goto-word-1>', 't'],
  ['dense char (660 labels)', 'SPC a', 'o'],
] as const) {
  b.text = outside + (command.startsWith('dense') ? 'o'.repeat(33) + '\n' : row).repeat(20) + outside;
  const steps: number[][] = [];
  for (let i = -4; i < 21; i++) {
    b.pt = outside.length; let step = 0;
    async function key(k: string) {
      const start = performance.now(); await keys(k); const ms = performance.now() - start;
      if (i >= 0) (steps[step] ??= []).push(ms);
      step++;
    }
    await key(trigger);
    for (const c of query) await key(c);
    const candidates: Map<number, string> | undefined = E.avy?.labels;
    assert.ok(candidates?.size, `${command}: ${E.echo}`);
    const [target, label] = [...candidates!].at(-1)!;
    for (const c of label) await key(c);
    assert.equal(b.pt, target + (command === 'line' ? 2 : 0));
  }
  console.log(mode, command, '(trigger, query keys, label keys) p50/p95 ms:',
    steps.map(a => { a.sort((x, y) => x - y); return `${a[10].toFixed(3)}/${a[19].toFixed(3)}`; }).join(' '));
}
