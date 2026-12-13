import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { openChromium } from './chromium.mts';

const { WebSocketServer } = createRequire(new URL('../server/front.mts', import.meta.url))('ws');

const variants = [
  { id: 'root', mount: '/', page: '/', env: 'EDWIN_WEB' },
  { id: 'red', mount: '/teams/red/', page: '/teams/red/edwin/', env: 'EDWIN_WEB_RED' },
  { id: 'blue', mount: '/teams/blue/', page: '/teams/blue/edwin/', env: 'EDWIN_WEB_BLUE' },
] as const;
const [root, red, blue] = variants;
type Variant = { mount: string; page: string };
// Deliberately serve the red build at an address suggesting that it belongs to blue.
const redAlias = '/teams/blue/edwin/alias/';
const utf8 = { mount: '/caf%C3%A9%20bar/', page: '/caf%C3%A9%20bar/edwin/' };
const invalidPages = [
  redAlias, '/teams//red/edwin/', '//teams/red/edwin/', '/teams/%72ed/edwin/',
  '/teams%2Fred/edwin/', '/teams%5Cred/edwin/', '/teams/%252e%252e/red/edwin/',
  '/bad%ZZ/edwin/', '/bad%FF/edwin/', '/caf%c3%a9/edwin/', '/cafe%CC%81/edwin/',
];
const prefix = ({ mount }: Variant) => mount === '/' ? '' : `edwin-mount:${encodeURIComponent(mount)}:`;
const physical = (variant: Variant, key: string) => prefix(variant) + key;
const pendingKey = 'wb-edwin-console-pending', deviceKey = 'wb-device', layoutKey = 'edwin:layout:layout-desktop';
const settingKey = 'console-mount-test:setting', legacyKey = 'lmacs:file:legacy.txt';
const file = '/browser/common.txt';
const js = JSON.stringify;

