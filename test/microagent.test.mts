// M-x microagent in an attached frame: the page, how its comments are shown, the line above it, and where point goes.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Msg } from './edit-client.mts';
import { startAi, until } from './ai-fixture.mts';
import type { AiFixture, Exchange } from './ai-fixture.mts';
import type { Edwin } from './headless.mts';

const INIT = `
(set! auto-mode-alist (cons '("\\\\.chat\\\\.md$" . microagent-mode) auto-mode-alist))
(ai-chat-define-marker 'note ':body 'end)
(ai-chat-define-marker 'brief
  ':read (lambda (attributes text)
           (list (list 'settings (cons 'system (string-append "Answer in " (assq-ref attributes 'words) " words."))))))
`;
let ai: AiFixture, model: Edwin;
const size = { cols: 110, rows: 30 };
const reply = (x: Exchange) => {
  const last = x.body.messages.at(-1);
  if (x.body.tools?.length && last.role === 'user') { x.text('Looking.').call('abc', 'lookup', { name: 'Mara' }).end('tools'); return; }
  x.text(`Answer ${x.body.messages.filter((m: Msg) => m.role === 'user').length}.`).end();
};
/* The rows of the screen without the empty ones at its end; the first is the line above the text. */
function screen(): string[] {
  ai.Ed.render();
  const w = model.windows.find((w: Edwin) => w.selected);
  const rows = model.lines.slice(w.y - 1, w.y + w.h - 1).map((line: Edwin) => line.map((s: Edwin) => s.text).join('').trimEnd());
  while (rows.length > 1 && !rows.at(-1)) rows.pop();
  return rows;
}
const header = () => screen()[0].trim().split(/ {3,}/);
const text = () => ai.E.current.text as string;
const ready = () => until(() => !ai.L.truthy(ai.frame("(memq (ai-chat-state) '(waiting writing tool))")), 'the end of the request');
async function keys(...all: string[]) { for (const key of all) ai.Ed.feedKey(key); await ai.Ed.whenIdle(); }
async function command(name: string) { ai.frame(`(call-interactively '${name})`); await ai.Ed.whenIdle(); }
async function send() { await command('ai-chat'); await ready(); }
const type = (what: string) => ai.frame(`(insert ${JSON.stringify(what)})`);
const sent = () => ai.provider.requests.at(-1)!.body.messages.map((m: Msg) => m.content);
async function page() { ai.frame('(microagent #t)'); await ai.Ed.whenIdle(); return ai.E.current; }

before(async () => {
  ai = await startAi({ init: INIT });
  ai.provider.reply = reply;
  await ai.owner(`(begin (set! ai-chat-backend "Local")
    (ai-make-tool 'lookup :description "Story fact" :args '((name . string)) :tier 'read :run (lambda (name) "blue dish")) #t)`);
  const frame = ai.Ed.makeFrame(null, { backend: { size: () => size, draw: (m: Edwin) => { model = m; }, bell() {}, repaint() {} } });
  ai.Ed.selectFrame(frame);
  ai.frame('(begin (set! display-line-numbers #f) (set! ai-chat-system #f))');
});
after(() => ai?.stop());

test('M-x microagent opens an empty page, comes back to it, and with C-u opens another', async () => {
  await command('microagent');
  const first = ai.E.current;
  assert.deepEqual([first.name, first.mode, first.text, first.modified], ['*Microagent*', 'microagent-mode', '', false]);
  assert.equal(ai.frame('evil-state').name, 'insert');
  await until(() => header()[0] === 'Local / local-model', 'the provider and the model');
  assert.deepEqual(screen(), [' Local / local-model   Ready']);
  const second = await page();
  assert.deepEqual([second.name, second.mode, second.text], ['*Microagent*<2>', 'microagent-mode', '']);
  ai.frame('(switch-to-buffer "*scratch*")');
  await command('microagent');
  assert.equal(ai.E.current, second, 'the page used last');
  ai.frame('(switch-to-buffer "*Microagent*")');
  ai.frame('(switch-to-buffer "*scratch*")');
  await command('microagent');
  assert.equal(ai.E.current, first);
  await keys('ESC', '1', 'SPC', 'g', 'a');
  assert.equal(ai.E.current.name, '*Microagent*<3>', 'a number is the prefix argument where C-u scrolls');
});

