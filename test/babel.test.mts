// Babel, the block engine of Markdown notes (spec R10.8, R14.15, the R4.15
// amendment): the reader and writer of server/babel.mts as functions, then scm/babel.scm against a real
// edwind and the fake hub.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeDir, startEdwind, stopEdwind, EditClient } from './edit-client.mts';
import type { TestDir, EdwindChild, Msg } from './edit-client.mts';
import { FakeHub } from './fake-hub.mts';
import { loadConfig, makeLog, Server } from '../server/main.mts';
import { parse, resultText, expand, tangleFiles, delimited, markdownAttrs } from '../server/babel.mts';

const fence = '```';

/* ---------- the reader and the writer ---------- */
test('markdown: fences with attributes, data kinds, results by of= and by place, front matter env', () => {
  const text = [
    '---', 'title: T', 'env: demo', '---', '',
    `${fence}scheme {#files results=output noweb}`, '(define x 1)', fence, '',
    `${fence}result {of=files}`, '1', fence, '',
    `~~~sh`, 'echo hi', '~~~', '',
    `${fence}result`, 'hi', fence, '',
    `${fence}json {#cfg}`, '{"a": [1, 2]}', fence,
    `${fence}{.scheme #cls in=cfg,n=3}`, '(car x)', fence,
    `  ${fence}scheme {#ind env=local}`, '  (indented)', '  ```',
    `${fence}result {of=ind error}`, 'car: expected pair', fence,
    `${fence}scheme {#open}`, 'unclosed',
  ].join('\n');
  const p = parse(text);
  assert.deepEqual(p.blocks.map(b => [b.kind, b.lang, b.id]), [['src', 'scheme', 'files'], ['src', 'sh', null], ['data', 'json', 'cfg'], ['src', 'scheme', 'cls'], ['src', 'scheme', 'ind'], ['src', 'scheme', 'open']]);
  const [files, sh, , cls, ind, open] = p.blocks;
  assert.equal(p.environment, 'demo');
  assert.equal(files.attrs.env, 'demo', 'front matter env: is a default of every block');
  assert.equal(files.attrs.results, 'output'); assert.equal(files.attrs.noweb, true);
  assert.equal(files.body, '(define x 1)');
  assert.equal(files.result!.text, '1'); assert.equal(text.slice(files.result!.begin, files.result!.end), `${fence}result {of=files}\n1\n${fence}\n`);
  assert.equal(sh.result!.text, 'hi', 'a result without of= belongs to the block right above it');
  assert.deepEqual(cls.vars, [['cfg', 'cfg'], ['n', '3']], 'in=a,b=c');
  assert.equal(ind.body, '(indented)', 'the opening fence\'s indentation comes off the body');
  assert.equal(ind.attrs.env, 'local', 'a block can override the document environment');
  assert.equal(ind.result!.error, true);
  assert.equal(open.body, 'unclosed'); assert.equal(open.end, text.length, 'an unclosed fence runs to the end');
  assert.equal(text.slice(files.begin, files.end), `${fence}scheme {#files results=output noweb}\n(define x 1)\n${fence}\n`);
  assert.equal(files.line, 6);
  assert.deepEqual(markdownAttrs('#a k="x y" flag in=p'), { id: 'a', classes: [], attrs: { k: 'x y', flag: true }, vars: [['p', 'p']] });
  /* A result after a paragraph is nobody's; a result for an unknown id is nobody's. */
  const q = parse(`${fence}scheme\n1\n${fence}\ntext\n${fence}result\n1\n${fence}\n${fence}result {of=zz}\n2\n${fence}\n`);
  assert.equal(q.blocks[0].result, null); assert.equal(q.results.length, 2);
});

test('fence-shaped text inside another fence is not a source block', () => {
  const text = [
    '````', `${fence}scheme name=example`, 'inside a code sample', fence, '````', '',
    `${fence}scheme name=first results=output`, '(display "")', fence, '',
    `${fence}result of=first`, fence, '',
    `${fence}scheme name=second in=x=first`, 'x', fence,
  ].join('\n');
  const p = parse(text);
  assert.deepEqual(p.blocks.map(b => b.id), ['first', 'second']);
  assert.equal(p.blocks[0].attrs.results, 'output');
  assert.equal(p.blocks[0].result!.text, '', 'an empty result fence does not consume the next source block');
  assert.deepEqual(p.blocks[1].vars, [['x', 'first']]);
});

test('result text: fences grow past inner backticks and round-trip empty, multiline, or long output', () => {
  assert.equal(resultText('a', '42', false), `${fence}result {of=a}\n42\n${fence}\n`);
  assert.equal(resultText(null, 'x\n', true), `${fence}result {error}\nx\n${fence}\n`);
  assert.equal(resultText('a', 'see\n````\nend', false), '`````result {of=a}\nsee\n````\nend\n`````\n');
  const body = `${fence}scheme\n1\n${fence}\n\n`;
  for (const payload of ['', 'one\n\ntwo', 'a ``` b\n```', Array(12).fill('````').join('\n')]) {
    assert.equal(parse(body + resultText(null, payload, false)).blocks[0].result!.text, payload);
  }
  for (const id of ['with spaces', 'with "quotes" and }', 'with `backticks`']) {
    const code = `~~~scheme name=${JSON.stringify(id)}\n1\n~~~\n\n`;
    const result = parse(code + resultText(id, '~~~~', true)).blocks[0].result!;
    assert.equal(result.of, id);
    assert.equal(result.text, '~~~~');
    assert.equal(result.error, true);
  }
});

