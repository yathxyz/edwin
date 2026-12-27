// The prompt window (scm/prompt-window.scm on native/js/prompt-session.ts), in both evaluators: made-up sessions of
// Claude Code, omp and Codex in a made-up file system, processes included. The program itself is tested in native/tests/terminal.rs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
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
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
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
  (ctx as Runtime).EdNativeHost = { env: () => undefined }; (ctx as Runtime).__n = { aiSha256: sha256 };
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

/* ---------- the same conversation, as each of them saves it ---------- */
/** What a conversation is made of. A helper answers at once; what it says comes later, by `hears`. */
interface Teller {
  you(text: string): void; says(text: string): void; hears(helper: string, text: string): void; stops(): void; compacts(): void;
  runs(command: string, output: string, exit?: number): void; reads(file: string, text: string): void; searches(words: string, found: string): void;
  edits(file: string): void; helper(name: string, task: string): void; readonly files: Map<string, string>; readonly links: Map<string, string>;
}
class AsClaude extends Claude implements Teller {
  override you(text: string) { return super.you(text); }
  hears(helper: string, text: string) { this.put({ type: 'user', message: { role: 'user', content: `<task-notification><summary>${helper}: ${text}</summary></task-notification>` }, origin: { kind: 'task-notification' } }); }
  stops() { this.put({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }); }
  compacts() { this.put({ type: 'system', subtype: 'compact_boundary' }); this.put({ type: 'user', isCompactSummary: true, message: { role: 'user', content: 'What came before: barrels' } }); }
  runs(command: string, output: string, exit = 0) { this.tool('Bash', { command }, exit ? `Exit code ${exit}\n${output}` : output, exit !== 0); }
  reads(file: string, text: string) { this.tool('Read', { file_path: `${CWD}/${file}` }, text); }
  searches(pattern: string, found: string) { this.tool('Grep', { pattern }, found); }
  edits(file: string) { this.tool('Edit', { file_path: `${CWD}/${file}`, old_string: 'a', new_string: 'b' }, 'Done'); }
  helper(name: string, prompt: string) { this.tool('Agent', { description: name, prompt }, 'Started'); }
  get files() { return claude(this); }
  links = new Map<string, string>();
}
class AsOmp implements Teller {
  lines: string[] = [JSON.stringify({ type: 'session', id: '0a1b', cwd: CWD })];
  put(r: Json) { const n = this.lines.length; this.lines.push(JSON.stringify({ id: `m${n}`, parentId: n > 1 ? `m${n - 1}` : null, timestamp: new Date(Date.parse('2026-01-05T09:00:00Z') + n * 1000).toISOString(), ...r })); }
  message(m: Json) { this.put({ type: 'message', message: m }); }
  tool(name: string, input: Json, text: string, isError = false) {
    const id = `c${this.lines.length}`;
    this.message({ role: 'assistant', content: [{ type: 'toolCall', id, name, arguments: input }], stopReason: 'toolUse' });
    this.message({ role: 'toolResult', toolCallId: id, toolName: name, isError, content: [{ type: 'text', text }] });
  }
  you(text: string) { this.message({ role: 'user', content: [{ type: 'text', text }] }); }
  says(text: string) { this.message({ role: 'assistant', content: [{ type: 'thinking', thinking: 'Hm, barrels' }, { type: 'text', text }], stopReason: 'stop' }); }
  hears(helper: string, text: string) { this.message({ role: 'user', attribution: 'agent', content: [{ type: 'text', text: `${helper}: ${text}` }] }); }
  stops() { this.message({ role: 'assistant', content: [], stopReason: 'aborted', errorMessage: 'Request was aborted' }); }
  compacts() { this.put({ type: 'compaction', summary: 'What came before: barrels' }); }
  runs(command: string, output: string, exit = 0) { this.tool('bash', { command }, output, exit !== 0); }
  reads(path: string, text: string) { this.tool('read', { path }, text); }
  searches(pattern: string, found: string) { this.tool('grep', { pattern }, found); }
  edits(path: string) { this.tool('edit', { path, edits: [] }, 'Done'); }
  helper(name: string, prompt: string) { this.tool('task', { description: name, prompt }, 'Started'); }
  get files() { return new Map([['/proc/10/stat', stat(10, 'omp', 1)], [`${HOME}/.omp/agent/sessions/-garden-/2026-01-05_0a1b.jsonl`, this.lines.map(l => l + '\n').join('')]]); }
  links = new Map([['/proc/10/fd/4', `${HOME}/.omp/agent/sessions/-garden-/2026-01-05_0a1b.jsonl`]]);
}
const ROOT = '01a2b3c4-0000-7000-8000-000000000001', HELPER = '01a2b3c4-0000-7000-8000-000000000002', OLDER = '01a2b3c4-0000-7000-8000-000000000003', OTHER = '01a2b3c4-0000-7000-8000-000000000004';
const rollout = (id: string, home = `${HOME}/.codex`) => `${home}/sessions/2026/01/05/rollout-2026-01-05T09-00-00-${id}.jsonl`, lock = (id: string) => `${HOME}/.codex/thread-writer-locks/${id}.lock`;
const jsonl = (rows: Json[]) => rows.map(r => JSON.stringify(r) + '\n').join('');
/** Codex as it is now: its model writes scripts that call the tools, and what those did is saved as items. */
class AsCodex implements Teller {
  rows: Json[] = [];
  clock = Date.parse('2026-01-05T09:00:00Z');
  get mode() { return 'paginated'; }
  constructor(meta: Json = {}) {
    this.put('session_meta', { id: ROOT, session_id: ROOT, cwd: CWD, source: 'cli', history_mode: this.mode, ...meta });
    this.message('developer', '<permissions instructions>Water nothing: barrels</permissions instructions>');
    this.message('user', '# AGENTS.md instructions for /home/me/garden\n\n<INSTRUCTIONS>\nMind the barrels\n</INSTRUCTIONS>');
    this.message('user', `<environment_context>\n  <cwd>${CWD}</cwd>\n</environment_context>`);
  }
  put(type: string, payload: Json) { this.clock += 1000; this.rows.push({ timestamp: new Date(this.clock).toISOString(), type, payload }); }
  event(payload: Json) { this.put('event_msg', payload); }
  response(payload: Json) { this.put('response_item', payload); }
  message(role: string, text: string) { this.response({ type: 'message', role, content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }] }); }
  item(item: Json) { this.event({ type: 'item_completed', thread_id: ROOT, turn_id: 't', item }); }
  get id() { return `call_${this.rows.length}`; }
  /** A script that calls TOOL, whose item is ITEM. */
  script(tool: string, item: Json, output: string) {
    const call_id = this.id;
    this.response({ type: 'custom_tool_call', call_id, name: 'exec', input: `const r = await tools.${tool};\ntext(r.output);\n` });
    this.item({ id: `exec-${call_id}`, ...item });
    this.response({ type: 'custom_tool_call_output', call_id, output: [{ type: 'input_text', text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' }, { type: 'input_text', text: output }] });
  }
  command(command: string, looks: Json[], output: string, exit = 0) {
    this.script(`exec_command({ cmd: ${JSON.stringify(command)} })`, { type: 'CommandExecution', command: ['/bin/bash', '-lc', command], cwd: CWD, source: 'unified_exec_startup', parsed_cmd: looks.length ? looks : [{ type: 'unknown', cmd: command }], status: exit ? 'failed' : 'completed', exit_code: exit, aggregated_output: output }, output);
  }
  function(name: string, input: Json, output: string) { const call_id = this.id; this.response({ type: 'function_call', call_id, name, arguments: JSON.stringify(input) }); this.response({ type: 'function_call_output', call_id, output }); }
  you(text: string) { this.event({ type: 'task_started', turn_id: 't' }); this.message('user', text); this.item({ type: 'UserMessage', id: 'u', content: [{ type: 'text', text, text_elements: [] }] }); }
  says(text: string) { this.response({ type: 'reasoning', summary: [], encrypted_content: 'barrels' }); this.message('assistant', text); this.item({ type: 'AgentMessage', id: 'a', content: [{ type: 'Text', text }], phase: 'final_answer' }); }
  hears(helper: string, text: string) { this.response({ type: 'agent_message', author: `/root/${helper}`, recipient: '/root', content: [{ type: 'input_text', text: `Message Type: FINAL_ANSWER\nTask name: /root\nSender: /root/${helper}\nPayload:\n${text}` }] }); this.item({ type: 'SubAgentActivity', id: 's', kind: 'completed', agent_path: `/root/${helper}` }); }
  stops() { this.message('user', '<turn_aborted>\nThe user interrupted the previous turn on purpose.\n</turn_aborted>'); this.event({ type: 'turn_aborted', turn_id: 't', reason: 'interrupted' }); }
  compacts() { this.put('compacted', { message: 'What came before: barrels' }); this.item({ type: 'ContextCompaction', id: 'c' }); }
  runs(command: string, output: string, exit = 0) { this.command(command, [], output, exit); }
  reads(file: string, text: string) { this.command(`cat ${file}`, [{ type: 'read', cmd: `cat ${file}`, name: file, path: `${CWD}/${file}` }], text); }
  searches(query: string, found: string) { this.command(`rg ${query}`, [{ type: 'search', cmd: `rg ${query}`, query, path: null }], found, found ? 0 : 1); }
  edits(file: string) { this.script(`apply_patch("*** Begin Patch\\n*** Update File: ${file}\\n*** End Patch")`, { type: 'FileChange', changes: { [`${CWD}/${file}`]: { type: 'update', unified_diff: '@@\n-a\n+b\n', move_path: null } }, status: 'completed', stdout: 'Done' }, '{}'); }
  helper(task_name: string, message: string) { this.function('spawn_agent', { task_name, message }, '{"task_name":"/root/beans"}'); }
  get files() { return new Map([['/proc/10/stat', stat(10, 'codex', 1)], [rollout(ROOT), jsonl(this.rows)]]); }
  links = new Map([['/proc/10/fd/7', lock(ROOT)], ['/proc/10/fd/8', rollout(ROOT)]]);
}
/** Codex as it was, and is for a model that calls the tools themselves. */
class AsOldCodex extends AsCodex {
  override get mode() { return 'legacy'; }
  override runs(command: string, output: string, exit = 0) { this.function('exec_command', { cmd: command }, `Chunk ID: 1a\nWall time: 0.1 seconds\nProcess exited with code ${exit}\nOriginal token count: 3\nOutput:\n${output}`); }
  override reads(file: string, text: string) { this.function('shell', { command: ['bash', '-lc', `cat ${file}`] }, `Exit code: 0\nWall time: 0.1 seconds\nOutput:\n${text}`); }
  override searches(words: string, found: string) { this.function('shell_command', { command: `rg ${words}` }, `Exit code: 0\nWall time: 0.1 seconds\nOutput:\n${found}`); }
  override edits(file: string) {
    const call_id = this.id;
    this.response({ type: 'custom_tool_call', call_id, name: 'apply_patch', input: `*** Begin Patch\n*** Update File: ${file}\n@@\n-a\n+b\n*** End Patch` });
    this.event({ type: 'patch_apply_end', call_id, success: true, status: 'completed', stdout: 'Done', stderr: '', changes: { [`${CWD}/${file}`]: { type: 'update', unified_diff: '@@\n-a\n+b\n' } } });
    this.response({ type: 'custom_tool_call_output', call_id, output: 'Exit code: 0\nWall time: 0.1 seconds\nOutput:\nDone' });
  }
  override you(text: string) { this.event({ type: 'task_started', turn_id: 't' }); this.message('user', text); this.event({ type: 'user_message', message: text, images: [], local_images: [] }); }
  override says(text: string) { this.message('assistant', text); this.event({ type: 'agent_message', message: text }); }
  override compacts() { this.put('compacted', { message: 'What came before: barrels' }); this.event({ type: 'context_compacted' }); }
}
const tell = <T extends Teller>(t: T): T => {
  t.you('Water the beds'); t.says('I look at the plan.'); t.reads('plan.md', 'beds by the wall'); t.searches('peas', 'plan.md:3: peas'); t.runs('water --all', 'wet'); t.edits('plan.md'); t.edits('plan.md'); t.says('The beds are **wet**.');
  t.you('Plant the beans'); t.runs('plant beans', 'no spade', 2); t.helper('beans', 'Find a spade'); t.says('A helper looks for one.'); t.hears('beans', 'It is in the shed.'); t.says('The spade is in the shed.');
  t.compacts();
  t.you('And the peas?'); t.says('I dig.'); t.runs('dig', ''); t.stops();
  t.you('Go on'); t.says('Those too.');
  return t;
};
for (const [name, of, differs] of [
  // The first line of a failure is the tool's own: Claude Code begins it with the exit code.
  ['omp', () => new AsOmp(), {}],
  ['Codex', () => new AsCodex(), {}],
  // It reads and searches by commands, and an old file or such a call does not say that a command only looks.
  ['Codex, calls of its own', () => new AsOldCodex(), { ran: [3, 1, 1, 0], steps: { read: 'cat plan.md', search: 'rg peas' } }],
] as [string, () => Teller, { ran?: number[]; steps?: { read: string; search: string } }][]) test(`${name}: a conversation is the same as Claude Code’s`, async () => {
  const ours = tell(new AsClaude()), theirs = tell(of());
  // The names of the tools are each program's own.
  const KIND: Json = { Bash: 'run', bash: 'run', shell: 'run', Read: 'look', read: 'look', Grep: 'look', grep: 'look', Edit: 'edit', edit: 'edit', apply_patch: 'edit', Agent: 'helper', task: 'helper', spawn_agent: 'helper' };
  const seen = async (t: Teller) => {
    const s = await prompt('direct', t.files, { links: t.links }), turns = Array.from(s.ev('(prompt-session-turns prompt-window--session)') as Runtime[]);
    const steps = turns.map(u => Array.from(s.ev(`(prompt-session-steps prompt-window--session ${u[0]})`) as Runtime[], r => [r[1].name, r[2], r[4] === false ? false : KIND[r[4]], typeof r[5] === 'string' ? r[5].replace(/^Exit code 2$/, 'no spade') : r[5]]));
    const matches = ['spade', 'plan.md', 'peas', 'barrels', 'dig'].map(q => { const hits = new Set(Array.from(s.ev(`(list->vector (map car (prompt-session-matches prompt-window--session "${q}")))`) as number[])); return turns.map((u, i) => (hits.has(u[0]) ? i : -1)).filter(i => i >= 0); });
    return { bar: s.bar(), answers: s.answers(), turns: turns.map(u => [u[2], u[4], u[5], u[6], u[7], u[8]]), steps, matches };
  };
  const a = await seen(ours), b = await seen(theirs);
  if (differs.ran) a.turns.forEach((t, i) => { t[4] = differs.ran![i]; });
  if (differs.steps) { a.steps[0][1].splice(1, 2, differs.steps.read, 'run'); a.steps[0][2].splice(1, 2, differs.steps.search, 'run'); }
  assert.deepEqual(b, a);
  assert.deepEqual(a.turns.map(t => t[0]), ['Water the beds', 'Plant the beans', 'And the peas?', 'Go on']); assert.deepEqual(a.bar, ['Those too.']); assert.deepEqual(a.matches[3], []);
});

test('Codex: every word of a call can be read, a script as the command it runs', async () => {
  const c = tell(new AsCodex()), s = await prompt('direct', c.files, { links: c.links });
  const words = async (turn: number, row: number) => {
    s.ev(`(begin (define words #f) (define key (vector-ref (vector-ref (prompt-session-turns prompt-window--session) ${turn}) 0)) (define row (vector-ref (vector-ref (prompt-session-steps prompt-window--session key) ${row}) 0))
      (define-command (read-words) "" (interactive) (set! words (prompt-session-call prompt-window--session key row))) (set-command-cooperative! 'read-words #t) (call-interactively 'read-words))`);
    await s.settle(); return [s.ev('(car words)'), s.ev('(cdr words)')];
  };
  assert.deepEqual(await words(1, 0), ['plant beans', 'no spade']);
  assert.deepEqual(await words(0, 4), [`update ${CWD}/plan.md\n@@\n-a\n+b\n`, 'Done']);
});

test('Codex: a script stands for what it does where nothing else tells it, or where it fails by itself', async () => {
  const run = async (c: AsCodex, script: string, output: string) => {
    c.you('Go'); c.response({ type: 'custom_tool_call', call_id: 'x', name: 'exec', input: script });
    if (output) c.response({ type: 'custom_tool_call_output', call_id: 'x', output: [{ type: 'input_text', text: output }] });
    const s = await prompt('direct', c.files, { links: c.links });
    return Array.from(s.ev('(prompt-session-steps prompt-window--session (vector-ref (vector-ref (prompt-session-turns prompt-window--session) 0) 0))') as Runtime[], r => [r[4], r[2], typeof r[5] === 'string' ? r[5] : r[5] !== false]);
  };
  const two = '// @exec: {"yield_time_ms": 1}\nconst a = tools.exec_command({ cmd: "bash -lc \'dig\'" });\nawait tools.exec_command({workdir: "/", cmd: `rake\nmore`});', done = 'Script completed\nWall time 1 seconds\nOutput:\n';
  assert.deepEqual(await run(new AsOldCodex(), two, done), [['shell', 'dig, rake', false]]);
  assert.deepEqual(await run(new AsCodex(), two, ''), [['shell', 'dig, rake', true]], 'it runs still');
  assert.deepEqual(await run(new AsCodex(), two, done), []);
  assert.deepEqual(await run(new AsCodex(), two, 'Script failed\nWall time 1 seconds\nOutput:\n\nScript error:\nno rake'), [['shell', 'dig, rake', 'no rake']]);
});

test('Codex: a patch is an edit however it is given, of every file in it, and a search that finds nothing is no failure', async () => {
  const c = new AsOldCodex(), patch = '*** Begin Patch\n*** Add File: beds.md\n+a\n*** Update File: plan.md\n@@\n-a\n+b\n*** Delete File: old.md\n*** End Patch\n';
  c.you('One'); c.function('shell', { command: ['bash', '-lc', `apply_patch <<'EOF'\n${patch}EOF`] }, 'Exit code: 1\nWall time: 0 seconds\nOutput:\nno such bed'); c.edits('plan.md');
  const s = await prompt('direct', c.files, { links: c.links }), turn = () => Array.from((s.ev('(vector-ref (prompt-session-turns prompt-window--session) 0)') as Runtime[]).slice(5));
  assert.deepEqual(turn(), [1, 3, 0, 0]);
  const n = new AsCodex(); n.you('One'); n.searches('roses', ''); n.runs('grep roses', '', 1);
  const t = await prompt('direct', n.files, { links: n.links });
  assert.deepEqual(Array.from((t.ev('(vector-ref (prompt-session-turns prompt-window--session) 0)') as Runtime[]).slice(5)), [1, 0, 1, 0]);
});

test('Codex: a command of one’s own is a prompt, a turn taken back is none, and a turn that ends in an error says so', async () => {
  const c = new AsOldCodex();
  c.you('One'); c.says('First.'); c.you('Two'); c.says('Second.');
  c.message('user', '<user_shell_command>\n<command>\nls beds\n</command>\n<result>\nExit code: 0\nDuration: 0.1 seconds\nOutput:\nwet\n</result>\n</user_shell_command>');
  c.event({ type: 'thread_rolled_back', num_turns: 1 }); c.you('Two again');
  c.event({ type: 'task_complete', turn_id: 't', last_agent_message: null, error: { message: 'The well is dry' } });
  c.message('user', '<user_shell_command>\n<command>\nls\n</command>\n<result>\nExit code: 0\nOutput:\n</result>\n</user_shell_command>');
  const s = await prompt('direct', c.files, { links: c.links });
  assert.deepEqual(s.prompts(), ['One', 'Two again', '! ls']); assert.deepEqual(s.answers(), ['First.', 'The well is dry']);
});

test('Codex: a session that goes on from a part of another is read on into that one', async () => {
  const old = new AsCodex({ id: OLDER }); old.you('One'); old.says('First.'); const upTo = Buffer.byteLength(jsonl(old.rows)); old.you('Two'); old.says('Left behind.');
  const c = new AsCodex({ history_base: { thread_id: OLDER, end_ordinal_exclusive: 9, end_byte_offset: upTo } }); c.you('Three'); c.runs('dig', 'deep');
  const files = c.files; files.set(rollout(OLDER), jsonl(old.rows));
  const s = await prompt('direct', files, { links: c.links });
  assert.deepEqual(s.bar(), ['First.'], 'there is none in its own file'); assert.deepEqual(s.prompts(), ['One', 'Three']);
  c.says('Third.'); files.set(rollout(ROOT), jsonl(c.rows)); await s.press('M-n'); assert.deepEqual(s.bar(), ['Third.']);
  s.ev('(select-window prompt-window--pane)'); await s.press('M-i RET'); assert.ok(s.pane().some(l => /dig/.test(l)), s.pane().join('\n'));
  files.delete(rollout(OLDER)); const lone = await prompt('direct', files, { links: c.links }); await lone.press('M-i'); assert.deepEqual(lone.prompts(), ['Three']);
  // Two that go on from each other have no beginning, and reading them ends.
  const loop = new AsCodex({ id: OLDER, history_base: { thread_id: ROOT, end_byte_offset: Buffer.byteLength(files.get(rollout(ROOT))!) } }); loop.you('Zero');
  files.set(rollout(OLDER), jsonl(loop.rows)); const round = await prompt('direct', files, { links: c.links }); await round.press('M-i'); assert.equal(round.prompts().at(-1), 'Three');
  assert.equal(round.ev('(prompt-session-whole? prompt-window--session)'), true);
});

test('Codex: its own session, not a helper’s, and none where more than one could have asked or nothing tells', async () => {
  const c = new AsCodex(); c.you('One'); c.says('First.');
  const h = new AsCodex({ id: HELPER, source: { subagent: { thread_spawn: { parent_thread_id: ROOT, depth: 1 } } }, parent_thread_id: ROOT }); h.you('To a helper'); h.says('Helped.');
  const files = c.files; files.set(rollout(HELPER), jsonl(h.rows));
  const both = new Map([['/proc/10/fd/5', lock(HELPER)], ['/proc/10/fd/6', rollout(HELPER)], ...c.links]);
  const s = await prompt('direct', files, { links: both });
  assert.deepEqual(s.bar(), ['First.']); assert.equal(s.ev('(prompt-session-harness prompt-window--session)'), 'Codex');
  // Workbench names it by its first id, also after going back.
  const id = async (path: string, links: Map<string, string>) => {
    const t = await prompt('direct', new Map([...files, [path, jsonl(c.rows)], ['/proc/sys/kernel/hostname', 'shed\n']]), { links });
    let named = ''; t.Ed.workbenchAgent = (x: string) => { named = x; return false; }; t.ev('(prompt-session-agent prompt-window--session)'); return named;
  };
  const back = rollout(`${ROOT}_${OLDER}`);
  assert.equal(await id(back, new Map([['/proc/10/fd/8', back]])), 'o_' + sha256(`shed/codex/${ROOT}`).slice(0, 16));
  // Another session of the owner's, open since they left it.
  files.set(rollout(OLDER), jsonl(new AsCodex({ id: OLDER }).rows));
  const two = await prompt('direct', files, { links: new Map([...both, ['/proc/10/fd/9', rollout(OLDER)]]) });
  assert.deepEqual(two.prompts(), []); assert.match(two.E.echo, /which of them asked cannot be told/);
  // One just begun has a lock and no file yet.
  const begun = await prompt('direct', new Map([['/proc/10/stat', stat(10, '.codex-wrapped', 1)]]), { links: new Map([['/proc/10/fd/7', lock(ROOT)]]) });
  assert.deepEqual(begun.pane(), ['▌ No answer yet.', '']);
  // A window of the server in the background holds none, whatever started it.
  const apart = claude(new Claude()); apart.delete(`${HOME}/.claude/sessions/10.json`); apart.set('/proc/10/stat', stat(10, 'codex', 9)); apart.set('/proc/9/stat', stat(9, 'claude', 1)); apart.set(`${HOME}/.claude/sessions/9.json`, JSON.stringify({ sessionId: 's-1', cwd: CWD, procStart: '900' }));
  assert.equal((await prompt('direct', apart)).ev('prompt-window--session'), false);
});

/** Codex with its sessions in the server 50, made up, asked from its window 10. SESSIONS are what the server holds: an id with the
 * first words of a session that has a file, or only the id. */
const served = (sessions: { id: string; at?: string; cwd?: string; source?: unknown; asks?: string }[], args = ['codex'], ticks = 5000) => {
  const files = new Map([['/proc/10/stat', stat(10, 'codex', 1)], ['/proc/10/cmdline', args.map(a => a + '\0').join('')], ['/proc/50/stat', stat(50, 'codex', 1)],
    [`${HOME}/.codex/app-server-daemon/daemon.pid`, JSON.stringify({ pid: 50, processStartTime: 'Mon', processIdentity: { bootId: 'b', startTicks: ticks } })]]);
  const links = new Map([['/proc/10/cwd', CWD]]);
  for (const [i, { id, at = '2026-01-05T09:00:00Z', cwd = CWD, source = 'cli', asks }] of sessions.entries()) {
    links.set(`/proc/50/fd/${2 * i}`, lock(id));
    if (asks === undefined) continue;
    const c = new AsCodex({ id, cwd, source, timestamp: at }); c.you(asks); c.says(`Done: ${asks}`);
    files.set(rollout(id), jsonl(c.rows)); links.set(`/proc/50/fd/${2 * i + 1}`, rollout(id));
  }
  return { files, links };
};
const line = (s: { ev(code: string): unknown }) => String(s.ev('(prompt-window--named "")'));
for (const mode of ['direct', 'gen'] as const) {
  test(`${mode}: Codex in its server: the one session of this folder is taken, and its title seen`, async () => {
    const helper = { subagent: { thread_spawn: { parent_thread_id: ROOT, depth: 1 } } };
    const { files, links } = served([{ id: ROOT, asks: 'Water\nthe beds' }, { id: HELPER, source: helper, asks: 'Help' }, { id: OLDER, cwd: '/home/me/shed', asks: 'Sweep' }]);
    // A session that is not open, however recent, is none to take.
    files.set(rollout(OTHER), jsonl(new AsCodex({ id: OTHER }).rows));
    const s = await prompt(mode, files, { links });
    assert.deepEqual(s.bar(), ['Done: Water', 'the beds']); assert.match(line(s), /Water the beds/);
    assert.equal(s.E.current.name, 'Prompt'); await s.press('i H i M-q'); assert.match(s.E.current.text, /^Hi\n\n> Done: Water/);
  });

  test(`${mode}: Codex in its server: of several sessions the person takes one, or none, and goes on typing`, async () => {
    const several = () => served([{ id: ROOT, asks: 'Water the beds' }, { id: HELPER, at: '2026-01-06T09:00:00Z', asks: 'Plant beans' }, { id: OLDER, at: '2026-01-04T09:00:00Z', asks: 'Rest' }]);
    const { files, links } = several(), s = await prompt(mode, files, { links });
    const titles = () => s.pane().filter(l => /beds|beans|Rest|None/.test(l)).map(l => l.slice(2));
    assert.deepEqual(titles(), ['Plant beans', 'Water the beds', 'Rest', 'None of these']); assert.equal(s.bar()[0], 'Plant beans');
    assert.equal(s.ev('prompt-window--session'), false);
    await s.press('i H i M-q'); assert.equal(s.E.current.text, 'Hi'); assert.match(s.E.echo, /M-i/);
    await s.press('M-p M-? M-r M-i'); assert.equal(s.ev('prompt-window--session'), false, 'a pane that is not seen is shown first');
    await s.press('C-<down> M-i'); assert.deepEqual(s.bar(), ['Done: Water the beds']); assert.match(line(s), /Water the beds/);
    await s.press('!'); assert.equal(s.E.current.text, 'Hi!'); await s.press('M-i'); assert.deepEqual(s.prompts(), ['Water the beds']);
    // In the pane, with RET.
    const p = await prompt(mode, files, { links }); p.ev('(select-window prompt-window--pane)'); await p.press('RET'); assert.deepEqual(p.bar(), ['Done: Plant beans']);
    const none = await prompt(mode, files, { links }); await none.press('i C-<down> C-<down> C-<down> M-i a');
    assert.equal(none.ev('(length (window-list))'), 1); assert.equal(none.ev('prompt-window--session'), false); assert.equal(none.E.current.text, 'a');
    // Asked twice at once, it answers once.
    const twice = await prompt(mode, files, { links }); await twice.press('i C-<down> C-<down> C-<down> M-i ESC');
    twice.ev("(begin (prompt-window-open) (prompt-window-open))"); await twice.settle();
    assert.equal(twice.ev('(length (window-list))'), 2); assert.equal(twice.bar()[0], 'Plant beans');
    // Asked again, it lets the person choose again.
    none.ev("(call-interactively 'prompt-window)"); await none.settle(); assert.equal(none.bar()[0], 'Plant beans'); assert.equal(none.E.current.name, 'Prompt');
  });

  test(`${mode}: Codex in its server: what is not certain is asked, and with no session here the prompt stands alone`, async () => {
    const one = { id: ROOT, asks: 'Water the beds' }, asked = async (given: ReturnType<typeof served>) => {
      const s = await prompt(mode, given.files, { links: given.links });
      assert.equal(s.ev('prompt-window--session'), false); assert.deepEqual(s.bar()[0], 'Water the beds');
    };
    await asked(served([one, { id: OLDER }]));   // one just begun could be the one, its folder is not known
    for (const args of [['codex', '-C', '../shed'], ['codex', '-C../shed'], ['codex', '--cd=../shed'], ['codex', '--worktree'], ['codex', '--remote', 'unix:///x']]) await asked(served([one], args));
    const alone = async ({ files, links }: ReturnType<typeof served>) => {
      const s = await prompt(mode, files, { links });
      assert.equal(s.ev('prompt-window--session'), false); assert.equal(s.ev('(length (window-list))'), 1); assert.match(s.E.echo, /--no-daemon/);
      await s.press('i a M-i'); assert.equal(s.E.current.text, 'a');
    };
    await alone(served([])); await alone(served([{ id: OLDER }])); await alone(served([{ ...one, cwd: '/home/me/shed' }]));
    await alone(served([one], ['codex'], 7));    // another process has the number of the server now
    const other = served([one]); other.files.set('/proc/50/stat', stat(50, 'bash', 1)); await alone(other);
  });
}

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
