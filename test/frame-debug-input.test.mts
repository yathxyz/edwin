import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { FakeSocket, Msg } from './edit-client.mts';
import { makeDocument } from './frame-input.mts';
import { freshFrame } from './frame-runtime.mts';

const modes = ['direct', 'gen'] as const;

// Model the wire timing, not the editor. A step redisplays the same replica at a new frame.
async function pausedFrame(t: TestContext, mode: typeof modes[number], tagged = true) {
  const { Ed, L, EdSchemeDev } = freshFrame(mode);
  const sent: Msg[] = [];
  let onContinue: (() => void) | undefined;
  const socket: FakeSocket = {
    onopen: null, onmessage: null, onclose: null, onerror: null,
    close() {},
    send(text) {
      const m = JSON.parse(text);
      sent.push(m);
      if (m.cmd === 'debugger-continue-command') onContinue?.();
    },
  };
  const receive = (msg: Msg) => socket.onmessage!({ data: JSON.stringify(msg) });
  const boot = Ed.bootServed({ transport: () => socket });
  socket.onopen!();
  receive({ t: 'welcome', proto: 1, imageEpoch: 'input-test', boot: 'input-test', writer: 'input-test', resume: 'private', caps: { bootstrap: true, boundDebugger: tagged } });
  receive({ t: 'bootstrap-init', userInit: null });
  receive({ t: 'bootstrap-ready', stubs: [], candidates: [], notesRoot: null });
  const sync = await boot;
  t.after(() => sync.shutdown());

  const doc = makeDocument(), el = doc.createElement('div');
  doc.body.appendChild(el);
  const source = Ed.getBufferCreate('debug-input.scm');
  const frame = Ed.makeFrame(el, { buffer: source, kind: 'card' });
  t.after(() => frame.destroy());
  Ed.selectFrame(frame);
  const input = frame.el('input');
  function key(key: string) {
    const ctrlKey = key.startsWith('C-');
    if (ctrlKey) key = key.slice(2);
    assert.equal(input.dispatch('keydown', { key, ctrlKey, isTrusted: true }).defaultPrevented, true);
  }
  assert.equal(EdSchemeDev.evaluate({ text: '(+ 1 2)', buf: source, step: true, onResult() {} }), true);
  const evaluation = sent.find(m => m.evaluation);
  assert.ok(evaluation);
  const rid = evaluation.rid, buf = 'name:*Backtrace 17*';
  function stop(token: string, stopped: boolean) {
    receive({ t: 'scheme-stop', rid, loc: null, buf, stop: tagged ? token : undefined, stopped });
  }
  function display(point: number, token: string) {
    receive({ t: 'display', buf, how: 'pop', point, debugger: tagged ? { rid, stop: token } : undefined });
  }
  function nextStop() {
    stop('first-stop', false);
    stop('next-stop', true);
    display(2, 'next-stop');
  }
  stop('first-stop', true);
  display(1, 'first-stop');
  const open = sent.find(m => m.t === 'open' && m.buf === buf);
  assert.ok(open);
  receive({ t: 'snap', buf, rid: open.rid, ver: 0, text: 'Backtrace\n  0: (+ 1 2)\n',
    meta: { file: null, mode: 'backtrace-mode', readOnly: true, locals: {}, anchors: [], incarnation: 'trace' } });
  receive({ t: 'opened', buf, rid: open.rid, ver: 0, incarnation: 'trace' });
  await Ed.whenIdle();
  const view = frame.sel.buffer;
  assert.equal(view.id, buf);
  assert.equal(frame.sel.pt, 1);
  return {
    Ed, L, frame, key, sent, rid, buf, source, view, nextStop, receive,
    stepOnContinue() { onContinue = nextStop; },
  };
}

const aborts = (sent: Msg[]) => sent.filter(m => m.cmd === 'debugger-abort-command' || m.cmd === 'scheme-abort-stop');

const timings = ['queued after c', 'suspended before key lookup', 'queued kill-current-buffer', 'waiting in kill-buffer prompt',
  'waiting in a non-key kill-buffer prompt', 'queued Z Q'] as const;
