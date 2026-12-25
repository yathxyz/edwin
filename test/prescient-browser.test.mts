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
  `, false, { [key]: JSON.stringify({ tick: 300, kinds: { fixture: table } }) });

  const { tick, kinds: { fixture } } = JSON.parse(result);
  assert.equal(tick, 305);
  assert.equal(fixture.alpha[0], 1);
  assert.equal(fixture.__proto__[0], 1);
  assert.equal(fixture.shared[0], 5);
  assert.ok(Object.keys(fixture).length <= 300);
  assert.ok(!Object.hasOwn(fixture, 'unused-0'));
});

test('browser host storage isolates mounted pages without changing root storage', async t => {
  const result = await inStandalonePage(t, `
    const key = 'scope-fixture-value';
    const redPrefix = 'edwin-mount:%2Fteams%2Fred%2F:';
    const bluePrefix = 'edwin-mount:%2Fteams%2Fblue%2F:';
    const loadHost = async mount => {
      const frame = doc.createElement('iframe'), loaded = Promise.withResolvers();
      frame.onload = loaded.resolve;
      frame.srcdoc = '<html data-edwin-mount="' + mount + '"><script src="/src/host-browser.js"></scr' + 'ipt>';
      doc.body.append(frame);
      await loaded.promise;
      return frame.contentWindow;
    };
    const root = win.EdHost, explicitRoot = await loadHost('/');
    const redPage = await loadHost('/teams/red/'), red = redPage.EdHost;
    const bluePage = await loadHost('/teams/blue/'), blue = bluePage.EdHost;
    const aliases = [root, explicitRoot.EdHost, red, blue];
    const prefixes = aliases.map(host => host.browserStoragePrefix);
    const seeded = aliases.map(host => host.storage.get(key));
    const logicalKeys = host => [
      host.storage.keys().filter(k => k.includes('scope-fixture')),
      [...new Set([...host.storage.iterKeys()].filter(k => k.includes('scope-fixture')))],
    ].map(keys => keys.sort());
    const listed = [root, red, blue].map(logicalKeys);
    const foreign = root.storage.get(redPrefix + key);
    root.storage.set(redPrefix + key, 'corrupt');
    root.storage.remove(redPrefix + key);
    redPage.document.documentElement.dataset.edwinMount = '/teams/blue/';
    for (const host of [red, blue, root]) await host.storage.update(key, value => value + '!');
    const redPeer = (await loadHost('/teams/red/')).EdHost;
    win.localStorage.setItem(redPrefix + key, 'stale');
    await redPeer.storage.update(key, value => value + '?');
    blue.storage.remove(bluePrefix + key); // A physical name is not an alias for the logical key.
    const stored = ['', redPrefix, bluePrefix].map(prefix => win.localStorage.getItem(prefix + key));
    blue.storage.remove(key);
    const owners = [root.browserConsoleOwner ?? null, explicitRoot.EdHost.browserConsoleOwner,
      red.browserConsoleOwner, blue.browserConsoleOwner];
    const origins = [explicitRoot, redPage, bluePage].map(page => page.location.origin);
    return JSON.stringify({ prefixes, seeded, listed, foreign, stored, removed: win.localStorage.getItem(bluePrefix + key), owners, origins });
  `, false, {
    'scope-fixture-value': 'root',
    'scope-fixture-root': '',
    'edwin-mount:%2Fteams%2Fred%2F:scope-fixture-value': 'red',
    'edwin-mount:%2Fteams%2Fred%2F:scope-fixture-red': '',
    'edwin-mount:%2Fteams%2Fblue%2F:scope-fixture-value': 'blue',
    'edwin-mount:%2Fteams%2Fblue%2F:scope-fixture-blue': '',
  });
  const { owners, origins, ...storage } = JSON.parse(result);
  assert.deepEqual(owners, [null, origins[0], origins[1] + '/teams/red/', origins[2] + '/teams/blue/']);
  assert.deepEqual(storage, {
    prefixes: ['', '', 'edwin-mount:%2Fteams%2Fred%2F:', 'edwin-mount:%2Fteams%2Fblue%2F:'],
    seeded: ['root', 'root', 'red', 'blue'],
    listed: ['root', 'red', 'blue'].map(scope => Array.from({ length: 2 }, () => [`scope-fixture-${scope}`, 'scope-fixture-value'])),
    foreign: null,
    stored: ['root!', 'red!?', 'blue!'],
    removed: null,
  });
});

test('the choice of the last moment outlives the page that closes, and what the next page writes', async t => {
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
    const choose = async (frame, name) => {
      const { Ed } = frame.contentWindow;
      for (const k of ['M-x', ...name, 'RET']) { Ed.feedKey(k); await Ed.whenIdle(); }
    };
    const known = frame => frame.contentWindow.Ed.prescient.kinds.command;
    const first = await open();
    await choose(first, 'end-of-buffer');
    first.remove();
    const second = await open(), seen = known(second)?.['end-of-buffer']?.[0];
    await choose(second, 'beginning-of-buffer');
    await new Promise(done => setTimeout(done, 1500));
    second.remove();
    const third = known(await open());
    return JSON.stringify([seen, third?.['end-of-buffer']?.[0], third?.['beginning-of-buffer']?.[0]]);
  `);
  assert.deepEqual(JSON.parse(result), [1, 1, 1]);
});
