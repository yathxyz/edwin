// One session made up once and told by each harness, as Workbench's reader gives it (test/told): it looks the same in Edwin.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, setup } from './agent-list-frame.mts';

type Runtime = any; // any: Edwin's core (src) is outside this program's types
const HARNESSES = ['claude', 'omp', 'codex'];

async function open(t: TestContext, mode: 'direct' | 'gen', harness: string) {
  const told = JSON.parse(readFileSync(new URL(`./told/${harness}.json`, import.meta.url), 'utf8'));
  const s = await setup(t, mode, hub => {
    hub.report('o_x', { title: 'Page work', harness }).tell(told);
    for (const [agent, of] of Object.entries(told.workers)) hub.report(`o_x/${agent}`, { title: 'helper', harness }).tell(of as Runtime);
  });
  const { Ed, E, L } = s;
  after(t, () => { L.evalText('(set! run-with-timer (lambda args #f))'); for (const b of [...E.buffers]) if (/^\*(?:Agent|Entry|Session|Sections|Time line|Context)/.test(b.name)) Ed.retireOwnedBuffer(b, () => true); });
  const press = async (...keys: string[]) => { for (const k of keys) Ed.feedKey(k, true, undefined, true); for (let i = 0; i < 4; i++) await s.settle(); };
  await s.open(); s.point(s.at('Page work')); await press('RET');
  L.evalText('(if session--timer (cancel-timer session--timer))');
  const text = (name: string) => (E.buffers.find((b: Runtime) => b.name.startsWith(`*${name}`)).text as string).split('\n').map(l => l.trimEnd().replace(/\d\d:\d\d/g, '00:00').replace(/\d+m?s\b/g, '0s')).join('\n').trim();
  return { ...s, press, text };
}
/** What a harness does that the other has no counterpart of: words it adds for the agent, a command of its own, a tool to wait. */
const own = (text: string) => text.replace(/^▾ \d\d:\d\d \/compact\n.*\n\n/m, '').replace(/^▸ \d\d:\d\d \/compact\n.*\n/m, '').replace(/^ {2}(?:Context|Notice) .*\n/gm, '')
  .replace(/^▾ (A helper writes it now\.)\n.*wait .*\n/m, '  $1\n').replace(/(greet\.sh|README\.md) · \w.*$/gm, '$1');

for (const mode of ['direct', 'gen'] as const) {
  test(`${mode}: one session told by each harness has the same list, the same entries and the same keys`, async t => {
    const seen: string[][] = [];
    for (const harness of HARNESSES) {
      const s = await open(t, mode, harness), out: string[] = [own(s.text('Session'))];
      const here = () => (s.E.current.text as string).split('\n')[s.Ed.lineNoB(s.E.current, s.E.current.pt) - 1].replace(/\d\d:\d\d/, '00:00').replace(/(greet\.sh) · \w.*$/, '$1').trim();
      for (const keys of [['[', 'e'], [']', 'd'], ['[', 'd'], ['[', 'q'], ['z', 'M'], ['z', 'R'], [']', 'q'], ['g', 'g'], ['/', ...'polite test', 'RET'], ['n'], ['ESC'], ['f', 'e'], ['ESC'], ['G']]) { await s.press(...keys); out.push(`${keys.join(' ')}: ${here()}`); }
      await s.press('g', 'g', 'z', 'R'); out.push(own(s.text('Session')));
      for (const needle of ['I look at the', 'Search for', 'Edit ', '✗', 'Write the README', 'I wait now', 'Interrupted', 'Compacted']) {
        s.E.current.pt = (s.E.current.text as string).lastIndexOf('\n', (s.E.current.text as string).indexOf(needle)) + 1; s.L.evalText('(session--follow)'); await s.press();
        out.push(s.text('Entry'));
      }
      seen.push(out);
    }
    const [claude, omp, codex] = seen;
    assert.equal(claude[0], `▸ 00:00 Make the greeting polite and check it.
     0s The greeting is polite now, and the test pas…
        1 failed, 1 file changed, 2 commands
▸ 00:00 Have a helper write the README.
     0s The helper wrote README.md.
        1 helper
▸ 00:00 Wait a minute, then say hello.
     0s Interrupted
        1 command

▾ 00:00 Never mind. Is everything done?
  Yes, everything is done.`);
    assert.match(claude.join('\n'), /✗ Run {3}Run the test/); assert.match(claude.join('\n'), /\n▸ ├─ Helper Write the README\n/);
    // What was given to a search, and how a helper is briefed, is in each one's own words.
    const plain = (x: string) => x.replace(/^(Search[^]*?\n\n)[^]*$/, '$1').replace('Goal\nA README for the garden project.\n\n', '').replace(/^00:00 · (?:general-purpose|0s) · /m, '00:00 · ').replace(/^(Read|Edit) .*$/gm, '$1');
    assert.deepEqual(omp.map(plain), claude.map(plain));
    // Codex saves no purpose of a command and no thought to read, reads and searches with commands, names a helper with one
    // word and tells the model of its surroundings before the first prompt. That is said as it is; all else is the same.
    const commands = (x: string) => x.replace(/^Context Environment context: .*\n\n/, '').replace(/^ +Thought .*\n/gm, '').replace(/^g g: .*/, 'g g: the first line').replace(/Run {3}Run the test/g, 'Run   ./test.sh').replace('Run   Wait a minute', 'Run   sleep 60')
      .replace('Read  greet.sh', 'Read  cat greet.sh').replace('Search Search for the old greeting', 'Search rg -n Hello').replace('Helper Write the README', 'Helper readme')
      .replace(/^▾ (A helper writes it now\.)\n.*wait_agent .*\n.*Agent message .*\n/m, '  $1\n');
    const [list, keys, whole] = [0, 1, 15];
    assert.equal(codex[list], claude[list], 'the prompts and what came of them');
    assert.deepEqual(codex.slice(keys, whole).map(commands), claude.slice(keys, whole).map(commands), 'the same keys go to the same lines');
    assert.equal(commands(codex[whole]), commands(claude[whole]), 'everything opened');
    assert.match(codex[whole], /^Context Environment context: /, 'its surroundings, only where everything is asked for');
  });
}
