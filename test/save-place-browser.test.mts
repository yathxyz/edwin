// The save-place and recentf stores of a standalone page (src/stack.ts) in a real browser.
import test from 'node:test';
import assert from 'node:assert/strict';
import { inStandalonePage } from './standalone.mts';

test('the place and the visit of the last moment outlive the page that closes', async t => {
  const result = await inStandalonePage(t, `
    const owner = doc.defaultView.parent;
    const open = async () => {
      const frame = owner.document.createElement('iframe'), loaded = Promise.withResolvers();
      frame.onload = loaded.resolve;
      frame.src = '/index.html';
      owner.document.body.append(frame);
      await loaded.promise;
      await frame.contentWindow.Ed.whenIdle();
      return frame;
    };
    const page = await open(), { Ed } = page.contentWindow;
    for (const k of [':', 'e', 'SPC', 'n', '.', 't', 'RET', 'i', 'a', 'RET', 'b', 'RET', 'c', 'ESC', ':', 'w', 'RET', 'k']) { Ed.feedKey(k); await Ed.whenIdle(); }
    const { file, pt } = Ed.E.current;
    page.remove();
    const next = (await open()).contentWindow;
    const stored = k => JSON.parse(next.EdHost.storage.get('edwin:' + k));
    return JSON.stringify({ file, pt, place: stored('places')?.[file], recent: stored('recentf')?.[0] });
  `);
  const { file, pt, place, recent } = JSON.parse(result);
  assert.ok(file && pt > 0, result);
  assert.equal(place, pt, result);
  assert.equal(recent, file);
});