test('typing and sending makes a page that reads as Markdown and is the whole conversation', async () => {
  await page();
  await keys(...'Hi', 'SPC', ...'there');
  await send();
  const one = '<!-- ai:user -->\nHi there\n<!-- ai:end -->\n<!-- ai:assistant -->\nAnswer 1.\n<!-- ai:end -->\n';
  assert.equal(text(), one + '\n');
  assert.equal(ai.E.current.pt, one.length, 'point is on a fresh line');
  assert.deepEqual(screen(), [' Local / local-model   Ready   Sent: 9 tokens   Received: 2 tokens',
    'user', 'Hi there', '', 'assistant', 'Answer 1.']);
  assert.equal(ai.E.echo, '', 'the bottom line does not say that it still asks');
  await keys(...'More');
  await send();
  assert.equal(text(), one + '<!-- ai:user -->\nMore\n<!-- ai:end -->\n<!-- ai:assistant -->\nAnswer 2.\n<!-- ai:end -->\n\n');
  assert.deepEqual(sent(), ['Hi there', 'Answer 1.', 'More']);
  ai.frame('(goto-char 1)');
  assert.deepEqual(screen().slice(1, 4), ['<!-- ai:user -->', 'Hi there', '']);
  ai.frame('(forward-line 2)');
  assert.deepEqual(screen().slice(1, 4), ['user', 'Hi there', '<!-- ai:end -->']);
  await command('undo');
  assert.equal(text(), one + 'More\n', 'one undo takes back the answer and all that came with it');
});

test('what you type at the end of the page is your next turn, however you get there', async () => {
  for (const way of [['i'], ['A'], ['G', 'A'], ['G', 'o'], ['G', 'i'], ['g', 'g', 'G', 'A'], ['k', 'k', 'G', 'A']]) {
    await page();
    await keys(...'Hi');
    await send();
    await keys('ESC');
    assert.equal(ai.frame('(buffer-substring (line-beginning-position) (line-end-position))'), '', 'the cursor is on the empty line');
    assert.deepEqual(screen().slice(1), ['user', 'Hi', '', 'assistant', 'Answer 1.']);
    await keys(...way, ...'More');
    await send();
    assert.deepEqual(sent(), ['Hi', 'Answer 1.', 'More'], way.join(' '));
    assert.equal(ai.E.echo, '', 'no comment is in doubt');
  }
  // A page whose last empty line is gone.
  await page();
  await keys(...'Hi');
  await send();
  ai.frame('(delete-region (- (point-max) 2) (point-max))');
  await keys('ESC', 'G', 'A', ...'More', 'RET', ...'please');
  await send();
  assert.deepEqual(sent(), ['Hi', 'Answer 1.', 'More\nplease']);
  assert.ok(text().includes('<!-- ai:end -->\n<!-- ai:user -->\nMore\nplease\n<!-- ai:end -->\n'));
});

test('point stays where you put it while the answer comes, and moves in every window that you left alone', async () => {
  const b = await page();
  type('Slow');
  let exchange: Exchange;
  ai.provider.reply = x => { exchange = x; x.text('One'); };
  try {
    await command('ai-chat');
    await until(() => text().includes('One'), 'the first word');
    assert.deepEqual(header().slice(0, 2), ['Local / local-model', 'Writing']);
    ai.frame('(goto-char 3)');
    exchange!.text(' two').end();
    await ready();
    assert.equal(b.pt, 2);
    assert.ok(text().endsWith('One two\n<!-- ai:end -->\n\n'), 'the empty line is there all the same');

    await command('microagent'); type('Again');
    await command('ai-chat');
    await until(() => text().split('One').length === 3, 'the second answer');
    ai.frame('(begin (split-window-below) (other-window 1) (switch-to-buffer "*scratch*"))');
    exchange!.end();
    await until(() => text() !== undefined && !ai.L.truthy(ai.frame(`(with-current-buffer ${JSON.stringify(b.name)} (memq (ai-chat-state) '(waiting writing tool)))`)), 'the end');
    const other = ai.Ed.windowList().find((w: Edwin) => w.buffer === b);
    assert.equal(other.pt, b.text.length - 1, 'also in a window that is not selected');
    assert.ok(b.text.endsWith('<!-- ai:end -->\n\n'));
    ai.frame('(delete-other-windows)');
    assert.deepEqual(ai.provider.requests.at(-1)!.body.messages.map((m: Msg) => m.content), ['Slow', 'One two', 'Again']);
  } finally { ai.provider.reply = reply; }
});

