// The host write interface Scheme asks version-control writes through (src/vc-write.ts, delivery row 2 of
// docs/design/vc-writes-in-scheme.md), in the headless runtime, with real git from PATH through Ed.proc over
// fake-proc.mts's host.proc, in throwaway repositories under a throwaway HOME. The kinds production
// registers are tested with their commands (vc-jj-ops, vc-jj-rewrite, vc-jj-remote, vc-git-refs); these tests
// register test-only Git kinds from host code (Scheme cannot reach Ed.vcWriteOps) that write refs with git
// update-ref. Under the direct evaluator the waiting primitives give cannot-block; everything else
// runs under the generator evaluator. One Edwin per process, so the cases run in order.
// Run: node --test test/vc-write.test.mts, and with EDWIN_TEST_MODE=gen
import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startEdwin, type Edwin, type NodeHost } from './headless.mts';
import { fakeProc, type FakeProc } from './fake-proc.mts';
import { installVcPathIdentities } from './vc-test-helpers.mts';

const GEN = process.env.EDWIN_TEST_MODE === 'gen';
const ed = await startEdwin({ mode: GEN ? 'gen' : 'direct' });
const { Ed, E } = ed;
ed.eval('(set! corfu-auto #f)');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-vc-write-')));
const HOME = path.join(root, 'home');
fs.mkdirSync(path.join(HOME, '.config'), { recursive: true });
Object.assign(process.env, {
  HOME, XDG_CONFIG_HOME: path.join(HOME, '.config'), GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
  JJ_USER: 'Test', JJ_EMAIL: 'test@example.invalid', JJ_TIMESTAMP: '2026-01-01T00:00:00+00:00',
});
for (const k of ['JJ_CONFIG', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_PARAMETERS']) delete process.env[k];
after(() => { fs.rmSync(root, { recursive: true, force: true }); });

const proc = fakeProc();
/* Exits of a child whose argv holds HOLD are held while HOLD is set, so a run can be caught between children;
   kills are recorded. */
let hold: { arg: string; exits: (() => void)[] } | null = null;
const killed: number[] = [];
{
  const spawn = proc.spawn.bind(proc), kill = proc.kill.bind(proc);
  proc.spawn = (argv, opts, on) => spawn(argv, opts, (kind, data) => {
    if (kind === 'exit' && hold && argv.includes(hold.arg)) hold.exits.push(() => on(kind, data)); else on(kind, data);
  });
  proc.kill = (id, signal) => { killed.push(id); return kill(id, signal); };
}
const host = ed.host as NodeHost & { proc?: FakeProc; files?: Edwin };
host.proc = proc;
host.files = {
  read(n: string) { try { return fs.readFileSync(n, 'utf8'); } catch (e) { return null; } },
  exists: (n: string) => fs.existsSync(n), resolve: (n: string) => path.resolve(root, n), truename: (n: string) => n, label: (n: string) => n,
  write(n: string, text: string) { fs.writeFileSync(n, text); return true; }, remove() { throw new Error('not here'); }, list: () => [] as string[], cwd: root,
  tree: {
    names: (d: string) => fs.readdirSync(d),
    entry(p: string) {
      let st: fs.Stats;
      try { st = fs.lstatSync(p); } catch (e) { return null; }
      return { kind: st.isDirectory() ? 'dir' : st.isFile() ? 'file' : st.isSymbolicLink() ? 'link' : 'other', size: st.size, mtime: Math.floor(st.mtimeMs), mode: st.mode & 0o7777 };
    },
  },
};
installVcPathIdentities(host.files, Ed);

const git = (cwd: string, ...args: string[]) => {
  try { return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000, encoding: 'utf8' }); }
  catch (e) { return String((e as { stdout?: string }).stdout || ''); }
};
const rev = (cwd: string, r: string) => git(cwd, 'rev-parse', '--verify', '--quiet', r).trim();
const repo = (name: string) => {
  const d = path.join(root, name);
  fs.mkdirSync(d, { recursive: true });
  git(d, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(d, 'a.txt'), `${name}\n`);
  git(d, 'add', '.'); git(d, 'commit', '-q', '-m', 'first');
  git(d, 'update-ref', 'refs/witness', 'HEAD');
  return d;
};
const work = repo('work'), other = repo('other');
const HEAD = rev(work, 'HEAD');

