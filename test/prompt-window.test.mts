// The prompt window (scm/prompt-window.scm on native/js/prompt-session.ts), in both evaluators: made-up sessions of
// Claude Code and omp in a made-up file system, processes included. The program itself is tested in native/tests/terminal.rs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { freshFrame } from './frame-runtime.mts';

const { coreSource } = createRequire(import.meta.url)('../src/host-node.cts');
const NATIVE = fileURLToPath(new URL('../native/js', import.meta.url));
type Runtime = any; // any: Edwin's core (src) is outside this program's types
type Json = Record<string, any>; // any: records of other programs
const HOME = '/home/me', CWD = '/home/me/garden', OWN = `${HOME}/.claude/projects/-home-me-garden/s-1.jsonl`;

/** A session as Claude Code writes it. */
class Claude {
  lines: string[] = [];
  last: string | null = null;
  clock = Date.parse('2026-01-05T09:00:00Z');
  put(r: Json, parent = this.last): string {
    const uuid = `u${this.lines.length}`; this.clock += 1000;
    this.lines.push(JSON.stringify({ parentUuid: parent, isSidechain: false, ...r, uuid, timestamp: new Date(this.clock).toISOString() }));
    return this.last = uuid;
  }
  you(text: string, parent = this.last) { return this.put({ type: 'user', message: { role: 'user', content: text }, origin: { kind: 'human' } }, parent); }
  says(text: string) { return this.put({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } }); }
  tool(name: string, input: Json, result: string, failed = false) {
    const id = `t${this.lines.length}`;
    this.put({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } });
    return this.put({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: result, is_error: failed }] } });
  }
  get text() { return this.lines.map(l => l + '\n').join(''); }
}
const stat = (pid: number, name: string, parent: number, tty = 0) => `${pid} (${name}) S ${[parent, 0, 0, tty, ...Array(14).fill(0)].join(' ')} ${pid}00 0 0`;

/** An editor with a prompt, started from the process 10 by way of a shell. FILES are the made-up file system. */
async function prompt(mode: 'direct' | 'gen', files: Map<string, string>, { cols = 160, open = true, links = new Map<string, string>() } = {}) {
  const ctx = freshFrame(mode), { Ed, L, EdHost: H } = ctx as Runtime, E = Ed.E, reads: [number, number][] = [];
  files.set('/proc/self/stat', stat(30, 'edwin', 20)); files.set('/proc/20/stat', stat(20, 'sh (a)', 10));
  const encode = new TextEncoder(), id = { of: 'one' };
  const below = (dir: string) => [...new Set([...files.keys(), ...links.keys()].filter(f => f.startsWith(dir + '/')).map(f => f.slice(dir.length + 1).split('/')[0]))];
  H.dirs = { home: HOME };
  H.files = {
    readRegular: (f: string) => files.get(f) ?? null, exists: (f: string) => files.has(f),
    truename: (f: string) => { const to = links.get(f); if (!to) throw new Error('no such file'); return to; }, tree: { names: below },
    async readRegularLines(f: string, limit: number, from: number) {
      if (!files.has(f)) return null;
      const all = encode.encode(files.get(f)), bytes = all.subarray(from, from + limit);
      reads.push([from, bytes.length]);
      const first = from ? bytes.indexOf(10) + 1 : 0, last = bytes.lastIndexOf(10) + 1, start = from && !first ? last : first;
      const own = new (vm.runInContext('Uint8Array', ctx))(bytes.subarray(start, last));
      return { bytes: own, start: from + start, end: from + last, size: all.length, identity: id.of };
    },
  };
  (ctx as Runtime).EdNativeHost = { env: () => undefined };
  // The native editor ships the job to a thread as it stands; Node's pool takes no functions.
  const pool = (ctx as Runtime).EdPool; let job: (x: unknown) => unknown;
  Object.assign(ctx, { EdPool: { ...pool, define: (_: string, f: typeof job) => { job = f; }, run: async (name: string, x: unknown, o: unknown) => (name === 'prompt-session' ? job(x) : pool.run(name, x, o)) } });
  const { text, filename } = coreSource('prompt-session', NATIVE);
  vm.runInContext(text, ctx, { filename });
  Ed.boot({ host: H });
  Ed.makeFrame(null, { backend: { size: () => ({ cols, rows: 40 }), draw() {} } });
  Ed.setWindowBuffer(Ed.getBufferCreate('claude-prompt-1.md'));
  const settle = async () => { for (let i = 0; i < 6; i++) { await Ed.whenIdle(); await new Promise(r => setTimeout(r, 0)); } };
  const press = async (keys: string) => { for (const k of Ed.kbd(keys).split(' ')) Ed.feedKey(k); await settle(); };
  const ev = (code: string) => { L.resetOps(); return L.evalText(code); };
  const pane = (): string[] => (Ed.getBuffer(ev('(buffer-name (window-buffer prompt-window--pane))')).text as string).split('\n').map((l: string) => l.trimEnd());
  /** The lines the bar stands before. */
  const bar = () => pane().filter(l => l.startsWith('▌')).map(l => l.slice(2));
  const answers = () => Array.from(ev('(prompt-session-answers prompt-window--session)') as Runtime[], a => a[2] as string);
  const prompts = () => Array.from(ev('(prompt-session-turns prompt-window--session)') as Runtime[], a => a[2] as string | false);
  if (open) { ev("(call-interactively 'prompt-window)"); await settle(); }
  return { Ed, E, ev, press, settle, pane, bar, answers, prompts, reads, id, files };
}
/** The file system of Claude Code as process 10, with SESSION. */
const claude = (session?: Claude) => new Map([['/proc/10/stat', stat(10, 'claude', 1)],
  [`${HOME}/.claude/sessions/10.json`, JSON.stringify({ pid: 10, sessionId: 's-1', cwd: CWD, procStart: '1000' })], ...session ? [[OWN, session.text] as [string, string]] : []]);