test('an answer that is stopped keeps what came, and the page goes on from there', async () => {
  await page();
  type('Long');
  ai.provider.reply = x => { x.text('Half'); };
  try {
    await command('ai-chat');
    await until(() => text().includes('Half'), 'the first word');
    await command('ai-chat-abort');
    await ready();
  } finally { ai.provider.reply = reply; }
  assert.equal(text(), '<!-- ai:user -->\nLong\n<!-- ai:end -->\n<!-- ai:assistant -->\nHalf\n<!-- ai:end -->\n\n');
  assert.deepEqual([header()[1], ai.E.current.pt], ['Ready', text().length - 1]);
  type('On');
  await send();
  assert.deepEqual(sent(), ['Long', 'Half', 'On']);
});

test('an answer in the middle of the page leaves an empty line for the next turn', async () => {
  await page();
  type('First\n\nLater');
  ai.frame('(goto-char 6)');
  await send();
  assert.equal(text(), '<!-- ai:user -->\nFirst\n<!-- ai:end -->\n<!-- ai:assistant -->\nAnswer 1.\n<!-- ai:end -->\n\nLater');
  assert.equal(ai.E.current.pt, text().indexOf('\nLater'));
});

test('a tool leaves its call and its result on the page, and they are sent on', async () => {
  await page();
  ai.frame("(setq-local ai-chat-tools '(lookup))");
  assert.deepEqual(header().slice(0, 3), ['Local / local-model', 'Ready', 'Tools: 1']);
  type('Which dish?');
  await send();
  assert.deepEqual(screen().slice(1), ['user', 'Which dish?', '', 'assistant', 'Looking.', '',
    'used lookup', '```json', '{"name":"Mara"}', '```', '',
    'result', '```', 'blue dish', '```', '', '', 'Answer 1.']);
  type('Sure?');
  ai.frame('(setq-local ai-chat-use-tools #f)');
  assert.deepEqual(header().slice(2), ['Sent: 18 tokens', 'Received: 4 tokens'], 'the tokens of both rounds, and no tools now');
  await send();
  assert.deepEqual(ai.provider.requests.at(-1)!.body.messages.map((m: Msg) => m.role), ['user', 'assistant', 'tool', 'assistant', 'user']);
});

test('a tool that there is not is not one that you refused', async () => {
  await page();
  ai.frame("(setq-local ai-chat-tools '(lookup))");
  ai.provider.reply = x => { if (x.body.messages.at(-1).role === 'user') x.call('abc', 'look_up', {}).end('tools'); else x.text('Well.').end(); };
  try { type('Which dish?'); await send(); } finally { ai.provider.reply = reply; }
  assert.deepEqual(screen().slice(1), ['user', 'Which dish?', '', 'used look_up', '```json', '{}', '```', '',
    'result error', '```', 'There is no tool named look_up', '```', '', 'assistant', 'Well.']);
});

test('a saved page is the same conversation in another file, and is shown the same in microagent-mode', async () => {
  const b = await page(), buffers = ai.E.buffers.length;
  type('Remember this');
  await send();
  ai.frame('(setq-local ai-chat-temperature 0.25)');
  const file = path.join(ai.dir.dirs.notes, 'talk.md'), before = screen();
  ai.frame(`(write-file ${JSON.stringify(file)})`);
  await until(() => b.shared && !b.modified, 'the file');
  await ai.Ed.whenIdle();
  assert.equal(fs.readFileSync(file, 'utf8'), b.text);
  assert.deepEqual([ai.E.current === b, b.file, b.mode, ai.E.buffers.length], [true, file, 'microagent-mode', buffers], 'saving changes only the file');
  assert.deepEqual(screen(), before);
  type('Still?');
  await send();
  assert.deepEqual(sent(), ['Remember this', 'Answer 1.', 'Still?']);
  assert.deepEqual([ai.provider.requests.at(-1)!.body.model, ai.provider.requests.at(-1)!.body.temperature], ['local-model', 0.25]);
  await command('undo');
  await command('undo');
  ai.frame('(ai-chat-set-setting! \'temperature #f \'buffer)');
  await command('save-buffer');
  await until(() => !b.modified, 'the second save');
  assert.deepEqual([b.mode, fs.readFileSync(file, 'utf8')], ['microagent-mode', b.text]);
  ai.frame('(switch-to-buffer "*scratch*")');
  await command('microagent');
  assert.equal(ai.E.current, b);

  fs.copyFileSync(file, path.join(ai.dir.dirs.notes, 'copy.md'));
  await ai.Ed.visit('copy.md');
  await ai.Ed.whenIdle();
  assert.deepEqual([ai.E.current.mode, text()], ['markdown-mode', b.text]);
  const copy = ai.E.current;
  await command('microagent');
  assert.deepEqual([ai.E.current === copy, copy.mode, text()], [true, 'microagent-mode', b.text], 'the file you are in is the page');
  assert.deepEqual(screen().slice(1), ['user', 'Remember this', '', 'assistant', 'Answer 1.']);
  type('And now?');
  await send();
  assert.deepEqual(sent(), ['Remember this', 'Answer 1.', 'And now?']);
  fs.writeFileSync(path.join(ai.dir.dirs.notes, 'prose.md'), 'No turns\n<!-- ai:note -->\nhere\n<!-- ai:end -->\n');
  await ai.Ed.visit('prose.md');
  await ai.Ed.whenIdle();
  await command('microagent');
  assert.equal(ai.E.current, copy, 'from other Markdown to the page used last');
});

