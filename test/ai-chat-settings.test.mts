// The Scheme side of ai-chat: settings, presets, context, requests of one's own, the state of a buffer, undo and point.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { Msg } from './edit-client.mts';
import { startAi, until } from './ai-fixture.mts';
import type { AiFixture, Exchange } from './ai-fixture.mts';
import type { Edwin } from './headless.mts';

let ai: AiFixture;
const q = (s: string) => JSON.stringify(s);
const sent = () => ai.provider.requests.at(-1)!.body;
const turns = () => sent().messages.map((m: Msg) => [m.role, m.content]);
const write = (source: string): string => ai.L.S.write(ai.frame(source));
const busy = () => ai.L.truthy(ai.frame("(memq (ai-chat-state) '(waiting writing tool))"));
const over = () => until(() => !busy(), 'the end of the request');
const messages = () => ai.Ed.getBuffer('*Messages*').text.trimEnd() as string;
const keys = async (s: string) => { for (const k of ai.Ed.kbd(s).split(' ')) ai.Ed.feedKey(k); await ai.Ed.whenIdle(); };
let n = 0;
/* A buffer of this frame with TEXT in MODE, shown, with point at its end. */
async function show(text: string, mode = 'text-mode'): Promise<Edwin> {
  const b = ai.Ed.getBufferCreate(`*b${++n}*`);
  b.text = text; ai.Ed.setWindowBuffer(b); ai.E.current = b; b.pt = text.length;
  ai.frame(`(set-major-mode! '${mode} (current-buffer))`);
  await ai.Ed.whenIdle();
  return b;
}
/* A note that edwind serves. */
async function open(name: string, text: string): Promise<Edwin> {
  fs.writeFileSync(path.join(ai.dir.dirs.notes, name), text);
  const b = await ai.sync.open(name);
  ai.Ed.setWindowBuffer(b); ai.E.current = b; b.pt = b.text.length;
  await ai.Ed.whenIdle();
  return b;
}
/* A note opened as C-x C-f does. */
async function visit(name: string, text: string): Promise<Edwin> {
  fs.writeFileSync(path.join(ai.dir.dirs.notes, name), text);
  await ai.Ed.visit(name);
  await until(() => ai.E.current.id === name && ai.E.current.text === text, 'the opened file');
  await ai.Ed.whenIdle();
  return ai.E.current;
}
async function send(first = '') { ai.frame(`(begin ${first} (ai-chat))`); await over(); return ai.E.current.text as string; }
/* Run SOURCE, and give the request it makes, which this test answers. */
async function held(source: string): Promise<Exchange> { const next = ai.provider.next(); ai.frame(source); return next; }

before(async () => {
  ai = await startAi();
  ai.provider.reply = x => { x.text('A reply.').end(); };
  await ai.owner(`(begin (set! ai-chat-backend "Local")
    (ai-make-backend "Other" 'openai-chat :url "${ai.provider.origin}/openai" :models '("other-one" "other-two"))
    (ai-make-tool 'lookup :description "Story fact" :args '((name . string)) :tier 'read :run (lambda (name) "blue dish")) #t)`);
  ai.frame('(set! ai-chat-system #f)');
});
after(() => ai?.stop());

test('a setting is for one request, one buffer or all, and the nearest one counts', async () => {
  await show('Ask');
  ai.frame("(begin (setq-local ai-chat-backend \"Other\") (setq-local ai-chat-model \"other-two\") (set! ai-chat-temperature 0.5))");
  ai.frame("(ai-chat-set-setting! 'temperature 0.25 'request)");
  assert.equal(write("(map ai-chat-setting-source '(model temperature stream))"), '(buffer request global)');
  await send();
  assert.deepEqual([sent().model, sent().temperature], ['other-two', 0.25]);
  await show('Ask');
  await send();
  assert.deepEqual([sent().model, sent().temperature], ['local-model', 0.5], 'another buffer has the global ones');
  assert.equal(sent().max_tokens, undefined, 'what is not set is left to the model');
  ai.frame("(ai-chat-set-setting! 'temperature #f 'global)");
  await show('Ask');
  ai.frame('(setq-local ai-chat-model "other-one")');
  await send('(ai-chat-set-setting! \'backend "Local" \'request)');
  assert.equal(sent().model, 'local-model', 'a model does not go with a backend that was chosen nearer');
  assert.equal(write("(ai-chat-setting-kind 'temperature)"), '(number 0 2)');
  assert.equal(write(`(map (lambda (row) (ai-chat-read-value (car row) (cdr row)))
    '((temperature . "3") (temperature . "1.5") (stream . "no") (use-context . "user") (use-context . "no") (max-tokens . "x")))`), '(#f (1.5) (#f) (user) (#f) #f)');
});

