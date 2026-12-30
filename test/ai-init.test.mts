// One init.scm that holds everything of AI: edwind and each frame evaluate it, and nobody has to say which form is whose.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transport } from './edit-client.mts';
import { freshFrame } from './frame-runtime.mts';
import { REMOTE, startAi, until } from './ai-fixture.mts';

const INIT = `
(define own-backend
  (ai-make-backend "own" 'anthropic :url "${REMOTE}/own" :key (credential "model-key") :models '("own-model")))
(set! ai-chat-backend own-backend)
(define (count-words text) (length (string-split text " ")))
(ai-make-tool 'count_words :description "Count words" :args '((text . string)) :tier 'write :run count-words)
(add-hook! 'ai-chat-pre-tool-call-functions
  (lambda (name args tier) (and (equal? (assq-ref args 'text) "no") '(deny "Not this one"))))
(add-hook! 'ai-chat-post-tool-call-functions
  (lambda (name args outcome text) (string-append text " by init")))
(set! ai-tool-round-limit 3)
(set! ai-inline-controller
  (ai-inline (ai-make-backend "fill" 'llama-infill :url "http://127.0.0.1:9/infill") '() '()))
(ai-chat-make-preset 'counting :description "Count" :tools '(count_words))
(global-set-key "C-c 9" 'ai-chat)
(define init-end #t)
`;

test('one init.scm sets up the owner, the frame that is open and one that opens later', async t => {
  const ai = await startAi({ init: INIT });
  const { Ed, L } = freshFrame() as { Ed: any; L: any }; // any: an Edwin
  t.after(async () => { Ed.sync.shutdown(); await ai.stop(); });
  assert.equal(await ai.owner('(list own-backend ai-chat-backend ai-tool-round-limit init-end)'), '("own" "own" 3 #t)');
  assert.doesNotMatch(ai.child.logs, /init_error/);

  /* A Send of the frame ED with the preset: the model asks for the tool twice, the hooks see both. */
  async function send(Ed: any, L: any) { // any: an Edwin
    const run = (form: string) => { L.resetOps(); return L.evalText(form); };
    assert.equal(run('init-end'), true);
    assert.equal(run('own-backend'), 'own');
    assert.equal(L.S.write(run(`(lookup-key global-map (kbd "C-c 9"))`)), 'ai-chat');
    assert.doesNotMatch(run('(with-current-buffer "*Messages*" (buffer-string))'), /init\.scm|Image #/);
    run('(switch-to-buffer "*scratch*") (erase-buffer) (insert "Count") (ai-chat-apply-preset (quote counting) (quote buffer))');
    const arrived = ai.provider.next();
    run('(ai-chat)');
    const x = await arrived, next = ai.provider.next();
    assert.equal(x.path, '/own');
    assert.equal(x.body.model, 'own-model');
    x.call('a', 'count_words', { text: 'one two' }).call('b', 'count_words', { text: 'no' }).end('tools');
    await until(() => /M-x ai-review-tool/.test(Ed.E.echo), 'the question');
    Ed.feedKey('<cmd:ai-review-tool>');
    await until(() => Ed.E.mini, 'the review');
    for (const key of ['y', 'e', 's', 'RET']) Ed.feedKey(key);
    const y = await next;
    const results = y.body.messages.at(-1).content.map((r: { content: unknown }) => JSON.stringify(r.content));
    assert.match(results[0], /2 by init/);
    assert.match(results[1], /Not this one by init/);
    y.text('Two words.').end();
    await until(() => /Two words\./.test(run('(buffer-string)')) && !L.truthy(run("(memq (ai-chat-state) '(waiting writing tool))")), 'the answer');
  }
  await send(ai.Ed, ai.L);

  await Ed.bootServed({ transport: transport(ai.dir.cfg.socket), device: 'later' });
  await Ed.whenIdle();
  await send(Ed, L);
});
