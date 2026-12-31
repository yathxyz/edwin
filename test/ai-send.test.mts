// ai-send and ai-make-tool: an attached frame talks to a model through edwind.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { EDWIN, EditClient } from './edit-client.mts';
import type { Msg } from './edit-client.mts';
import { askRaw, KEY, REMOTE, startAi, until } from './ai-fixture.mts';
import type { AiEvent, AiFixture } from './ai-fixture.mts';

let ai: AiFixture, memoryTrace: string;
const q = JSON.stringify;
const kinds = (events: AiEvent[]) => events.map(e => e.kind);
const said = (text: string) => `'(((role . user) (text . ${q(text)})))`;
const LOCAL = "'((backend . \"Local\"))";
const result = (x: { body: Msg }, id: string): Msg => x.body.messages.flatMap((m: Msg) => Array.isArray(m.content) ? m.content : [m])
  .find((p: Msg) => p.tool_use_id === id || p.tool_call_id === id);
/* What failed is said where the person who asked looks. */
const echoes = (message: string) => until(() => ai.E.echo === message, `"${message}" in the echo area`);
const messages = (): string => ai.Ed.getBuffer('*Messages*').text;
/* Answer the question about a tool that waits in the frame. Gives what was shown. */
async function review(answer: string, before?: (shown: string) => unknown) {
  await until(() => { if (!ai.E.mini) ai.Ed.feedKey('<cmd:ai-review>'); return ai.E.mini; }, 'the question');
  const shown: string = (ai.E.frame ?? ai.E.implicit).preview.buffer.text;
  await before?.(shown);
  for (const k of [...answer, 'RET']) ai.Ed.feedKey(k);
  await ai.Ed.whenIdle();
  return shown;
}
const note = (name: string, text: string) => { fs.writeFileSync(path.join(ai.dir.dirs.notes, name), text); return name; };

before(async () => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'ai-memory-'));
  memoryTrace = path.join(root, 'requests.jsonl');
  ai = await startAi({ config: { brain: { url: 'https://brain.invalid/', credential: 'brain-key', noteTags: ['prv'] } }, preload: `
    import fs from 'node:fs';
    import { BrainClient } from ${q(pathToFileURL(path.join(EDWIN, 'server/brain.mts')).href)};
    BrainClient.prototype.ask = async function (request, signal) {
      signal.throwIfAborted();
      if (request.path === '/v1/whoami') return { code: 200, answer: { key: { name: 'fixture-agent', sees: ['prv'] }, hiding: { prv: { seals: false } }, does_not_see: [] } };
      fs.appendFileSync(${q(memoryTrace)}, JSON.stringify(request) + '\\n');
      return { code: 200, answer: request.body ? { id: request.body.id, change: 1 } : { found: [{ title: 'Saturday hike', internal_fixture: 'not disclosed' }] } };
    };` });
  await ai.owner(`(begin
    (define tool-runs '())
    (define (tool-ran! . what) (set! tool-runs (append tool-runs (list what))))
    (ai-make-tool 'count_words :description "Count the words of a text" :args '((text . string)) :tier 'read
                  :run (lambda (text) (tool-ran! 'count_words text) (length (string-split text " "))))
    (ai-make-tool 'keep :description "Keep a line" :args '((line . string) (times . integer)) :tier 'write
                  :run (lambda (line times) (tool-ran! 'keep line times) (string-append "kept " line)))
    (ai-make-tool 'breaks :description "Fail" :tier 'read :run (lambda () (error "it broke")))
    #t)`);
});
after(async () => { await ai?.stop(); if (memoryTrace) fs.rmSync(path.dirname(memoryTrace), { recursive: true, force: true }); });
const runs = async () => { const was = await ai.owner('tool-runs'); await ai.owner("(set! tool-runs '())"); return was; };

for (const [name, settings, where] of [['anthropic', "'()", 'https://model.invalid/v1/messages'], ['openai-chat', LOCAL, '']] as const)
  test(`${name}: the text comes in parts while the model still writes, then usage and one stop`, async () => {
    const arrived = ai.provider.next(), r = ai.send(said('Hello'), settings);
    assert.equal(r.events.length, 0, 'the procedure is not called before ai-send returns');
    const x = await arrived;
    x.text('One ');
    assert.equal((await r.until('text')).text, 'One ');
    assert.deepEqual(kinds(r.events), ['start', 'text']);
    x.text('two ');
    assert.equal((await r.until('text', 2)).text, 'two ');
    x.text('three');
    x.end();
    assert.deepEqual(await r.until('stop'), { kind: 'stop', reason: 'done', message: false });
    assert.deepEqual(kinds(r.events), ['start', 'text', 'text', 'text', 'usage', 'stop']);
    const [start] = r.events, usage = r.events.at(-2)!;
    assert.equal(start.backend, name === 'anthropic' ? 'anthropic' : 'Local');
    assert.equal(start.model, name === 'anthropic' ? 'model-one' : 'local-model');
    assert.equal(start.recipient, where || `${ai.provider.origin}/openai`);
    assert.deepEqual([usage.input, usage.output], [9, 2]);
    assert.equal(ai.frame(`(ai-cancel ${r.ticket})`), false, 'a request that is over cannot be cancelled');
  });

