// The shell commands (src/compile.ts, its last part; the ! operator in src/evil-ex.ts): M-! with its output in the
// echo area or *Shell Command Output* and C-u M-! inserting it, M-& streaming into *Async Shell Command*, M-| with
// the region on standard input and C-u M-| replacing it, :! and :{range}!, and the ! operator. A filter replaces
// the text only when its command exits 0. C-g kills a command waited for; nothing starts while the image replays,
// in a web frame or with no host.proc. Headless Edwin on the Node host, with the desktop program's host.proc stood
// in by fake-proc.mts (real shell tools from PATH). One Edwin per process, so the cases run in order.
// Run: node --test test/shell-command.test.mts
import { test, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHost, loadEdwin } from './headless.mts';
import type { Edwin, NodeHost } from './headless.mts';
import { fakeProc } from './fake-proc.mts';
import type { FakeProc } from './fake-proc.mts';

const proc = fakeProc();
const host = createHost({ workers: false }) as NodeHost & { proc?: FakeProc; files?: unknown };
host.proc = proc;
const Ed: Edwin = loadEdwin(host);
Ed.boot({ host });
await Ed.whenIdle();
const L: Edwin = (globalThis as unknown as { L: Edwin }).L, E: Edwin = Ed.E;
const keys = async (s: string) => { for (const k of Ed.kbd(s).split(' ')) Ed.feedKey(k); await Ed.whenIdle(); };
const type = async (s: string) => { for (const ch of s) Ed.feedKey(ch === ' ' ? 'SPC' : ch === '\n' ? 'RET' : ch); await Ed.whenIdle(); };
L.evalText('(set! corfu-auto #f)');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'edwin-shell-'));
host.files = { cwd: root, list: () => fs.readdirSync(root), exists: (p: string) => fs.existsSync(p), resolve: (p: string) => path.resolve(root, p) };
after(() => { for (const id of proc.running()) proc.kill(id, 'KILL'); fs.rmSync(root, { recursive: true, force: true }); });

const until = async (cond: () => unknown, what: string, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = cond(); if (v) return v; if (Date.now() > end) throw new Error('timeout waiting for ' + what); await new Promise(r => setTimeout(r, 10)); } };
const isProcErr = (e: unknown) => L.S.conditionIs(e, 'process-error');
const lastCall = () => proc.calls[proc.calls.length - 1];
const output = () => Ed.getBuffer('*Shell Command Output*');
/* Pass a newline to a shell blocked in read, independent of when it gets scheduled. */
function shellGate(t: TestContext, name: string) {
  execFileSync('mkfifo', [path.join(root, name)]);
  const writer = fs.openSync(path.join(root, name), 'r+');
  t.after(() => fs.closeSync(writer));
  return () => { fs.writeSync(writer, '\n'); };
}
/* A fresh buffer holding TEXT, alone in the frame, point at its start, in Normal state. */
const fresh = (text: string) => {
  Ed.deleteOtherWindows();
  const old = Ed.getBuffer('*shell-scratch*');
  if (old) Ed.closeServerBuffer(old);
  const b = Ed.getBufferCreate('*shell-scratch*');
  Ed.setWindowBuffer(b);
  b.text = text; b.pt = 0; b.mark = null; b.modified = false; Ed.clearUndo(b);
  return b;
};
/* Wait for the command the keys started to end: the command loop is idle again with no child left. */
const settled = async () => { await until(() => proc.running().length === 0 && E.running === 0, 'the command to end'); await Ed.whenIdle(); };

test('local shell commands do not run from SSH buffers or pipe their text to a local process', async () => {
  const b = fresh('remote text\n'), remote = '/ssh:host:/project', n = proc.calls.length;
  Ed.hooks.remoteFiles = {
    isPath: (p: string | null) => p?.startsWith('/ssh:'), parent: () => remote,
    pinDirectory: () => () => true,
    list: async (dir: string) => ({ dir, home: '', entries: [] }),
  };
  const denied = (e: unknown) => isProcErr(e) && /SSH directory/.test(Ed.errorText(e));
  let listing: Edwin;
  try {
    b.file = `${remote}/source`;
    await assert.rejects(L.call('shell-command-on-region', [1, b.rope.length + 1, 'cat', true]), denied);
    assert.equal(b.text, 'remote text\n');
    b.file = null;
    await Ed.callWithEditorIO(L.intern('dired'), [remote]);
    listing = E.current;
    assert.equal(listing.mode, 'dired-mode');
    await assert.rejects(L.call('shell-command', ['true']), denied);
    await assert.rejects(L.call('async-shell-command', ['true']), denied);
    assert.equal(proc.calls.length, n);
  } finally {
    if (listing) L.call('kill-buffer', [listing]);
    b.file = null; delete Ed.hooks.remoteFiles;
  }
});

