import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startEdwin } from './headless.mts';
import type { Edwin } from './headless.mts';

// The command loop owns the key reader. A task outside it that asks while the loop waits is refused, and the
// loop keeps dispatching keys.
const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const { Ed, E, L, keys, eval: ev } = await startEdwin({ mode, workers: false });

// Emacs keys, so an answer that reaches the loop is a plain insertion rather than an operator awaiting a motion.
ev('(evil-emacs-state)');
ev(`(define key-reader-hits 0)
    (define-command (key-reader-probe) (set! key-reader-hits (+ key-reader-hits 1)))
    (global-set-key "<f17>" 'key-reader-probe)
    (define key-reader-answer 'unset)
    (define-command (key-reader-ask) (set! key-reader-answer (y-or-n-p "In loop?")))
    (set-command-cooperative! 'key-reader-ask)
    (global-set-key "<f18>" 'key-reader-ask)`);

const hits = () => ev('key-reader-hits') as number;
// Feed a device key and wait for the loop to settle, failing instead of hanging when it never does.
async function press(k: string) {
  Ed.feedKey(k, true, undefined, true);
  const idle = Ed.whenIdle().then(() => true);
  const late = new Promise<boolean>(r => setTimeout(() => r(false), 2000));
  assert.ok(await Promise.race([idle, late]), `the editor stopped reading keys after ${k}`);
}
// What a task came to: its error, or its value, or a timeout.
async function settle(task: Promise<unknown>) {
  const late = new Promise<string>(r => setTimeout(() => r('still waiting'), 2000));
  return Promise.race([task.then(v => `returned ${String(v)}`, (e: unknown) => Ed.errorText(e)), late]);
}
const refusal = /Background tasks cannot read keys; defer a command \(Ed\.deferCommand\) to ask/;

test('a question from callWithEditorIO is refused and the loop still dispatches keys', async () => {
  await Ed.whenIdle();
  const before = hits();
  const task = Ed.callWithEditorIO(ev('(lambda () (y-or-n-p "Probe?"))'), []);
  await press('y');
  assert.match(await settle(task), refusal);
  await press('<f17>');
  assert.equal(hits(), before + 1);
  assert.equal(E.mini, null);
});

test('a question from a brain debounce timer is refused and the loop still dispatches keys', async () => {
  await Ed.whenIdle();
  const before = hits();
  const shown: string[] = [];
  const message = Ed.message;
  Ed.message = (s: string) => { shown.push(s); return message(s); };
  try {
    ev('(%brain-debounce 10 (lambda () (y-or-n-p "Bg?")))');
    await new Promise(r => setTimeout(r, 50));
    await press('y');
    await press('<f17>');
  } finally { Ed.message = message; }
  assert.equal(hits(), before + 1);
  assert.ok(shown.some(s => refusal.test(s)), shown.join('\n'));
});

test('a command still asks its question after a background question was refused', async () => {
  await Ed.whenIdle();
  assert.match(await settle(Ed.callWithEditorIO(ev('(lambda () (y-or-n-p "Probe?"))'), [])), refusal);
  await keys('<f18>');
  assert.match(E.prompt, /In loop\?/);
  await keys('y');
  assert.equal(ev('key-reader-answer'), true);
  await keys('<f18>');
  await keys('n');
  assert.equal(ev('key-reader-answer'), false);
});

test('a background question while a command waits is refused, and the command still asks', async () => {
  await Ed.whenIdle();
  const parked = Promise.withResolvers<void>(), resume = Promise.withResolvers<boolean>();
  Ed.blockingEditorPrimitive('key-reader-pause', '', '', () => { parked.resolve(); return resume.promise; });
  ev(`(define-command (key-reader-wait-ask) (key-reader-pause) (set! key-reader-answer (y-or-n-p "After wait?")))
      (set-command-cooperative! 'key-reader-wait-ask)
      (global-set-key "<f19>" 'key-reader-wait-ask)`);
  const shown: string[] = [];
  const message = Ed.message;
  Ed.message = (s: string) => { shown.push(s); return message(s); };
  try {
    Ed.feedKey('<f19>', true, undefined, true);
    await parked.promise;
    // The loop is busy in the command, not waiting for a key: the background task is refused all the same.
    ev('(%brain-debounce 1 (lambda () (y-or-n-p "Bg?")))');
    await new Promise(r => setTimeout(r, 30));
    assert.ok(shown.some(s => refusal.test(s)), shown.join('\n'));
    resume.resolve(true);
    await new Promise(r => setTimeout(r, 20));
    assert.equal(E.prompt, 'After wait? (y or n) ');
    await press('n');
  } finally { Ed.message = message; }
  assert.equal(ev('key-reader-answer'), false);
  const before = hits();
  await press('<f17>');
  assert.equal(hits(), before + 1);
});

