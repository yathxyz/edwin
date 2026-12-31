// The guide, docs/ai-chat.md, as its reader uses it: what each piece of init.scm in it does. Run with a heading of the guide, this
// tries the piece under it alone, in an editor of its own (Edwin loads once in a process).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EDWIN } from './edit-client.mts';
import type { Msg } from './edit-client.mts';
import { accountToken, startAi, until } from './ai-fixture.mts';
import type { AiFixture } from './ai-fixture.mts';
import type { Edwin } from './headless.mts';

export const read = (file: string) => fs.readFileSync(path.join(EDWIN, file), 'utf8');
export const guide = read('docs/ai-chat.md');
export const pages = ['ai-requests', 'ai-backends', 'ai-tools', 'ai-completion'].map(name => read(`docs/${name}.md`));
export const schemeIn = (text: string) => [...text.matchAll(/^```scheme\n([^]*?)^```$/gm)].map(m => m[1]);
/* The pieces of the guide by the heading they stand under. */
export const pieces = new Map(guide.split(/^### /m).slice(1).map(part => [part.slice(0, part.indexOf('\n')), schemeIn(part)]));
/* PIECE with the provider of the tests at the one address that the guide makes up. */
export const init = (...parts: string[]) => (origin: string) => parts.join('\n').replaceAll('http://127.0.0.1:8080/v1', `${origin}/openai`);

const accounts = { 'openai-codex': { type: 'oauth', access: accountToken('one'), refresh: 'one-refresh', expires: Date.now() + 1e8 } };

/* An editor with SOURCE as its init.scm, and what a reader does in it. */
export class Reader {
  readonly ai: AiFixture;
  private screen: string[] = [];
  private constructor(ai: AiFixture) { this.ai = ai; }
  static async open(source: (origin: string) => string, models?: Msg) {
    const reader = new Reader(await startAi({ init: source, accounts, ...models && { config: { models } } }));
    try { await reader.begin(); } catch (e) { await reader.ai.stop(); throw e; }
    return reader;
  }
  private async begin() {
    const { ai } = this;
    ai.provider.reply = x => { x.text('It is “here”.').end(); };
    ai.Ed.selectFrame(ai.Ed.makeFrame(null, { backend: { size: () => ({ cols: 100, rows: 30 }), bell() {}, repaint() {},
      draw: (m: Edwin) => { this.screen = m.lines.map((line: { text: string }[]) => line.map(part => part.text).join('').trimEnd()); } } }));
    assert.doesNotMatch(ai.child.logs, /init_error/);
    assert.doesNotMatch(ai.frame('(with-current-buffer "*Messages*" (buffer-string))'), /init\.scm/);
    const backend = () => ai.frame("(default-value 'ai-chat-backend)");
    if (backend() === 'Home') return;
    await ai.owner('(setq-default ai-chat-backend "Local")');
    await until(() => backend() === 'Local', 'the provider');
  }
  type(...keys: string[]) {
    for (const key of keys)
      for (const k of /^(C-|SPC|RET|ESC)/.test(key) ? key.split(' ') : [...key].map(c => c === ' ' ? 'SPC' : c)) this.ai.Ed.feedKey(k);
  }
  async shows(what: RegExp) { await until(() => { this.ai.Ed.render(); return what.test(this.screen.join('\n')); }, `${what} on the screen:\n${this.screen.join('\n')}`); }
  /* A new buffer in MODE with TEXT, point at its end. */
  buffer(text: string, mode = 'text-mode') {
    this.ai.frame(`(begin (switch-to-buffer (generate-new-buffer-name "piece")) (${mode}) (insert ${JSON.stringify(text)}))`);
  }
  text(): string { return this.ai.E.current.text; }
  /* Do WHAT, which asks the provider, and give what it got when the answer is there. */
  async asks(what: () => void) {
    const before = this.ai.provider.requests.length;
    what();
    await until(() => this.ai.provider.requests.length > before, 'the request').catch(e => { throw new Error(`${e.message}: ${this.ai.E.echo}`); });
    await until(() => this.ai.frame('(ai-chat-state)').name === 'ready', 'the end of the answer');
    await this.ai.Ed.whenIdle();
    return this.sent();
  }
  send() { return this.asks(() => this.type('C-c i')); }
  /* What the provider got last: the model, the instructions, the other messages, and the body itself. */
  sent() {
    const body: Msg = this.ai.provider.requests.at(-1)!.body;
    const [system, ...messages] = body.instructions ? [body.instructions, ...body.input.flatMap((m: Msg) => m.content?.[0].text ?? [])] : body.messages.map((m: Msg) => m.content);
    return { model: body.model, system, messages, body };
  }
}

/* What each piece does. Every piece of the guide has an entry here. */
export const effects: Record<string, (r: Reader) => Promise<void>> = {
  async 'A model for one mode'(r) {
    r.buffer('Ask', 'markdown-mode');
    const { model, system } = await r.send();
    assert.equal(model, 'gpt-6.1-sol');
    assert.match(system, /^You are an editor of prose/);
    r.buffer('Ask');
    assert.notEqual((await r.send()).model, 'gpt-6.1-sol');
  },
  async 'A provider of your own'(r) {
    r.buffer('Ask');
    assert.equal((await r.send()).model, 'small');
    assert.equal(r.ai.frame('(assq-ref (ai-chat-info) (quote backend))'), 'Home');
  },
  async 'A preset'(r) {
    r.buffer('Ask');
    r.type('C-c a'); await r.shows(/s sends, q closes/);
    r.type('=', '='); await r.shows(/Where a change counts +this buffer/);
    r.type('p'); await until(() => r.ai.E.mini?.prompt === 'Preset: ', 'the question');
    r.type('story', 'RET'); await r.shows(/Preset +story \(this buffer\)/);
    const { system, body } = await r.asks(() => r.type('s'));
    assert.equal(body.temperature, 1);
    assert.match(system, /^You are an editor of prose/);
    r.ai.frame("(set! ai-chat-menu-scope 'global)");
    r.buffer('Ask');
    r.ai.frame("(ai-chat-apply-preset 'story 'buffer)");
    assert.equal((await r.send()).body.temperature, 1);
  },
  async 'Instructions'(r) {
    r.buffer('Ask');
    assert.match((await r.send()).system, /^You write with me\./);
    assert.deepEqual([...guide.match(/The names there are already: (.*?)\. A text/s)![1].matchAll(/`(.*?)`/g)].map(m => m[1]).sort(),
      r.ai.L.arr(r.ai.frame("(map car (remove (lambda (row) (eq? (car row) 'co-writer)) ai-chat-directives))")).map((s: Edwin) => s.name).sort());
  },
  async 'A tool'(r) {
    r.buffer('Count this');
    const answer = r.ai.provider.reply;
    r.ai.provider.reply = x => {
      if (x.body.messages.at(-1).role === 'tool') x.text('Three.').end();
      else x.call('one', 'count_words', { text: 'one two three' }).end('tools');
    };
    const { messages, body } = await r.send();
    r.ai.provider.reply = answer;
    assert.deepEqual(body.tools.map((tool: Msg) => tool.function.name), ['count_words']);
    assert.equal(messages.at(-1), '3');
    assert.match(r.text(), /Three\.$/);
  },
  async 'A hook'(r) {
    r.buffer('Ask');
    await r.send();
    assert.equal(r.text(), 'Ask\n\nIt is "here".');
  },
  async 'A command of your own'(r) {
    r.buffer('Nothing changes here');
    r.type('C-c w'); await until(() => r.ai.E.mini?.prompt === 'Word: ', 'the question');
    r.type('gloaming', 'RET');
    await until(() => /^It is .here.\.$/.test(r.ai.E.echo), 'the answer in the bottom line');
    assert.equal(r.sent().system, 'Explain the word in one short sentence.');
    assert.deepEqual(r.sent().messages, ['gloaming']);
    assert.equal(r.text(), 'Nothing changes here');
  },
  async 'A comment of your own'(r) {
    r.buffer(guide.match(/`(<!-- ai:words .*? -->)`/)![1] + '\nWhy did she leave?', 'markdown-mode');
    const { system, messages } = await r.send();
    assert.equal(system, 'Answer in at most 50 words.');
    assert.deepEqual(messages, ['Why did she leave?']);
  },
  async 'The line at the top of the page'(r) {
    r.type('ESC'); r.type('1'); r.type('SPC g a'); // a page of its own
    await r.shows(/^ .* \/ .* {3}Ready {3}/m);
    r.type('one two three');
    await r.shows(/^ .* \/ .* {3}Ready.* {3}13 characters$/m);
  },
  async 'A line in the menu'(r) {
    r.buffer('Rewrite this');
    r.ai.frame('(begin (evil-normal-state) (goto-char 1))');
    r.type('v', '$'); r.type('C-c a');
    await r.shows(/Send .* s .*\n(?:.*\n)* +r +Rewrite the selection/);
    r.type('r'); await until(() => r.ai.E.mini?.prompt === 'Rewrite how: ', 'the question of the command');
    r.type('C-g');
    await until(() => !r.ai.E.mini, 'the question to close');
  },
};

if (import.meta.main) {
  const title = process.argv[2], reader = await Reader.open(init(...pieces.get(title)!));
  try { await effects[title](reader); } finally { await reader.ai.stop(); }
}
