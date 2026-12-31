// The menu of ai-chat in the browser: the packaged console, served by the local front to an edwind, by keys of Chromium.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startLocal } from '../server/front.mts';
import { startAi } from './ai-fixture.mts';
import type { Exchange } from './ai-fixture.mts';
import { openChromium } from './chromium.mts';

test('the menu shows and changes what is sent, and closes as it opened', { timeout: 60_000 }, async t => {
  assert.ok(process.env.EDWIN_WEB, 'Set EDWIN_WEB to the packaged console build output');
  const ai = await startAi(), asked: Exchange[] = [];
  t.after(() => ai.stop());
  ai.provider.reply = x => { asked.push(x); x.text('A reply.').end(); };
  await ai.owner('(set! ai-chat-backend "Local")');
  const front = await startLocal({ listen: { host: '127.0.0.1', port: 0 }, webRoot: process.env.EDWIN_WEB!, editSocket: ai.dir.cfg.socket }, () => {});
  t.after(() => front.stop());
  const { call, evaluate, until, key, exceptions } = await openChromium(t, true);
  await call('Page.navigate', { url: front.link });
  await until(() => evaluate("!!globalThis.Ed?.sync?.ready && !!document.querySelector('#frame .ln')"), 'the attached page');
  await evaluate("(async () => { Ed.setWindowBuffer(Ed.getBufferCreate('question')); await Ed.whenIdle(); })()");
  const press = async (keys: string) => {
    for (const k of keys.split(' ')) {
      const named = ({ RET: ['Enter', 13], ESC: ['Escape', 27] } as Record<string, [string, number]>)[k], ctrl = k.startsWith('C-'), one = ctrl ? k.slice(2) : k;
      if (named) await key(named[0], named[0], named[1]);
      else await key(one, /[a-z]/i.test(one) ? 'Key' + one.toUpperCase() : '', one.toUpperCase().charCodeAt(0), ctrl ? 2 : 0, ctrl ? undefined : one);
    }
  };
  const page = () => evaluate<string>("document.querySelector('#frame').innerText.replace(/\\u00a0/g, ' ')");
  const shows = (text: RegExp) => until(async () => text.test(await page()), `${text} on the page`);
  /* The heights of the windows. */
  const windows = () => evaluate<number[]>("Ed.windowList().map(w => Math.round(w.el.getBoundingClientRect().height))");

  await press('i H i'); await shows(/Hi/);
  const before = await windows();
  await press('C-c a');
  await shows(/Stop the answer +no answer is being written/); await shows(/Where a change counts +everywhere/); await shows(/s sends, q closes/);
  assert.deepEqual(await evaluate("(w => [Ed.windowRows(w) >= Ed.lineCountB(w.buffer), w.view.scrollTop])(Ed.windowList().at(-1))"), [true, 0], 'every line is seen');
  await press('t'); await shows(/Temperature, from 0 to 2/);
  await press('1 RET'); await shows(/Temperature +1\s/);
  await press('t'); await shows(/Temperature, from 0 to 2/);
  await press('C-g'); await shows(/s sends, q closes/);
  await press('='); await shows(/Where a change counts +this request/);
  assert.deepEqual(await evaluate("(w => [Ed.windowRows(w) >= Ed.lineCountB(w.buffer), w.view.scrollTop])(Ed.windowList().at(-1))"), [true, 0], 'and after a question too');
  await press('q'); await until(async () => !/Where a change counts/.test(await page()), 'the menu closed');
  assert.deepEqual(await windows(), before);
  await press('C-c a'); await shows(/s sends, q closes/);
  await press('s'); await shows(/A reply\./);
  assert.equal(asked.length, 1);
  assert.equal(asked[0].body.temperature, 1);
  assert.deepEqual(exceptions, []);
});
