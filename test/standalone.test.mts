// After stripping src to .js, run with CHROMIUM=/path/to/chromium node --test test/standalone.test.mts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inStandalonePage } from './standalone.mts';

test('the standalone page opens the start screen, with an editable *scratch* one key away', async t => {
  const firstLine = await inStandalonePage(t, `
    if (Ed.E.current.name !== '*Edwin*') throw Error('Expected the start screen: ' + Ed.E.current.name);
    for (const key of ['q', 'i', 'X', 'Y', 'Z', 'Escape']) {
      const ev = new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      if (doc.activeElement.dispatchEvent(ev)) throw Error('Key not handled: ' + key);
    }
    await Ed.whenIdle();
    return doc.querySelector('#windows .ln').textContent;
  `);
  assert.match(firstLine, /XYZ;; Edwin/);
});

test('the standalone page honors the saved init opting out of the start screen', async t => {
  const name = await inStandalonePage(t, `return Ed.E.current.name;`, false, {
    'lmacs:file:init.scm': '(set! edwin-start-screen #f)',
  });
  assert.equal(name, '*scratch*');
});

test('side-by-side diff paints filler, word changes, and matching DOM rows', async t => {
  const result = await inStandalonePage(t, `
    const left = Ed.getBufferCreate('left.txt'), right = Ed.getBufferCreate('right.txt');
    left.text = 'heading\\nold apple\\nanchor\\n';
    right.text = 'heading\\nnew apple\\ninserted\\nanchor\\n';
    await win.EdSideDiff.open([{buffer: left}, {buffer: right}]);
    Ed.render();
    const panes = [...doc.querySelectorAll('#windows .diff-pane')];
    const a = panes[0].querySelectorAll('.ln'), b = panes[1].querySelectorAll('.ln');
    return JSON.stringify({
      filler: a[2].classList.contains('diff-gap'),
      inserted: b[2].textContent,
      words: panes.map(p => [...p.querySelectorAll('.diff-word')].map(w => w.textContent).join('')),
      anchors: [a[3].textContent, b[3].textContent],
      aligned: a[3].getBoundingClientRect().top === b[3].getBoundingClientRect().top,
    });
  `);
  assert.deepEqual(JSON.parse(result), { filler: true, inserted: 'inserted', words: ['old', 'new'], anchors: ['anchor', 'anchor'], aligned: true });
});

test('a saved session wins over startup and restores the start screen in its own tab', async t => {
  const tab = (name: string) => ({
    root: { buffer: { kind: 'buffer', name }, point: 0, start: 0, hscroll: 0, previous: [] },
    selected: 0, history: [],
  });
  const result = await inStandalonePage(t, `
    const selected = Ed.E.current.name;
    win.L.call('tab-first', []);
    Ed.render();
    const screen = doc.querySelector('#windows').innerText;
    const ev = new win.KeyboardEvent('keydown', { key: 'q', bubbles: true, cancelable: true });
    doc.activeElement.dispatchEvent(ev);
    await Ed.whenIdle();
    return JSON.stringify([selected, screen.includes('Recent projects'), Ed.E.current.name]);
  `, false, {
    'lmacs:file:init.scm': '(set! layout-restore-last-session #t)',
    'edwin:layout:session-local': JSON.stringify({ version: 2, selected: 1, tabs: [tab('*Edwin*'), tab('restored')] }),
  });
  assert.deepEqual(JSON.parse(result), ['restored', true, '*scratch*']);
});

test('frame lifecycle: a new frame starts at its buffer’s point', async t => {
  const result = await inStandalonePage(t, `
    const root = doc.body.appendChild(doc.createElement('div')), b = Ed.getBufferCreate('point.txt');
    b.text = 'abcdef'; b.pt = 3;
    const f = Ed.makeFrame(root, { buffer: b, kind: 'card' });
    const beforeSelection = f.point();
    Ed.selectFrame(f); Ed.render();
    return JSON.stringify([beforeSelection, f.point(), root.querySelector('.cur').textContent]);
  `);
  assert.deepEqual(JSON.parse(result), [3, 3, 'd']);
});

// Capture the actual callback enqueued by scheduleRender so we can deliver it on either side of deletion.
const queueRedisplay = `
  const callbacks = [], host = bootOptions.host, nextFrame = host.nextFrame;
  host.nextFrame = cb => callbacks.push(cb);
  Ed.scheduleRender();
  host.nextFrame = nextFrame;
  if (callbacks.length !== 1) throw Error('Expected one queued redisplay, got ' + callbacks.length);
  const redraw = callbacks[0];
`;