for (const mode of ['direct', 'gen'] as const) {
  test(`${mode}: the last answer stands beside the prompt, whole, and the prompt keeps the cursor`, async () => {
    const c = new Claude();
    c.you('Water the beds'); c.says('I look first.'); c.tool('Read', { file_path: `${CWD}/plan.md` }, 'beds');
    c.says('The beds are **wet** now.\n\n## Next\n\n- Weed the first bed\n- Ask `me` about the second\n\n| Bed | Days |\n|---|---|\n| By the wall | 1 |');
    const s = await prompt(mode, claude(c));
    assert.equal(s.E.current.name, 'Prompt');
    assert.deepEqual(s.pane().slice(0, 9), ['▌ The beds are wet now.', '', '  Next', '  • Weed the first bed', '  • Ask me about the second', '', '  Bed         │ Days', '  ────────────┼─────', '  By the wall │ 1']);
    // From insert state, which it does not leave; the heading alone is nothing to answer.
    await s.press('i H i C-<down>');
    assert.deepEqual(s.bar(), ['• Weed the first bed']);
    await s.press('C-<down> M-q ! C-<up>');
    assert.equal(s.E.current.text, 'Hi\n\n> - Ask `me` about the second\n\n!\n');
    assert.equal(s.E.current.name, 'Prompt'); assert.equal(s.E.current.evilState, 'insert');
  });

  test(`${mode}: older and newer answers, the prompts and what came of them, and one of them opened`, async () => {
    const c = new Claude();
    c.you('Plant the beans'); c.tool('Bash', { command: 'plant', description: 'Plant them' }, 'no\nspade', true); c.tool('Edit', { file_path: `${CWD}/plan.md` }, ''); c.says('The beans are planted.');
    c.you('And the peas?'); c.says('Those too.');
    const s = await prompt(mode, claude(c));
    assert.deepEqual(s.bar(), ['Those too.']);
    await s.press('M-p'); assert.deepEqual(s.bar(), ['The beans are planted.']);
    await s.press('M-p'); assert.deepEqual(s.bar(), ['The beans are planted.'], 'there is none before the first');
    await s.press('M-i');
    assert.ok(s.pane().some(l => l.endsWith('1 failed, 1 file changed, 1 command, 5s')), s.pane().join('\n'));
    assert.match(s.bar()[1], /Plant the beans$/, 'the bar is on the prompt of the answer shown');
    await s.press('M-n M-i'); assert.deepEqual(s.bar(), ['Those too.'], 'and the answer shown is that of the prompt with the bar');
    await s.press('M-i M-p'); s.ev('(select-window prompt-window--pane)'); await s.press('RET');
    assert.ok(s.pane().some(l => l.includes('✗ Bash Plant them')) && s.pane().some(l => l.trim() === 'no'), s.pane().join('\n'));
    await s.press('q'); assert.equal(s.E.current.name, 'Prompt');
  });

  test(`${mode}: M-? quotes the agent’s questions one after the other, and only the questions`, async () => {
    const c = new Claude();
    c.you('Plan it'); c.says('Is it done? It is, see `who?` and http://a.b/?q=1.\n\n```\nwhat?\n```\n\n> Your words?\n\n## Open\n\n- **Shall it run while you are away?** It needs someone, e.g. a friend. And who\n  would that be?\n  1. A neighbour?\n- Nothing else.\n\n2. Beans or peas? Both? pytest can tell.\n\nDo you mind?');
    const s = await prompt(mode, claude(c)), text = () => s.E.current.text as string;
    await s.press('M-?'); assert.equal(text(), '> Is it done?\n\n\n');
    await s.press('u'); assert.equal(text(), '');
    await s.press('i M-? y e s M-? n o'); assert.equal(text(), '> Is it done?\n\nyes\n\n> Shall it run while you are away?\n\nno\n');
    assert.equal(s.bar()[0], '• Shall it run while you are away? It needs someone, e.g. a friend. And who');
    await s.press('M-? M-?'); assert.match(text(), /> And who would that be\?\n\n> 1\. A neighbour\?\n\n\n?$/);
    await s.press('ESC M-i M-?'); assert.match(text(), /> 2\. Beans or peas\? Both\?\n\n\n?$/); assert.deepEqual(s.bar(), ['2. Beans or peas? Both? pytest can tell.']);
    await s.press('C-<down> M-q');   // quoted whole, it is answered too
    const all = text(); await s.press('M-?'); assert.equal(text(), all); assert.match(s.E.echo, /No question is left/); assert.equal(s.E.current.name, 'Prompt');
  });

  test(`${mode}: M-? passes over a quotation in an item, and quotes every line of what has other line ends`, async () => {
    const c = new Claude();
    c.you('Plan it'); c.says('- > Ready?\n- Mine?\n  > Yours?\n\n1. - > Deep?\n\nShall\rwe go?\r\nNow?');
    const s = await prompt(mode, claude(c));
    await s.press('M-? M-?'); assert.equal((s.E.current.text as string).trimEnd(), '> Mine?\n\n> Shall we go? Now?');
    await s.press('M-?'); assert.match(s.E.echo, /No question is left/);
    await s.press('C-<down> M-q'); assert.ok((s.E.current.text as string).trimEnd().split('\n').slice(4).every(l => l.startsWith('>')), s.E.current.text); assert.doesNotMatch(s.E.current.text, /\r/);
  });

  test(`${mode}: the prompts are narrowed as one types; C-g leaves them as they were`, async () => {
    const c = new Claude();
    for (const [a, b] of [['Plant beans', 'Done.'], ['Plant peas', 'They stand by the wall.'], ['Rest', 'Good.']]) { c.you(a); c.says(b); }
    const s = await prompt(mode, claude(c));
    const shown = () => s.pane().filter(l => /\d\d:\d\d /.test(l)).map(l => l.replace(/^.*\d\d:\d\d /, ''));
    await s.press('M-/ w a l l'); assert.deepEqual(shown(), ['Plant peas']);
    await s.press('C-g'); assert.deepEqual(shown(), ['Plant beans', 'Plant peas', 'Rest']);
    await s.press('M-/ b e a n s RET'); assert.deepEqual(shown(), ['Plant beans']);
    assert.equal(s.E.current.text, '');
  });

  test(`${mode}: the word looked for is seen, however far on in its line it stands`, async () => {
    const c = new Claude();
    c.you('Water them'); c.says(`${'A long line about the beds and what they need. '.repeat(8)}The barrel leaks.`);
    const s = await prompt(mode, claude(c)); await s.press('M-/ b a r r e l RET');
    assert.ok(s.pane().some(l => /… .*The barrel/.test(l)), s.pane().join('\n'));
  });

  test(`${mode}: the place in an answer is kept, and a long prompt is whole while the bar is on it`, async () => {
    const c = new Claude();
    c.you('Plant beans'); c.says('One.\n\nTwo.\n\nThree.');
    c.you(`Water ${'the beds and '.repeat(12)}the end`); c.says('Four.\n\nFive.');
    const s = await prompt(mode, claude(c));
    await s.press('C-<down>'); assert.deepEqual(s.bar(), ['Five.']);
    await s.press('M-i'); assert.match(s.bar().join('\n'), /the end/); assert.ok(!s.pane().some(l => l.includes('…')));
    await s.press('M-p'); assert.match(s.bar()[1], /Plant beans/); assert.ok(!s.pane().some(l => l.includes('the end')));
    await s.press('M-i C-<down> C-<down>'); assert.deepEqual(s.bar(), ['Three.']);
    await s.press('M-n'); assert.deepEqual(s.bar(), ['Five.']);
    await s.press('M-p'); assert.deepEqual(s.bar(), ['Three.']);
  });
}

