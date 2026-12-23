// edwin-front's local mode (server/front.mts startLocal, docs/design/front-local.md): loopback only, a one-time key
// exchanged once for a session cookie, Host and Origin exact on every request and upgrade, and no mixing with the
// served mode's proxy floor.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { start, startLocal, parseLocal, localAuthority, untrustedSocket, LOGIN, SESSION_COOKIE, PROTOCOL, TICKET_KEY, CLOSE } from '../server/front.mts';
import type { Front, LocalFront } from '../server/front.mts';

const { WebSocket } = createRequire(new URL('../server/front.mts', import.meta.url))('ws');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-front-local-'));
const web = path.join(dir, 'web');
fs.mkdirSync(path.join(web, 'scm'), { recursive: true });
fs.writeFileSync(path.join(web, 'index.html'), '<p>console</p>');
fs.writeFileSync(path.join(web, 'scm', 'emacs.scm'), '(define x 1)');

/* A fake edwind that greets each connection and echoes each line. */
const sockPath = path.join(dir, 'edit.sock');
const peers = new Set<net.Socket>();
const edwind = net.createServer(s => {
  peers.add(s);
  s.on('close', () => peers.delete(s));
  s.on('error', () => {});
  s.write('{"t":"welcome"}\n');
  let buf = '';
  s.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { s.write(`echo:${buf.slice(0, i)}\n`); buf = buf.slice(i + 1); } });
});
await new Promise<void>(r => edwind.listen(sockPath, () => r()));
fs.chmodSync(sockPath, 0o600);

const fronts: Front[] = [];
const logged: string[] = [];
const local = async () => {
  const f = await startLocal({ listen: { host: '127.0.0.1', port: 0 }, webRoot: web, editSocket: sockPath }, (e, fields) => { logged.push(`${e} ${JSON.stringify(fields || {})}`); });
  fronts.push(f);
  const url = new URL(f.link);
  return { f, url, port: Number(url.port), host: url.host, origin: url.origin, key: url.searchParams.get('key')! };
};
test.after(async () => { for (const f of fronts) await f.stop(); edwind.close(); for (const s of peers) s.destroy(); fs.rmSync(dir, { recursive: true, force: true }); });

