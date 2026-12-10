import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import type { HeadlessEdwin } from './headless.mts';

const [mode, family = 'indent'] = process.argv.slice(2);
assert.ok(mode === 'direct' || mode === 'gen');
const root = process.env.EDWIN_ROOT;
const { startEdwin }: { startEdwin: (opts: { mode: typeof mode; workers: boolean }) => Promise<HeadlessEdwin> } =
  await import(root ? pathToFileURL(`${root}/test/headless.mts`).href : './headless.mts');
const { Ed, keys, type, eval: ev } = await startEdwin({ mode, workers: false });
const b = Ed.getBufferCreate('indent-fill-bench');
Ed.setWindowBuffer(b);
ev('(set! corfu-auto #f)');
const rowCount = family === 'indent-large' ? Number(process.argv[4] ?? 2_000) : 200;
const rows = Array.from({ length: rowCount }, (_, i) => `word${i}\n`);
const flat = rows.join(''), indented = rows.map(row => '  ' + row).join('');
const lisp = ['(begin\n', ...rows.slice(0, -1), 'last)\n'].join('');
const lispIndent = '(begin\n' + indented.slice(0, indented.lastIndexOf('  word')) + '  last)\n';
const python = rows.map(row => 'if True:\n' + row).join(''), pythonIndent = rows.map(row => 'if True:\n    ' + row).join('');
let cases: [string, string, string, string, string, string][] = [
  ['Lisp indent-region', 'scheme-mode', lisp, lispIndent, 'region', '<cmd:indent-region>'],
  ['Lisp =G', 'scheme-mode', lisp, lispIndent, '=', 'G'],
  ['Python indent-region', 'python-mode', python, pythonIndent, 'region', '<cmd:indent-region>'],
  ['200>>', 'fundamental-mode', flat, indented, '2 0 0 >', '>'],
  ['200<<', 'fundamental-mode', indented, flat, '2 0 0 <', '<'],
];
if (family === 'fill' || family === 'fill-existing') {
  const paragraph = Array(96).fill('  // alpha beta gamma delta').join('\n');
  const filled = Array(96).fill('  // alpha beta\n  // gamma\n  // delta').join('\n');
  cases = [
    ['fill-paragraph', 'text-mode', paragraph, filled, 'prose', '<cmd:fill-paragraph>'],
    ['auto-fill space', 'text-mode', 'alpha beta gamma', 'alpha beta\ngamma ', 'auto', ' '],
    ['non-space self insert', 'text-mode', 'alpha beta gamma', 'alpha beta gammax', 'auto', 'x'],
  ];
  if (family === 'fill') cases.push(
    ['fill-region', 'text-mode', paragraph, filled, 'prose-region', '<cmd:fill-region>'],
    ['gqG', 'text-mode', paragraph, filled, 'g q', 'G'],
    ['gwG', 'text-mode', paragraph, filled, 'g w', 'G'],
  );
} else if (family === 'indent-large') cases = cases.slice(0, 1);
else assert.equal(family, 'indent');
for (const [label, major, before, after, prepare, key] of cases) {
  const times = [];
  for (let i = -4; i < 21; i++) {
    b.text = before; Ed.clearUndo(b); b.pt = 0;
    ev(`(${major}) (evil-normal-state)`);
    if (major === 'fundamental-mode') ev('(setq-local evil-shift-width 2)');
    if (family.startsWith('fill')) ev('(setq-local fill-column 15)');
    if (prepare === 'auto' || prepare.startsWith('prose')) ev('(evil-emacs-state)');
    if (prepare === 'auto') { b.pt = b.rope.length; ev('(auto-fill-mode 1)'); }
    else if (prepare.endsWith('region')) ev('(set-mark (point-max))');
    else if (prepare !== 'prose') await keys(prepare);
    const start = performance.now();
    if (prepare === 'auto') await type(key); else await keys(key);
    const elapsed = performance.now() - start;
    assert.equal(b.text, after, label);
    if (i >= 0) times.push(elapsed);
  }
  times.sort((a, b) => a - b);
  console.log(`${mode} ${label} ${times[10].toFixed(3)} / ${times[19].toFixed(3)} ms`);
}
