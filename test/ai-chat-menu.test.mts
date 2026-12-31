// The menu of ai-chat (scm/ai-chat-menu.scm) by its keys, on the screen of an attached 80x24 frame. What it shows is what a request takes.
import { after, afterEach, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startAi } from './ai-fixture.mts';
import type { AiFixture } from './ai-fixture.mts';
import type { Msg } from './edit-client.mts';
import type { Edwin } from './headless.mts';

let ai: AiFixture, screen: string[] = [];
const sent = () => ai.provider.requests.at(-1)!.body;
const turns = () => sent().messages.map((m: Msg) => [m.role, m.content]);
const write = (source: string): string => ai.L.S.write(ai.frame(source));
/* What the line of the menu with WORDS shows beside them, or undefined. */
function beside(words: string) {
  const line = screen.map(line => /^.{9}\S+ +(\S.*)$/.exec(line)?.[1]).find(line => line?.startsWith(words + '  ') || line === words);
  return line?.slice(words.length).trim();
}
/* Wait for WHAT to give EXPECTED, and fail with what it gives instead. */
async function gives(what: () => unknown, expected: unknown, why?: string) {
  for (const end = Date.now() + 8000; Date.now() < end && !Object.is(what(), expected);) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(what(), expected, why ?? screen.join('\n'));
}
const shows = (words: string, expected: string | undefined) => gives(() => beside(words), expected);
const says = (expected: string) => gives(() => screen.at(-1), expected);
const asks = (prompt: string) => gives(() => ai.E.mini?.prompt, prompt);
/* Press each key of KEYS, the letters of a word one by one. */
function press(keys: string) {
  for (const word of keys.split(' ')) for (const k of /^(C-.|RET|SPC|ESC|DEL|TAB)$/.test(word) ? [word] : [...word]) ai.Ed.feedKey(k);
}
async function menu(keys = 'SPC g l') { press(keys); await says('s sends, q closes'); }
async function closed() { await gives(() => ai.E.buffers.some((b: Edwin) => b.name.startsWith(' *AI chat menu')), false, 'the menu is closed'); await ai.Ed.whenIdle(); }
async function close(key = 'q') { press(key); await closed(); }
/* s in the menu, up to the end of the answer. */
async function send() {
  const count = ai.provider.requests.length;
  await close('s');
  await gives(() => write('(ai-chat-state)'), 'ready', 'the answer is there');
  assert.equal(ai.provider.requests.length, count + 1);
}
/* Type FORM at M-:, which in an attached window is evaluated in edwind. */
async function evaluate(form: string) {
  ai.Ed.feedKey('M-:'); await asks('Eval: ');
  for (const c of form) ai.Ed.feedKey(c === ' ' ? 'SPC' : c);
  ai.Ed.feedKey('RET');
  await ai.Ed.whenIdle();
}
let n = 0;
async function show(text: string, mode = 'text-mode'): Promise<Edwin> {
  const b = ai.Ed.getBufferCreate(`b${++n}`);
  b.text = text; ai.Ed.setWindowBuffer(b); ai.E.current = b; b.pt = text.length;
  ai.frame(`(set-major-mode! '${mode} (current-buffer))`);
  await ai.Ed.whenIdle();
  return b;
}
/* Everything as at the start. */
const plain = `(begin (set! ai-chat-menu-scope 'global)
  (for-each (lambda (row) (ai-chat-set-setting! (car row) (cdr row) 'global))
    '((preset . #f) (backend . #f) (model . #f) (system . #f) (temperature . #f) (max-tokens . #f) (effort . #f) (num-messages . #f)
      (tools . ()) (use-tools . #t) (confirm-tools . auto) (context . ()) (use-context . system))))`;