interface Res { status: number; headers: http.IncomingHttpHeaders; body: string }
function req(port: number, p: string, headers: Record<string, string>, method = 'GET', address = '127.0.0.1'): Promise<Res> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: address, port, path: p, method, headers, setHost: false, agent: false }, res => {
      let body = '';
      res.on('data', d => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
    });
    r.on('error', reject);
    r.end();
  });
}
function upgrade(port: number, headers: Record<string, string>, p = '/edit', protocols: string[] = []) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}${p}`, protocols, { headers, perMessageDeflate: false });
  const got: string[] = [];
  ws.on('message', (d: Buffer) => got.push(d.toString()));
  const closed = new Promise<{ code: number; reason: string }>(r => ws.once('close', (code: number, reason: Buffer) => r({ code, reason: reason.toString() })));
  const opened = new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('unexpected-response', (_r: unknown, res: http.IncomingMessage) => reject(new Error(`HTTP ${res.statusCode}`))); ws.once('error', reject); });
  opened.catch(() => {});
  return { ws, got, opened, closed };
}
const until = async (f: () => boolean, ms = 3000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('timed out'); await new Promise(r => setTimeout(r, 10)); } };

/* The ticket the login page stores in sessionStorage. */
const ticketOf = (body: string) => body.match(new RegExp(`sessionStorage\\.setItem\\("${TICKET_KEY}", "([0-9a-f]{64})"\\)`))![1];

/* Exchange the link's key: the Cookie header value the browser would send, and the tab's ticket as the page offers it. */
async function signIn(a: Awaited<ReturnType<typeof local>>) {
  const r = await req(a.port, `${LOGIN}?key=${a.key}`, { host: a.host });
  assert.equal(r.status, 200);
  const ticket = ticketOf(r.body);
  return { cookie: r.headers['set-cookie']![0].split(';', 1)[0], ticket, offer: [PROTOCOL, `${PROTOCOL}.${ticket}`] };
}

test('the link: a fresh .localhost name, loopback, and a 256-bit key', async () => {
  const a = await local();
  assert.match(a.f.link, /^http:\/\/edwin-[0-9a-f]{32}\.localhost:\d+\/\.edwin\/login\?key=[0-9a-f]{64}$/);
  const b = await local();
  assert.notEqual(a.url.hostname, b.url.hostname, 'each start draws its own name');
  assert.notEqual(a.key, b.key);
  for (const s of a.f.servers) assert.ok(['127.0.0.1', '::1'].includes((s.address() as net.AddressInfo).address));
  for (const s of a.f.servers) assert.equal((s.address() as net.AddressInfo).port, a.port, 'both loopback addresses on one port');
});

test('the key is exchanged once, for an HttpOnly SameSite=Strict host-only cookie and a tab ticket, and leaves the URL', async () => {
  const a = await local();
  const r = await req(a.port, `${LOGIN}?key=${a.key}`, { host: a.host });
  assert.equal(r.status, 200);
  assert.match(r.headers['content-type']!, /^text\/html/);
  assert.match(r.body, /location\.replace\('\/'\)/, 'the page leaves for a clean / without a history entry');
  assert.ok(!r.body.includes(a.key), 'the page does not carry the key');
  const ticket = ticketOf(r.body);
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.equal(r.headers['referrer-policy'], 'no-referrer');
  const set = r.headers['set-cookie']!;
  assert.equal(set.length, 1);
  assert.match(set[0], new RegExp(`^${SESSION_COOKIE}=[0-9a-f]{64}; Path=/; HttpOnly; SameSite=Strict$`));
  assert.doesNotMatch(set[0], /Domain|Max-Age|Expires/i);
  const cookie = set[0].split(';', 1)[0];
  assert.ok(!cookie.includes(a.key), 'the session is not the key');
  assert.ok(!cookie.includes(ticket) && ticket !== a.key, 'the ticket is neither');
  const page = await req(a.port, '/', { host: a.host, cookie });
  assert.equal(page.status, 200);
  assert.equal(page.body, '<p>console</p>');
  const again = await req(a.port, `${LOGIN}?key=${a.key}`, { host: a.host });
  assert.equal(again.status, 403, 'a reused key');
  assert.equal(again.headers['set-cookie'], undefined);
  const withCookie = await req(a.port, `${LOGIN}?key=${a.key}`, { host: a.host, cookie });
  assert.equal(withCookie.status, 403, 'reused even by the signed-in browser');
  assert.equal(withCookie.headers['set-cookie'], undefined);
});

test('a wrong, malformed, missing or smuggled key is refused and does not spend the key', async () => {
  const a = await local();
  const wrong = a.key.replace(/^./, c => (c === '0' ? '1' : '0'));
  for (const [p, why] of [
    [`${LOGIN}?key=${wrong}`, 'wrong key, same length'],
    [`${LOGIN}?key=${a.key.slice(1)}`, 'key one short'],
    [`${LOGIN}?key=${a.key.toUpperCase()}`, 'key in capitals'],
    [LOGIN, 'no key'],
    [`${LOGIN}?key=`, 'empty key'],
    [`${LOGIN}?key=${a.key}&key=${a.key}`, 'key twice'],
    [`${LOGIN}?key=${a.key}&next=//evil.example`, 'another parameter'],
  ]) {
    const r = await req(a.port, p, { host: a.host });
    assert.equal(r.status, 403, why);
    assert.equal(r.headers['set-cookie'], undefined, why);
  }
  assert.equal((await req(a.port, `${LOGIN}?key=${a.key}`, { host: a.host, origin: a.origin }, 'POST')).status, 403, 'POST');
  assert.equal((await req(a.port, `${LOGIN}?key=${a.key}`, { host: `127.0.0.1:${a.port}` })).status, 403, 'right key, wrong Host');
  assert.equal((await req(a.port, `${LOGIN}?key=${a.key}`, { host: a.host, origin: 'https://evil.example' })).status, 403, 'right key, foreign Origin');
  assert.equal((await req(a.port, `${LOGIN}?key=${a.key}`, { host: a.host })).status, 200, 'the key still works after the refusals');
});