test('a task left asking when a command ends is refused once the loop reads again', async () => {
  await Ed.whenIdle();
  const parked = Promise.withResolvers<void>(), resume = Promise.withResolvers<boolean>();
  Ed.blockingEditorPrimitive('key-reader-pause', '', '', () => { parked.resolve(); return resume.promise; });
  ev(`(define-command (key-reader-wait) (key-reader-pause))
      (set-command-cooperative! 'key-reader-wait)
      (global-set-key "<f20>" 'key-reader-wait)`);
  Ed.feedKey('<f20>', true, undefined, true);
  await parked.promise;
  // Nothing reads keys while the command waits, so this task may ask; the loop takes the reader back after.
  const task = settle(Ed.callWithEditorIO(ev('(lambda () (y-or-n-p "Left?"))'), []));
  await new Promise(r => setTimeout(r, 10));
  resume.resolve(true);
  assert.match(await task, refusal);
  const before = hits();
  await press('<f17>');
  assert.equal(hits(), before + 1);
});

test('a command asks after an outside task started asking while it waited: the command gets the answer', async () => {
  await Ed.whenIdle();
  const parked = Promise.withResolvers<void>(), resume = Promise.withResolvers<boolean>();
  Ed.blockingEditorPrimitive('key-reader-pause', '', '', () => { parked.resolve(); return resume.promise; });
  ev(`(define-command (key-reader-wait-ask) (key-reader-pause) (set! key-reader-answer (y-or-n-p "After wait?")))
      (set-command-cooperative! 'key-reader-wait-ask)
      (global-set-key "<f19>" 'key-reader-wait-ask)`);
  Ed.feedKey('<f19>', true, undefined, true);
  await parked.promise;
  const task = settle(Ed.callWithEditorIO(ev('(lambda () (y-or-n-p "Outside?"))'), []));
  await new Promise(r => setTimeout(r, 10));
  resume.resolve(true);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(E.prompt, 'After wait? (y or n) ');
  await press('y');
  assert.equal(ev('key-reader-answer'), true);
  assert.match(await task, refusal);
  const before = hits();
  await press('<f17>');
  assert.equal(hits(), before + 1);
});

test('a completing-read survives an outside question asked while a command run from it waited', async () => {
  await Ed.whenIdle();
  const parked = Promise.withResolvers<void>(), resume = Promise.withResolvers<boolean>();
  Ed.blockingEditorPrimitive('key-reader-pause', '', '', () => { parked.resolve(); return resume.promise; });
  ev(`(define key-reader-choice #f)
      (define-command (key-reader-choose) (set! key-reader-choice (completing-read "Pick: " '("alpha" "beta"))))
      (set-command-cooperative! 'key-reader-choose)
      (global-set-key "<f21>" 'key-reader-choose)
      (define-command (key-reader-wait) (key-reader-pause))
      (set-command-cooperative! 'key-reader-wait)
      (global-set-key "<f20>" 'key-reader-wait)`);
  await keys('<f21>');
  assert.ok(E.mini);
  await keys('b e');
  Ed.feedKey('<f20>', true, undefined, true);
  await parked.promise;
  const task = settle(Ed.callWithEditorIO(ev('(lambda () (y-or-n-p "Outside?"))'), []));
  await new Promise(r => setTimeout(r, 10));
  resume.resolve(true);
  await new Promise(r => setTimeout(r, 30));
  assert.ok(E.mini, 'the minibuffer is still open');
  await press('RET');
  assert.equal(ev('key-reader-choice'), 'beta');
  assert.match(await task, refusal);
});

test('a task started while the editor was idle is refused when it asks during a command', async () => {
  await Ed.whenIdle();
  const parked = Promise.withResolvers<void>(), resume = Promise.withResolvers<boolean>();
  const later = Promise.withResolvers<boolean>();
  Ed.blockingEditorPrimitive('key-reader-pause', '', '', () => { parked.resolve(); return resume.promise; });
  Ed.blockingEditorPrimitive('key-reader-later', '', '', () => later.promise);
  ev(`(define-command (key-reader-wait) (key-reader-pause))
      (set-command-cooperative! 'key-reader-wait)
      (global-set-key "<f20>" 'key-reader-wait)`);
  const task = settle(Ed.callWithEditorIO(ev('(lambda () (key-reader-later) (y-or-n-p "Idle start?"))'), []));
  Ed.feedKey('<f20>', true, undefined, true);
  await parked.promise;
  // Nothing reads keys while the command waits, but this task did not start for the command.
  later.resolve(true);
  assert.match(await task, refusal);
  resume.resolve(true);
  const before = hits();
  await press('<f17>');
  assert.equal(hits(), before + 1);
});

// A command that waits on a primitive, then reads; and a hook to let it go on.
function waitingCommand(name: string, key: string, then: string) {
  const parked = Promise.withResolvers<void>(), resume = Promise.withResolvers<boolean>();
  Ed.blockingEditorPrimitive('key-reader-pause', '', '', () => { parked.resolve(); return resume.promise; });
  ev(`(define-command (${name}) (key-reader-pause) (set! key-reader-answer ${then}))
      (set-command-cooperative! '${name})
      (global-set-key "${key}" '${name})`);
  Ed.feedKey(key, true, undefined, true);
  return { parked: parked.promise, resume: () => resume.resolve(true) };
}
const turn = (ms = 20) => new Promise(r => setTimeout(r, ms));