before(async () => {
  ai = await startAi({ init: `
    (ai-chat-make-preset 'prose :description "For stories" :temperature 1 :system "Write well")
    (set! ai-chat-screen (append ai-chat-screen '((menu "Tools" "v" "Write while it comes" stream stream (#t . "yes") (#f . "no")))))` });
  ai.provider.reply = x => { x.text('A reply.').end(); };
  await ai.owner(`(begin (set! ai-chat-backend "Local")
    (ai-make-backend "Other" 'openai-chat :url "${ai.provider.origin}/openai" :models '("other-one" "other-two"))
    (ai-make-tool 'lookup :description "Story fact" :args '((name . string)) :tier 'read :run (lambda (name) "blue dish")) #t)`);
  ai.Ed.selectFrame(ai.Ed.makeFrame(null, { backend: { size: () => ({ cols: 80, rows: 24 }),
    draw(m: Edwin) { screen = m.lines.map((line: { text: string }[]) => line.map(part => part.text).join('').trimEnd()); } } }));
});
afterEach(async () => { if (ai.E.mini) press('C-g'); await new Promise(resolve => setTimeout(resolve, 20)); if (ai.E.prompt) press('C-g'); await ai.Ed.whenIdle(); });
after(() => ai?.stop());

test('select, choose a model and send: only the selection goes, to that model', async () => {
  ai.frame(plain);
  const b = await show('One two three');
  press('0 w v e'); await menu();
  await shows('Send', 'the selected text');
  await shows('Model', 'Local / local-model');
  press('m'); await asks('Model: ');
  press('other-two RET');
  await shows('Model', 'Other / other-two');
  await shows('Send', 'the selected text');
  await send();
  assert.equal(sent().model, 'other-two');
  assert.deepEqual(turns(), [['user', 'two']]);
  assert.equal(b.text, 'One two\n\nA reply. three');
  assert.equal(write('(map (lambda (name) (ai-chat-setting name)) (list (quote backend) (quote model)))'), '("Other" "other-two")');
});

test('each line has its key and the value that counts, and all of them are on a screen of 80x24', async () => {
  ai.frame(plain);
  await show('');
  await menu();
  await shows('Send', 'nothing yet: type or select some text');
  assert.deepEqual(screen.slice(-22, -2), [
    'Send     s  Send                      nothing yet: type or select some text',
    '         y  Answer yes or no          nothing waits for you',
    '         k  Stop the answer           no answer is being written',
    'Model    m  Model                     Local / local-model',
    '         i  Sign in to a provider',
    "         t  Temperature               the model's own",
    '         l  Most tokens in an answer  no limit',
    "         e  Reasoning effort          the model's own",
    '         p  Preset                    none',
    'Context  d  Instructions              none',
    '         a  Add selection or buffer   nothing is sent along',
    '         f  Add a file',
    '         x  Remove one',
    '         w  Where the context goes    with the instructions',
    '         n  How many turns are sent   all',
    'Tools    u  Use tools                 yes',
    '         o  Which tools               none',
    '         c  Ask before a tool runs    if it writes or runs something',
    '         v  Write while it comes      yes',
    'Scope    =  Where a change counts     everywhere']);
  await close();
});

test('a change counts for this request, this buffer or everywhere, and the request has the value shown', async () => {
  ai.frame(plain);
  const b = await show('Ask'), t = async (value: string, shown: string) => { press('t'); await asks('Temperature, from 0 to 2: '); press(value + ' RET'); await shows('Temperature', shown); };
  await menu();
  await t('0.5', '0.5');
  press('='); await shows('Where a change counts', 'this request');
  await t('0.9', '0.9 (this request)');
  press('='); await shows('Where a change counts', 'this buffer');
  await shows('Temperature', '0.9 (this request)');
  await t('0.7', '0.7 (this buffer)');
  press('= ='); await shows('Where a change counts', 'this request');
  await t('0.9', '0.9 (this request)');
  await send();
  assert.equal(sent().temperature, 0.9);
  await menu();
  await shows('Temperature', '0.7 (this buffer)');
  await send();
  assert.equal(sent().temperature, 0.7, 'the last one was for one request');
  await show('Ask');
  await menu();
  await shows('Temperature', '0.5');
  await send();
  assert.equal(sent().temperature, 0.5);
  ai.Ed.setWindowBuffer(b); ai.E.current = b; await ai.Ed.whenIdle();
  await menu();
  press('= ='); await shows('Where a change counts', 'everywhere');
  await t('0.3', '0.3');
  await send();
  assert.equal(sent().temperature, 0.3, 'what is changed for everywhere counts here too');
});

