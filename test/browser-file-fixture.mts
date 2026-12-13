import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { openChromium } from './chromium.mts';

// The edwin-browser-files check supplies the built static site and Chromium.
export async function staticUrl(t: TestContext) {
  const server = createServer((request, response) => {
    const path = request.url === '/' ? '/index.html' : request.url ?? '';
    if (!/^\/(index\.html|src\/[\w-]+\.js|scm\/[\w-]+\.scm|modules\/notmuch\/1\.0\.0\/notmuch\.scm)$/.test(path)) { response.writeHead(404).end(); return; }
    const type = path.endsWith('.html') ? 'text/html' : path.endsWith('.js') ? 'text/javascript' : 'text/plain';
    try { response.writeHead(200, { 'Content-Type': type + '; charset=utf-8' }).end(readFileSync(join(process.env.EDWIN_WEB_ROOT!, path))); }
    catch (e) { response.destroy(e instanceof Error ? e : undefined); }
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  t.after(() => server.close());
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
}

export async function browserStoreFixture(t: TestContext, browserStoragePrefix?: string) {
  const { call, evaluate, until } = await openChromium(t, true);
  const url = await staticUrl(t) + 'src/browser-files.js';
  await call('Page.navigate', { url });
  await until(() => evaluate('location.href').then(href => href === url), 'browser-store fixture');
  await evaluate(`(async () => {
    window.EdHost = { browserStoragePrefix: ${JSON.stringify(browserStoragePrefix)} };
    await import('/src/browser-files.js');
  })()`);
  return evaluate;
}
