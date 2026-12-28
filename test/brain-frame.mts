// An Edwin with a second-brain program to ask (fake-brain.mts), and what the second-brain tests do with it.
import { after } from 'node:test';
import assert from 'node:assert/strict';
import { startEdwin } from './headless.mts';
import { Transport, installProgram, type Fields } from './fake-brain.mts';

export type Core = any; // any: Edwin's core (src) is outside this program's types
export const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const edwin = await startEdwin({ workers: false, mode });
export const { L, E, Ed } = edwin, scheme = edwin.eval;
export const brain = new Transport();
installProgram(edwin, brain);

export const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
export async function until(pred: () => unknown, what: string, ms = 5000) {
  for (const t = performance.now(); !pred();) { if (performance.now() - t > ms) throw new Error(`timeout waiting for ${what}; in ${cur().name}: ${cur().text}\n${messages().slice(-600)}`); await sleep(10); }
}
export const cur = (): Core => E.current;
export const messages = (): string => Ed.getBuffer('*Messages*').text;
const press = (ks: string[]) => { for (const k of ks) Ed.feedKey(k, true, undefined, true); };
const named = (s: string) => [...s].map(ch => (ch === ' ' ? 'SPC' : ch === '\n' ? 'RET' : ch));
/* Keys as they are typed, without waiting for what a command asks of second-brain. */
export const type = async (s: string) => { press(named(s)); await sleep(20); };
export const keys = async (s: string) => { press(Ed.kbd(s).split(' ')); await sleep(20); };
/* A key that reads in the minibuffer, and its answer. */
export async function answer(key: string, text: string) {
  await keys(key); await until(() => E.mini, 'the minibuffer');
  press([...named(text), 'RET']); await sleep(20);
}
/* A key that asks for one more. */
export async function pick(key: string, then: string) { await keys(key); await until(() => E.prompt, 'the key prompt'); await keys(then); }
/* Do WHAT and wait for a message like SAID. */
export async function saying(said: RegExp, what: () => unknown) {
  const from = messages().length;
  await what();
  await until(() => said.test(messages().slice(from)), `a message like ${said}`);
}
export const command = (name: string, ...args: unknown[]) => Ed.callWithEditorIO(L.intern(name), args);
/* One window on *scratch* with nothing of second-brain open, and second-brain with nothing in it. */
export async function start(...docs: Fields[]): Promise<string[]> {
  if (E.mini || E.prompt) { press(['C-g']); await sleep(10); }
  const task = Ed.getBuffer('*Task*');
  if (task) Ed.retireOwnedBuffer(task, () => true);
  Ed.deleteOtherWindows();
  Ed.setWindowBuffer(Ed.getBufferCreate('*scratch*'));
  for (const b of [...E.buffers]) if (b.brainNote || /^\*(brain|Journal|Agenda|Task|second-brain status)/.test(b.name)) { b.modified = false; b.brainNote = undefined; Ed.forgetBuffer?.(b); try { L.call('kill-buffer', [b]); } catch { /* a draft that a failed case left */ } }
  await brain.reset();
  const ids: string[] = [];
  for (const d of docs) ids.push(await brain.add(d));
  return ids;
}
export async function open(ref: string) { await command('second-brain-node-find', ref); return cur(); }
export const save = () => keys('ESC C-x C-s');
export const lastSave = () => { const w = brain.writes.at(-1)!; assert.equal(w.path, '/v1/save'); return w.body; };
/* An agenda that is shown keeps asking. */
after(async () => { await start(); });
/* 9 in the morning of Tuesday 10 November 2026. */
export const tuesday = () => scheme(`(define (current-time) ${+new Date(2026, 10, 10, 9) / 1000})`);