test('C-u M-| replaces the region with sort\'s output, as one undo step; M-! is reached from Normal state', async () => {
  const b = fresh('pear\napple\nfig\n');
  L.evalText("(evil-emacs-state)");
  b.mark = 0; b.pt = b.rope.length;
  await keys('C-u M-|'); await type('sort\n'); await settled();
  assert.equal(b.text, 'apple\nfig\npear\n');
  const call = lastCall();
  assert.deepEqual(call.argv, ['sh', '-c', 'sort'], 'a shell line, run by sh; the region on its standard input');
  assert.equal(call.opts.cwd, root, 'a buffer with no file: the program\'s directory');
  assert.equal(call.opts.merge, false, 'the error is kept out of the text');
  assert.equal(call.opts.lossy, false);
  assert.equal(call.opts.env!.TERM, 'dumb');
  assert.equal(b.pt, 0); assert.equal(b.mark, b.rope.length);
  await keys('C-/');
  assert.equal(b.text, 'pear\napple\nfig\n', 'one undo step brings the text back');
  /* Without the prefix the output is shown and the text stays. */
  b.mark = 0; b.pt = b.rope.length;
  await keys('M-|'); await type('sort | head -1\n'); await settled();
  assert.equal(b.text, 'pear\napple\nfig\n');
  assert.equal(E.echo, 'apple'); assert.equal(output().text, 'apple\n');
  /* From Normal state M-! is the global key. */
  fresh('x\n');
  assert.equal(L.evalText('(evil-normal-state-p)'), true);
  await keys('M-!'); await type('echo from normal\n'); await settled();
  assert.equal(E.echo, 'from normal');
});

test('a failing filter, a cut or non-UTF-8 output, a buffer changed meanwhile: the text is left as it was', async t => {
  const b = fresh('b\na\n');
  for (const [cmd, why] of [['sort; exit 3', /exited abnormally with code 3; the text is left as it was/], ['printf "\\377"', /not UTF-8.*left as it was/], ['kill -TERM $$', /terminated; the text is left as it was/], ['head -c 17000000 /dev/zero', /passed 16 MiB; the text is left as it was/]] as [string, RegExp][]) {
    const replaced = await L.evalText(`(shell-command-on-region 1 5 ${JSON.stringify(cmd)} #t)`);
    assert.equal(replaced, false, cmd);
    assert.equal(b.text, 'b\na\n', cmd); assert.equal(b.modified, false, cmd);
    assert.match(E.echo, why);
    if (cmd.startsWith('sort')) assert.equal(output().text, 'a\nb\n', 'what the failing sort printed is in *Shell Command Output*');
  }
  /* :%! with a failing command, through the ex line. */
  await keys(':'); await type('%!sort; echo broke >&2; exit 1\n'); await settled();
  assert.equal(b.text, 'b\na\n');
  assert.match(E.echo, /exited abnormally with code 1/);
  /* A command that succeeds but writes to its error: the error is shown, not put in the text. */
  await keys(':'); await type('%!sort; echo careful >&2\n'); await settled();
  assert.equal(b.text, 'a\nb\n'); assert.equal(E.echo, 'careful');
  /* Another callback edits the buffer before the filter is allowed to return. */
  b.text = 'b\na\n'; b.modified = false;
  const release = shellGate(t, 'filter-gate');
  const run = L.evalText('(shell-command-on-region 1 5 "read -r gate < filter-gate; sort" #t)') as Promise<unknown>;
  await until(() => proc.running().length === 1, 'the filter');
  Ed.runCallback(() => { b.pt = b.rope.length; Ed.insertText(b, 'c\n'); });
  release();
  assert.equal(await run, false);
  assert.equal(b.text, 'b\na\nc\n');
  assert.match(E.echo, /The buffer changed while the command ran/);
  /* A read-only buffer: refused before anything runs. */
  b.readOnly = true;
  const n = proc.calls.length;
  await assert.rejects(L.evalText('(shell-command-on-region 1 5 "sort" #t)') as Promise<unknown>, (e: unknown) => L.S.conditionIs(e, 'buffer-read-only'));
  await keys(':'); await type('%!sort\n'); await settled();
  assert.equal(proc.calls.length, n, 'nothing spawned'); assert.equal(b.text, 'b\na\nc\n');
  b.readOnly = false;
  /* A failing filter in *Shell Command Output* itself: its text stays too. */
  const o = output();
  Ed.setWindowBuffer(o); o.text = 'keep\n';
  await keys(':'); await type('%!echo gone; exit 1\n'); await settled();
  assert.equal(o.text, 'keep\n'); assert.match(E.echo, /code 1; the text is left as it was/);
  Ed.closeServerBuffer(o);
});

