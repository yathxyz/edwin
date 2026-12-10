// Node 24: [EDWIN_ROOT=/path/to/tree] node --random-seed=1 --no-concurrent-recompilation test/markdown-excerpt-link-bench.mts direct|gen
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [mode] = process.argv.slice(2);
assert.ok(mode === 'direct' || mode === 'gen');
const root = process.env.EDWIN_ROOT ?? resolve(import.meta.dirname, '..');
const { startEdwin }: typeof import('./headless.mts') = await import(pathToFileURL(resolve(root, 'test/headless.mts')).href);
const { Ed, E, L, keys, eval: ev } = await startEdwin({ mode, workers: false });
assert.equal(L.S.mode, mode);
const picked = 'z file (one).md';
Ed.Store.set(picked, 'saved destination');
for (let i = 0; i < 9999; i++) Ed.Store.set(`link-bench/n${i}.md`, 'saved fixture');

const prefix = '> ```scheme\n', body = 'a [label] β\nother line', note = prefix + '> ' + body.replace('\n', '\n> ') + '\n> ```\n';
const linked = note.replace('a [label] β', '[a \\[label\\] β!](z%20file%20%28one%29.md)');
const source = Ed.getBufferCreate('link-bench.md');
Ed.setWindowBuffer(source);
source.text = note;
ev('(set! corfu-auto #f) (markdown-mode) (evil-emacs-state)');
source.pt = note.indexOf('a [label] β');
const main = E.sel;
await keys('<cmd:markdown-edit-code-body>');
const pane = E.sel, view = E.current;
assert.notEqual(view, source);
// Exercise the inline command runner without changing which Markdown container bindings it inherits.
ev(`(let ((old fence-editing-commands))
       (set! fence-editing-commands (lambda () (cons 'markdown-insert-link (old)))))`);

const stepNames = ['open', 'filter', 'target', 'edit description', 'commit'];
for (const [surface, window, buffer, start] of [
  ['excerpt', pane, view, 0], ['inline', main, source, note.indexOf('a [label] β')],
] as const) {
  Ed.selectWindow(window);
  ev('(evil-emacs-state)');
  const samples: number[][] = [];
  for (let rep = -5; rep < 21; rep++) {
    buffer.pt = start + 'a [label] β'.length;
    L.call('set-mark', [start + 1]);
    const times = [performance.now()];
    await keys('<cmd:markdown-insert-link>');
    Ed.miniView();
    times.push(performance.now());
    assert.equal(E.mini?.prompt, 'Link: ');
    await keys('z');
    const choices = Ed.miniCandidates();
    times.push(performance.now());
    assert.equal(choices[E.mini.index], picked);
    await keys('RET');
    times.push(performance.now());
    assert.equal(E.mini?.prompt, 'Description: ');
    assert.equal(E.minibuf.text, 'a [label] β');
    await keys('!');
    times.push(performance.now());
    assert.equal(E.minibuf.text, 'a [label] β!');
    await keys('RET');
    times.push(performance.now());
    assert.equal(E.mini, null);
    assert.equal(source.text, linked, E.echo);
    await keys('<cmd:undo>');
    assert.equal(source.text, note);
    if (rep === -5 || rep >= 0) samples.push(stepNames.map((_, i) => times[i + 1] - times[i]));
  }
  console.log(`${mode} ${surface} (10,000 saved files)`);
  for (let i = 0; i < stepNames.length; i++) {
    const sorted = samples.slice(1).map(row => row[i]).sort((a, b) => a - b);
    console.log(`  ${stepNames[i]}: first=${samples[0][i].toFixed(3)}, p50=${sorted[10].toFixed(3)}, p95=${sorted[19].toFixed(3)} ms`);
  }
}
