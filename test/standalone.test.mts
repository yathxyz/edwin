// After stripping src to .js, run with CHROMIUM=/path/to/chromium node --test test/standalone.test.mts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inStandalonePage } from './standalone.mts';

test('the standalone start screen opens an empty Markdown scratch with working faces and fold keys', async t => {
  const result = await inStandalonePage(t, `
    if (Ed.E.current.name !== '*Edwin*') throw Error('Expected the start screen: ' + Ed.E.current.name);
    const root = doc.querySelector('#windows'), start = root.innerText, keys = Ed.E.current.text;
    const markdownBeforeScratch = win.L.evalText("(featurep 'markdown)");
    function send(key) {
      const ev = new win.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      if (doc.activeElement.dispatchEvent(ev)) throw Error('Key not handled: ' + key);
    }
    send('q');
    await Ed.whenIdle();
    const b = Ed.E.current, scratch = [b.name, b.mode, b.text, b.modified];
    for (const key of ['i', ...'# Scratch heading', 'Enter', ...'Scratch body', 'Escape', 'g', 'g']) send(key);
    await Ed.whenIdle();
    Ed.render();
    const headingFace = !!root.querySelector('.ln .markdown-heading-1');
    const bodyVisible = () => root.innerText.includes('Scratch body');
    const before = bodyVisible();
    send('Tab');
    await Ed.whenIdle();
    Ed.render();
    const folded = bodyVisible();
    send('Tab');
    await Ed.whenIdle();
    Ed.render();
    return JSON.stringify({ start, keys, markdownBeforeScratch, scratch, text: b.text, headingFace, body: [before, folded, bodyVisible()] });
  `);
  const { start, keys, markdownBeforeScratch, scratch, text, headingFace, body } = JSON.parse(result);
  assert.match(start, /Edwin \d+\.\d+\.\d+/);
  assert.match(start, /second-brain agenda unavailable\./);
  assert.match(keys, /Command palette — SPC SPC/);
  assert.equal(markdownBeforeScratch, false);
  assert.deepEqual(scratch, ['*scratch*', 'markdown-mode', '', false]);
  assert.equal(text, '# Scratch heading\nScratch body');
  assert.equal(headingFace, true);
  assert.deepEqual(body, [true, false, true]);
});

test('requiring notmuch in a standalone browser explains how to reach a mailbox owner', async t => {
  const message = await inStandalonePage(t, `
    try { win.L.evalText("(require 'notmuch)"); } catch (e) { return Ed.errorText(e); }
    return 'unexpectedly loaded';
  `);
  assert.match(message, /unavailable in a standalone browser.*edwind.*desktop/i);
});

test('the standalone page honors saved Scheme scratch settings before showing the buffer', async t => {
  const result = await inStandalonePage(t, `
    win.L.evalText('(evil-insert-state)');
    const b = Ed.E.current, evaluate = Ed.lookupKey(Ed.kbd('C-j'), b);
    return JSON.stringify([b.name, b.mode, b.text, b.modified, evaluate === win.L.intern('eval-print-last-sexp')]);
  `, false, {
    'lmacs:file:init.scm': `(set! edwin-start-screen #f)
(set! initial-major-mode 'scheme-interaction-mode)
(set! initial-scratch-message "(+ 1 2 3)\\n")`,
  });
  assert.deepEqual(JSON.parse(result), ['*scratch*', 'scheme-interaction-mode', '(+ 1 2 3)\n', false, true]);
});

