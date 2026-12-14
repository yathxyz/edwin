import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { test } from 'node:test';
import { Server, loadConfig, makeLog } from '../server/main.mts';
import { EditClient, makeDir } from './edit-client.mts';
import { freshFrame } from './frame-runtime.mts';
import type { Edwin } from './headless.mts';

function checkCollectionBound(t: import('node:test').TestContext, S: Server['L']['S']) {
  const name = (i: number) => 'cap-probe-' + String(i).padStart(4, '0');
  for (let i = 8200; i >= 0; --i) S.gdef(name(i), i);
  S.evalString(`(define-syntax ${name(8191)} (syntax-rules () ((_ x) x)))`);
  const doc = 'long documentation '.repeat(4000);
  S.gdoc.set(name(0), doc);
  const get = S.gdoc.get.bind(S.gdoc);
  const reads = t.mock.method(S.gdoc, 'get', (n: string) => {
    assert.ok(!n.startsWith('cap-probe-') || n <= name(8191), `report read omitted documentation: ${n}`);
    return get(n);
  });
  const text = S.evalString('(%apropos-text "^cap-probe-")') as string;
  reads.mock.restore();
  const [header, , ...rows] = text.trimEnd().split('\n');
  assert.equal(header, '8202 matches for "^cap-probe-"');
  assert.equal(rows.pop(), '…');
  assert.deepEqual(rows.map(row => row.split(' ')[0]), Array.from({ length: 8192 }, (_, i) => name(i)));
  assert.match(rows.at(-1)!, /variable/); // global precedes the same-named macro at the boundary
  assert.ok(!text.includes(doc));
  const all = S.arr(S.evalString('(apropos-internal "^cap-probe-")'));
  assert.equal(all.length, 8202);
  assert.equal(S.arr(all[0])[3], doc);
}

const prefix = 'zz-apropos-probe-', pattern = '^ZZ-APROPOS-PROBE-';
const longDoc = '\x1bReadable ' + 'x'.repeat(768);

function seed(S: Edwin) {
  let calls = 0;
  const trap = () => { ++calls; throw new Error('apropos must not read or call foreign code'); };
  S.evalString(`(define (${prefix}getter) "Replaced with a hostile getter" #f)
    (define ${prefix}twice 42)
    (define ${prefix}dynamic #f)
    (set! ${prefix}dynamic (lambda () #f))
    (set-interactive! '${prefix}dynamic "")
    (define ${prefix}documented "Attached docs" (lambda () #f))
    (define ${prefix}literal-doc (lambda () "Literal docs" #f))
    (define-syntax ${prefix}twice (syntax-rules () ((_ x) x)))`);
  Object.defineProperties(S.gref(prefix + 'getter'), { doc: { get: trap }, interactive: { get: trap }, where: { get: trap } });
  const proxy = new Proxy(() => false, {
    get: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap, apply: trap,
    set(target, key, v) { return Reflect.set(target, key, v); },
  });
  S.gdef(prefix + 'proxy', proxy);
  Object.defineProperty(S.gbox(prefix + 'magic'), 'value', { get: trap });
  S.gdef(prefix + 'coerce', 1);
  S.gdoc.set(prefix + 'coerce', { [Symbol.toPrimitive]: trap });
  for (let i = 35; i >= 0; --i) S.gdef(prefix + 'row-' + String(i).padStart(2, '0'), i);
  S.gdoc.set(prefix + 'row-35', longDoc + '\nNot part of the summary');
  S.gdef(prefix + '[', false);
  assert.throws(() => S.callProc(S.gref('%apropos-text'), [proxy]), /expected a string/);
  return () => assert.equal(calls, 0);
}

function replaceFormatterBindings(S: Edwin) {
  const names = ['string-format', 'vector-map', 'vector-ref', 'vector->list', 'string-join', 'string=?', '='];
  const saved = names.map(name => S.gref(name));
  S.evalString(`(define (apropos-sabotage . args) (error "mutable formatter ran"))
    (%install-apropos-layout apropos-sabotage)
    ${names.map(name => `(set! ${name} apropos-sabotage)`).join('\n')}`);
  return () => names.forEach((name, i) => S.gset(name, saved[i]));
}

function listing(text: string, local: boolean) {
  const [header, blank, ...lines] = text.trimEnd().split('\n');
  assert.equal(header, local ? `Apropos: ${pattern}` : `46 matches for ${JSON.stringify(pattern)}`);
  assert.equal(blank, '');
  const names = lines.map(line => line.split(/ +/, 1)[0]);
  assert.deepEqual(names, [...names].sort());
  assert.equal(names.length, local ? 45 : 46);
  assert.match(lines.at(-1)!, /twice +macro/);
  if (!local) assert.match(lines.at(-2)!, /twice +variable/);
  assert.match(text, /getter +function/);
  assert.match(text, /magic +variable/);
  assert.match(text, local ? /proxy +command/ : /proxy +function/);
  assert.match(text, /dynamic +command/);
  assert.match(text, /documented +function +(?:both +)?Attached docs/);
  assert.match(text, /literal-doc +function +(?:both +)?Literal docs/);
  assert.match(text, /row-35 +variable +(?:both +)?Readable x{100,}/);
  assert.doesNotMatch(text, /\x1b|x{257}|Not part of the summary/);
}