test('frame lifecycle: focus, resize and queued redisplay before boot', async t => {
  const result = await inStandalonePage(t, `
    const f = bootOptions.frame, input = f.el('input'), windows = f.el('windows');
    f.focus();
    const sizeGen = Ed.E.sizeGen;
    win.dispatchEvent(new win.Event('resize'));
    ${queueRedisplay}
    redraw();
    const before = [doc.activeElement === input, Ed.E.sizeGen > sizeGen, Ed.E.frame === f,
                    f.buffer, windows.childElementCount];
    Ed.boot(bootOptions);
    return JSON.stringify({ before, after: [doc.activeElement === input, f.focused,
      windows.querySelector('.ml-name').textContent, !!windows.querySelector('.cur:not(.ghost)')] });
  `, true);
  assert.deepEqual(JSON.parse(result), {
    before: [true, true, true, null, 0],
    after: [true, true, '*scratch*', true],
  });
});

test('frame lifecycle: a second boot is rejected without replacing the live window', async t => {
  const result = await inStandalonePage(t, `
    const f = Ed.E.frame, w = f.sel;
    f.setPoint(7);
    let error = '';
    try { Ed.boot({ host: Ed.host, frame: f }); } catch (e) { error = e.message; }
    return JSON.stringify([error, Ed.E.frame === f, f.sel === w, f.point()]);
  `);
  const [error, ...live] = JSON.parse(result);
  assert.match(error, /already booted/);
  assert.deepEqual(live, [true, true, 7]);
});

test('frame lifecycle: removing the frame before boot leaves the host bootable', async t => {
  const result = await inStandalonePage(t, `
    const f = bootOptions.frame, windows = f.el('windows');
    ${queueRedisplay}
    f.destroy(); redraw();
    let error = '';
    try { Ed.boot(bootOptions); } catch (e) { error = e.message; }
    if (!/not a live frame/.test(error)) throw Error('Expected a dead-frame error, got: ' + error);
    Ed.boot({ host });
    return JSON.stringify([Ed.E.frames.length, Ed.E.frame, Ed.E.current.name, windows.childElementCount]);
  `, true);
  assert.deepEqual(JSON.parse(result), [0, null, '*scratch*', 0]);
});

test('the page tab bar sits above the panes and accepts click and middle click', async t => {
  const result = await inStandalonePage(t, `
    const f = Ed.E.frame, first = f.sel;
    const hiddenWithOne = !doc.querySelector('.ed-tab-bar') || doc.querySelector('.ed-tab-bar').hidden;
    win.L.call('tab-new', []);
    const b = Ed.getBufferCreate('web-tab');
    Ed.setWindowBuffer(b); b.modified = true;
    Ed.render();
    const bar = doc.querySelector('.ed-tab-bar'), tabs = bar.querySelectorAll('[role=tab]');
    const above = bar.getBoundingClientRect().bottom <= f.el('windows').getBoundingClientRect().top;
    const labels = [...tabs].map(tab => tab.textContent);
    tabs[0].click();
    const selectedFirst = f.sel === first && Ed.E.current.name === '*Edwin*';
    bar.querySelectorAll('[role=tab]')[1].dispatchEvent(new win.MouseEvent('auxclick', { bubbles: true, button: 1, cancelable: true }));
    return JSON.stringify([hiddenWithOne, above, labels, selectedFirst, bar.hidden, b.modified]);
  `);
  assert.deepEqual(JSON.parse(result), [true, true, ['1: *Edwin*', '2*: web-tab'], true, true, true]);
});

test('multiple cursors show separately, select occurrences, and toggle on Alt+click', async t => {
  const result = await inStandalonePage(t, `
    const b = Ed.E.current;
    b.text = 'alpha beta\\nalpha delta\\nalpha omega\\n'; b.pt = 0;
    const send = (key, ctrlKey = false) => doc.activeElement.dispatchEvent(
      new win.KeyboardEvent('keydown', { key, ctrlKey, bubbles: true, cancelable: true }));
    send('c', true); send('m'); send('f'); await Ed.whenIdle();
    const root = doc.querySelector('#windows');
    const count = () => root.querySelectorAll('.cursor-secondary').length;
    const first = [root.querySelectorAll('.cur:not(.ghost)').length, count(),
      !!root.querySelectorAll('.ln')[0].querySelector('.rg'),
      !!root.querySelectorAll('.ln')[1].querySelector('.rg'),
      root.textContent.includes('2 cursors')];
    const line = root.querySelectorAll('.ln')[2], rect = line.firstElementChild.getBoundingClientRect();
    const toggle = () => line.dispatchEvent(new win.MouseEvent('mousedown', {
      button: 0, altKey: true, clientX: rect.left + 1, clientY: rect.top + 2, bubbles: true, cancelable: true }));
    const pt = b.pt;
    toggle(); const added = count();
    toggle(); const removed = count();
    return JSON.stringify([first, added, removed, b.pt === pt]);
  `, false, { 'lmacs:file:init.scm': '(set! edwin-start-screen #f)' });
  assert.deepEqual(JSON.parse(result), [[1, 1, true, true, true], 2, 1, true]);
});
