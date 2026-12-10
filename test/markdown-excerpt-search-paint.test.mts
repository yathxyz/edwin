import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin } from './headless.mts';

const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, L, keys, type, eval: ev } = await startEdwin({ mode, workers: false });

let noteId = 0;
async function open(surface: 'inline' | 'focused' | 'ordinary') {
  const b = Ed.getBufferCreate(`search-paint-${noteId++}.md`);
  Ed.setWindowBuffer(b, E.sel);
  b.text = surface === 'ordinary' ? '> p left\n> right\n> p left\n> right\n'
    : 'prose\n\n> ~~~scheme\n> p left\n> right\n> p left\n> right\n> ~~~\n';
  b.pt = b.text.indexOf('p left');
  L.call(surface === 'ordinary' ? 'fundamental-mode' : 'markdown-mode', []);
  if (surface === 'focused') {
    Ed.feedKey('<cmd:markdown-edit-code-body>');
    await Ed.whenIdle();
  }
  return E.sel;
}

interface RenderedRow { text: string; runs: { s: number; e: number; cls: string }[] }
function painted(window: unknown, face: 'im' | 'lz', bounds: { from?: number; count?: number } = {}) {
  const { b, opts } = Ed.windowState(window);
  const rows: RenderedRow[] = Ed.renderBuffer(b, { ...opts, ...bounds, runs: true, html: false });
  return rows.map(({ text, runs }) => runs.filter(run => run.cls.split(' ').includes(face))
    .map(run => text.slice(run.s, run.e)).join('')).filter(Boolean);
}

test('inline isearch lazy paint searches the body, not the Markdown quote prefixes', async () => {
  const w = await open('inline');
  ev('(evil-emacs-state)');
  try {
    await keys('C-s >');
    assert.equal(E.isearch.failing, true, 'the logical body has no quote marker');
    assert.deepEqual(painted(w, 'lz'), []);
    await keys('DEL l e f t');
    assert.deepEqual(painted(w, 'lz'), ['left', 'left']);
    assert.deepEqual(painted(w, 'im'), ['left']);
  } finally { await keys('RET'); }
});

for (const surface of ['focused', 'ordinary'] as const) test(`${surface} isearch still paints visible literal hits`, async () => {
  const w = await open(surface);
  ev('(evil-emacs-state)');
  try {
    await keys('C-s l e f t');
    assert.deepEqual(painted(w, 'lz'), ['left', 'left']);
    assert.deepEqual(painted(w, 'im'), ['left']);
  } finally { await keys('RET'); }
});

test('multiline Vim preview paints only the visible pieces of an inline match', async t => {
  const w = await open('inline');
  ev('(evil-normal-state)');
  // This checks the painting, not whether the OS scheduled a 3 ms probe.
  t.mock.method(performance, 'now', () => 0);
  try {
    await type('/left\\nright');
    assert.deepEqual(painted(w, 'im'), ['left', 'right']);
    assert.deepEqual(painted(w, 'lz'), ['left', 'right', 'left', 'right']);
    assert.deepEqual(painted(w, 'im', { from: w.buffer.text.indexOf('> right'), count: 1 }), ['right']);
  } finally { await keys('C-g'); }
});

test('a completed regexp match is discarded if its deadline expires', async t => {
  const { buffer } = await open('ordinary');
  buffer.text = 'one\nleft\nright\nlast';
  const origin = buffer.pt;
  let now = 0, hits = 0;
  t.mock.method(performance, 'now', () => now);
  const exec = RegExp.prototype.exec;
  t.mock.method(RegExp.prototype, 'exec', function (this: RegExp, text: string) {
    const result = exec.call(this, text);
    if (result?.[0] === 'left\nright') { hits++; now += 4; }
    return result;
  });
  assert.throws(() => ev(`(let ((iter (search-open (search-compile ${JSON.stringify('left\\nright')} 'vim 'sensitive)
                                                  (point-min) (point-max) (point-min) 1)))
                            (unwind-protect (search-next iter 1 3) (search-close! iter)))`),
    { kind: 'search-timeout' });
  assert.equal(hits, 1, 'matching completed, then the deadline expired');
  assert.equal(buffer.pt, origin);
});