test('auto-mode-alist in init.scm can open files in microagent-mode', async () => {
  fs.writeFileSync(path.join(ai.dir.dirs.notes, 'plan.chat.md'), '<!-- ai:user -->\nHello\n<!-- ai:end -->\n\n');
  await ai.Ed.visit('plan.chat.md');
  await ai.Ed.whenIdle();
  await command('end-of-buffer');
  assert.deepEqual(screen(), [' Local / local-model   Ready', 'user', 'Hello']);
});

test('a separator of your own stands on lines of its own between the turns', async () => {
  for (const [separator, between] of [['\n---\n', '\n---\n'], ['\n\n---\n\n', '\n---\n\n'], ['\n', '\n'], [' ', ' \n']]) {
    await page();
    ai.frame(`(setq-local ai-chat-response-separator ${JSON.stringify(separator)})`);
    type('Hi');
    await send();
    const one = `<!-- ai:user -->\nHi\n<!-- ai:end -->${between}<!-- ai:assistant -->\nAnswer 1.\n<!-- ai:end -->\n`;
    assert.equal(text(), one + '\n');
    type('More');
    await send();
    assert.equal(text(), one + `<!-- ai:user -->\nMore\n<!-- ai:end -->${between}<!-- ai:assistant -->\nAnswer 2.\n<!-- ai:end -->\n\n`);
    assert.deepEqual(sent(), ['Hi', 'Answer 1.', 'More']);
  }
});

test('a comment that means nothing to Edwin stays as you typed it, and a broken one is text with a warning', async () => {
  await page();
  const own = '<!-- ai:scene -->\nMara waits.\n<!-- two\nlines -->\n<!-- later -->\nGo on';
  type(own);
  await send();
  assert.deepEqual(sent(), [own]);
  assert.equal(text().split('\n<!-- ai:end -->')[0], '<!-- ai:user -->\n' + own);
  assert.equal(ai.E.echo, '');
  const wrong = '<!-- ai:brief words=ten -->\n<!-- open\nStill sent';
  type(wrong);
  assert.deepEqual(screen().slice(-3), wrong.split('\n'));
  await send();
  assert.deepEqual(sent(), [own, 'Answer 1.', wrong]);
  assert.match(ai.E.echo, /Line 12: this comment is not written as Edwin reads it, so it counts as text$/, 'the bottom line still says so after the answer');
  assert.ok(text().includes('\n\\<!-- ai:brief words=ten -->\n\\<!-- open\nStill sent\n<!-- ai:end -->'), 'what could end or hold a turn is marked as text');
});

test('comments of your own from init.scm are shown short and mean what they say', async () => {
  await page();
  type('<!-- ai:note -->\nMy own reminder\n<!-- ai:end -->\n<!-- ai:brief words="ten" -->\nWhy?');
  assert.deepEqual(screen().slice(1), ['note', 'My own reminder', '', 'brief words="ten"', 'Why?']);
  ai.frame('(begin (goto-char 1) (forward-line 3))');
  assert.equal(screen()[4], '<!-- ai:brief words="ten" -->');
  ai.frame('(goto-char (point-max))');
  await send();
  assert.deepEqual(sent(), ['Answer in ten words.', 'Why?']);
});

