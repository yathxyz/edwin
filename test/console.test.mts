// The console page's frame (console/index.html, the page edwin-front serves) against a real edwind and a
// loopback provider: booted with exactly the Scheme the page fetches, as the browser boots it, and driven by
// keys. The frame suite boots on the Node host, which reads every file under scm/, so a file the page does not
// fetch, or a command of the page that shadows edwind's, shows only here.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { EditClient, makeDir, startEdwind, stopEdwind, EDWIN, transport } from './edit-client.mts';
import type { TestDir, EdwindChild } from './edit-client.mts';

type EdwinCore = any; // any: Edwin's core (src) is outside this program's types

const require = createRequire(import.meta.url);
const { createHost, loadEdwin, memoryStorage } = require('../src/host-node.cts');

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
/* The provider: the Messages API, answering every request "Hello" and counting them. */
let requests = 0;
let lastRequest: { path: string; model: string } | undefined;
let lastModelMessages: unknown, lastSystem: unknown;
/* When set, an answer of the configured backend ends only after `ready`. */
let heldAnswer: { arrived(): void; ready: Promise<void> } | undefined;
const provider = http.createServer((req, res) => {
  let body = ''; req.setEncoding('utf8'); req.on('data', d => { body += d; });
  req.on('end', () => {
    requests++;
    const input = JSON.parse(body), model: string = input.model;
    lastRequest = { path: req.url!, model };
    lastModelMessages = input.messages; lastSystem = input.system;
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const ev = (type: string, o: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`);
    ev('message_start', { message: { id: 'm', type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: 9, output_tokens: 0 } } });
    ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'Hello' } });
    const finish = () => {
      ev('content_block_stop', { index: 0 });
      ev('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } });
      ev('message_stop', {}); res.end();
    };
    if (heldAnswer && req.url === '/v1/messages') { heldAnswer.arrived(); void heldAnswer.ready.then(finish); return; }
    finish();
  });
});

let dir: TestDir, child: EdwindChild, Ed: EdwinCore, E: EdwinCore, L: EdwinCore, sync: EdwinCore, origin: string;
async function until(pred: () => unknown, what: string, ms = 8000) { const t0 = Date.now(); while (!pred()) { if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}; *Messages*: ${messages().slice(-600)}`); await sleep(10); } }
const note = (name: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir.dirs.notes, name)), { recursive: true }); fs.writeFileSync(path.join(dir.dirs.notes, name), text); return name; };
const keys = async (s: string) => { for (const k of Ed.kbd(s).split(' ')) Ed.feedKey(k); await Ed.whenIdle(); };
const messages = (): string => Ed.getBuffer('*Messages*').text;
const replied = () => until(() => !L.truthy(L.evalText('microagent--ticket')), 'the end of the reply');
const bound = (key: string, b: EdwinCore): string => { const f = Ed.lookupKey(Ed.kbd(key), b); return typeof f === 'symbol' ? f.description! : f && f.procName || String(f); };
/* Visit the note NAME with point at its end, as the selected buffer. */
async function visit(name: string) { const b = await sync.open(name); Ed.setWindowBuffer(b); E.current = b; b.pt = b.text.length; await Ed.whenIdle(); return b; }