test('a header line stands above the text of a page and takes its height from it', async t => {
  const result = await inStandalonePage(t, `
    const b = Ed.E.current, w = Ed.E.sel;
    b.text = Array.from({ length: 200 }, (_, i) => 'line' + i).join('\\\\n'); b.pt = 0;
    Ed.render();
    const rows = Ed.windowRows(w), box = () => w.view.getBoundingClientRect();
    const plain = [w.el.firstElementChild === w.view, box().top - w.el.getBoundingClientRect().top];
    win.L.evalText('(define head "one <b>") (set! header-line-format (lambda () head))');
    b.pt = b.text.indexOf('line' + (rows - 1));
    Ed.render();
    const line = w.el.querySelector('.header-line'), cursor = w.view.querySelector('.cur').getBoundingClientRect();
    const head = [line.textContent, line.nextElementSibling === w.view, Math.abs(line.getBoundingClientRect().bottom - box().top) < 1,
      cursor.bottom <= box().bottom + 1, Ed.windowRows(w) < rows];
    win.L.evalText('(set! head "two")');
    Ed.render();
    const changed = line.textContent;
    win.L.evalText('(set! header-line-format #f)');
    Ed.render();
    return JSON.stringify({ plain, head, changed, gone: [w.el.firstElementChild === w.view, Ed.windowRows(w) === rows] });
  `, false, { 'lmacs:file:init.scm': '(set! edwin-start-screen #f)' });
  assert.deepEqual(JSON.parse(result), { plain: [true, 0], head: ['one <b>', true, true, true, true], changed: 'two', gone: [true, true] });
});

test('a browser keydown interrupts an ordinary Scheme command on the frame', async t => {
  const result = await inStandalonePage(t, `
    const entered = Promise.withResolvers();
    win.L.D('test-browser-entered', '', '', () => { entered.resolve(); return false; });
    win.L.evalText("(define cleaned 0) (define-command (spin-in-browser) (dynamic-wind (lambda () #f) (lambda () (test-browser-entered) (do () (#f))) (lambda () (set! cleaned (+ cleaned 1))))) (global-set-key \\"<f13>\\" 'spin-in-browser)");
    function key(options) {
      const event = new win.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...options });
      if (doc.activeElement.dispatchEvent(event)) throw Error('Unhandled key: ' + event.key);
    }
    key({ key: 'F13', code: 'F13' });
    await entered.promise;
    key({ key: 'g', code: 'KeyG', ctrlKey: true });
    await Ed.whenIdle();
    return JSON.stringify([Ed.E.echo, win.L.get('cleaned')]);
  `, false, { 'lmacs:file:init.scm': '(set! edwin-start-screen #f)' });
  assert.deepEqual(JSON.parse(result), ['Scheme command interrupted', 1]);
});

test('the standalone start screen uses Emacs keys and opens the file picker without a leader', async t => {
  const result = await inStandalonePage(t, `
    const start = Ed.E.current.text;
    for (const key of ['x', 'f']) {
      doc.activeElement.dispatchEvent(new win.KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true, cancelable: true }));
    }
    await Ed.whenIdle();
    return JSON.stringify([start, Ed.E.mini?.prompt]);
  `, false, {
    'lmacs:file:init.scm': '(set! evil-emacs-state-modes (list (quote edwin-start-screen-mode)))',
  });
  const [start, prompt] = JSON.parse(result);
  assert.match(start, /Find file — C-x C-f/);
  assert.match(start, /Project search — C-x p g/);
  assert.match(start, /Command palette — C-\]/);
  assert.doesNotMatch(start, /SPC SPC/);
  assert.match(prompt, /Find file/);
});

