// edwin-front: Edwin in a browser on its own origin. It serves edwin-web (the console page, the frame runtime and
// its Scheme) from memory and relays `/edit` to edwind's socket: one browser WebSocket to one edit.sock connection,
// each text frame one line and each line one text frame, nothing parsed (the page sends `hello` itself). It is
// wb-web's `/edit` without the rest of Workbench, and it holds the same floor, since a frame can run Scheme as the
// edwind user:
//
//   - the peer is the trusted proxy, the request target is origin-form, and the proxy's secret header (exactly
//     one, compared in constant time) and the Host (exactly one, the public origin's) are present on every request;
//   - an upgrade or any method but GET and HEAD carries exactly one Origin, the public origin: the proxy's login
//     cookie rides on cross-site WebSocket upgrades, so without it any page could open the editor.
//
// Local mode (`--local`, startLocal) is the same front for one user's browser on this machine, with no proxy: it
// listens on loopback only (127.0.0.1 and ::1 on one port), on a host name drawn at each start
// (edwin-<32 hex>.localhost, since cookies are not isolated by port), and prints a link whose one-time key is
// exchanged for a session cookie (HttpOnly, SameSite=Strict, host-only) and a ticket the page keeps in this tab's
// sessionStorage. Every request but that exchange carries the cookie; /edit also offers the ticket as a subprotocol,
// since a cookie is shared by every port of its host. The target, Host and Origin checks are the served mode's own. The modes share no state: the served
// floor never reads a cookie, and local mode takes no proxy setting. docs/design/front-local.md has the threat model.
//
// Close codes, in the order they are checked: a failed connect is 1013; a binary frame or a text frame holding a
// newline is 1003; a frame or a line over MAX_LINE is 1009; edwind closing its end is 1011; edwin-front stopping is
// 1012 (4000 in local mode, which tells the page to forget its ticket); a browser silent for WS_DEAD_MS is 1001.
//
//   edwin-front --config front.json
//   edwin-front --local --web-root DIR --edit-socket SOCK [--listen 127.0.0.1:PORT | --listen [::1]:PORT]
//
// Logging: one line per event, never a header value, a path's query or a message; in local mode never the key,
// the session or the host name either.
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { Buffer } from 'node:buffer';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import { LineReader, MAX_LINE } from './proto.mts';

const ROUTE = '/edit';
const SECRET_HEADER = 'x-edwin-proxy-secret';
const CONNECT_TIMEOUT_MS = 5000;
export const WS_PING_MS = 25_000;
export const WS_DEAD_MS = 60_000;
/* Queued bytes past which one side stops reading from the other until the queue drains. They leave as one write:
   few enough that a slow link takes them well within WS_DEAD_MS. */
const HIGH_WATER = 256 * 1024;
const FILE_MAX = 32 << 20;
const TOTAL_MAX = 128 << 20;
const DEPTH_MAX = 16;
const LISTEN = /^(?:\[([0-9a-fA-F:.]+)\]|([0-9.]+)):([0-9]{1,5})$/;

export const CLOSE = { GOING_AWAY: 1001, UNSUPPORTED: 1003, TOO_BIG: 1009, LOST: 1011, RESTART: 1012, UNAVAILABLE: 1013, LOCAL_STOPPED: 4000 } as const;

export interface FrontConfig {
  listen: { host: string; port: number };
  publicOrigin: string;
  /* The authority of publicOrigin, lowercase. */
  host: string;
  trustedProxy: string;
  secret: Buffer;
  webRoot: string;
  editSocket: string;
}

const FIELDS = new Set(['listen', 'publicOrigin', 'trustedProxy', 'proxySecretFile', 'webRoot', 'editSocket']);