test('text that comes fast is put together, and stream #f gives it in one piece', async () => {
  for (const stream of [true, false]) {
    const arrived = ai.provider.next(), r = ai.send(said('Fast'), `'((stream . ${stream ? '#t' : '#f'}))`);
    const x = await arrived;
    let all = '';
    for (let i = 0; i < 500; i++) { x.text(`${i} `); all += `${i} `; }
    if (!stream) {
      await new Promise(resolve => setTimeout(resolve, 100));
      assert.deepEqual(kinds(r.events), ['start']);
    }
    x.end();
    await r.until('stop');
    const parts = r.events.filter(e => e.kind === 'text');
    assert.equal(parts.map(e => e.text).join(''), all);
    if (stream) assert.ok(parts.length > 1 && parts.length < 100, `${parts.length} parts`);
    else assert.equal(parts.length, 1);
  }
});

test('the settings and the whole conversation reach the model, earlier tool calls with it', async () => {
  const arrived = ai.provider.next();
  const r = ai.send(`'(((role . user) (text . "How many?"))
    ((role . assistant) (text . "I count.") (calls . (((id . "c1") (name . "count_words") (arguments . "{\\"text\\":\\"a b\\"}") (outcome . ok) (result . "2")))))
    ((role . assistant) (text . "Two."))
    ((role . user) (text . "Sure?")))`, `'((model . "model-two") (system . "Be brief.") (temperature . 0.25) (max-tokens . 77) (effort . #f))`, "'(count_words)");
  const { body, ...x } = await arrived;
  ai.provider.requests.at(-1)!.text('Yes').end();
  assert.equal((await r.until('stop')).reason, 'done');
  assert.equal(body.model, 'model-two'); assert.equal(body.temperature, 0.25); assert.equal(body.max_tokens, 77);
  assert.match(JSON.stringify(body.system), /Be brief\./);
  assert.deepEqual(body.tools.map((t: Msg) => [t.name, t.description, t.input_schema.properties]), [['count_words', 'Count the words of a text', { text: { type: 'string' } }]]);
  assert.equal(body.messages.length >= 4, true);
  assert.deepEqual(body.messages[1].content.map((p: Msg) => p.type), ['text', 'tool_use']);
  assert.deepEqual(body.messages[1].content[1].input, { text: 'a b' });
  assert.match(JSON.stringify(result({ ...x, body }, 'c1')), /"2"/);
  assert.deepEqual(await runs(), '()', 'a call that was made before is not made again');
});

test('ai-cancel in the middle closes the transport and is the last thing the procedure hears', async () => {
  const arrived = ai.provider.next(), r = ai.send(said('Long'));
  const x = await arrived;
  x.text('Beginning');
  await r.until('text');
  assert.equal(ai.frame(`(ai-cancel ${r.ticket})`), true);
  assert.equal((await r.until('stop')).reason, 'cancelled');
  await x.closed;
  assert.equal(ai.frame(`(ai-cancel ${r.ticket})`), false);
  assert.deepEqual(kinds(r.events), ['start', 'text', 'stop']);
  const fast = ai.send(said('At once'));
  ai.frame(`(ai-cancel ${fast.ticket})`);
  await fast.until('stop');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(kinds(fast.events), ['stop']);
});