test('a zero exit with explicitly incomplete stdout cannot replace or insert text', async () => {
  const b = fresh('original\n'), spawn = proc.spawn;
  proc.spawn = (argv, opts, on) => spawn(argv, opts, (kind, data) => {
    if (kind === 'exit' && typeof data !== 'string') on(kind, { ...data, stdoutComplete: false });
    else on(kind, data);
  });
  try {
    assert.equal(await L.call('shell-command-on-region', [1, b.rope.length + 1, 'echo partial', true]), false);
    assert.equal(b.text, 'original\n');
    assert.match(E.echo, /standard output was incomplete; the text is left as it was/);
    assert.equal(output().text, 'partial\n', 'the partial output can still be inspected');
    assert.equal(await L.call('shell-command', ['echo prefix', true]), false);
    assert.equal(b.text, 'original\n');
    assert.equal(b.modified, false);
  } finally { proc.spawn = spawn; }
});

test(':{range}!, the ! operator and ! in Visual state filter whole lines', async () => {
  const b = fresh('3\n1\n2\nz\ny\n');
  await keys(':'); await type('1,3!sort\n'); await settled();
  assert.equal(b.text, '1\n2\n3\nz\ny\n');
  assert.deepEqual(lastCall().argv, ['sh', '-c', 'sort']);
  /* !j reads the ex line .,.+1! and the command after it. */
  b.pt = Ed.lineStartOf(b.rope, 4);
  await keys('! j');
  assert.equal(E.minibuf.text, '.,.+1!');
  await type('sort\n'); await settled();
  assert.equal(b.text, '1\n2\n3\ny\nz\n');
  assert.equal(b.pt, Ed.lineStartOf(b.rope, 4), 'point at the first line filtered');
  /* !! on one line, with a count: 2!! filters two lines. */
  b.pt = 0;
  await keys('2 ! !'); await type('tac\n'); await settled();
  assert.equal(b.text, '2\n1\n3\ny\nz\n');
  /* Visual: V j ! gives '<,'>!. */
  b.pt = Ed.lineStartOf(b.rope, 3);
  await keys('V j !');
  assert.equal(E.minibuf.text, "'<,'>!");
  await type('sort -r\n'); await settled();
  assert.equal(b.text, '2\n1\ny\n3\nz\n');
  /* The last line without a newline stays without one. */
  const c = fresh('b\na');
  await keys(':'); await type('%!sort\n'); await settled();
  assert.equal(c.text, 'a\nb');
  /* A shell line whose first character an ex name could take: all of it after the ! is the command. */
  await keys(':'); await type('!~/no-such-program\n'); await settled();
  assert.deepEqual(lastCall().argv, ['sh', '-c', 'exec </dev/null\n~/no-such-program']);
  assert.match(E.echo, /exited abnormally with code 127/);
});