test('what is typed at M-: for this buffer counts here, is shown here and nowhere else', async () => {
  ai.frame(plain);
  const other = await show('Ask'), b = await show('Ask');
  await evaluate('(setq-local ai-chat-backend "Other")');
  await evaluate('(begin (setq-local ai-chat-model "other-two") (ai-chat-set-setting! \'temperature 0.4 \'buffer))');
  await evaluate('ai-chat-model');
  await gives(() => ai.E.echo, '"other-two"');
  assert.equal(await ai.owner('(list ai-chat-backend ai-chat-model)'), '("Local" #f)', 'edwind keeps its own');
  await menu();
  await shows('Model', 'Other / other-two (this buffer)');
  await send();
  assert.deepEqual([sent().model, sent().temperature], ['other-two', 0.4]);
  ai.Ed.setWindowBuffer(other); ai.E.current = other; await ai.Ed.whenIdle();
  await menu();
  await shows('Model', 'Local / local-model');
  await send();
  assert.equal(sent().model, 'local-model');
  // A value of a buffer in edwind is nobody's default.
  await ai.owner('(begin (setq-local ai-chat-backend "Other") (setq-local ai-chat-model "other-two"))');
  await menu();
  await shows('Model', 'Local / local-model');
  await send();
  assert.equal(sent().model, 'local-model');
  await ai.owner('(begin (kill-local-variable \'ai-chat-backend) (kill-local-variable \'ai-chat-model))');
  // One that is set for all is that of every window.
  await evaluate('(set! ai-chat-model "local-model")');
  await gives(() => write('ai-chat-model'), '"local-model"');
  assert.equal(await ai.owner('ai-chat-model'), '"local-model"');
  await evaluate('(set! ai-chat-model #f)');
  ai.Ed.setWindowBuffer(b); ai.E.current = b;
});

test('a comment or a topic that counts more is named', async () => {
  ai.frame(plain);
  await show('# Food\n<!-- ai:topic temperature="0.4" -->\nWhich dish?', 'markdown-mode');
  await menu();
  await shows('Send', 'the text of this topic up to point');
  await shows('Temperature', '0.4 (this topic)');
  await send();
  assert.equal(sent().temperature, 0.4);
  const b = await show('<!-- ai:user temperature="1.5" -->\nAsk\n<!-- ai:end -->', 'markdown-mode');
  b.pt = b.text.indexOf('Ask') + 3;
  await menu();
  await shows('Temperature', '1.5 (a comment in the text)');
  press('t'); await asks('Temperature, from 0 to 2: '); press('0.2 RET');
  await says('It is still 1.5 here (set: a comment in the text)   (s sends, q closes)');
  await send();
  assert.equal(sent().temperature, 1.5);
});

test('instructions by name and in your own words, and a preset', async () => {
  ai.frame(plain);
  await show('Ask');
  await menu();
  press('d'); await asks('Instructions, a name or your own words: ');
  press('writing RET');
  await gives(() => beside('Instructions')?.startsWith('writing: '), true);
  await send();
  assert.equal(sent().messages[0].content, ai.frame("(cdr (assq 'writing ai-chat-directives))"));
  await menu();
  press('d'); await asks('Instructions, a name or your own words: ');
  press('In SPC rhyme RET');
  await shows('Instructions', 'In rhyme');
  await send();
  assert.equal(sent().messages[0].content, 'In rhyme');
  await menu();
  press('p'); await asks('Preset: ');
  await gives(() => screen.some(line => /prose .*For stories/.test(line)), true);
  press('prose RET');
  await shows('Preset', 'prose'); await shows('Temperature', '1'); await shows('Instructions', 'Write well');
  press('p'); await asks('Preset: '); press('none RET');
  await shows('Preset', 'none'); await shows('Temperature', "the model's own"); await shows('Instructions', 'In rhyme');
  await close();
});

test('a preset counts whole when the menu chooses it, and else its line says what it does not decide', async () => {
  ai.frame(plain);
  await show('Ask');
  ai.frame(`(begin (ai-chat-set-setting! 'system "For this buffer" 'buffer) (ai-chat-apply-preset 'prose))`);
  await menu();
  await shows('Preset', 'prose, but not its instructions'); await shows('Instructions', 'For this buffer (this buffer)'); await shows('Temperature', '1');
  press('p'); await asks('Preset: '); press('prose RET');
  await shows('Preset', 'prose'); await shows('Instructions', 'Write well');
  press('t'); await asks('Temperature, from 0 to 2: '); press('0.5 RET');
  await shows('Preset', 'prose, but not its temperature');
  await send();
  assert.deepEqual([sent().messages[0].content, sent().temperature], ['Write well', 0.5]);
});