test('without the session cookie nothing is served: the page, assets and /edit', async () => {
  const a = await local();
  const { cookie, ticket, offer } = await signIn(a);
  const bad = `${SESSION_COOKIE}=${'0'.repeat(64)}`;
  for (const [h, why] of [
    [{ host: a.host }, 'no cookie'],
    [{ host: a.host, cookie: bad }, 'wrong cookie'],
    [{ host: a.host, cookie: `${SESSION_COOKIE}=` }, 'empty cookie'],
    [{ host: a.host, cookie: `${cookie}; ${bad}` }, 'the cookie twice'],
    [{ host: a.host, cookie: `${SESSION_COOKIE.toUpperCase()}${cookie.slice(SESSION_COOKIE.length)}` }, 'another name'],
  ] as [Record<string, string>, string][]) {
    assert.equal((await req(a.port, '/', h)).status, 401, why);
    assert.equal((await req(a.port, '/scm/emacs.scm', h)).status, 401, why);
    await assert.rejects(upgrade(a.port, { ...h, origin: a.origin }, '/edit', offer).opened, /HTTP 401/, why);
  }
  assert.equal((await req(a.port, '/scm/emacs.scm', { host: a.host, cookie: `other=1; ${cookie}` })).status, 200, 'among other cookies');
});

test('Host and Origin are exact on every request: wrong ones are refused, the cookie notwithstanding', async () => {
  const a = await local();
  const { cookie, ticket, offer } = await signIn(a);
  const ok = { host: a.host, cookie };
  assert.equal((await req(a.port, '/', ok)).status, 200);
  assert.equal((await req(a.port, '/', { ...ok, host: a.host.toUpperCase() })).status, 200, 'Host is case-insensitive');
  for (const host of [`127.0.0.1:${a.port}`, `localhost:${a.port}`, `[::1]:${a.port}`, a.url.hostname, `${a.url.hostname}:${a.port + 1}`,
    `edwin-${'0'.repeat(32)}.localhost:${a.port}`, `rebind.evil.example:${a.port}`])
    assert.equal((await req(a.port, '/', { ...ok, host })).status, 403, `Host ${host}`);
  for (const origin of ['https://evil.example', `http://127.0.0.1:${a.port}`, `http://localhost:${a.port}`, `https://${a.host}`, 'null', `${a.origin}/`])
    assert.equal((await req(a.port, '/', { ...ok, origin })).status, 403, `Origin ${origin} on GET`);
  assert.equal((await req(a.port, '/', ok, 'POST')).status, 403, 'POST without Origin');
  assert.equal((await req(a.port, '/', { ...ok, origin: a.origin }, 'POST')).status, 405, 'POST with Origin passes the floor');
});

test('the upgrade: Host and Origin exact, then /edit relays', async () => {
  const a = await local();
  const { cookie, ticket, offer } = await signIn(a);
  await assert.rejects(upgrade(a.port, { host: a.host, cookie }).opened, /HTTP 403/, 'no Origin');
  await assert.rejects(upgrade(a.port, { host: a.host, cookie, origin: 'https://evil.example' }).opened, /HTTP 403/, 'cross-site Origin');
  await assert.rejects(upgrade(a.port, { host: a.host, cookie, origin: `http://127.0.0.1:${a.port}` }).opened, /HTTP 403/, 'loopback Origin, other name');
  await assert.rejects(upgrade(a.port, { host: `127.0.0.1:${a.port}`, cookie, origin: a.origin }).opened, /HTTP 403/, 'wrong Host');
  await assert.rejects(upgrade(a.port, { host: `rebind.evil.example:${a.port}`, cookie, origin: `http://rebind.evil.example:${a.port}` }).opened, /HTTP 403/, 'a rebound name');
  await assert.rejects(upgrade(a.port, { host: a.host, cookie, origin: a.origin }, '/other', offer).opened, /HTTP 404/, 'only /edit upgrades');
  const c = upgrade(a.port, { host: a.host, cookie, origin: a.origin }, '/edit', offer);
  await c.opened;
  assert.equal(c.ws.protocol, PROTOCOL, 'the handshake answers the plain protocol, never the ticket');
  c.ws.send('{"t":"hello"}');
  await until(() => c.got.length === 2);
  assert.deepEqual(c.got, ['{"t":"welcome"}', 'echo:{"t":"hello"}']);
  c.ws.close();
});

