// A host displaying HTML and runs together can ask for absolute span offsets (no .ln wrappers).
// Click the start of its second row and check the cursor that Edwin draws at that buffer position.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inStandalonePage } from './standalone.mts';

for (const edit of [true, false]) {
  test(`cached absolute spans after ${edit ? 'an edit above the row' : 'a line-relative draw'}`, async t => {
    const cursor = await inStandalonePage(t, `
      const b = Ed.getBufferCreate('offsets.txt'), frame = Ed.E.frame;
      b.text = 'x\\nsame'; frame.showBuffer(b);
      const before = Ed.renderBuffer(b, { pt: 0, runs: true, lines: ${!edit} });
      ${edit ? "Ed.applyOps(b, [[0, '', 'x']]);" : ''}
      const rows = Ed.renderBuffer(b, { pt: 0, runs: true, lines: false, cache: before.cache });
      const view = doc.createElement('div');
      view.style.cssText = 'position:fixed;top:0;left:0;z-index:100;background:white;white-space:pre';
      view.innerHTML = rows.map(r => r.html).join('\\n'); doc.body.append(view);
      const rect = view.lastElementChild.getBoundingClientRect();
      const pos = Ed.posFromPoint(rect.left + 1, rect.top + rect.height / 2, { view, buffer: b });
      if (pos === null) throw Error('no hit on second row');
      view.remove(); frame.setPoint(pos); Ed.render();
      return doc.querySelector('#windows .ln .cur').textContent;
    `);
    assert.equal(cursor, 's');
  });
}

for (const mode of ['direct', 'gen']) test(`Avy uses the physical last displayed line after narrowing (${mode})`, async t => {
  const result = await inStandalonePage(t, `
    win.Scheme.setMode('${mode}');
    const b = Ed.getBufferCreate('viewport.txt'), w = Ed.E.sel, prefix = 'old\\n'.repeat(99);
    b.text = prefix + 'first\\nsecond\\nthird\\nfourth'; Ed.setWindowBuffer(b);
    Ed.restrictBuffer(b, prefix.length, b.rope.length); Ed.render();
    const last = w.lastLine, shown = [...w.view.children].map(r => r.textContent.trim());
    for (const k of Ed.kbd('<cmd:avy-goto-line> f').split(' ')) Ed.feedKey(k);
    await Ed.whenIdle();
    return JSON.stringify([last, shown, b.pt - prefix.length]);
  `);
  assert.deepEqual(JSON.parse(result), [103, ['first', 'second', 'third', 'fourth'], 19]);
});

test('Avy page labels retain glyph advances; a scrolled-out label cannot take a key', async t => {
  const result = await inStandalonePage(t, `
    const b = Ed.getBufferCreate('avy-page.txt'), w = Ed.E.sel;
    Ed.setWindowBuffer(b); b.text = '.界界!' + '.'.repeat(500) + '界'; b.pt = 0;
    win.L.evalText('(evil-emacs-state) (set! truncate-lines #t)');
    const keys = async s => { for (const k of Ed.kbd(s).split(' ')) Ed.feedKey(k); await Ed.whenIdle(); };
    const bangX = () => {
      const walker = doc.createTreeWalker(w.view.firstElementChild, 4);
      for (let node; (node = walker.nextNode());) {
        const i = node.nodeValue.indexOf('!');
        if (i !== -1) { const r = doc.createRange(); r.setStart(node,i); r.setEnd(node,i+1); return r.getBoundingClientRect().left; }
      }
    };
    Ed.render(); const before = bangX();
    await keys('<cmd:avy-goto-char> 界');
    const labels = [...w.view.querySelectorAll('.avy')].map(e => e.textContent);
    const shift = Math.abs(bangX() - before);
    w.view.scrollLeft = w.view.scrollWidth; const scrolled = w.view.scrollLeft > 0;
    await keys('s');
    return JSON.stringify([labels, shift < 0.1, scrolled, b.text.startsWith('s.界界!')]);
  `);
  assert.deepEqual(JSON.parse(result), [['a', 's'], true, true, true]);
});