test('context and tools', async () => {
  ai.frame(plain);
  const notes = await show('The dish is blue.');
  await menu();
  press('a'); await shows('Add selection or buffer', notes.name);
  press('a'); await says(`It is there already: ${notes.name}   (s sends, q closes)`);
  await close();
  await show('Which colour?');
  await menu();
  await shows('Add selection or buffer', notes.name);
  press('w'); await shows('Where the context goes', 'with your turn');
  press('o'); await asks('Add or remove which tool: '); press('lookup RET');
  await shows('Which tools', 'lookup');
  press('c'); await shows('Ask before a tool runs', 'always');
  await send();
  assert.match(turns().at(-1)[1], /The dish is blue\.[^]*Which colour\?/);
  assert.deepEqual(sent().tools.map((tool: Msg) => tool.function.name), ['lookup']);
  await menu();
  press('u'); await shows('Use tools', 'no');
  press('w'); await shows('Where the context goes', 'nowhere');
  await send();
  assert.equal(sent().tools, undefined);
  assert.doesNotMatch(JSON.stringify(sent()), /The dish is blue/);
  await menu();
  press('x'); await asks('Remove which: '); press('all SPC of SPC them RET');
  await shows('Add selection or buffer', 'nothing is sent along');
  press('o'); await asks('Add or remove which tool: '); press('lookup RET');
  await shows('Which tools', 'none');
  await close();
});

test('C-g in a question and a wrong value keep the menu; q and C-g leave the windows, point and selection as they were', async () => {
  ai.frame(plain);
  const b = await show('One two three\n'.repeat(9));
  ai.frame('(begin (split-window-below) (other-window 1) (split-window-right) (resize-window (selected-window) 7 3))');
  b.pt = 20;
  await ai.Ed.whenIdle();
  const look = () => ai.Ed.windowList().map((w: Edwin) => w.start) + write('(list (window-geometry) (map window-point (window-list)) (selected-window) (and (region-active-p) (list (region-beginning) (region-end))))');
  press('v e'); await ai.Ed.whenIdle();
  const before = look(), history = ai.E.winHistory.length;
  for (const key of ['q', 'C-g', 'ESC']) {
    await menu();
    press('t'); await asks('Temperature, from 0 to 2: ');
    press('C-g'); await says('s sends, q closes');
    press('t'); await asks('Temperature, from 0 to 2: ');
    press('9 RET'); await says('Temperature cannot be 9   (s sends, q closes)');
    press('Z'); await says('No line has the key Z   (s sends, q closes)');
    await shows('Temperature', "the model's own");
    await close(key);
    assert.equal(look(), before, key);
  }
  assert.equal(ai.E.winHistory.length, history, 'the menu is no step of winner-undo');
  press('ESC'); ai.frame('(delete-other-windows)'); await ai.Ed.whenIdle();
});

test('part of a buffer and a file go along, and an answer can be stopped', async () => {
  ai.frame(plain);
  const file = path.join(ai.dir.root, 'colours.txt');
  fs.writeFileSync(file, 'The bowl is green.');
  await show('The dish is blue. The cup is red.');
  press('0 v t .'); await menu();
  press('a'); await gives(() => beside('Add selection or buffer')?.startsWith('b'), true);
  await shows('Send', 'the text up to point');
  await close();
  await show('Which colour?');
  await menu();
  press('f'); await asks('Add which file: ');
  press(file + ' RET');
  await says('Added: colours.txt   (s sends, q closes)');
  assert.match(beside('Add selection or buffer')!, /^b\d+, lines 1 to 1, colours\.txt$/);
  const asked = ai.provider.next();
  await close('s');
  const x = await asked, said = JSON.stringify(x.body);
  assert.match(said, /The dish is blue/); assert.match(said, /The bowl is green\./); assert.doesNotMatch(said, /The cup is red/);
  await menu();
  await shows('Stop the answer', 'the model has not answered yet');
  await close('k');
  await x.closed;
  ai.frame(plain);
});