before(async () => {
  origin = await new Promise<string>(r => provider.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(provider.address() as AddressInfo).port}`)));
  dir = makeDir({ models: { anthropic: { baseUrl: origin }, tiers: { default: 'tier-default', quick: 'tier-quick' } } });
  child = await startEdwind(dir, { env: { CREDENTIALS_DIRECTORY: undefined } });
  /* What the page does: fetch the files of its SCM list, and boot served with them as the only sources. */
  const html = fs.readFileSync(path.join(EDWIN, 'console/index.html'), 'utf8');
  const names: string[] = JSON.parse(/const SCM = (\[[^\]]*\])/.exec(html)![1].replace(/'/g, '"'));
  const sources: Record<string, string> = {};
  for (const file of names) sources[path.basename(file)] = fs.readFileSync(path.join(EDWIN, file), 'utf8');
  Ed = loadEdwin(createHost({ storage: memoryStorage(), workers: false })); E = Ed.E; L = (globalThis as unknown as { L: EdwinCore }).L;
  sync = await Ed.bootServed({ sources, transport: transport(dir.cfg.socket), device: 'console-test' });
  await Ed.whenIdle();
});
after(async () => {
  if (sync) sync.shutdown(); if (child) await stopEdwind(child);
  await new Promise<void>(r => provider.close(() => r()));
  fs.rmSync(dir.root, { recursive: true, force: true });
});

test('the page boots with the files it fetches: no load error, and the AI commands are edwind\'s', () => {
  assert.doesNotMatch(messages(), /Error in |Cannot open load file/);
  assert.equal(E.current.name, '*scratch*');
  assert.equal(E.current.mode, 'markdown-mode');
  for (const f of ['markdown', 'babel', 'microagent-commands']) assert.equal(L.truthy(L.evalText(`(featurep '${f})`)), true, `(provide '${f})`);
  for (const c of ['microagent', 'microagent-menu', 'ai-chat', 'ai-chat-rewrite', 'microagent-prompt', 'microagent-abort', 'microagent-login', 'microagent-model'])
    assert.ok(L.isCommand(L.intern(c)), c);
});

test('one key sends unsaved scratch, and replies keep their roles across turns', async () => {
  const b = E.current;
  assert.equal(bound('C-c i', b), 'ai-chat');
  assert.equal(bound('C-c RET', b), 'ai-chat');
  assert.equal(bound('C-c C-k', b), 'microagent-abort');
  assert.equal(bound('C-c C-u', b), 'markdown-unlinked-mentions');
  await keys('i H i C-c i');
  await until(() => b.text === 'Hi\n\nHello', 'plain answer');
  await replied();
  await keys('RET RET T w o C-c RET');
  await until(() => b.text.endsWith('Two\n\nHello'), 'second answer');
  await replied();
  assert.deepEqual((lastModelMessages as any[]).map(m => m.role), ['user', 'assistant', 'user']);
  assert.match(JSON.stringify(lastModelMessages), /Two/);
  assert.ok(!b.file && !b.shared);
  await keys('ESC');
});

for (const place of ['scratch', 'file']) test(`an answer that ends leaves point where the person went meanwhile, and takes one who waited along (${place})`, async () => {
  const b = place === 'file' ? await visit(note('point.md', '')) : Ed.getBufferCreate('*point*');
  Ed.setWindowBuffer(b); E.current = b;
  /* C-c i, WAIT while the answer is on its way, then its end. */
  const answered = async (wait: () => void) => {
    const arrived = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>(), before = b.text;
    heldAnswer = { arrived: arrived.resolve, ready: ready.promise };
    try {
      await keys('C-c i'); await arrived.promise; wait();
    } finally { heldAnswer = undefined; ready.resolve(); }
    await until(() => b.text === before + '\n\nHello', 'the answer');
    await replied();
  };
  await keys('i A n SPC o l d e r SPC l i n e RET A s k');
  await answered(() => { b.pt = 3; });
  assert.equal(b.pt, 3, 'who reads above stays there');
  b.pt = b.text.length; await keys('RET RET M o r e');
  await answered(() => {});
  assert.equal(b.pt, b.text.length, 'who waited at the prompt goes on after the answer');
  await keys('ESC');
});

test('SPC g r proposes a rewrite of the selection, which is applied only after its review', { timeout: 15000 }, async () => {
  const b = await visit(note('rewrite-keys.txt', 'keep this\nold wording\nrest\n'));
  const line = b.text.indexOf('old'), before = requests;
  b.pt = line;
  await keys('SPC g r');
  await until(() => /Select the text to rewrite/.test(messages()), 'the refusal without a selection');
  assert.equal(requests, before);
  const owner = new EditClient(dir.cfg.socket);
  await owner.connect(); await owner.hello();
  for (const answer of ['no', 'yes']) {
    b.pt = line;
    await keys('v e e SPC g r');
    await until(() => E.mini, 'the instruction prompt');
    await keys('M u c h SPC s h o r t e r RET');
    const log = messages().length;
    await until(() => messages().slice(log).includes('AI rewrite ready'), 'the proposal');
    assert.deepEqual(lastModelMessages, [{ role: 'user', content: 'old wording' }]);
    assert.match(JSON.stringify(lastSystem), /Much shorter/);
    assert.equal(b.text, 'keep this\nold wording\nrest\n');
    await keys('ESC');
    Ed.feedKey('<cmd:ai-review-rewrite>');
    await until(() => E.mini, 'the review');
    await keys([...answer, 'RET'].join(' '));
    await Ed.whenIdle();
    if (answer === 'yes') await until(() => b.text === 'keep this\nHello\nrest\n', 'the rewrite');
    else assert.equal(b.text, 'keep this\nold wording\nrest\n', 'a declined rewrite writes nothing');
  }
  b.pt = b.text.indexOf('this');
  await keys('v e SPC g r');
  await until(() => E.mini, 'the instruction prompt');
  await owner.form('(with-current-buffer "rewrite-keys.txt" (goto-char 1) (insert "By another client\\n") #t)');
  await until(() => b.text.startsWith('By another'), 'the edit of another client');
  const log = messages().length;
  await keys('L o n g e r RET');
  await until(() => messages().slice(log).includes('AI rewrite ready'), 'the proposal');
  assert.deepEqual(lastModelMessages, [{ role: 'user', content: 'this' }], 'the text selected before the prompt is sent');
  await keys('ESC');
  Ed.feedKey('<cmd:ai-review-rewrite>');
  await until(() => E.mini, 'the review of a text that only moved');
  const at = b.text.indexOf('this') + 1;
  await owner.form(`(with-current-buffer "rewrite-keys.txt" (delete-region ${at} (+ 1 ${at})) #t)`);
  await until(() => !b.text.includes('this'), 'the edit under the review');
  const changed = b.text;
  await keys('y e s RET');
  await until(() => /AI rewrite discarded: its text changed/.test(messages().slice(log)), 'the refusal of a stale rewrite');
  assert.equal(b.text, changed);
  await keys('ESC');
  owner.close();
  const scratch = Ed.getBufferCreate('*own*');
  scratch.text = 'some words'; scratch.pt = 0; Ed.setWindowBuffer(scratch); E.current = scratch;
  await keys('v e SPC g r');
  await until(() => E.mini, 'the prompt in a buffer only this frame has');
  await keys('X RET');
  await until(() => L.truthy(L.evalText('microagent--rewrite')) && !L.truthy(L.evalText('microagent--ticket')), 'the proposal for scratch');
  await keys('ESC');
  Ed.feedKey('<cmd:ai-review-rewrite>');
  await until(() => E.mini, 'the review');
  await keys('y e s RET');
  await until(() => scratch.text === 'Hello words', 'the rewrite in scratch');
  await keys('ESC');
});

test('Microagent opens an empty Markdown buffer, writes no heading and keeps its status out of the text', async () => {
  const read = Ed.readMini;
  await keys('SPC g a');
  const b = E.current;
  assert.equal(b.name, '*Microagent*');
  assert.equal(b.mode, 'microagent-mode');
  assert.ok(L.evalText("(derived-mode-p 'markdown-mode)"));
  assert.ok(!b.file && !b.shared);
  const status = () => Ed.hooks.modeLine(b)?.join(' ') ?? '';
  await until(() => status().includes('tier-default'), 'session model');
  assert.match(status(), /plain/);
  assert.equal(b.text, '');
  await keys('# # SPC C o n t e x t RET M a r a RET RET T e s t ESC');
  Ed.readMini = async (prompt: string) => { assert.equal(prompt, 'Microagent: '); return 'Send'; };
  try {
    await keys('SPC g l');
    await until(() => b.text.endsWith('Test\n\nHello'), 'menu reply');
    await replied();
    assert.match(messages(), /Sending to anthropic · tier-default/);
    const sent = JSON.stringify(lastModelMessages);
    assert.deepEqual((lastModelMessages as any[]).map(m => m.role), ['user']);
    assert.match(sent, /## Context\\nMara\\n\\nTest/, 'a heading he wrote is text');
    assert.doesNotMatch(sent, /tier-default|plain/);
    assert.match(status(), /9 in · 2 out/);
    assert.doesNotMatch(b.text, /9 in|tier-default/);
  } finally { Ed.readMini = read; }
  await keys('SPC g a');
  assert.equal(E.current, b);
  assert.match(b.text, /Mara[\s\S]*Hello$/);
  await keys('RET RET M o r e C-c RET');
  await until(() => b.text.endsWith('More\n\nHello'), 'continue');
  await replied();
  assert.match(JSON.stringify(lastModelMessages), /Mara[\s\S]*Test[\s\S]*assistant[\s\S]*Hello[\s\S]*More/);
  await keys('ESC');
  Ed.feedKey('<cmd:microagent-preset-select>');
  await until(() => E.mini?.prompt?.startsWith('Preset:'), 'preset picker');
  await keys('l i n e - e d i t RET');
  await until(() => status().includes('line-edit'), 'updated session preset');
  Ed.feedKey('<cmd:microagent-preset-select>');
  await until(() => E.mini?.prompt?.startsWith('Preset:'), 'reset preset');
  await keys('p l a i n RET');
  await until(() => status().includes('plain'), 'reset session preset');
});

test('Visual Send in an ordinary text buffer keeps the surrounding prose local and the mode intact', async () => {
  const b = Ed.getBufferCreate('*Draft*');
  b.mode = 'text-mode';
  b.text = 'Private Chosen After';
  Ed.setWindowBuffer(b); E.current = b; b.pt = 8;
  await keys('v 5 l SPC g j');
  await until(() => b.text.includes('Hello'), 'inline reply at the end of the selection');
  assert.equal(b.text, 'Private Chosen\n\nHello After');
  assert.equal(b.mode, 'text-mode');
  assert.equal(E.current, b);
  assert.match(JSON.stringify(lastModelMessages), /Chosen/);
  assert.doesNotMatch(JSON.stringify(lastModelMessages), /Private|After/);
  await keys('ESC');
});

test('the leader sends at point in ordinary Markdown', async () => {
  const md = await visit(note('plain.md', 'Say hello.'));
  await keys('SPC g j');
  await until(() => md.text.includes('Hello'), 'the answer after SPC g j');
  assert.match(JSON.stringify(lastModelMessages), /Say hello\./);
});

test('a served Markdown frame sends a marked prompt and writes the reply in markers', async () => {
  const b = await visit(note('scene.md', 'Private scene\n\n<!-- ai:user -->\nSuggest a title\n<!-- ai:end -->\n'));
  await Ed.callInteractively(L.intern('ai-chat'));
  await until(() => b.text.includes('<!-- ai:assistant -->\nHello\n<!-- ai:end -->'), 'the marked answer');
  assert.match(JSON.stringify(lastModelMessages), /Suggest a title/);
  assert.doesNotMatch(JSON.stringify(lastModelMessages), /Private scene|ai:user/);
});

test('edwind imports config into the Scheme registry and sends the registered replacement from an attached frame', { timeout: 8000 }, async () => {
  const c = new EditClient(dir.cfg.socket);
  await c.connect();
  assert.equal((await c.hello()).t, 'welcome');
  try {
    const existing = await c.form(`(let ((info (ai-backend-info (ai-backend-ref 'anthropic))))
      (list (assq-ref info 'adapter) (assq-ref info 'endpoint) (assq-ref info 'model)))`);
    assert.equal(existing.value, `(anthropic "${origin}/v1/messages" "tier-default")`);
    const before = requests;
    const replaced = await c.form(`(begin
      (ai-register-backend! (ai-backend "anthropic" 'anthropic "${origin}/replacement" "fixture" #f '()))
      (ai-backends))`);
    assert.equal(replaced.value, '("anthropic")');
    assert.equal(requests, before);

    const b = await visit(note('roam/chats/registered.md', '# Ask\n\nUse the registered backend.\n'));
    const drawn = Promise.withResolvers<void>();
    const frame = Ed.makeFrame(null, { buffer: b, backend: {
      size: () => ({ cols: 80, rows: 24 }),
      draw: (m: { lines: { text: string }[][] }) => {
        if (m.lines.some(row => row.map(s => s.text).join('').includes('Hello'))) drawn.resolve();
      },
    } });
    try {
      Ed.selectFrame(frame);
      b.pt = b.text.length;
      await keys('C-c RET');
      await drawn.promise;
      assert.equal(requests, before + 1);
      assert.deepEqual(lastRequest, { path: '/replacement', model: 'fixture' });
      assert.match(b.text, /Use the registered backend\.\n+Hello/);
    } finally { Ed.deleteFrame(frame); }
  } finally { c.close(); }
});
