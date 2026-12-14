import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { test } from 'node:test';
import { Server, loadConfig, makeLog } from '../server/main.mts';
import { EditClient, makeDir } from './edit-client.mts';
import { freshFrame } from './frame-runtime.mts';
import type { Edwin } from './headless.mts';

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

for (const mode of ['direct', 'gen'] as const) test(`standalone apropos uses safe multi-page facts (${mode})`, async () => {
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
});