test('noweb: references expand with their line prefix, noweb-ref joins blocks, cycles and missing names are errors; tangle', () => {
  const text = [
    `${fence}scheme {#main noweb tangle=out/main.scm}`, '(define (f)', '  <<body>>)', fence,
    `${fence}scheme {#body}`, '(display 1)', '(display 2)', fence,
    `${fence}scheme {noweb-ref=body tangle=yes}`, '(display 3)', fence,
    `${fence}scheme {#loop noweb}`, '<<loop>>', fence,
    `${fence}scheme {#lost noweb}`, '<<nowhere>>', fence,
    `${fence}scheme {#one}`, '1', fence,
    `${fence}scheme {#pair noweb}`, '(+ <<one>> <<one>>)', '(list <<one>> <<body>>)', fence,
  ].join('\n');
  const p = parse(text);
  assert.equal(expand(p, p.blocks[0]), '(define (f)\n  (display 1)\n  (display 2)\n  (display 3))');
  assert.throws(() => expand(p, p.blocks[3]), /cycle/);
  assert.throws(() => expand(p, p.blocks[4]), /no block named nowhere/);
  const chain = Array.from({ length: 40 }, (_, k) => [`${fence}scheme {#n${k} noweb}`, k < 39 ? `<<n${k + 1}>> <<n${k + 1}>>` : 'x', fence]).flat().join('\n');
  const doubling = parse(chain);
  assert.throws(() => expand(doubling, doubling.blocks[0]), /expands past/, 'a doubling chain stops at the size cap, fast');
  assert.equal(expand(p, p.blocks[6]), '(+ 1 1)\n(list 1 (display 1)\n(list <<one>> (display 2)\n(list <<one>> (display 3))',
    'every reference on a line expands; a later one repeats the line as written before it');
  assert.deepEqual(tangleFiles(p, 'note'), [['out/main.scm', '(define (f)\n  (display 1)\n  (display 2)\n  (display 3))\n'], ['note.scm', '(display 3)\n']]);
});

test('CSV and TSV records: quotes, doubled quotes, separators and newlines inside quotes', () => {
  assert.deepEqual(delimited('a,"b,c"\n"say ""hi""",2\n"multi\nline",x\n', ','), [['a', 'b,c'], ['say "hi"', '2'], ['multi\nline', 'x']]);
  assert.deepEqual(delimited('a\tb\r\n1\t2', '\t'), [['a', 'b'], ['1', '2']]);
});