test('below a quotation is an empty line to stand on, in Normal state too', async () => {
  const c = new Claude(); c.you('One'); c.says('First.\n\nSecond.');
  const s = await prompt('direct', claude(c));
  await s.press('M-q i Y e s ESC'); assert.equal(s.E.current.text, '> First.\n\nYes\n');
  await s.press('C-<down> M-q i N o'); assert.equal(s.E.current.text, '> First.\n\nYes\n\n> Second.\n\nNo\n');
  const begun = await prompt('direct', claude(c));
  await begun.press('i H i ESC 0 M-q i Y e s'); assert.equal(begun.E.current.text, 'Hi\n\n> First.\n\nYes\n');
});

test('no completions come up by themselves in a prompt; TAB asks for them', async () => {
  const c = new Claude(); c.you('One'); c.says('Rhododendron.');
  const s = await prompt('direct', claude(c));
  await s.press('i R h o d'); assert.ok(!s.E.corfu);
  await s.press('TAB'); assert.equal(s.E.current.text, 'Rhododendron');
});

test(':wq and ZZ give the prompt back from the prompt and the pane; another file opened from there they only save and close', async () => {
  const c = new Claude(); c.you('One'); c.says('Two.');
  const s = await prompt('direct', claude(c));
  s.ev("(begin (define given '()) (set! prompt-window-finish (lambda () (set! given (cons (buffer-name) given)))) (define prompt (current-buffer)))");
  const leave = (command: string) => { try { s.ev(`(${command})`); } catch { /* the made-up file system writes nothing */ } return s.ev('(length given)'); };
  assert.equal(leave('evil-save-and-quit'), 1); assert.equal(leave('evil-save-modified-and-close'), 2);
  s.ev('(select-window prompt-window--pane)'); assert.equal(leave('evil-save-and-quit'), 3);
  s.ev('(begin (select-window (get-buffer-window prompt)) (switch-to-buffer (get-buffer-create "plan.md")))');
  assert.equal(leave('evil-save-and-quit'), 3); assert.equal(leave('evil-save-modified-and-close'), 3);
});