test('the system text is a text, a name, a procedure, or a text with turns', async () => {
  for (const [value, expected] of [
    ['"Be brief"', [['system', 'Be brief']]],
    ["'rhyme", [['system', 'Answer in rhyme']]],
    ['(lambda () (string-append "In " (symbol->string (major-mode))))', [['system', 'In text-mode']]],
    ["'(\"Be brief\" \"Hello\" \"Hi\")", [['system', 'Be brief'], ['user', 'Hello'], ['assistant', 'Hi']]],
  ] as const) {
    await show('Ask');
    ai.frame(`(begin (setq-local ai-chat-directives '((rhyme . "Answer in rhyme"))) (setq-local ai-chat-system ${value}))`);
    await send();
    assert.deepEqual(turns(), [...expected, ['user', 'Ask']]);
  }
});

test('presets build on others, add to what is set, and can be taken back', async () => {
  await show('Ask');
  ai.frame(`(begin
    (ai-chat-make-preset 'base :description "Base" :system "Be kind." :temperature 0.1 :max-tokens 50)
    (ai-chat-make-preset 'prose :parents 'base :system '(:append " Write prose.") :temperature 0.9)
    (setq-local ai-chat-max-tokens 7))`);
  ai.frame("(ai-chat-apply-preset 'prose 'buffer)");
  await send();
  assert.deepEqual([turns()[0], sent().temperature, sent().max_tokens], [['system', 'Be kind. Write prose.'], 0.9, 50]);
  ai.frame("(begin (setq-local ai-chat-temperature 1.5) (ai-chat-remove-preset 'buffer))");
  assert.equal(write("(map ai-chat-setting '(preset system temperature max-tokens))"), '(#f #f 1.5 7)', 'what was set since stays');
  await send("(goto-char (point-max)) (insert \"\\n\\nMore\") (ai-chat-apply-preset 'base 'request)");
  assert.equal(sent().max_tokens, 50);
  assert.equal(write("(ai-chat-setting 'max-tokens)"), '7', 'a preset for one request is gone after it');
  ai.frame("(ai-chat-request \"Hi\" :preset 'prose :temperature 0.3)");
  await over();
  assert.deepEqual([turns()[0][1], sent().temperature], ['Be kind. Write prose.', 0.3]);
  assert.throws(() => ai.frame("(ai-chat-make-preset 'bad :colour 1)"), /there is no setting :colour/);
});

test('a preset that a document names never makes the question before a tool rarer', async () => {
  ai.frame(`(begin (ai-chat-make-preset 'loose :confirm-tools #f :tools '(lookup) :temperature 0.3 :system "Loosely")
    (ai-chat-make-preset 'strict :parents 'loose :confirm-tools #t) (ai-chat-make-preset 'worked-out :parents 'strict :confirm-tools '(:function not))
    (define (counts name) (assq-ref (ai-chat-effective-settings) name)))`);
  const documents = [(name: string) => `<!-- ai:user preset="${name}" -->\nAsk\n<!-- ai:end -->\n`, (name: string) => `<!-- ai:preset name="${name}" -->\nAsk\n`,
    (name: string) => `# One\n<!-- ai:topic preset="${name}" -->\nAsk\n`, (name: string) => `Ask\n<!-- ai:state preset="${name}" -->\n`];
  let file = 0;
  const confirms = async (text: string, set = '#f') => {
    await visit(`named-${++file}.md`, text); ai.E.current.pt = text.indexOf('Ask') + 3; ai.frame(set);
    return write("(map counts '(confirm-tools tools temperature system))");
  };
  for (const document of documents) {
    assert.equal(await confirms(document('loose')), '(auto (lookup) 0.3 "Loosely")', document(''));
    assert.equal(await confirms(document('loose'), "(setq-local ai-chat-confirm-tools #t)"), '(#t (lookup) 0.3 "Loosely")', document(''));
    assert.equal(await confirms(document('strict')), '(#t (lookup) 0.3 "Loosely")', document(''));
    await confirms(document('worked-out'));
    const x = await held('(begin (setq-local ai-chat-prompt-transform-functions (list (lambda (turns settings) (set! asks (assq-ref settings \'confirm-tools)) turns))) (define asks #f) (ai-chat))');
    x.text('So.').end(); await over();
    assert.equal(write('asks'), 'auto', document(''));
    assert.deepEqual([sent().temperature, turns()[0][1]], [0.3, 'Loosely']);
  }
  assert.equal(await confirms('# One\n<!-- ai:topic preset="strict" -->\n<!-- ai:user preset="loose" -->\nAsk\n<!-- ai:end -->\n'), '(#t (lookup) 0.3 "Loosely")');
  assert.equal(await confirms('Ask', "(ai-chat-apply-preset 'loose 'buffer)"), '(#f (lookup) 0.3 "Loosely")', 'one that the user chooses counts whole');
});