/* ---------- the engine in edwind ---------- */
let dir: TestDir, child: EdwindChild, hub: FakeHub;
before(async () => {
  dir = makeDir();
  const hubPath = path.join(dir.dirs.sock, 'hub.sock');
  fs.writeFileSync(dir.file, JSON.stringify({ ...dir.cfg, hubSocket: hubPath }));
  hub = await new FakeHub(hubPath).start();
  child = await startEdwind(dir);
});
after(async () => { await stopEdwind(child); await hub.stop(); fs.rmSync(dir.root, { recursive: true, force: true }); });
const client = async () => { const c = new EditClient(dir.cfg.socket); await c.connect(); const w = await c.hello({ caps: { tangleReview: true } }); assert.equal(w.t, 'welcome'); return c; };
const value = async (c: EditClient, form: string) => { const r = await c.form(form); assert.equal(r.error, undefined, JSON.stringify(r.error)); return r.value; };
const note = (name: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir.dirs.notes, name)), { recursive: true }); fs.writeFileSync(path.join(dir.dirs.notes, name), text); return name; };
const textOf = async (c: EditClient, id: string) => JSON.parse(await value(c, `(with-current-buffer (%babel-note-buffer ${JSON.stringify(id)}) (buffer-string))`));
/* C-c C-c as a frame sends it: call{cmd} in the buffer with point (1-based) at NEEDLE. */
async function ctrlC(c: EditClient, id: string, needle: string, cmd = 'babel-execute-src-block', targets?: string[]): Promise<Msg> {
  const text = await textOf(c, id), i = text.indexOf(needle);
  assert.ok(i >= 0, needle);
  const msg = { t: 'call', cmd, args: [], buf: id, ctx: { point: i + 1 } };
  return targets ? c.reviewedTangle(msg, targets) : c.request(msg);
}
const until = async (fn: () => unknown, what: string, ms = 10000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timeout waiting for ' + what); await new Promise(r => setTimeout(r, 25)); } };

test('R10.8 C-c C-c runs a scheme block in edwind and stores its result under it; a second run replaces it', async () => {
  const c = await client();
  const id = note('run.md', `# Run\n\n${fence}scheme {#n}\n(* 6 7)\n${fence}\nAfter.\n`);
  await value(c, `(%babel-note-buffer "run.md")`);
  const r = await ctrlC(c, id, '(* 6');
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.equal(r.value, '#t'); assert.equal(r.msg, 'n: 42');
  assert.equal(await textOf(c, id), `# Run\n\n${fence}scheme {#n}\n(* 6 7)\n${fence}\n\n${fence}result {of=n}\n42\n${fence}\n\nAfter.\n`, 'a blank line before and after the result');
  await value(c, `(with-current-buffer (%babel-note-buffer "run.md") (goto-char 1) (search-forward "6 7") (replace-match "6 8"))`);
  assert.equal((await ctrlC(c, id, '```result')).msg, 'n: 48', 'C-c C-c on the result runs its block');
  const t = await textOf(c, id);
  assert.equal(t.split('```result').length, 2, 'one result, replaced'); assert.match(t, /\n48\n/);
  assert.equal((await ctrlC(c, id, 'After')).error!.report, 'No source block at point');
  c.close();
});

test('the R4.15 amendment: a note\'s definitions stay in its environment, out of the image log and the global one', async () => {
  const c = await client();
  const id = note('env.md', [
    '---', 'env: babel-test-session', '---', '', '# Session', '',
    `${fence}scheme {#a}`, '(define counter 0)', '(define-record-type pt (mk x) pt? (x px))', fence,
    `${fence}scheme {#b}`, '(set! counter (+ counter 1))', 'counter', fence,
    `${fence}scheme {#c env=other}`, '(environment-bound? (the-environment) (quote counter))', fence, '',
  ].join('\n'));
  const probe = "(environment-bound? (the-environment) 'counter)";
  const peer = note('env-peer.md', `${fence}scheme name=peer env=babel-test-session\n${probe}\n${fence}\n`);
  await value(c, `(%babel-note-buffer "env.md")`);
  const status = async () => (await c.request({ t: 'call', cmd: 'status', args: [] })).value as { imageGen: number };
  const before = (await status()).imageGen;
  assert.equal((await ctrlC(c, id, '(define counter')).msg, 'a: pt');
  assert.equal((await ctrlC(c, id, '(set!')).msg, 'b: 1');
  assert.equal((await ctrlC(c, id, '(set!')).msg, 'b: 2', 'the environment lasts between runs');
  assert.equal((await ctrlC(c, id, '(environment-bound?')).msg, 'c: #f', 'env= names another environment');
  assert.equal(await value(c, '(list (bound? (quote counter)) (bound? (quote mk)))'), '(#f #f)', 'nothing reached the global environment');
  assert.equal((await status()).imageGen, before, 'nothing entered the image log');
  /* Run all starts from a fresh environment: b counts 1 again. */
  const r = await c.form(`(babel-run "env.md")`);
  assert.equal(r.value, '3'); assert.equal(r.msg, 'Ran 3 blocks');
  assert.match(await textOf(c, id), /```result \{of=b\}\n1\n```/);
  assert.equal((await ctrlC(c, peer, probe)).msg, 'peer: #t', 'an explicitly named environment is shared');
  assert.equal((await ctrlC(c, id, '# Session', 'babel-reset-environment')).msg, 'Environment babel-test-session is empty now');
  assert.equal((await ctrlC(c, peer, probe)).msg, 'peer: #f', 'reset at prose clears the front matter environment');
  c.close();
});

test('in= binds data fences, results, literals and tables; results=output and silent; an unspecified value leaves no result', async () => {
  const c = await client();
  const id = note('in.md', [
    `${fence}json {#cfg}`, '{"name": "w", "sizes": [1, 2, 3]}', fence,
    `${fence}csv {#rows}`, 'a,b', '1,"x,y"', fence,
    `${fence}sexp {#forms}`, '(1 2) sym', fence,
    `${fence}scheme {#total in=cfg,rows,forms,k=10,s="str"}`, "(list (cdr (assq 'name cfg)) (apply + (cdr (assq 'sizes cfg))) rows forms k s)", fence,
    `${fence}scheme {#uses in=t=total}`, '(length t)', fence,
    `${fence}scheme {#out results=output}`, '(display "printed") 99', fence,
    `${fence}scheme {#quiet results=silent}`, '(+ 1 1)', fence,
    `${fence}scheme {#none}`, '(if #f #f)', fence,
    `${fence}result {of=none}`, 'stale', fence,
    `${fence}scheme {#early in=x=later}`, 'x', fence,
    `${fence}scheme {#later}`, '1', fence, '',
  ].join('\n'));
  await value(c, `(%babel-note-buffer "in.md")`);
  assert.equal((await ctrlC(c, id, '(list (cdr')).msg, 'total: ("w" 6 (("a" "b") (1 "x,y")) ((1 2) sym) 10 "str")');
  assert.equal((await ctrlC(c, id, '(length t)')).msg, 'uses: 6', 'a stored result reads back as the value it wrote');
  assert.equal((await ctrlC(c, id, '(display "printed")')).msg, 'out: printed');
  assert.equal((await ctrlC(c, id, '(+ 1 1)')).msg, 'quiet: 2');
  assert.equal((await ctrlC(c, id, '(if #f #f)')).msg, 'none: no result');
  const r = await ctrlC(c, id, '\nx\n');
  assert.equal(r.msg, 'early failed: later has no result yet: run it first');
  const t = await textOf(c, id);
  assert.ok(!/of=quiet/.test(t), 'silent stores nothing'); assert.ok(!/stale/.test(t), 'no value removes a stale result');
  assert.match(t, /```result \{of=out\}\nprinted\n```/);
  assert.match(t, /```result \{of=early error\}\nlater has no result yet: run it first\n```/);
  c.close();
});

test('a failing block stores the condition as a failed result; run all stops there; quit is not a result', async () => {
  const c = await client();
  const id = note('fail.md', [`${fence}scheme {#one}`, '1', fence, `${fence}scheme {#two}`, '(car 1)', fence, `${fence}scheme {#three}`, '3', fence, `${fence}scheme {#raise}`, "(raise 'boom)", fence, `${fence}html {#card}`, '<b>x</b>', fence, ''].join('\n'));
  const r = await c.form('(babel-run "fail.md")');
  assert.equal(r.value, '1'); assert.equal(r.msg, 'Stopped at two: it failed (1 ran before it)');
  const t = await textOf(c, id);
  assert.match(t, /```result \{of=two error\}\ncar: expected pair, got 1\n```/); assert.ok(!/of=three/.test(t));
  assert.equal((await ctrlC(c, id, "(raise 'boom)")).msg, 'raise failed: raised boom');
  assert.equal((await ctrlC(c, id, '<b>')).error!.report, 'No executor for html blocks (babel-define-executor)');
  /* C-g (interrupt) ends the command with quit and stores nothing. */
  note('quit.md', `${fence}scheme {#slow}\n(mailbox-receive! (make-mailbox "babel-quit"))\n${fence}\n`);
  await value(c, '(%babel-note-buffer "quit.md")');
  const rid = 'quit-1';
  c.send({ t: 'call', rid, cmd: 'babel-execute-src-block', args: [], buf: 'quit.md', ctx: { point: 20 } });
  await until(async () => (await c.call('thread-list')).value.some((t: Msg) => t.rid === rid && t.state === 'blocked' && t.waiting === 'mailbox babel-quit'), 'the Babel evaluator to block');
  c.send({ t: 'interrupt', rid });
  const q = await c.next(m => m.rid === rid && m.t === 'result');
  assert.equal(q.error!.condition, 'quit');
  assert.ok(!/result/.test(await textOf(c, 'quit.md')), 'quit is not a result');
  c.close();
});

test('named TSV rows feed Scheme; nested list results feed another block; unnamed multiline output gets its own fence', async () => {
  const c = await client();
  const data = ['# Data', `${fence}tsv name=t`, 'x\ty', '1\t2', '3\t4', fence, ''].join('\n');
  const sums = [`${fence}scheme name=sums in=t`, '(map (lambda (r) (list (car r) (apply + r))) (cdr t))', fence, ''].join('\n');
  const use = [`${fence}scheme name=use in=sums`, '(apply + (map cadr sums))', fence, ''].join('\n');
  const output = [`${fence}scheme results=output`, '(display "a\\n\\nb")', fence, ''].join('\n');
  const prose = 'Text.\n';
  const id = note('rows.md', [data, sums, use, output, prose].join('\n'));
  assert.equal((await ctrlC(c, id, 'name=sums')).msg, 'sums: ((1 3) (3 7))');
  assert.equal((await ctrlC(c, id, 'name=use')).msg, 'use: 10');
  assert.equal((await ctrlC(c, id, '(display')).msg, 'the block at line 24: a', 'the preceding results moved the unnamed block down');
  assert.equal(await textOf(c, id), [
    data, sums, `${fence}result {of=sums}\n((1 3) (3 7))\n${fence}\n`,
    use, `${fence}result {of=use}\n10\n${fence}\n`,
    output, `${fence}result\na\n\nb\n${fence}\n`, prose,
  ].join('\n'));
  c.close();
});

test('a loose result is removed at its own fence; Markdown-looking text in a plain buffer is not runnable', async () => {
  const c = await client();
  const code = `# Run\n\n${fence}scheme name=n\n(* 6 7)\n${fence}\n`;
  const id = note('loose.md', `${fence}result {of=n}\n42\n${fence}\n` + code);
  assert.equal((await ctrlC(c, id, '42', 'babel-remove-result')).value, '#t');
  assert.equal(await textOf(c, id), code);
  const plain = note('plain.txt', code);
  assert.equal((await ctrlC(c, plain, '(* 6')).error!.report, 'Babel runs in Markdown buffers');
  assert.equal(await textOf(c, plain), code);
  c.close();
});

test('R4.44 shell blocks run through the hub in the note\'s directory, with in= as shell variables; a failing status is a failed result', async () => {
  const c = await client();
  await until(async () => (await value(c, '(hub-status)')) === 'up', 'the hub');
  hub.programs.set("n=3\nprintf 'n=%s' \"$n\"", async io => { io.write('n=3\r\n'); return 0; });
  hub.programs.set('exit 2', async io => { io.write('oops\r\n'); return 2; });
  const id = note('sub/sh.md', [`${fence}sh {#count in=n=3}`, "printf 'n=%s' \"$n\"", fence, `${fence}bash {#bad}`, 'exit 2', fence, ''].join('\n'));
  await value(c, '(%babel-note-buffer "sub/sh.md")');
  assert.equal((await ctrlC(c, id, 'printf')).msg, 'count: n=3');
  const opens = await hub.waitFor(m => m.t === 'pty.open' && m.spawn && /printf/.test(m.spawn.argv[2]));
  assert.equal(opens[0].spawn.cwd, path.join(fs.realpathSync(dir.dirs.notes), 'sub'), 'the note\'s directory');
  assert.equal((await ctrlC(c, id, 'exit 2')).msg, 'bad failed: oops');
  const bash = await hub.waitFor(m => m.t === 'pty.open' && m.spawn && /exit 2/.test(m.spawn.argv[2]));
  assert.equal(bash[0].spawn.shell, 'bash');
  assert.match(await textOf(c, id), /```result \{of=bad error\}\noops\n\[exit 2\]\n```/);
  c.close();
});

test('babel-tangle writes the tangled files relative to the note through the buffers; a refused path is an error', async () => {
  const c = await client();
  const id = note('t/lit.md', [`${fence}scheme {#main noweb tangle=src/main.scm}`, '(define (main)', '  <<body>>)', fence, `${fence}scheme {#body}`, '(display "hi")', fence, `${fence}sh {tangle=yes}`, 'echo', fence, ''].join('\n'));
  await value(c, '(%babel-note-buffer "t/lit.md")');
  const r = await ctrlC(c, id, '(define (main)', 'babel-tangle', ['t/src/main.scm', 't/lit.sh'].map(p => path.join(dir.dirs.notes, p)));
  assert.equal(r.error, undefined, JSON.stringify(r.error));
  assert.equal(r.value, '("t/src/main.scm" "t/lit.sh")');
  await until(() => fs.existsSync(path.join(dir.dirs.notes, 't/src/main.scm')), 'the tangled file');
  assert.equal(fs.readFileSync(path.join(dir.dirs.notes, 't/src/main.scm'), 'utf8'), '(define (main)\n  (display "hi"))\n');
  assert.equal(fs.readFileSync(path.join(dir.dirs.notes, 't/lit.sh'), 'utf8'), 'echo\n');
  assert.equal(JSON.parse(await value(c, '(babel--expand-path "~/a/b.scm" #f)')), path.join(dir.dirs.home, 'a/b.scm'), '~/ is the home of the user edwind runs as');
  fs.mkdirSync(path.join(dir.dirs.home, '.ssh'), { recursive: true });
  note('t/bad.md', `${fence}scheme {tangle=${path.join(dir.dirs.home, '.ssh/x.scm')}}\n1\n${fence}\n`);
  await value(c, '(%babel-note-buffer "t/bad.md")');
  const bad = await ctrlC(c, 't/bad.md', '1', 'babel-tangle');
  assert.equal(bad.error!.condition, 'file-error'); assert.match(bad.error!.report, /refused/);
  c.close();
});

test('only the originating connection and frame may commit the exact reviewed, still-current export', async t => {
  const c = new EditClient(dir.cfg.socket, { kind: 'frame' }), legacy = new EditClient(dir.cfg.socket);
  for (const cli of [c, legacy]) { await cli.connect(); await cli.hello(cli === c ? { caps: { tangleReview: true } } : {}); t.after(() => cli.close()); }
  const rel = 'review', dst = (p: string) => path.join(dir.dirs.notes, rel, p);
  const id = note(rel + '/plan.md', ['~~~text {tangle=sub/new}', 'new', '~~~', '~~~text {tangle=last}', 'last', '~~~', ''].join('\n'));
  note(rel + '/last', 'precious');
  await c.open(id); await legacy.open(id);
  const msg = { t: 'call', buf: id, cmd: 'babel-tangle' };
  const raw = await legacy.request(msg);
  assert.match(raw.error?.report ?? 'silently approved', /editor frame/i);
  const forged = await c.request({ t: 'call', evaluation: {}, form: `(with-current-buffer (%babel-note-buffer "${id}") (%babel-tangle "~~~text {tangle=forged}\\nno\\n~~~" "plan" ${JSON.stringify(dst(''))} (buffer-file-name)))` });
  assert.match(forged.error?.report ?? '', /exact source text/);
  assert.ok(!fs.existsSync(dst('forged')));
  const paths = [dst('sub/new'), dst('last')];
  const begin = async () => {
    // A live Scheme call reports its error instead of suspending in the interactive debugger.
    const rid = c.newRid(); c.send({ t: 'call', form: '(babel-tangle)', evaluation: {}, buf: id, frame: 1, rid });
    const ask = await c.next(m => m.rid === rid);
    assert.equal(ask.kind, 'tangle-review', JSON.stringify(ask)); assert.deepEqual(ask.table, paths);
    return { rid, approval: { ticket: ask.init.ticket, targets: paths } };
  };
  const finish = async (rid: string, value: unknown) => {
    c.send({ t: 'answer', frame: 1, rid, value });
    return c.next(m => m.t === 'result' && m.rid === rid);
  };
  const kept = (last = 'precious') => {
    assert.equal(fs.existsSync(dst('sub')), false, 'not even an output directory was created');
    assert.equal(fs.readFileSync(dst('last'), 'utf8'), last);
  };
  const first = await begin();
  for (const [cli, frame] of [[c, 2], [legacy, 1]] as const) {
    cli.send({ t: 'answer', frame, rid: first.rid, value: first.approval });
    const ping = cli.newRid(); cli.send({ t: 'ping', rid: ping }); await cli.next(m => m.t === 'pong' && m.rid === ping);
  }
  assert.equal((await finish(first.rid, false)).value, '#f'); kept();
  const replay = await begin();
  assert.match((await finish(replay.rid, first.approval)).error?.report ?? '', /exact tangle plan/); kept();
  const altered = await begin();
  assert.match((await finish(altered.rid, { ...altered.approval, targets: paths.slice(1) })).error?.report ?? '', /exact tangle plan/); kept();
  const resubscribed = await begin();
  c.send({ t: 'close', buf: id }); await c.open(id);
  assert.match((await finish(resubscribed.rid, resubscribed.approval)).error?.report ?? '', /subscribed source/); kept();
  const staleSource = await begin();
  assert.equal((await c.edit(id, 0, [[0, '', 'x']])).t, 'ack');
  assert.equal((await c.edit(id, 1, [[0, 'x', '']])).t, 'ack');
  assert.match((await finish(staleSource.rid, staleSource.approval)).error?.report ?? '', /source changed/); kept();
  const staleDisk = await begin();
  fs.writeFileSync(dst('last'), 'formatter');
  assert.ok((await finish(staleDisk.rid, staleDisk.approval)).error); kept('formatter');
  assert.equal(await textOf(c, rel + '/plan.md'), fs.readFileSync(dst('plan.md'), 'utf8'), 'export never edits its note');
});

test('tangle protects the target across journal and file waits; linked operands do not confer write authority', { skip: process.platform === 'win32' }, async t => {
  const d = makeDir({ writablePaths: [] }), output = path.join(d.dirs.config, 'target.scm'), alias = path.join(d.dirs.config, 'alias.scm');
  t.after(() => fs.rmSync(d.root, { recursive: true, force: true }));
  fs.writeFileSync(output, 'original\n');
  fs.symlinkSync('target.scm', alias);
  const server = new Server(loadConfig(d.file), makeLog('error'));
  await server.start();
  const tangler = new EditClient(d.cfg.socket), editor = new EditClient(d.cfg.socket);
  const releases: (() => void)[] = [];
  const hold = () => {
    const h = Promise.withResolvers<void>(); releases.push(h.resolve); return h;
  };
  const reached = (barrier: Promise<void>, run: Promise<Msg>) =>
    Promise.race([barrier, run.then(r => { assert.fail(`tangle finished before the barrier: ${JSON.stringify(r)}`); })]);
  try {
    await server.listen();
    for (const c of [tangler, editor]) { await c.connect(); await c.hello({ caps: { tangleReview: true } }); }
    assert.equal((await editor.open(output)).text, 'original\n');
    const B = server.buffers, target = B.get(output), saved: string[] = [];
    await t.test('a readable note outside the write roots can export to an authorized target', async () => {
      const source = path.join(d.root, 'outside.md'), dest = path.join(d.dirs.config, 'authorized');
      const text = `~~~text {tangle=${dest}}\nfrom the read-only note\n~~~\n`;
      fs.writeFileSync(source, text);
      const opened = await tangler.open(source);
      assert.match(opened.meta!.readOnly, /outside the writable paths/);
      assert.ok(opened.buf);
      const reply = await tangler.reviewedTangle({ buf: opened.buf, cmd: 'babel-tangle' }, [dest]);
      assert.equal(reply.error, undefined, JSON.stringify(reply.error));
      assert.equal(fs.readFileSync(dest, 'utf8'), 'from the read-only note\n');
      assert.equal(fs.readFileSync(source, 'utf8'), text);
    });
    const run = async (c: EditClient, body: string, dest = output) => {
      const id = `${body}.md`;
      fs.writeFileSync(path.join(d.dirs.notes, id), `${fence}scheme {tangle=${JSON.stringify(dest)}}\n${body}\n${fence}\n`);
      return ctrlC(c, id, body, 'babel-tangle', [dest]);
    };
    for (const inside of [false, true]) await t.test(`denied target ${inside ? 'inside' : 'outside'} a write root`, async t => {
      const denied = path.join(inside ? d.dirs.config : d.root, 'denied.txt');
      fs.writeFileSync(denied, 'not a writable target', { mode: inside ? 0o444 : 0o644 });
      const target = fs.statSync(denied, { bigint: true });
      const matches = (file: fs.PathOrFileDescriptor) => {
        const s = typeof file === 'number' ? fs.fstatSync(file, { bigint: true }) : fs.statSync(file, { bigint: true, throwIfNoEntry: false });
        return s?.dev === target.dev && s.ino === target.ino;
      };
      let opens = 0, bytes = 0, wholeReads = 0;
      const open = fs.openSync;
      t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
        const fd = open(...args), flags = args[1];
        // A Linux O_PATH or a write-only handle isn't a content-readable open.
        const readable = typeof flags === 'number' ? !(flags & (0o10000000 | fs.constants.O_WRONLY)) : /r|\+/.test(flags);
        if (readable && matches(fd)) ++opens;
        return fd;
      });
      t.mock.method(fs, 'readSync', new Proxy(fs.readSync, { apply(read, self, args) {
        const n = Reflect.apply(read, self, args);
        if (matches(args[0])) bytes += n;
        return n;
      } }));
      t.mock.method(fs, 'readFileSync', new Proxy(fs.readFileSync, { apply(read, self, args) {
        if (matches(args[0])) ++wholeReads;
        return Reflect.apply(read, self, args);
      } }));
      const r = await run(tangler, inside ? 'inside' : 'outside', denied);
      assert.match(r.error?.report ?? 'export succeeded', inside ? /read-only/i : /writable|refused/i);
      if (!inside) assert.equal(opens, 0, 'outside write authority: not even a content open');
      // A denied mode inside the root can currently be discovered on the opened
      // descriptor. Neither a chunked nor a whole-content read is authorized.
      assert.deepEqual({ bytes, wholeReads }, { bytes: 0, wholeReads: 0 }, `denied target had ${opens} content opens`);
      assert.equal(B.byFile(denied), null, 'an unauthorized operand never becomes a daemon visit');
      if (!inside && process.platform === 'linux') {
        // Exercise the observer with an actual descriptor-relative spelling;
        // a counter matching only the original pathname would report zero.
        const parent = fs.openSync(path.dirname(denied), fs.constants.O_DIRECTORY);
        try {
          const fd = fs.openSync(`/proc/self/fd/${parent}/${path.basename(denied)}`, 'r');
          try { fs.readFileSync(fd); } finally { fs.closeSync(fd); }
          assert.equal(opens, 1); assert.equal(wholeReads, 1);
        } finally { fs.closeSync(parent); }
      }
    });
    const edit = async () => assert.equal((await editor.edit(target.id, target.ver, [[0, '', 'ordinary ']])).t, 'ack');
    const refused = async (r: Promise<Msg>, text: string, disk = 'original\n') => {
      const { error } = await r;
      assert.equal(error?.condition, 'file-error');
      assert.match(error.report, /tangle target changed before saving/);
      assert.equal(fs.readFileSync(output, 'utf8'), disk);
      assert.equal(target.text, text, 'the ordinary edit remains in the buffer');
    };

    const committed = Promise.withResolvers<void>(), resumeCommit = hold();
    const commit = B.seq.commit.bind(B.seq);
    t.mock.method(B.seq, 'commit', async (...args: Parameters<typeof commit>) => {
      await commit(...args);
      if (args[0] === target && args[1].ver === 1) {
        committed.resolve();
        await resumeCommit.promise;
      }
    });
    const duringCommit = run(tangler, 'during-commit');
    await reached(committed.promise, duringCommit);
    await edit();
    resumeCommit.resolve();
    await refused(duringCommit, 'ordinary during-commit\n');
    await assert.rejects(B.save(target, undefined, { automatic: true }), /autosave/i);
    await B.revert(target);

    let onSaveQueued: (() => void) | undefined;
    const save = B.save.bind(B);
    t.mock.method(B, 'save', (...args: Parameters<typeof save>) => {
      const result = save(...args);
      if (args[0] === target) onSaveQueued?.();
      return result;
    });
    const waitForSave = () => {
      const waiting = Promise.withResolvers<void>(), resume = hold();
      onSaveQueued = waiting.resolve;
      void target.runFileOp(() => resume.promise);
      return { waiting: waiting.promise, release: resume.resolve };
    };
    const admission = waitForSave();
    const beforeSave = run(tangler, 'before-save');
    await reached(admission.waiting, beforeSave);
    const journal = target.journal!, append = journal.append.bind(journal);
    const competingAppend = Promise.withResolvers<void>(), resumeEdit = hold();
    let pauseEdit = true;
    t.mock.method(journal, 'append', (...args: Parameters<typeof append>) => {
      if (!pauseEdit) return append(...args);
      pauseEdit = false;
      competingAppend.resolve();
      return resumeEdit.promise.then(() => append(...args));
    });
    const laterEdit = edit();
    await competingAppend.promise;
    admission.release();
    await refused(beforeSave, 'ordinary before-save\n');
    // A tangle has no reason to wait on a journal entry it cannot publish.
    resumeEdit.resolve();
    await laterEdit;
    await B.revert(target);

    B.on('saved', sb => { if (sb === target) saved.push(fs.readFileSync(output, 'utf8')); });
    const serial = waitForSave();
    const first = run(tangler, 'first');
    await reached(serial.waiting, first);
    const resolve = B.resolve.bind(B);
    const attempted = Promise.withResolvers<void>();
    t.mock.method(B, 'resolve', (...args: Parameters<typeof resolve>) => {
      try { return resolve(...args); } finally { if (args[0] === alias) attempted.resolve(); }
    });
    const second = run(editor, 'second', alias);
    await Promise.race([attempted.promise, second]);
    serial.release();
    assert.equal((await first).error, undefined);
    assert.match((await second).error?.report ?? 'export succeeded', /link/i);
    assert.deepEqual(saved, ['first\n']);
    assert.ok(fs.lstatSync(alias).isSymbolicLink());

    // Admission saw a distinct regular draft. Change only that visited leaf
    // after replacement but before the versioned file operation can commit.
    const draft = path.join(d.dirs.config, 'draft');
    fs.writeFileSync(draft, 'draft'); await editor.open(draft);
    const draftVisitor = B.get(draft);
    assert.equal((await editor.edit(draft, 0, [[0, '', 'unsaved ']])).t, 'ack');
    const held = waitForSave(), competing = run(tangler, 'competing');
    await reached(held.waiting, competing);
    fs.unlinkSync(draft); fs.symlinkSync(output, draft); held.release();
    assert.match((await competing).error?.report ?? 'export succeeded', /modified.*alias/i);
    assert.equal(fs.readFileSync(output, 'utf8'), 'first\n');
    // The absolute spelling can now resolve to the output (~-relative buffer IDs).
    assert.equal(B.byJid.get(draftVisitor.jid), draftVisitor);
    assert.equal(draftVisitor.text, 'unsaved draft');
    assert.equal(draftVisitor.modified, true);
    fs.unlinkSync(draft); fs.writeFileSync(draft, 'draft');
    await B.revert(target);

    // No replacement batch is needed, but save admission must still check the observed version.
    const same = waitForSave();
    const noReplacement = ctrlC(tangler, 'first.md', 'first', 'babel-tangle', [output]);
    await reached(same.waiting, noReplacement);
    await edit();
    same.release();
    await refused(noReplacement, 'ordinary first\n', 'first\n');
  } finally {
    for (const release of releases) release();
    for (const c of [tangler, editor]) if (c.sock) c.close();
    await server.stop();
  }
});