test('faults of spelling are marked with and without a session, but not the agent’s own words; the pane names the key while there are any', async () => {
  const c = new Claude(); c.you('First.'); c.says('The zorbl waters the beds.');
  for (const session of [true, false]) {
    const t = await prompt('direct', session ? claude(c) : new Map());
    t.ev("(define keys-named '()) (let ((old agent-surface-title!)) (set! agent-surface-title! (lambda (title hint) (set! keys-named hint) (old title hint))))");
    t.E.current.text = 'Ask teh zorbl now';
    const found = (list: string) => { t.ev(`(begin (set! %eglot-diagnostics (lambda () (vector ${list}))) (eglot-diagnostics-function (current-buffer)))`); };
    const marks = () => t.ev('(length writing--marks)');
    found('(vector 5 8 "SpellCheck" "" "teh" "Ask teh zorbl now" 4) (vector 9 14 "SpellCheck" "" "zorbl" "Ask teh zorbl now" 8)');
    assert.equal(marks(), session ? 1 : 2);
    if (session) assert.match(t.ev('keys-named') as string, /^M-s put right/);
    await t.press('M-S'); assert.equal(marks(), 0); assert.equal(t.E.current.textProperties?.get('face')?.length ?? 0, 0);
    assert.equal(t.ev('eglot-quiet'), true);
    if (session) { assert.doesNotMatch(t.ev('keys-named') as string, /M-s/); t.ev('(select-window prompt-window--pane)'); await t.press('M-S q'); }
    else await t.press('i M-S');
    assert.equal(marks(), session ? 1 : 2, 'shown again, from the pane too');
    found(''); assert.equal(marks(), 0);
    if (session) assert.doesNotMatch(t.ev('keys-named') as string, /M-s/);
  }
});
test('asked for again, also from the pane, it is the same prompt that is given back', async () => {
  const c = new Claude(); c.you('One'); c.says('First.');
  const s = await prompt('direct', claude(c));
  s.ev('(select-window prompt-window--pane)'); s.ev("(call-interactively 'prompt-window)"); await s.settle();
  assert.equal(s.ev('(buffer-name prompt-window--prompt)'), 'Prompt'); assert.equal(s.ev('(length (window-list))'), 2);
});