test('an outside question that rereads after a wrong key stays outside: the command asking later wins', async () => {
  await Ed.whenIdle();
  const cmd = waitingCommand('key-reader-wait-ask', '<f19>', '(y-or-n-p "After wait?")');
  await cmd.parked;
  const task = settle(Ed.callWithEditorIO(ev('(lambda () (y-or-n-p "Outside?"))'), []));
  await turn(10);
  Ed.feedKey('x', true, undefined, true); // not y or n: it dings and asks again
  await turn();
  cmd.resume();
  await turn(30);
  assert.equal(E.prompt, 'After wait? (y or n) ');
  await press('y');
  assert.equal(ev('key-reader-answer'), true);
  assert.match(await task, refusal);
});

test('an outside completing-read that has read a key stays outside: the command asking later wins', async () => {
  await Ed.whenIdle();
  const cmd = waitingCommand('key-reader-wait-ask', '<f19>', '(y-or-n-p "After wait?")');
  await cmd.parked;
  const task = settle(Ed.callWithEditorIO(ev(`(lambda () (completing-read "Outside: " '("alpha" "beta")))`), []));
  await turn(10);
  Ed.feedKey('a', true, undefined, true);
  await turn();
  cmd.resume();
  await turn(30);
  assert.equal(E.prompt, 'After wait? (y or n) ');
  await press('y');
  assert.equal(ev('key-reader-answer'), true);
  assert.match(await task, refusal);
  assert.equal(E.mini, null);
});

test('a question from a plain timer while a command waits is outside: the command asking later wins', async () => {
  await Ed.whenIdle();
  const cmd = waitingCommand('key-reader-wait-ask', '<f19>', '(y-or-n-p "After wait?")');
  await cmd.parked;
  const task = settle(new Promise((resolve, reject) => setTimeout(() => Ed.yesOrNo('Timer?').then(resolve, reject), 0)));
  await turn(10);
  cmd.resume();
  await turn(30);
  assert.equal(E.prompt, 'After wait? (y or n) ');
  await press('y');
  assert.equal(ev('key-reader-answer'), true);
  assert.match(await task, refusal);
});

test('a command reading a raw key over an outside question shows its own prompt, and leaves none behind', async () => {
  await Ed.whenIdle();
  const cmd = waitingCommand('key-reader-wait-key', '<f22>', '(read-editor-key "Key? ")');
  await cmd.parked;
  const task = settle(Ed.callWithEditorIO(ev('(lambda () (y-or-n-p "Outside?"))'), []));
  await turn(10);
  cmd.resume();
  await turn(30);
  assert.equal(E.prompt, 'Key? ');
  await press('a');
  assert.equal(E.prompt, null);
  assert.match(await task, refusal);
});

test('an outside task refused for a command cannot ask again while the command asks', async () => {
  await Ed.whenIdle();
  const cmd = waitingCommand('key-reader-wait-ask', '<f19>', '(y-or-n-p "After wait?")');
  await cmd.parked;
  const task = settle(Ed.callWithEditorIO(ev('(lambda () (ignore-errors (y-or-n-p "Outside?")) (y-or-n-p "Again?"))'), []));
  await turn(10);
  cmd.resume();
  await turn(30);
  assert.equal(E.prompt, 'After wait? (y or n) ');
  await press('y');
  assert.equal(ev('key-reader-answer'), true);
  assert.equal(E.prompt, null);
  assert.match(await task, refusal);
});

// A TypeScript command runs on no Scheme thread, so it cannot be told from a timer: it asks as a guest.
// Asking after an outside question is waiting, it is refused; when it ends the loop refuses the outside question too.
// Neither question is answered, but nothing hangs.
test('a TypeScript command asking after an outside question is refused, and the loop still dispatches keys', async () => {
  await Ed.whenIdle();
  const parked = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  let answer: unknown = 'unset';
  L.CMD('key-reader-ts-ask', '', '', '', async () => {
    parked.resolve();
    await resume.promise;
    answer = await Ed.yesOrNo('TS?').catch((e: unknown) => Ed.errorText(e));
    return false;
  });
  ev(`(global-set-key "<f23>" 'key-reader-ts-ask)`);
  Ed.feedKey('<f23>', true, undefined, true);
  await parked.promise;
  const task = settle(Ed.callWithEditorIO(ev('(lambda () (y-or-n-p "Outside?"))'), []));
  await turn(10);
  resume.resolve();
  assert.match(await task, refusal);
  assert.match(String(answer), refusal);
  const before = hits();
  await press('<f17>');
  assert.equal(hits(), before + 1);
  assert.equal(E.prompt, null);
});

test('a command an outside task runs asks as the outside task does', async () => {
  await Ed.whenIdle();
  const cmd = waitingCommand('key-reader-wait-ask', '<f19>', '(y-or-n-p "After wait?")');
  await cmd.parked;
  const task = settle(Ed.callWithEditorIO(ev(`(lambda () (call-interactively 'key-reader-ask))`), []));
  await turn(10);
  cmd.resume();
  await turn(30);
  assert.equal(E.prompt, 'After wait? (y or n) ');
  await press('y');
  assert.equal(ev('key-reader-answer'), true);
  assert.match(await task, refusal);
});