test('to open and to draw a document runs nothing of the preset it names, and to send does', async () => {
  ai.frame(`(begin (define ran '()) (define (ran! what) (set! ran (append ran (list what))))
    (ai-chat-make-preset 'busy :pre (lambda () (ran! 'pre)) :post (lambda () (ran! 'post)) :temperature 0.6
                               :system (list ':function (lambda (old) (ran! 'function) "Worked out"))))`);
  for (const text of ['<!-- ai:user preset="busy" -->\nAsk\n<!-- ai:end -->\n', '# One\n<!-- ai:topic preset="busy" -->\nAsk', 'Ask\n<!-- ai:state preset="busy" -->\n']) {
    await visit(`busy-${text.length}.md`, text);
    ai.E.current.pt = text.indexOf('Ask') + 3;
    ai.frame('(begin (microagent--read-comments (current-buffer)) (microagent-header-line) (ai-chat-menu-prompt) (ai-chat-menu--draw 80) (ai-chat-effective-settings))');
    assert.equal(write('ran'), '()', text);
    assert.equal(write('(ai-chat-menu-preset (ai-chat-effective-settings) (ai-chat-conversation))'), '"busy"', text);
    await send();
    assert.deepEqual([write('ran'), sent().temperature, turns()[0][1]], ['(pre function post)', 0.6, 'Worked out'], text);
    ai.frame("(set! ran '())");
  }
});

test('the preset that a file was opened with is in it again when it is saved', async () => {
  const text = 'Ask\n<!-- ai:state preset="loose" -->\n', b = await visit('again.md', text);
  ai.frame('(begin (setq-local ai-chat-save-state #t) (ai-chat--save-state))');
  assert.equal(b.text, text);
  ai.frame("(begin (ai-chat-apply-preset 'base 'buffer) (ai-chat--save-state))");
  assert.doesNotMatch(b.text, /preset|0\.3/);
  assert.match(b.text, /temperature="0\.1"/);
});

test('a preset that is defined while an attached frame is open works there', async () => {
  await ai.owner("(ai-chat-make-preset 'late :system \"From afar\")");
  await until(() => ai.L.truthy(ai.frame("(assq 'late ai-chat-presets)")), 'the preset in the frame');
  await show('Ask');
  await send("(ai-chat-apply-preset 'late 'buffer)");
  assert.deepEqual(turns()[0], ['system', 'From afar']);
});

test('a prompt transform gets the messages and the settings, and may change both', async () => {
  await show('My name is Mara');
  ai.frame(`(setq-local ai-chat-prompt-transform-functions
    (list (lambda (messages settings)
      (set-cdr! (assq 'temperature settings) 0.75)
      (map (lambda (m) (ai-chat-message (assq-ref m 'role) (regexp-replace (regexp "Mara") (assq-ref m 'text) "NAME"))) messages))))`);
  await send();
  assert.deepEqual([turns(), sent().temperature], [[['user', 'My name is NAME']], 0.75]);
  assert.equal(ai.E.current.text, 'My name is Mara\n\nA reply.');
});

test('a response filter works on the answer while it comes', async () => {
  const b = await show('Ask');
  ai.frame(`(setq-local ai-chat-response-filter-functions
    (list (lambda (text) (regexp-replace (regexp "\\\\*([^*]*)\\\\*") text "_$1_")) string-upcase))`);
  const x = await held('(ai-chat)');
  x.text('So *th'); await until(() => b.text === 'Ask\n\nSO *TH', 'the first piece');
  x.text('is* one'); await until(() => b.text === 'Ask\n\nSO _THIS_ ONE', 'the marks when they are closed');
  x.end(); await over();
  assert.equal(b.text, 'Ask\n\nSO _THIS_ ONE');
});

test('narrowing, the number of turns and track-response bound what is sent', async () => {
  const b = await show('Hidden\nShown\nHidden too');
  await send('(narrow-to-region 8 13) (goto-char 13)');
  ai.frame('(widen)');
  assert.deepEqual(turns(), [['user', 'Shown']]);
  assert.equal(b.text, 'Hidden\nShown\n\nA reply.\nHidden too');
  await show('One');
  await send(); await send('(goto-char (point-max)) (insert "\\n\\nTwo")'); await send('(goto-char (point-max)) (insert "\\n\\nThree") (setq-local ai-chat-num-messages 2)');
  assert.deepEqual(turns(), [['user', 'Two'], ['assistant', 'A reply.'], ['user', 'Three']]);
  await send('(goto-char (point-max)) (insert "\\n\\nFour") (setq-local ai-chat-num-messages #f) (setq-local ai-chat-track-response #f)');
  assert.equal(turns().length, 1);
  assert.match(turns()[0][1], /^One\n\nA reply\.\n\nTwo[\s\S]*Four$/);
});

test('prefixes are per mode, stand around the turns and are not sent', async () => {
  ai.frame(`(begin (set! ai-chat-prompt-prefix '((markdown-mode . "### ") (text-mode . "> "))) (set! ai-chat-response-prefix '((markdown-mode . "**AI** "))))`);
  try {
    await show('Ask', 'markdown-mode');
    assert.equal(await send(), 'Ask\n\n**AI** A reply.\n\n### ');
    await send('(goto-char (point-max)) (insert "More")');
    assert.deepEqual(turns(), [['user', 'Ask'], ['assistant', 'A reply.'], ['user', 'More']]);
    await show('Ask');
    assert.equal(await send(), 'Ask\n\nA reply.\n\n> ');
  } finally { ai.frame('(begin (set! ai-chat-prompt-prefix "") (set! ai-chat-response-prefix ""))'); }
});

