import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import type { HeadlessEdwin } from './headless.mts';

const [mode, ...only] = process.argv.slice(2);
assert.ok(mode === 'direct' || mode === 'gen', 'usage: scheme-moves-bench.mts direct|gen [case|fill|join]');
const root = process.env.EDWIN_ROOT;
const { startEdwin }: { startEdwin: (opts: { mode: typeof mode; workers: boolean }) => Promise<HeadlessEdwin> } =
  await import(root ? pathToFileURL(`${root}/test/headless.mts`).href : './headless.mts');
const { Ed, keys, type, eval: ev } = await startEdwin({ mode, workers: false });
ev('(set! corfu-auto #f) (set! fill-column 15)');
const b = Ed.getBufferCreate('scheme-moves-bench');
Ed.setWindowBuffer(b);

const outer = 'More text outside the edit with ordinary words.\n'.repeat(10_000);
const before = outer + '\n', after = '\n\n' + outer;
const phrase = 'hELLo Straße Σ';
const sparse = 'A'.repeat(32_000);
const paragraph = Array(96).fill('  // alpha beta gamma delta').join('\n');
const filled = Array(96).fill('  // alpha beta\n  // gamma\n  // delta').join('\n');
const lines = ['one', ...Array(11).fill('  two')].join('\n');
const joined = 'one' + ' two'.repeat(11), raw = 'one' + '  two'.repeat(11);
const cases = [
  ['case', 'upcase-region', phrase, 'HELLO STRASSE Σ', 'mark', '<cmd:upcase-region>'],
  ['case', 'downcase-region', phrase, 'hello straße σ', 'mark', '<cmd:downcase-region>'],
  ['case', 'capitalize-region', phrase, 'Hello Straße Σ', 'mark', '<cmd:capitalize-region>'],
  ['case', 'upcase-region sparse', sparse + 'b' + sparse, sparse + 'B' + sparse, 'mark', '<cmd:upcase-region>'],
  ['case', 'upcase-word (M-u)', phrase, 'HELLO Straße Σ', 'emacs', 'M-u'],
  ['case', 'downcase-word (M-l)', phrase, 'hello Straße Σ', 'emacs', 'M-l'],
  ['case', 'capitalize-word (M-c)', phrase, 'Hello Straße Σ', 'emacs', 'M-c'],
  ['case', 'evil-upcase (gUw)', phrase, 'HELLO Straße Σ', 'g U', 'w'],
  ['case', 'evil-downcase (guw)', phrase, 'hello Straße Σ', 'g u', 'w'],
  ['case', 'evil-invert-case (g~w)', phrase, 'HellO Straße Σ', 'g ~', 'w'],
  ['case', 'evil-invert-char (5~)', phrase, 'HellO Straße Σ', '5', '~'],
  ['case', 'transpose-chars', 'abcd', 'acbd', 'char-transpose', '<cmd:transpose-chars>'],
  ['transpose', 'transpose-words', 'alpha, beta', 'beta, alpha', 'word-transpose', '<cmd:transpose-words>'],
  ['transpose', 'transpose-lines', 'alpha\nbeta', 'beta\nalpha', 'line-transpose', '<cmd:transpose-lines>'],
  ['fill', 'fill-paragraph (SPC y w)', paragraph, filled, 'SPC y', 'w'],
  ['join', 'evil-join (12J)', lines, joined, '1 2', 'J'],
  ['join', 'evil-join-whitespace (12gJ)', lines, raw, '1 2 g', 'J'],
  ['join', 'evil-join-lines (Visual J)', lines, joined, 'V 1 1 j', 'J'],
  ['join', 'evil-ex-join (:.,.+11j)', lines, joined, ':.,.+11j', 'RET'],
] as const;
for (const [group, name, input, output, setup, trigger] of cases) {
  if (only.length && !only.includes(group)) continue;
  const samples: number[] = [];
  for (let i = -5; i < 21; i++) {
    b.text = before + input + after;
    Ed.clearUndo(b);
    b.pt = before.length;
    ev(setup === 'emacs' || setup === 'mark' || setup.endsWith('-transpose') ? '(evil-emacs-state)' : '(evil-normal-state)');
    if (setup === 'char-transpose') b.pt += 2;
    else if (setup === 'word-transpose') b.pt += 5;
    else if (setup === 'line-transpose') b.pt += 6;
    else if (setup === 'mark') ev(`(set-mark ${before.length + input.length + 1})`);
    else if (setup.startsWith(':')) await type(setup);
    else if (setup !== 'emacs') await keys(setup);
    const start = performance.now();
    await keys(trigger);
    const elapsed = performance.now() - start;
    assert.equal(b.rope.slice(before.length, before.length + output.length + 2), output + '\n\n', name);
    if (i >= 0) samples.push(elapsed);
  }
  samples.sort((a, b) => a - b);
  console.log(`${mode} ${name}: ${samples[10].toFixed(3)} / ${samples[19].toFixed(3)} ms p50 / p95`);
}