test('a TypeScript minibuffer keeps the keys over an outside question asked while a command run from it waited', async () => {
  await Ed.whenIdle();
  let answer: unknown = 'unset';
  L.CMD('key-reader-ts-mini', '', '', '', async () => {
    answer = await Ed.readMini('TS mini: ').catch((e: unknown) => Ed.errorText(e));
    return false;
  });
  ev(`(global-set-key "<f24>" 'key-reader-ts-mini)`);
  await keys('<f24>');
  assert.ok(E.mini);
  await keys('a');
  const cmd = waitingCommand('key-reader-wait', '<f20>', '#t');
  await cmd.parked;
  const task = settle(Ed.callWithEditorIO(ev('(lambda () (y-or-n-p "Outside?"))'), []));
  await turn(10);
  cmd.resume();
  await turn(30);
  assert.ok(E.mini, 'the minibuffer is still open');
  await press('RET');
  assert.equal(answer, 'a');
  assert.match(await task, refusal);
});

/* A live evaluation (M-:, C-x C-e, the REPL) runs outside the loop too, but the user started it: it may ask. */
const dev = (globalThis as typeof globalThis & { EdSchemeDev: Edwin }).EdSchemeDev;
function evaluate(text: string, buf?: Edwin) {
  const out: { result?: string } = {};
  assert.ok(dev.evaluate({ text, buf, onResult: (r: Edwin) => { out.result = r.quit ? 'quit' : r.error ?? r.printed; } }));
  return out;
}

