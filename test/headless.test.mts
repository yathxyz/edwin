// Edwin's editing core with no browser: `node --test test/`.
// One Edwin per process (it keeps its state in globals), so the cases run in order on fresh buffers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startEdwin } from './headless.mts';
import type { Edwin } from './headless.mts';

type Globals = typeof globalThis & { EvilCore: Edwin; EdPool: Edwin };
declare const document: unknown, window: unknown;

const ed = await startEdwin();
let n = 0;
async function fresh(ext = 'txt') { await ed.type(`:e t${++n}.${ext}\n`); assert.equal(ed.text(), ''); }

test('boots into an empty Markdown *scratch* in Normal state with the shipped config loaded', async t => {
  const b = ed.E.current;
  assert.equal(b.name, '*scratch*');
  assert.equal(b.mode, 'markdown-mode');
  assert.equal(b.text, '');
  assert.equal((globalThis as Globals).EvilCore.stateOf(b), 'normal');
  for (const name of ['emacs.scm', 'evil.scm', 'init.scm']) assert.ok(ed.Ed.getBuffer(name), name);
  for (const c of ['markdown-todo-cycle', 'second-brain-task-schedule', 'second-brain-agenda', 'second-brain-task-add', 'dailies-goto-today', 'second-brain-node-find', 'markdown-cycle'])
    assert.ok(ed.L.isCommand(ed.L.intern(c)), c);

  t.after(() => { b.text = ''; b.pt = 0; ed.Ed.clearUndo(b); ed.Ed.markSaved(b); });
  b.text = '# Task\nbody\n# Next\n'; b.pt = 0;
  assert.equal(ed.eval('(markdown-face-at 3)').name, 'markdown-heading-1');
  await ed.keys('C-c C-t');
  assert.equal(b.text, '# TODO Task\nbody\n# Next\n');
  await ed.type('zc');
  assert.deepEqual(ed.Ed.getBufferFolds(b), [bodyFold(b.text, 'body')]);
});