test('a block removed while it runs leaves the result below it alone; tangle refuses the note itself and keeps name: as a file name; a plain call that cannot wait stores nothing', async t => {
  const c = await client(), c2 = await client();
  const gate = Promise.withResolvers<void>();
  t.after(() => { gate.resolve(); hub.programs.delete('echo A'); c.close(); c2.close(); });
  hub.programs.set('echo A', async io => { await gate.promise; io.write('A-OUTPUT\r\n'); return 0; });
  const A = `${fence}sh {#a}\necho A\n${fence}\n`, B = `${fence}scheme {#b}\n(+ 1 1)\n${fence}\n\n${fence}result {of=b}\n2\n${fence}\n`;
  const race = note('race.md', A + B);
  await value(c, '(%babel-note-buffer "race.md")');
  const run = ctrlC(c, race, 'echo A');
  await hub.waitFor(m => m.t === 'pty.open' && m.spawn?.argv[2]?.endsWith('echo A') === true);
  await value(c2, `(with-current-buffer (%babel-note-buffer "race.md") (delete-region 1 ${A.length + 1}))`);
  gate.resolve();
  assert.match((await run).error?.report ?? '', /a was removed while it ran/);
  assert.equal(await textOf(c, race), B, "a's output did not land on b");

  note('other.md', 'precious\n');
  await value(c, '(%babel-note-buffer "other.md")');
  const tangle = note('t.md', `${fence}scheme {tangle=name:other.md}\n(clobber)\n${fence}\n`);
  await value(c, '(%babel-note-buffer "t.md")');
  const r = await ctrlC(c, tangle, '(clobber', 'babel-tangle', [path.join(dir.dirs.notes, 'name:other.md')]);
  assert.equal(r.error, undefined, JSON.stringify(r.error));
  assert.equal(await textOf(c, 'other.md'), 'precious\n', 'the buffer named other.md is untouched');
  assert.equal(fs.readFileSync(path.join(dir.dirs.notes, 'name:other.md'), 'utf8'), '(clobber)\n', 'the file name:other.md got the text');

  const self = note('self.md', `# Prose\n\n${fence}md {tangle=yes}\nsnippet\n${fence}\n`);
  await value(c, '(%babel-note-buffer "self.md")');
  const s = await ctrlC(c, self, 'snippet', 'babel-tangle');
  assert.equal(s.error!.condition, 'file-error'); assert.match(s.error!.report, /cannot tangle onto itself/);
  assert.match(await textOf(c, self), /^# Prose/);

  const plain = `${fence}scheme\n(+ 1 2)\n${fence}\n`;
  const o = note('plain.md', plain);
  // A macro transformer runs synchronously even when invoked from a cooperative evaluation.
  const e = await c.form(`(let ()
    (define-macro (run-babel-synchronously)
      (with-current-buffer (%babel-note-buffer "plain.md") (goto-char (point-min)) (babel-execute-src-block)))
    (run-babel-synchronously))`);
  assert.equal(e.error!.condition, 'cannot-block', JSON.stringify(e.error));
  assert.equal(await textOf(c, o), plain, 'no result was stored');
});

test('R14.15 nothing runs on open', async () => {
  const c = await client();
  const plain = `${fence}scheme {#x}\n(car 1)\n${fence}\n`;
  const id = note('open.md', plain);
  assert.equal((await c.open(id)).text, plain);
  assert.ok(!(await c.call('thread-list')).value.some((t: Msg) => /babel/.test(t.name)), 'opening the note started no evaluator');
  assert.equal(await textOf(c, id), plain, 'opening the note ran nothing');
  assert.equal(await value(c, '(featurep (quote babel))'), '#t');
  c.close();
});