/* front.json: unknown fields refused, every field required. The secret is read here, once. */
export function loadConfig(file: string): FrontConfig {
  let cfg: any; // any: front.json as parsed, checked field by field below
  try { cfg = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error(`cannot read ${file}: ${e.message}`); }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error(`${file}: not an object`);
  for (const k of Object.keys(cfg)) if (!FIELDS.has(k)) throw new Error(`${file}: unknown field ${JSON.stringify(k)}`);
  for (const k of FIELDS) if (typeof cfg[k] !== 'string' || !cfg[k]) throw new Error(`${file}: ${k} is required (a string)`);
  for (const k of ['proxySecretFile', 'webRoot', 'editSocket']) if (!path.isAbsolute(cfg[k])) throw new Error(`${file}: ${k} must be an absolute path`);
  if (Buffer.byteLength(cfg.editSocket) >= 108) throw new Error(`${file}: editSocket is too long for a socket path (108 bytes)`);
  const m = String(cfg.listen).match(LISTEN);
  if (!m || !net.isIP(m[1] || m[2]) || Number(m[3]) < 1 || Number(m[3]) > 65535) throw new Error(`${file}: listen must be ADDRESS:PORT`);
  if (!net.isIP(cfg.trustedProxy)) throw new Error(`${file}: trustedProxy must be an IP address`);
  let u: URL;
  try { u = new URL(cfg.publicOrigin); } catch (e) { throw new Error(`${file}: publicOrigin is not a URL`); }
  /* What a browser sends as Origin: scheme://host[:port], no path, no default port. */
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.origin !== cfg.publicOrigin)
    throw new Error(`${file}: publicOrigin must be scheme://host[:port] as a browser sends it`);
  const secret = Buffer.from(fs.readFileSync(cfg.proxySecretFile, 'utf8').trim(), 'utf8');
  if (secret.length < 32) throw new Error(`${file}: the proxy secret must be at least 32 bytes`);
  return {
    listen: { host: m[1] || m[2], port: Number(m[3]) }, publicOrigin: u.origin, host: u.host.toLowerCase(),
    trustedProxy: canonicalIp(cfg.trustedProxy), secret, webRoot: cfg.webRoot, editSocket: cfg.editSocket,
  };
}

const canonicalIp = (ip: string) => (ip.startsWith('::ffff:') && net.isIPv4(ip.slice(7)) ? ip.slice(7) : ip).toLowerCase();

/* ---------- the floor ---------- */
export type Deny = 'source' | 'target' | 'secret' | 'host' | 'origin';
export type LocalDeny = 'source' | 'target' | 'host' | 'origin' | 'key' | 'session' | 'ticket';

const one = (req: IncomingMessage, name: string): string | undefined => { const v = req.headersDistinct[name]; return v && v.length === 1 ? v[0] : undefined; };

const badTarget = (req: IncomingMessage) => !req.url || !req.url.startsWith('/');

/* Exactly one Host, HOST; and exactly one Origin, ORIGIN, on an upgrade and on any method but GET and HEAD (on
   GET and HEAD only when present). Both modes check this. */
function hostOrigin(req: IncomingMessage, host: string, origin: string): 'host' | 'origin' | null {
  const h = one(req, 'host');
  if (h === undefined || h.toLowerCase() !== host) return 'host';
  const required = req.headers.upgrade !== undefined || (req.method !== 'GET' && req.method !== 'HEAD');
  const origins = req.headersDistinct.origin;
  if (!origins) return required ? 'origin' : null;
  return origins.length === 1 && origins[0] === origin ? null : 'origin';
}

export function check(cfg: FrontConfig, req: IncomingMessage): Deny | null {
  if (canonicalIp(req.socket.remoteAddress || '') !== cfg.trustedProxy) return 'source';
  if (badTarget(req)) return 'target';
  const secret = one(req, SECRET_HEADER);
  if (secret === undefined) return 'secret';
  const got = Buffer.from(secret, 'utf8');
  /* timingSafeEqual is constant time for equal lengths; the length is not secret. */
  if (got.length !== cfg.secret.length || !crypto.timingSafeEqual(got, cfg.secret)) return 'secret';
  return hostOrigin(req, cfg.host, cfg.publicOrigin);
}

/* ---------- edwin-web, from memory ---------- */
interface Asset { body: Buffer; etag: string; ctype: string }
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.scm': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
};

/* Every file under ROOT by its URL path, symlinks followed, dot files skipped; `/` and every `<dir>/` with an
   index.html is that file. Requests are looked up by exact path, so there is no decoding and no traversal. */
