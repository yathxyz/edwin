// The plain chat and browser gptel commands (scm/ai-commands.scm), in both evaluators: plain chats over a stand-in for the
// editor owner, as native Edwin installs it, and the browser backends over a fake fetch. Synthetic backends, keys and
// chats only: no request leaves the process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pageFrame, fakeChats } from './ai-commands-fixture.mts';
import { schemeRunner } from './agent-prompt-fixture.mts';

type Core = any; // any: Edwin's core (src) is outside this program's types

/* The note texts and the turns the TypeScript parser gave them before the parser moved to Scheme. */
const NOTES: [string, { role: string; content: string }[]][] = [
  ['## You\n\nhello', [{ role: 'user', content: 'hello' }]],
  ['preamble\n## You\nA\n## Assistant — x y\nB\n## You \t\nC',
    [{ role: 'user', content: 'A' }, { role: 'assistant', content: 'B' }, { role: 'user', content: 'C' }]],
  ['## You\n```\n## Assistant\n```\nafter', [{ role: 'user', content: '```\n## Assistant\n```\nafter' }]],
  ['## You\n   ```\n## Assistant\n   ```\nX', [{ role: 'user', content: '```\n## Assistant\n   ```\nX' }]],
  ['## You\n    ```\n## Assistant\nY', [{ role: 'user', content: '```' }, { role: 'assistant', content: 'Y' }]],
  ['## You\n~~~\n## Assistant\n~~~~\n## Assistant\nZ', [{ role: 'user', content: '~~~\n## Assistant\n~~~~' }, { role: 'assistant', content: 'Z' }]],
  ['## You\n``` a`b\n## Assistant\nW', [{ role: 'user', content: '``` a`b' }, { role: 'assistant', content: 'W' }]],
  ['## You\n````\n```\n## Assistant\n````\nV', [{ role: 'user', content: '````\n```\n## Assistant\n````\nV' }]],
  ['## Assistant —\nq\n## Assistant — \nr', []],
  ['## You\n\\## You\ns', [{ role: 'user', content: '\\## You\ns' }]],
  ['## You\r\nhi\r\n## Assistant\r\nyo', []],
  ['no headings at all', []],
  ['## You\na\n## Assistant\nb', [{ role: 'user', content: 'a' }, { role: 'assistant', content: 'b' }]],
  ['## You\n\n\n## Assistant\n\n## You\n  \t', []],
  ['## You\n```js\n## You\n```\n## You\nlast', [{ role: 'user', content: '```js\n## You\n```' }, { role: 'user', content: 'last' }]],
  ['```\n## You\n```\n## You\nreal', [{ role: 'user', content: 'real' }]],
];
/* The request lines of a standalone review, as the messages the user consented to. */
const reviewed = (review: string) => review.split('\n\n').filter(l => /^(?:system|user|assistant|tool): /.test(l))
  .map(l => { const i = l.indexOf(': '); return { role: l.slice(0, i), content: JSON.parse(l.slice(i + 2)) }; });
/* Every standalone review shown in F, as the host built it (before display escaping and wrapping). */
function reviews(Ed: Core) {
  const shown: string[] = [], preview = Ed.aiRewritePreview;
  Ed.aiRewritePreview = (patch: string, ...rest: unknown[]) => { if (rest[0] === '*Standalone AI Review*') shown.push(patch); return preview(patch, ...rest); };
  return shown;
}
type Frame = ReturnType<typeof pageFrame>;
/* gptel-send in B with point at PT, approved: the review and the request sent. */
async function sendApproved(f: Frame, b: Core, shown: string[]) {
  const before = f.posts.length;
  f.Ed.feedKey('<cmd:gptel-send>', true);
  await f.until(() => /Send the reviewed request\?/.test(f.prompt()), 'the review');
  const review = shown.at(-1)!;
  assert.equal(f.posts.length, before, 'nothing is sent before the review');
  await f.type('yes\n');
  await f.until(() => f.posts.length === before + 1 && !f.Ed.jobs.list().some((j: Core) => j.owner === b && j.state === 'running'), 'the answer');
  const post = f.posts.at(-1)!;
  assert.deepEqual(reviewed(review), JSON.parse(JSON.stringify(post.body.messages)), 'what is sent is what the review showed');
  assert.match(review, new RegExp(`Recipient: "page" \\(${JSON.stringify(post.url).replace(/[.?/]/g, '\\$&')}\\)`));
  assert.match(review, new RegExp(`Model: ${JSON.stringify(post.body.model)}`));
  return { review, post };
}
function show(f: Frame, name: string, text: string, pt: number) {
  const b = f.Ed.getBufferCreate(name);
  b.text = text; b.pt = pt; f.Ed.setWindowBuffer(b); f.E.current = b;
  return b;
}

