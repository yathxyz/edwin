// Compare actual command dispatch on two editor trees, one process per editor image.
// Node 24: node test/markdown-outline-trace.mts BEFORE_ROOT [AFTER_ROOT]
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const commands = ['markdown-cycle', 'markdown-global-cycle', 'markdown-overview', 'markdown-content', 'markdown-show-all',
  'evil-close-fold', 'evil-open-fold-rec', 'evil-open-fold', 'evil-toggle-fold', 'markdown-narrow-to-subtree',
  'markdown-next-visible-heading', 'markdown-previous-visible-heading', 'outline-up-heading',
  'markdown-forward-heading-same-level', 'markdown-backward-heading-same-level', 'markdown-promote-subtree',
  'markdown-demote-subtree', 'markdown-promote', 'markdown-demote', 'markdown-move-subtree-up',
  'markdown-move-subtree-down', 'markdown-meta-return'];
const texts = ['intro\n## Alpha\nbody\n\n#### Jump\nchild\n### Middle\nmore\n\n## Peer\nlast',
  '# Outer\n\n# Two\n### Child\n```\n# fake\n```\n## Final\n\n', '###### Six\nx\n###### Other\ny\n', 'just text\n1) [X] tail'];

async function trace(root: string) {
  const { startEdwin }: typeof import('./headless.mts') = await import(pathToFileURL(resolve(root, 'test/headless.mts')).href);
  const h = await startEdwin({ mode: 'gen', workers: false });
  for (const text of texts) {
    const positions = [0, text.indexOf('\n') + 1, Math.floor(text.length / 2), text.length];
    for (const [j, p] of positions.entries()) for (const cmd of commands) {
      const b = h.Ed.getBufferCreate('compare.md'); h.Ed.setWindowBuffer(b); b.text = text;
      h.eval('(markdown-mode) (evil-emacs-state)'); b.pt = p;
      if (j === 1 && text.startsWith('#')) {
        const s = text.indexOf('\n'); h.Ed.setBufferFolds(b, [{ s, e: text.indexOf('\n', s + 1) }]);
      }
      if (j === 2) h.eval('(markdown-content)');
      const results = [];
      for (let i = 0; i < (cmd.includes('cycle') ? 3 : 1); i++) {
        h.Ed.feedKey(`<cmd:${cmd}>`); await h.Ed.whenIdle();
        results.push([b.text, b.pt, h.E.echo, h.Ed.getBufferFolds(b), b.restriction || null, b.evilState]);
      }
      console.log(JSON.stringify([text, p, cmd, results])); h.eval('(kill-buffer "compare.md")');
    }
  }
}

const [before, after] = process.argv.slice(2);
if (before === '--trace') await trace(after);
else {
  assert.ok(before, 'usage: node test/markdown-outline-trace.mts BEFORE_ROOT [AFTER_ROOT]');
  const run = (root: string) => execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', import.meta.filename,
    '--trace', root], { encoding: 'utf8' }).trimEnd().split('\n');
  const expected = run(before), actual = run(after ?? resolve(import.meta.dirname, '..'));
  assert.equal(actual.length, texts.length * 4 * commands.length);
  assert.equal(actual.length, expected.length);
  actual.forEach((row, i) => assert.equal(row, expected[i]));
  console.log(`${actual.length} matching command traces (generator)`);
}
