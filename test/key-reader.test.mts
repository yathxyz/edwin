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
function evaluate(text: string) {
  const out: { result?: string } = {};
  assert.ok(dev.evaluate({ text, onResult: (r: Edwin) => { out.result = r.quit ? 'quit' : r.error ?? r.printed; } }));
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