test('the line above says what the next turn is sent with, comments on the page included', async () => {
  await ai.owner(`(ai-make-backend "Other" 'openai-chat :url "${ai.provider.origin}/openai" :models '("small" "large"))`);
  ai.frame(`(begin (ai-chat-make-preset 'careful :backend "Other" :model "large" :system "Slowly")
    (set! ai-chat-context (list (get-buffer "*scratch*"))))`);
  try {
    await page();
    assert.deepEqual(header(), ['Local / local-model', 'Ready', 'Context: 1']);
    ai.frame("(ai-chat-apply-preset 'careful 'buffer)");
    assert.deepEqual(header(), ['Other / large', 'Ready', 'Preset: careful', 'Context: 1']);
    ai.frame(`(ai-chat-set-setting! 'system "Fast" 'buffer)`);
    assert.equal(header()[2], 'Preset: careful, but not its instructions');
    ai.frame("(begin (ai-chat-unset-setting! 'system 'buffer) (ai-chat-remove-preset 'buffer))");
    assert.equal(header()[0], 'Local / local-model');
    await keys(...'Hm.', 'RET', ...'<!--', 'SPC', ...'ai:preset', 'SPC', ...'name="careful"', 'SPC', ...'-->', 'RET', ...'Go');
    await until(() => header()[0] === 'Other / large', 'the preset of the comment');
    await send();
    assert.deepEqual(ai.provider.requests.at(-1)!.body.model, 'large');
    ai.frame('(goto-char 1)'); await keys('<right>');
    await until(() => header()[0] === 'Local / local-model', 'point before the comment');
  } finally { ai.frame("(set! ai-chat-context '())"); }
});

test('after edwind was away the line knows its models again', async () => {
  await page();
  assert.equal(header()[0], 'Local / local-model');
  ai.drop();
  await until(() => ai.sync.state !== 'online', 'the lost connection');
  assert.equal(header()[0], 'Local / local-model');
  await ai.owner('(set! ai-chat-backend "Other")');
  await until(() => ai.sync.state === 'online', 'the connection to come back');
  await until(() => header()[0] === 'Other / small', 'the default of edwind');
  ai.frame('(set! ai-chat-backend #f)');
  await ai.owner('((lambda () (set! ai-chat-backend "Local")))');
  await until(() => header()[0] === 'Local / local-model', 'the default of edwind, which another window changed');
  await ai.owner('((lambda () (set! ai-chat-backend "gone")))');
  await until(() => header()[0] === 'No model chosen: C-c a, then m', 'no default');
  await ai.owner('((lambda () (set! ai-chat-backend "Local")))');
  await until(() => header()[0] === 'Local / local-model', 'the default again');
});

test('its parts are a list: a change is on the screen the next time it is drawn', async () => {
  await page();
  const screenRows = ai.frame('ai-chat-screen');
  try {
    ai.frame(`(set! ai-chat-screen
      '((header microagent-words "~a words") (header microagent-state (ready . "Your turn") (waiting . "Thinking"))))
      (define (microagent-words settings) (length (string-split (string-trim (buffer-string)) " ")))`);
    ai.frame('(define (microagent-words settings) (length (string-split (string-trim (buffer-string)) " ")))');
    type('one two three');
    assert.deepEqual(header(), ['3 words', 'Your turn']);
    ai.frame('(define (microagent-words settings) (car 5))');
    assert.match(screen()[0], /^ header-line-format: /);
  } finally { ai.L.set('ai-chat-screen', screenRows); }
});

test('a request that fails says so there, and the page keeps the turn as it was typed', async () => {
  await page();
  type('Fail');
  ai.provider.reply = x => x.answer(400);
  try {
    await send();
    assert.equal(header()[1], 'Error');
    assert.equal(text(), 'Fail');
    assert.equal(ai.E.current.pt, 4);
  } finally { ai.provider.reply = reply; }
});

test('without the entry in ai-chat-post-response-functions point stays; functions for all buffers run on a page too', async () => {
  ai.frame(`(add-hook! 'microagent-mode-hook
    (lambda () (remove-hook! 'ai-chat-post-response-functions 'microagent-next-turn)))`);
  await page();
  ai.frame(`(begin (define ends '())
    (with-current-buffer "*scratch*" (add-hook! 'ai-chat-post-response-functions 'note-end)))`);
  ai.frame('(define (note-end start end) (set! ends (cons (buffer-substring start end) ends)))');
  try {
    type('Stay');
    await send();
    assert.equal(ai.E.current.pt, text().indexOf('Stay') + 4);
    assert.match(ai.L.arr(ai.frame('ends'))[0], /Answer 1\./);
  } finally { ai.frame("(begin (set-default 'ai-chat-post-response-functions '()) (set! microagent-mode-hook '()))"); }
});