test('user init configures only an untouched startup scratch', async t => {
  const configDir = mkdtempSync(join(tmpdir(), 'edwin-scratch-'));
  t.after(() => rmSync(configDir, { recursive: true, force: true }));
  const message = ';; Write Scheme here.\n';
  // A fresh process for each startup, including the deferred path used by the desktop.
  for (const [phase, label] of [
    ['boot', 'init sets the Scheme mode and message without loading Markdown'],
    ['deferred', 'deferred init sets the Scheme mode and accepts #f for no message'],
    ['reset', 'clearing the modified flag does not make scratch untouched'],
    ['undo', 'undoing back to empty does not make scratch untouched'],
  ] as const) await t.test(label, () => {
    const initialMessage = phase === 'deferred' ? '#f' : JSON.stringify(message);
    writeFileSync(join(configDir, 'init.scm'), `(set! initial-major-mode 'scheme-interaction-mode)\n(set! initial-scratch-message ${initialMessage})\n`);
    const run = spawnSync(process.execPath, [...process.execArgv, '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { createHost, loadEdwin } from ${JSON.stringify(new URL('./headless.mts', import.meta.url).href)};
      const [configDir, phase, message] = process.argv.slice(1);
      const host = createHost({ configDir, workers: false }), Ed = loadEdwin(host);
      const { L } = globalThis;
      Ed.boot({ host, deferUserInit: phase !== 'boot' });
      await Ed.whenIdle();
      const b = Ed.getBuffer('*scratch*');
      assert.equal(Ed.E.current, b);
      const edited = phase === 'reset' || phase === 'undo';
      if (edited) {
        for (const key of ['i', 'x', 'ESC']) Ed.feedKey(key);
        await Ed.whenIdle();
        assert.equal(b.text, 'x');
        assert.equal(b.modified, true);
        if (phase === 'reset') L.evalText('(set-buffer-modified-p #f)');
        else { Ed.feedKey('u'); await Ed.whenIdle(); }
        assert.equal(b.modified, false);
        assert.equal(b.text, phase === 'reset' ? 'x' : '');
      }
      if (phase !== 'boot') assert.equal(Ed.loadUserInit(), null);
      assert.equal(b.mode, edited ? 'markdown-mode' : 'scheme-interaction-mode');
      assert.equal(b.text, edited ? (phase === 'reset' ? 'x' : '') : message);
      if (phase === 'boot') assert.equal(L.evalText("(featurep 'markdown)"), false);
    `, configDir, phase, phase === 'deferred' ? '' : message], { encoding: 'utf8', timeout: 10000 });
    assert.ifError(run.error);
    assert.equal(run.status, 0, run.stderr);
  });
});

test('ordinary headless commands use the direct evaluator and its watchdog', async () => {
  const { L, Ed } = ed, S = L.S, owner = S.threadState;
  assert.equal(S.mode, 'direct');
  L.D('test-headless-owner?', '', '', () => S.threadState === owner);
  ed.eval(`(define-command (test-direct-command) (test-headless-owner?))
           (define-command (test-direct-runaway) (let loop () (loop)))`);
  assert.equal(L.get('test-direct-command').gbody, undefined);
  assert.equal(await Ed.callInteractively(L.intern('test-direct-command')), true);
  const limit = S.watchdog.limitMs;
  S.watchdog.limitMs = 0;
  try { await assert.rejects(Ed.callInteractively(L.intern('test-direct-runaway')), { kind: 'scheme-interrupt' }); }
  finally { S.watchdog.limitMs = limit; S.watchdog.reset(); }
});

test('isearch finds full literals on either side of the near-search boundary', async t => {
  await fresh();
  const b = ed.E.current;
  b.text = 'x'.repeat(4096) + '.ÀÀ.' + 'x'.repeat(4096);
  ed.eval('(evil-emacs-state)');
  for (const [key, dir] of [['C-s', 1], ['C-r', -1]] as const) {
    for (const needle of ['.àà.', '.ÀÀ.']) for (const distance of [2047, 2048]) {
      await t.test(`${key} ${needle} at distance ${distance}`, async () => {
        ed.Ed.editText(b, b.rope.length, 0, 'x');
        b.pt = 4096 - dir * distance;
        // Repeat a complete previous search: earlier prefixes must not move the start of this probe.
        ed.eval(`(search-history ${JSON.stringify(needle)})`);
        await ed.keys(`${key} ${key}`);
        try {
          assert.deepEqual(ed.E.isearch.match, [4096, 4100]);
          assert.equal(b.pt, dir > 0 ? 4100 : 4096);
          if (distance === 2047) assert.equal(b.rope.flat, null, 'near hit did not join the rope');
        } finally { await ed.keys('RET'); }
      });
    }
  }
  ed.eval('(evil-normal-state)');
});

test('isearch preserves flat-string start semantics for non-index points', async t => {
  await fresh();
  const b = ed.E.current;
  for (const [dir, start, key, point] of [
    ['forward', 0.5, 'a', 1],       // RegExp.lastIndex truncates a fractional point.
    ['forward', -1, 'a', 1],        // Negative lastIndex starts the scanner at zero.
    ['backward', 2060.5, 'a', 20],  // The local probe would start on a fractional boundary.
    ['forward', 2 ** 32, 'A', 2 ** 32], // A rope's int32 offset must not wrap back to zero.
  ] as const) await t.test(`${dir} from ${start}`, async () => {
    b.text = 'A' + '.'.repeat(19) + 'A' + '.'.repeat(2100);
    ed.Ed.editText(b, 1, 1, '-'); // Search an edited revision, not its flat snapshot.
    b.pt = start;
    for (const k of [`<cmd:isearch-${dir}>`, key, 'RET']) ed.Ed.feedKey(k);
    await ed.Ed.whenIdle();
    assert.equal(b.pt, point);
    assert.doesNotMatch(ed.E.echo, /Internal error/);
  });
  await t.test('backward from a fraction beyond the last 64 Ki window', async () => {
    b.text = 'x'.repeat(69999) + 'A';
    ed.Ed.editText(b, 0, 1, 'y');
    b.pt = 70000.5;
    ed.Ed.feedKey('<cmd:isearch-backward>'); await ed.keys('a');
    try {
      // The flat scanner slices at the integer offset but adds its fractional window origin back.
      assert.deepEqual(ed.E.isearch.match, [69999.5, 70000.5]);
      assert.equal(b.pt, 69999.5);
    } finally { await ed.keys('RET'); }
  });
});

test('Insert, Normal, operators, undo and redo', async () => {
  await fresh();
  await ed.type('ihello world foo'); await ed.keys('ESC');
  assert.equal(ed.text(), 'hello world foo');
  assert.equal((globalThis as Globals).EvilCore.stateOf(ed.E.current), 'normal');
  await ed.type('0wdw'); assert.equal(ed.text(), 'hello foo');
  await ed.type('u'); assert.equal(ed.text(), 'hello world foo');
  await ed.keys('C-r'); assert.equal(ed.text(), 'hello foo');
  await ed.type('u');
  await ed.type('ciwthere'); await ed.keys('ESC');
  assert.equal(ed.text(), 'hello there foo');
});

test('forward word motion inside a fold at EOF stays on the last visible line', async () => {
  await fresh();
  const b = ed.E.current, fold = { s: 4, e: 12 };
  b.text = 'head\none two\n'; b.pt = 5;
  ed.Ed.setBufferFolds(b, [fold]);
  await ed.type('w');
  assert.equal(b.pt, 3, 'no real line follows the fold: land on the last character of its header');
  assert.deepEqual(ed.Ed.getBufferFolds(b), [fold]);
});

for (const mixed of [false, true]) {
  test(`w in a native Markdown EOF fold still reaches EOF ${mixed ? 'alongside an owner fold' : 'without owner ranges'}`, async () => {
    await fresh('md');
    const b = ed.E.current, prefix = mixed ? 'call\nout\n' : '';
    b.text = prefix + '# H\none two\n\n'; b.pt = prefix.length;
    const owner = mixed ? [{ s: 4, e: 8 }] : [];
    if (mixed) ed.Ed.setBufferFolds(b, owner);
    await ed.type('zc');
    const closed = [...owner, { s: prefix.length + 3, e: b.text.length - 1 }];
    assert.deepEqual(ed.Ed.getBufferFolds(b), closed);
    b.pt = b.text.indexOf('one') + 1;
    await ed.type('w');
    assert.equal(b.pt, b.text.length);
    assert.deepEqual(ed.Ed.getBufferFolds(b), closed);
  });
}

test('backward word motion into a closed Markdown subtree lands on the last character of its headline', async () => {
  await fresh('md');
  const b = ed.E.current;
  b.text = '# Heading\nhidden words\n# End\n'; b.pt = 0;
  await ed.type('zc');
  b.pt = b.text.indexOf('# End');
  await ed.type('b');
  assert.equal(b.pt, b.text.indexOf('\n') - 1);
  assert.deepEqual(ed.Ed.getBufferFolds(b), [bodyFold(b.text, 'hidden words')]);
});

test('forward-char from the last hidden newline of an owner fold avoids only the phantom row', async () => {
  await fresh();
  const b = ed.E.current, fold = { s: 4, e: 12 };
  await ed.keys('C-z'); // In Emacs state, C-f is forward-char; Evil does not clamp point off EOF.
  try {
    b.text = 'head\none two\n'; b.pt = fold.e;
    await ed.keys('C-f');
    assert.equal(b.pt, 13, 'without a fold, forward-char reaches EOF');
    for (const tail of ['next', '']) {
      b.text = 'head\none two\n' + tail; b.pt = fold.e;
      ed.Ed.setBufferFolds(b, [fold]);
      assert.equal(b.pt, 12);
      await ed.keys('C-f');
      assert.equal(b.pt, tail ? fold.e + 1 : 3);
      assert.deepEqual(ed.Ed.getBufferFolds(b), [fold]);
    }
  } finally { await ed.keys('C-z'); }
});

test('shipped j from the last hidden logical line reaches the next visible line at the same column', async () => {
  await fresh();
  const b = ed.E.current;
  b.text = 'head\nfirst hidden\nlast hidden\nvisible next\n';
  const fold = { s: 4, e: b.text.indexOf('\nvisible') };
  b.pt = b.text.indexOf('last hidden') + 2;
  ed.Ed.setBufferFolds(b, [fold]);
  await ed.type('j');
  assert.equal(b.pt, b.text.indexOf('visible') + 2);
  assert.deepEqual(ed.Ed.getBufferFolds(b), [fold]);
});

test('lines, counts, the dot command and a macro', async () => {
  await fresh();
  await ed.type('ione'); await ed.keys('ESC');
  await ed.type('yy2p'); assert.equal(ed.text(), 'one\none\none');
  await ed.type('ggA!'); await ed.keys('ESC');
  await ed.type('j.j.'); assert.equal(ed.text(), 'one!\none!\none!');
  await ed.type('ggqaI- '); await ed.keys('ESC'); await ed.type('jq2@a');
  assert.equal(ed.text(), '- one!\n- one!\n- one!');
});

test('ex commands: substitute, global and sort', async () => {
  await fresh();
  await ed.type('ipear\napple\nfig'); await ed.keys('ESC');
  await ed.type(':%s/p/P/g\n'); assert.equal(ed.text(), 'Pear\naPPle\nfig');
  await ed.type(':sort\n'); assert.equal(ed.text(), 'Pear\naPPle\nfig');
  await ed.type(':%s/^/x/\n:sort!\n'); assert.equal(ed.text(), 'xfig\nxaPPle\nxPear');
  await ed.type(':g/fig/d\n'); assert.ok(!ed.text().includes('fig'));
});

test('ranged substitute commits only on its original revision after a worker wait', async t => {
  const { EdPool: pool, EvilCore: evil } = globalThis as Globals;
  assert.equal(pool.ok, true);
  const original = 'hit header\nhit ' + 'x'.repeat(1 << 20) + '\nhit last\nhit after\n', prefix = 'hit inserted\n';
  const cases = [
    ['success', 'shifted'], ['success', 'restored'], ['thread-died', 'shifted'],
    ['no-worker', 'shifted'], ['success', 'unchanged'], ['no-worker', 'unchanged'],
  ] as const;
  for (const [outcome, change] of cases) await t.test(`${outcome}, ${change}`, async st => {
    await fresh();
    const b = ed.E.current, entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    b.text = original;
    const run = pool.run;
    st.mock.method(pool, 'run', (name: string, args: { text: string }, opts: unknown) => {
      if (name !== 'search-matches') return run(name, args, opts);
      entered.resolve();
      return release.promise.then(() => {
        if (outcome !== 'success') throw new ed.L.SchemeError(outcome, outcome, []);
        const rows = [...args.text.matchAll(/hit/g)].map(m => [m.index, m.index + 3, ['hit']]);
        return { at: args.text.length + 1, rows };
      });
    });
    const command: Promise<void> = evil.exExecute('2,3s/h.t/new/');
    try {
      await entered.promise;
      if (change !== 'unchanged') ed.Ed.editText(b, 0, 0, prefix);
      if (change === 'restored') ed.Ed.editText(b, 0, prefix.length, '');
      release.resolve();
      if (change !== 'unchanged') {
        await assert.rejects(command, /Search target changed/);
        assert.equal(b.text, change === 'shifted' ? prefix + original : original);
      } else if (outcome === 'success') {
        await command;
        assert.equal(b.text, original.replace('hit x', 'new x').replace('hit last', 'new last'));
      } else {
        await assert.rejects(command, { kind: 'no-worker' });
        assert.equal(b.text, original, 'an unavailable worker does not retry an arbitrary regexp on the UI thread');
      }
    } finally {
      release.resolve();
      await command.catch(() => {});
    }
  });
});

test('a review in a narrow frame shows invisible characters, pages to its last line and passes only on yes', { timeout: 5000 }, async () => {
  const truncation = ed.L.get('truncate-lines');
  const text = `long review \u2060\u202e\u200b${'x'.repeat(520)}\nTAIL`;
  let rendered: Edwin;
  const frame = ed.Ed.makeFrame(null, { backend: { size: () => ({ cols: 44, rows: 8 }), draw: (m: Edwin) => { rendered = m; } } });
  const told: Edwin[] = [];
  ed.Ed.hooks.localAi = { call: async () => ({ value: true }), tell: (message: Edwin) => { told.push(message); } };
  try {
    ed.L.set('truncate-lines', true);
    const b = ed.E.current, point = b.pt = 0;
    ed.eval("(define-command (read-tool-question) (interactive) (%ai-review-tool (%ai-asks))) (set-command-cooperative! 'read-tool-question)");
    for (const answer of ['no', 'y', 'yes']) {
      const ticket = ed.eval(`(ai-send '(((role . user) (text . "x"))) '() '() (lambda (event) #f))`);
      ed.Ed.ai.onEvent({ ticket, kind: 'ask', id: answer, name: 'keep', preview: text });
      ed.Ed.feedKey('<cmd:read-tool-question>');
      for (let i = 0; i < 1000 && !ed.E.mini; i++) await new Promise(resolve => setImmediate(resolve));
      assert.match(ed.E.mini?.prompt, /^Run this tool\? /);
      ed.Ed.render();
      assert.ok(rendered.windows.some((w: Edwin) => w.buffer === '*AI Tool Review*'));
      const view = frame.preview;
      assert.ok(view.previewOnly);
      assert.equal(view.buffer.readOnly, true);
      assert.equal(ed.E.buffers.includes(view.buffer), false);
      assert.doesNotMatch(view.buffer.text, /[\u2060\u202e\u200b]/);
      assert.ok(view.buffer.text.replaceAll('\n', '').includes('\\u2060\\u202e\\u200b'));
      const tail = () => rendered.lines.some((line: Edwin[]) => line.map(s => s.text).join('').includes('TAIL'));
      assert.equal(tail(), false);
      for (let i = 0; i < 30 && !tail(); i++) { await ed.keys('C-v'); ed.Ed.render(); }
      assert.ok(tail(), 'the long logical line can be paged through without clipping the suffix');
      await ed.type(answer + '\n');
      await ed.Ed.whenIdle();
      assert.deepEqual(told.pop(), { t: 'ai-answer', ticket, id: answer, answer: answer === 'yes' ? 'yes' : 'no' });
      ed.eval(`(ai-cancel ${ticket})`);
      assert.deepEqual(told.pop(), { t: 'ai-cancel', ticket });
      assert.equal(frame.preview ?? null, null, 'an answered review closes its window');
      assert.equal(b.pt, point);
    }
  } finally {
    if (ed.E.mini) await ed.keys('C-g');
    delete ed.Ed.hooks.localAi;
    frame.destroy();
    ed.L.set('truncate-lines', truncation);
  }
});

test('a page without an editor owner has no AI commands and takes no backend', () => {
  for (const name of ['ai-chat', 'ai-chat-menu', 'microagent']) assert.equal(ed.L.isCommand(ed.L.intern(name)), false, name);
  assert.equal(ed.eval('(ai-backends)'), ed.L.NIL);
  assert.throws(() => ed.eval(`(ai-make-backend "page" 'openai-chat :url "http://127.0.0.1/v1" :models '("m"))`),
    e => /no editor for AI in this view/.test(ed.Ed.errorText(e)));
});

// A one-line body followed by another heading: both endpoints are newline offsets.
function bodyFold(text: string, body: string) {
  const s = text.indexOf(`\n${body}\n`);
  assert.notEqual(s, -1, body);
  return { s, e: s + body.length + 1 };
}

test(':%s shifts unchanged Markdown folds, opens changed ones, and does not retain owner ranges', async () => {
  for (const mixed of [false, true]) {
    await fresh('md');
    const b = ed.E.current;
    b.text = 'hit\n# Keep\nunchanged\n# Open\nhit again\n# Source\nowned\n# End\n';
    const owner = mixed ? [bodyFold(b.text, 'owned')] : [];
    if (mixed) ed.Ed.setBufferFolds(b, owner);
    for (const h of ['# Keep', '# Open']) { b.pt = b.text.indexOf(h); await ed.type('zc'); }
    assert.deepEqual(ed.Ed.getBufferFolds(b), [bodyFold(b.text, 'unchanged'), bodyFold(b.text, 'hit again'), ...owner]);
    await ed.type(':%s/hit/longer/\n');
    assert.equal(b.text, 'longer\n# Keep\nunchanged\n# Open\nlonger again\n# Source\nowned\n# End\n');
    assert.deepEqual(ed.Ed.getBufferFolds(b), [bodyFold(b.text, 'unchanged')]);
  }
});

for (const [command, expected] of [
  ['markdown-promote-subtree', '# Parent\n# Target\n## Keep\nkept\n## Source\nowned\n## Peer\npeer\n# End\n'],
  ['markdown-move-subtree-down', '# Parent\n## Peer\npeer\n## Target\n### Keep\nkept\n### Source\nowned\n# End\n'],
]) {
  test(`${command} keeps the native folds attached to their headings and discards owner ranges`, async () => {
    for (const mixed of [false, true]) {
      await fresh('md');
      const b = ed.E.current;
      b.text = '# Parent\n## Target\n### Keep\nkept\n### Source\nowned\n## Peer\npeer\n# End\n';
      const owner = mixed ? [bodyFold(b.text, 'owned')] : [];
      if (mixed) ed.Ed.setBufferFolds(b, owner);
      for (const h of ['### Keep', '## Peer']) { b.pt = b.text.indexOf(h); await ed.type('zc'); }
      assert.deepEqual(ed.Ed.getBufferFolds(b), [bodyFold(b.text, 'kept'), ...owner, bodyFold(b.text, 'peer')]);
      b.pt = b.text.indexOf('## Target');
      ed.eval(`(${command})`);
      assert.equal(b.text, expected);
      const native = ['kept', 'peer'].map(body => bodyFold(b.text, body));
      assert.deepEqual(ed.Ed.getBufferFolds(b), native.sort((a, z) => a.s - z.s));
    }
  });
}

test('a malformed name in evil-ex-commands leaves the other ex commands working', async () => {
  await fresh();
  await ed.type('ib\na'); await ed.keys('ESC');
  ed.eval('(set! evil-ex-commands (cons (cons "bad[name" \'ignore) evil-ex-commands))');
  try { await ed.type(':sort\n'); assert.equal(ed.text(), 'a\nb'); }
  finally { ed.eval('(set! evil-ex-commands (cdr evil-ex-commands))'); }
});

test(':bn visits every buffer when some have a shared buffer\'s string id', async () => {
  const names = ['bn1.txt', 'bn2.txt', 'bn3.txt', 'bn4.txt'];
  for (const f of names) await ed.type(`:e ${f}\n`);
  for (const f of ['bn2.txt', 'bn3.txt']) ed.Ed.getBuffer(f).id = 'srv/' + f;
  const seen = new Set<string>(), all = ed.E.buffers.filter((b: Edwin) => !b.name.startsWith(' ') && !/^\*(Messages|Help|Registers|Marks|Buffer List)\*$/.test(b.name)).length;
  for (let i = 0; i < all; i++) { await ed.type(':bn\n'); seen.add(ed.E.win.name); }
  assert.equal(seen.size, all);
  for (const f of names) assert.ok(seen.has(f), f);
});

test('visual mode and text objects', async () => {
  await fresh();
  await ed.type('i(alpha beta) gamma'); await ed.keys('ESC');
  await ed.type('0lvi(d'); assert.equal(ed.text(), '() gamma');
  await ed.type('$viwU'); assert.equal(ed.text(), '() GAMMA');
});

test('every edit lands in the delta log that edwind will send', async () => {
  await fresh();
  const b = ed.E.current, v0 = b.ver;
  await ed.type('iab'); await ed.keys('ESC'); await ed.type('x');
  const log = b.log.filter((e: Edwin) => e.v > v0);
  assert.ok(log.length >= 2);
  // Replaying the log on the empty text gives the buffer's text.
  let t = '';
  for (const e of log) { assert.equal(t.slice(e.pos, e.pos + e.del.length), e.del); t = t.slice(0, e.pos) + e.ins + t.slice(e.pos + e.del.length); }
  assert.equal(t, ed.text());
});

test('the owner replaces a read-only buffer’s folds in UTF-16 offsets without editing or selecting it', async () => {
  await fresh();
  const { Ed, E } = ed, b = E.current;
  b.text = 'tool 🧠\nfirst\nthought\ndetails 💡\nlast';
  await ed.type('GA!'); await ed.keys('ESC');
  await ed.type('A?'); await ed.keys('ESC'); await ed.type('u');
  await ed.type(':w\n');
  assert.equal(b.modified, false);
  const history = (globalThis as Globals & { EdHistory: Edwin }).EdHistory;
  const node = history.nodes(b).find((n: Edwin) => n.id === history.current(b));
  assert.ok(node.parent && node.preferred);
  await fresh(); // The host can fold a transcript while the user edits another buffer.
  const current = E.current, win = E.sel;
  b.readOnly = true; b.pt = 10; b.mark = 26; b.markActive = true;
  const state = () => structuredClone({ text: b.text, ver: b.ver, log: b.log, history: history.nodes(b), node: history.current(b),
    modified: b.modified, readOnly: b.readOnly, pt: b.pt, mark: b.mark, active: b.markActive });
  const before = state(), first = { s: 7, e: 13 }, second = { s: 21, e: 32 };
  const ranges = [{ ...first }, { ...second }];
  Ed.setBufferFolds(b, ranges);
  ranges[0].s = -1; ranges.pop();
  const view = Ed.getBufferFolds(b);
  assert.deepEqual(view, [first, second]);
  view[1].e = -1; view.shift();
  assert.deepEqual(Ed.getBufferFolds(b), [first, second]);
  assert.deepEqual(state(), before, 'point and the active mark remain inside the hidden lines');
  Ed.setBufferFolds(b, [second]);
  assert.deepEqual(Ed.getBufferFolds(b), [second]);
  Ed.setBufferFolds(b, []);
  assert.deepEqual(Ed.getBufferFolds(b), []);
  assert.deepEqual(state(), before);
  assert.equal(E.current, current); assert.equal(E.sel, win);
});

test('invalid fold lists are refused as a whole, not sorted, clipped or rounded to line boundaries', async () => {
  await fresh();
  const { Ed } = ed, b = ed.E.current;
  b.text = 'a\nb\nc\nd\ne\nf\ntail';
  const keep = { s: 9, e: 11 }, a = { s: 1, e: 5 }, z = { s: 7, e: 9 };
  Ed.setBufferFolds(b, [keep]);
  for (const bad of [
    null, [null], [{}], [z, a], [a, a], [a, { s: 3, e: 7 }], [a, { s: 5, e: 7 }],
    [{ s: -1, e: 3 }], [{ s: 3, e: 3 }], [{ s: 5, e: 3 }], [{ s: 1.5, e: 3 }],
    [{ s: 0, e: 3 }], [{ s: 1, e: 4 }], [{ s: 9, e: b.text.length }], [{ s: 9, e: b.text.length + 1 }],
    [a, { s: 7, e: NaN }], [a, { s: '7', e: 9 }],
  ]) {
    assert.throws(() => Ed.setBufferFolds(b, bad), JSON.stringify(bad));
    assert.deepEqual(Ed.getBufferFolds(b), [keep]);
  }
});

test('a nonnumeric fold array length cannot replace the current folds', async () => {
  await fresh();
  const { Ed } = ed, b = ed.E.current;
  b.text = 'a\nb\nc\n';
  const keep = [{ s: 1, e: 3 }];
  Ed.setBufferFolds(b, keep);
  const bad = new Proxy([], { get: (target, k) => k === 'length' ? '0' : Reflect.get(target, k) });
  for (const input of [{ length: '0' }, bad]) {
    assert.throws(() => Ed.setBufferFolds(b, input));
    assert.deepEqual(Ed.getBufferFolds(b), keep);
  }
});

test('a fold input that shrinks during the call cannot publish a partial list', async () => {
  await fresh();
  const { Ed } = ed, b = ed.E.current;
  b.text = 'a\nb\nc\nd\n';
  const keep = [{ s: 5, e: 7 }];
  Ed.setBufferFolds(b, keep);
  const input = [{ get s() { input.pop(); return 1; }, e: 3 }, { s: 5, e: 7 }];
  assert.throws(() => Ed.setBufferFolds(b, input));
  assert.deepEqual(Ed.getBufferFolds(b), keep);
});

test('fold offsets are validated after all caller-owned properties have been read', async () => {
  await fresh();
  const { Ed } = ed, b = ed.E.current;
  b.text = 'a\nb\nc\nd\n';
  const input = [{ s: 1, e: 3 }, { get s() { b.text = 'abc\ne\nf\n'; return 5; }, e: 7 }];
  assert.throws(() => Ed.setBufferFolds(b, input));
  assert.deepEqual(Ed.getBufferFolds(b), []);
});

test('za toggles exact owner ranges without an outline; clear and edits forget even open ranges', async () => {
  await fresh();
  const { Ed } = ed, b = ed.E.current;
  ed.eval('(fundamental-mode)');
  b.text = 'call\noutput\nthought\nresult\nafter';
  const call = { s: 4, e: 11 }, thought = { s: 19, e: 26 };
  b.pt = 2;
  Ed.setBufferFolds(b, [call, thought]);
  await ed.type('za'); assert.deepEqual(Ed.getBufferFolds(b), [thought]);
  await ed.type('za'); assert.deepEqual(Ed.getBufferFolds(b), [call, thought]);
  Ed.setBufferFolds(b, []);
  await ed.type('za'); assert.deepEqual(Ed.getBufferFolds(b), [], 'no old definition to close');

  Ed.setBufferFolds(b, [call, thought]);
  await ed.type('za'); // One open definition and one closed fold when the remote edit arrives.
  Ed.applyOps(b, [[b.text.length, '', '!']], 'remote');
  assert.deepEqual(Ed.getBufferFolds(b), [], 'an edit even outside the ranges drops the closed fold');
  await ed.type('za'); assert.deepEqual(Ed.getBufferFolds(b), [], 'it drops the open definition too');
  Ed.setBufferFolds(b, [call]);
  b.text = 'new transcript';
  assert.deepEqual(Ed.getBufferFolds(b), []);
});

test("another writer's edit leaves Normal state's cursor on a character; Insert's and Visual's stay", async () => {
  await fresh();
  const { Ed } = ed, b = ed.E.current;
  const remote = async (text: string, pt: number, keys: string, op: [number, string, string]) => {
    await ed.keys('ESC ESC'); b.text = text; b.pt = pt; if (keys) await ed.keys(keys);
    Ed.applyOps(b, [op], 'remote'); return b.pt;
  };
  assert.equal(await remote('one\ntwo\n', 2, '', [2, 'e', '']), 1, 'the last character of the line went');
  assert.equal(await remote('one\ntwo\n', 0, '', [0, 'one', '']), 0, 'an empty line');
  assert.equal(await remote('one\ntwo\n', 6, '', [4, 'two\n', '']), 0, 'the last line went');
  assert.equal(await remote('one\ntwo\n', 2, 'a', [0, '', 'x']), 4, 'behind the line in Insert');
  assert.equal(await remote('one\ntwo\n', 1, 'v $', [0, '', 'x']), 4, 'on the newline in Visual');
  await ed.keys('ESC');
});

test('Scheme: define a command, bind it, run it from a key', async () => {
  await fresh();
  await ed.type('ione two'); await ed.keys('ESC');
  await ed.type(':(define-command (shout-all) (interactive) (upcase-region (point-min) (point-max)))\n');
  await ed.type(':(evil-define-key \'normal \'global "g S" \'shout-all)\n');
  await ed.type('gS'); assert.equal(ed.text(), 'ONE TWO');
});

test('M-x eval-buffer and the Scheme evaluation key evaluate the buffer once', async () => {
  await fresh('scm');
  ed.E.current.text = '(set! cursor-eval-runs (+ cursor-eval-runs 1))\n;; second cursor\n';
  ed.eval('(define cursor-eval-runs 0) (evil-emacs-state) (goto-char 1) (add-cursor (point-max))');
  try {
    await ed.keys('M-x'); await ed.type('eval-buffer\n');
    assert.equal(ed.eval('cursor-eval-runs'), 1);
    await ed.keys('C-c C-b');
    assert.equal(ed.eval('cursor-eval-runs'), 2);
    assert.equal(ed.L.arr(ed.eval('(cursors)')).length, 2);
  } finally {
    ed.eval('(evil-normal-state)');
  }
});

test('C-w r rotates window points once when two windows show the same buffer', async () => {
  await fresh();
  const b = ed.E.current, main = ed.E.sel;
  b.text = 'abcdef'; b.pt = 0;
  const other = ed.Ed.splitWindow(main, 'below');
  other.pt = 2;
  try {
    ed.eval('(add-cursor 5)');
    await ed.keys('C-w r');
    assert.equal(ed.E.sel, main);
    assert.deepEqual([b.pt, other.pt], [2, 0]);
    assert.equal(ed.L.arr(ed.eval('(cursors)')).length, 2);
  } finally {
    ed.Ed.deleteOtherWindows(main);
  }
});

test('line numbers cycle once even when called through a command alias', async () => {
  await fresh();
  ed.E.current.text = 'abc';
  const previous = ed.L.get('display-line-numbers');
  try {
    ed.eval("(define cursor-test-cycle-line-numbers cycle-line-numbers) (set! display-line-numbers 'relative) (goto-char 1) (add-cursor 3)");
    await ed.keys('SPC t n');
    assert.equal(ed.L.get('display-line-numbers'), true);
    await ed.keys('<cmd:cursor-test-cycle-line-numbers>');
    assert.equal(ed.L.get('display-line-numbers'), false);
  } finally {
    ed.L.set('display-line-numbers', previous);
  }
});

test('Markdown global folding advances only one step with multiple cursors', async () => {
  await fresh('md');
  const b = ed.E.current;
  b.text = '# First\nbody\n# Second\nbody\n';
  ed.eval(`(goto-char 1) (add-cursor ${b.text.indexOf('# Second') + 1})`);
  await ed.keys('S-TAB S-TAB');
  assert.equal(ed.Ed.getBufferFolds(b).length, 2, 'the second key hides entry bodies, not shows all');
  await ed.keys('S-TAB');
  assert.deepEqual(ed.Ed.getBufferFolds(b), []);
});

test('saving writes the file store', async () => {
  await fresh();
  await ed.type('isaved text'); await ed.keys('ESC');
  await ed.type(':w\n');
  assert.equal(ed.Ed.Store.get(`t${n}.txt`), 'saved text');
  assert.equal(ed.E.current.modified, false);
});

test('undoing past a save leaves the buffer modified, and undoing back to it does not', async () => {
  await fresh();
  await ed.type('ione'); await ed.keys('ESC');
  await ed.type(':w\n');
  await ed.type('A two'); await ed.keys('ESC');
  await ed.type(':w\n');
  assert.equal(ed.E.current.modified, false);
  await ed.type('u');
  assert.equal(ed.text(), 'one');
  assert.equal(ed.E.current.modified, true);
  await ed.type(':w\n');
  assert.equal(ed.Ed.Store.get(`t${n}.txt`), 'one');
  await ed.keys('C-r');
  assert.equal(ed.E.current.modified, true);
  await ed.type('u');
  assert.equal(ed.E.current.modified, false);
});

test('Markdown: insert a heading, cycle its TODO state and demote it', async () => {
  await fresh('md');
  assert.equal(ed.E.current.mode, 'markdown-mode');
  await ed.type('i# task'); await ed.keys('ESC');
  await ed.keys('C-c C-t');
  assert.match(ed.text(), /^# TODO task/);
  await ed.keys('M-<right>');
  assert.match(ed.text(), /^## TODO task/);
});

test('no page objects exist in this process: the core reached none to boot (R4.1)', () => {
  assert.equal(typeof document, 'undefined');
  assert.equal(typeof window, 'undefined');
  assert.equal(typeof localStorage, 'undefined');
  assert.equal(ed.E.headless, true);
  assert.equal(ed.E.frame, null);
  assert.equal(ed.eval('(selected-frame)'), false);
});

test('without a local process runner or edwind, second-brain reports its transport options and local notes still work', async () => {
  const messages = (): string => ed.Ed.getBuffer('*Messages*').text;
  const said = async (what: string) => { for (let i = 0; i < 200 && !messages().includes(what); i++) await new Promise(r => setTimeout(r, 5)); assert.ok(messages().includes(what), what); };
  const lineAt = () => ed.text().split('\n')[ed.Ed.lineNoB(ed.E.current, ed.point()) - 1];
  ed.Ed.Store.set('held.md', '---\nid: file-id\n---\n\n# Held\n## Entry {#entry-id}\ntext\n## File Destination\n');
  await fresh('md');
  const from = ed.E.current;
  from.text = '[there](id:markdown-id:entry-id) [lost](brain:markdown-id:nowhere) [file](held.md#file-destination)\n';
  for (const k of ['SPC n r f', 'SPC n r i']) { await ed.keys(k); assert.equal(ed.E.mini, null, 'nothing is asked for'); }
  const unavailable = 'This frame cannot run the second-brain program';
  await said(`${unavailable}. Use desktop \`edwin\``);
  await ed.keys('SPC n r b'); await said('No identified Markdown note at point');
  from.pt = from.text.indexOf('nowhere');
  await assert.rejects(ed.Ed.callInteractively(ed.L.intern('wiki-follow')), /Cannot find Markdown note ID "nowhere"/);
  from.pt = from.text.indexOf('entry-id');
  await ed.keys('C-c C-o');
  assert.equal(ed.E.current.name, 'held.md'); assert.equal(lineAt(), '## Entry {#entry-id}');
  const count = () => messages().split(unavailable).length, before = count();
  await ed.keys('SPC n r b');
  for (let i = 0; i < 200 && count() === before; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(count(), before + 1, 'a note at point, and still no second-brain transport');
  ed.Ed.setWindowBuffer(from);
  from.pt = from.text.indexOf('held.md');
  await ed.keys('RET');
  assert.equal(ed.E.current.name, 'held.md'); assert.equal(lineAt(), '## File Destination');
  const dailyCalls = count();
  await ed.keys('SPC n r d t');
  for (let i = 0; i < 200 && count() === dailyCalls; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(count(), dailyCalls + 1, 'a second-brain daily needs the second-brain transport');
  assert.equal(ed.E.current.name, 'held.md', 'a failed visit leaves the current note alone');
  assert.ok(!ed.Ed.Store.list().some((f: string) => f.startsWith('daily/')), 'no local daily is created');
  const n = count();
  await ed.keys('SPC m a a');
  for (let i = 0; i < 200 && count() === n; i++) await new Promise(r => setTimeout(r, 5));
  assert.equal(count(), n + 1); assert.equal(ed.Ed.getBuffer('*Agenda*'), null);
  await ed.keys('SPC o');
  assert.equal(ed.Ed.getBuffer('*Task*'), null); assert.equal(count(), n + 2);
});

test('index.html fetches the shipped Scheme from scm/ and carries none of its own', async () => {
  const { readFileSync, existsSync } = await import('node:fs');
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(!html.includes('text/x-scheme'));
  const page = JSON.parse(/const SCM = (\[[^\]]*\])/.exec(html)![1].replace(/'/g, '"'));
  for (const name of ['emacs', 'evil', 'init', 'notes-syntax', 'address', 'markdown', 'babel', 'brain', 'prog', 'next-error', 'lsp', 'lispy']) assert.ok(page.includes(name), name);
  for (const name of page) assert.ok(existsSync(new URL(`../scm/${name}.scm`, import.meta.url)), name + '.scm');
});

test('console/manifest.json: the runtime in the order console/index.html loads it, and the Scheme a frame needs', async () => {
  const { readFileSync, existsSync } = await import('node:fs');
  const m = JSON.parse(readFileSync(new URL('../console/manifest.json', import.meta.url), 'utf8'));
  assert.equal(m.api, 1);
  const html = readFileSync(new URL('../console/index.html', import.meta.url), 'utf8');
  assert.deepEqual(m.files, [...html.matchAll(/<script src="(src\/[^"]+\.js)"><\/script>/g)].map(x => x[1]));
  for (const f of m.files) assert.ok(existsSync(new URL('../' + f.replace(/\.js$/, '.ts'), import.meta.url)), f);
  for (const f of m.scm) assert.ok(existsSync(new URL('../' + f, import.meta.url)), f);
  const page = JSON.parse(/const SCM = (\[[^\]]*\])/.exec(html)![1].replace(/'/g, '"'));
  assert.deepEqual(page, m.scm, 'the console page loads the Scheme the manifest names');
});

test('persistent tables flush through the host when the process suspends', async () => {
  await ed.type(':e flush.txt\n');
  ed.host.suspend();
  assert.ok(ed.host.storage.keys().some((k: string) => k === 'edwin:savehist'));
});

test('ws-butler: saving a Scheme buffer drops its trailing blanks', async () => {
  await fresh('scm');
  await ed.type('i(define x 1)   \n(define y 2)\t'); await ed.keys('ESC');
  await ed.type(':w\n');
  assert.equal(ed.Ed.Store.get(`t${n}.scm`), '(define x 1)\n(define y 2)');
  assert.equal(ed.text(), '(define x 1)\n(define y 2)');
  assert.equal(ed.E.current.modified, false);
});

test('avy-goto-char-2 jumps to the only visible pair, matched without case', async t => {
  const frame = ed.Ed.makeFrame(null, { backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  t.after(() => ed.Ed.deleteFrame(frame));
  await fresh();
  await ed.type('ione Two three'); await ed.keys('ESC'); await ed.type('0');
  await ed.keys('M-x'); await ed.type('avy-goto-char-2\ntw');
  assert.equal(ed.point(), 4);
});

test('local-set-key binds in the current major mode’s keymap', async () => {
  await fresh();
  await ed.type('ione two'); await ed.keys('ESC');
  await ed.type(':(define-command (shout-local) (interactive) (upcase-region (point-min) (point-max)))\n');
  await ed.type(`:(local-set-key "C-c z" 'shout-local)\n`);
  assert.ok(ed.eval(`(keymapp ${ed.E.current.mode}-map)`));
  await ed.keys('C-c z'); assert.equal(ed.text(), 'ONE TWO');
  await fresh('scm');
  await ed.type('ione'); await ed.keys('ESC'); await ed.keys('C-c z');
  assert.equal(ed.text(), 'one', 'another major mode keeps its own keys');
});

test('Emacs and Evil kill insertions trim an already oversized ring', async () => {
  await fresh();
  ed.eval('(insert "yanked")');
  const older = Array.from({ length: 64 }, (_, i) => `kill ${i}`);
  for (const [command, latest] of [
    ['(kill-new "new kill")', 'new kill'],
    ['(evil--yank 1 7 \'char #f)', 'yanked'],
    ['(evil-set-register #\\" "unnamed")', 'unnamed'],
  ]) {
    ed.E.killRing = older.slice();
    ed.eval(command);
    assert.deepEqual(ed.E.killRing, [latest, ...older.slice(0, 59)], command);
  }
});

test('clipboard pastes bound the ring at every cursor without writing to the clipboard', async () => {
  await fresh();
  ed.eval('(insert "abc\\ndef") (goto-char 2) (evil-emacs-state) (add-cursor 6)');
  const older = Array.from({ length: 64 }, (_, i) => `kill ${i}`);
  ed.E.killRing = older.slice();
  ed.host.clipboard = 'clipboard unchanged';

  for (const text of ['<first>', '<second>']) {
    ed.E.pasteText = text;
    ed.Ed.feedKey('<cmd:clipboard-yank>');
    await ed.Ed.whenIdle();
  }
  assert.equal(ed.text(), 'a<first><second>bc\nd<first><second>ef');
  assert.deepEqual(ed.E.killRing, ['<second>', '<first>', ...older.slice(0, 58)]);
  assert.equal(ed.host.clipboard, 'clipboard unchanged');

  // The 61st entry wraps to the latest only if each cursor's ring was trimmed.
  await ed.keys('C-u 6 1 C-y');
  assert.equal(ed.text(), 'a<first><second><second>bc\nd<first><second><second>ef');
});