export function loadAssets(root: string): Map<string, Asset> {
  const assets = new Map<string, Asset>();
  let total = 0;
  const walk = (dir: string, prefix: string, depth: number) => {
    if (depth > DEPTH_MAX) throw new Error(`webRoot is nested deeper than ${DEPTH_MAX} directories at ${dir}`);
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith('.')) continue;
      const file = path.join(dir, name), key = `${prefix}/${name}`, st = fs.statSync(file);
      if (st.isDirectory()) { walk(file, key, depth + 1); continue; }
      if (!st.isFile()) continue;
      if (st.size > FILE_MAX) throw new Error(`${file} is larger than 32 MiB`);
      const body = fs.readFileSync(file);
      if ((total += body.length) > TOTAL_MAX) throw new Error('webRoot holds more than 128 MiB');
      const etag = '"' + crypto.createHash('sha256').update(body).digest('hex').slice(0, 32) + '"';
      assets.set(key, { body, etag, ctype: TYPES[path.extname(name)] || 'application/octet-stream' });
    }
  };
  walk(root, '', 0);
  if (!assets.has('/index.html')) throw new Error(`webRoot ${root} has no index.html`);
  for (const [key, a] of [...assets]) if (key.endsWith('/index.html')) assets.set(key.slice(0, -'index.html'.length), a);
  return assets;
}

const HEADERS = {
  'cache-control': 'no-cache',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  // The editor runs Scheme as the edwind user: no page may frame it.
  'content-security-policy': "frame-ancestors 'none'",
  'x-frame-options': 'DENY',
};

function serve(assets: Map<string, Asset>, req: IncomingMessage, res: ServerResponse) {
  const p = req.url!.split('?', 1)[0];
  if (p === ROUTE) { res.writeHead(400, HEADERS).end('websocket upgrade required\n'); return; }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { ...HEADERS, allow: 'GET, HEAD' }).end(); return; }
  const a = assets.get(p);
  if (!a) { res.writeHead(404, HEADERS).end('not found\n'); return; }
  const inm = req.headers['if-none-match'];
  if (inm && inm.split(',').some(t => { t = t.trim(); return t === '*' || t === a.etag || t === 'W/' + a.etag; })) { res.writeHead(304, { ...HEADERS, etag: a.etag }).end(); return; }
  res.writeHead(200, { ...HEADERS, 'content-type': a.ctype, 'content-length': a.body.length, etag: a.etag });
  res.end(req.method === 'HEAD' ? undefined : a.body);
}

/* ---------- /edit ---------- */
type Log = (event: string, fields?: Record<string, unknown>) => void;

/* Relay WS to a fresh edit.sock connection; returns what ends it from outside (a stop). */
function relay(editSocket: string, ws: WebSocket, log: Log): (code: number, reason: string) => void {
  /* Nothing is read from the browser until edwind has accepted: its frames wait in the socket. */
  ws.pause();
  let up: net.Socket | null = null, ended = false, seen = Date.now();
  const end = (code: number, reason: string) => {
    if (ended) return;
    ended = true;
    clearInterval(ping);
    clearTimeout(timer);
    sock.destroy();
    /* A paused ws would not read the browser's close frame, and the handshake would wait out ws's timeout. */
    ws.resume();
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close(code, reason);
    log('close', { code });
  };
  const ping = setInterval(() => {
    if (Date.now() - seen >= WS_DEAD_MS) end(CLOSE.GOING_AWAY, 'no answer');
    else ws.ping();
  }, WS_PING_MS);
  /* Any frame from the browser counts as an answer, a pong as well. */
  ws.on('pong', () => { seen = Date.now(); });
  ws.on('ping', () => { seen = Date.now(); });
  ws.on('close', () => { ended = true; clearInterval(ping); clearTimeout(timer); sock.destroy(); });
  /* ws reports a frame over maxPayload (and invalid UTF-8) as an error and closes with 1009 (1007) itself. */
  ws.on('error', e => { log('ws-error', { code: (e as NodeJS.ErrnoException).code }); });

  const sock = net.createConnection(editSocket);
  const timer = setTimeout(() => end(CLOSE.UNAVAILABLE, 'edwind did not accept the connection'), CONNECT_TIMEOUT_MS);
  sock.on('error', e => { if (!up) { log('connect-failed', { code: (e as NodeJS.ErrnoException).code }); end(CLOSE.UNAVAILABLE, 'edwind is not running'); } });
  sock.once('connect', () => {
    clearTimeout(timer);
    if (ended) return;
    up = sock;
    const lines = new LineReader(line => {
      if (ended) return;
      let waited = false;
      ws.send(line, () => {
        if (waited) seen = Date.now();
        if (!ended && sock.isPaused() && ws.bufferedAmount < HIGH_WATER) sock.resume();
      });
      /* The system's buffer is full: when this line has gone into it the browser has taken data, and its answer to
         a ping may still wait behind the rest. A line that goes straight in says nothing about the browser. */
      waited = ws.bufferedAmount > 0;
      if (ws.bufferedAmount >= HIGH_WATER) sock.pause();
    }, () => end(CLOSE.TOO_BIG, 'line too long'), () => end(1007, 'edwind sent an invalid UTF-8 frame'));
    sock.on('data', chunk => lines.push(chunk));
    sock.on('close', () => end(CLOSE.LOST, 'edwind connection lost'));
    sock.on('drain', () => { if (!ended) ws.resume(); });
    ws.on('message', (data: Buffer, isBinary: boolean) => {
      seen = Date.now();
      if (ended) return;
      if (isBinary) return end(CLOSE.UNSUPPORTED, 'binary frames are not accepted');
      if (data.includes(10)) return end(CLOSE.UNSUPPORTED, 'a frame must hold one line without a newline');
      if (!sock.write(Buffer.concat([data, Buffer.from('\n')]))) ws.pause();
    });
    ws.resume();
  });
  return end;
}