test(':w !COMMAND gives the text, or the lines of its range, to the command and writes no file', async () => {
  const b = fresh('3\n1\n2\n'), before = fs.readdirSync(root);
  await keys(':'); await type('w !sort | tr "\\n" ,\n'); await settled();
  assert.equal(E.echo, '1,2,3,');
  assert.equal(b.text, '3\n1\n2\n'); assert.equal(E.current, b);
  await keys(':'); await type('2,3w !sort -r\n'); await settled();
  assert.equal(output().text, '2\n1\n');
  /* % alone or in quotes is the file's name, as one word for the shell. */
  await keys(':'); await type('w !tee %\n'); await settled();
  assert.match(E.echo, /^E499/);
  b.file = path.join(root, "a file, name");
  try { await keys(':'); await type('w !printf "%s|" % "%" \'%\' %%\n'); await settled(); }
  finally { b.file = null; }
  assert.equal(E.echo, `${path.join(root, "a file, name")}|`.repeat(3) + '%%|');
  assert.deepEqual(fs.readdirSync(root), before);
});

test(':r !COMMAND puts the standard output below the line, or above the first; one undo; any exit code', async () => {
  const ex = async (line: string) => { await keys(':'); await type(line + '\n'); await settled(); };
  const line = (b: Edwin) => b.text.slice(0, b.pt).split('\n').length;
  let b = fresh('one\ntwo\nthree\n');
  await ex('r !printf "a\\n  b\\n"');
  assert.equal(b.text, 'one\na\n  b\ntwo\nthree\n', E.echo); assert.equal(line(b), 3, 'on the last new line'); assert.equal(b.text[b.pt], 'b');
  assert.deepEqual(lastCall().argv, ['sh', '-c', 'exec </dev/null\nprintf "a\\n  b\\n"']); assert.equal(lastCall().opts.cwd, root);
  await keys('u'); assert.equal(b.text, 'one\ntwo\nthree\n', 'one undo'); await keys('C-r'); assert.equal(b.text, 'one\na\n  b\ntwo\nthree\n');
  for (const [text, cmd, want, at] of [['1\n2\n3\n', '2r !echo x', '1\n2\nx\n3\n', 3], ['1\n2\n3\n', '1,2r!echo x', '1\n2\nx\n3\n', 3], ['1\n2\n3\n', '$r !printf x', '1\n2\n3\nx\n', 4],
    ['1\n2', '0r !printf "x\\ny"', 'x\ny\n1\n2', 2], ['1\n2', '0r!echo x', 'x\n1\n2', 1], ['1\n2', '$r !echo x', '1\n2\nx', 3], ['', 'r !echo x', '\nx', 2],
    ['1\n', 'r !true', '1\n', 1], ['1\n', 'r !printf "x\\r\\ny\\r\\n"', '1\nx\r\ny\r\n', 3]] as const) {
    b = fresh(text); await ex(cmd); assert.equal(b.text, want, `${cmd}: ${E.echo}`); assert.equal(line(b), at, cmd);
  }
  // The error stays out of the text; the exit code is said, and what came is there, as in Evil.
  b = fresh('1\n'); await ex('r !echo out; echo bad >&2; exit 3');
  assert.equal(b.text, '1\nout\n'); assert.equal(E.echo, 'bad  [Shell command exited abnormally with code 3]');
  await ex('r !exit 4'); assert.equal(b.text, '1\nout\n'); assert.match(E.echo, /with code 4$/);
  // Not when it was killed, or the output is not whole.
  await ex('r !echo part; kill $$'); assert.equal(b.text, '1\nout\n'); assert.match(E.echo, /left as it was/);
  await ex('r !printf "\\377"'); assert.equal(b.text, '1\nout\n'); assert.match(E.echo, /left as it was/);
  const n = proc.calls.length;
  b.readOnly = true; try { await ex('r !echo x'); } finally { b.readOnly = false; }
  assert.equal(proc.calls.length, n); assert.equal(b.text, '1\nout\n');
  await keys(':'); await type('r !tail -f /dev/null'); Ed.feedKey('RET');
  await until(() => proc.running().length === 1, 'the child'); Ed.feedKey('C-g'); await settled();
  assert.equal(E.echo, 'Quit'); assert.equal(b.text, '1\nout\n');
  // Nothing read: point stays where it was.
  b = fresh('1\n2\n3\n');
  for (const cmd of ['3r !true', '3r !kill $$', '3r nowhere', '0r !true']) { await ex(cmd); assert.equal(b.pt, 0, cmd); }
  // Another writer meanwhile: the output is not put in, and no other line changes.
  for (const [at, want] of [[0, 'x\n1\n2\n3\n'], [6, '1\n2\n3\nx\n']] as const) {
    b = fresh('1\n2\n3\n'); await keys(':'); await type('r !sleep 0.3; echo out'); Ed.feedKey('RET');
    await until(() => proc.running().length === 1, 'the child'); Ed.replaceText(b, at, at, 'x\n'); await settled();
    assert.equal(b.text, want); assert.match(E.echo, /changed while the command ran/);
  }
});