test('::1 on the same port answers with the same checks', async t => {
  const a = await local();
  if (a.f.servers.length < 2) { t.skip('this host has no ::1'); return; }
  const { cookie, ticket, offer } = await signIn(a);
  assert.equal((await req(a.port, '/', { host: a.host, cookie }, 'GET', '::1')).status, 200);
  assert.equal((await req(a.port, '/', { host: a.host }, 'GET', '::1')).status, 401);
  assert.equal((await req(a.port, '/', { host: `[::1]:${a.port}`, cookie }, 'GET', '::1')).status, 403);
});

test('a non-loopback address is refused; so are proxy settings', async () => {
  for (const host of ['0.0.0.0', '::', '10.0.0.2', '192.0.2.1', '::ffff:127.0.0.1', 'localhost'])
    await assert.rejects(startLocal({ listen: { host, port: 0 }, webRoot: web, editSocket: sockPath }, () => {}), /127\.0\.0\.1 or ::1 only/, host);
  const base = ['--web-root', web, '--edit-socket', sockPath];
  assert.deepEqual(parseLocal(base).listen, { host: '127.0.0.1', port: 0 });
  assert.deepEqual(parseLocal([...base, '--listen', '[::1]:8091']).listen, { host: '::1', port: 8091 });
  for (const listen of ['0.0.0.0:0', '[::]:0', '10.0.0.2:8091', '127.0.0.2:0', 'localhost:0', '127.0.0.1', '127.0.0.1:70000'])
    assert.throws(() => parseLocal([...base, '--listen', listen]), /--listen|only/, listen);
  for (const flag of ['--config', '--trusted-proxy', '--proxy-secret-file', '--public-origin'])
    assert.throws(() => parseLocal([...base, flag, 'x']), /no proxy settings/, flag);
  assert.throws(() => parseLocal(['--web-root', web]), /--edit-socket is required/);
  assert.throws(() => parseLocal([...base, '--web-root', web]), /twice/);
  assert.throws(() => parseLocal(['--web-root', 'web', '--edit-socket', sockPath]), /absolute/);
});

test('the served floor never takes the local cookie', async () => {
  const a = await local();
  const { cookie, ticket, offer } = await signIn(a);
  const served = await start({
    listen: { host: '127.0.0.1', port: 0 }, publicOrigin: 'https://edwin.example', host: 'edwin.example', trustedProxy: '127.0.0.1',
    secret: Buffer.from('x'.repeat(48)), webRoot: web, editSocket: sockPath,
  }, () => {});
  fronts.push(served);
  const port = (served.server.address() as net.AddressInfo).port;
  assert.equal((await req(port, '/', { host: 'edwin.example', cookie })).status, 403, 'cookie, no secret');
  assert.equal((await req(port, '/', { host: a.host, cookie })).status, 403, 'cookie and the local Host');
  await assert.rejects(upgrade(port, { host: 'edwin.example', cookie, origin: 'https://edwin.example' }).opened, /HTTP 403/);
  assert.equal((await req(port, `${LOGIN}?key=${a.key}`, { host: 'edwin.example' })).status, 403, 'no login route without the secret');
  const login = await req(port, `${LOGIN}?key=${a.key}`, { host: 'edwin.example', 'x-edwin-proxy-secret': 'x'.repeat(48) });
  assert.equal(login.status, 404, 'nor with it');
  assert.equal(login.headers['set-cookie'], undefined);
});

test('nothing secret is logged', async () => {
  const a = await local();
  const { cookie, ticket, offer } = await signIn(a);
  await req(a.port, '/', { host: a.host });
  await req(a.port, `${LOGIN}?key=${a.key}`, { host: a.host });
  await req(a.port, '/', { host: a.host, cookie });
  const all = logged.join('\n');
  assert.match(all, /login/);
  for (const secret of [a.key, cookie.split('=')[1], ticket, a.url.hostname]) assert.ok(!all.includes(secret), 'a secret in the log');
});