/* ---------- the server ---------- */
export interface Front { server: http.Server; stop(): Promise<void> }

/* A mode's decision on a request or an upgrade: refuse it with STATUS, or (a request only) answer it itself. */
type Gate = (req: IncomingMessage, res: ServerResponse | null) => { status: 401 | 403; why: string } | 'answered' | null;

/* What local mode adds to handle(); the served mode passes none of it. */
interface LocalHandling {
  /* The close code a stop sends. */
  stopCode: number;
  /* The subprotocol the handshake answers with (never the ticket the browser offered beside it). */
  protocol: string;
  /* Why edwind's socket is not to be trusted now, or null. */
  untrusted: () => string | null;
}

/* GATE on every request and upgrade of SERVERS, then edwin-web from memory or /edit's relay; returns the stop. In
   local mode GATE also runs before Node would answer `Expect` (100 Continue, 417) on its own. */
function handle(servers: http.Server[], assets: Map<string, Asset>, editSocket: string, gate: Gate, log: Log, local?: LocalHandling): () => Promise<void> {
  const wss = new WebSocketServer({
    noServer: true, maxPayload: MAX_LINE, perMessageDeflate: false, clientTracking: false,
    ...(local ? { handleProtocols: () => local.protocol } : {}),
  });
  const stops = new Map<WebSocket, (code: number, reason: string) => void>();
  const refuse = (socket: Duplex, status: string) => { socket.end(`HTTP/1.1 ${status}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`); };
  /* The gate's answer to a request; true when it may go on. */
  const admit = (req: IncomingMessage, res: ServerResponse) => {
    const g = gate(req, res);
    if (g === 'answered') return false;
    if (g) { log('deny', { why: g.why }); res.writeHead(g.status, HEADERS).end(g.status === 401 ? 'unauthorized\n' : 'forbidden\n'); return false; }
    return true;
  };
  for (const server of servers) {
    server.on('request', (req: IncomingMessage, res: ServerResponse) => { if (admit(req, res)) serve(assets, req, res); });
    if (local) {
      server.on('checkContinue', (req: IncomingMessage, res: ServerResponse) => { if (admit(req, res)) { res.writeContinue(); serve(assets, req, res); } });
      server.on('checkExpectation', (req: IncomingMessage, res: ServerResponse) => { if (admit(req, res)) res.writeHead(417, HEADERS).end(); });
    }
    server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      socket.on('error', () => socket.destroy());
      const g = gate(req, null);
      if (g && g !== 'answered') { log('deny', { why: g.why, upgrade: true }); return refuse(socket, g.status === 401 ? '401 Unauthorized' : '403 Forbidden'); }
      if (req.url!.split('?', 1)[0] !== ROUTE) return refuse(socket, '404 Not Found');
      wss.handleUpgrade(req, socket, head, ws => {
        const why = local?.untrusted();
        if (why) { log('untrusted-socket'); ws.close(CLOSE.UNAVAILABLE, 'edwind socket not trusted'); return; }
        log('open');
        stops.set(ws, relay(editSocket, ws, log));
        ws.on('close', () => stops.delete(ws));
      });
    });
  }
  return () => new Promise<void>(done => {
    for (const stop of stops.values()) stop(local ? local.stopCode : CLOSE.RESTART, local ? 'edwin --web stopped' : 'edwin-front restarting');
    let left = servers.length;
    for (const server of servers) { server.close(() => { if (--left === 0) done(); }); server.closeIdleConnections(); }
  });
}

