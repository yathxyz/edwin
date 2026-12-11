import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { sharedFrames, until, mode } from './excerpt-list-shared-fixture.mts';
import { excerptFixture } from './excerpt-fixture.mts';
import { inStandalonePage } from './standalone.mts';

const input = ['prose', '~~~scheme {#part}', '(error "never execute")', '~~~',
  '  ~~~scheme {tangle=a.scm noweb=yes}', '  before', '  <<part>>', '  <<part>>', '  ~~~',
  '~~~scheme {tangle=a.scm}', 'after', '', '~~~', '~~~sh {tangle=b.sh}', 'echo done', '~~~', 'end'].join('\n');
const expected = 'before\n(error "never execute")\n(error "never execute")\n\nafter\n';

test('two served previews agree with explicit tangle; only a literal submits a source command', async t => {
  const { author, peer, dir, note, stop } = await sharedFrames({ ssh: true }); t.after(stop);
  const id = 't.md', pathA = join(dir.dirs.notes, 'a.scm'), pathB = join(dir.dirs.notes, 'b.sh');
  note(id, input);
  const a = await author.sync.open(id), b = await peer.sync.open(id);
  for (const frame of [author, peer]) for (const output of ['a.scm', 'b.sh']) await frame.sync.open(output, { create: true });
  author.show(a); peer.show(b);
  const view = author.L.call('babel-tangle-preview', ['a.scm']);
  const other = peer.L.call('babel-tangle-preview', ['b.sh']);
  assert.equal(view.text, expected); assert.equal(other.text, 'echo done\n');
  assert.equal(existsSync(pathA), false); assert.equal(existsSync(pathB), false);
  const originalDisk = readFileSync(join(dir.dirs.notes, id), 'utf8');
  author.show(view, expected.indexOf('never') + 1);
  const guards: unknown[] = [];
  let tangleRid: string | undefined, tangleResult: string | undefined;
  author.wire.outgoing = (m, send) => {
    if (m.t === 'guarded-edit') guards.push(m);
    if (m.t === 'call' && m.cmd === 'babel-tangle') tangleRid = m.rid;
    send();
  };
  author.wire.incoming = (m, deliver) => {
    if (m.t === 'result' && m.rid === tangleRid) tangleResult = m.error?.report ?? 'ok';
    deliver();
  };
  await author.key('X');
  assert.equal(a.text, input); assert.equal(guards.length, 0);
  await author.command('tangle-preview-go-to-origin');
  assert.ok(author.Ed.E.current === a); assert.equal(a.pt, input.indexOf('<<part>>'));
  author.show(view, 2);
  await author.key('X'); await until(() => b.sver === 1, 'literal edit reached peer');
  assert.equal(guards.length, 1); assert.equal(a.text, input.replace('  before', '  beXfore')); assert.equal(b.text, a.text);
  assert.equal(view.text, expected.replace('before', 'beXfore')); assert.equal(other.text, 'echo done\n');
  const run = async () => {
    tangleResult = undefined;
    author.show(a);
    author.Ed.feedKey('<cmd:babel-tangle>', true);
    await until(() => author.Ed.E.prompt || tangleResult, 'attached frame shows the export review');
    assert.ok(author.Ed.E.prompt, tangleResult);
    for (const p of [pathA, pathB]) assert.ok(author.Ed.E.prompt.includes(JSON.stringify(p)));
    await author.key('y');
    await until(() => tangleResult, 'approved export');
    assert.equal(tangleResult, 'ok');
    assert.equal(readFileSync(pathA, 'utf8'), view.text); assert.equal(readFileSync(pathB, 'utf8'), other.text);
  };
  await run();
  author.show(a); await author.command('undo'); await until(() => b.sver === 2, 'one source undo');
  assert.equal(b.text, input); assert.equal(view.text, expected);
  await run(); assert.equal(originalDisk, readFileSync(join(dir.dirs.notes, id), 'utf8'));
});

test('a remote delimiter deletion retires a preview before queued editing keys can reach prose', async t => {
  const { author, peer, oracle, note, stop } = await sharedFrames(); t.after(stop);
  const id = 'retired.md', source = 'head\n~~~sh {tangle=out.sh}\nabc\n~~~\n(prose)\n';
  note(id, source);
  const a = await author.sync.open(id), b = await peer.sync.open(id); author.show(a);
  await author.sync.open('out.sh', { create: true });
  const view = author.L.call('babel-tangle-preview', ['out.sh']); author.show(view, 1);
  const held = Promise.withResolvers<() => void>(); let guards = 0;
  author.wire.outgoing = (m, send) => {
    if (m.t === 'guarded-edit' && ++guards === 1) held.resolve(send); else send();
  };
  const typing = author.key('X'), release = await held.promise;
  author.Ed.feedKey('DEL'); author.Ed.feedKey('Y');
  const start = source.indexOf('~~~'), end = source.indexOf('abc');
  peer.show(b); peer.Ed.applyOps(b, [[start, source.slice(start, end), '']]);
  await until(() => a.sver === 1, 'in-flight command lost its opener');
  release(); await typing;
  assert.match(view.text, /unavailable/i);
  const kept = source.slice(0, start) + source.slice(end);
  assert.equal(guards, 1); assert.equal((await oracle.open(id)).text, kept);
  assert.equal(a.text, kept); assert.equal(b.text, kept);
});

test('the page displays planner output; editing its literal changes the note', { skip: !process.env.CHROMIUM }, async t => {
  const value = await inStandalonePage(t, `
    win.Scheme.setMode(${JSON.stringify(mode)});
    const { L } = win, b = Ed.getBufferCreate('example.md'); Ed.setWindowBuffer(b);
    L.call('markdown-mode', []); b.text = ${JSON.stringify(input)};
    const view = L.call('babel-tangle-preview', ['a.scm']); L.call('evil-emacs-state', []);
    view.pt = 2; Ed.feedKey('Z'); await Ed.whenIdle(); Ed.render();
    const rows = [...Ed.E.sel.view.querySelectorAll('.ln')].map(row => [...row.children].filter(span => span.dataset.len !== '0').map(span => span.textContent).join(''));
    return JSON.stringify([rows, b.text]);`);
  const [rows, text] = JSON.parse(value);
  assert.deepEqual(rows.slice(0, 5), expected.replace('before', 'beZfore').trimEnd().split('\n'));
  assert.equal(text, input.replace('  before', '  beZfore'));
});

test('live preview typing over 100 tangle blocks preserves the note and output', async t => {
  const { ed, Ed, E, L } = await excerptFixture();
  const b = Ed.getBufferCreate('cost.md'); Ed.setWindowBuffer(b); L.call('markdown-mode', []);
  const source = Array.from({ length: 100 }, (_, i) => `paragraph ${i}\n~~~js {tangle=out.js}\nconst row${i} = 1;\n~~~`).join('\n');
  b.text = source;
  const view = L.call('babel-tangle-preview', ['out.js']); L.call('evil-emacs-state', []);
  view.pt = view.text.indexOf('row50'); const times: number[] = [];
  for (let i = 0; i < 12; i++) { const start = performance.now(); await ed.type('z'); times.push(performance.now() - start); }
  assert.equal(E.current, view); assert.equal(b.text, source.replace('row50', 'z'.repeat(12) + 'row50'));
  assert.ok(view.text.includes('const ' + 'z'.repeat(12) + 'row50 = 1;'));
  times.sort((a,b) => a-b); t.diagnostic(`${mode}: 100 blocks, 12 individual keys; median ${times[6].toFixed(2)} ms, max ${times.at(-1)!.toFixed(2)} ms`);
});