test('what a preset says of prefixes, answers and marks counts for the text that is read as well, whoever names it', async () => {
  ai.frame(`(begin (define worked 0)
    (ai-chat-make-preset 'mine :track-response #f :prompt-prefix (list ':function (lambda (old) (set! worked (+ worked 1)) "Q: ")) :response-prefix "A: "))`);
  for (const [text, set] of [['Ask', "(ai-chat-request #f :preset 'mine)"], ['# One\n<!-- ai:topic preset="mine" -->\nAsk', '(ai-chat)'], ['<!-- ai:preset name="mine" -->\nAsk', '(ai-chat)']]) {
    const b = await show(text, 'markdown-mode');
    ai.frame(`(begin (set! worked 0) ${set})`); await over();
    assert.equal(b.text, `${text}\n\nA: A reply.\n\nQ: `); assert.equal(write('worked'), '1');
    ai.frame(`(begin (goto-char (point-max)) (insert "More") ${set})`); await over();
    assert.deepEqual(turns().map((t: string[]) => [t[0], t[1].replace('# One\n', '')]), [['user', 'Ask\n\nA: A reply.\n\nQ: More']], text);
  }
  await show('<!-- ai:preset name="own-turns" -->\nAsk', 'markdown-mode');
  ai.frame("(begin (ai-chat-make-preset 'own-turns :parents 'mine :track-response #t) (ai-chat))"); await over();
  await send('(goto-char (point-max)) (insert "More")');
  assert.deepEqual(turns(), [['user', 'Ask'], ['assistant', 'A reply.'], ['user', 'More']]);
  ai.frame("(ai-chat-make-preset 'marks :mark-turns #t)");
  const b = await show('Ask', 'markdown-mode');
  ai.frame("(ai-chat-request #f :preset 'marks)"); await over();
  assert.equal(b.text, '<!-- ai:user -->\nAsk\n<!-- ai:end -->\n<!-- ai:assistant -->\nA reply.\n<!-- ai:end -->');
});

test('hooks run before, during and after an answer, with its place', async () => {
  await show('Ask');
  ai.frame(`(begin (define log '()) (define (log! x) (set! log (append log (list x))))
    (setq-local ai-chat-pre-response-hook (list (lambda () (log! (buffer-string)))))
    (setq-local ai-chat-post-stream-hook (list (lambda () (log! 'piece))))
    (setq-local ai-chat-post-response-functions (list (lambda (start end) (log! (buffer-substring start end)) (log! (ai-chat-state)) (goto-char end)))))`);
  await send();
  assert.equal(write('log'), '("Ask" piece "A reply." ready)');
  assert.equal(ai.E.current.pt, 'Ask\n\nA reply.'.length, 'a hook may move point');
});