test('a record that is not what it should be is passed over alone, and a file that is gone is not read for ever', async () => {
  const c = new Claude(); c.you('One');
  c.put({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 7 }] } }); c.lines.push('{"half'); c.says('First.');
  const files = claude(c), s = await prompt('direct', files);
  assert.deepEqual(s.bar(), ['First.']);
  const lost = claude(c), gone = await prompt('direct', lost, { open: false }); gone.ev("(call-interactively 'prompt-window)"); lost.delete(OWN);
  await gone.settle(); await gone.press('M-i'); assert.ok(!gone.pane().some(l => l.includes('Reading')), gone.pane().join('\n'));
});

test('what was left behind by going back is no part of the conversation, wherever the reading began', async () => {
  const c = new Claude();
  c.you('One'); const one = c.says('First.'); c.you('Two'); c.says('x'.repeat(3 << 20)); c.you('Two again', one); c.says('Second.');
  const s = await prompt('direct', claude(c));
  assert.deepEqual(s.bar(), ['Second.']);
  await s.press('M-p');
  assert.deepEqual(s.prompts(), ['One', 'Two again']); assert.deepEqual(s.bar(), ['First.']);
});

test('a long session is read from its end, and only as far as is asked for', async () => {
  const c = new Claude();
  for (let i = 0; i < 40; i++) { c.you(`Prompt ${i}`); c.tool('Read', { file_path: 'a' }, 'word '.repeat(100_000)); c.says(`Answer ${i}`); }
  const s = await prompt('direct', claude(c)), size = Buffer.byteLength(c.text);
  assert.deepEqual(s.bar(), ['Answer 39']);
  assert.ok(s.reads.reduce((n, [, k]) => n + k, 0) < 3 << 20, 'the first answer needs no more');
  await s.press('M-i');
  for (let i = 0; i < 40 && !s.ev('(prompt-session-whole? prompt-window--session)'); i++) await s.settle();
  assert.deepEqual(s.prompts(), Array.from({ length: 40 }, (_, i) => `Prompt ${i}`));
  assert.ok(s.reads.reduce((n, [, k]) => n + k, 0) < 1.3 * size, 'no part is read again and again');
});

test('one record longer than what is read at once does not hide the answer before it', async () => {
  const c = new Claude();
  c.you('Draw it'); c.says('Here it is.'); c.you('Again'); c.tool('Read', { file_path: 'a.png' }, 'x'.repeat(6 << 20));
  const s = await prompt('direct', claude(c));
  assert.deepEqual(s.bar(), ['Here it is.']);
});

test('an answer that comes while the prompt is written is one key away', async () => {
  const c = new Claude();
  c.you('Water the beds'); c.says('I begin.'); c.tool('Bash', { command: 'water' }, '');
  const files = claude(c), s = await prompt('direct', files);
  assert.deepEqual(s.bar(), ['I begin.']); assert.match(String(s.ev('(vector-ref (vector-ref (prompt-session-answers prompt-window--session) 0) 4)')), /true/, 'it has not ended');
  c.says('The beds are wet.'); files.set(OWN, c.text);
  await s.press('M-n'); assert.deepEqual(s.bar(), ['The beds are wet.']);
  s.id.of = 'another'; await s.press('M-n');
  assert.match(s.E.echo, /replaced by another/);
});

test('words that are not the owner’s are no prompts', async () => {
  const c = new Claude();
  c.you('Look after the garden'); c.says('Two helpers are at work.');
  c.put({ type: 'user', message: { role: 'user', content: '<task-notification><summary>Helper &quot;beans&quot; is done</summary></task-notification>' }, origin: { kind: 'task-notification' } }); c.says('The beans are done.');
  c.put({ type: 'user', isMeta: true, message: { role: 'user', content: 'Caveat' } });
  c.put({ type: 'user', isSidechain: true, message: { role: 'user', content: 'To a helper' } });
  c.put({ type: 'attachment', attachment: { type: 'queued_command', prompt: 'And the peas', origin: { kind: 'human' } } }); c.says('Those too.');
  c.put({ type: 'user', message: { role: 'user', content: '<command-name>/clear</command-name><command-args>all</command-args>' } });
  const s = await prompt('direct', claude(c));
  assert.deepEqual(s.prompts(), ['Look after the garden', 'And the peas', '/clear all']);
  assert.deepEqual(s.answers(), ['Two helpers are at work.', 'The beans are done.', 'Those too.']);
});

