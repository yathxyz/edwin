import test from 'node:test';
import assert from 'node:assert/strict';
import { inStandalonePage } from './standalone.mts';

test('browser job animation changes only the decorative layers and restores the cursor', async t => {
  const out = await inStandalonePage(t, `
    const L = win.L, frame = Ed.E.frame, b = Ed.getBufferCreate('activity-fixture.txt');
    const ev = code => { L.resetOps(); return L.evalText(code); };
    const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    const until = async ready => {
      const end = performance.now() + 3000;
      while (!ready() && performance.now() < end) await sleep(15);
      if (!ready()) throw Error('Timed out waiting for job display');
    };
    ev(${JSON.stringify("(define-spinner-frames! 'fixture \"xyz\")")});
    ev("(set-job-spinner-style! 'ai 'fixture)");
    const originalText = 'one\\ntwo' + '\\nline'.repeat(60);
    b.text = originalText;
    Ed.setWindowBuffer(b);
    b.pt = 1;
    frame.focused = true;
    Ed.render();
    const pane = frame.sel.el, label = pane.querySelector('.ml-job-global');
    const view = frame.sel.view, row = view.querySelector('.ln');
    const cursor = row.querySelector('.cur');
    if (!cursor) throw Error('Missing editing cursor');
    const baseline = win.getComputedStyle(cursor).getPropertyValue('--ed-cursor-paint');
    const held = Promise.withResolvers();
    const job = Ed.jobs.start({ name: 'browser stream', kind: 'ai', owner: b,
      placeholder: { buffer: b, position: () => 1 } }, () => held.promise);
    const hiddenInitially = label.hidden;
    await until(() => !label.hidden && pane.querySelector('.job-mark:not([hidden])'));
    const active = pane.dataset.jobCursor;
    const activePaint = win.getComputedStyle(cursor).getPropertyValue('--ed-cursor-paint');
    const first = label.textContent;
    let mutations = 0;
    const observer = new win.MutationObserver(steps => { mutations += steps.length; });
    observer.observe(view, { childList: true, characterData: true, subtree: true });
    await until(() => label.textContent !== first);
    const unchangedNodes = row === view.querySelector('.ln') && cursor === row.querySelector('.cur');
    observer.disconnect();

    ev('(set-animations! #f)');
    await until(() => label.textContent === 'Jobs 1 x');
    const staticClock = !Ed.jobActivity.timerPending;
    held.resolve();
    await job.promise;
    await until(() => label.hidden && !pane.dataset.jobCursor);
    const restored = !pane.querySelector('.job-marks:not([hidden])')
      && win.getComputedStyle(cursor).getPropertyValue('--ed-cursor-paint') === baseline;
    return JSON.stringify({ hiddenInitially, active, activePaint: activePaint !== baseline, unchangedNodes, mutations,
      staticClock, restored, idle: !Ed.jobActivity.timerPending, unchangedText: b.text === originalText });
  `, false, {}, true);
  assert.deepEqual(JSON.parse(out), { hiddenInitially: true, active: 'writing', activePaint: true,
    unchangedNodes: true, mutations: 0, staticClock: true, restored: true, idle: true, unchangedText: true });
});

test('ordinary browser redisplay skips the idle job clock and decorations', async t => {
  const out = await inStandalonePage(t, `
    const activity = Ed.jobActivity, clock = win.performance.now, windowActivity = activity.forWindow;
    let clockReads = 0, decorations = 0;
    win.performance.now = () => { clockReads++; return clock.call(win.performance); };
    activity.forWindow = (...args) => { decorations++; return windowActivity(...args); };
    try {
      for (let i = 0; i < 5; i++) activity.refresh(true);
      const idleClockReads = clockReads;
      Ed.E.current.text = 'typing without any jobs';
      Ed.render();
      return JSON.stringify({ idleClockReads, decorations, pending: activity.timerPending });
    } finally { win.performance.now = clock; activity.forWindow = windowActivity; }
  `, false, {}, true);
  assert.deepEqual(JSON.parse(out), { idleClockReads: 0, decorations: 0, pending: false });
});