test('C-u before Send opens the menu, and s there sends once', async () => {
  ai.frame(plain);
  await show('Ask');
  press('C-z'); await menu('C-u C-c i');
  await send();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(ai.E.prompt, null);
  assert.deepEqual(turns(), [['user', 'Ask']]);
  press('C-z'); await ai.Ed.whenIdle();
});

test('in Microagent', async () => {
  ai.frame(plain);
  press('SPC g a'); await ai.Ed.whenIdle();
  press('Hello'); await menu('C-c a');
  await shows('Send', 'the text up to point');
  press('m'); await asks('Model: '); press('other-one RET');
  await shows('Model', 'Other / other-one');
  await send();
  assert.equal(sent().model, 'other-one');
  assert.deepEqual(turns(), [['user', 'Hello']]);
  assert.match(ai.E.current.text, /A reply\./);
  press('ESC'); await ai.Ed.whenIdle();
});

test('a tool that waits for your yes says so in the menu, at Send and above the page, and y answers it', async () => {
  ai.frame(plain);
  await ai.owner(`(ai-make-tool 'keep :description "Keep a line" :args '((line . string)) :tier 'write :run (lambda (line) (string-append "kept " line)))`);
  ai.frame('(begin (microagent #t) (insert "Keep it") (setq-local ai-chat-tools (quote (keep))))');
  await ai.Ed.whenIdle();
  const above = () => screen.find(line => /Local \/ local-model/.test(line))?.trim().split(/ {3,}/)[1];
  let arrived = ai.provider.next();
  press('C-c i');
  const x = await arrived;
  arrived = ai.provider.next();
  x.call('k', 'keep', { line: 'this' }).end('tools');
  await gives(() => ai.E.echo, 'The model wants to use keep: C-c a, then y');
  press('ESC');
  await gives(above, 'Waiting for your yes: C-c a, then y');
  press('C-c i');
  await gives(() => ai.E.echo, 'The model waits for your yes here: C-c a, then y');
  const page = ai.E.current;
  await show('Elsewhere');
  await menu('C-c a');
  await shows('Answer yes or no', 'the model waits to use a tool');
  await close();
  ai.Ed.setWindowBuffer(page); ai.E.current = page; await ai.Ed.whenIdle();
  await menu('C-c a');
  await shows('Answer yes or no', 'the model waits to use a tool');
  await shows('Stop the answer', 'the model waits for your yes');
  press('y'); await asks('Run this tool? (yes, no, or all for this whole request; C-v/M-v scroll) ');
  press('yes RET');
  const y = await arrived;
  assert.equal(y.body.messages.at(-1).content, 'kept this');
  y.text('Done.').end();
  await gives(above, 'Ready');
  await menu('C-c a');
  await shows('Answer yes or no', 'nothing waits for you');
  await close();
});

test('a rewrite says when it is ready, is shown in plain words, and leaves the lines around it alone', async () => {
  ai.frame(plain);
  ai.provider.reply = x => { x.text('Shorter.\n').end(); };
  const b = await show('One long line.\nThe next line.\nLast.\n');
  const rewrite = async (selection: string) => {
    b.pt = 0; press(selection + ' SPC g r'); await asks('Rewrite how: '); press('shorter RET');
    await gives(() => ai.E.echo, 'The new text is ready: C-c a, then y, in this buffer');
    await menu('C-c a'); await shows('Answer yes or no', 'the new text is ready');
    press('y'); await asks('Make this change? (y or n; C-v/M-v scroll) ');
  };
  try {
    await rewrite('V');
    assert.equal(ai.Ed.E.frame.preview.buffer.text, `${b.name}, line 1\n\nThis text:\n- One long line.\n\nbecomes:\n+ Shorter.\n`);
    press('n RET'); await ai.Ed.whenIdle();
    assert.equal(b.text, 'One long line.\nThe next line.\nLast.\n');
    await rewrite('V j');
    press('y RET'); await ai.Ed.whenIdle();
    assert.equal(b.text, 'Shorter.\nLast.\n');
    await menu('C-c a'); await shows('Answer yes or no', 'nothing waits for you'); await close();
    assert.equal(ai.L.truthy(ai.frame('(evil-visual-kind)')), false);
  } finally { ai.provider.reply = x => { x.text('A reply.').end(); }; }
});