const httpServer = () => http.createServer({ requestTimeout: 30_000, headersTimeout: 10_000 });

const listen = (server: http.Server, options: net.ListenOptions) => new Promise<void>((resolve, reject) => {
  server.once('error', reject);
  server.listen(options, () => { server.off('error', reject); resolve(); });
});

export function start(cfg: FrontConfig, log: Log): Promise<Front> {
  const assets = loadAssets(cfg.webRoot);
  const server = httpServer();
  const stop = handle([server], assets, cfg.editSocket, req => {
    const deny = check(cfg, req);
    return deny ? { status: 403, why: deny } : null;
  }, log);
  return listen(server, { port: cfg.listen.port, host: cfg.listen.host }).then(() => {
    log('listen', { address: cfg.listen.host, port: (server.address() as net.AddressInfo).port, assets: assets.size });
    return { server, stop };
  });
}

/* ---------- local mode ---------- */
export const LOGIN = '/.edwin/login';
export const SESSION_COOKIE = 'edwin-local';
/* The /edit subprotocol the page offers, with `edwin-local.<ticket>` beside it, and the sessionStorage key that
   holds the ticket (console/index.html). */
export const PROTOCOL = 'edwin-local';
export const TICKET_KEY = 'edwin-local-ticket';
const LOOPBACK = ['127.0.0.1', '::1'];
const SECRET_HEX = /^[0-9a-f]{64}$/;

export interface LocalConfig {
  /* 127.0.0.1 or ::1, and 0 for a free port. The other loopback address is held on the same port. */
  listen: { host: string; port: number };
  webRoot: string;
  editSocket: string;
}

export interface LocalFront extends Front {
  /* The primary listener and, where this host has the other loopback family, that one on the same port. */
  servers: http.Server[];
  /* http://edwin-<32 hex>.localhost:PORT/.edwin/login?key=<64 hex>: works once. Print it; never log it. */
  link: string;
}

/* The Host and Origin a browser sends for NAME on PORT: without the port when it is the scheme's default. */
export function localAuthority(name: string, port: number): { host: string; origin: string } {
  const u = new URL(`http://${name}:${port}`);
  return { host: u.host, origin: u.origin };
}

/* Why SOCK is not to be trusted as this user's edwind, or null: it and its directory must be this user's, with no
   write for group or others, and neither a symbolic link. */
export function untrustedSocket(sock: string): string | null {
  const uid = process.geteuid!(), dir = path.dirname(sock);
  const bad = (st: fs.Stats) => st.isSymbolicLink() || st.uid !== uid || (st.mode & 0o022) !== 0;
  try {
    const d = fs.lstatSync(dir);
    if (!d.isDirectory() || bad(d)) return `${dir} must be a directory of yours that only you can write`;
    const s = fs.lstatSync(sock);
    if (!s.isSocket() || bad(s)) return `${sock} must be a socket of yours that only you can write`;
  } catch (e) { return `${sock}: ${(e as NodeJS.ErrnoException).code}`; }
  return null;
}

/* The ticket among the /edit subprotocols: exactly PROTOCOL and one `PROTOCOL.<64 hex>`, else undefined. */
function offeredTicket(req: IncomingMessage): string | undefined {
  const offered = (req.headersDistinct['sec-websocket-protocol'] || []).flatMap(h => h.split(',')).map(p => p.trim());
  const tickets = offered.filter(p => p.startsWith(PROTOCOL + '.'));
  if (!offered.includes(PROTOCOL) || tickets.length !== 1) return undefined;
  return tickets[0].slice(PROTOCOL.length + 1);
}

