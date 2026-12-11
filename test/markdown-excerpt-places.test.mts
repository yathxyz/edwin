import assert from 'node:assert/strict';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';

const { ed, Ed, E, L, ev, command, openNote } = await excerptFixture();
const text = 'before\n```text\nsame\n```\nbetween\n```text\nsame\n```\nafter\n';
const first = text.indexOf('same'), second = text.lastIndexOf('same');

type PlaceKind = 'layout' | 'bookmark';
const kinds: PlaceKind[] = ['layout', 'bookmark'];
const save = (kind: PlaceKind, name: string) => L.call(kind === 'layout' ? 'layout-save' : 'bookmark-set', [name]);
async function typeAtBookmark(name: string) {
  await command('bookmark-jump'); await ed.type(name); await ed.keys('RET');
  const message: string = E.echo;
  ev('(evil-emacs-state)');
  await ed.type('X');
  return message;
}
async function restoreWithoutExcerpt(name: string, owner: typeof E.current, skipped: string) {
  const before = new Set(E.buffers);
  await L.call('layout-restore', [name]);
  assert.equal(E.current, owner, 'the source is the first surviving pane');
  assert.equal(Ed.windowList().length, 1);
  assert.ok(E.echo.includes(skipped), E.echo);
  assert.deepEqual(new Set(E.buffers), before, 'restoring must not synthesize an unavailable landing');
}

for (const recreateSource of [false, true]) {
  const variant = recreateSource ? 'a recreated source with the same display name' : 'the same live source';
  for (const kind of kinds) {
    test(`a saved ${kind} on fence A cannot land in fence B of ${variant}`, async () => {
      const { file, source, view, main } = await openNote(text, first);
      const place = `${kind}-${recreateSource ? 'reopened' : 'live'}`;
      view.pt = 2;
      await save(kind, place);
      L.call('kill-buffer', [view]);
      if (recreateSource) L.call('kill-buffer', [source]);
      Ed.selectWindow(main);
      const owner = recreateSource ? await L.call('find-file', [file]) : source;
      assert.equal(owner.name, source.name);
      assert.equal(owner === source, !recreateSource);
      Ed.setWindowBuffer(owner);
      owner.pt = second;
      await command('markdown-edit-code-body');
      const later = E.current;
      assert.ok(later !== view);
      assert.equal(later.name, view.name);
      assert.equal(later.text, 'same');
      ev('(evil-emacs-state)');

      if (kind === 'layout') return restoreWithoutExcerpt(place, owner, view.name);
      const message = await typeAtBookmark(place);
      assert.equal(owner.text, text, 'typing must not modify the same-named replacement fence');
      assert.match(message, /excerpt.*unavailable/i);
      assert.equal(E.current.text, '', 'the unavailable place cannot receive the edit');
    });
  }
}

for (const kind of kinds) {
  test(`a saved excerpt ${kind} cannot land in an ordinary buffer that reuses its name`, async () => {
    const { source, view } = await openNote(text, first);
    const place = `${kind}-ordinary-replacement`;
    view.pt = 2;
    await save(kind, place);
    L.call('kill-buffer', [view]);
    const later = Ed.getBufferCreate(view.name);
    later.text = 'unrelated contents';
    Ed.setWindowBuffer(later);
    ev('(evil-emacs-state)');
    if (kind === 'layout') return restoreWithoutExcerpt(place, source, view.name);
    const message = await typeAtBookmark(place);
    assert.equal(later.text, 'unrelated contents');
    assert.equal(source.text, text);
    assert.match(message, /excerpt.*unavailable/i);
    assert.equal(E.current.text, '');
  });
}

for (const kind of kinds) {
  test(`legacy plain-buffer ${kind} cannot resolve to a live excerpt`, async () => {
    const { source, view } = await openNote(text, second);
    const place = `legacy-${kind}`;
    if (kind === 'layout') {
      const buffer = { kind: 'buffer', name: view.name };
      const root = { buffer, point: 2, start: 0, hscroll: 0, previous: [] };
      (Ed.host.pageStorage || Ed.host.storage).set(`edwin:layout:layout-${place}`, JSON.stringify({
        version: 2, selected: 0, tabs: [{ selected: 0, root, history: [buffer] }],
      }));
      const selected = E.sel, point = view.pt;
      await assert.rejects(async () => L.call('layout-restore', [place]), e => String(e).includes(view.name));
      assert.equal(E.sel, selected); assert.equal(E.current, view); assert.equal(view.pt, point);
      assert.equal(source.text, text);
      return;
    } else {
      Ed.host.storage.set('edwin:bookmarks', JSON.stringify({ [place]: { buffer: view.name, file: null, pt: 2 } }));
    }
    const message = await typeAtBookmark(place);
    assert.equal(source.text, text, 'typing must not modify a fence found via a legacy plain name');
    assert.match(message, /excerpt.*unavailable/i);
    assert.equal(E.current.text, '');
  });
}

test('bookmarking a retired excerpt or its unavailable landing never creates a buffer-name bookmark', async () => {
  const { source, view } = await openNote(text, first);
  L.call('kill-buffer', [source]);
  assert.equal(E.current, view);
  assert.equal(ev('(excerpt-source-buffer)'), false);
  const pick = async (commandName: string, name: string) => {
    await command(commandName); await ed.type(name); await ed.keys('RET');
  };
  await pick('bookmark-set', 'retired-place');
  L.call('kill-buffer', [view]);
  const replacement = Ed.getBufferCreate(view.name);
  replacement.text = 'not the original excerpt';
  Ed.setWindowBuffer(replacement);
  assert.match(await typeAtBookmark('retired-place'), /excerpt.*unavailable/i);
  assert.equal(replacement.text, 'not the original excerpt');
  const landing = E.current;
  await pick('bookmark-set', 'landing-place');
  L.call('kill-buffer', [landing]);
  const other = Ed.getBufferCreate(landing.name); other.text = 'not the unavailable landing';
  Ed.setWindowBuffer(other);
  assert.match(await typeAtBookmark('landing-place'), /excerpt.*unavailable/i);
  assert.equal(other.text, 'not the unavailable landing');
  await pick('bookmark-delete', 'landing-place');
  assert.equal(L.call('bookmark-records', ['landing-place']), false);
});

test('bookmark-set keeps the initiating excerpt while the name prompt is open', async () => {
  const { source, view, pane } = await openNote(text, first);
  const place = 'excerpt-killed-during-bookmark-set';
  await command('bookmark-set');
  await ed.type(place);
  L.call('kill-buffer', [view]);
  const replacement = Ed.getBufferCreate(view.name);
  replacement.text = 'ordinary replacement';
  Ed.setWindowBuffer(replacement, pane);
  await ed.keys('RET');
  const message = await typeAtBookmark(place);
  assert.equal(replacement.text, 'ordinary replacement');
  assert.equal(source.text, text);
  assert.match(message, /excerpt.*unavailable/i);
});