for (const mode of modes) for (const timing of timings) {
  test(`input aimed at the previous step cannot abort the next step (${timing}, ${mode})`, { timeout: 5000 }, async t => {
    const { Ed, L, frame, key, sent, rid, buf, view, nextStop, stepOnContinue } = await pausedFrame(t, mode);
    const beforeKey = Ed.hooks.beforeKey;
    if (timing === 'suspended before key lookup') {
      const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
      Ed.hooks.beforeKey = async (k: string) => {
        entered.resolve();
        await resume.promise;
        return beforeKey?.(k);
      };
      try {
        key('q');
        await entered.promise;
        nextStop();
        await Promise.resolve();
        assert.equal(frame.sel.pt, 2, 'the next stop is displayed while q is awaiting the hook');
      } finally { resume.resolve(); }
    } else if (timing === 'waiting in kill-buffer prompt' || timing === 'waiting in a non-key kill-buffer prompt') {
      if (timing === 'waiting in a non-key kill-buffer prompt') Ed.deferCommand(() => Ed.runCommand(L.intern('kill-buffer')));
      else { key('C-x'); key('k'); }
      await Ed.whenIdle();
      assert.match(frame.mini?.prompt ?? '', /^Kill buffer/);
      nextStop();
      await Promise.resolve();
      assert.equal(frame.sel.pt, 2, 'the next stop is displayed during the interactive prompt');
      key('Enter');
    } else {
      const kill = timing === 'queued kill-current-buffer';
      const discard = timing === 'queued Z Q';
      if (kill) L.evalText(`(define-key backtrace-mode-map (kbd "C-x K") 'kill-current-buffer)`);
      if (discard) L.evalText(`(define-key backtrace-mode-map (kbd "Z Q") 'evil-quit-without-saving)`);
      let pointAtDispatch: number | undefined;
      Ed.hooks.beforeKey = (k: string) => {
        if (k === (kill ? 'C-x' : discard ? 'Z' : 'q')) pointAtDispatch = frame.sel.pt;
        return beforeKey?.(k);
      };
      stepOnContinue();
      key('c');
      if (kill) { key('C-x'); key('K'); }
      else if (discard) { key('Z'); key('Q'); }
      else key('q');
      await Ed.whenIdle();
      assert.ok(sent.some(m => m.cmd === 'debugger-continue-command' && m.buf === buf));
      assert.equal(pointAtDispatch, 2, 'the next stop is displayed before the queued key starts dispatch');
    }
    Ed.hooks.beforeKey = beforeKey;
    await Ed.whenIdle();
    assert.deepEqual(aborts(sent), [], 'stale input must neither send legacy q nor borrow the new stop receipt');
    assert.ok(Ed.bufferLive(view), 'a stale kill must leave the reused debugger view open');
    assert.equal(frame.sel.buffer, view, 'the replacement reused the displayed buffer object');

    key('q');
    await Ed.whenIdle();
    assert.deepEqual(aborts(sent).map(m => [m.cmd, m.args]), [['scheme-abort-stop', [rid, buf, 'next-stop']]],
      'fresh input still aborts the currently displayed stop');
  });
}