test('edwin-front --local prints the link on stdout only, and refuses a proxy setting', async () => {
  const front = fileURLToPath(new URL('../server/front.mts', import.meta.url));
  const run = (args: string[], wait: (out: string) => boolean) => new Promise<{ code: number | null; out: string; err: string }>(resolve => {
    const p = spawn(process.execPath, ['--no-warnings=ExperimentalWarning', front, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; if (wait(out)) p.kill('SIGTERM'); });
    p.stderr.on('data', d => { err += d; });
    p.on('exit', code => resolve({ code, out, err }));
  });
  const base = ['--local', '--web-root', web, '--edit-socket', sockPath];
  const ok = await run(base, out => /key=[0-9a-f]{64}\n/.test(out));
  const link = ok.out.match(/http:\/\/\S+/)![0];
  const key = new URL(link).searchParams.get('key')!;
  assert.equal(ok.code, 0, 'SIGTERM stops it cleanly');
  assert.ok(!ok.err.includes(key) && !ok.err.includes(new URL(link).hostname), 'stderr has neither the key nor the name');
  const mixed = await run([...base, '--config', path.join(dir, 'front.json')], () => false);
  assert.equal(mixed.code, 1);
  assert.match(mixed.err, /no proxy settings/);
  const wide = await run([...base, '--listen', '0.0.0.0:0'], () => false);
  assert.equal(wide.code, 1);
  assert.match(wide.err, /127\.0\.0\.1 or ::1 only/);
  assert.equal(wide.out, '');
});

test('a request still being sent does not hold up SIGTERM', async () => {
  const front = fileURLToPath(new URL('../server/front.mts', import.meta.url));
  const p = spawn(process.execPath, ['--no-warnings=ExperimentalWarning', front, '--local', '--web-root', web, '--edit-socket', sockPath], { stdio: ['ignore', 'pipe', 'ignore'] });
  const exited = new Promise<number | null>(r => p.on('exit', r));
  try {
    let out = '';
    p.stdout.on('data', d => { out += d; });
    await until(() => /key=[0-9a-f]{64}\n/.test(out), 15_000);
    const s = net.connect(Number(new URL(out.match(/http:\/\/\S+/)![0]).port), '127.0.0.1');
    s.on('error', () => {});
    await new Promise<void>(r => s.once('connect', () => s.write('GET / HTTP/1.1\r\nHost: ', () => r())));
    await new Promise(r => setTimeout(r, 100));
    const t = Date.now();
    p.kill('SIGTERM');
    assert.equal(await exited, 0);
    assert.ok(Date.now() - t < 8000, 'before the header timeout'); // headersTimeout is 10 s
    s.destroy();
  } finally { p.kill('SIGKILL'); }
});

test('the cookie alone fetches the static client but never opens /edit: the tab ticket is required', async () => {
  const a = await local();
  const { cookie, ticket } = await signIn(a);
  const h = { host: a.host, cookie, origin: a.origin };
  assert.equal((await req(a.port, '/', { host: a.host, cookie })).status, 200, 'the static client');
  const wrong = ticket.replace(/^./, c => (c === '0' ? '1' : '0'));
  for (const [offer, p, why] of [
    [[], '/edit', 'no ticket'],
    [[PROTOCOL], '/edit', 'the protocol without a ticket'],
    [[`${PROTOCOL}.${ticket}`], '/edit', 'a ticket without the protocol'],
    [[PROTOCOL, `${PROTOCOL}.${wrong}`], '/edit', 'a wrong ticket'],
    [[PROTOCOL, `${PROTOCOL}.${ticket}`, `${PROTOCOL}.${wrong}`], '/edit', 'two tickets'],
    [[PROTOCOL, `${PROTOCOL}.${ticket.toUpperCase()}`], '/edit', 'a ticket in capitals'],
    [[], `/edit?ticket=${ticket}`, 'a ticket in the URL'],
  ] as [string[], string, string][]) await assert.rejects(upgrade(a.port, h, p, offer).opened, /HTTP 401/, why);
  const b = await local();
  const other = await signIn(b);
  await assert.rejects(upgrade(a.port, h, '/edit', other.offer).opened, /HTTP 401/, "another front's ticket");
  const c = upgrade(a.port, h, '/edit', [PROTOCOL, `${PROTOCOL}.${ticket}`]);
  await c.opened;
  c.ws.close();
});