test('the browser project picker streams saved files to the rendered minibuffer', async t => {
  const result = await inStandalonePage(t, `
    const key = (key, ctrlKey = false) => doc.activeElement.dispatchEvent(new win.KeyboardEvent(
      'keydown', { key, ctrlKey, bubbles: true, cancelable: true }));
    for (const k of [' ', 'p', 'f']) key(k);
    await Ed.whenIdle();
    for (const k of 'feature') key(k);
    await Ed.whenIdle();
    if (Ed.E.minibuf.text !== 'feature') throw Error('project query was not entered');
    const deadline = win.performance.now() + 3000;
    while (win.performance.now() < deadline && !doc.querySelector('#windows').innerText.includes('PROJECT PREVIEW'))
      await new Promise(resolve => win.setTimeout(resolve, 10));
    Ed.render();
    const mini = Ed.miniView();
    const excerpt = doc.querySelector('#windows').innerText;
    key('g', true);
    await Ed.whenIdle();
    return JSON.stringify([mini.items.map(row => row.label), excerpt, Ed.E.mini === null]);
  `, false, {
    'lmacs:file:aaa.txt': 'UNFILTERED PREVIEW',
    'lmacs:file:src/feature.txt': 'PROJECT PREVIEW',
    'lmacs:file:node_modules/feature.txt': 'DEPENDENCY PREVIEW',
  });
  const [names, excerpt, cancelled] = JSON.parse(result);
  assert.deepEqual(names, ['/browser/src/feature.txt']);
  assert.match(excerpt, /PROJECT PREVIEW/);
  assert.equal(cancelled, true);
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

test('a browser comparison shows the source of a preview without adding aligned rows', async t => {
  const result = await inStandalonePage(t, `
    Ed.host.loadLocalImage = async () => ({error: 'missing'});
    const left = Ed.getBufferCreate('image-left.md'), right = Ed.getBufferCreate('image-right.md');
    left.text = 'start\\n![sample](sample.png)\\nanchor\\n';
    right.text = 'start\\nreplacement\\nanchor\\n';
    Ed.setWindowBuffer(left);
    const f = Ed.E.frame, original = f.sel;
    f.setPoint(8);
    win.L.call('image-display', [false, true]);
    f.setPoint(0);
    Ed.render();
    const previewBefore = !!original.view.querySelector('.inline-assets');
    await win.EdSideDiff.open([{buffer: left}, {buffer: right}]);
    Ed.render();
    const panes = [...doc.querySelectorAll('#windows .diff-pane')];
    const anchors = panes.map(pane => [...pane.querySelectorAll('.ln')].find(line => line.textContent === 'anchor'));
    const aligned = anchors[0].getBoundingClientRect().top === anchors[1].getBoundingClientRect().top;
    const sourceVisible = panes[0].textContent.includes('sample.png');
    const imagesInDiff = panes.some(pane => pane.querySelector('.inline-assets'));
    win.L.call('diff-close', []);
    Ed.render();
    return JSON.stringify([previewBefore, aligned, sourceVisible, imagesInDiff, !!original.view.querySelector('.inline-assets')]);
  `);
  assert.deepEqual(JSON.parse(result), [true, true, true, false, true]);
});

test('a fresh browser session restores its first live tab without opening the missing selected file', async t => {
  const tab = (kind: string, name: string) => ({
    root: { buffer: { kind, name }, point: 0, start: 0, hscroll: 0, previous: [] },
    selected: 0, history: [],
  });
  const result = await inStandalonePage(t, `
    return JSON.stringify([Ed.E.current.name, Ed.E.frame.tabs.length, !!Ed.getBuffer('saved.txt'),
      !!Ed.getBuffer('*Edwin*'), !!Ed.E.mini, Ed.getBuffer('*Messages*').text.includes('saved.txt')]);
  `, false, {
    'lmacs:file:init.scm': '(set! layout-restore-last-session #t)',
    'lmacs:file:saved.txt': 'exists, but has not been visited',
    'edwin:layout:session-local': JSON.stringify({ version: 2, selected: 2, tabs: [
      tab('buffer', '*Edwin*'), tab('buffer', '*scratch*'), tab('file', 'saved.txt'),
    ] }),
  });
  assert.deepEqual(JSON.parse(result), ['*scratch*', 1, false, false, false, true]);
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

test('detached tabs drop loaded previews and rebuild only attachments that still exist', async t => {
  const result = await inStandalonePage(t, `
    const canvas = doc.createElement('canvas');
    canvas.width = canvas.height = 2;
    const bytes = Uint8Array.from(win.atob(canvas.toDataURL().split(',')[1]), ch => ch.charCodeAt(0));
    const src = win.URL.createObjectURL(new win.Blob([bytes], {type: 'image/png'}));
    Ed.host.loadLocalImage = async path => {
      if (path !== 'sample.png') throw Error('Expected a path relative to the browser grant');
      return {id: 1, width: 2, height: 2, src};
    };
    const released = [];
    Ed.host.releaseLocalImage = id => { released.push(id); win.URL.revokeObjectURL(src); };
    const b = Ed.getBufferCreate('image-tabs.md');
    b.file = 'saved/notes/image-tabs.md';
    b.text = '![sample](sample.png)';
    Ed.setWindowBuffer(b);
    const first = Ed.E.sel;
    win.L.call('image-toggle-inline', [true]);
    const image = async view => {
      for (let tries = 0; tries < 10; tries++) {
        Ed.render();
        const img = view.querySelector('.inline-assets img');
        if (img) { await img.decode(); return img.naturalWidth; }
        await new Promise(r => win.requestAnimationFrame(r));
      }
      throw Error('Preview never appeared');
    };
    const firstWidth = await image(first.view);
    win.L.call('tab-new', []);
    Ed.setWindowBuffer(b);
    Ed.render();
    const detached = [first.view.isConnected, first.view.querySelectorAll('img').length];
    const secondWidth = await image(Ed.E.sel.view);
    win.L.call('tab-previous', []);
    const rebuilt = await image(first.view);
    win.L.call('tab-next', []);
    Ed.render();
    win.L.call('image-remove', [true]);
    Ed.render();
    const inactiveAfterRemove = first.view.querySelectorAll('img').length;
    win.L.call('tab-previous', []);
    Ed.render();
    return JSON.stringify([firstWidth, detached, secondWidth, rebuilt, released, inactiveAfterRemove,
      first.view.querySelectorAll('img').length, first.view.textContent.trim()]);
  `);
  assert.deepEqual(JSON.parse(result), [2, [false, 0], 2, 2, [1], 0, 0, '![sample](sample.png)']);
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

test('a secondary cursor reveals the source of a replacement image preview', async t => {
  const result = await inStandalonePage(t, `
    Ed.host.loadLocalImage = async () => ({ error: 'missing' });
    const b = Ed.E.current, f = Ed.E.frame;
    b.text = 'start\\n![sample](sample.png)\\nend';
    f.setPoint(8);
    win.L.call('image-display', [false, true]);
    f.setPoint(0);
    const renderLink = () => {
      Ed.render();
      const line = f.sel.view.querySelector('.ln[data-o="6"]');
      return [!!line.querySelector('.inline-assets'), !!line.querySelector('.cursor-secondary'),
        line.textContent.includes('sample.png')];
    };
    const replaced = renderLink();
    win.L.call('add-cursor', [9]);
    const revealed = renderLink();
    win.L.call('remove-cursor', [9]);
    return JSON.stringify([replaced, revealed, renderLink()]);
  `, false, { 'lmacs:file:init.scm': '(set! edwin-start-screen #f)' });
  assert.deepEqual(JSON.parse(result), [[true, false, false], [true, true, true], [true, false, false]]);
});

test('the standalone Vim search paints and clears its preview in the actual window', async t => {
  const result = await inStandalonePage(t, `
    const b = Ed.E.current;
    b.text = 'one target\\nnext target\\n';
    b.pt = 0;
    function key(key, ctrlKey = false) {
      const event = new win.KeyboardEvent('keydown', { key, ctrlKey, bubbles: true, cancelable: true });
      if (doc.activeElement.dispatchEvent(event)) throw Error('Unhandled key: ' + key);
    }
    const currentMatches = () => [...doc.querySelectorAll('#windows .ln .im')].map(e => e.textContent);
    for (const k of '/target') key(k);
    await Ed.whenIdle();
    Ed.render();
    const preview = currentMatches();
    key('g', true);
    await Ed.whenIdle();
    Ed.render();
    const cancelled = [currentMatches(), b.pt];
    for (const k of '/target') key(k);
    key('Enter');
    await Ed.whenIdle();
    Ed.render();
    return JSON.stringify([preview, cancelled, b.pt, !!doc.querySelector('#windows .ln .lz')]);
  `, false, { 'lmacs:file:init.scm': '(set! edwin-start-screen #f)' });
  assert.deepEqual(JSON.parse(result), [['target'], [[], 0], 4, true]);
});

test('page visual-line keys use the displayed wrap edge and column', async t => {
  const result = await inStandalonePage(t, `
    const b = Ed.getBufferCreate('wrap sample');
    Ed.setWindowBuffer(b);
    b.text = 'z'.repeat(1200);
    b.pt = 3;
    win.L.evalText('(text-mode) (evil-emacs-state) (set! display-line-numbers #f) (visual-line-mode 1)');
    Ed.E.sel.view.style.fontFamily = 'sans-serif';
    Ed.render();
    const rows = Ed.visibleTextRows(Ed.E.sel);
    function caretTop() { return doc.querySelector('#windows .cur').getBoundingClientRect().top; }
    const top = caretTop();
    Ed.feedKey('C-n');
    await Ed.whenIdle();
    Ed.render();
    const moved = [b.pt, caretTop() > top];
    Ed.feedKey('C-a');
    await Ed.whenIdle();
    return JSON.stringify([rows[1][0].start, moved, b.pt]);
  `);
  const [next, [point, below], lineStart] = JSON.parse(result);
  assert.ok(next > 16 && next < 300);
  assert.deepEqual([point, below, lineStart], [next + 3, true, next]);
});

test('page vertical motion keeps the visual column in right-to-left rows', async t => {
  const result = await inStandalonePage(t, `
    const b = Ed.getBufferCreate('Hebrew rows');
    Ed.setWindowBuffer(b);
    b.text = 'אבגד\\nאבגד';
    b.pt = 0;
    win.L.evalText('(text-mode) (evil-emacs-state) (set! display-line-numbers #f) (visual-line-mode 1)');
    Ed.render();
    const x = () => doc.querySelector('#windows .cur').getBoundingClientRect().left;
    const before = x();
    Ed.feedKey('C-n');
    await Ed.whenIdle();
    Ed.render();
    return JSON.stringify([b.pt, Math.abs(x() - before) < 1]);
  `);
  assert.deepEqual(JSON.parse(result), [5, true]);
});

test('window keys move, resize, exchange and equalize the windows of a page', async t => {
  const result = JSON.parse(await inStandalonePage(t, `
    const { E } = Ed;
    const press = async keys => { for (const k of keys.split(' ')) Ed.feedKey(k, true, undefined, true); await Ed.whenIdle(); Ed.render(); };
    const box = w => { const r = w.el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
    await press('q'); // On the start screen a digit opens an item; elsewhere it is a count.
    const a = E.sel, c = Ed.splitWindow(a, 'below'), b = Ed.splitWindow(a, 'right');
    const visits = [];
    for (const k of ['C-l', 'C-j', 'C-k', 'C-l', 'C-h']) { await press(k); visits.push([a, b, c].indexOf(E.sel)); }
    const equal = [a, b, c].map(box), m = Ed.metrics(a);
    await press('3 C-w > 2 C-w +');
    const sized = [a, b, c].map(box);
    await press('C-w =');
    const again = [a, b, c].map(box);
    await press('C-w L');
    const edge = [a, b, c].map(box), selected = E.sel === a;
    await press('C-w c');
    const upper = Ed.windowList()[0], rows = () => { Ed.render(); return upper.el.offsetHeight; }, steps = [rows()];
    win.L.evalText("(begin (resize-window (car (window-list)) 0 1) (resize-window (car (window-list)) 0 1))");
    steps.push(rows());
    E.frame.root.style.transform = 'scale(0.5)';
    win.L.evalText("(resize-window (car (window-list)) 0 2)");
    steps.push(rows());
    return JSON.stringify({ visits, equal, sized, again, edge, selected, steps, ch: m.ch, lh: m.lh, left: Ed.windowList().length, shown: doc.querySelectorAll('#windows .win').length });
  `));
  const near = (x: number, y: number) => assert.ok(Math.abs(x - y) <= 1.5, `${x} is not near ${y}`);
  assert.deepEqual(result.visits, [1, 2, 0, 1, 0]);
  const [a, , c] = result.equal, [a2, b2, c2] = result.sized;
  near(a2.w - a.w, 3 * result.ch); near(a2.h - a.h, 2 * result.lh); near(c.h - c2.h, 2 * result.lh); near(b2.h, a2.h);
  assert.deepEqual(result.again, result.equal);
  assert.ok(result.selected);
  near(result.edge[0].h, a.h + c.h); near(result.edge[0].x, result.edge[1].x + result.edge[1].w);
  near(result.steps[1] - result.steps[0], 2 * result.lh); near(result.steps[2] - result.steps[1], 2 * result.lh);
  assert.equal(result.left, 2);
  assert.equal(result.shown, 2);
});

test('window keys of a page stop at the next window, and a hidden page cannot resize one', async t => {
  const result = JSON.parse(await inStandalonePage(t, `
    const { E } = Ed;
    const press = async keys => { for (const k of keys.split(' ')) Ed.feedKey(k, true, undefined, true); await Ed.whenIdle(); Ed.render(); };
    await press('q');
    const a = E.sel, b = Ed.splitWindow(a, 'below'), d = Ed.splitWindow(b, 'below'), c = Ed.splitWindow(b, 'right');
    const names = new Map([[a, 'a'], [b, 'b'], [c, 'c'], [d, 'd']]), visits = [];
    for (const from of [a, b, c, d]) {
      let to = '';
      for (const k of ['C-h', 'C-j', 'C-k', 'C-l']) { Ed.selectWindow(from); await press(k); to += names.get(E.sel); }
      visits.push(to);
    }
    const heights = () => { Ed.render(); return [a, b, c, d].map(w => w.el.offsetHeight); };
    const before = heights(), depth = E.winHistory.length, root = E.frame.root;
    root.style.display = 'none';
    win.L.evalText('(resize-window (selected-window) 0 1)');
    root.style.display = '';
    const after = heights(), hidden = E.winHistory.length - depth;
    await press('3 C-w +');
    const taller = heights();
    await press('C-w u');
    return JSON.stringify({ visits, before, after, hidden, taller, undone: heights() });
  `));
  assert.deepEqual(result.visits, ['abaa', 'bdac', 'bdac', 'ddbd']);
  assert.ok(result.before.every((h: number) => h > 0));
  assert.deepEqual(result.after, result.before);
  assert.equal(result.hidden, 0);
  assert.notDeepEqual(result.taller, result.before);
  assert.deepEqual(result.undone, result.before);
});

test('widening and narrowing a window of a page by turns leaves the divider where it was', async t => {
  const result = JSON.parse(await inStandalonePage(t, `
    const { E } = Ed;
    const press = async keys => { for (const k of keys.split(' ')) Ed.feedKey(k, true, undefined, true); await Ed.whenIdle(); Ed.render(); };
    await press('q');
    const a = E.sel, b = Ed.splitWindow(a, 'right');
    Ed.splitWindow(b, 'right'); Ed.splitWindow(b, 'below');
    Ed.selectWindow(a);
    const right = () => { Ed.render(); return a.el.getBoundingClientRect().right; };
    const start = right();
    await press('3 C-w >');
    const wide = right();
    for (let i = 0; i < 10; i++) await press('C-w > C-w <');
    const end = right();
    await press('3 C-w <');
    return JSON.stringify({ start, wide, end, last: right() });
  `));
  assert.ok(result.wide - result.start > 10, JSON.stringify(result));
  assert.ok(Math.abs(result.end - result.wide) < 0.1 && Math.abs(result.last - result.start) < 0.1, JSON.stringify(result));
});