test('% and # in a shell line are file names, one word each whatever is in them, and never code', async () => {
  const dir = path.join(root, 'a b, c'), name = path.join(dir, "é its: x.tar.gz");
  fs.mkdirSync(dir);
  const other = Ed.getBufferCreate('other.txt'); other.file = path.join(root, 'other file');
  const b = fresh('text\n'); Ed.setWindowBuffer(other); Ed.setWindowBuffer(b); b.file = name;
  /* What the command gets for its arguments, each ended by a NUL shown as |. */
  const words = async (line: string) => { await ex(`!printf "%s\\0" ${line} | tr "\\0\\n" "|~" > ../words`); return fs.readFileSync(path.join(root, 'words'), 'utf8'); };
  const ex = async (line: string) => { await keys(':'); await type(line + '\n'); await settled(); };
  const shown = (s: string) => s.replace(/\n/g, '~') + '|';
  try {
    for (const [line, want] of [['%', name], ['"%"', name], ["'%'", name], ['#', other.file!], ['%:p', name], ['%:h', dir], ['%:t', "é its: x.tar.gz"], ['%:e', 'gz'], ['%:t:r:r', "é its: x"],
      ['%.bak', name + '.bak'], ['%:r.o', name.slice(0, -3) + '.o'], ['"%:h/new file"', dir + '/new file'], ['"%:t".x', "é its: x.tar.gz.x"], ['--file=%', '--file=' + name], ['/tmp/%:t', "/tmp/é its: x.tar.gz"], ['"x %:e y"', 'x gz y'], ["'x %:e'", 'x gz'], ['x"y"= %', 'xy=|' + name], ['$(printf %%s x) %', '%s|' + name],
      ['\\%', '%'], ['\\#', '#'], ['"\\%"', '%'], ["'\\#'", '#'], ['a\\ %', 'a %'], ['+%F', '+%F'], ['100%', '100%'], ['"% x"', '% x'], ["'{ $1 % 2 }'", '{ $1 % 2 }'], ['%d %1 %-5s', '%d|%1|%-5s'], ['${HOME##*/}%', path.basename(process.env.HOME!) + '%'], ['a#b', 'a#b'], ['date +%H:%M', 'date|+%H:%M']] as const)
      assert.equal(await words(line), shown(want), `${line}: ${E.echo}`);
    /* Where the quoting around the mark cannot be known, nothing runs. */
    for (const line of ['"$(cat % )"', '"$(cat "%")"', '`cat %`', "$'\\'' %", '$(( 7 % 3 ))', 'a[ % ]=1', '${x:- % }', 'x #c %', 'cat << %', '"$(cat x%:t)"', '${x%:t}', 'echo \\\n# %', '$\\\n\'x\' %']) {
      const n = proc.calls.length; E.echo = ''; L.call('evil-ex-execute', [`!${line}`]); await until(() => E.echo !== '', line);
      assert.match(E.echo, /^Cannot quote the file name for %/, line); assert.equal(proc.calls.length, n, line);
    }
    await ex('!echo $(( 7 \\% 3 ))'); assert.equal(E.echo, '1');
    await ex('w !cat - > %.copy'); assert.equal(fs.readFileSync(name + '.copy', 'utf8'), 'text\n', E.echo);
    await ex('%!cat %.copy -'); assert.equal(b.text, 'text\ntext\n', E.echo);
    await ex('r !echo %:e'); assert.equal(b.text, 'text\ngz\ntext\n', E.echo);
    // Odd names, each as one word, however the line quotes it, and no option or assignment.
    for (const tail of ['-rf', '+x', '@x', 'a -rf  b', 'a:b', 'x']) {
      b.file = path.join(dir, tail); const last = /^[-+@]/.test(tail) ? './' + tail : tail;
      for (const [line, want] of [['%', b.file], ['"%"', b.file], ["'%'.x", b.file + '.x'], ['%.bak', b.file + '.bak'], ['%:t', last], ['"%:t".x', last + '.x'], ['"a;b" %:t', 'a;b|' + last]] as const)
        assert.equal(await words(line), shown(want), `${line} in ${tail}`);
      await ex(`w !awk '{ print $1 % 2 }' > ../words`); await ex('w !cat > ../words "%:t" -');
    }
    // A name with anything else in it is refused, as arithmetic, eval, make or a second shell read it once more.
    const refused = async (line: string, why = /^The file name for % has .* in it, .*: type the name by hand$/) => { const n = proc.calls.length; await ex(line); assert.match(E.echo, why, `${line} in ${b.file}`); assert.equal(proc.calls.length, n, line); };
    for (const tail of ["a';touch pwned;'", 'a|touch pwned', '\ntouch pwned\n', '$(touch pwned)', 'x[$(touch pwned)]', '`touch pwned`', '&& touch pwned', '${IFS}*', '>pwned', 'a\rb', 'x=1', 'x!=touch pwned;.c', 'x:=$(shell touch pwned).c', '\\', '"', '~', '%', '#', '\u202ex']) {
      b.file = path.join(root, tail);
      for (const line of ['!echo %', '!echo "%:t"', '!echo x%:t', 'make %', 'make %:t:r.o', '!make %:t', 'r !echo %', 'w !cat - %', '%!cat %', '!a[b[1] % 3]=5', '!a=([ % ]=x)', '![ -v %:t ]', '!eval echo %', '!sh -c "echo %:p"']) await refused(line);
    }
    for (const tail of ['a b.c', '-x.c', '+x.c', '@x.c']) { b.file = path.join(root, tail); await refused('make %:t:r.o'); }
    b.file = path.join(root, 'none'); await refused('!echo %:e', /^The file name for %:e is empty$/);
    // A second reading of a name that is let in splits it, and runs nothing.
    b.file = path.join(root, 'a b'); await ex('!eval printf "[%s]" %:t'); assert.equal(E.echo, '[a][b]'); await ex('!sh -c "printf [%s] %:t"'); assert.equal(E.echo, '[a][b]');
    // Completion puts only names that need no quotes into a shell line, and none that would begin one.
    b.file = '!touch pwned'; other.file = 'plain;touch pwned';
    for (const [text, want] of [['w !to', 'w !to'], ['w ./!t', 'w ./!touch pwned'], ['w !cat pla', 'w !cat pla'], ['r!cat pla', 'r!cat pla'], ['w !cat -', 'w !cat -'], ['w pla', 'w plain;touch pwned']]) {
      await keys(':'); await type(text); await keys('TAB'); assert.equal(E.minibuf!.text, want); await keys('C-g');
    }
    other.file = '-rf'; await keys(':'); await type('w !cat -'); await keys('TAB'); assert.equal(E.minibuf!.text, 'w !cat -'); await keys('C-g');
    other.file = path.join(root, 'other file'); b.file = name;
    // A file name that begins with ! is no command.
    b.file = path.join(root, '!touch pwned'); await ex('w %:t.txt'); assert.equal(fs.existsSync(path.join(root, 'pwned')), false, E.echo);
    const n = proc.calls.length;
    b.file = null; for (const line of ['!cat %', '!cat "%:h"', 'r !cat %']) { await ex(line); assert.match(E.echo, /^E499/, line); }
    Ed.hooks.remoteFiles = { isPath: (p: string | null) => p?.startsWith('/ssh:') };
    try { other.file = '/ssh:host:/x'; await ex('!cat #'); assert.match(E.echo, /^# is a file on an SSH host/); } finally { delete Ed.hooks.remoteFiles; }
    assert.equal(proc.calls.length, n);
    assert.deepEqual([root, dir].flatMap(d => fs.readdirSync(d)).filter(f => f.startsWith('pwned')), []);
  } finally { b.file = null; Ed.closeServerBuffer(other); }
});

test('M-! shows one line in the echo area and more in *Shell Command Output*; C-u M-! inserts it at point', async () => {
  const b = fresh('one\n');
  await keys('M-!'); await type('echo hi\n'); await settled();
  assert.equal(E.echo, 'hi');
  const call = lastCall();
  assert.deepEqual(call.argv, ['sh', '-c', 'exec </dev/null\necho hi'], 'standard input is /dev/null');
  assert.equal(call.opts.merge, true); assert.equal(call.opts.lossy, true);
  assert.equal(Ed.windowList().length, 1, 'one line: no window for it');
  await keys('M-!'); await type('printf "a\\nb\\n"; echo c >&2; exit 4\n'); await settled();
  assert.equal(output().text, 'a\nb\nc\n', 'the error merged in');
  assert.ok(Ed.windowList().some((w: { buffer: unknown }) => w.buffer === output()), 'more lines: shown in another window');
  assert.equal(E.current, b, 'not selected');
  assert.equal(E.echo, 'Shell command exited abnormally with code 4');
  await keys('M-!'); await type('true\n'); await settled();
  assert.equal(E.echo, '(Shell command succeeded with no output)');
  await keys('M-!'); await type('exit 2\n'); await settled();
  assert.equal(E.echo, '(Shell command exited abnormally with code 2, with no output)');
  /* Colours are dropped from what is shown. */
  await L.evalText('(shell-command "printf \\"\\\\033[31mred\\\\033[0m\\\\n\\"")');
  assert.equal(E.echo, 'red');
  /* C-u M-! (from Emacs state, where C-u is the prefix): the output at point, point before it. */
  Ed.deleteOtherWindows();
  L.evalText("(evil-emacs-state)");
  b.pt = 0;
  await keys('C-u M-!'); await type('echo inserted\n'); await settled();
  assert.equal(b.text, 'inserted\none\n'); assert.equal(b.pt, 0); assert.equal(b.mark, 9);
  /* …only when it exits 0. */
  await keys('C-u M-!'); await type('echo no; exit 1\n'); await settled();
  assert.equal(b.text, 'inserted\none\n');
  /* From Scheme, and :! with no range: shown, not inserted. */
  await L.evalText('(shell-command "echo scheme")');
  assert.equal(E.echo, 'scheme');
  L.evalText('(evil-normal-state)');
  await keys(':'); await type('!echo ex\n'); await settled();
  assert.equal(E.echo, 'ex'); assert.equal(b.text, 'inserted\none\n');
});

test('C-g stops a command waited for and kills its child', async () => {
  fresh('x\n');
  await keys('M-!'); await type('tail -f /dev/null');
  Ed.feedKey('RET');   /* not waited for: the loop is not idle again until the command ends */
  await until(() => proc.running().length === 1, 'the child');
  const id = proc.running()[0];
  Ed.feedKey('C-g');
  await until(() => !proc.running().includes(id), 'the child gone');
  await until(() => E.running === 0, 'the command over');
  assert.equal(E.echo, 'Quit');
  /* The frame takes keys again. */
  await keys('M-!'); await type('echo after\n'); await settled();
  assert.equal(E.echo, 'after');
});

test('M-& streams into *Async Shell Command*, leaving compile\'s error list and command alone; a trailing & in M-! does the same', async t => {
  fresh('x\n');
  L.evalText('(set! compile-command "make -k ")');
  const errorsBefore = L.call('next-error--state', []);
  const release = shellGate(t, 'stream-gate'), command = 'echo first; read -r gate < stream-gate; echo second';
  await keys('M-&'); await type(command + '\n');
  const a = () => Ed.getBuffer('*Async Shell Command*');
  await until(() => a() && a().text.includes('first\n'), 'the first line');
  assert.ok(!a().text.includes('second'), 'shown as it comes');
  assert.equal(a().mode, 'async-shell-command-mode'); assert.equal(a().readOnly, true);
  assert.equal(E.current.name, '*shell-scratch*', 'not selected');
  release();
  await until(() => /\n\nShell command finished at /.test(a().text), 'the status line');
  assert.match(a().text, /^first\nsecond\n\nShell command finished at \d{4}-\d\d-\d\d \d\d:\d\d:\d\d, duration \d+\.\d\d s\n$/, 'no header');
  assert.deepEqual(lastCall().argv, ['sh', '-c', 'exec </dev/null\n' + command]);
  assert.equal(L.get('compile-command'), 'make -k ');
  assert.equal(L.call('next-error--state', []), errorsBefore);
  /* M-! with a trailing &. */
  await keys('M-!'); await type('echo bg &\n');
  await until(() => /^bg\n\nShell command finished/.test(a().text), 'the async run');
  /* C-c C-k in the buffer interrupts it; killing the buffer kills its child. */
  await L.evalText('(async-shell-command "tail -f /dev/null")');
  Ed.selectWindow(Ed.windowList().find((w: { buffer: unknown }) => w.buffer === a()));
  await keys('C-c C-k');
  await until(() => /Shell command interrupted/.test(a().text), 'interrupted');
  await L.evalText('(async-shell-command "tail -f /dev/null")');
  await until(() => proc.running().length === 1, 'the child');
  L.call('kill-buffer', [a()]);
  await until(() => proc.running().length === 0, 'no child left');
});

test('shell and async output preserve unrelated and modified buffers with their names', async () => {
  fresh('original\n');
  for (const [name, command, result] of [
    ['*Shell Command Output*', 'shell-command', 'shell result'],
    ['*Async Shell Command*', 'async-shell-command', 'async result'],
  ] as const) {
    const old = Ed.getBuffer(name);
    if (old) L.call('kill-buffer', [old]);
    const unrelated = Ed.getBufferCreate(name);
    unrelated.text = 'unrelated text\n'; unrelated.modified = false;
    const start = async (suffix: number) => {
      await L.call(command, [`echo ${result}`]);
      const b = Ed.getBuffer(`${name}<${suffix}>`);
      assert.ok(b);
      await until(() => b.text.includes(result), result);
      if (command === 'async-shell-command') await until(() => /Shell command finished/.test(b.text), 'the status line');
      return b;
    };
    const first = await start(2);
    first.readOnly = false;
    first.pt = 0; Ed.insertText(first, 'unsaved note\n');
    assert.equal(first.modified, true);
    await start(3);
    assert.equal(unrelated.text, 'unrelated text\n');
    assert.match(first.text, /^unsaved note\n/);
  }
});

test('R16.15: no shell command starts while the image replays', async () => {
  const b = fresh('b\na\n');
  const n = proc.calls.length;
  /* Each entry, as a replayed form calls it: refused with process-error. */
  for (const form of ['(shell-command "echo r")', '(shell-command "echo r" #t)', '(shell-command "echo r &")', '(async-shell-command "echo r")',
    '(shell-command-on-region 1 5 "sort")', '(shell-command-on-region 1 5 "sort" #t)', '(evil-ex-shell-command 1 2 "sort")', '(evil-ex-shell-command #f #f "echo r")']) {
    let r: unknown;
    try { r = Ed.proc.replay(() => L.evalText(form)); } catch (e) { r = Promise.reject(e); }
    await assert.rejects(r as Promise<unknown>, (e: unknown) => isProcErr(e) && /while the image replays/.test(Ed.errorText(e)), form);
  }
  /* An ex line run by a replayed form (evil-ex-execute reports its error rather than raising it). */
  for (const line of ['%!sort', 'r !echo r']) {
    E.echo = '';
    await Ed.proc.replay(() => L.evalText(`(evil-ex-execute "${line}")`));
    assert.match(E.echo, /No process here/, 'the ex command completed with its refusal');
    await until(() => !Ed.proc.replaying(), 'the replay guard to clear');
  }
  assert.equal(proc.calls.length, n, 'nothing spawned');
  assert.equal(b.text, 'b\na\n');
});

test('no shell command in a web frame or where the host gives no processes; the command is not even read', async () => {
  const b = fresh('b\na\n');
  const n = proc.calls.length;
  const check = async () => {
    for (const k of ['M-!', 'M-&', 'M-|', '!']) {
      if (k === 'M-|') { b.mark = 0; b.pt = 2; }
      await keys(k);
      assert.match(E.echo, /No process here/, k); assert.equal(E.current, b, `${k}: no minibuffer`);
      await keys('ESC');
    }
    for (const line of ['%!sort', 'r !echo r']) { await keys(':'); await type(line + '\n'); assert.match(E.echo, /No process here/, line); E.echo = ''; }
  };
  Ed.host.kind = 'browser';
  try { await check(); } finally { Ed.host.kind = 'node'; }
  delete host.proc;
  try { await check(); } finally { host.proc = proc; }
  assert.equal(proc.calls.length, n); assert.equal(b.text, 'b\na\n');
});