test('what is set for this request is for what you send, not for a rewrite before it', async () => {
  ai.frame(plain);
  const b = await show('One two');
  await menu();
  press('='); await shows('Where a change counts', 'this request');
  press('t'); await asks('Temperature, from 0 to 2: '); press('0.9 RET'); await shows('Temperature', '0.9 (this request)');
  await close();
  b.pt = 0; press('v e SPC g r'); await asks('Rewrite how: '); press('shorter RET');
  await gives(() => ai.E.echo, 'The new text is ready: C-c a, then y, in this buffer');
  b.pt = b.text.length;
  await menu();
  await shows('Temperature', '0.9 (this request)');
  await send();
  assert.equal(sent().temperature, 0.9);
  await menu(); await shows('Temperature', "the model's own"); await close();
});

test('where no model is chosen by itself the menu says that one can be', async () => {
  ai.frame(plain);
  await show('Ask');
  await ai.owner('((lambda () (set! ai-chat-backend "gone")))');
  await menu();
  await shows('Model', 'none chosen: m chooses one');
  await close('s');
  await gives(() => ai.E.echo, 'No model is chosen. C-c a, then m, chooses one');
  await menu(); press('m'); await asks('Model: '); press('other-one RET');
  await shows('Model', 'Other / other-one');
  await send();
  assert.equal(sent().model, 'other-one');
  await ai.owner('((lambda () (set! ai-chat-backend "Local")))');
});

test('without an account the menu says so and i signs in', async () => {
  ai.frame(plain);
  await show('Ask');
  await ai.owner(`(for-each (lambda (name) (ai-make-backend name 'openai-chat :url "https://model.invalid" :models '("gone"))) '("Local" "Other" "anthropic"))`);
  await menu();
  await shows('Model', 'no account yet: i signs in');
  press('m'); await asks('Model: '); press('RET');
  await asks('Sign in to: ');
  press('C-g'); await closed();
  ai.frame('(set! ai-chat-backend "Other")');
  await menu();
  await shows('Model', 'no account for Other: i signs in');
  press('i'); await asks('Sign in to: ');
  press('C-g'); await closed();
  await ai.owner(`(for-each (lambda (name) (ai-make-backend name 'openai-chat :url "${ai.provider.origin}/openai" :models '("back"))) '("Local" "Other"))`);
  await menu();
  await shows('Model', 'Other / back');
  await close();
  ai.frame('(begin (define asks-models ai-models) (set! ai-models (lambda () (user-error "No connection"))))');
  press('SPC g l'); await says('No connection   (s sends, q closes)');
  await shows('Model', 'not known now');
  await close();
  ai.frame('(set! ai-models asks-models)');
});

test('the lines are a list: init.scm adds one, and one changed while the menu is open is on the screen the next time it is drawn', async () => {
  ai.frame(plain);
  await show('Ask');
  await menu();
  press('v'); await shows('Write while it comes', 'no');
  assert.equal(write('ai-chat-stream'), '#f', 'the line that init.scm added sets it');
  press('v'); await shows('Write while it comes', 'yes');
  ai.frame(`(begin (define menu-pressed 0)
    (set! ai-chat-screen
      (append '((menu "Mine" "z" "Count" (lambda () menu-pressed) (lambda () (set! menu-pressed (+ menu-pressed 1)) "One more")) (menu "Mine" "Z" "Fails" no-such-name no-such-name)
                (menu "Mine" "g" "Go" #f forward-word))
              (map (lambda (row) (if (equal? (list-head row 3) '(menu "Model" "t")) (append '(menu "Model" "T" "Warmth") (list-tail row 4)) row)) ai-chat-screen))))`);
  press('=');
  await shows('Warmth', "the model's own"); await shows('Temperature', undefined);
  await gives(() => /Unbound variable/.test(beside('Fails') ?? ''), true);
  press('z'); await says('One more   (s sends, q closes)'); await shows('Count', '1');
  await close();
  await evaluate(`(set! ai-chat-screen (append ai-chat-screen '((menu "Send" "y" "Rewrite" #f ai-chat-rewrite))))`);
  await menu();
  await shows('Rewrite', '');
  await close();
});
