// A stand-in for second-brain with the parts of its API that Edwin uses, in memory, and the second-brain program
// for an Edwin without processes. Set BRAIN_TEST_PROGRAM to a real second-brain program (with its address and key
// in the environment, and nothing in it but made-up data) to run the same cases against the service itself.
import { execFile } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

type Core = any; // any: Edwin's core (src) is outside this program's types
export type Fields = Record<string, unknown>;
export interface Answer { code: number; answer: any; note_tags?: string[] }
interface Doc { id: string; place: string; body: Fields; first: string; change: number; gone: boolean; by: string; made: string; at: string }

const isObj = (x: unknown): x is Fields => !!x && typeof x === 'object' && !Array.isArray(x);
const words = (x: unknown): string[] => (Array.isArray(x) ? x.map(String) : []);
const canon = (x: unknown): string => JSON.stringify(x, (_, v) => (isObj(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
const contains = (x: unknown, part: unknown): boolean =>
  isObj(part) ? isObj(x) && Object.entries(part).every(([k, v]) => contains(x[k], v))
    : Array.isArray(part) ? Array.isArray(x) && part.every(p => x.some(y => contains(y, p))) : x === part;
const ASIDE = ['session', 'message', 'diary'];

export class FakeBrain {
  docs = new Map<string, Doc>();
  last = 0;
  key = { name: 'edwin', sees: ['prv'] };
  hiding: Record<string, unknown> = { prv: { seals: false }, log: { seals: false } };
  /* All of it, for a stand-in that is a program of its own for each request. */
  kept() { return { docs: [...this.docs.values()], last: this.last, clock: this.clock }; }
  take({ docs, last, clock }: ReturnType<FakeBrain['kept']>) { this.docs = new Map(docs.map(d => [d.id, d])); this.last = last; this.clock = clock; return this; }
  /* Seconds since the start give each document another time. */
  private clock = Date.parse('2026-11-10T08:00:00Z');

  private store(id: string, body: Fields, more: Partial<Doc> = {}) {
    const old = this.docs.get(id), kept = Object.fromEntries(Object.entries(body).filter(([, v]) => v !== null));
    if (Array.isArray(kept.tags)) kept.tags = [...new Set(words(kept.tags))].sort();
    const doc: Doc = { id, place: 'document', first: canon(body), gone: false, by: this.key.name, made: new Date(this.clock += 1000).toISOString(), at: '', ...old, ...more, body: kept, change: ++this.last };
    this.docs.delete(id); this.docs.set(id, doc);
    return doc;
  }
  private sees(d: Doc) { return words(d.body.tags).every(t => !Object.hasOwn(this.hiding, t) || this.key.sees.includes(t)); }
  private row(d: Doc, full = false, fields?: string[]) {
    const body = fields ? Object.fromEntries(Object.entries(d.body).filter(([k]) => fields.includes(k))) : full ? d.body : undefined;
    const { tags } = d.body;
    return structuredClone({ id: d.id, title: String(d.body.title ?? ''), place: d.place, ...(d.at ? { at: d.at } : {}), ...(words(tags).length ? { tags } : {}), change: d.change, base: d.change,
      ...(d.gone ? { gone: true } : {}), made_by: d.by, made_at: d.made, ...(body ? { body } : {}) });
  }
  private named(ref: string) {
    const all = [...this.docs.values()].filter(d => this.sees(d)), r = ref.toLowerCase();
    const one = all.filter(d => d.id === r || d.id.replaceAll('-', '').slice(-8) === r);
    return one.length ? one : all.filter(d => !d.gone && [d.body.title, ...words(d.body.names)].some(n => String(n ?? '').toLowerCase() === r));
  }
  private linksOf(d: Doc) {
    return [...String(d.body.text ?? '').matchAll(/\]\(id:([^)\s]+)\)/g)].map(([, target]) => {
      const written = decodeURIComponent(target), is = this.named(written).map(x => x.id);
      return { field: 'text', written: `id:${written}`, is, title: String(this.docs.get(is[0])?.body.title ?? ''), tags: words(this.docs.get(is[0])?.body.tags) };
    });
  }
  private show(ref: string): Answer {
    const found = this.named(ref);
    if (!found.length) return { code: 404, answer: { error: `there is no document ${ref}` } };
    if (found.length > 1) return { code: 409, answer: { error: `${found.length} documents have the name ${ref}`, more: { ids: found.map(d => d.id), found: found.map(d => this.row(d)) } } };
    const [d] = found;
    return { code: 200, answer: { ...this.row(d, true), links: this.linksOf(d), thread: [],
      linked_by: [...this.docs.values()].filter(x => !x.gone && this.sees(x)).flatMap(x => this.linksOf(x).filter(l => l.is[0] === d.id).map(() => ({ id: x.id, title: x.body.title, field: 'text', tags: words(x.body.tags) }))) } };
  }
  private find(q: URLSearchParams) {
    const lower = (s: unknown) => String(s ?? '').toLowerCase(), parts = (k: string) => lower(q.get(k)).split(/\s+/).filter(Boolean);
    const tags = q.getAll('tag'), title = parts('title'), text = parts('words'), where = q.has('where') ? JSON.parse(q.get('where')!) : {};
    const split = (s: string) => s.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
    const begins = (s: string, ps: string[]) => ps.flatMap(split).every(p => split(s).some(w => w.startsWith(p)));
    const holds = (s: string, ps: string[]) => ps.flatMap(split).every(p => split(s).includes(p));
    const rows = [...this.docs.values()].reverse().filter(d => {
      const has = words(d.body.tags);
      return !d.gone && this.sees(d) && tags.every(t => (t.startsWith('-') ? !has.includes(t.slice(1)) : has.includes(t))) && !has.some(t => ASIDE.includes(t) && !tags.includes(t)) &&
        begins([d.body.title, ...words(d.body.names)].map(lower).join(' '), title) && holds(lower(d.body.title) + ' ' + lower(d.body.text), text) && contains(d.body, where) &&
        (!q.has('has') || Object.hasOwn(d.body, q.get('has')!)) && (!q.has('open') || !d.body.resolved);
    });
    const skip = Number(q.get('skip') ?? 0);
    return { found: rows.slice(skip, skip + Number(q.get('limit') ?? 30)).map(d => this.row(d, q.has('full'), q.get('fields')?.split(','))) };
  }
  private save(b: Fields): Answer {
    const refuse = (error: string, code = 400, more?: unknown) => ({ code, answer: { error, ...(more ? { more } : {}) } });
    const said = (d: Doc, same = false) => ({ code: 200, answer: { id: d.id, change: d.change, ...(same ? { same } : {}) } });
    const check = (x: Fields) => ('text' in x && x.text !== null && typeof x.text !== 'string' ? 'the text must be text' : 'title' in x && typeof x.title !== 'string' ? 'the title must be text'
      : 'tags' in x && x.tags !== null && !(Array.isArray(x.tags) && x.tags.every(t => typeof t === 'string')) ? 'the tags must be a list of words' : words(x.tags).some(t => Object.hasOwn(this.hiding, t) && !this.key.sees.includes(t)) ? 'your key does not see this tag' : '');
    const given = isObj(b.set) ? b.set : isObj(b.body) ? b.body : null, bad = given ? check(given) : 'a save needs a body or a set';
    if (!given || bad) return refuse(bad);
    if (typeof b.ref !== 'string') {
      const old = typeof b.id === 'string' && this.docs.get(b.id);
      if (old) return old.first === canon(given) ? said(old, true) : refuse(`the ID ${old.id} is taken`, 409);
      return said(this.store(typeof b.id === 'string' ? b.id : crypto.randomUUID(), given));
    }
    const d = this.docs.get(b.ref);
    if (!d || !this.sees(d)) return refuse('there is no such document', 404);
    if (d.gone) return refuse('it was taken away; restore it first', 409);
    if (d.place !== 'document') return refuse('this is kept elsewhere', 403);
    if (b.base === undefined ? isObj(b.body) || Object.values(given).some(v => typeof v === 'object' && v !== null) : b.base !== d.change)
      return refuse('somebody changed it meanwhile', 409, { change: d.change, body: structuredClone(d.body) });
    const next = isObj(b.set) ? { ...d.body, ...b.set } : given;
    return canon(this.normal(next)) === canon(d.body) ? said(d, true) : said(this.store(d.id, next));
  }
  private normal(b: Fields) {
    const kept = Object.fromEntries(Object.entries(b).filter(([, v]) => v !== null));
    if (Array.isArray(kept.tags)) kept.tags = [...new Set(words(kept.tags))].sort();
    return kept;
  }
  request(method: string, path: string, body?: unknown): Answer {
    const u = new URL(path, 'http://brain'), ok = (answer: unknown) => ({ code: 200, answer });
    if (method === 'GET' && u.pathname === '/v1/find') return ok(this.find(u.searchParams));
    if (method === 'GET' && u.pathname.startsWith('/v1/show/')) return this.show(decodeURIComponent(u.pathname.slice(9)));
    if (method === 'GET' && u.pathname === '/v1/whoami')
      return ok({ key: this.key, hiding: this.hiding, does_not_see: Object.keys(this.hiding).filter(t => !this.key.sees.includes(t)) });
    if (method === 'GET' && u.pathname === '/v1/changes') {
      const since = u.searchParams.get('since');
      if (since === 'now') return ok({ upto: this.last, changes: [] });
      const rows = [...this.docs.values()].filter(d => d.change > Number(since) && this.sees(d)), limit = Number(u.searchParams.get('limit') ?? 30);
      return ok({ upto: rows.length > limit ? rows[limit - 1].change : this.last, changes: rows.slice(0, limit).map(d => this.row(d)), ...(rows.length > limit ? { more: true } : {}) });
    }
    if (method === 'POST' && u.pathname === '/v1/save' && isObj(body)) return this.save(body);
    if (method === 'POST' && u.pathname === '/v1/hide' && isObj(body)) {
      const d = this.docs.get(String(body.ref));
      if (!d) return { code: 404, answer: { error: 'there is no such document' } };
      this.store(d.id, d.body, { gone: true });
      return ok({});
    }
    return { code: 404, answer: { error: 'no such question' } };
  }
  /* A file or an address, which no save makes here. */
  put(place: string, title: string, at: string, body: Fields = {}) { return this.store(crypto.randomUUID(), { title, ...body }, { place, at }).id; }
}

export interface Asked { method: string; path: string; body: any }
export interface Hold { arrived: Promise<void>; release(): void; stopped: boolean }
/* The way to the service: what was asked of it, with answers that can be held, lost or replaced. */
export class Transport {
  readonly fake = new FakeBrain();
  readonly program = process.env.BRAIN_TEST_PROGRAM;
  asked: Asked[] = [];
  /* What the program says of the tags for the owner's new notes. */
  noteTags: string[] = [];
  /* The next save is lost before it arrives, or its answer after it was made. */
  lose: 'before' | 'after' | null = null;
  /* Gives the answer to a request instead of the service. */
  instead: ((a: Asked) => Answer | null) | null = null;
  private holds: { match: (a: Asked) => boolean; arrived: () => void; released: Promise<void>; hold: Hold }[] = [];

  get writes() { return this.asked.filter(a => a.method === 'POST'); }
  get reads() { return this.asked.filter(a => a.method === 'GET'); }
  /* The next request MATCH takes waits, once second-brain has answered it, for release. */
  hold(match: string | ((a: Asked) => boolean)): Hold {
    const arrived = Promise.withResolvers<void>(), released = Promise.withResolvers<void>();
    const hold: Hold = { arrived: arrived.promise, release: () => released.resolve(), stopped: false };
    this.holds.push({ match: typeof match === 'string' ? a => a.path.includes(match) : match, arrived: () => arrived.resolve(), released: released.promise, hold });
    return hold;
  }
  /* Past every hold: a request of somebody else, or of the test itself. */
  async raw(method: string, path: string, body?: unknown): Promise<Answer> {
    if (!this.program) return structuredClone(this.fake.request(method, path, body === undefined ? undefined : structuredClone(body)));
    return new Promise((resolve, reject) => {
      const child = execFile(this.program!, ['request', method, path], { maxBuffer: 1 << 26 }, (e, out, err) => (e ? reject(new Error(err || String(e))) : resolve(JSON.parse(out))));
      // The program may have answered and ended before it reads this.
      child.stdin!.on('error', () => {});
      child.stdin!.end(body === undefined ? '' : JSON.stringify(body));
    });
  }
  /* null: no answer came. */
  async request(a: Asked, onStop?: (stop: () => void) => void): Promise<Answer | null> {
    this.asked.push(a);
    const write = a.method === 'POST', lose = write ? this.lose : null;
    if (write) this.lose = null;
    if (lose === 'before') return null;
    const answer = this.instead?.(a) ?? await this.raw(a.method, a.path, a.body), at = this.holds.findIndex(h => h.match(a));
    if (at >= 0) {
      const [h] = this.holds.splice(at, 1);
      onStop?.(() => { h.hold.stopped = true; });
      h.arrived(); await h.released;
    }
    return lose ? null : answer;
  }
  /* Every document away, and nothing asked yet. */
  async reset() {
    for (;;) {
      const { found } = (await this.raw('GET', '/v1/find?limit=1000')).answer;
      if (!found.length) break;
      for (const r of found) await this.raw('POST', '/v1/hide', { ref: r.id });
    }
    Object.assign(this, { asked: [], lose: null, instead: null, holds: [], noteTags: [] });
  }
  async add(body: Fields): Promise<string> {
    const r = await this.raw('POST', '/v1/save', { id: crypto.randomUUID(), body });
    if (r.code !== 200) throw new Error(JSON.stringify(r));
    return r.answer.id;
  }
  /* What somebody else does to a document. */
  async set(ref: string, set: Fields) {
    const base = (await this.doc(ref)).base, r = await this.raw('POST', '/v1/save', { ref, base, set });
    if (r.code !== 200) throw new Error(JSON.stringify(r));
  }
  async doc(ref: string) { return (await this.raw('GET', `/v1/show/${encodeURIComponent(ref)}`)).answer; }
  async titled(title: string) { return (await this.raw('GET', '/v1/find?limit=1000&full=1')).answer.found.filter((r: Fields) => r.title === title); }
}

/* Stand in for the one primitive that runs a program: Edwin still builds the request, reads the reply and owns
   the cancellation. */
export function installProgram({ L, host }: { L: Core; host: object }, t: Transport) {
  Object.assign(host, { runProgram: true });
  L.D('%brain-spawn', 'PROGRAM ARGS INPUT TIMEOUT CANCEL', 'A second-brain program without a process.', async ([, args, input, , cancel]: unknown[]) => {
    const [what, method, path] = (L.arr(args) as unknown[]).map(String), exited = L.intern('exited');
    if (what !== 'request') return [exited, 2, '', 'unknown command', '', false];
    let stopped = false;
    const r = await t.request({ method, path, body: input === false ? undefined : JSON.parse(String(input)) },
      stop => { if (cancel !== false) L.apply(cancel, [() => { stopped = true; stop(); return false; }]); });
    if (stopped) return [L.intern('cancelled'), false, '', '', '', false];
    return r ? [exited, 0, JSON.stringify({ ...r, ...(t.noteTags.length ? { note_tags: t.noteTags } : {}) }), '', '', false] : [exited, 1, '', 'no answer from http://brain; it may have been saved all the same', '', false];
  });
}

/* The service on a port of its own, for edwind. KEY is the one it takes. */
export async function serveBrain(t: Transport, key: string) {
  const server = http.createServer((req, res) => {
    let s = '';
    req.setEncoding('utf8').on('data', d => { s += d; }).on('end', () => {
      const send = (code: number, answer: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(answer)); };
      if (req.headers.authorization !== `Bearer ${key}`) return send(401, { error: 'this key is not known' });
      void t.request({ method: req.method!, path: req.url!, body: s ? JSON.parse(s) : undefined }).then(r => (r ? send(r.code, r.answer) : req.socket.destroy()));
    });
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => { server.closeAllConnections(); server.close(); } };
}
