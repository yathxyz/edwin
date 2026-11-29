import test from 'node:test';
import assert from 'node:assert/strict';
import { inStandalonePage } from './standalone.mts';

test('two browser editors merge choices and trim against shared history', async t => {
  const key = 'edwin:prescient';
  const table = Object.fromEntries(Array.from({ length: 299 }, (_, i) => [`unused-${i}`, [1, i + 1]]));
  table.shared = [2, 300];
  const result = await inStandalonePage(t, `
    const owner = doc.defaultView.parent;
    const second = owner.document.createElement('iframe');
    const loaded = Promise.withResolvers();
    second.onload = loaded.resolve;
    second.src = '/index.html';
    owner.document.body.append(second);
    await loaded.promise;
    await second.contentWindow.Ed.whenIdle();
    const picker = w => {
      const editor = w.Ed;
      let desired, picked;
      w.L.CMD('shared-history-fixture', '', '', 'Shared history fixture.', async () => {
        picked = await editor.readMini('Choose: ', desired, () => [desired], { kind: 'fixture', require: true });
        return false;
      });
      return async candidate => {
        desired = candidate;
        editor.feedKey('<cmd:shared-history-fixture>');
        editor.feedKey('RET');
        await editor.whenIdle();
        if (picked !== candidate) throw Error('Wrong pick: ' + picked);
      };
    };
    const a = picker(win), b = picker(second.contentWindow);
    const key = ${JSON.stringify(key)}, bothSaved = Promise.withResolvers(), thirdSaved = Promise.withResolvers();
    const stale = owner.localStorage.getItem(key);
    let commits = 0;
    owner.addEventListener('storage', e => {
      if (e.key !== key) return;
      if (++commits === 2) bothSaved.resolve();
      else if (commits === 3) thirdSaved.resolve(e.newValue);
    });
    await Promise.all([(async () => { await a('alpha'); await a('shared'); })(),
      (async () => { await b('__proto__'); await b('shared'); })()]);
    for (const w of [win, second.contentWindow]) w.dispatchEvent(new w.Event('pagehide'));
    await bothSaved.promise;
    // A stale mirror cannot become authoritative again after the first transaction.
    owner.localStorage.setItem(key, stale);
    await b('shared');
    second.contentWindow.dispatchEvent(new second.contentWindow.Event('pagehide'));
    return await thirdSaved.promise;
  `, false, { [key]: JSON.stringify({ tick: 300, kinds: { fixture: table } }) }, true);

  const { tick, kinds: { fixture } } = JSON.parse(result);
  assert.equal(tick, 305);
  assert.equal(fixture.alpha[0], 1);
  assert.equal(fixture.__proto__[0], 1);
  assert.equal(fixture.shared[0], 5);
  assert.ok(Object.keys(fixture).length <= 300);
  assert.ok(!Object.hasOwn(fixture, 'unused-0'));
});