const keys = async (k: string) => { await ed.keys(k); await Ed.vcDisplayCheck(E.current); };
const until = async (ok: () => boolean, what: string) => {
  for (const t = Date.now(); !ok(); await new Promise(r => setTimeout(r, 10))) if (Date.now() - t > 20000) assert.fail(`timed out waiting for ${what}`);
  await Ed.whenIdle();
};
const question = async (p: string) => { await until(() => E.prompt === p + ' (y or n) ', `the question ${JSON.stringify(p)} (now ${JSON.stringify(E.prompt)})`); };
/* The status buffer of DIR, selected, point on its Head line (the commit HEAD names). */
const status = async (dir: string) => {
  const b = Ed.getBufferCreate(`a.txt (${path.basename(dir)})`); b.file = path.join(dir, 'a.txt'); Ed.setWindowBuffer(b);
  await keys('SPC g g');
  assert.equal(E.current.mode, 'git-status-mode');
  E.current.pt = 0;
  return E.current;
};
const S = (src: string) => ed.eval(src);
const sym = (s: string) => ed.L.intern(s);
/* Scheme PROC called in a task of its own, as a command's thread is. */
const task = (name: string, ...args: unknown[]) => Ed.callWithEditorIO(sym(name), args);
const kind = (o: unknown) => { const k = ed.L.call('vc-outcome-kind', [o]); return k === false ? false : (k as { name: string }).name; };
const text = (o: unknown) => ed.L.call('vc-outcome-text', [o]) as string;
const writes = (n: number) => proc.calls.slice(n).filter(c => c.argv.includes('update-ref')).map(c => c.argv.slice(c.argv.indexOf('update-ref')));

/* ---------- the test-only operation kinds ---------- */
let gate = Promise.withResolvers<void>(), refreshed = 0, refreshFails = false;
/* Each names its ref from one option, a symbol; the witness is refs/witness as it was at prepare. The starting key
   counts only for the command a kind names: these are run by t-command (below). */
const prepared: unknown[] = [];
const op = (cls: VcClass, extra: Partial<Op> = {}): Op => ({
  backend: 'git', operands: ['commit'], command: 't-command', ...extra,
  async prepare(_repo: unknown, [c]: { value: string; label: string }[], [name]: unknown[]) {
    if (!(name instanceof (ed.L.Sym as typeof Object))) throw new ed.L.SchemeError('user-error', 'A symbol names the ref', []);
    const ref = `refs/tags/${(name as { name: string }).name}`, witness = rev(work, 'refs/witness');
    prepared.push(c.value);
    return {
      class: cls, name: `test ${cls}`, remote: extra.outward,
      question: `${cls === 'plain' ? 'Tag' : cls === 'outward' ? 'Send' : 'Move'} ${c.label} to ${ref}?`,
      witness: async () => rev(work, 'refs/witness') === witness,
      run: (child: (args: string[]) => Promise<unknown>) => child(['update-ref', ref, c.value, ...cls === 'plain' ? [''] : []]),
    };
  },
});
type VcClass = 'plain' | 'outward' | 'destructive';
type Op = { backend: string; operands: string[]; command?: string; outward?: boolean; prepare: Function };
Object.assign(Ed.vcWriteOps, {
  'test-tag': op('plain'),
  'test-move': op('destructive'),
  'test-send': op('outward', { outward: true }),
  'test-two': op('plain', { operands: ['commit', 'commit'] }),
  /* Two children: refs/tags/<name>-a, then refs/tags/<name>-b. */
  'test-send-two': { backend: 'git', operands: ['commit'], command: 't-command', outward: true, async prepare(_r: unknown, [c]: { value: string; label: string }[], [name]: { name: string }[]) {
    return { class: 'outward', name: 'test send two', remote: true, question: `Send ${c.label} twice?`, witness: async () => true,
      run: async (child: (args: string[]) => Promise<{ code: number | null }>) => {
        const first = await child(['update-ref', `refs/tags/${name.name}-a`, c.value]);
        return first.code === 0 ? child(['update-ref', `refs/tags/${name.name}-b`, c.value]) : first;
      } };
  } },
  /* A question the kind words badly: the host refuses the plan. */
  'test-bad-question': { backend: 'git', operands: ['commit'], async prepare(_r: unknown, _c: unknown, [q]: string[]) {
    return { class: 'destructive', name: 'bad question', question: q, witness: async () => true, run: async () => ({ kind: 'done', text: '' }) };
  } },
  /* git add: a write Vc.start isolates through the host's gitView, which a test can take away. */
  'test-add': { backend: 'git', operands: ['commit'], async prepare() {
    return { class: 'plain', name: 'test add', witness: async () => true, run: (child: (args: string[]) => Promise<unknown>) => child(['add', '--', 'a.txt']) };
  } },
  /* A run that waits for the test to open its gate; its refresh is counted, or fails when refreshFails is set. */
  'test-said': { backend: 'git', operands: ['commit'], async prepare() {
    return { class: 'plain', name: 'test said', witness: async () => true,
      refresh: async () => { refreshed++; if (refreshFails) throw new Error('the refresh broke'); },
      run: async () => { await gate.promise; return { kind: 'done', text: 'said by the host' }; } };
  } },
  /* A jj kind that only records what it was given: no jj write is part of row 2. */
  'test-jj': { backend: 'jj', operands: ['change'], async prepare(_r: unknown, [c]: { value: string }[]) {
    prepared.push(c.value);
    return { class: 'plain', name: 'test jj', witness: async () => true, run: async () => ({ kind: 'done', text: 'nothing written' }) };
  } },
});