for (const mode of modes) {
  test(`kill-current-buffer aborts only after closing its displayed replica (${mode})`, async t => {
    const { Ed, L, key, sent, rid, buf, view } = await pausedFrame(t, mode);
    L.evalText(`(define-key backtrace-mode-map (kbd "C-x K") 'kill-current-buffer)`);
    key('C-x'); key('K');
    await Ed.whenIdle();
    assert.equal(Ed.bufferLive(view), false);
    const close = sent.findIndex(m => m.t === 'close' && m.buf === buf);
    const abort = sent.findIndex(m => m.cmd === 'scheme-abort-stop');
    assert.ok(close >= 0 && close < abort);
    assert.deepEqual(aborts(sent).map(m => [m.cmd, m.args]), [['scheme-abort-stop', [rid, buf, 'first-stop']]]);
  });

  test(`RET cannot be replaced with a different action in the attached image (${mode})`, async t => {
    const { Ed, L, key, sent, rid, buf, view } = await pausedFrame(t, mode);
    L.evalText(`(define-command (debugger-show-locals) (interactive) (message "replacement ran"))`);
    const point = view.pt + 1, before = Ed.hooks.beforeKey;
    Ed.hooks.beforeKey = (k: string) => { view.pt = view.rope.length; return before?.(k); };
    key('Enter');
    await Ed.whenIdle();
    const reads = sent.filter(m => m.cmd === 'debugger-show-locals');
    assert.deepEqual(reads.map(m => [m.buf, m.ctx.point, m.ctx.debugStop]), [[buf, point, { rid, stop: 'first-stop' }]]);
    assert.notEqual(Ed.E.echo, 'replacement ran');
    assert.deepEqual(aborts(sent), []);
  });

  test(`thread keys bind the displayed page, action and original row (${mode})`, async t => {
    const { Ed, L, frame, key, sent, receive, source } = await pausedFrame(t, mode);
    const buf = 'name:*Threads 2*', text = 'Threads\n  7 waiting\n  9 paused\n', point = text.indexOf('  7');
    const show = (stop: string) => receive({ t: 'display', buf, how: 'pop', point, debugger: { rid: buf, stop, kind: 'threads' } });
    show('first');
    const open = sent.find(m => m.t === 'open' && m.buf === buf);
    assert.ok(open);
    receive({ t: 'snap', buf, rid: open.rid, ver: 4, text, meta: { file: null, mode: 'threads-mode',
      readOnly: true, locals: {}, anchors: [], incarnation: 'threads' } });
    receive({ t: 'opened', buf, rid: open.rid, ver: 4, incarnation: 'threads' });
    await Ed.whenIdle();
    const view = frame.sel.buffer, actions = () => sent.filter(m => m.cmd?.startsWith('threads-'));
    assert.equal(view.id, buf);
    L.evalText(`(define-command (threads-visit) (interactive) (threads-interrupt))
      (define-key threads-mode-map (kbd "C-x K") 'list-threads)`);
    const bind = Ed.hooks.bindDebuggerCommand;
    Ed.hooks.bindDebuggerCommand = (def: unknown, b: unknown, event: unknown) =>
      def === L.intern('list-threads') ? () => Ed.hooks.serverCommand('list-threads', undefined, event) : bind?.(def, b, event);
    key('C-x'); key('K'); await Ed.whenIdle();
    const refresh = sent.find(m => m.cmd === 'list-threads');
    assert.equal(refresh?.buf, buf);
    assert.equal(refresh?.ctx.debugStop, undefined, 'refresh does not authorize an action on the old page');
    const pre = Ed.hooks.preCommand;
    Ed.hooks.preCommand = (def: unknown, b: unknown) => {
      pre?.(def, b);
      if (L.cmdName(def) === 'threads-visit') frame.sel.pt = view.pt = text.indexOf('  9');
    };
    key('Enter'); await Ed.whenIdle();
    assert.deepEqual(actions().map(m => [m.cmd, m.buf, m.ctx.point, m.ctx.ver, m.ctx.debugStop.stop]),
      [['threads-visit', buf, point + 1, 4, 'first']]);
    const before = Ed.hooks.beforeKey;
    Ed.hooks.beforeKey = async (k: string) => { if (k === 'i') show('second'); await before?.(k); };
    key('i'); await Ed.whenIdle();
    Ed.hooks.beforeKey = before;
    Ed.deferCommand(() => Ed.runCommand(L.intern('threads-interrupt')));
    await Ed.whenIdle();
    assert.equal(actions().length, 1, 'neither stale input nor Scheme dispatch can interrupt a thread');
    key('i'); await Ed.whenIdle();
    assert.deepEqual(actions().slice(1).map(m => [m.cmd, m.ctx.debugStop.stop]), [['threads-interrupt', 'second']]);
    Ed.setWindowBuffer(source);
    Ed.setWindowBuffer(view);
    key('i'); await Ed.whenIdle();
    assert.ok(sent.some(m => m.t === 'threads-leave' && m.buf === buf && m.stop === 'second'));
    assert.equal(actions().length, 2, 'switching back does not restore the authorization');
    show('third'); await Ed.whenIdle();
    key('i'); await Ed.whenIdle();
    assert.deepEqual(actions().slice(2).map(m => [m.cmd, m.ctx.debugStop.stop]), [['threads-interrupt', 'third']]);
  });

  test(`served inspector actions hold the displayed row and receipt, without aborting on close (${mode})`, async t => {
    const { Ed, L, frame, key, sent, receive } = await pausedFrame(t, mode);
    const buf = 'name:*Inspector 7*', text = 'Inspector\nx: run user code\nx: forged help\n  0: first\n  1: second\n';
    const point = text.indexOf('  0:');
    const show = (stop: string) => receive({ t: 'display', buf, how: 'pop', point, debugger: { rid: 'view', stop, kind: 'inspector' } });
    show('old');
    const open = sent.find(m => m.t === 'open' && m.buf === buf);
    assert.ok(open);
    receive({ t: 'snap', buf, rid: open.rid, ver: 0, text,
      meta: { file: null, mode: 'inspector-mode', readOnly: true, locals: {}, anchors: [], incarnation: 'inspect' } });
    receive({ t: 'opened', buf, rid: open.rid, ver: 0, incarnation: 'inspect' });
    await Ed.whenIdle();
    const view = frame.sel.buffer;
    assert.equal(view.id, buf);
    L.evalText(`(define-command (inspector-enter) (interactive) (message "replacement ran"))
      (define-key inspector-mode-map (kbd "C-x K") 'kill-current-buffer)`);
    const pre = Ed.hooks.preCommand;
    Ed.hooks.preCommand = (def: unknown, b: unknown) => {
      pre?.(def, b);
      if (L.cmdName(def) === 'inspector-enter') frame.sel.pt = view.pt = text.indexOf('  1:');
    };
    key('Enter');
    await Ed.whenIdle();
    assert.deepEqual(sent.filter(m => m.cmd === 'inspector-enter').map(m => [m.buf, m.ctx.point, m.ctx.debugStop.stop]), [[buf, point + 1, 'old']]);
    assert.notEqual(Ed.E.echo, 'replacement ran');

    const beforeKey = Ed.hooks.beforeKey;
    Ed.hooks.beforeKey = async (k: string) => { if (k === 'x') show('new'); await beforeKey?.(k); };
    key('x');
    await Ed.whenIdle();
    assert.equal(sent.some(m => m.cmd === 'inspector-run-explicit'), false);
    Ed.hooks.beforeKey = beforeKey;
    Ed.deferCommand(() => Ed.runCommand(L.intern('inspector-run-explicit')));
    await Ed.whenIdle();
    assert.equal(sent.some(m => m.cmd === 'inspector-run-explicit'), false);
    const forged = text.indexOf('x: forged');
    frame.sel.pt = view.pt = forged;
    Ed.hooks.preCommand = (def: unknown, b: unknown) => {
      pre?.(def, b);
      if (L.cmdName(def) === 'inspector-run-explicit') frame.sel.pt = view.pt = text.indexOf('x: run');
    };
    key('x');
    await Ed.whenIdle();
    assert.deepEqual(sent.filter(m => m.cmd === 'inspector-run-explicit').map(m => [m.buf, m.ctx.debugStop.stop, m.ctx.point]),
      [[buf, 'new', forged + 1]], 'the daemon checks the row of the actual key, not the row a hook moved to');
    key('C-x'); key('K');
    await Ed.whenIdle();
    assert.equal(Ed.bufferLive(view), false);
    assert.ok(sent.some(m => m.t === 'close' && m.buf === buf));
    assert.deepEqual(aborts(sent), []);
  });

  test(`a continue key cannot use a newer stop published during lookup (${mode})`, async t => {
    const { Ed, key, sent, nextStop } = await pausedFrame(t, mode);
    const before = Ed.hooks.beforeKey;
    Ed.hooks.beforeKey = async (k: string) => {
      nextStop();
      await Promise.resolve();
      return before?.(k);
    };
    key('c');
    await Ed.whenIdle();
    assert.equal(sent.some(m => m.cmd === 'debugger-continue-command'), false);
    assert.match(Ed.E.echo, /pause changed/i);
  });

  test(`a pre-command hook cannot redirect abort to a step, but a fresh q runs ordinary hooks (${mode})`, { timeout: 5000 }, async t => {
    const { Ed, L, frame, key, sent, source, view, rid, buf } = await pausedFrame(t, mode);
    Ed.setWindowBuffer(source);
    L.evalText(`(define-key global-map (kbd "C-x K") 'debugger-abort-command)`);
    const pre = Ed.hooks.preCommand, post = Ed.hooks.postCommand;
    const outcome: string[] = [];
    Ed.hooks.preCommand = (def: unknown, b: unknown) => {
      pre?.(def, b);
      if (L.cmdName(def) !== 'debugger-abort-command') return;
      outcome.push('pre');
      if (b === source) Ed.setWindowBuffer(view);
    };
    Ed.hooks.postCommand = (def: unknown, b: unknown, failed: boolean) => {
      post?.(def, b, failed);
      if (L.cmdName(def) === 'debugger-abort-command') outcome.push(failed ? 'failed' : 'completed');
    };

    key('C-x'); key('K');
    await Ed.whenIdle();
    assert.equal(frame.sel.buffer, view, 'the pre-command hook selected the paused view');
    assert.deepEqual(aborts(sent), [], 'an abort issued off-view cannot use that view’s receipt');
    assert.deepEqual(outcome, ['pre', 'failed']);

    Ed.setWindowBuffer(source);
    Ed.deferCommand(() => Ed.runCommand(L.intern('debugger-abort-command')));
    await Ed.whenIdle();
    assert.equal(frame.sel.buffer, view, 'the pre-command hook also ran for the non-key command');
    assert.deepEqual(aborts(sent), [], 'non-key invocation also retains its target across command hooks');
    assert.deepEqual(outcome, ['pre', 'failed', 'pre', 'failed']);

    key('q');
    await Ed.whenIdle();
    assert.deepEqual(aborts(sent).map(m => [m.cmd, m.args]), [['scheme-abort-stop', [rid, buf, 'first-stop']]]);
    assert.deepEqual(outcome, ['pre', 'failed', 'pre', 'failed', 'pre', 'completed'], 'fresh q ran both command hooks');
  });

  test(`q on a receiptless live view from an old daemon never falls back to legacy abort (${mode})`, { timeout: 5000 }, async t => {
    const { Ed, key, sent } = await pausedFrame(t, mode, false);
    key('q');
    await Ed.whenIdle();
    assert.deepEqual(aborts(sent), []);
    assert.match(Ed.E.echo, /receipt/i);
  });
}