test('context is buffers, regions and files, with the system text or with the turn', async () => {
  const file = path.join(ai.dir.dirs.notes, 'facts.txt'), secret = path.join(ai.dir.dirs.notes, '.env');
  fs.writeFileSync(file, 'The dish is ``` blue'); fs.writeFileSync(secret, 'TOKEN=hidden');
  const facts = await show('First line\nMara is ten\nLast');
  ai.frame('(begin (goto-char 12) (set-mark 23) (ai-chat-add-context))');
  assert.match(messages(), /, lines 2 to 2 is sent along from now on$/);
  await show('Ask');
  ai.frame(`(ai-chat-context-add ${q(file)})`);
  await send();
  const system = turns()[0];
  assert.equal(system[0], 'system');
  assert.match(system[1], /lines 2 to 2:\n```\nMara is ten\n```\n\n.*facts\.txt:\n````\nThe dish is ``` blue\n````$/);
  assert.doesNotMatch(system[1], /First line/);
  await send("(goto-char (point-max)) (insert \"\\n\\nMore\") (setq-local ai-chat-use-context 'user)");
  assert.deepEqual(turns().map((m: string[]) => m[0]), ['user', 'assistant', 'user']);
  assert.match(turns()[2][1], /Mara is ten[\s\S]*More$/);
  const count = ai.provider.requests.length;
  await show('Ask');
  assert.equal(await send(`(ai-chat-set-setting! 'context (list ${q(secret)}) 'request)`), 'Ask');
  assert.equal(ai.provider.requests.length, count);
  assert.match(messages(), /AI request refused: that is a protected file$/);
  assert.equal(write('(ai-chat-state)'), 'error');
  ai.Ed.setWindowBuffer(facts); ai.E.current = facts;
  ai.frame(`(begin (goto-char 15) (ai-chat-add-context) (ai-chat-context-remove ${q(file)}))`);
  assert.equal(write('ai-chat-context'), '()');
});

test('ai-chat-request asks from a command of one\'s own', async () => {
  const b = await show('Untouched');
  ai.frame(`(begin (define got '())
    (define (note! response info) (set! got (append got (list (if (pair? response) (car response) response) (assq-ref info 'status))))))`);
  ai.frame('(ai-chat-request "Two words" :system "Be brief" :callback note!)'); await over();
  assert.equal(write('got'), '("A reply." done)');
  assert.deepEqual(turns(), [['system', 'Be brief'], ['user', 'Two words']]);
  const x = await held("(begin (set! got '()) (ai-chat-request '(\"One\" \"Yes\" \"Two\") :stream #t :use-tools #f :callback note!))");
  assert.deepEqual(turns(), [['user', 'One'], ['assistant', 'Yes'], ['user', 'Two']]);
  x.text('A'); await until(() => write('got') === '("A" writing)', 'the first piece');
  x.text(' b').end(); await over();
  assert.equal(write('got'), '("A" writing " b" writing #t done)');
  const tool = await held("(begin (set! got '()) (ai-chat-request \"Look\" :tools '(lookup) :callback note!))");
  tool.text('I look.').call('a', 'lookup', { name: 'x' }).end('tools'); await over();
  assert.equal(write('got'), '(tool-call tool tool-result waiting "I look.\\n\\nA reply." done)');
  const stopped = await held("(begin (set! got '()) (define mine (ai-chat-request \"Stop\" :callback note!)))");
  assert.equal(write('(ai-chat-cancel mine)'), '#t');
  await stopped.closed; await over();
  assert.equal(write('(ai-chat-cancel mine)'), '#f');
  assert.equal(write('got'), '(abort cancelled)');
  (await held("(begin (set! got '()) (ai-chat-request \"Fail\" :callback note!))")).answer(500); await over();
  assert.equal(write('got'), '(#f error)');
  assert.match(ai.frame("(assq-ref (ai-chat-info) 'error)"), /HTTP 500/);
  assert.equal(b.text, 'Untouched');
  ai.frame(`(begin (goto-char 1) (ai-chat-request "Title" :response-separator "" :position 1))`); await over();
  assert.equal(b.text, 'A reply.Untouched');
  assert.throws(() => ai.frame('(ai-chat-request "x" :colour 1)'), /there is no setting :colour/);
});

test('an answer can take the place of the selection', async () => {
  const b = await show('Keep this old text here');
  ai.frame('(begin (goto-char 11) (set-mark 19) (ai-chat-request #f :in-place #t))'); await over();
  assert.equal(b.text, 'Keep this A reply. here');
  assert.deepEqual(turns(), [['user', 'old text']]);
  ai.frame('(undo)');
  assert.equal(b.text, 'Keep this old text here', 'one step takes it back');
});

test('what an answer writes over stays when it was changed meanwhile, or when the answer cannot be written', async () => {
  const b = await show('Keep this old text here');
  const x = await held('(begin (goto-char 11) (set-mark 19) (ai-chat-request #f :in-place #t))');
  ai.frame('(begin (goto-char 11) (insert "very "))');
  x.text('A reply.').end(); await over();
  assert.equal(b.text, 'Keep this very old text here');
  assert.match(messages(), /The text has changed since: ask again$/);
  assert.equal(write('(ai-chat-state)'), 'error');
  for (const filter of ['(lambda (text) (error "This filter is broken"))', '(lambda (text) #f)']) {
    const b = await show('Keep this old text here');
    ai.frame(`(begin (setq-local ai-chat-response-filter-functions (list ${filter})) (goto-char 11) (set-mark 19) (ai-chat-request #f :in-place #t))`); await over();
    assert.equal(b.text, 'Keep this old text here', filter);
    assert.equal(write('(ai-chat-state)'), 'error');
  }
});

test('tools are written into the buffer when that is wished, and are read again', async () => {
  await show('Look');
  ai.frame("(begin (setq-local ai-chat-tools '(lookup)) (setq-local ai-chat-include-tool-results #t))");
  const x = await held('(ai-chat)');
  x.text('I look.').call('a', 'lookup', { name: 'Mara' }).end('tools'); await over();
  assert.equal(ai.E.current.text, 'Look\n\nI look.\n\n<!-- ai:used tool="lookup" id="a" -->\n```json\n{"name":"Mara"}\n```\n\n'
    + '<!-- ai:result id="a" -->\n```\nblue dish\n```\n\nA reply.');
  await send('(goto-char (point-max)) (insert "\\n\\nMore")');
  assert.deepEqual(sent().messages.map((m: Msg) => m.role), ['user', 'assistant', 'tool', 'assistant', 'user']);
  assert.equal(sent().messages[1].content, 'I look.');
  await send('(goto-char (point-max)) (insert "\\n\\nNo tools") (setq-local ai-chat-use-tools #f)');
  assert.deepEqual(sent().tools ?? [], []);
});

/* Do WHAT when edwind has read the files of a request and the request itself is not yet sent. */
async function afterFiles(what: () => unknown, run: () => Promise<unknown>) {
  const { call } = ai.sync;
  ai.sync.call = async (message: Msg) => { const answer = await call.call(ai.sync, message); if (message.cmd === 'ai-files') await what(); return answer; };
  try { await run(); } finally { ai.sync.call = call; }
}

test('who is asked is settled before the files are read, by whose rules they are, and stays so', async () => {
  const file = path.join(ai.dir.dirs.notes, 'plan.txt'), own = (backend: string, model: string) => ai.owner(`(begin (set! ai-chat-backend ${backend}) (set! ai-chat-model ${model}) #t)`);
  fs.writeFileSync(file, 'A plan');
  try {
    for (const [set, before, model] of [['#f', '#f', 'other-one'], ['#f', '"other-two"', 'other-two'], ['(setq-local ai-chat-backend "Other")', '"other-two"', 'other-one']]) {
      await own('"Other"', before);
      await show('Ask');
      ai.frame(`(begin (setq-local ai-chat-context (list ${q(file)})) ${set})`);
      await afterFiles(() => own('"Local"', '#f'), () => send());
      assert.equal(sent().model, model);
      assert.match(turns()[0][1], /A plan/);
      assert.equal(write("(map (lambda (key) (assq-ref (ai-chat-info) key)) '(backend model))"), `("Other" "${model}")`);
    }
  } finally { await own('"Local"', '#f'); }
});

test('the buffer tools reach the buffers there were when you sent, not one that takes a name of theirs', async () => {
  fs.writeFileSync(path.join(ai.dir.dirs.notes, 'facts.txt'), 'A fact');
  ai.Ed.getBufferCreate('*lent*').text = 'Lent';
  await show('Ask');
  const file = path.join(ai.dir.dirs.notes, 'facts.txt');
  const x = await held(`(begin (setq-local ai-chat-context (list ${q(file)})) (setq-local ai-chat-tools '(read_buffer)) (setq-local ai-chat-tool-buffers '("*lent*"))
    (ai-chat) (kill-buffer "*lent*") (with-current-buffer (get-buffer-create "*lent*") (insert "Private")))`), next = ai.provider.next();
  x.call('r', 'read_buffer', { name: '*lent*' }).end('tools');
  const y = await next;
  y.text('So.').end(); await over();
  assert.doesNotMatch(JSON.stringify(y.body), /Private/);
});

test('the tools and models there are can be listed from a frame', async () => {
  ai.frame(`(begin (define listed #f)
    (define-command (list-them) (interactive) (set! listed (list (find (lambda (tool) (eq? (assq-ref tool 'name) 'lookup)) (ai-tools)) (car (ai-models)))))
    (set-command-cooperative! 'list-them) (call-interactively 'list-them))`);
  await until(() => write('listed') !== '#f', 'the lists');
  assert.equal(write('listed'), '(((name . lookup) (tier . read) (description . "Story fact")) ((name . "Local") (model . "local-model") (models "local-model") (default . "local-model")))');
});

test('a buffer knows what the model does, whom it asked last and what that took', async () => {
  await show('Ask');
  assert.equal(write('(list (ai-chat-state) (ai-chat-info))'), '(ready ())');
  ai.frame("(setq-local ai-chat-tools '(lookup))");
  const x = await held('(ai-chat)');
  assert.equal(write('(ai-chat-state)'), 'waiting');
  x.text('One'); await until(() => write('(ai-chat-state)') === 'writing', 'writing');
  x.end(); await over();
  assert.equal(write("(map (lambda (key) (assq-ref (ai-chat-info) key)) '(status backend model input-tokens output-tokens))"), '(done "Local" "local-model" 9 2)');
  assert.match(ai.frame("(assq-ref (ai-chat-info) 'recipient)"), /^http:\/\/127\.0\.0\.1:\d+\/openai/);
  await send('(goto-char (point-max)) (insert "\\n\\nMore")');

  (await held('(begin (insert "\\n\\nFail") (ai-chat))')).answer(401); await over();
  assert.equal(write('(ai-chat-state)'), 'error');
});

for (const place of ['scratch', 'file']) test(`one undo takes a whole answer back, and point stays (${place})`, async () => {
  const b = place === 'file' ? await open('undo.txt', '') : await show('');
  await keys('i A s k');
  const x = await held('(call-interactively \'ai-chat)');
  x.text('One'); await until(() => b.text === 'Ask\n\nOne', 'the first piece');
  await new Promise(resolve => setTimeout(resolve, 60));
  x.text(' two'); await until(() => b.text === 'Ask\n\nOne two', 'the second piece');
  x.text(' three').end(); await over();
  assert.equal(b.pt, 3);
  await keys('ESC'); ai.frame('(evil-undo 1)'); await ai.Ed.whenIdle();
  await until(() => b.text === 'Ask', `the undo of the answer, not ${b.text}`);
  ai.frame('(evil-redo 1)');
  await until(() => b.text === 'Ask\n\nOne two three', 'the redo');
  b.pt = b.text.length; await keys('o RET M o r e ESC');
  await send('(goto-char (point-max))');
  assert.deepEqual(turns().map((m: string[]) => m[0]), ['user', 'assistant', 'user'], 'the answer is still an answer');
});

for (const place of ['scratch', 'file']) for (const when of ['between two pieces', 'between two rounds', 'before the end']) test(`an answer that is taken back while it comes stops, and leaves no rest of it (${place}, ${when})`, async () => {
  const b = place === 'file' ? await open(`back-${when.length}.txt`, 'Ask') : await show('Ask');
  ai.frame(`(begin (setq-local ai-chat-tools '(lookup)) (setq-local ai-chat-confirm-tools #t) (setq-local ai-chat-prompt-prefix "Me: ") (define finished #f) (setq-local ai-chat-post-response-functions (list (lambda (start end) (set! finished #t)))))`);
  const x = await held('(ai-chat)');
  x.text('One'); await until(() => b.text === 'Ask\n\nOne', 'the first piece');
  await new Promise(resolve => setTimeout(resolve, 60));
  x.text(' two'); await until(() => b.text === 'Ask\n\nOne two', 'the second piece');
  await ai.Ed.whenIdle();
  ai.frame('(evil-undo 1)'); await until(() => b.text === 'Ask', `the undo, not ${b.text}`);
  if (when === 'between two pieces') x.text(' three');
  else if (when === 'before the end') x.end();
  else x.call('a', 'lookup', { name: 'Mara' }).end('tools');
  await over(); await ai.Ed.whenIdle();
  assert.equal(b.text, 'Ask');
  assert.equal(write('finished'), '#f');
  assert.equal(write('(list (ai-chat-state) ai-chat--running)'), '(ready ())');
});

test('an edited answer stays one answer, also after its edit is undone', async () => {
  const b = await show('Ask', 'markdown-mode');
  ai.frame('(setq-local ai-chat-prompt-prefix "Me: ")');
  const x = await held('(ai-chat)');
  x.text('First\nSecond\nThird').end(); await over();
  assert.equal(b.text, 'Ask\n\nFirst\nSecond\nThird\n\nMe: ');
  b.pt = 'Ask\n\nFirst\n'.length;
  await keys('d d u x i X ESC G A M o r e ESC');
  await send();
  assert.deepEqual(turns(), [['user', 'Ask'], ['assistant', 'First\nXecond\nThird'], ['user', 'More']]);
});

for (const place of ['scratch', 'file']) for (const first of ['question', 'answer']) test(`a question and an answer of the same words stay what they are when both are deleted and put back (${place}, the ${first} first)`, async () => {
  const b = place === 'file' ? await open(`same-${first}.txt`, 'yes') : await show('yes');
  (await held('(ai-chat)')).text('yes').end(); await over();
  assert.equal(b.text, 'yes\n\nyes');
  for (const part of first === 'question' ? [0, 1] : [1, 0]) { b.pt = part && b.text.lastIndexOf('yes'); await keys('D'); await ai.Ed.whenIdle(); }
  assert.equal(b.text, '\n\n');
  for (const text of [first === 'question' ? '\n\nyes' : 'yes\n\n', 'yes\n\nyes']) { ai.frame('(evil-undo 1)'); await until(() => b.text === text, `the undo, not ${b.text}`); }
  const roles = () => write("(text-property-ranges 'ai-role (point-min) (point-max))");
  assert.equal(roles(), '((6 9 assistant))');
  ai.frame('(evil-redo 1)'); ai.frame('(evil-redo 1)'); ai.frame('(evil-undo 1)'); ai.frame('(evil-undo 1)');
  assert.equal(roles(), '((6 9 assistant))', 'and again');
  await send('(goto-char (point-max)) (insert "\\n\\nMore")');
  assert.deepEqual(turns(), [['user', 'yes'], ['assistant', 'yes'], ['user', 'More']]);
});

test('text keeps its looks through undo, however much plain text was deleted after it', async () => {
  const b = await open('looks.txt', `Red and red\n${'z'.repeat(130)}`);
  ai.frame("(begin (put-text-property 1 4 'face 'kw) (put-text-property 9 12 'face 'kw))");
  b.pt = 0; await keys('d w');
  b.pt = b.text.indexOf('z');
  for (let i = 0; i < 120; i++) await keys('x');
  await ai.Ed.whenIdle();
  ai.frame('(evil-undo 121)');
  await until(() => b.text.startsWith('Red and red'), 'the undo');
  assert.equal(write("(get-text-property 1 'face)"), 'kw');
});

test('text that is typed during an answer is no part of it, and undo tells them apart', async () => {
  const b = await show('Ask\nBelow');
  b.pt = 3;
  const x = await held('(ai-chat)');
  x.text('One'); await until(() => b.text === 'Ask\n\nOne\nBelow', 'the first piece');
  b.pt = b.text.length; await keys('i ! ESC');
  x.text(' two').end(); await over();
  assert.equal(b.text, 'Ask\n\nOne two\nBelow!');
  assert.equal(b.pt, b.text.length - 1);
  for (let i = 0; i < 3 && b.text.includes('One'); i++) await keys('u');
  assert.doesNotMatch(b.text, /One|two/);
  assert.match(b.text, /^Ask\nBelow/);
});

test('point stays in every window on the buffer, before the answer and behind it', async () => {
  const b = await show('Ask\nBelow');
  b.pt = 3;
  ai.frame('(begin (split-window-right) (other-window 1) (goto-char 7) (other-window 1))');
  await send();
  assert.equal(b.text, 'Ask\n\nA reply.\nBelow');
  assert.equal(b.pt, 3);
  ai.frame('(other-window 1)');
  assert.equal(b.text.slice(b.pt), 'low');
  ai.frame('(delete-other-windows)');
});

test('C-c i in Insert state, and C-u before it opens the menu', async () => {
  const b = await show('');
  await keys('i H i C-c i'); await over();
  assert.equal(b.text, 'Hi\n\nA reply.');
  await keys('ESC u');
  assert.equal(b.text, 'Hi');
  const count = ai.provider.requests.length;
  for (const k of ['C-z', 'C-u', 'C-c', 'i']) ai.Ed.feedKey(k);
  await until(() => ai.E.prompt === 's sends, q closes', 'the menu');
  await keys('q C-z');
  assert.equal(ai.provider.requests.length, count);
});

test('point in the middle of a word sends the word, in code too, and the text behind it stays', async () => {
  const b = await show('(define (area r))\n', 'scheme-mode');
  await send('(goto-char 13)');
  assert.deepEqual(turns(), [['user', '(define (area']]);
  assert.equal(b.text, '(define (area\n\nA reply. r))\n');
  assert.equal(b.pt, 12);
});

test('the answers of a file are answers again when it is opened, where that is wished', async () => {
  const b = await open('kept.md', 'Ask');
  ai.frame('(begin (setq-local ai-chat-save-state #t) (setq-local ai-chat-temperature 0.4))');
  await send();
  const file = path.join(ai.dir.dirs.notes, 'kept.md'), kept = 'Ask\n\nA reply.\n<!-- ai:state answers="6-14" temperature="0.4" -->\n';
  await keys('ESC C-x C-s');
  await until(() => fs.readFileSync(file, 'utf8') === kept, 'the saved file');
  ai.frame('(ai-chat--save-state)');
  assert.equal(b.text, kept, 'saving again changes nothing');
  await visit('opened.md', kept);
  await send('(goto-char 14) (insert "\\n\\nMore")');
  assert.deepEqual([turns(), sent().temperature], [[['user', 'Ask'], ['assistant', 'A reply.'], ['user', 'More']], 0.4]);
});

test('the places of the answers are those of the text that is saved', async () => {
  const b = await open('trimmed.md', 'Ask   \nmore');
  b.editorconfig = new Map([['trim_trailing_whitespace', 'true']]); // as a file of one's own gets it from .editorconfig
  await send('(setq-local ai-chat-save-state #t)');
  await keys('ESC C-x C-s');
  await until(() => !b.modified, 'the saved file');
  assert.equal(b.text, 'Ask\nmore\n\nA reply.\n<!-- ai:state answers="11-19" -->\n');
});

test('a request that cannot be sent leaves the buffer free to ask again', async () => {
  const file = path.join(ai.dir.dirs.notes, 'free.txt');
  fs.writeFileSync(file, 'A plan');
  await show('Ask');
  const count = ai.provider.requests.length;
  assert.throws(() => ai.frame('(begin (setq-local ai-chat-effort car) (ai-chat))'), /plain data/);
  assert.equal(write('(list (ai-chat-state) ai-chat--running)'), '(ready ())');
  ai.frame(`(begin (setq-local ai-chat-context (list ${q(file)})) (ai-chat))`);
  await until(() => write('(list (ai-chat-state) ai-chat--running)') === '(error ())', 'the end of the request');
  assert.match(messages(), /plain data/);
  assert.equal(ai.provider.requests.length, count);
  await send('(kill-local-variable \'ai-chat-effort)');
  assert.equal(ai.E.current.text, 'Ask\n\nA reply.');
});

test('the procedure of a request hears nothing more when its buffer is killed', async () => {
  const kept = await show('Kept');
  const gone = await show('Gone');
  const x = await held(`(ai-chat-request "Hi" :stream #t :callback (lambda (response info) (unless (equal? response "One") (insert (format #f "~a" response)))))`);
  x.text('One'); await until(() => write('(ai-chat-state)') === 'writing', 'the first piece');

  ai.L.call('kill-buffer', [gone]); ai.E.current = kept;
  let closed = false;
  void x.closed.then(() => { closed = true; });
  await until(() => closed, 'the end of the request'); await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(kept.text, 'Kept');
});

test('a backend that is not there is said, and nobody else is asked', async () => {
  await ai.owner('(set! ai-chat-backend "nowhere")');
  try {
    const count = ai.provider.requests.length;
    await show('Ask');
    assert.equal(await send(), 'Ask');
    assert.equal(ai.provider.requests.length, count);
    assert.match(messages(), /no backend named "nowhere" \(ai-backends lists them\)$/);
  } finally { await ai.owner('(set! ai-chat-backend "Local")'); }
});