test('closing the frame or losing the connection cancels at the provider', { timeout: 20000 }, async () => {
  const b = ai.Ed.getBufferCreate('*framed*'), main = ai.E.frame;
  const other = ai.Ed.makeFrame(null, { buffer: b, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  ai.Ed.selectFrame(other);
  let arrived = ai.provider.next();
  const framed = ai.send(said('From a frame'));
  let x = await arrived;
  x.text('Some'); await framed.until('text');
  ai.Ed.deleteFrame(other);
  await x.closed;
  assert.equal((await framed.until('stop')).reason, 'cancelled');
  if (main) ai.Ed.selectFrame(main);

  arrived = ai.provider.next();
  const raw = new EditClient(ai.dir.cfg.socket, { kind: 'frame' });
  await raw.connect(); await raw.hello();
  raw.send({ t: 'call', rid: raw.newRid(), cmd: 'ai-send', args: [1, [{ role: 'user', text: 'Gone' }], {}, []], ctx: {}, buf: null });
  x = await arrived;
  x.text('Some'); raw.close();
  await x.closed;

  arrived = ai.provider.next();
  const lost = ai.send(said('Lost'));
  x = await arrived;
  x.text('Some'); await lost.until('text');
  ai.drop();
  await x.closed;
  const stop = await lost.until('stop');
  assert.equal(stop.reason, 'error');
  assert.match(stop.message, /connection to edwind closed/);
  await until(() => ai.sync.state === 'online', 'the connection to come back');
});

/* A second window of the frame's process, selected, that shows the buffer NAME with TEXT. */
function openWindow(name: string, text: string) {
  const buffer = ai.Ed.getBufferCreate(name), main = ai.E.frame;
  buffer.text = text;
  const frame = ai.Ed.makeFrame(null, { buffer, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  ai.Ed.selectFrame(frame);
  return { buffer, close() { ai.Ed.deleteFrame(frame); if (main) ai.Ed.selectFrame(main); } };
}
const working = async () => ((await ai.cli.call('thread-list')).value as Msg[]).filter(t => /^AI /.test(t.name)).length;

test('a window that closes while files are read for it asks nothing, and its buffer is free again', async () => {
  const file = path.join(ai.dir.dirs.notes, note('fact.txt', 'The dish is blue')), count = ai.provider.requests.length;
  const window = openWindow('*asked*', 'Ask');
  ai.frame(`(begin (goto-char (point-max)) (ai-chat-set-setting! 'context (list ${q(file)}) 'request) (ai-chat))`);
  const state = () => ai.L.S.write(ai.frame('(with-current-buffer "*asked*" (ai-chat-state))'));
  assert.equal(state(), 'waiting');
  window.close();
  await until(() => state() !== 'waiting' || ai.provider.requests.length > count, 'the end of the request');
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(ai.provider.requests.length, count);
  assert.equal(window.buffer.text, 'Ask');
  assert.equal(state(), 'error');
});

test('a window that closes with a question about a tool leaves nothing at work in edwind', async () => {
  for (const open of [false, true]) {
    const window = openWindow('*questioned*', ''), arrived = ai.provider.next(), r = ai.send(said('Keep'), "'()", "'(keep)");
    (await arrived).call('k', 'keep', { line: 'x', times: 1 }).end('tools');
    await r.until('tool-call');
    await until(() => ai.L.truthy(ai.frame('(%ai-asks)')), 'the question');
    if (open) { ai.Ed.feedKey('<cmd:ai-review>'); await until(() => ai.E.mini, 'the review'); }
    assert.equal(await working(), 1);
    window.close();
    assert.equal((await r.until('stop')).reason, 'cancelled');
    assert.equal(await working(), 0);
    assert.equal(ai.frame('(%ai-asks)'), false);
    await ai.Ed.whenIdle();
  }
  assert.equal(await runs(), '()');
});

test('two requests run at once in two buffers, and each buffer gets its own reply', async () => {
  const one = ai.Ed.getBufferCreate('*one*'), two = ai.Ed.getBufferCreate('*two*'), exchanges = [];
  for (const [b, text] of [[one, 'First'], [two, 'Second']]) {
    b.text = text; ai.Ed.setWindowBuffer(b); ai.E.current = b; b.pt = b.text.length;
    const arrived = ai.provider.next();
    ai.frame('(ai-chat)');
    exchanges.push(await arrived);
  }
  const [x, y] = exchanges;
  x.text('for one'); y.text('for two');
  await until(() => one.text === 'First\n\nfor one' && two.text === 'Second\n\nfor two', 'both beginnings');
  y.text(' and on').end();
  await until(() => two.text === 'Second\n\nfor two and on' && !ai.L.truthy(ai.frame('(with-current-buffer "*two*" (memq (ai-chat-state) (quote (waiting writing))))')), 'the second reply');
  assert.equal(one.text, 'First\n\nfor one');
  x.text(' too').end();
  await until(() => one.text === 'First\n\nfor one too' && !ai.L.truthy(ai.frame('(with-current-buffer "*one*" (memq (ai-chat-state) (quote (waiting writing))))')), 'the first reply');
});

for (const [name, settings] of [['anthropic', ''], ['openai-chat', '(backend . "Local")']] as const)
  test(`${name}: a write tool runs after yes, not after no, and without a question after all`, async () => {
    const start = async () => {
      const arrived = ai.provider.next(), r = ai.send(said('Keep it'), `'(${settings})`, "'(keep count_words)");
      return { r, x: await arrived };
    };
    const call = (id: string, line: string) => [id, 'keep', { line, times: 2 }] as const;
    for (const answer of ['no', 'yes'] as const) {
      const { r, x } = await start();
      let next = ai.provider.next();
      x.text('I keep.').call(...call('k1', 'tea')).end('tools');
      const asked = await r.until('tool-call');
      assert.deepEqual([asked.id, asked.name, JSON.parse(asked.arguments)], ['k1', 'keep', { line: 'tea', times: 2 }]);
      const shown = await review(answer, async () => assert.equal(await ai.owner('tool-runs'), '()', 'nothing runs before the answer'));
      assert.match(shown, /keep \[write\][\s\S]*Keep a line[\s\S]*"line": "tea"/);
      const y = await next, told = await r.until('tool-result');
      assert.equal(told.outcome, answer === 'yes' ? 'ok' : 'denied');
      assert.match(told.text, answer === 'yes' ? /^kept tea$/ : /declined/);
      assert.equal(await runs(), answer === 'yes' ? '((keep "tea" 2))' : '()');
      assert.ok(JSON.stringify(result(y, 'k1')).includes(told.text));
      // The next call asks again: yes was for one.
      next = ai.provider.next();
      y.call(...call('k2', 'salt')).end('tools');
      await r.until('tool-call', 2);
      await review('no');
      (await next).text('Good.').end();
      assert.equal((await r.until('stop')).reason, 'done');
      assert.deepEqual(kinds(r.events), ['start', 'text', 'usage', 'tool-call', 'tool-result', 'usage', 'tool-call', 'tool-result', 'text', 'usage', 'stop']);
      assert.equal(await runs(), '()');
    }
    const { r, x } = await start();
    let next = ai.provider.next();
    x.call(...call('a1', 'one')).call(...call('a2', 'two')).end('tools');
    await r.until('tool-call');
    await review('all');
    const y = await next;
    next = ai.provider.next();
    y.call(...call('a3', 'three')).end('tools');
    (await next).text('Kept.').end();
    await r.until('stop');
    assert.equal(await runs(), '((keep "one" 2) (keep "two" 2) (keep "three" 2))');
    // The answer all was for that request only.
    const again = await start();
    again.x.call(...call('b1', 'four')).end('tools');
    await again.r.until('tool-call');
    next = ai.provider.next();
    await review('no');
    (await next).end();
    await again.r.until('stop');
    assert.equal(await runs(), '()');
  });

test('confirm-tools: #t asks before a read tool too, #f never asks', async () => {
  for (const confirm of ['#t', '#f']) {
    const arrived = ai.provider.next(), r = ai.send(said('Count'), `'((confirm-tools . ${confirm}))`, "'(count_words keep)");
    const x = await arrived, next = ai.provider.next();
    if (confirm === '#t') x.call('c1', 'count_words', { text: 'a b c' }).end('tools');
    else x.call('c1', 'keep', { line: 'x', times: 1 }).end('tools');
    if (confirm === '#t') { await r.until('tool-call'); await review('yes'); }
    (await next).text('Done').end();
    assert.equal((await r.until('tool-result')).text, confirm === '#t' ? '3' : 'kept x');
    await r.until('stop');
  }
  await runs();
});

test('a question goes away when its request is cancelled, open or not', async () => {
  for (const open of [false, true]) {
    const arrived = ai.provider.next(), r = ai.send(said('Keep'), "'()", "'(keep)");
    const x = await arrived;
    x.call('k', 'keep', { line: 'x', times: 1 }).end('tools');
    await r.until('tool-call');
    await until(() => messages().endsWith('C-c a, then y\n'), 'the announcement');
    if (open) { ai.Ed.feedKey('<cmd:ai-review>'); await until(() => ai.E.mini, 'the question'); }
    ai.frame(`(ai-cancel ${r.ticket})`);
    assert.equal((await r.until('stop')).reason, 'cancelled');
    await until(() => !ai.E.mini, 'the prompt to close');
    await ai.Ed.whenIdle();
    const log = messages().length;
    ai.Ed.feedKey('<cmd:ai-review>'); await ai.Ed.whenIdle();
    assert.match(messages().slice(log), /Nothing waits for your yes here/);
  }
  assert.equal(await runs(), '()');
});

test('only an offered tool with fitting arguments runs; a failing one tells the model why', async () => {
  const arrived = ai.provider.next(), r = ai.send(said('Try'), "'()", "'(count_words breaks)");
  const x = await arrived, next = ai.provider.next();
  x.call('t1', 'keep', { line: 'x', times: 1 }).call('t2', 'count_words', { text: 7 }).call('t3', 'count_words', { text: 'a', more: 1 })
    .call('t4', 'breaks').end('tools');
  (await next).text('Oh').end();
  await r.until('stop');
  const results = r.events.filter(e => e.kind === 'tool-result');
  assert.deepEqual(results.map(e => [e.id, e.outcome]), [['t1', 'error'], ['t2', 'error'], ['t3', 'error'], ['t4', 'error']]);
  assert.match(results[0].text, /no tool named keep/); assert.match(results[1].text, /do not match/); assert.match(results[3].text, /it broke/);
  assert.equal(await runs(), '()');
});

test('a hook before a tool changes or refuses its arguments, one after it changes what the model reads', async () => {
  await ai.owner(`(begin
    (define (before-tool name args tier)
      (tool-ran! 'before name tier)
      (cond ((equal? (assq-ref args 'text) "secret") '(deny "not that"))
            ((equal? (assq-ref args 'text) "short") '((text . "a longer text")))
            (else #f)))
    (define (after-tool name args outcome text) (if (eq? outcome 'ok) (string-append text " words") (error "observer only")))
    (add-hook! 'ai-chat-pre-tool-call-functions 'before-tool)
    (add-hook! 'ai-chat-post-tool-call-functions 'after-tool))`);
  try {
    const arrived = ai.provider.next(), r = ai.send(said('Count'), "'()", "'(count_words)");
    const x = await arrived, next = ai.provider.next();
    x.call('h1', 'count_words', { text: 'short' }).call('h2', 'count_words', { text: 'secret' }).end('tools');
    (await next).text('Three').end();
    await r.until('stop');
    assert.deepEqual(r.events.filter(e => e.kind === 'tool-result').map(e => [e.outcome, e.text]), [['ok', '3 words'], ['denied', 'not that']]);
    assert.equal(await runs(), '((before count_words read) (count_words "a longer text") (before count_words read))');
    assert.match(messages(), /ai-chat-post-tool-call-functions failed: observer only/);
  } finally {
    await ai.owner("(begin (remove-hook! 'ai-chat-pre-tool-call-functions 'before-tool) (remove-hook! 'ai-chat-post-tool-call-functions 'after-tool))");
  }
});

test('a model that never stops asking for tools is ended by ai-tool-round-limit', async () => {
  await ai.owner('(set! ai-tool-round-limit 2)');
  try {
    const n = ai.provider.requests.length;
    ai.provider.reply = x => x.call(`l${ai.provider.requests.length}`, 'count_words', { text: 'a' }).end('tools');
    const r = ai.send(said('Loop'), "'()", "'(count_words)"), stop = await r.until('stop');
    assert.equal(stop.reason, 'error'); assert.match(stop.message, /ai-tool-round-limit/);
    assert.equal(ai.provider.requests.length, n + 3);
    assert.equal(await runs(), '((count_words "a") (count_words "a"))');
  } finally { ai.provider.reply = undefined; await ai.owner('(set! ai-tool-round-limit 20)'); }
});

test('the buffer tools reach the named buffers, show the change, and make only the change that was read', async () => {
  const file = note('target.txt', 'Before\n');
  assert.equal((await ai.sync.open(file)).text, 'Before\n');
  const settings = `'((resources . ("${file}")))`, text = () => ai.owner(`(with-current-buffer "${file}" (buffer-string))`);
  for (const action of ['no', 'stale', 'yes']) {
    const arrived = ai.provider.next(), r = ai.send(said('Change it'), settings, "'(read_buffer edit_buffer)");
    let next = ai.provider.next();
    (await arrived).call('r1', 'read_buffer', { name: file }).call('r2', 'read_buffer', { name: '*Messages*' }).end('tools');
    const x = await next;
    assert.deepEqual(r.events.filter(e => e.kind === 'tool-result').map(e => [e.outcome, e.outcome === 'ok' && e.text]), [['ok', 'Before\n'], ['error', false]]);
    next = ai.provider.next();
    x.call('e1', 'edit_buffer', { name: file, old: 'Before', new: 'After' }).end('tools');
    await r.until('tool-call', 3);
    const shown = await review(action === 'no' ? 'no' : 'yes', async () => {
      assert.equal(await text(), '"Before\\n"');
      if (action === 'stale') await ai.owner(`(with-current-buffer "${file}" (goto-char (point-max)) (insert "!"))`);
    });
    assert.match(shown, /target\.txt[\s\S]*-\s?Before[\s\S]*\+\s?After/);
    (await next).text('So').end();
    await r.until('stop');
    const told = r.events.filter(e => e.kind === 'tool-result').at(-1)!;
    assert.deepEqual([action, told.outcome], [action, { no: 'denied', stale: 'error', yes: 'ok' }[action]]);
    assert.equal(await text(), { no: '"Before\\n"', stale: '"Before\\n!"', yes: '"After\\n"' }[action]);
    if (action === 'stale') await ai.owner(`(with-current-buffer "${file}" (delete-region (- (point-max) 1) (point-max)))`);
  }
  assert.equal(fs.readFileSync(path.join(ai.dir.dirs.notes, file), 'utf8'), 'Before\n', 'the file is not saved');
});

test('the buffer tools work in a buffer that only the frame has, and each change is one undo step', async () => {
  const b = ai.Ed.getBufferCreate('*mine*');
  b.text = 'One and two'; ai.Ed.setWindowBuffer(b); ai.E.current = b; b.pt = 3;
  let next = ai.provider.next();
  const r = ai.send(said('Change it'), `'((resources . ("*mine*")) (confirm-tools . #f))`, "'(list_buffers read_buffer edit_buffer insert_text)");
  const x = await next; next = ai.provider.next();
  x.call('l', 'list_buffers').call('r', 'read_buffer', { name: '*mine*' }).call('e', 'edit_buffer', { name: '*mine*', old: 'two', new: 'three' })
    .call('i', 'insert_text', { name: '*mine*', text: ',' }).call('n', 'edit_buffer', { name: '*mine*', old: 'n', new: 'm' }).end('tools');
  (await next).end();
  await r.until('stop');
  assert.deepEqual(r.events.filter(e => e.kind === 'tool-result').map(e => [e.outcome, e.text]), [['ok', '*mine*'], ['ok', 'One and two'],
    ['ok', 'Replaced 3 characters with 5.'], ['ok', 'Replaced 0 characters with 1.'], ['error', 'The old text must occur exactly once']]);
  assert.equal(b.text, 'One, and three');
  ai.frame('(undo)'); assert.equal(b.text, 'One and three');
  ai.frame('(undo)'); assert.equal(b.text, 'One and two');
});

test('a buffer that takes the name of a shared one gets none of its rights, and the old text is checked where it is written', async () => {
  for (const change of ['new buffer', 'other text', 'other file']) {
    const first = ai.Ed.getBufferCreate('*lent*');
    first.text = 'One and two';
    const arrived = ai.provider.next(), r = ai.send(said('Change it'), `'((resources . ("*lent*")))`, "'(read_buffer edit_buffer)");
    let next = ai.provider.next();
    (await arrived).call('e', 'edit_buffer', { name: '*lent*', old: 'two', new: 'three' }).end('tools');
    await r.until('tool-call');
    await review('yes', () => {
      const { ver } = first;
      if (change === 'new buffer') { ai.frame('(kill-buffer "*lent*")'); ai.Ed.getBufferCreate('*lent*').text = 'One and two'; }
      else if (change === 'other text') first.text = 'One and six';
      else first.file = note('lent-elsewhere.txt', 'One and two');
      ai.Ed.getBuffer('*lent*').ver = ver;
    });
    const x = await next; next = ai.provider.next();
    x.call('r', 'read_buffer', { name: '*lent*' }).end('tools');
    (await next).end();
    await r.until('stop');
    assert.deepEqual([change, ...r.events.filter(e => e.kind === 'tool-result').map(e => e.outcome)], [change, 'error', change === 'other text' ? 'ok' : 'error']);
    assert.equal(ai.Ed.getBuffer('*lent*').text, change === 'other text' ? 'One and six' : 'One and two');
    first.file = null;
    ai.frame('(kill-buffer "*lent*")');
  }
});

test('a tool does not read a file with secrets, nor one that the rules of the backend keep back', async () => {
  const names = [note('secrets.txt', 'Hidden one'), note('other.txt', 'Hidden two'), note('open.txt', 'Open')];
  for (const name of names) assert.ok(await ai.sync.open(name));
  await ai.owner(`(ai-make-backend "Ruled" 'openai-chat :url "${ai.provider.origin}/openai" :models '("local-model")
    :file-rules '(((project . ${q(ai.dir.dirs.notes)}) (deny "other.txt"))))`);
  const arrived = ai.provider.next(), r = ai.send(said('Read'), `'((backend . "Ruled") (resources . (${names.map(name => q(name)).join(' ')})))`, "'(read_buffer)");
  const x = await arrived, next = ai.provider.next();
  names.forEach((name, i) => x.call(`s${i}`, 'read_buffer', { name }));
  x.end('tools');
  const y = await next;
  y.end();
  await r.until('stop');
  assert.deepEqual(r.events.filter(e => e.kind === 'tool-result').map(e => e.outcome), ['error', 'error', 'ok']);
  assert.doesNotMatch(JSON.stringify(y.body), /Hidden/);
  assert.match(JSON.stringify(y.body), /Open/);
});

test('second-brain is asked only for a call that was read and approved', async () => {
  for (const [operation, answer] of [['search', 'no'], ['search', 'yes'], ['add', 'no'], ['add', 'yes']] as const) {
    const arrived = ai.provider.next(), r = ai.send(said('Remember'), "'()", "'(second-brain-search second-brain-add)");
    const x = await arrived, next = ai.provider.next();
    x.call('m', `second-brain-${operation}`, operation === 'search' ? { query: 'weekend plans' } : { title: 'Trip', body: 'Pack a map.' }).end('tools');
    await r.until('tool-call');
    const shown = await review(answer, () => { if (operation === 'search') assert.equal(fs.existsSync(memoryTrace), false); });
    assert.match(shown, /second-brain identity: \{"name":"fixture-agent","sees":\["prv"\]/);
    assert.match(shown, operation === 'search' ? /https:\/\/brain\.invalid\/v1\/find[\s\S]*weekend plans/ : /https:\/\/brain\.invalid\/v1\/save[\s\S]*Pack a map\./);
    const y = await next, wire = JSON.stringify(y.body.messages);
    y.end();
    await r.until('stop');
    if (operation === 'search' && answer === 'yes') assert.match(wire, /Saturday hike/);
    assert.doesNotMatch(wire, /internal_fixture|brain\.invalid|fixture-agent/);
  }
  const sent = fs.readFileSync(memoryTrace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(sent, [{ method: 'GET', path: '/v1/find?words=weekend%20plans&limit=5' },
    { method: 'POST', path: '/v1/save', body: { id: sent[1].body.id, body: { title: 'Trip', text: 'Pack a map.', tags: ['note', 'prv'] } } }]);
});

test('an answer that ends early or badly is a stop with a reason a person can read', async () => {
  const cases: [string, (x: Parameters<NonNullable<typeof ai.provider.reply>>[0]) => unknown, string, RegExp?][] = [
    ['length', x => x.text('Cut').end('length'), 'length'],
    ['cut', x => x.text('Half').cut(), 'error', /local-model — The answer broke off/],
    ['status', x => x.answer(500), 'error', /HTTP 500.*The provider is failing/],
    ['key', x => x.answer(401), 'error', /HTTP 401.*key was refused/],
    ['page', x => { x.answer(200, { 'content-type': 'text/html' }); }, 'error', /did not answer as a model/],
    ['redirect', x => x.answer(307, { location: '/elsewhere' }), 'error', /redirect/i],
    ['bad call', x => x.call('b', 'count_words', '[}').end('tools'), 'error', /asked for a tool in a way that cannot be read/],
  ];
  try {
    for (const [name, reply, reason, message] of cases) {
      ai.provider.reply = reply;
      const n = ai.provider.requests.length, r = ai.send(said(name), LOCAL, "'(count_words)"), stop = await r.until('stop');
      assert.equal(stop.reason, reason, name);
      if (message) { assert.match(stop.message, message, name); await echoes(stop.message); }
      assert.equal(r.events.filter(e => e.kind === 'stop').length, 1, name);
      if (name === 'cut') assert.equal(r.events.filter(e => e.kind === 'text').map(e => e.text).join(''), 'Half', 'what came stays');
      if (name === 'redirect') assert.equal(ai.provider.requests.length, n + 1, 'the redirect is not followed');
    }
  } finally { ai.provider.reply = undefined; }
  assert.equal(await runs(), '()');
});

test('what cannot be sent stops with the reason and reaches no provider', async () => {
  const n = ai.provider.requests.length;
  for (const [text, settings, tools, message] of [
    ["'()", "'()", "'()", /nothing to send/],
    ["'(((role . narrator) (text . \"x\")))", "'()", "'()", /role, user or assistant/],
    [said('x'), '\'((backend . "Nowhere"))', "'()", /Nowhere/],
    [said('x'), '\'((model . "made-up"))', "'()", /no model called made-up/],
    [said('x'), "'((temperature . 9))", "'()", /temperature/],
    [said('x'), "'((colour . \"red\"))", "'()", /colour/],
    [said('x'), "'()", "'(unknown_tool)", /no AI tool named unknown_tool/],
    [said('x'), '\'((resources . ("nowhere.txt")))', "'()", /no buffer named nowhere\.txt/],
  ] as const) {
    const r = ai.send(text, settings, tools), stop = await r.until('stop');
    assert.equal(stop.reason, 'error');
    assert.match(stop.message, message);
    await echoes(stop.message);
    assert.equal(r.events.length, 1);
  }
  await ai.owner(`(begin (ai-make-backend "Gone" 'openai-chat :url "http://127.0.0.1:1" :models '("m"))
    (ai-make-backend "Keyless" 'openai-chat :url "${REMOTE}" :models '("m")) #t)`);
  for (const [name, message] of [['Gone', /^Gone: no connection to 127\.0\.0\.1:1\. /], ['Keyless', /^Keyless has no key, and https:\/\/model\.invalid is not on this machine$/]] as const) {
    const stop = await ai.send(said('x'), `'((backend . "${name}"))`).until('stop');
    assert.match(stop.message, message);
    await echoes(stop.message);
  }
  assert.throws(() => ai.send("'(((role . user) (text . \"x\") (extra . ,car)))".replace("'", '`')), /plain data/);
  assert.equal(ai.provider.requests.length, n);
  const other = await askRaw(ai.cli, 'x');
  assert.match(other.error!.report, /needs a frame/);
});

test('a procedure that fails ends its request, at the provider too', async () => {
  const arrived = ai.provider.next();
  ai.frame(`(begin (define heard '())
    (ai-send ${said('x')} '() '() (lambda (event)
      (set! heard (append heard (list (assq-ref event 'kind))))
      (when (eq? (assq-ref event 'kind) 'text) (error "no more")))))`);
  const x = await arrived;
  x.text('One');
  await x.closed;
  await until(() => String(ai.L.S.write(ai.frame('heard'))) === '(start text stop)', 'the stop');
  await echoes('no more');
});

test('a failure is shown once, in the frame that asked, also when a prompt is open there', async () => {
  const times = () => messages().split('HTTP 500').length - 1, before = times();
  const [mine, other] = ['*here*', '*elsewhere*'].map(name =>
    ai.Ed.makeFrame(null, { buffer: ai.Ed.getBufferCreate(name), backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } }));
  try {
    ai.Ed.selectFrame(other);
    const arrived = ai.provider.next(), r = ai.send(said('x'), LOCAL), x = await arrived;
    ai.Ed.selectFrame(mine);
    ai.Ed.message('mine');
    x.answer(500);
    await r.until('stop');
    await ai.Ed.whenIdle();
    assert.match(other.echo, /HTTP 500/);
    assert.equal(ai.E.frame, mine);
    assert.equal(ai.E.echo, 'mine');
    assert.equal(times(), before + 1);
  } finally { ai.Ed.deleteFrame(other); ai.Ed.deleteFrame(mine); }
  const arrived = ai.provider.next(), r = ai.send(said('x'), LOCAL), x = await arrived;
  ai.Ed.feedKey('M-x');
  await until(() => ai.E.mini, 'the prompt');
  x.answer(500);
  await r.until('stop');
  assert.match(ai.E.miniFlash, /HTTP 500/, 'beside the prompt, which covers the echo area');
  assert.equal(times(), before + 2);
  ai.Ed.feedKey('C-g');
  await ai.Ed.whenIdle();
});

test('hooks around the transport see counts and no text; only one before a send can stop it', async () => {
  try {
    for (const [answer, reason] of [['42', 'done'], ["'(deny \"no\")", 'error'], ['(error "broken hook")', 'error']]) {
      await ai.owner(`(begin (define seen '())
        (define (before recipient direction envelope)
          (set! seen (append seen (list (list 'before recipient direction (assq-ref envelope 'message-count) (assq-ref envelope 'tool-count)))))
          (if (eq? direction 'send) ${answer} #f))
        (define (after recipient direction envelope outcome) (set! seen (append seen (list (list 'after direction outcome)))) (error "observer"))
        (add-hook! 'ai-transport-before-hook 'before) (add-hook! 'ai-transport-after-hook 'after) #t)`);
      const n = ai.provider.requests.length;
      ai.provider.reply = x => x.text('Yes').end();
      const r = ai.send(said('Private words'), "'()", "'(count_words)");
      assert.equal((await r.until('stop')).reason, reason);
      assert.equal(ai.provider.requests.length, n + (reason === 'done' ? 1 : 0));
      const seen = await ai.owner('seen');
      assert.doesNotMatch(seen, new RegExp(`Private words|${KEY}`));
      if (reason === 'done') assert.equal(seen, '((before "https://model.invalid/v1/messages" send 1 1) (after send sent) (before "https://model.invalid/v1/messages" receive 1 1) (after receive done))');
    }
  } finally {
    ai.provider.reply = undefined;
    await ai.owner("(begin (remove-hook! 'ai-transport-before-hook 'before) (remove-hook! 'ai-transport-after-hook 'after))");
  }
});
