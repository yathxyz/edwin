// The plain chat and browser gptel commands (scm/ai-commands.scm), in both evaluators: plain chats over a stand-in for the
// editor owner, as native Edwin installs it, and the browser backends over a fake fetch. Synthetic backends, keys and
// chats only: no request leaves the process.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pageFrame, fakeChats } from './ai-commands-fixture.mts';
import { schemeRunner } from './agent-prompt-fixture.mts';

type Core = any; // any: Edwin's core (src) is outside this program's types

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
    assert.equal(L.write(await run(`(let ((p (%ai-chat-views 0 100))) (list (vector-ref p 0) (length (vector-ref p 1))))`)), '(70 64)');
    const last = await run(`(vector-ref (car (vector-ref (%ai-chat-views 69 64) 1)) 1)`);
    assert.equal(last.length, 256);
    assert.match(last, /^\*AI Chat 1: first x+$/);
    Ed.feedKey('<cmd:ai-chat-open>', true); await f.until(() => /AI chat: /.test(f.prompt()), 'the picker');
    await f.type(`${last}\n`);
    await f.until(() => E.current.name.startsWith('*AI Chat 1: first'), 'the oldest chat');
  });

  test(`rewrite instructions, chat file names and a new chat's text are bounded before anything is done (${mode})`, async () => {
    const f = pageFrame(mode), { Ed, E, L } = f, run = schemeRunner(Ed, L);
    f.backend('page');
    const b = Ed.getBufferCreate('notes.txt');
    b.text = 'some text'; Ed.setWindowBuffer(b); E.current = b;
    await assert.rejects(run(`(gptel-rewrite 0 4 (make-string 4097 #\\a))`), /1 to 4096/);
    await assert.rejects(run(`(gptel-rewrite 0 4 "")`), /1 to 4096/);
    await assert.rejects(run(`(%gptel-visit-note (make-string 4097 #\\a))`), /1 to 4096/);
    await assert.rejects(run(`(%gptel-visit-note "roam/chats/new.md" (make-string 65537 #\\a))`), /65536/);
    assert.equal(Ed.Store.get('roam/chats/new.md'), null);
    assert.equal(f.posts.length, 0);
    const made = await run(`(buffer-name (%gptel-visit-note "roam/chats/new.md" (make-string 65536 #\\a)))`);
    assert.equal(Ed.Store.get('roam/chats/new.md')?.length, 65536, made);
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
    assert.match(String(E.echo), /already running in this buffer/);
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

  test(`the browser gptel commands run in the frame (${mode})`, async () => {
    const f = pageFrame(mode), { L } = f;
    for (const name of ['gptel-send', 'gptel-abort', 'gptel-rewrite', 'gptel', 'ai-chat', 'ai-chat-open'])
      assert.equal(L.evalText(`(command-where '${name})`).name, 'frame', name);
  });
}