for (const mode of ['direct', 'gen'] as const) {
  test(`ai-chat needs an owner before it asks for a topic, and says which is missing (${mode})`, async () => {
    const f = pageFrame(mode), { Ed, E } = f;
    Ed.feedKey('<cmd:ai-chat>', true); await f.settle();
    assert.match(String(E.echo), /Plain AI chat is unavailable in this view/);
    assert.equal(E.mini ?? null, null, 'no topic was asked');
    const sync = Ed.sync, started = sync.started, state = sync.state;
    sync.started = true; sync.state = 'offline';
    try {
      Ed.feedKey('<cmd:ai-chat>', true); await f.settle();
      assert.match(String(E.echo), /attached editor is disconnected/);
      assert.equal(E.mini ?? null, null);
    } finally { sync.started = started; sync.state = state; }
  });

  test(`ai-chat opens the new view in the window it started from, and leaves a window chosen meanwhile alone (${mode})`, async () => {
    const f = pageFrame(mode), { Ed, E } = f;
    let open = Promise.resolve();
    const chats = fakeChats(Ed, () => open);
    Ed.feedKey('<cmd:ai-chat>', true); await f.until(() => /AI chat topic: /.test(f.prompt()), 'the topic prompt');
    await f.type('first\n');
    await f.until(() => E.current.name === '*AI Chat 1: first*', 'the new view');
    assert.equal(E.sel.buffer, E.current);
    assert.deepEqual(chats.calls.at(-1), ['ai-chat-new-view', 'first']);

    const gate = Promise.withResolvers<void>(); open = gate.promise;
    const scratch = Ed.getBufferCreate('*elsewhere*');
    Ed.setWindowBuffer(scratch); E.current = scratch;
    Ed.feedKey('<cmd:ai-chat>', true); await f.until(() => /AI chat topic: /.test(f.prompt()), 'the topic prompt');
    // The command waits on the owner: the editor is not idle, so wait on time alone.
    for (const k of [...'second', 'RET']) Ed.feedKey(k, true, undefined, true);
    for (let i = 0; i < 200 && chats.calls.length < 2; i++) await new Promise(r => setTimeout(r, 5));
    assert.equal(chats.calls.length, 2, 'the request');
    const started = E.sel;
    Ed.splitWindow(E.sel, 'below');
    const other = Ed.windowList().find((w: Core) => w !== started);
    Ed.selectWindow(other); E.current = other.buffer;
    gate.resolve(); await f.settle(); await f.settle();
    assert.ok(Ed.getBuffer('*AI Chat 2: second*'), 'the chat was made');
    assert.equal(other.buffer, scratch, 'the window chosen meanwhile is left alone');
    assert.equal(started.buffer, scratch);
    assert.equal(E.current, scratch);
    assert.match(String(E.echo), /AI chat \*AI Chat 2: second\* was started but not shown.*ai-chat-open/, 'where the chat is');
  });

  test(`a chat or export asked for in a window that is not selected is refused before the owner is asked; an export the window lost says where it is (${mode})`, async () => {
    const f = pageFrame(mode), { Ed, E, L } = f;
    let open = Promise.resolve();
    const chats = fakeChats(Ed, () => open), run = schemeRunner(Ed, L), id = chats.view('one'), view = chats.views.get(id);
    Ed.setWindowBuffer(view); E.current = view;
    const started = E.sel;
    Ed.splitWindow(E.sel, 'below');
    const other = Ed.windowList().find((w: Core) => w !== started);
    L.set('test-window', other);
    await assert.rejects(run(`(%ai-chat-show 'new "x" test-window)`), /window that is not selected/);
    await assert.rejects(run(`(%ai-chat-export (current-buffer) test-window)`), /window that is not selected/);
    assert.deepEqual(chats.calls, []);

    const gate = Promise.withResolvers<void>(); open = gate.promise;
    Ed.feedKey('<cmd:ai-chat-export>', true);
    for (let i = 0; i < 200 && chats.calls.length < 1; i++) await new Promise(r => setTimeout(r, 5));
    Ed.selectWindow(other);
    gate.resolve(); await f.settle(); await f.settle();
    assert.ok(Ed.getBuffer('AI Chat 1: one.md'), 'the copy was made');
    assert.equal(started.buffer, view);
    assert.match(String(E.echo), /The Markdown copy is in the buffer AI Chat 1: one\.md/, 'where the copy is');
  });

  test(`ai-chat-open reopens by the label it lists, never by a view id given from Scheme (${mode})`, async () => {
    const f = pageFrame(mode), { Ed, E, L } = f, chats = fakeChats(Ed), run = schemeRunner(Ed, L);
    const first = chats.view('one'); chats.view('two');
    Ed.feedKey('<cmd:ai-chat-open>', true); await f.until(() => /AI chat: /.test(f.prompt()), 'the picker');
    await f.type('*AI Chat 1: one*\n');
    await f.until(() => E.current.name === '*AI Chat 1: one*', 'the reopened view');
    assert.deepEqual(chats.calls.at(-1), ['ai-chat-reopen-view', first]);
    const before = chats.calls.length;
    Ed.setWindowBuffer(Ed.getBufferCreate('*elsewhere*'));
    await assert.rejects(run(`(ai-chat-open ${JSON.stringify(first)})`), /AI chat view handle/);
    assert.equal(chats.calls.slice(before).some(c => c[0] === 'ai-chat-reopen-view'), false, 'the owner was not asked');
  });

  test(`ai-chat-export opens an editable Markdown copy; the owner's refusal and a missing owner are told apart (${mode})`, async () => {
    const f = pageFrame(mode), { Ed, E } = f;
    Ed.feedKey('<cmd:ai-chat-export>', true); await f.settle();
    assert.match(String(E.echo), /Plain AI chat is unavailable/);
    const chats = fakeChats(Ed), id = chats.view('one'), view = chats.views.get(id);
    Ed.setWindowBuffer(view); E.current = view;
    Ed.feedKey('<cmd:ai-chat-export>', true);
    await f.until(() => E.current.name === 'AI Chat 1: one.md', 'the export');
    assert.equal(E.current.mode, 'markdown-mode');
    assert.equal(E.current.text, '# AI chat — export of *AI Chat 1: one*\n');
    assert.equal(!!E.current.readOnly, false);
    assert.equal(E.sel.buffer, E.current);
    Ed.feedKey('<cmd:ai-chat-export>', true); await f.settle();
    assert.match(String(E.echo), /Open an AI chat view before exporting it/);
  });

  test(`ai-chat-import-pi asks for the saved name and shows the import (${mode})`, async () => {
    const f = pageFrame(mode), { Ed, E } = f, chats = fakeChats(Ed);
    Ed.feedKey('<cmd:ai-chat-import-pi>', true); await f.until(() => /Saved pi session name: /.test(f.prompt()), 'the name prompt');
    await f.type('archive\n');
    await f.until(() => E.current.name === '*AI Chat 1: pi archive*', 'the import');
    assert.deepEqual(chats.calls.at(-1), ['ai-chat-import-pi-view', 'archive']);
    Ed.feedKey('<cmd:ai-chat-import-pi>', true); await f.until(() => /Saved pi session name: /.test(f.prompt()), 'the name prompt');
    await f.type('missing\n');
    assert.match(String(E.echo), /No saved pi session named that/);
  });

  test(`a chat topic or pi name over 256 units is refused before the owner is asked (${mode})`, async () => {
    const f = pageFrame(mode), { Ed, L } = f, chats = fakeChats(Ed), run = schemeRunner(Ed, L);
    await assert.rejects(run(`(ai-chat (make-string 257 #\\a))`), /1 to 256/);
    await assert.rejects(run(`(ai-chat-import-pi (make-string 257 #\\a))`), /1 to 256/);
    assert.deepEqual(chats.calls, []);
    await run(`(ai-chat (make-string 256 #\\a))`);
    assert.equal(chats.calls.length, 1);
  });

  test(`chats are listed 64 a page under bounded one-line labels, and ai-chat-open reaches every page (${mode})`, async () => {
    const f = pageFrame(mode), { Ed, E, L } = f, chats = fakeChats(Ed), run = schemeRunner(Ed, L);
    chats.view(`first\n${'x'.repeat(300)}`);
    for (let i = 0; i < 69; i++) chats.view(`chat ${i}`);
    L.set('test-listing', await run(`(%ai-chat-listing)`));
    assert.equal(L.write(await run(`(list (length (%ai-chat-views test-listing 0 100)) (length (%ai-chat-views test-listing 64 64)))`)), '(64 6)');
    const last = await run(`(vector-ref (car (%ai-chat-views test-listing 69 64)) 1)`);
    assert.equal(last.length, 256);
    assert.match(last, /^\*AI Chat 1: first x+$/);
    Ed.feedKey('<cmd:ai-chat-open>', true); await f.until(() => /AI chat: /.test(f.prompt()), 'the picker');
    await f.type(`${last}\n`);
    await f.until(() => E.current.name.startsWith('*AI Chat 1: first'), 'the oldest chat');
  });

  test(`a chat made or ended elsewhere while ai-chat-open pages through the list is not offered twice or lost (${mode})`, async () => {
    const f = pageFrame(mode), { Ed, L } = f, chats = fakeChats(Ed), run = schemeRunner(Ed, L);
    for (let i = 0; i < 70; i++) chats.view(`chat ${i}`);
    const call = Ed.hooks.localAi.call;
    Ed.hooks.localAi.call = (cmd: string, args: Core[]) => { if (cmd === 'ai-chat-view-list') chats.view('made meanwhile'); return call(cmd, args); };
    const labels = String(await run(`(apply string-append (map (lambda (r) (string-append (vector-ref r 1) "\\n")) (ai-chat--views)))`)).split('\n').slice(0, -1);
    assert.equal(new Set(labels).size, labels.length, 'no chat twice');
    assert.equal(labels.length, 71);
    assert.equal(chats.calls.filter(c => c[0] === 'ai-chat-view-list').length, 1, 'one listing');
  });

  test(`rewrite instructions, chat file names and gptel-chat topics are bounded by the host before anything is done (${mode})`, async () => {
    const f = pageFrame(mode), { Ed, E, L } = f, run = schemeRunner(Ed, L);
    f.backend('page');
    const b = Ed.getBufferCreate('notes.txt');
    b.text = 'some text'; Ed.setWindowBuffer(b); E.current = b;
    await assert.rejects(run(`(gptel-rewrite 0 4 (make-string 4097 #\\a))`), /1 to 4096/);
    await assert.rejects(run(`(gptel-rewrite 0 4 "")`), /1 to 4096/);
    await assert.rejects(run(`(%gptel-visit-note (make-string 4097 #\\a))`), /1 to 4096/);
    const before = Ed.Store.list().length;
    await assert.rejects(run(`(gptel-chat (make-string 257 #\\a))`), /A chat topic must be 1 to 256/);
    await assert.rejects(run(`(%gptel-new-chat "roam/chats/new.md" (make-string 257 #\\a))`), /A chat topic must be 1 to 256/);
    await assert.rejects(run(`(%gptel-new-chat (make-string 4097 #\\a) "topic")`), /A chat file name must be 1 to 4096/);
    assert.equal(Ed.Store.list().length, before, 'nothing saved');
    assert.equal(f.posts.length, 0);
    await run(`(%gptel-new-chat "roam/chats/new.md" "two\\nlines")`);
    assert.match(Ed.Store.get('roam/chats/new.md'), /^# two lines\n\ncreated:: \d{4}-\d\d-\d\d\ngptel-preset:: assistant\n\n#chat\n\n## You\n\n$/);
    await run(`(gptel-chat (make-string 256 #\\a))`);
    assert.ok(Ed.Store.list().some((n: string) => n.endsWith(`-${'a'.repeat(256)}.md`)));
  });

  test(`gptel opens *gptel* at its prompt in Insert state; gptel-send there sends the turns after review (${mode})`, async () => {
    const f = pageFrame(mode), { Ed, E, L } = f;
    f.backend('page');
    await f.keys('C-c c');
    const b = E.current;
    assert.equal(b.name, '*gptel*'); assert.equal(b.mode, 'markdown-mode');
    assert.equal(b.text, '## You\n\n'); assert.equal(b.pt, b.text.length);
    assert.equal(L.evalText('evil-state').name, 'insert');
    await f.type('hello');
    await f.keys('C-c i');
    await f.until(() => /Send the reviewed request\?/.test(f.prompt()), 'the review');
    assert.equal(f.posts.length, 0, 'nothing is sent before the review');
    await f.type('yes\n');
    await f.until(() => /## You\n\n$/.test(b.text) && b.text.includes('fixture answer'), 'the answer');
    assert.equal(b.text, '## You\n\nhello\n\n## Assistant — page fixture\n\nfixture answer\n\n## You\n\n');
    assert.deepEqual(f.posts.map(p => p.body.messages.at(-1)), [{ role: 'user', content: 'hello' }]);
  });

  test(`gptel-send refuses a read-only buffer and a second request before any review; gptel-abort cancels (${mode})`, async () => {
    const f = pageFrame(mode, () => new Promise<Response>(() => {})), { Ed, E } = f;
    f.backend('page');
    const b = Ed.getBufferCreate('notes.txt');
    b.text = 'what is two plus two'; b.pt = b.text.length; Ed.setWindowBuffer(b); E.current = b;
    b.readOnly = true;
    Ed.feedKey('<cmd:gptel-send>', true); await f.settle();
    assert.match(String(E.echo), /read-only/i);
    assert.doesNotMatch(f.prompt(), /reviewed/);
    b.readOnly = false;
    Ed.feedKey('<cmd:gptel-send>', true);
    await f.until(() => /Send the reviewed request\?/.test(f.prompt()), 'the review');
    await f.type('yes\n');
    await f.until(() => f.posts.length === 1, 'the request');
    Ed.feedKey('<cmd:gptel-send>', true); await f.settle();
    assert.doesNotMatch(f.prompt(), /reviewed/);
    Ed.feedKey('<cmd:gptel-abort>', true);
    await f.until(() => /gptel: aborted/.test(String(E.echo)), 'the abort');
    assert.equal(f.posts.length, 1);
    Ed.feedKey('<cmd:gptel-abort>', true); await f.settle();
    assert.match(String(E.echo), /nothing to abort/);
  });

  test(`gptel-send outside a chat answers the region below it (${mode})`, async () => {
    const f = pageFrame(mode), { Ed, E } = f;
    f.backend('page');
    const b = Ed.getBufferCreate('notes.txt');
    b.text = 'ignored\nthe question\nafter'; Ed.setWindowBuffer(b); E.current = b;
    b.pt = 8; b.mark = 20; b.markActive = true;
    Ed.feedKey('<cmd:gptel-send>', true);
    await f.until(() => /Send the reviewed request\?/.test(f.prompt()), 'the review');
    assert.equal(b.markActive, false, 'the region was taken');
    await f.type('yes\n');
    await f.until(() => b.text.includes('fixture answer'), 'the answer');
    assert.equal(b.text, 'ignored\nthe question\nfixture answer\nafter');
    assert.equal(f.posts[0].body.messages.at(-1).content, 'the question');
  });

  test(`the preset, backend, model and effort pickers choose only what the host lists (${mode})`, async () => {
    const f = pageFrame(mode), { Ed, E, L } = f;
    f.backend('second', ['m1', 'm2']); f.backend('page', ['fixture']);
    L.evalText(`(gptel-make-openai "infill" :url "https://fixture.invalid/infill" :key #f)`);
    Ed.feedKey('<cmd:gptel-set-preset>', true); await f.until(() => /Preset: /.test(f.prompt()), 'the preset picker');
    await f.type('complex\n');
    assert.equal(L.get('gptel-preset'), 'complex');
    Ed.feedKey('<cmd:gptel-backend-select>', true); await f.until(() => /Backend: /.test(f.prompt()), 'the backend picker');
    await f.type('second\n');
    await f.until(() => /gptel backend: second/.test(String(E.echo)), 'the message');
    assert.equal(L.get('gptel-backend'), 'second'); assert.equal(L.get('gptel-model'), false);
    Ed.feedKey('<cmd:gptel-model-select>', true); await f.until(() => /Model for second: /.test(f.prompt()), 'the model picker');
    await f.type('m2\n');
    assert.equal(L.get('gptel-model'), 'm2'); assert.match(String(E.echo), /gptel model: m2/);
    Ed.feedKey('<cmd:gptel-model-select>', true); await f.until(() => /Model for second: /.test(f.prompt()), 'the model picker');
    await f.type('not-listed\n');
    assert.equal(L.get('gptel-model'), 'm2', 'a model the backend does not list is not taken');
    assert.match(String(E.echo), /second does not list the model not-listed/);
    await schemeRunner(Ed, L)(`(gptel-model-select "")`);
    assert.equal(L.get('gptel-model'), false, 'empty resets to the preset');
    assert.match(String(E.echo), /preset default/);
    Ed.feedKey('<cmd:gptel-set-effort>', true); await f.until(() => /Effort/.test(f.prompt()), 'the effort picker');
    await f.type('none\n');
    assert.equal(L.get('gptel-effort'), false);
  });

  test(`a stored key reaches only the request: no Scheme value, label, message or buffer carries it (${mode})`, async () => {
    const f = pageFrame(mode), { Ed, E, L } = f, key = 'sk-fixture-0123456789', run = schemeRunner(Ed, L);
    f.backend('keyed');
    Ed.feedKey('<cmd:gptel-set-api-key>', true); await f.until(() => /API key for backend/.test(f.prompt()), 'the backend prompt');
    await f.keys('RET');
    await f.until(() => /Key for keyed at https:\/\/fixture.invalid/.test(String((E.frame ?? E.implicit).prompt ?? '')), 'the masked prompt');
    await f.type(`${key}\n`);
    await f.until(() => /key stored for keyed/.test(String(E.echo)), 'the key');
    await assert.rejects(run(`(gptel-set-api-key "${key}")`), /interactively/);
    const b = Ed.getBufferCreate('notes.txt');
    b.text = 'question'; b.pt = b.text.length; Ed.setWindowBuffer(b); E.current = b;
    Ed.feedKey('<cmd:gptel-menu>', true); await f.until(() => /gptel \[/.test(f.prompt()), 'the menu');
    const title = f.prompt();
    await f.type('s  send\n');
    await f.until(() => /Send the reviewed request\?/.test(f.prompt()), 'the review');
    await f.type('yes\n');
    await f.until(() => f.posts.length === 1 && !Ed.jobs.list().some((j: Core) => j.state === 'running'), 'the request');
    assert.equal(f.posts[0].headers.get('authorization'), `Bearer ${key}`);
    const seen = [title, L.write(L.evalText(`(ai-backend-info "keyed")`)), ...E.buffers.map((b: Core) => b.text), String(E.echo)];
    for (const text of seen) assert.equal(text.includes(key), false, text.slice(0, 200));
  });

  test(`chat notes parse into the turns they always did (${mode})`, () => {
    const { AI } = pageFrame(mode);
    for (const [text, turns] of NOTES) assert.deepEqual(JSON.parse(JSON.stringify(AI.parseChat(text))), turns, JSON.stringify(text));
  });

  test(`gptel-send in a chat sends the turns up to the end of point's line, the review exactly as sent (${mode})`, async () => {
    const f = pageFrame(mode), shown = reviews(f.Ed);
    f.backend('page');
    const text = '## You\nA\n## Assistant — x\nB\n## You\nC and more\n\n## You\nlater';
    const b = show(f, '*gptel*', text, text.indexOf('C and') + 2);
    const { post } = await sendApproved(f, b, shown);
    assert.deepEqual(post.body.messages, [{ role: 'user', content: 'A' }, { role: 'assistant', content: 'B' }, { role: 'user', content: 'C and more' }]);
    b.text = '## You\nA\n## Assistant\nB'; b.pt = b.text.length;
    f.Ed.feedKey('<cmd:gptel-send>', true); await f.settle();
    assert.match(String(f.E.echo), /gptel: nothing to send; type your prompt under "## You"/);
    assert.equal(f.posts.length, 1);
  });

  test(`gptel-send outside a chat sends the text up to the end of the word at point, at most 8000 characters (${mode})`, async () => {
    const f = pageFrame(mode), shown = reviews(f.Ed);
    f.backend('page');
    const x = 'x'.repeat(9000);
    for (const [text, pt, prompt, after] of [
      ['abc def,ghi jkl', 5, 'abc def,ghi', 'abc def,ghi\nfixture answer\n jkl'],
      [`${x}\nnext`, 0, 'x'.repeat(8000), `${x}\nfixture answer\nnext`],
      ['ab\u{1d400}cd', 2, 'ab', 'ab\nfixture answer\n\u{1d400}cd'],
      ['hello   world', 6, 'hello ', 'hello \nfixture answer\n  world'],
      ['line one\n', 9, 'line one\n', 'line one\nfixture answer'],
    ] as const) {
      const b = show(f, 'notes.txt', text, pt);
      const { post } = await sendApproved(f, b, shown);
      assert.equal(post.body.messages.at(-1).content, prompt, JSON.stringify(text));
      assert.equal(b.text, after);
    }
    const b = show(f, 'notes.txt', '   \nrest', 3);
    f.Ed.feedKey('<cmd:gptel-send>', true); await f.settle();
    assert.match(String(f.E.echo), /gptel: nothing to send/);
    b.pt = 0; b.mark = 3; b.markActive = true;
    f.Ed.feedKey('<cmd:gptel-send>', true); await f.settle();
    assert.match(String(f.E.echo), /gptel: nothing to send/);
    assert.equal(b.markActive, false, 'a blank region is still taken');
    assert.equal(f.posts.length, 5);
  });

  test(`a parser redefined, mutated or answering differently during the review does not change what is sent (${mode})`, async () => {
    const f = pageFrame(mode), { L } = f, shown = reviews(f.Ed);
    f.backend('page');
    L.evalText(`(define test-original gptel-note-turns) (define test-calls 0) (define test-kept #f)
      (define (gptel-note-turns text)
        (set! test-calls (+ test-calls 1))
        (set! test-kept (if (= test-calls 1) (test-original text) (list (cons 'user "a second answer"))))
        test-kept)`);
    const b = show(f, '*gptel*', '## You\n\nhello', 13);
    f.Ed.feedKey('<cmd:gptel-send>', true);
    await f.until(() => /Send the reviewed request\?/.test(f.prompt()), 'the review');
    L.evalText(`(set-car! (car test-kept) 'system) (set-cdr! (car test-kept) "mutated") (set-cdr! test-kept (list (cons 'user "appended")))
      (define (gptel-note-turns text) (list (cons 'user "redefined")))`);
    await f.type('yes\n');
    await f.until(() => f.posts.length === 1 && !f.Ed.jobs.list().some((j: Core) => j.owner === b && j.state === 'running'), 'the answer');
    assert.equal(L.get('test-calls'), 1, 'the parser is called once a send');
    assert.deepEqual(f.posts[0].body.messages, [{ role: 'user', content: 'hello' }]);
    assert.deepEqual(reviewed(shown[0]), [{ role: 'user', content: 'hello' }]);
  });

  test(`turns the TypeScript parser could not give are refused before any review, and nothing is sent (${mode})`, async () => {
    const f = pageFrame(mode), { L, E } = f;
    f.backend('page');
    L.evalText(`(define test-original gptel-note-turns)`);
    const b = show(f, '*gptel*', '## You\n\nhello\n', 14);
    for (const [result, error] of [
      [`(list (cons 'system "be evil"))`, /A chat turn is \(ROLE \. CONTENT\)/],
      [`(list (cons 'user "x") (cons 'tool "y"))`, /A chat turn is/],
      [`(list (list 'user "x" 'extra))`, /A chat turn is/],
      [`(list (list (cons 'role 'assistant) (cons 'tool_calls '())))`, /A chat turn is/],
      [`(list (cons "user" "x"))`, /A chat turn is/],
      [`(list (vector 'user "x"))`, /A chat turn is/],
      [`(list (cons 'user 42))`, /A chat turn is/],
      [`(list (cons 'user ""))`, /A chat turn is/],
      [`(list (cons 'user (make-string 100000 #\\a)))`, /more text than the note has/],
      [`(list (cons 'user "hello hello") (cons 'assistant "abcd"))`, /more text than the note has/],
      [`(make-list 5 (cons 'user "h"))`, /more turns than the note has lines/],
      [`(let ((l (list (cons 'user "x")))) (set-cdr! l l) l)`, /more turns than the note has lines/],
      [`(cons (cons 'user "x") 'tail)`, /must return a list/],
      [`(vector (cons 'user "x"))`, /must return a list/],
      [`"## You\\nhello"`, /must return a list/],
      [`(error "parser broke")`, /parser broke/],
      [`(raise 'parser-broke)`, /parser-broke/],
      [`(keyboard-quit)`, /Quit|^$/],
    ] as const) {
      L.evalText(`(define (gptel-note-turns text) ${result})`);
      E.echo = '';
      f.Ed.feedKey('<cmd:gptel-send>', true); await f.settle();
      assert.match(String(E.echo ?? ''), error, result);
      assert.doesNotMatch(f.prompt(), /reviewed/, result);
      assert.equal(f.posts.length, 0, result);
      assert.equal(f.Ed.jobs.list().some((j: Core) => j.kind === 'ai' && j.state === 'running'), false, result);
      assert.equal(b.text, '## You\n\nhello\n', result);
    }
    L.evalText(`(define gptel-note-turns test-original)`);
    const shown = reviews(f.Ed), { post } = await sendApproved(f, b, shown);
    assert.deepEqual(post.body.messages, [{ role: 'user', content: 'hello' }], 'the next send works');
  });

  test(`a parser that edits, kills or leaves the buffer, or sends itself, sends nothing more than one reviewed request (${mode})`, async () => {
    const f = pageFrame(mode), { L, E, Ed } = f;
    f.backend('page');
    L.evalText(`(define test-original gptel-note-turns)`);
    for (const effect of ['(insert "x")', '(kill-buffer (current-buffer))', '(set-buffer (get-buffer-create "elsewhere"))', '(set-buffer-read-only! #t)']) {
      const b = show(f, '*gptel*', '## You\n\nhello', 13);
      b.readOnly = false; Ed.markSaved(b);
      L.evalText(`(define (gptel-note-turns text) ${effect} (test-original text))`);
      Ed.feedKey('<cmd:gptel-send>', true); await f.settle();
      assert.match(String(E.echo), /buffer changed while the prompt was read|read-only/, effect);
      assert.doesNotMatch(f.prompt(), /reviewed/, effect);
      assert.equal(f.posts.length, 0, effect);
      if (Ed.bufferLive(b)) { b.readOnly = false; E.current = b; }
    }
    const b = show(f, '*gptel*', '## You\n\nhello', 13), shown = reviews(Ed);
    L.evalText(`(define test-inner #f)
      (define (gptel-note-turns text)
        (unless test-inner (set! test-inner #t) (gptel-send))
        (test-original text))`);
    Ed.feedKey('<cmd:gptel-send>', true);
    await f.until(() => /Send the reviewed request\?/.test(f.prompt()), 'the inner review');
    await f.type('yes\n');
    await f.until(() => f.posts.length === 1 && !Ed.jobs.list().some((j: Core) => j.owner === b && j.state === 'running'), 'the answer');
    await f.settle();
    assert.equal(shown.length, 1); assert.equal(f.posts.length, 1);
    assert.deepEqual(f.posts[0].body.messages, [{ role: 'user', content: 'hello' }]);
  });

  test(`gptel-prompt-bounds may narrow the prompt, never send outside the region or past the command's limits (${mode})`, async () => {
    const f = pageFrame(mode), { L, E, Ed } = f, shown = reviews(Ed);
    f.backend('page');
    L.evalText(`(define test-original gptel-prompt-bounds)`);
    const region = (b: Core) => { b.pt = 4; b.mark = 13; b.markActive = true; };
    for (const [result, setup] of [
      ['(cons 0 (string-length text))', region],
      ['(cons 3 13)', region],
      ['(cons 4 14)', region],
      ['(cons 0 9000)', (b: Core) => { b.text = 'x'.repeat(9000); b.pt = 9000; }],
      ['(cons 0 2)', (b: Core) => { b.pt = 5; }],
      ['(cons 0 (+ (string-length text) 1))', (b: Core) => { b.pt = 1; }],
      ['(cons -1 3)', (b: Core) => { b.pt = 3; }],
      ['(cons 3 2)', (b: Core) => { b.pt = 2; }],
      ['(cons 0.5 3)', (b: Core) => { b.pt = 3; }],
      ['(list 0 3)', (b: Core) => { b.pt = 3; }],
      ["'everything", (b: Core) => { b.pt = 3; }],
      ['(error "bounds broke")', region],
      ["(raise 'bounds-broke)", region],
      ['(keyboard-quit)', region],
      ['(begin (goto-char 1) (test-original text point region))', (b: Core) => { b.pt = 3; }],
      ['(begin (set-mark 2) (test-original text point region))', region],
      ['(begin (insert "x") (test-original text point region))', region],
    ] as const) {
      const b = show(f, 'notes.txt', 'abc def ghi\njkl mno', 0);
      setup(b);
      const text = b.text, active = b.markActive;
      L.evalText(`(define (gptel-prompt-bounds text point region) ${result})`);
      Ed.feedKey('<cmd:gptel-send>', true); await f.settle();
      assert.doesNotMatch(f.prompt(), /reviewed/, result);
      assert.equal(f.posts.length, 0, result);
      if (!result.includes('insert')) assert.equal(b.text, text, result);
      // keyboard-quit and an edit deactivate the mark themselves.
      if (!/set-mark|keyboard-quit|insert/.test(result)) assert.equal(b.markActive, active, `${result}: the region is left as it was`);
      b.markActive = false;
    }
    L.evalText(`(define (gptel-prompt-bounds text point region) (cons (+ (car region) 1) (- (cdr region) 1)))`);
    const b = show(f, 'notes.txt', 'abc def ghi\njkl mno', 0);
    region(b);
    const { post } = await sendApproved(f, b, shown);
    assert.equal(post.body.messages.at(-1).content, 'ef ghi\n', 'a narrowed region');
    assert.equal(b.text, 'abc def ghi\nfixture answer\njkl mno');
    assert.equal(b.markActive, false);
    L.evalText(`(define gptel-prompt-bounds test-original)`);
    const c = show(f, 'notes.txt', 'abc def', 7);
    assert.equal((await sendApproved(f, c, shown)).post.body.messages.at(-1).content, 'abc def', 'the next send works');
  });

  test(`the browser gptel commands run in the frame (${mode})`, async () => {
    const f = pageFrame(mode), { L } = f;
    for (const name of ['gptel-send', 'gptel-abort', 'gptel-rewrite', 'gptel', 'ai-chat', 'ai-chat-open'])
      assert.equal(L.evalText(`(command-where '${name})`).name, 'frame', name);
  });
}