test('omp: the session it holds open, not that of its helper', async () => {
  const dir = `${HOME}/.omp/agent/sessions/-garden-`, file = `${dir}/2026-01-05_0a1b.jsonl`;
  const lines = [{ type: 'session', id: '0a1b', cwd: CWD }, { type: 'message', id: 'a', parentId: null, message: { role: 'user', content: [{ type: 'text', text: 'Water the beds' }] } },
    { type: 'message', id: 'b', parentId: 'a', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'water' } }] } },
    { type: 'message', id: 'c', parentId: 'b', message: { role: 'toolResult', toolCallId: 'c1', isError: true, content: [{ type: 'text', text: 'no water' }] } },
    { type: 'message', id: 'd', parentId: 'c', message: { role: 'assistant', content: [{ type: 'text', text: 'The tap is shut.' }] } }];
  const files = new Map([['/proc/10/stat', stat(10, 'omp', 1)], [file, lines.map(l => JSON.stringify(l) + '\n').join('')]]);
  const links = new Map([['/proc/10/fd/3', `${dir}/2026-01-05_0a1b/helper_1.jsonl`], ['/proc/10/fd/4', file], ['/proc/10/fd/5', '/dev/null']]);
  const s = await prompt('direct', files, { links });
  assert.deepEqual(s.prompts(), ['Water the beds']); assert.deepEqual(s.bar(), ['The tap is shut.']);
  assert.equal(s.ev('(vector-ref (vector-ref (prompt-session-turns prompt-window--session) 0) 5)'), 1);
  // Another program that has such a file open did not ask for this prompt.
  const shell = new Map(files); shell.set('/proc/10/stat', stat(10, 'bash', 1));
  assert.equal((await prompt('direct', shell, { links })).ev('prompt-window--session'), false);
});

test('a pane that another text was put in is a window to go on in', async () => {
  const c = new Claude(); c.you('One'); c.says('First.');
  const s = await prompt('direct', claude(c));
  assert.equal(s.ev('(quit-leaves-window?)'), false);
  s.ev('(set-window-buffer prompt-window--pane (get-buffer-create "other"))');
  assert.equal(s.ev('(quit-leaves-window?)'), true);
});

test('a session just begun has no answer yet; without a session the prompt stands alone', async () => {
  const s = await prompt('direct', claude());
  assert.deepEqual(s.pane(), ['▌ No answer yet.', '']);
  await s.press('i a M-i M-i M-p M-n C-<down>'); assert.equal(s.E.current.text, 'a');
  // A file left by a process that had the number before is not about this one.
  const old = claude(new Claude()); old.set('/proc/10/stat', stat(10, 'claude', 1).replace('1000', '7'));
  const alone = await prompt('direct', old);
  assert.equal(alone.ev('prompt-window--session'), false); assert.equal(alone.ev('(length (window-list))'), 1);
  assert.equal(alone.E.current.name, 'claude-prompt-1.md');
});

test('the pane stands above the prompt where there is no room beside it, and can be put away', async () => {
  const c = new Claude(); c.you('One'); c.says('First.');
  const s = await prompt('direct', claude(c), { cols: 80 });
  const rows = () => Array.from(s.ev('(list->vector (map (lambda (r) (list->vector (list (eq? (vector-ref r 0) prompt-window--pane) (vector-ref r 2) (vector-ref r 4)))) (window-geometry)))') as Runtime[], r => [...r]);
  const [pane, own] = rows().sort((a, b) => Number(b[0]) - Number(a[0]));
  assert.ok(pane[2] <= own[1], 'the pane is above'); assert.ok(own[2] - own[1] >= 13, 'the prompt has a third of the lines');
  await s.press('M-r'); assert.equal(rows().length, 1);
  await s.press('M-r'); assert.equal(rows().length, 2); assert.equal(s.E.current.name, 'Prompt');
});