test('M-: shows the question of the expression, and the answer is not typed into the buffer', async () => {
  await Ed.whenIdle();
  const text = E.current.text;
  await keys('M-:');
  for (const c of '(list (y-or-n-p "Sure?"))') Ed.feedKey(c === ' ' ? 'SPC' : c, true, undefined, true);
  await press('RET');
  await turn(20);
  assert.equal(E.prompt, 'Sure? (y or n) ');
  await press('y');
  await turn(20);
  assert.equal(E.prompt, null);
  assert.match(E.echo, /\(#t\)/);
  assert.equal(E.current.text, text);
  const before = hits();
  await press('<f17>');
  assert.equal(hits(), before + 1);
});

test('the questions of an evaluation keep the keys typed ahead, and what follows goes to the loop', async () => {
  await Ed.whenIdle();
  const text = E.current.text, before = hits();
  const out = evaluate('(let* ((a (y-or-n-p "One?")) (b (y-or-n-p "Two?")) (c (completing-read "Pick: " (list "alpha" "beta")))) (list a b c))');
  await turn(20);
  assert.equal(E.prompt, 'One? (y or n) ');
  for (const k of ['y', 'n', 'b', 'e', 'RET', '<f17>']) Ed.feedKey(k, true, undefined, true);
  await turn(50);
  assert.equal(out.result, '(#t #f "beta")');
  assert.equal(hits(), before + 1);
  assert.equal(E.current.text, text);
});

test('an evaluation waits with its question until an open minibuffer is done', async () => {
  await Ed.whenIdle();
  await keys('M-x');
  const mini = E.mini;
  assert.ok(mini);
  const out = evaluate('(y-or-n-p "Later?")');
  await turn(20);
  assert.equal(E.mini, mini);
  assert.equal(E.prompt, null);
  for (const c of 'key-reader-probe') Ed.feedKey(c, true, undefined, true);
  await press('RET');
  await turn(20);
  assert.equal(E.prompt, 'Later? (y or n) ');
  await press('n');
  await turn(20);
  assert.equal(out.result, '#f');
});

test('a command that an evaluation calls asks as if typed', async () => {
  await Ed.whenIdle();
  const out = evaluate("(call-interactively 'key-reader-ask)");
  await turn(20);
  assert.equal(E.prompt, 'In loop? (y or n) ');
  await press('y');
  await turn(20);
  assert.ok(out.result);
  assert.equal(ev('key-reader-answer'), true);
  const named = evaluate("(call-interactively 'goto-line)");
  await turn(20);
  assert.match(E.mini!.prompt, /Goto line/);
  await press('1'); await press('RET');
  await turn(20);
  assert.ok(named.result);
});

test('C-g at a question of an evaluation, or while it works between two, quits it and frees the keys', async () => {
  await Ed.whenIdle();
  const before = hits();
  let out = evaluate('(y-or-n-p "Sure?")');
  await turn(20);
  await press('C-g');
  await turn(20);
  assert.equal(out.result, 'quit');
  const parked = Promise.withResolvers<void>();
  L.CMD('key-reader-never', '', '', '', () => { parked.resolve(); return new Promise(() => {}); });
  out = evaluate("(call-interactively 'key-reader-never)");
  await parked.promise;
  Ed.feedKey('C-g', true, undefined, true);
  await turn(30);
  assert.equal(out.result, 'quit');
  // Cancelled before the loop could give it a turn.
  await keys('M-x');
  out = evaluate('(y-or-n-p "Never shown?")');
  await turn(20);
  dev.interrupt();
  await turn(20);
  assert.equal(out.result, 'quit');
  await press('C-g');
  await turn(20);
  assert.equal(E.prompt, null);
  await press('<f17>');
  assert.equal(hits(), before + 1);
});

test('a background task is refused while an evaluation asks', async () => {
  await Ed.whenIdle();
  const out = evaluate('(y-or-n-p "Mine?")');
  await turn(20);
  assert.match(await settle(Ed.callWithEditorIO(ev('(lambda () (y-or-n-p "Bg?"))'), [])), refusal);
  assert.equal(E.prompt, 'Mine? (y or n) ');
  await press('y');
  await turn(20);
  assert.equal(out.result, '#t');
});

// Feed KEYS without waiting for the loop: the test looks at what they came to.
const feed = async (...ks: string[]) => { for (const k of ks) Ed.feedKey(k, true, undefined, true); await turn(30); };
// The loop runs the next key, and nothing of a question is left.
async function loopFree() {
  const before = hits();
  await feed('<f17>');
  assert.equal(hits(), before + 1, 'the editor stopped reading keys');
  assert.equal(E.prompt, null);
  assert.equal(E.mini, null);
}
function show(name: string) {
  const b = Ed.getBufferCreate(name);
  b.text = ''; b.evilState = 'emacs';
  Ed.setWindowBuffer(b);
  return b;
}

test('a breakpoint in a command an evaluation calls leaves the debugger its keys, and the command can ask after it', async () => {
  await Ed.whenIdle();
  show('key-reader-break');
  ev(`(define-command (key-reader-stop) (interactive) (set! key-reader-answer 'stopped) (set! key-reader-answer (y-or-n-p "After?")))
      (breakpoint 'key-reader-stop)`);
  try {
    let out = evaluate("(call-interactively 'key-reader-stop)");
    await turn(30);
    assert.equal(E.current.name, '*Backtrace*');
    await feed('c');
    assert.equal(E.prompt, 'After? (y or n) ');
    await feed('y');
    assert.ok(out.result);
    assert.equal(ev('key-reader-answer'), true);
    out = evaluate("(call-interactively 'key-reader-stop)");
    await turn(30);
    await feed('q');
    assert.equal(out.result, 'quit');
  } finally { dev.interrupt(); await turn(20); ev("(clear-breakpoint 'key-reader-stop)"); }
  await loopFree();
});

test('closing the frame an evaluation asks or waits in gives the keys to the frame that is left', async t => {
  await Ed.whenIdle();
  const model = () => Ed.makeFrame(null, { buffer: show('key-reader-frames'), backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  const stays = model();
  t.after(() => stays.destroy());
  L.CMD('key-reader-never', '', '', '', () => new Promise(() => {}));
  for (const form of ["(call-interactively 'key-reader-never)", '(y-or-n-p "Closing?")', '(completing-read "Closing: " (list "alpha"))']) {
    const closes = model();
    Ed.selectFrame(closes);
    const out = evaluate(form);
    await turn(30);
    closes.destroy();
    assert.equal(E.frame, stays);
    await turn(30);
    if (!form.includes('never')) assert.equal(out.result, 'quit', form);
    await loopFree();
    dev.interrupt(); // The command that never ends, now without the keys.
    await turn(20);
    assert.equal(out.result, 'quit', form);
  }
});

test('killing the buffer or closing the window an evaluation waits in leaves the keys usable', async () => {
  await Ed.whenIdle();
  L.CMD('key-reader-never', '', '', '', () => new Promise(() => {}));
  for (const close of [() => ev('(kill-buffer "key-reader-doomed")'), () => Ed.deleteWindow(E.sel)]) {
    Ed.splitWindow(E.sel, 'below');
    show('key-reader-doomed');
    const out = evaluate("(call-interactively 'key-reader-never)");
    await turn(30);
    close();
    await turn(20);
    await feed('C-g');
    assert.equal(out.result, 'quit');
    Ed.deleteOtherWindows(E.sel);
    await loopFree();
  }
});

test('killing the current buffer of an evaluation while it asks cancels it; no other buffer is edited', async () => {
  await Ed.whenIdle();
  const other = show('key-reader-other');
  const forms = ['(y-or-n-p "Insert?")', '(completing-read "Insert: " (list "alpha"))', '(ignore-errors (y-or-n-p "Insert?"))',
    '(guard (e (#t #t)) (y-or-n-p "Insert?"))', "(begin (call-interactively 'key-reader-ask) #t)"];
  for (const form of forms) {
    const doomed = show('key-reader-doomed');
    const out = evaluate(`(when ${form} (insert "oops"))`);
    await turn(30);
    assert.ok(E.mini || E.prompt, form);
    ev('(kill-buffer "key-reader-doomed")');
    await turn(30);
    assert.equal(out.result, 'quit', form);
    assert.notEqual(E.current, doomed);
    assert.equal(E.current.text.includes('oops') || other.text.includes('oops'), false, form);
    await loopFree();
    Ed.setWindowBuffer(other);
  }
  // Not shown yet: it waits for an open minibuffer.
  const doomed = show('key-reader-doomed');
  await keys('M-x');
  const out = evaluate('(when (y-or-n-p "Insert?") (insert "oops"))', doomed);
  await turn(20);
  ev('(kill-buffer "key-reader-doomed")');
  await turn(20);
  assert.equal(out.result, 'quit');
  await feed('C-g');
  await loopFree();
});

test('an evaluation may kill its own current buffer, also after asking, and go on', async () => {
  await Ed.whenIdle();
  show('key-reader-other');
  for (const form of ['(begin (kill-buffer (current-buffer)) 7)', '(begin (y-or-n-p "Kill?") (kill-buffer (current-buffer)) 7)']) {
    show('key-reader-doomed');
    const out = evaluate(form);
    await turn(30);
    if (E.prompt) await feed('y');
    assert.equal(out.result, '7', form);
    assert.equal(Ed.getBuffer('key-reader-doomed') ?? null, null);
    await loopFree();
  }
});

test('an evaluation cancelled at any moment of getting its turn takes no key', async () => {
  await Ed.whenIdle();
  for (const form of ['(y-or-n-p "Sure?")', '(completing-read "Sure: " (list "y"))', '(read-editor-key "Sure?")']) for (let depth = 0; depth < 12; depth++) {
    const b = show('key-reader-race');
    await Ed.whenIdle();
    const out = evaluate(form);
    const at = (n: number) => { if (n) queueMicrotask(() => at(n - 1)); else { dev.interrupt(); Ed.feedKey('y', true, undefined, true); } };
    at(depth);
    await turn(20);
    assert.equal(out.result, 'quit', `${form} ${depth}`);
    assert.equal(b.text, 'y', `${form} ${depth}`);
    await loopFree();
  }
});

test('an evaluation waits for a command it calls before its next expression', async () => {
  await Ed.whenIdle();
  const b = show('key-reader-lines');
  b.text = 'one\ntwo\nthree\n';
  let out = evaluate("(begin (call-interactively 'goto-line) (list (line-number-at-pos)))");
  await turn(20);
  assert.match(E.mini!.prompt, /Goto line/);
  assert.equal(out.result, undefined);
  await feed('3', 'RET');
  assert.equal(out.result, '(3)');
  out = evaluate("(begin (call-interactively 'goto-line) (call-interactively 'goto-line) (list (line-number-at-pos)))");
  await turn(20);
  await feed('1', 'RET', '2', 'RET');
  assert.equal(out.result, '(2)');
  await loopFree();
  // Where the evaluation cannot be suspended, a command that needs no wait still runs.
  out = evaluate("(sort (list 2 1) (lambda (a b) (call-interactively 'key-reader-probe) (< a b)))");
  await turn(20);
  assert.equal(out.result, '(1 2)');
  await loopFree();
});

test('an evaluation keeps its own current buffer over its questions, whatever the window shows', async () => {
  await Ed.whenIdle();
  const work = Ed.getBufferCreate('key-reader-work');
  L.CMD('key-reader-ex', '', '', '', () => ev('(%scheme-evaluate-frame-text key-reader-text list)'));
  for (const asks of ['(y-or-n-p "One?") (completing-read "Two: " (list "y"))', '(completing-read "One: " (list "y")) (y-or-n-p "Two?")',
    '(completing-read "One: " (list "y")) (completing-read "Two: " (list "y"))', '(y-or-n-p "One?") (yield-editor-input) (completing-read "Two: " (list "y"))'])
    for (const run of ['live', 'Ex']) {
      const text = `(with-current-buffer "key-reader-work" ${asks} (insert "marker"))`;
      const shown = show('key-reader-shown');
      work.text = '';
      if (run === 'live') evaluate(text);
      else { L.set('key-reader-text', text); Ed.deferCommand(() => Ed.callInteractively(L.intern('key-reader-ex'))); }
      await turn(30);
      for (let i = 0; i < 2; i++) {
        assert.ok(E.mini || E.prompt, `${run} ${asks}`);
        await feed(...E.mini ? ['y', 'RET'] : ['y']);
      }
      assert.deepEqual([shown.text, work.text], ['', 'marker'], `${run} ${asks}`);
      assert.equal(E.current, shown);
      await loopFree();
    }
});

test('a question of a command that host code runs is open as soon as it is asked', async () => {
  await Ed.whenIdle();
  let open = false;
  const answer = new Promise(resolve => Ed.deferCommand(async () => {
    const asked = Ed.callWithEditorIO(L.intern('y-or-n-p'), ['Sure?']);
    open = E.prompt !== null;
    Ed.feedKey('y');
    resolve(await asked);
  }));
  assert.equal(await answer, true);
  assert.equal(open, true);
  await loopFree();
});

test('after a change hook killed the buffer inside a scope the next key goes to the window on the screen', async () => {
  await Ed.whenIdle();
  const other = show('key-reader-other');
  for (const scope of ['save-excursion', 'with-current-buffer (current-buffer)']) {
    show('key-reader-doomed');
    ev(`(begin (define (key-reader-kill . _) (remove-hook! 'after-change-functions key-reader-kill) (kill-buffer "key-reader-doomed"))
          (define-command (key-reader-doom) "" (interactive) (add-hook! 'after-change-functions key-reader-kill) (${scope} (insert "a"))))`);
    await feed('<cmd:key-reader-doom>');
    assert.equal(Ed.getBuffer('key-reader-doomed') ?? null, null, scope);
    await feed('x');
    assert.deepEqual([E.current, other.text], [other, 'x'], scope);
    ev('(erase-buffer)');
  }
  await loopFree();
});

test('an evaluation whose buffer is killed while it waits goes on nowhere, also after the answer', async () => {
  await Ed.whenIdle();
  const other = show('key-reader-other');
  Ed.blockingEditorPrimitive('key-reader-sleep', '', '', () => turn(40));
  for (const form of [
    `(completing-read "Pick: " (list "y") #f #t "" (list (cons 'on-exit (lambda (choice) (kill-buffer "key-reader-doomed")))))`,
    '(key-reader-sleep)', '(unwind-protect (key-reader-sleep) (insert "cleanup"))']) {
    show('key-reader-doomed');
    const out = evaluate(`(begin ${form} (insert "marker"))`);
    await turn(10);
    if (E.mini) await feed('y', 'RET'); else ev('(kill-buffer "key-reader-doomed")');
    await turn(60);
    assert.equal(Ed.getBuffer('key-reader-doomed') ?? null, null);
    assert.equal(out.result, 'quit', form);
    assert.deepEqual([E.current, other.text], [other, ''], form);
    await loopFree();
  }
  // Killed while the debugger shows the evaluation: that stays, and continuing it leaves the screen's buffer alone.
  show('key-reader-doomed');
  const paused = evaluate('(begin (break) (insert "marker") (yield-editor-input) (insert "marker"))');
  await turn(20);
  assert.equal(E.current.name, '*Backtrace*');
  ev('(kill-buffer "key-reader-doomed")');
  await feed('c');
  assert.ok(paused.result);
  assert.deepEqual([E.current, other.text], [other, '']);
  await loopFree();
  // Killed while another one is current: coming back to it must not mean the buffer on the screen.
  show('key-reader-doomed');
  Ed.getBufferCreate('key-reader-work');
  const out = evaluate('(begin (with-current-buffer "key-reader-work" (y-or-n-p "Sure?")) (yield-editor-input) (insert "marker"))');
  await turn(20);
  ev('(kill-buffer "key-reader-doomed")');
  await feed('y');
  assert.ok(out.result);
  assert.deepEqual([E.current, other.text], [other, '']);
  await loopFree();
});

test('a question that still waits when its frame closes is not asked in another', async t => {
  await Ed.whenIdle();
  const model = () => Ed.makeFrame(null, { buffer: show('key-reader-frames'), backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  const stays = model();
  t.after(() => stays.destroy());
  for (const form of ['(y-or-n-p "Proceed?")', "(begin (call-interactively 'key-reader-ask) (y-or-n-p \"Proceed?\"))"]) {
    const closes = model();
    Ed.selectFrame(closes);
    await feed('M-x');
    assert.ok(E.mini);
    const out = evaluate(form);
    await turn(20);
    closes.destroy();
    await turn(30);
    assert.equal(E.frame, stays);
    assert.equal(out.result, 'quit', form);
    await loopFree();
  }
});

test('keys typed ahead wait for the next question over a pause for input or for other work, not over a wait', async () => {
  await Ed.whenIdle();
  const b = show('key-reader-ahead');
  for (const between of ['(yield-editor-input)', '(let loop ((i 0)) (if (< i 400000) (loop (+ i 1))))', '(begin (yield-editor-input) (yield-editor-input))']) {
    const out = evaluate(`(let* ((one (y-or-n-p "One?")) (pause ${between}) (two (y-or-n-p "Two?"))) (list one two))`);
    await turn(20);
    await feed('y', 'n');
    for (let i = 0; i < 600 && !out.result; i++) await turn(50); // on a loaded machine the loop takes long
    assert.equal(out.result, '(#t #f)', between);
    assert.equal(b.text, '', between);
    await loopFree();
  }
  Ed.blockingEditorPrimitive('key-reader-sleep', '', '', () => turn(200));
  const before = hits(), out = evaluate('(begin (y-or-n-p "Go?") (key-reader-sleep) 7)');
  await turn(20);
  await feed('y', '<f17>');
  assert.deepEqual([hits(), out.result], [before + 1, undefined], 'a wait gives the keys back');
  await turn(250);
  assert.equal(out.result, '7');
  // Nor does a loop without a question keep them from C-g.
  const endless = evaluate('(begin (y-or-n-p "Go?") (let loop () (yield-editor-input) (loop)))');
  await turn(20);
  await feed('y', '<f17>', 'C-g');
  await turn(30);
  assert.equal(endless.result, 'quit');
  await loopFree();
});

test('C-g is an ordinary key to read-editor-key in an evaluation', async () => {
  await Ed.whenIdle();
  const out = evaluate('(vector-ref (read-editor-key "Key: ") 0)');
  await turn(20);
  await feed('C-g');
  assert.equal(out.result, '"C-g"');
  await loopFree();
});

test('C-g typed after the key a read-editor-key takes stops the evaluation', async () => {
  await Ed.whenIdle();
  const out = evaluate('(begin (read-editor-key "Key: ") (let loop () (loop)))');
  await turn(20);
  try {
    await feed('x', 'C-g');
    await turn(50);
    assert.equal(out.result, 'quit');
  } finally { dev.interrupt(); await turn(30); }
  await loopFree();
});

ev(`(define key-reader-log '())
    (define (key-reader-pick)
      (%read-live-candidates "Live: " "key-reader" '#(#("" #()))
        (lambda (publish status)
          (publish '#(#(0 #(#("alpha" "alpha" "alpha")))))
          (status "ready")
          (set! key-reader-log (cons 'setup key-reader-log))
          (lambda () (set! key-reader-log (cons 'cleanup key-reader-log))))
        '()))`);

test('a live picker starts its producer once its minibuffer is open, for an evaluation and for a guest', async () => {
  await Ed.whenIdle();
  const picks = async (what: string) => {
    assert.equal(E.mini?.prompt, 'Live: ', what);
    assert.deepEqual([Ed.miniCandidates(), E.mini.status, ev('(format #f "~a" key-reader-log)')], [['alpha'], ' [ready]', '(setup)'], what);
    await feed('RET');
    assert.equal(ev('(format #f "~a" key-reader-log)'), '(cleanup setup)', what);
  };
  for (const form of ['(key-reader-pick)', '(begin (y-or-n-p "Go?") (key-reader-pick))']) {
    ev("(set! key-reader-log '())");
    const out = evaluate(form);
    await turn(20);
    if (E.prompt) await feed('y');
    await picks(form);
    assert.equal(out.result, '"alpha"');
    await loopFree();
  }
  ev("(set! key-reader-log '())");
  const cmd = waitingCommand('key-reader-wait', '<f20>', '#t');
  await cmd.parked;
  const task = settle(Ed.callWithEditorIO(ev('key-reader-pick'), []));
  await turn(20);
  await picks('guest');
  assert.equal(await task, 'returned alpha');
  cmd.resume();
  await turn(30);
  await loopFree();
});

test('the project file picker lists files after another question of the same evaluation', async () => {
  await Ed.whenIdle();
  Ed.Store.set('key-reader-project.txt', 'text');
  const out = evaluate('(begin (y-or-n-p "Go?") (picker--project-file-arguments))');
  await turn(20);
  await feed('y');
  assert.ok(E.mini);
  await turn(50);
  assert.ok(Ed.miniCandidates().includes('key-reader-project.txt'), String(Ed.miniCandidates()));
  await feed('C-g');
  assert.equal(out.result, 'quit');
  await loopFree();
});

test('an error from the producer of a live picker closes the picker and is the error of the evaluation', async () => {
  await Ed.whenIdle();
  const out = evaluate(`(%read-live-candidates "Live: " "key-reader" '#(#("" #())) (lambda (publish status) (error "No producer")) '())`);
  await turn(30);
  assert.match(String(out.result), /No producer/);
  await loopFree();
});

test('a question that still waits when another frame is selected is not asked there', async t => {
  await Ed.whenIdle();
  const model = () => Ed.makeFrame(null, { buffer: show('key-reader-frames'), backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  const asks = model(), other = model();
  t.after(() => { asks.destroy(); other.destroy(); });
  for (const form of ['(y-or-n-p "Proceed?")', '(key-reader-pick)', '(read-file-name "File: ")',
    `(%brain-read-node "Document: " "" '#() '#() (lambda (text publish flash) #f) (lambda (row) "") (lambda () #f))`]) {
    Ed.selectFrame(asks);
    await feed('M-x');
    assert.ok(E.mini);
    const out = evaluate(form);
    await turn(20);
    Ed.selectFrame(other);
    await loopFree();
    assert.equal(out.result, 'quit', form);
  }
});

test('an escape called by a command that the evaluation waits for returns from its call', async () => {
  await Ed.whenIdle();
  ev(`(define key-reader-escape #f)
      (define-command (key-reader-escapes name) (interactive "sName: ") (key-reader-escape (list 'escaped name)))`);
  const out = evaluate(`(list 'got (call/cc (lambda (k)
    (set! key-reader-escape k) (call-interactively 'key-reader-escapes) 'returned)))`);
  await turn(20);
  await feed('a');
  await feed('RET');
  await turn(20);
  assert.equal(out.result, '(got (escaped "a"))');
  await loopFree();
});

test('an escape that a change function calls is reported in words', async () => {
  await Ed.whenIdle();
  show('key-reader-change');
  const value = ev(`(call/cc (lambda (k)
    (add-hook! 'after-change-functions (lambda (beg end old) (k 'escaped)))
    (insert "x") 'inserted))`);
  assert.equal(value, L.intern('inserted'));
  assert.match(E.echo, /^Error in after-change-functions .*: Escape procedure called outside its extent; removed it from the hook$/);
});