const probe = 'zz-apropos-box-';
async function checkProxyBox(S: Edwin, render: (pattern: string) => Promise<string>) {
  let calls = 0;
  const trap = () => { ++calls; throw new Error('apropos inspected a foreign box'); };
  S.globals.set(probe + 'proxy', new Proxy(S.gbox('zz-unrelated-box'), {
    get: trap, getOwnPropertyDescriptor: trap, getPrototypeOf: trap,
  }));
  assert.doesNotMatch(await render(`^${probe}proxy$`), /proxy +(variable|command|function)/);
  assert.equal(calls, 0);
}

async function checkAccessorBoxes(L: Edwin, render: (pattern: string) => Promise<string>) {
  const { S } = L;
  S.evalString(`(define (${probe}advised) "Advised docs" #f)
    (set-interactive! '${probe}advised "")
    (advice-add '${probe}advised ':before (lambda () #f))
    (define ${probe}local #f)
    (make-local-variable '${probe}local)
    (define ${probe}local "Local docs" (lambda () #f))
    (set-interactive! '${probe}local "")`);
  const pattern = `^${probe}(advised|initialized|local|unobserved|watched)$`, watched = probe + 'watched';
  const command = S.gref(probe + 'local');
  let current = command, reads = 0;
  S.gdef(watched, command);
  const publish = L.magic(watched, () => { ++reads; return current; }, (v: unknown) => {
    current = v ? S.gref(probe + 'advised') : false;
    if (v) publish(current);
  }, 'Watched variable');
  L.magic(probe + 'initialized', () => { ++reads; return command; }, null, undefined, command);
  const unobserved = probe + 'unobserved';
  L.magic(unobserved, () => { ++reads; return command; }, null, 'Unobserved variable');
  const text = await render(pattern);
  assert.match(text, /advised +command +(?:both +)?Advised docs/);
  assert.match(text, /initialized +command +(?:both +)?Local docs/);
  assert.match(text, /local +command +(?:both +)?Local docs/);
  assert.match(text, /unobserved +variable +(?:both +)?Unobserved variable/);
  assert.match(text, /watched +command +(?:both +)?Local docs/);
  S.evalString(`(define ${probe}advised "New advice docs" (lambda () #f))
    (set-interactive! '${probe}advised "")
    (set! ${probe}local #f)`);
  L.set(watched, false);
  const updated = await render(pattern);
  assert.match(updated, /advised +command +(?:both +)?New advice docs/);
  assert.match(updated, /local +variable/);
  assert.match(updated, /watched +variable +(?:both +)?Watched variable/);
  L.set(watched, true);
  assert.match(await render(pattern), /watched +command +(?:both +)?New advice docs/);
  Object.defineProperty(S.gbox(watched), 'value', { get() { ++reads; return current; } });
  assert.match(await render(pattern), /watched +variable/);
  assert.equal(reads, 0);
  assert.equal(L.get(unobserved), command);
  assert.match(await render(pattern), /unobserved +command +(?:both +)?Local docs/);
  assert.equal(reads, 1);
}

for (const mode of ['direct', 'gen'] as const) test(`standalone apropos uses safe multi-page facts (${mode})`, async t => {
  const { Ed, L, EdHost } = freshFrame(mode);
  Ed.boot({ host: EdHost });
  await Ed.whenIdle();
  const S = L.S, noCalls = seed(S), restore = replaceFormatterBindings(S);
  try {
    S.evalString(`(set-interactive! '${prefix}proxy "")`);
    listing(S.evalString(`(%apropos-text ${JSON.stringify(pattern)})`), true);
    assert.throws(() => S.evalString('(%apropos-text "[")'), /regular expression/i);
    noCalls();
  } finally { restore(); }
  const render = async (pat: string) => S.evalString(`(%apropos-text ${JSON.stringify(pat)})`);
  await t.test('foreign binding box', () => checkProxyBox(S, render));
  await t.test('accessor-backed command metadata', () => checkAccessorBoxes(L, render));
});

test('daemon apropos keeps the read-only rows and uses safe multi-page facts for text', async t => {
  const dir = makeDir(), server = new Server(loadConfig(dir.file), makeLog('error'));
  const f = new EditClient(dir.cfg.socket);
  t.after(async () => {
    if (f.sock) f.close();
    await server.stop();
    rmSync(dir.root, { recursive: true, force: true });
  });
  await server.start();
  await server.listen();
  await f.connect();
  assert.equal((await f.hello()).t, 'welcome');
  const S = server.L.S, noCalls = seed(S), restore = replaceFormatterBindings(S);
  try {
    const result = await f.form(`(%apropos-text ${JSON.stringify(pattern)})`);
    assert.equal(result.error, undefined);
    listing(JSON.parse(result.value), false);
    const rows = (await f.call('apropos-list', [pattern])).value;
    assert.equal(rows.find((row: { name: string }) => row.name === prefix + 'row-35').doc, longDoc);
    assert.deepEqual(rows.slice(-2).map((row: { kind: string }) => row.kind), ['variable', 'macro']);
    const literal = await f.form('(apropos-internal "[")');
    assert.equal(literal.error, undefined);
    assert.match(literal.value, /zz-apropos-probe-\[.*variable both/);
    noCalls();
  } finally { restore(); }
  const render = async (pat: string) => {
    const result = await f.form(`(%apropos-text ${JSON.stringify(pat)})`);
    assert.equal(result.error, undefined);
    return JSON.parse(result.value);
  };
  await t.test('foreign binding box', () => checkProxyBox(S, render));
  await t.test('accessor-backed command metadata', () => checkAccessorBoxes(server.L, render));
  await t.test('only the first 8192 sorted matches need docs; the structured search stays complete', t => checkCollectionBound(t, S));
});