/* The exchange's answer: the page stores the ticket in this tab's sessionStorage, then leaves for a clean `/`. */
const loginPage = (ticket: string) => `<!doctype html><meta charset="utf-8"><title>Edwin</title><script>
try { sessionStorage.setItem(${JSON.stringify(TICKET_KEY)}, ${JSON.stringify(ticket)}); location.replace('/'); }
catch (e) { document.documentElement.textContent = 'Edwin cannot sign in: this browser keeps no session storage for the page.'; }
</script>
`;

const isLoopbackPeer = (ip: string) => { ip = canonicalIp(ip); return ip === '::1' || (net.isIPv4(ip) && ip.startsWith('127.')); };
const digest = (s: string) => crypto.createHash('sha256').update(s, 'utf8').digest();
/* Constant time whatever the length given: both sides are hashed first. */
const sameSecret = (got: string, want: Buffer) => crypto.timingSafeEqual(digest(got), want);

/* The value of the session cookie across every Cookie header; undefined when there is none, or more than one. */
function sessionCookie(req: IncomingMessage): string | undefined {
  let found: string | undefined, seen = 0;
  for (const header of req.headersDistinct.cookie || []) {
    for (const pair of header.split(';')) {
      const eq = pair.indexOf('=');
      if (eq < 0 || pair.slice(0, eq).trim() !== SESSION_COOKIE) continue;
      seen++;
      found = pair.slice(eq + 1).trim();
    }
  }
  return seen === 1 ? found : undefined;
}

/* Edwin for this user's browser: loopback only, a host name of its own, one key for one session. */
export async function startLocal(cfg: LocalConfig, log: Log): Promise<LocalFront> {
  if (!LOOPBACK.includes(cfg.listen.host)) throw new Error(`local mode listens on 127.0.0.1 or ::1 only, not ${cfg.listen.host}`);
  const assets = loadAssets(cfg.webRoot);
  const why = untrustedSocket(cfg.editSocket);
  if (why) throw new Error(why);
  const key = crypto.randomBytes(32).toString('hex'), session = crypto.randomBytes(32).toString('hex');
  /* The cookie only fetches the static client; /edit also needs this, which only the signed-in tab holds. */
  const ticket = crypto.randomBytes(32).toString('hex');
  const keyHash = digest(key), sessionHash = digest(session), ticketHash = digest(ticket);
  let keyUsed = false;
  /* Cookies are not isolated by port: a name drawn here keeps the cookie from every other loopback server. */
  const name = `edwin-${crypto.randomBytes(16).toString('hex')}.localhost`;
  let host = '', origin = '';
  const gate: Gate = (req, res) => {
    if (!isLoopbackPeer(req.socket.remoteAddress || '')) return { status: 403, why: 'source' };
    if (badTarget(req)) return { status: 403, why: 'target' };
    const ho = hostOrigin(req, host, origin);
    if (ho) return { status: 403, why: ho };
    const q = req.url!.indexOf('?');
    if (res && (q < 0 ? req.url! : req.url!.slice(0, q)) === LOGIN) {
      const params = new URLSearchParams(q < 0 ? '' : req.url!.slice(q + 1)), given = params.getAll('key');
      if (keyUsed || req.method !== 'GET' || [...params.keys()].length !== 1 || given.length !== 1
        || !SECRET_HEX.test(given[0]) || !sameSecret(given[0], keyHash)) return { status: 403, why: 'key' };
      keyUsed = true;
      log('login');
      const body = Buffer.from(loginPage(ticket));
      res.writeHead(200, {
        ...HEADERS, 'cache-control': 'no-store', 'content-type': 'text/html; charset=utf-8', 'content-length': body.length,
        'set-cookie': `${SESSION_COOKIE}=${session}; Path=/; HttpOnly; SameSite=Strict`,
      }).end(body);
      return 'answered';
    }
    const got = sessionCookie(req);
    if (got === undefined || !SECRET_HEX.test(got) || !sameSecret(got, sessionHash)) return { status: 401, why: 'session' };
    if (!res) {
      const t = offeredTicket(req);
      if (t === undefined || !SECRET_HEX.test(t) || !sameSecret(t, ticketHash)) return { status: 401, why: 'ticket' };
    }
    return null;
  };
  const other = cfg.listen.host === '127.0.0.1' ? '::1' : '127.0.0.1';
  for (let attempt = 0; ; attempt++) {
    const primary = httpServer();
    await listen(primary, { host: cfg.listen.host, port: cfg.listen.port, ipv6Only: true });
    const port = (primary.address() as net.AddressInfo).port;
    const servers = [primary];
    /* The browser may try either address for a .localhost name: hold the other on this port too, so no other user
       can listen there and receive the key or the cookie. A host without that family has it for no one. */
    const second = httpServer();
    try {
      await listen(second, { host: other, port, ipv6Only: true });
      servers.push(second);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'EADDRNOTAVAIL' && code !== 'EAFNOSUPPORT') {
        await new Promise(done => primary.close(done));
        if (code === 'EADDRINUSE' && cfg.listen.port === 0 && attempt < 8) continue;
        throw new Error(`cannot listen on ${other} port ${port} as well (${code})`);
      }
    }
    ({ host, origin } = localAuthority(name, port));
    const stop = handle(servers, assets, cfg.editSocket, gate, log,
      { stopCode: CLOSE.LOCAL_STOPPED, protocol: PROTOCOL, untrusted: () => untrustedSocket(cfg.editSocket) });
    log('listen', { local: true, addresses: servers.map(s => (s.address() as net.AddressInfo).address), port, assets: assets.size });
    return { server: primary, servers, stop, link: `${origin}${LOGIN}?key=${key}` };
  }
}