test('a clean stop closes /edit with 4000, which tells the page to forget its ticket', async () => {
  const a = await local();
  const { cookie, offer } = await signIn(a);
  const c = upgrade(a.port, { host: a.host, cookie, origin: a.origin }, '/edit', offer);
  await c.opened;
  await fronts.splice(fronts.indexOf(a.f), 1)[0].stop();
  assert.equal((await c.closed).code, CLOSE.LOCAL_STOPPED);
  const page = fs.readFileSync(fileURLToPath(new URL('../console/index.html', import.meta.url)), 'utf8');
  assert.match(page, /e\.code === 4000\) try \{ sessionStorage\.removeItem\(ticketKey\)/, 'the console page forgets it on 4000');
  assert.ok(page.includes(`'${TICKET_KEY}'`) && page.includes(`'${PROTOCOL}', '${PROTOCOL}.' + ticket`), 'and offers it as the front expects');
});

test("edwind's socket must be this user's, with no write for group or others, and no link", async () => {
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-front-sock-'));
  const sock = path.join(other, 'edit.sock');
  const srv = net.createServer(s => s.destroy());
  await new Promise<void>(r => srv.listen(sock, () => r()));
  try {
    fs.chmodSync(sock, 0o600);
    assert.equal(untrustedSocket(sock), null);
    fs.chmodSync(other, 0o777);
    assert.match(untrustedSocket(sock)!, /directory of yours/);
    await assert.rejects(startLocal({ listen: { host: '127.0.0.1', port: 0 }, webRoot: web, editSocket: sock }, () => {}), /directory of yours/);
    fs.chmodSync(other, 0o700);
    fs.chmodSync(sock, 0o666);
    assert.match(untrustedSocket(sock)!, /socket of yours/);
    fs.chmodSync(sock, 0o600);
    fs.symlinkSync(sock, path.join(other, 'link.sock'));
    assert.match(untrustedSocket(path.join(other, 'link.sock'))!, /socket of yours/);
    assert.match(untrustedSocket(path.join(other, 'missing.sock'))!, /ENOENT/);
    /* Checked again before each relay: a socket made writable after the start is not used. */
    const a = await local();
    const { cookie, offer } = await signIn(a);
    fs.chmodSync(sockPath, 0o622);
    const c = upgrade(a.port, { host: a.host, cookie, origin: a.origin }, '/edit', offer);
    assert.equal((await c.closed).code, CLOSE.UNAVAILABLE);
  } finally {
    fs.chmodSync(sockPath, 0o600);
    srv.close();
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test('Expect: the gate answers before Node would send 100 Continue or 417', async () => {
  const a = await local();
  const { cookie } = await signIn(a);
  const first = (headers: string) => new Promise<string>((resolve, reject) => {
    const s = net.connect(a.port, '127.0.0.1', () => s.write(`POST / HTTP/1.1\r\nhost: ${a.host}\r\norigin: ${a.origin}\r\ncontent-length: 5\r\n${headers}\r\n`));
    let got = '';
    s.on('data', d => { got += d; if (got.includes('\r\n')) { s.destroy(); resolve(got.split('\r\n', 1)[0]); } });
    s.on('error', reject);
  });
  assert.equal(await first('expect: 100-continue\r\n'), 'HTTP/1.1 401 Unauthorized', '100-continue without the cookie');
  assert.equal(await first('expect: something\r\n'), 'HTTP/1.1 401 Unauthorized', 'another expectation without the cookie');
  assert.equal(await first(`expect: 100-continue\r\ncookie: ${cookie}\r\n`), 'HTTP/1.1 100 Continue', 'with the cookie');
  assert.equal(await first(`expect: something\r\ncookie: ${cookie}\r\n`), 'HTTP/1.1 417 Expectation Failed', 'with the cookie');
});

test('Host and Origin follow the browser: no default port', () => {
  assert.deepEqual(localAuthority('edwin-ab.localhost', 80), { host: 'edwin-ab.localhost', origin: 'http://edwin-ab.localhost' });
  assert.deepEqual(localAuthority('edwin-ab.localhost', 8080), { host: 'edwin-ab.localhost:8080', origin: 'http://edwin-ab.localhost:8080' });
});
