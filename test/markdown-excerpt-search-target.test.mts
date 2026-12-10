import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, ev, command, openNote, groups } = await excerptFixture();
const { keys, type } = ed;
const backend = { size: () => ({ cols: 80, rows: 24 }), draw() {} };
const note = 'outside hit\n```scheme\n(hit hit)\n```\nbetween\n```scheme\n(hit hit)\n```\n';
const first = note.indexOf('(hit') + 1, second = note.lastIndexOf('(hit') + 1;
function buffer(name: string, text = 'hit') {
  const b = Ed.getBufferCreate(name);
  b.text = text; b.pt = 0;
  b.evilState = 'emacs';
  return b;
}
function windowPair(name: string) {
  Ed.deleteOtherWindows(E.sel);
  const w = E.sel, a = buffer(`${name}-a`), b = buffer(`${name}-b`);
  Ed.setWindowBuffer(a, w);
  const other = Ed.splitWindow(w, 'below');
  Ed.setWindowBuffer(b, other);
  return { w, a, other, b };
}

for (const name of ['query-replace', 'replace-string']) {
  test(`${name}: switching windows at the second prompt leaves both targets unmodified by replacement`, async () => {
    const { a, other, b } = windowPair(name);
    await keys('M-x');
    await type(`${name}\nhit\n`);
    assert.match(E.mini?.prompt ?? '', /with/i);
    Ed.selectWindow(other);
    // Queue the destination input before the old reader gets to resume.
    await keys(name === 'query-replace' ? 'x RET !' : 'x RET');
    assert.equal(a.text, 'hit');
    assert.equal(b.text, name === 'query-replace' ? 'x\n!hit' : 'x\nhit');
    assert.equal(E.current, b);
    assert.equal(E.mini, null);
  });
}

test('query-replace: switching away and back at the first prompt still cancels the command', async () => {
  const { w, a, other, b } = windowPair('query-first');
  await command('query-replace');
  assert.match(E.mini?.prompt ?? '', /Query replace/);
  Ed.selectWindow(other);
  Ed.selectWindow(w);
  await keys('h i t RET x RET !');
  assert.equal(a.text, 'hit\nx\n!hit');
  assert.equal(b.text, 'hit');
  assert.equal(E.mini, null);
});

test('Ex: switching windows before return cannot run substitution on the new buffer', async () => {
  const { a, other, b } = windowPair('ex-other');
  ev('(evil-normal-state)');
  await keys(':');
  await type('%s/hit/new/g');
  assert.equal(E.mini?.prompt, ':');
  Ed.selectWindow(other);
  await keys('RET');
  assert.equal(a.text, 'hit');
  assert.equal(b.text, '\nhit', 'the queued Return belongs to the new Emacs window, not the Ex command');
  assert.equal(E.mini, null);
});

test('Ex: moving to another occurrence in the same inline window cannot retarget substitution', async () => {
  const { source, main } = await openNote(note, first);
  Ed.selectWindow(main);
  source.pt = first;
  ev('(evil-normal-state)');
  const history = groups(source);
  const messages = Ed.getBuffer('*Messages*'), mark = messages.text.length;
  await keys(':');
  await type('%s/hit/new/g');
  assert.equal(E.mini?.prompt, ':');
  source.pt = second;
  await keys('RET');
  assert.equal(source.text, note);
  assert.equal(groups(source), history);
  assert.equal(E.mini, null);
  assert.match(messages.text.slice(mark), /Fence command cancelled: its source or window changed/);
});

test('Ex: entering an inline occurrence from prose during the prompt does not change its edit target', async () => {
  const { source, main } = await openNote(note, first);
  Ed.selectWindow(main);
  source.pt = 0;
  ev('(evil-normal-state)');
  await keys(':');
  await type('%s/hit/new/g');
  assert.equal(E.mini?.prompt, ':');
  source.pt = first;
  await keys('RET');
  assert.equal(source.text, note);
  assert.equal(E.mini, null);
});

test('query-replace started in prose can confirm a match inside the same Markdown buffer', async () => {
  const { source, main } = await openNote(note, first);
  Ed.selectWindow(main);
  source.pt = 0;
  await keys('<cmd:query-replace> h i t RET n e w RET');
  assert.match(E.prompt ?? '', /Replace/);
  await keys('!');
  assert.equal(source.text, note.replaceAll('hit', 'new'));
});

test('switching windows cancels an unfinished key sequence before its next key', async () => {
  const { other, b } = windowPair('prefix');
  await keys('C-u 3 C-x');
  assert.equal(E.pendingKeys, 'C-x');
  Ed.selectWindow(other);
  await keys('x');
  assert.equal(b.text, 'xhit');
  assert.equal(E.pendingKeys, '');
});

for (const retarget of ['select another window', 'replace the window buffer']) test(`isearch: input reaches the new buffer when you ${retarget}`, async t => {
  const { w, a, other, b } = windowPair(`isearch-${retarget}`);
  t.after(async () => { if (E.isearch) await keys('C-g C-g'); });
  await keys('C-s h');
  assert.equal(E.isearch?.str, 'h');
  if (retarget === 'select another window') Ed.selectWindow(other);
  else Ed.setWindowBuffer(b, w);
  await keys('x');
  assert.equal(b.text, 'xhit');
  assert.equal(a.text, 'hit');
  assert.equal(E.isearch, null);
});