S(`(define (t-target) (vc-write-target (current-buffer) 'commit))
   (define (t-prepare op targets . options) (vc-write-prepare (current-buffer) op targets options))
   (define (t-run op name) (vc-write-run (current-buffer) op (list (t-target)) (list name)))
   (define (t-commit p) (vc-write-commit! p 'apply))
   (define (t-hold op) (set! t-plan (t-prepare op (list (t-target)) 'held)) (t-park) (vc-write-commit! t-plan 'apply))
   (define (t-ask op q) (set! t-plan (t-prepare op (list (t-target)) 'moved))
     (let ((a (%vc-write-answer t-plan q))) (vc-write-commit! t-plan a)))
   (define t-plan #f) (define t-result #f)`);
/* BODY run as a cooperative command started by a device key, as a user's command is: its value lands in t-result. */
const command = async (body: string) => {
  S(`(set! t-result #f)
     (define-command (t-command) (interactive) (set! t-result (list (begin ${body}))))
     (set-command-cooperative! 't-command)
     (global-set-key "<f16>" 't-command)`);
  await ed.keys('<f16>');
};
/* A remote plan ends pending once it starts; the host says its outcome when the run ends (src/vc-write.ts). */
const messages = () => Ed.getBuffer('*Messages*').text;
const { Vc } = globalThis as unknown as { Vc: { busy: Map<string, string> } };
const result = async () => { await until(() => S('t-result') !== false, 'the command'); return ed.L.arr(S('t-result'))[0] as unknown; };
/* A primitive that parks the calling task until the test releases it. */
let parked = Promise.withResolvers<void>(), resume = Promise.withResolvers<boolean>();
Ed.blockingEditorPrimitive('t-park', '', '', () => { parked.resolve(); return resume.promise; });
const park = () => { parked = Promise.withResolvers<void>(); resume = Promise.withResolvers<boolean>(); return parked.promise; };

