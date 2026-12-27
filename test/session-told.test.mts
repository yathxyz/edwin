// One session made up once and told by each harness, as Workbench's reader gives it (test/told): it looks the same in Edwin.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, setup } from './agent-list-frame.mts';

type Runtime = any; // any: Edwin's core (src) is outside this program's types
const HARNESSES = ['claude', 'omp'];

async function open(t: TestContext, mode: 'direct' | 'gen', harness: string) {
  const told = JSON.parse(readFileSync(new URL(`./told/${harness}.json`, import.meta.url), 'utf8'));
  const s = await setup(t, mode, hub => {
    hub.report('o_x', { title: 'Page work', harness }).tell(told);
    for (const [agent, of] of Object.entries(told.workers)) hub.report(`o_x/${agent}`, { title: 'helper', harness }).tell(of as Runtime);
  });
  const { Ed, E, L } = s;
  after(t, () => { L.evalText('(set! run-with-timer (lambda args #f))'); for (const b of [...E.buffers]) if (/^\*(?:Agent|Entry|Combined|Sections|Time line|Context)/.test(b.name)) Ed.retireOwnedBuffer(b, () => true); });
  const press = async (...keys: string[]) => { for (const k of keys) Ed.feedKey(k, true, undefined, true); for (let i = 0; i < 4; i++) await s.settle(); };
  await s.open(); s.point(s.at('Page work')); await press('RET');
  L.evalText('(if session--timer (cancel-timer session--timer))');
  const text = (name: string) => (E.buffers.find((b: Runtime) => b.name.startsWith(`*${name}`)).text as string).split('\n').map(l => l.trimEnd().replace(/\d\d:\d\d/g, '00:00').replace(/\d+m?s\b/g, '0s')).join('\n').trim();
  return { ...s, press, text };
}
for (const mode of ['direct', 'gen'] as const) test(`${mode}: print`, async t => {
  for (const h of HARNESSES) {
    const s = await open(t, mode, h);
    console.log(`##### ${h}\n${s.text('Combined')}`); await s.press('z', 'R'); console.log(`##### ${h} all\n${s.text('Combined')}`);
    for (const l of s.text('Combined').split('\n').keys()) { s.E.current.pt = s.Ed.lineStartB(s.E.current, l + 1); s.L.evalText('(session--follow)'); await s.press(); console.log(`----- ${l}\n${s.text('Entry')}`); }
  }
});