for (const kind of ['isearch', 'slash', 'confirmation', 'Ex confirmation'] as const) {
  test(`${kind}: crossing frames restores the owner prompt and dispatches destination input`, async t => {
    const a = buffer(`${kind}-frame-a`, 'hit hit'), b = buffer(`${kind}-frame-b`);
    const owner = Ed.makeFrame(null, { backend, buffer: a });
    const other = Ed.makeFrame(null, { backend, buffer: b });
    if (kind === 'confirmation') owner.prompt = 'Previous prompt';
    Ed.selectFrame(owner);
    t.after(async () => {
      if (owner.mini || E.isearch) { Ed.selectFrame(owner); await keys('C-g C-g'); }
      other.destroy(); owner.destroy();
    });
    if (kind === 'isearch') {
      await keys('C-s h');
      assert.equal(E.isearch?.str, 'h');
    } else if (kind === 'slash') {
      ev('(evil-normal-state)');
      await keys('/ h');
      assert.equal(owner.mini?.prompt, '/');
      assert.ok(Ed.searchPreviewPaint.has(owner.sel));
    } else {
      if (kind === 'Ex confirmation') {
        ev('(evil-normal-state)');
        await keys(':');
        await type('%s/hit/new/gc\ny');
      } else await keys('<cmd:query-replace> h i t RET n e w RET y');
      assert.match(owner.prompt ?? '', /Replace/);
    }
    Ed.selectFrame(other);
    const destinationKeys = kind === 'confirmation' ? 'x !' : kind === 'Ex confirmation' ? 'x q' : 'x';
    await keys(destinationKeys);
    assert.equal(b.text, destinationKeys.replaceAll(' ', '') + 'hit');
    assert.equal(a.text, 'hit hit', 'not even a previously accepted match is written');
    assert.equal(owner.mini, null);
    assert.equal(owner.prompt, kind === 'confirmation' ? 'Previous prompt' : null);
    assert.equal(other.prompt, null);
    assert.equal(E.isearch, null);
    assert.equal(Ed.searchPreviewPaint.has(owner.sel), false);
  });
}

test('switching frames wakes and cancels isearch without waiting for another key', async t => {
  const owner = Ed.makeFrame(null, { backend, buffer: buffer('isearch-wake-a') });
  const other = Ed.makeFrame(null, { backend, buffer: buffer('isearch-wake-b') });
  t.after(async () => {
    if (E.isearch) { Ed.selectFrame(owner); await keys('C-g C-g'); }
    other.destroy(); owner.destroy();
  });
  Ed.selectFrame(owner);
  await keys('C-s h');
  assert.equal(E.isearch?.str, 'h');
  Ed.selectFrame(other);
  await setImmediate();
  assert.equal(E.isearch, null);
  assert.equal(owner.prompt, null);
});

test('an immediate C-g after a frame switch quits on the destination instead of interrupting the old reader', async t => {
  const a = buffer('quit-frame-a'), b = buffer('quit-frame-b');
  const owner = Ed.makeFrame(null, { backend, buffer: a });
  const other = Ed.makeFrame(null, { backend, buffer: b });
  t.after(() => { other.destroy(); owner.destroy(); });
  Ed.selectFrame(owner);
  await keys('<cmd:query-replace> h i t RET n e w RET');
  assert.match(owner.prompt ?? '', /Replace/);
  Ed.selectFrame(other);
  b.mark = 1; b.markActive = true;
  await keys('C-g');
  assert.equal(b.markActive, false);
  assert.equal(owner.prompt, null);
  assert.equal(a.text, 'hit');
  assert.equal(b.text, 'hit');
});

for (const focused of [false, true]) {
  test(`${focused ? 'focused' : 'inline'} Ex confirmation: changing windows discards accepted matches and leaves the next key`, async () => {
    const { source, main, pane, view } = await openNote(note, first);
    const owner = focused ? pane : main;
    Ed.selectWindow(owner);
    source.pt = first;
    if (focused) view.pt = 1;
    ev('(evil-normal-state)');
    const other = Ed.splitWindow(owner, 'below'), b = buffer(`confirm-other-${focused}`);
    Ed.setWindowBuffer(b, other);
    const history = groups(source), version = source.ver;
    await keys(':');
    await type('%s/hit/new/gc\ny');
    assert.match(E.prompt ?? '', /Replace/);
    assert.equal(source.text, note, 'the first accepted match is not yet published');
    Ed.selectWindow(other);
    await keys('x');
    assert.equal(b.text, 'xhit');
    assert.equal(source.text, note);
    assert.equal(source.ver, version);
    assert.equal(groups(source), history);
    assert.equal(E.prompt, null);
    assert.equal(Ed.searchPreviewPaint.has(owner), false);
  });
}