/* edwin-front --local's arguments: --web-root and --edit-socket, and --listen; any proxy setting is refused. */
export function parseLocal(args: string[]): LocalConfig {
  const got: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--config' || a === '--trusted-proxy' || a === '--proxy-secret-file' || a === '--public-origin')
      throw new Error(`local mode takes no proxy settings (${a})`);
    if (a !== '--web-root' && a !== '--edit-socket' && a !== '--listen') throw new Error(`unknown argument ${a}`);
    if (a in got) throw new Error(`${a} is given twice`);
    if (i + 1 >= args.length) throw new Error(`${a} needs a value`);
    got[a] = args[++i];
  }
  for (const k of ['--web-root', '--edit-socket']) {
    if (!got[k]) throw new Error(`${k} is required`);
    if (!path.isAbsolute(got[k])) throw new Error(`${k} must be an absolute path`);
  }
  if (Buffer.byteLength(got['--edit-socket']) >= 108) throw new Error('--edit-socket is too long for a socket path (108 bytes)');
  const m = (got['--listen'] ?? '127.0.0.1:0').match(LISTEN);
  if (!m || Number(m[3]) > 65535) throw new Error('--listen must be 127.0.0.1:PORT or [::1]:PORT');
  const host = m[1] || m[2];
  if (!LOOPBACK.includes(host)) throw new Error(`local mode listens on 127.0.0.1 or ::1 only, not ${host}`);
  return { listen: { host, port: Number(m[3]) }, webRoot: got['--web-root'], editSocket: got['--edit-socket'] };
}

const makeLog = (): Log => (event, fields) => { process.stderr.write(`edwin-front ${event} ${JSON.stringify(fields || {})}\n`); };

const USAGE = 'usage: edwin-front --config PATH\n       edwin-front --local --web-root DIR --edit-socket SOCK [--listen 127.0.0.1:PORT]\n';

export async function main(argv: string[]): Promise<number | undefined> {
  const local = argv[0] === '--local';
  if (!local && (argv.length !== 2 || argv[0] !== '--config')) { process.stderr.write(USAGE); return 2; }
  const log = makeLog();
  let front: Front, link: string | null = null;
  try {
    if (local) {
      const f = await startLocal(parseLocal(argv.slice(1)), log);
      front = f; link = f.link;
    } else front = await start(loadConfig(argv[1]), log);
  } catch (e) { process.stderr.write(`edwin-front: ${e.message}\n`); return 1; }
  const quit = () => {
    /* A request still being sent, or a tab that does not answer the close, does not hold up Ctrl-C. */
    if (local) setTimeout(() => process.exit(0), 2000);
    front.stop().then(() => process.exit(0));
  };
  process.once('SIGTERM', quit);
  process.once('SIGINT', quit);
  /* The link goes to the launching terminal only, and after the handlers: who reads it may stop the program at once. */
  if (link) process.stdout.write(`Open Edwin with this link (it works once):\n${link}\n`);
  return undefined;
}


if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(code => { if (code !== undefined) process.exit(code); });
}