async function consoleFixture(t: TestContext, { fallback = false, relative = false } = {}) {
  const builds = variants.map(v => {
    const env = relative ? 'EDWIN_WEB_RELATIVE' : v.env, path = process.env[env];
    assert.ok(path, `Set ${env} to the packaged console build output`);
    return path;
  });
  const rootPage = relative ? '/edwin/' : root.page;
  const routes = relative
    ? [red.page, blue.page, rootPage, utf8.page, ...invalidPages].map(page => [page, builds[0]])
    : [[redAlias, builds[1]], [red.page, builds[1]], [blue.page, builds[2]], [rootPage, builds[0]]];
  routes.sort(([a], [b]) => b.length - a.length);
  const upgrades: string[] = [];
  const server = createServer((request, response) => {
    const pathname = new URL('http://localhost' + request.url).pathname;
    if (pathname === '/seed') { response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Storage fixtures</title>'); return; }
    const route = routes.find(([page]) => pathname.startsWith(page));
    if (!route) { response.writeHead(404).end(); return; }
    const [page, build] = route;
    const asset = pathname.slice(page.length) || 'index.html';
    if (!/^(?:index\.html|src\/[\w-]+\.js|scm\/[\w-]+\.scm|modules\/notmuch\/1\.0\.0\/notmuch\.scm)$/.test(asset)) {
      response.writeHead(404).end(); return;
    }
    const type = asset.endsWith('.html') ? 'text/html' : asset.endsWith('.js') ? 'text/javascript' : 'text/plain';
    try {
      const body = readFileSync(join(build, asset));
      response.writeHead(200, {
        'Content-Type': type + '; charset=utf-8',
        'Content-Security-Policy': `connect-src 'self' ${origin.replace(/^http/, 'ws')}; font-src 'self'`,
      }).end(body);
    } catch { response.writeHead(404).end(); }
  });
  // Complete the upgrade so Chromium can connect to the next mount on this
  // origin. Do not send an edwind welcome: also exercise pre-welcome layouts.
  const wss = new WebSocketServer({ server });
  server.on('upgrade', request => upgrades.push(request.url!));
  server.listen(0, '127.0.0.1');
  t.after(() => { for (const ws of wss.clients) ws.terminate(); wss.close(); server.close(); });
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const { call, evaluate, until: waitFor, key } = await openChromium(t, true);
  await call('Page.enable');
  if (fallback) await call('Page.addScriptToEvaluateOnNewDocument', {
    source: "Object.defineProperty(navigator.storage, 'getDirectory', { value: undefined });",
  });
  const until = (expression: string, label: string) => waitFor(() => evaluate(expression), label);
  const navigate = async (path: string) => {
    assert.equal((await call('Page.navigate', { url: origin + path })).errorText, undefined);
  };
  const owner = (variant: Variant) => origin + (variant.mount === '/' ? '' : variant.mount);
  const open = async (variant: Variant, path: string = variant === root ? rootPage : variant.page, action: 'navigate' | 'reload' | 'epoch' = 'navigate') => {
    const then = await evaluate<number>('performance.timeOrigin'), before = upgrades.length;
    if (action === 'reload') await call('Page.reload');
    else if (action === 'epoch') await evaluate("Ed.sync.emit('epoch'); null");
    else await navigate(path);
    await until(`location.href === ${js(new URL(origin + path).href)} && performance.timeOrigin !== ${then} &&
      !!window.__edwin && !!document.querySelector('#frame .ln') && !!Ed.sync.sock`, `${path} console boot`);
    const endpoint = variant.mount + 'edit';
    await waitFor(() => upgrades.length > before, `${endpoint} WebSocket upgrade`);
    assert.deepEqual(upgrades.slice(before), [endpoint]);
    assert.deepEqual(await evaluate(`[location.origin, document.documentElement.dataset.edwinMount,
      EdHost.browserStoragePrefix, Ed.sync.sock.url, Ed.sync.sock.owner, Ed.sync.ready,
      document.querySelector('#status .st').textContent]`), [origin, relative ? 'edwin/' : variant.mount, prefix(variant),
      origin.replace(/^http/, 'ws') + endpoint, owner(variant), false, 'Browser files']);
    await evaluate('Ed.whenIdle()');
  };
  const readFile = (name = file) => evaluate<string | null>(`EdHost.asyncFiles.read(${js(name)})
    .then(s => s ? new TextDecoder().decode(s.bytes) : null)`);
  const writeFile = (text: string) => evaluate(`EdHost.asyncFiles.write(${js(file)}, new TextEncoder().encode(${js(text)}))`);
  const dbNames = () => evaluate<string[]>('indexedDB.databases().then(dbs => dbs.map(db => db.name))');
  return { origin, owner, rootPage, navigate, open, evaluate, until, key, readFile, writeFile, dbNames, call, upgrades };
}

for (const relative of [false, true]) test(`${relative ? 'one relative build' : 'fixed builds'}: endpoint, owner, layout, handoff and durable data stay separate on one origin`, { timeout: 35_000 }, async t => {
  const { origin, owner, rootPage, navigate, open, evaluate, until, key, readFile, writeFile, dbNames, call } = await consoleFixture(t, { relative });
  const layoutNames = () => evaluate<string[]>("L.call('%saved-layout-names', [])");
  // Layout restore only matches live file buffers; *scratch* has no identity across a reload.
  const visitLayoutFile = () => evaluate("Ed.openLocalFile('/browser/legacy.txt', true).then(() => null)");
  const command = (name: string, ...args: string[]) => evaluate(`L.resetOps(); L.call(${js(name)}, ${js(args)}); null`);
  const localValues = (key: string) => evaluate<(string | null)[]>(`${js(variants.map(v => physical(v, key)))}.map(k => localStorage.getItem(k))`);
  const updateSetting = (text: string) => evaluate<string | null>(`(async () => {
    let previous;
    await EdHost.pageStorage.update(${js(settingKey)}, old => { previous = old; return ${js(text)}; });
    return previous;
  })()`);
  const pendingText = () => evaluate<string | null>("Ed.sync.buffers.get('/pending.txt')?.text ?? null");
  const noRecoveryPrompt = async () => assert.equal(await evaluate('Ed.E.prompt'), null);
  const deviceByVariant: string[] = [];
  const expectPersisted = async (v: typeof variants[number]) => {
    assert.equal(await evaluate('Ed.sync.device'), deviceByVariant[variants.indexOf(v)]);
    assert.deepEqual(await layoutNames(), ['desktop', v.id + '-only'].sort());
    await visitLayoutFile();
    await command('layout-restore', 'desktop');
    assert.deepEqual(await evaluate('[__edwin.frame.tab.name, Ed.windowList().length]'), [v.id + ' tab', v === red ? 2 : 1]);
    assert.equal(await readFile(), `${v.id} contents`);
    assert.equal(await pendingText(), null, 'the handoff was consumed on the first boot');
  };

  await navigate('/seed');
  await until(`location.href === ${js(origin + '/seed')}`, 'same-origin storage fixture');
  const handoffs = variants.map(v => js({
    writer: v.id, resume: 'resume-' + v.id, guardHigh: 0,
    buffers: [{ buf: '/pending.txt', sver: 1, sverText: 'pending: ', seq: 1, inflight: null,
      queue: [{ ops: [[9, '', v.id]], undo: { g: 1 } }] }],
  }));
  const keys = variants.map(v => physical(v, pendingKey));
  await evaluate(`localStorage.setItem(${js(deviceKey)}, 'legacy-device');
    for (const [pending, payload, legacy, text] of ${js(variants.map((v, i) => [keys[i], handoffs[i],
      physical(v, legacyKey), `${v.id} legacy`]))}) {
      sessionStorage.setItem(pending, payload);
      localStorage.setItem(legacy, text);
    }`);
  await evaluate(`sessionStorage.setItem(${js(pendingKey + ':' + red.mount)}, ${js(handoffs[2])})`);

  for (const [i, v] of variants.entries()) {
    await open(v);
    await noRecoveryPrompt(); // Red's draft must not appear on blue's first boot.
    assert.equal(await pendingText(), `pending: ${v.id}`, 'boot imported only this mount’s queued edit');
    if (v === red) {
      await open(v, v.page, 'epoch'); // Export to the same scoped key, reload, and resume the writer.
      assert.equal(await pendingText(), 'pending: red');
      assert.equal(await evaluate('Ed.sync.cid'), 'red');
    }
    assert.deepEqual(await evaluate(`${js(keys)}.map(k => sessionStorage.getItem(k))`),
      handoffs.map((payload, j) => j <= i ? null : payload));
    const devices = await localValues(deviceKey);
    assert.deepEqual(devices.slice(0, i), deviceByVariant, 'earlier mounts kept their device keys');
    assert.deepEqual(devices.slice(i + 1), variants.slice(i + 1).map(() => null));
    const device = devices[i];
    assert.ok(device);
    if (v === root) assert.equal(device, 'legacy-device');
    assert.equal(await evaluate('Ed.sync.device'), device);
    deviceByVariant.push(device);

    assert.deepEqual(await layoutNames(), [], 'other mounts’ layouts are not listed');
    await visitLayoutFile();
    await command('tab-rename', v.id + ' tab');
    if (v === red) await command('split-window-right');
    await command('layout-save', 'desktop');
    await command('layout-save', v.id + '-only');
    const layouts = await localValues(layoutKey);
    assert.deepEqual(layouts.map(value => {
      if (value === null) return null;
      const { source, tabs } = JSON.parse(value);
      return [source, tabs[0].name];
    }), variants.map((scope, j) => j <= i ? [owner(scope), scope.id + ' tab'] : null));

    assert.equal(await updateSetting(v.id), null, 'the atomic settings update did not see another mount');
    assert.equal(await readFile('/browser/legacy.txt'), `${v.id} legacy`);
    assert.deepEqual(await localValues(legacyKey), variants.map((scope, j) => j <= i ? null : `${scope.id} legacy`));
    assert.equal(await readFile(), null, 'the common path is initially absent in this mount');
    await writeFile(`${v.id} contents`);
    if (v === red) {
      await evaluate(`Ed.openLocalFile(${js(file)}, true).then(() => null)`);
      await key('i', 'KeyI', 73, 0, 'i');
      await call('Input.insertText', { text: 'unsaved ' });
      await key('Escape', 'Escape', 27);
      await until(`Ed.E.current.file === ${js(file)} && Ed.E.current.text === 'unsaved red contents' && Ed.E.current.modified`, 'red unsaved edit');
      await evaluate('EdBrowserRecovery.flush()');
      assert.ok(await evaluate(`navigator.locks.query().then(({ held }) => held.some(({ name }) =>
        name.startsWith(${js(physical(red, 'edwin-recovery:'))})))`), 'the recovery owner holds a red-scoped Web Lock');
    }
  }
  const databases = await dbNames();
  for (const v of variants) for (const db of ['edwin-storage', 'edwin-opfs-incarnations', 'edwin-recovery']) {
    assert.ok(databases.includes(physical(v, db)), `real IndexedDB database ${physical(v, db)}`);
  }
  const opfsDirectories = await evaluate<string[]>(`(async () => {
    const root = await navigator.storage.getDirectory();
    return (await Array.fromAsync(root.keys())).sort();
  })()`);
  assert.deepEqual(opfsDirectories, variants.map(v => v === root ? 'edwin-files' :
    'edwin-files-' + createHash('sha256').update(prefix(v)).digest('hex')).sort());
  assert.deepEqual(await localValues(settingKey), ['root', 'red', 'blue']);

  await open(blue, blue.page, 'reload');
  await noRecoveryPrompt();
  await expectPersisted(blue);
  await open(root, rootPage + 'index.html?mount=/teams/red/#/teams/blue/edit');
  await noRecoveryPrompt();
  await expectPersisted(root);
  await open(red, (relative ? '/teams/blue/%2e%2E/red/edwin/' : redAlias) + 'index.html?mount=/teams/blue/#/edit');
  await until(`Ed.E.prompt?.includes('Recover unsaved edits for common.txt')`, 'red boot offers its persisted draft');
  await key('y', 'KeyY', 89, 0, 'y');
  await until(`Ed.E.current.file === ${js(file)} && Ed.E.current.text === 'unsaved red contents' && Ed.E.current.modified`, 'accepting recovery visits the red draft');
  await expectPersisted(red); // The accepted draft did not change the durable file.
  assert.equal(await evaluate(`sessionStorage.getItem(${js(pendingKey + ':' + red.mount)})`), handoffs[2], 'the patched-page handoff was never consumed');
});

test('the console’s IndexedDB file fallback also preserves the historical root and isolates both mounts', { timeout: 25_000 }, async t => {
  const { open, readFile, writeFile, dbNames } = await consoleFixture(t, { fallback: true });
  for (const v of variants) {
    await open(v);
    assert.equal(await readFile(), null);
    await writeFile(`${v.id} IDB file`);
  }
  const databases = await dbNames();
  for (const v of variants) {
    assert.ok(databases.includes(physical(v, 'edwin-browser-files')));
    await open(v, v.page + 'index.html');
    assert.equal(await readFile(), `${v.id} IDB file`);
  }
});

test('relative mounts require a canonical public pathname before opening the socket or storage', async t => {
  const { origin, navigate, evaluate, until, open, upgrades, dbNames } = await consoleFixture(t, { relative: true });
  // Even if a misconfigured proxy serves HTML here, no alias gets an owner or a root fallback.
  for (const page of invalidPages) {
    await navigate(page);
    await until(`location.href === ${js(origin + page)} && document.querySelector('#status .st')?.dataset.state === 'error'`, page);
    assert.equal(await evaluate('!!window.EdHost || !!window.__edwin'), false, page);
  }
  assert.deepEqual(upgrades, []);
  assert.deepEqual(await dbNames(), []);
  assert.equal(await evaluate('localStorage.length + sessionStorage.length'), 0);
  for (const path of [red.page.slice(0, -1), red.page + 'extra/edwin/', red.page + 'index.html/']) {
    assert.equal((await fetch(origin + path)).status, 404, 'no catch-all index: ' + path);
  }
  await open(utf8);
  await open(blue, '/teams/red/../blue/edwin/index.html');
});

test('a fixed mount is validated before the browser host exposes a storage scope', async t => {
  const { navigate, origin, until, evaluate } = await consoleFixture(t);
  await navigate('/seed');
  await until(`location.href === ${js(origin + '/seed')}`, 'same-origin host fixture');
  const invalid = ['/%72ed/', '//host/', '/red', '/red/./', '/red/../blue/', '/red//', '/red/?x/', '/red/#x/',
    '/red%2Fblue/', '/red%5Cblue/', '/%252e/', '/%00/', '/bad%FF/', '/caf%c3%a9/', '/cafe%CC%81/'];
  const valid = ['/', '/red/', utf8.mount];
  const scopes = await evaluate(`(async () => {
    const results = [];
    for (const mount of ${js([...invalid, ...valid])}) {
      const frame = document.createElement('iframe');
      document.body.append(frame);
      const doc = frame.contentDocument, script = doc.createElement('script');
      doc.documentElement.dataset.edwinMount = mount;
      const loaded = Promise.withResolvers();
      script.onload = loaded.resolve; script.onerror = loaded.reject;
      script.src = '/src/host-browser.js'; doc.head.append(script);
      await loaded.promise;
      results.push(frame.contentWindow.EdHost?.browserStoragePrefix ?? null);
      frame.remove();
    }
    return results;
  })()`);
  assert.deepEqual(scopes, [...invalid.map(() => null), '', 'edwin-mount:%2Fred%2F:', prefix(utf8)]);
});