if (!GEN) {
  test('direct: prepare, run and choose give cannot-block; targets are issued at once', async () => {
    const b = await status(work), t = ed.L.call('vc-write-target', [b, sym('commit')]);
    assert.throws(() => ed.L.call('vc-write-prepare', [b, sym('test-tag'), ed.L.list(t), false]), (e: { kind?: string }) => e.kind === 'cannot-block');
    assert.throws(() => S(`(vc-write-run (current-buffer) 'test-tag (list (t-target)) '(x))`), (e: { kind?: string }) => e.kind === 'cannot-block');
    assert.throws(() => ed.L.call('vc-write-choose', [b, sym('commit'), 'Which']), (e: { kind?: string }) => e.kind === 'cannot-block');
    assert.equal(rev(work, 'refs/tags/x'), '');
    assert.equal(ed.L.call('%vc-write-question', [t]), false, 'a target is no plan');
    assert.equal(kind(t), false);
  });
} else {
  test('a plain write runs once: done, the ref written, and a second commit! of the plan refused', async () => {
    await status(work);
    const n = proc.calls.length;
    S(`(define (t-twice)
         (set! t-plan (t-prepare 'test-tag (list (t-target)) 'plain-1))
         (let ((first (vc-write-commit! t-plan (if (%vc-write-question t-plan) #f 'apply))))
           (list first (vc-write-commit! t-plan 'apply))))`);
    const [first, second] = ed.L.arr(await task('t-twice')) as unknown[];
    assert.equal(kind(first), 'done', text(first));
    assert.equal(rev(work, 'refs/tags/plain-1'), HEAD);
    assert.equal(kind(second), 'refused');
    assert.match(text(second), /already used or retired/);
    assert.deepEqual(writes(n), [['update-ref', 'refs/tags/plain-1', HEAD, '']]);
    assert.equal(prepared.at(-1), HEAD, 'the target carried the full commit id of the Head row');
  });

  test('vc-write-run: the Scheme helper composes prepare, question and commit!', async () => {
    await status(work);
    const r = await task('t-run', sym('test-tag'), sym('plain-2'));
    assert.equal(kind(r), 'done', text(r));
    assert.equal(rev(work, 'refs/tags/plain-2'), HEAD);
  });

  test('a target from another view or repository, an older listing, a made-up value or the wrong kind is refused', async () => {
    const elsewhere = await status(other);
    S('(define t-foreign (t-target))');
    await status(work);
    const n = proc.calls.length;
    const refused = async (targets: string, why: RegExp) => {
      const r = await task('t-prepare', sym('test-tag'), S(targets), sym('never'));
      assert.equal(kind(r), 'refused', `${targets}: ${kind(r) ? text(r) : 'a plan'}`);
      assert.match(text(r), why);
    };
    await refused('(list t-foreign)', /Not a target this view issued/);
    S('(define t-old (t-target))');
    await keys('g r');
    await refused('(list t-old)', /Not a target this view issued/);
    for (const made of [`(list "${HEAD}")`, "(list 'HEAD)", '(list (vector 1))', '(list #f)', "'()", '(list (t-target) (t-target))', '(t-target)'])
      await refused(made, /target/);
    S("(define t-stash-kind (vc-write-target (current-buffer) 'stash))");
    assert.equal(S('t-stash-kind'), false, 'no stash on the Head row');
    assert.equal(writes(n).length, 0);
    assert.ok(Ed.bufferLive(elsewhere));
    assert.throws(() => S("(vc-write-target (current-buffer) 'argv)"), /Unknown target kind/);
    const scratch = Ed.getBufferCreate('*not a view*'); Ed.setWindowBuffer(scratch);
    assert.throws(() => S("(vc-write-target (current-buffer) 'commit)"), /Not a Git or JJ view/);
  });

  test('Scheme names no executable, argv, environment, config or path: only a registered kind and bounded options', async () => {
    await status(work);
    const n = proc.calls.length;
    for (const [op, options] of [
      ['git', "'(x)"], ['update-ref', "'(x)"], ['toString', "'(x)"], ['__proto__', "'(x)"],
      ['test-tag', "'(x \"-c\" \"core.hooksPath=/tmp\" \"GIT_DIR=/\" \"/etc/passwd\" x x x x)"],
      ['test-tag', "(list (list \"update-ref\"))"], ['test-tag', '(list 42)'], ['test-tag', `(list "a\\x0;b")`],
      ['test-tag', `(list (make-string 1025 #\\a))`], ['test-tag', "'x"],
    ] as const) {
      const r = await task('vc-write-prepare', E.current, sym(op), S('(list (t-target))'), S(options));
      assert.equal(kind(r), 'refused', `${op} ${options}`);
    }
    /* Text that passes the bounds still only reaches the kind's own prepare, which here wants a symbol. */
    const r = await task('vc-write-prepare', E.current, sym('test-tag'), S('(list (t-target))'), S('(list "--upload-pack=x")'));
    assert.equal(kind(r), 'refused');
    assert.equal(writes(n).length, 0);
  });

  test('more than 16 plans in one task is refused; ending the task retires the rest', async () => {
    await status(work);
    S(`(define (t-many)
         (let loop ((k 0) (plans '()))
           (if (= k 17) (reverse plans)
               (loop (+ k 1) (cons (t-prepare 'test-tag (list (t-target)) 'many) plans)))))`);
    const plans = ed.L.arr(await task('t-many')) as unknown[];
    assert.deepEqual(plans.slice(0, 16).map(kind), Array(16).fill(false));
    assert.equal(kind(plans[16]), 'refused');
    assert.match(text(plans[16]), /More than 16/);
    const late = await task('t-commit', plans[0]);
    assert.equal(kind(late), 'refused', 'a plan outlives its task in no other task');
    assert.match(text(late), /already used or retired/, 'retired when its task ended, not only foreign to this one');
    assert.equal(rev(work, 'refs/tags/many'), '');
  });

  test('a plan used by another task, or after the input generation or the listing changed, is refused', async () => {
    const b = await status(work), n = proc.calls.length;
    let waiting = park(), run = task('t-hold', sym('test-tag'));
    await waiting;
    const thief = await task('t-commit', S('t-plan'));
    assert.equal(kind(thief), 'refused');
    assert.match(text(thief), /another task/);
    resume.resolve(true);
    assert.equal(kind(await run), 'done', 'the owner still has it');
    git(work, 'update-ref', '-d', 'refs/tags/held');

    waiting = park(); run = task('t-hold', sym('test-tag'));
    await waiting;
    Ed.setWindowBuffer(Ed.getBufferCreate('*elsewhere*')); Ed.setWindowBuffer(b);
    resume.resolve(true);
    let r = await run;
    assert.equal(kind(r), 'refused', text(r));

    waiting = park(); run = task('t-hold', sym('test-tag'));
    await waiting;
    await keys('g r');
    resume.resolve(true);
    r = await run;
    assert.equal(kind(r), 'refused', text(r));
    assert.equal(rev(work, 'refs/tags/held'), '');
    assert.deepEqual(writes(n), [['update-ref', 'refs/tags/held', HEAD, '']]);
  });

  test('a plan left unused while its view is killed is refused afterwards, and nothing is written', async () => {
    const b = await status(work), n = proc.calls.length, waiting = park(), run = task('t-hold', sym('test-tag'));
    await waiting;
    ed.L.call('kill-buffer', [b]);
    resume.resolve(true);
    const r = await run;
    assert.equal(kind(r), 'refused', text(r));
    assert.match(text(r), /already used or retired/);
    assert.deepEqual(writes(n), []);
  });

  test('vc-write-choose: a typed revision becomes the commit it names; text that names none is refused', async () => {
    await status(work);
    const n = proc.calls.length;
    await command("(vc-write-run (current-buffer) 'test-tag (list (vc-write-choose (current-buffer) 'commit \"Tag which commit\")) '(chosen))");
    await until(() => (E.mini && E.mini.prompt) === 'Tag which commit: ', 'the prompt');
    await ed.type('main^{commit}\n');
    const r = await result();
    assert.equal(kind(r), 'done', text(r));
    assert.equal(prepared.at(-1), HEAD, 'the plan got the full hash, not the text typed');
    assert.equal(rev(work, 'refs/tags/chosen'), HEAD);
    await command("(vc-write-choose (current-buffer) 'commit \"Tag which commit\")");
    await until(() => !!E.mini, 'the prompt');
    await ed.type('--output=/tmp/x\n');
    await Ed.whenIdle();
    assert.equal(S('t-result'), false, 'no target');
    assert.match(Ed.getBuffer('*Messages*').text, /Not a commit: --output=\/tmp\/x/);
    assert.deepEqual(writes(n), [['update-ref', 'refs/tags/chosen', HEAD, '']]);
    await command("(vc-write-choose (current-buffer) 'stash \"Which stash\")");
    await Ed.whenIdle();
    assert.equal(S('t-result'), false);
    assert.match(Ed.getBuffer('*Messages*').text, /No stash to choose from in a Git view/);
  });

  test('a witness that changed after the plan gives stale and writes nothing', async () => {
    await status(work);
    const n = proc.calls.length, waiting = park(), run = task('t-hold', sym('test-tag'));
    await waiting;
    git(work, 'commit', '-q', '--allow-empty', '-m', 'meanwhile'); git(work, 'update-ref', 'refs/witness', 'HEAD');
    resume.resolve(true);
    const r = await run;
    assert.equal(kind(r), 'stale', text(r));
    assert.equal(rev(work, 'refs/tags/held'), '');
    assert.deepEqual(writes(n), []);
    git(work, 'reset', '-q', '--soft', HEAD); git(work, 'update-ref', 'refs/witness', HEAD);
  });

  test('a destructive write asks its exact question: a changed question is refused, n declines, y runs', async () => {
    await status(work);
    const q = `Move ${HEAD.slice(0, 7)} to refs/tags/moved?`;
    S("(define (t-question op) (%vc-write-question (t-prepare op (list (t-target)) 'moved)))");
    assert.equal(await task('t-question', sym('test-move')), q);
    assert.equal(await task('t-question', sym('test-tag')), false, 'plain asks nothing');
    const n = proc.calls.length;
    for (const forged of [q.slice(0, -1) + '!', q + ' ', q.toUpperCase()]) {
      await command(`(t-ask 'test-move ${JSON.stringify(forged)})`);
      const r = await result();
      assert.equal(kind(r), 'refused', forged);
      assert.equal(E.prompt ?? null, null, 'nothing was asked');
    }
    await command(`(t-ask 'test-move ${JSON.stringify(q)})`);
    await question(q); await keys('n');
    let r = await result();
    assert.equal(kind(r), 'declined', text(r));
    await command(`(t-ask 'test-move ${JSON.stringify(q)})`);
    await question(q); await keys('y');
    r = await result();
    assert.equal(kind(r), 'done', text(r));
    assert.equal(rev(work, 'refs/tags/moved'), HEAD);
    assert.deepEqual(writes(n), [['update-ref', 'refs/tags/moved', HEAD]]);
    /* The answer is for its plan alone and once. */
    await command(`(let* ((p (t-prepare 'test-move (list (t-target)) 'moved))
                          (a (%vc-write-answer p (%vc-write-question p)))
                          (p2 (t-prepare 'test-move (list (t-target)) 'moved)))
                     (list (vc-write-commit! p2 a) (vc-write-commit! p a) (vc-write-commit! p a)))`);
    await question(q); await keys('y');
    assert.deepEqual((ed.L.arr(await result()) as unknown[]).map(kind), ['refused', 'done', 'refused']);
    S("(define (t-apply-destructive) (vc-write-commit! (t-prepare 'test-move (list (t-target)) 'moved) 'apply))");
    assert.equal(kind(await task('t-apply-destructive')), 'refused', 'apply is no answer to a question');
  });

  test('the host decides consent by class: outward runs on the starting key, asks once it is spent; destructive asks even on it', async () => {
    await status(work);
    const send = `Send ${HEAD.slice(0, 7)} to refs/tags/sent?`, move = `Move ${HEAD.slice(0, 7)} to refs/tags/sent?`;
    await command("(t-run 'test-send 'sent)");
    let r = await result();
    assert.equal(kind(r), 'pending', text(r));
    assert.equal(E.prompt ?? null, null, 'nothing was asked');
    await until(() => rev(work, 'refs/tags/sent') === HEAD && !Vc.busy.size, 'the send to end');
    git(work, 'update-ref', '-d', 'refs/tags/sent');

    /* The starting key is taken once: a second outward plan of the same command asks. */
    await command("(vc-write-cancel! (t-prepare 'test-send (list (t-target)) 'sent)) (t-run 'test-send 'sent)");
    await question(send); await keys('y');
    assert.equal(kind(await result()), 'pending');
    await until(() => rev(work, 'refs/tags/sent') === HEAD && !Vc.busy.size, 'the send to end');
    git(work, 'update-ref', '-d', 'refs/tags/sent');

    await command("(t-run 'test-move 'sent)");
    await question(move); await keys('n');
    assert.equal(kind(await result()), 'declined');
    assert.equal(rev(work, 'refs/tags/sent'), '');
  });

  test('killing the view while a plan waits for its answer gives cancelled', async () => {
    const b = await status(work), q = `Move ${HEAD.slice(0, 7)} to refs/tags/moved?`;
    git(work, 'update-ref', '-d', 'refs/tags/moved');
    const n = proc.calls.length;
    await command(`(t-ask 'test-move ${JSON.stringify(q)})`);
    await question(q);
    ed.L.call('kill-buffer', [b]);
    const r = await result();
    assert.equal(kind(r), 'cancelled', text(r));
    assert.deepEqual(writes(n), []);
    assert.equal(rev(work, 'refs/tags/moved'), '');
  });

  test('vc-write-cancel! ends an unused plan; commit! with #f is cancelled', async () => {
    await status(work);
    S(`(define (t-cancel) (let ((p (t-prepare 'test-tag (list (t-target)) 'never)))
                            (list (vc-write-cancel! p) (vc-write-commit! p 'apply) (vc-write-cancel! p))))`);
    const [cancelled, after, again] = ed.L.arr(await task('t-cancel')) as unknown[];
    assert.equal(cancelled, true);
    assert.equal(kind(after), 'refused');
    assert.equal(again, false);
    S(`(define (t-decline) (vc-write-commit! (t-prepare 'test-tag (list (t-target)) 'never) #f))`);
    assert.equal(kind(await task('t-decline')), 'cancelled');
    assert.equal(rev(work, 'refs/tags/never'), '');
  });

  test('outcome kinds stay distinct: a write git refuses is failed; text is bounded and has no control characters', async () => {
    await status(work);
    git(work, 'update-ref', 'refs/tags/taken', HEAD);
    const r = await task('t-run', sym('test-tag'), sym('taken'));
    assert.equal(kind(r), 'failed', text(r));
    assert.ok(!/[\x00-\x09\x0b-\x1f\x7f]/.test(text(r)));
    const two = await task('t-prepare', sym('test-two'), S('(list (t-target))'), sym('x'));
    assert.equal(kind(two), 'refused');
    assert.match(text(two), /takes 2 targets/);
    assert.throws(() => S('(vc-outcome-text 1)'), /outcome/);
  });

  test('a jj log issues the change on point\'s line as a jj target; a Git kind gets none from it', async () => {
    const ws = path.join(root, 'ws');
    fs.mkdirSync(ws);
    execFileSync('jj', ['git', 'init'], { cwd: ws, stdio: 'ignore' });
    execFileSync('jj', ['describe', '-m', 'first'], { cwd: ws, stdio: 'ignore' });
    const commit = execFileSync('jj', ['log', '--no-graph', '-r', '@', '-T', 'commit_id'], { cwd: ws, encoding: 'utf8' }).trim();
    const b = Ed.getBufferCreate('a.txt (ws)'); b.file = path.join(ws, 'a.txt'); Ed.setWindowBuffer(b);
    await keys('SPC g g');
    assert.equal(E.current.mode, 'jj-log-mode');
    E.current.pt = Ed.lineStartB(E.current, 2);
    assert.equal(S("(vc-write-target (current-buffer) 'commit)"), false);
    const r = await task('t-prepare', sym('test-jj'), S("(list (vc-write-target (current-buffer) 'change))"));
    assert.equal(kind(r), false, kind(r) ? text(r) : '');
    assert.equal(prepared.at(-1), `commit_id(${commit})`);
    assert.equal(kind(await task('t-prepare', sym('test-tag'), S("(list (vc-write-target (current-buffer) 'change))"), sym('x'))), 'refused', 'a Git kind in a jj view');
  });

  test('a remote run cancelled between its children starts no further child and ends unknown', async () => {
    const b = await status(work), n = proc.calls.length;
    hold = { arg: 'refs/tags/pair-a', exits: [] };
    try {
      S(`(set! t-result #f)
         (define-command (t-command) (interactive) (set! t-result (list (t-run 'test-send-two 'pair))))
         (set-command-cooperative! 't-command) (global-set-key "<f16>" 't-command)`);
      Ed.feedKey('<f16>', true, undefined, true); // not ed.keys: that waits for the command, which waits for the child
      /* not until(): the command is not idle; bounded, so a question in the way fails rather than hangs */
      for (const t = Date.now(); !hold.exits.length; await new Promise(r => setTimeout(r, 10)))
        if (Date.now() - t > 20000) assert.fail(`timed out waiting for the first child (asked: ${JSON.stringify(E.prompt)})`);
      Ed.jobs.cancelOwner(b); // the job cancelled, the view kept
      for (const f of hold.exits) f();
    } finally { hold = null; }
    const r = await result();
    assert.equal(kind(r), 'pending', text(r));
    await until(() => /^process-error: .*the write may have happened: refresh the view$/m.test(messages()), 'unknown said');
    assert.equal(messages().match(/the write may have happened/g)?.length, 1, 'said once');
    assert.ok(killed.includes(proc.calls.find(c => c.argv.includes('refs/tags/pair-a'))!.id), 'the running child was killed');
    assert.deepEqual(writes(n).map(a => a[1]), ['refs/tags/pair-a'], 'no second child');
    assert.equal(rev(work, 'refs/tags/pair-b'), '');
    git(work, 'update-ref', '-d', 'refs/tags/pair-a');
  });

  test('a write refused inside Vc.start before any process exists keeps its own outcome, not unknown', async () => {
    await status(work);
    const gitView = proc.gitView;
    (proc as { gitView?: unknown }).gitView = undefined;
    try {
      S("(define (t-add) (vc-write-commit! (t-prepare 'test-add (list (t-target))) 'apply))");
      const o = await task('t-add');
      assert.equal(kind(o), 'failed', text(o));
      assert.match(text(o), /cannot isolate/);
    } finally { proc.gitView = gitView; }
  });

  /* A primitive's generator driven on a thread of the test's own, as the command runner drives it: each wait
     awaited, and, with QUIT, a quit thrown into the wait after it settled (an interrupt the runner takes on
     resuming), or EARLY, while it still waits (C-g during the write). */
  const thread = (name: string) => { const t = new ed.L.S.ThreadState(name); t.canSuspend = true; return t; };
  const on = <T,>(state: unknown, f: () => T): T => { const was = ed.L.S.switchTo(state); try { return f(); } finally { ed.L.S.switchTo(was); } };
  const drive = async (state: unknown, name: string, args: unknown[], quit?: unknown, early = false) => {
    const g = on(state, () => S(name).gen(args));
    let step = on(state, () => g.next());
    while (!step.done) {
      if (quit && early) { await new Promise(r => setTimeout(r, 20)); step = on(state, () => g.throw(quit)); continue; }
      const v = await step.value.promise;
      step = on(state, () => quit ? g.throw(quit) : g.next(v));
    }
    return step.value;
  };
  const said = () => Ed.getBuffer('*Messages*').text;
  const interrupt = () => new ed.L.SchemeError('command-interrupted', 'Scheme command interrupted', []);

  test('a quit that reaches commit! once it has the outcome: the host says it and reads the views again', async () => {
    await status(work);
    const a = thread('t-a'), plan = await drive(a, 'vc-write-prepare', [E.current, sym('test-said'), S('(list (t-target))'), false]);
    assert.equal(kind(plan), false);
    gate.resolve();
    const before = said().length, was = refreshed;
    await assert.rejects(drive(a, 'vc-write-commit!', [plan, sym('apply')], interrupt()), /interrupted/);
    await until(() => said().length > before, 'the outcome said');
    assert.match(said().slice(before), /said by the host/);
    assert.equal(refreshed, was + 1);
  });

  test('a refresh that fails after a quit is reported, and the outcome is still said', async () => {
    await status(work);
    const a = thread('t-a'), plan = await drive(a, 'vc-write-prepare', [E.current, sym('test-said'), S('(list (t-target))'), false]);
    gate = Promise.withResolvers<void>(); refreshFails = true;
    const before = said().length;
    try {
      /* the command waiting in commit! is quit while the write runs */
      await assert.rejects(drive(a, 'vc-write-commit!', [plan, sym('apply')], interrupt(), true), /interrupted/);
      gate.resolve();
      await until(() => /said by the host/.test(said().slice(before)), 'the outcome said');
    } finally { refreshFails = false; }
    assert.match(said().slice(before), /the refresh broke/);
  });

  test('a quit in another task\'s wait on a plan it does not own leaves the owner\'s outcome to the owner', async () => {
    await status(work);
    const a = thread('t-a'), b = thread('t-b');
    const plan = await drive(a, 'vc-write-prepare', [E.current, sym('test-said'), S('(list (t-target))'), false]);
    gate = Promise.withResolvers<void>();
    const before = said().length, was = refreshed;
    const owner = drive(a, 'vc-write-commit!', [plan, sym('apply')]);
    await new Promise(r => setTimeout(r, 20));
    await assert.rejects(drive(b, 'vc-write-commit!', [plan, sym('apply')], interrupt()), /interrupted/);
    gate.resolve();
    const o = await owner;
    assert.equal(kind(o), 'done', text(o));
    await new Promise(r => setTimeout(r, 50)); await Ed.whenIdle();
    assert.doesNotMatch(said().slice(before), /said by the host/, 'the owner takes its outcome; the host says nothing');
    assert.equal(refreshed, was, 'nor reads the views again');
  });

  test('a question that is not one plain bounded line refuses the plan', async () => {
    await status(work);
    for (const q of ['Drop it?\nReally', 'Drop ‮ti?', 'Drop ‎it?', 'Drop ؜it?', 'Drop \u0085it?', 'Drop⁦ it?', 'x'.repeat(513) + '?']) {
      const r = await task('t-prepare', sym('test-bad-question'), S('(list (t-target))'), q);
      assert.equal(kind(r), 'refused', JSON.stringify(q));
    }
    assert.equal(kind(await task('t-prepare', sym('test-bad-question'), S('(list (t-target))'), 'Drop it?')), false);
  });

  test('a plan declined at its question is not asked again; commit! reports why it ended', async () => {
    await status(work);
    const q = `Move ${HEAD.slice(0, 7)} to refs/tags/moved?`;
    await command(`(let* ((p (t-prepare 'test-move (list (t-target)) 'moved)) (a (%vc-write-answer p ${JSON.stringify(q)})))
                     (list a (%vc-write-question p) (%vc-write-answer p ${JSON.stringify(q)}) (vc-write-commit! p 'apply)))`);
    await question(q); await keys('n');
    const [a, again, second, r] = ed.L.arr(await result()) as unknown[];
    assert.equal(a, false);
    assert.equal(again, false, 'no question for an ended plan');
    assert.equal(second, false, 'not asked again');
    assert.equal(E.prompt ?? null, null);
    assert.equal(kind(r), 'declined');
    /* The window changed while the question waited: the refusal is kept with its reason. */
    const view = E.current;
    await command(`(t-ask 'test-move ${JSON.stringify(q)})`);
    await question(q);
    Ed.setWindowBuffer(Ed.getBufferCreate('*elsewhere*')); Ed.setWindowBuffer(view);
    await keys('y');
    const why = await result();
    assert.equal(kind(why), 'refused', text(why));
    assert.doesNotMatch(text(why), /The plan ended/);
    assert.equal(rev(work, 'refs/tags/moved'), '');
  });

  test('a queued y is no answer at this layer: the plan is declined, saying why', async () => {
    await status(work);
    S(`(define-command (t-queued) (interactive)
         (unread-editor-key! "y" #f)
         (set! t-result (list (t-run 'test-move 'queued))))
       (set-command-cooperative! 't-queued) (global-set-key "<f15>" 't-queued) (set! t-result #f)`);
    await ed.keys('<f15>');
    const r = await result();
    assert.equal(kind(r), 'declined', text(r));
    assert.equal(text(r), 'Confirmation requires fresh input in this frame');
    assert.equal(E.prompt ?? null, null);
    assert.equal(rev(work, 'refs/tags/queued'), '');
  });

  test('one write at a time in a repository, shared with the native background commands', async () => {
    const bare = path.join(root, 'origin.git');
    execFileSync('git', ['init', '-q', '--bare', bare]);
    git(work, 'remote', 'add', 'origin', bare); git(work, 'push', '-q', 'origin', 'main');
    await status(work);
    hold = { arg: 'fetch', exits: [] };
    try {
      await keys('f a');
      await until(() => hold!.exits.length > 0, 'the native fetch');
      const r = await task('t-run', sym('test-tag'), sym('during-fetch'));
      assert.equal(kind(r), 'refused', text(r));
      assert.match(text(r), /still runs/);
      assert.equal(rev(work, 'refs/tags/during-fetch'), '');
      for (const f of hold.exits) f();
    } finally { hold = null; }
    await until(() => !proc.running().length, 'the fetch');
    git(work, 'remote', 'remove', 'origin');
  });

  test('a repository replaced under a plan gives stale and writes nothing', async () => {
    const third = repo('third');
    await status(third);
    const waiting = park(), run = task('t-hold', sym('test-tag'));
    await waiting;
    fs.rmSync(path.join(third, '.git'), { recursive: true });
    git(third, 'init', '-q', '-b', 'main'); git(third, 'add', '.'); git(third, 'commit', '-q', '-m', 'again');
    resume.resolve(true);
    const r = await run;
    assert.equal(kind(r), 'stale', text(r));
    assert.equal(rev(third, 'refs/tags/held'), '');
  });
}
