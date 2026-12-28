// The list of agents (scm/agent-sessions.scm), in both evaluators: an in-process owner publishes into the frame as
// native Edwin's does and reads the repository's mock hub over loopback. Synthetic sessions only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FakeAgentHub } from './fake-agent-hub.mts';
import { LIST, ROWS, refused, setup } from './agent-list-frame.mts';

type Json = Record<string, any>; // any: wire fixtures
const ago = (seconds: number) => Date.now() - seconds * 1000;
const stands = (state: string, seconds: number, reason?: string, more: Json = {}) => ({ status: { state, since: ago(seconds), ...(reason ? { reason } : {}), ...more } });
const garden = { cwd: '/home/mira/garden', project: 'garden', host: 'ash' }, tides = { cwd: '/home/mira/tides/harbour', repoRoot: '/home/mira/tides', project: 'tides', host: 'ash' };
/** Agents of every state in two folders. */
function fill(hub: FakeAgentHub) {
  hub.report('o_ask', { ...garden, number: '11a', title: 'Lay the beds out', state: 'waiting_input', ...stands('needs_you', 185), pending: { kind: 'question', message: 'Which side gets the tomatoes: the south wall, which is warm and dry, or the bed by the tap?', at: ago(185) } });
  hub.report('o_done', { ...garden, number: '13c', title: 'Count the seeds', state: 'idle', ...stands('done', 720), lastMessage: 'There are 41 boxes.\n\nSix are **past** their date.' });
  hub.report('o_work', { ...garden, number: '14d', title: 'Water plan', ...stands('working', 240), doing: 'Reads the rain records' });
  hub.report('o_help', { ...garden, title: 'Rain by month', agentType: 'Explore', parent: 'o_work', ...stands('working', 60), doing: 'Sums up March' });
  hub.report('o_flow', { ...garden, title: 'Tap flow', parent: 'o_help', ...stands('working', 50) });
  hub.report('o_tide', { ...tides, number: '21a', title: 'Tide tables', state: 'background_agents', ...stands('waiting', 1500, 'for 2 helpers') });
  hub.report('o_gauge', { ...tides, title: 'Fetch the gauges', parent: 'o_tide', state: 'waiting_permission', ...stands('needs_you', 20), pending: { kind: 'permission', tool: 'WebFetch', input: 'https://gauges.example/', at: ago(20) } });
  hub.report('o_moon', { ...tides, title: 'Moon phases', parent: 'o_tide', ...stands('working', 900) });
  hub.report('o_queue', { ...tides, number: '22b', harness: 'codex', host: 'birch', title: 'Harbour model', ...stands('queued', 3000, 'the build lane', { place: 2 }) });
  hub.report('o_stall', { ...tides, number: '23c', title: 'Redraw the pier', ...stands('stalled', 5400, 'its last turn failed: overloaded') });
  hub.report('o_over', { ...tides, number: '24d', title: 'Name the buoys', state: 'idle', ...stands('turn_ended', 9000), lastMessage: 'All nine are birds.' });
  for (let i = 1; i <= 6; i++) hub.report(`o_end${i}`, { ...tides, number: `3${i}e`, title: `Sheet ${i}`, state: 'exited', endedAt: ago(20000 * i), endReason: i === 1 ? 'process_gone' : 'session_end', ...stands('ended', 20000 * i) });
}
/** A session the hub runs, named after its id, in a state since UPDATEDAT. */
const run = (s: Json, updatedAt: number, more: Json = {}) => { s.acp.title = s.sid; return Object.assign(s, { updatedAt }, more); };

for (const mode of ['direct', 'gen'] as const) {
  type Frame = Awaited<ReturnType<typeof setup>>;
  const start = async (t: Parameters<typeof setup>[0], filled = fill, cols = 120) => {
    const s = await setup(t, mode, filled, cols);
    await s.open(); return s;
  };
  const here = (s: Frame) => s.lines()[s.Ed.lineNoB(s.list(), s.list().pt) - 1];
  const press = async (s: Frame, ...keys: string[]) => { for (const k of keys) s.Ed.feedKey(k, true, undefined, true); await s.settle(); };
  const row = (s: Frame, needle: string) => s.lines()[s.at(needle) - 1] ?? '';
  const peek = (s: Frame) => s.E.buffers.find((b: Json) => b.name === '*Agent Peek*')?.text as string;
  const windows = (s: Frame) => [...s.Ed.windowList().map((w: Json) => w.buffer.name)] as string[];

  test(`${mode}: the top counts what matters; agents stand by folder, who needs you first, and s groups them by state for good`, async t => {
    const s = await start(t);
    assert.deepEqual(s.lines().slice(0, -1).map(l => l.trimEnd().replace(/(?<=\S) {2,}/g, '  ').replace(/ 2\ds$/, ' 20s')), [
      '3 need you · 1 finished, for you to read · 3 working', '',
      '~/tides',
      '◦ 21a Tide tables +1  Waiting · for 2 helpers  claude  25m',
      '╰─● Fetch the gauges  Needs you · to allow WebFetch: https://gauges.exampl…  claude  20s',
      '✗ 23c Redraw the pier  Stalled · its last turn failed: overloaded  claude  1h',
      '◦ 22b Harbour model  Queued · number 2, the build lane  codex  birch  50m',
      '✓ 24d Name the buoys  Turn over · All nine are birds.  claude  2h',
      '■ 31e Sheet 1  Stopped · its process is gone  claude  5h',
      '· 32e Sheet 2  Ended  claude  11h',
      '  … 4 more', '',
      '~/garden',
      '● 11a Lay the beds out  Needs you · Which side gets the tomatoes: the south …  claude  3m',
      '✓ 13c Count the seeds  Finished, for you to read · There are 41 boxes. Six …  claude  12m',
      '✻ 14d Water plan +2  Working · Reads the rain records  claude  4m',
    ]);
    await press(s, 's');
    assert.deepEqual(s.lines().filter((l, i, all) => all[i - 1] === '' && l), ['Needs you', 'Finished, for you to read', 'Working', 'Completed']);
    assert.equal(s.L.evalText('(kept-value "agent-sessions-by" #f)'), 'state', 'kept over restarts');
    await press(s, 's'); assert.ok(s.at('~/garden'));
  });

  for (const cols of [60, 80, 110, 200]) test(`${mode}: at ${cols} columns a row is one line in fixed columns`, async t => {
    const s = await start(t, fill, cols), rows = s.lines().filter(l => /[0-9][smhd]$/.test(l)), width = (l: string) => s.Ed.display.strWidth(l);
    assert.equal(rows.length, 10);
    for (const l of rows) assert.equal(width(l), cols - 1, l);
    // The state begins in one column, of a helper too.
    assert.equal(new Set(rows.map(l => width(/^(.*?) {2,}(?=Needs|Stalled|Waiting|Queued|Turn|Stopped|Ended|Finished|Working)/.exec(l)![0]))).size, 1);
    assert.match(row(s, 'Count the'), /Finished, for you to re/);
    assert.equal(/ codex +birch /.test(row(s, 'Harbour')), cols >= 110, 'the harness, and the host where it is not the usual one, only where there is room');
    assert.ok(!s.list().text.includes(' ash '));
    if (cols === 200) assert.match(row(s, 'Lay the'), /the south wall, which is warm and dry/);
  });

  test(`${mode}: helpers are a count until TAB opens them, at any depth; one that needs you is always shown`, async t => {
    const s = await start(t);
    assert.ok(!s.at('Rain by')); s.point(s.at('Water plan')); await press(s, 'TAB');
    assert.match(row(s, 'Rain by'), /^╰─✻ +Rain by month \(Explore\) \+1 +Working · Sums up March/); assert.ok(!/\+\d/.test(row(s, 'Water plan')));
    s.point(s.at('Rain by')); await press(s, 'TAB'); assert.match(row(s, 'Tap flow'), /^ {2}╰─✻/);
    s.point(s.at('Tap flow')); await press(s, 'TAB');
    assert.match(here(s), /Rain by month \(Explore\) \+1/, 'TAB on one without helpers closes those beside it');
    s.point(s.at('Water plan')); await press(s, 'TAB'); assert.match(here(s), /Water plan \+2/);
    // The one that waits is there though its agent is closed; answered, it is folded away again.
    s.point(s.at('Water plan'));
    const gauge = s.fake.observed.get('o_gauge')!; Object.assign(gauge, { pending: null, state: 'running' }, stands('working', 1)); s.owner.event('observed', gauge); await s.settle();
    assert.ok(!s.at('gauges')); assert.match(row(s, 'Tide tables'), /\+2/); assert.match(s.lines()[0], /^2 need you/);
    s.point(s.at('Count the')); await refused(() => s.L.call('agent-sessions-toggle', []), /started no helpers/);
  });

  test(`${mode}: groups fold, what is over is a line to open, and keys go between the groups`, async t => {
    const s = await start(t);
    s.point(s.at('4 more')); await press(s, 'RET');
    assert.match(here(s), /Sheet 3/, 'on the first that was not shown'); assert.ok(s.at('Sheet 6')); assert.ok(s.at('… fewer'));
    s.point(s.at('… fewer')); await press(s, 'TAB'); assert.match(here(s), /… 4 more/); assert.ok(!s.at('Sheet 3'));
    await press(s, 'e'); assert.ok(s.at('Sheet 6') && !/… \d/.test(s.list().text)); await press(s, 'e'); assert.ok(s.at('4 more'));
    s.point(1); await press(s, ']', ']'); assert.equal(here(s), '~/tides'); await press(s, 'M-<down>'); assert.equal(here(s), '~/garden');
    await press(s, 'M-<up>'); assert.equal(here(s), '~/tides'); await refused(() => s.L.call('agent-sessions-previous-group', []), /No group above/);
    await press(s, 'TAB'); assert.equal(here(s), '~/tides  … 12 agents · 2 need you', 'its helpers counted'); assert.ok(!s.at('Redraw'));
    await press(s, 'TAB'); assert.ok(s.at('Redraw'));
    // The page's route: no keys, the same buffer id, and the list is not shown by the call.
    const other = s.Ed.getBufferCreate('elsewhere'); s.Ed.setWindowBuffer(other); s.E.current = other;
    await refused(() => s.L.call('agent-sessions-toggle-exited', []), /No agent session list here/);
    assert.equal(await s.Ed.agentSessions.rpc('agent-sessions'), LIST); assert.equal(s.E.current, other);
    assert.equal(await s.Ed.agentSessions.rpc('agent-sessions-toggle-exited'), LIST); assert.ok(s.at('Sheet 6'));
    assert.equal(await s.Ed.agentSessions.show(LIST), s.list()); assert.equal(s.E.current, s.list());
  });

  test(`${mode}: point stays on its agent through every update, and only the lines that changed are written`, async t => {
    // No age in seconds: it would be another line with each.
    const s = await start(t, hub => { fill(hub); Object.assign(hub.observed.get('o_gauge')!, stands('needs_you', 80)); });
    s.L.evalText(`(define made 0) (define plain agent-sessions-row) (define (agent-sessions-row . given) (set! made (+ made 1)) (apply plain given))`);
    await press(s, 'r'); const all = s.L.get('made'); assert.equal(all, 10, 'a new procedure makes every line once');
    s.point(s.at('Water plan')); s.list().pt += 9;
    const work = s.fake.observed.get('o_work')!; Object.assign(work, { title: 'Water plan, second try' }, stands('needs_you', 80), { pending: { kind: 'question', message: 'By hand?', at: ago(1) } });
    s.owner.event('observed', work); await s.settle();
    assert.match(here(s), /Water plan, second try .*Needs you · By hand\?/); assert.equal(s.list().pt - s.Ed.lineStartB(s.list(), s.Ed.lineNoB(s.list(), s.list().pt)), 9);
    assert.equal(s.L.get('made'), all + 1, 'one agent changed, one line');
    const ver = s.list().ver; await press(s, 'r'); assert.equal(s.list().ver, ver, 'nothing changed, nothing written'); assert.equal(s.L.get('made'), all + 1);
    // One that is over stays where point is, though there are newer ones.
    s.point(s.at('Sheet 2'));
    for (const id of ['o_stall', 'o_over']) { const o = s.fake.observed.get(id)!; Object.assign(o, { endedAt: ago(0), endReason: 'session_end', state: 'exited' }, stands('ended', 0)); s.owner.event('observed', o); }
    await s.settle(); assert.match(here(s), /Sheet 2/); s.point(1); await press(s, 'r'); assert.ok(!s.at('Sheet 2'));
    // An agent that is gone leaves point where it was.
    s.point(s.at('Harbour')); const line = s.Ed.lineNoB(s.list(), s.list().pt); s.owner.event('observed_gone', { id: 'o_queue' }); await s.settle();
    assert.ok(!s.at('Harbour')); assert.equal(s.Ed.lineNoB(s.list(), s.list().pt), line);
  });

  test(`${mode}: / shows only what has every word, ESC shows all again and point keeps its agent`, async t => {
    const s = await start(t), names = () => s.lines().slice(1, -1).filter(l => /[0-9][smhd]$/.test(l)).map(l => /^[ │├╰─]*\S +(?:\d\d\w )?(.*?) {2,}/.exec(l)![1].replace(/ \+\d+$/, ''));
    const only = async (words: string) => { await press(s, '/', 'C-u', ...words, 'RET'); return names(); };
    assert.deepEqual(await only('month'), ['Water plan', 'Rain by month (Explore)'], 'a helper with the agent above it');
    assert.match(here(s), /Rain by month/, 'point goes to what was found'); assert.match(s.lines()[0], / · only month \(ESC: all\)$/);
    await press(s, 'ESC'); assert.match(here(s), /Rain by month/, 'and stays there'); assert.ok(s.at('Harbour'));
    assert.deepEqual(await only('s:needs'), ['Tide tables', 'Fetch the gauges', 'Redraw the pier', 'Lay the beds out']);
    assert.deepEqual(await only('a:codex'), ['Harbour model']); assert.deepEqual(await only('o:birch s:queued'), ['Harbour model']);
    assert.deepEqual(await only('n:sheet'), ['Sheet 1', 'Sheet 2', 'Sheet 3', 'Sheet 4', 'Sheet 5', 'Sheet 6'], 'nothing that matches is folded away');
    assert.deepEqual(await only('garden s:work'), ['Water plan', 'Rain by month (Explore)', 'Tap flow']); assert.deepEqual(await only('tomatoes'), ['Lay the beds out'], 'what it asks');
    assert.deepEqual(await only('zzz'), []); assert.ok(s.at('No agent matches')); await press(s, 'ESC');
    // As one types; C-g leaves everything as it was.
    s.point(s.at('Harbour')); await press(s, '/', ...'buoys'); assert.deepEqual(names(), ['Name the buoys']); await press(s, 'C-g'); assert.match(here(s), /Harbour/); assert.ok(s.at('Redraw'));
  });

  test(`${mode}: SPC looks at the agent at point in a small window that goes with point; it only reads`, async t => {
    const s = await start(t, hub => {
      fill(hub);
      Object.assign(hub.messages.get('o_stall')!, { steerable: false, reason: 'its terminal has no mailbox' });
      const h = run(hub.add('hub-asks'), ago(75), { cwd: '/home/mira/garden', state: 'waiting_input' }); h.acp.pending = [{ req: 1, kind: 'elicitation', title: 'Matte or glossy?', ts: ago(75) }];
      run(hub.add('hub-failed'), ago(80), { cwd: '/home/mira/garden', state: 'error' }).acp.last = { outcome: 'error', error: { message: 'no credit left' } };
      run(hub.add('hub-gone'), ago(90), { cwd: '/home/mira/garden', alive: false, state: 'exited' });
    });
    const look = async (needle: string) => { s.point(s.at(needle)); await press(s, '0'); await s.settle(); return peek(s).replace(/\n */g, ' '); };
    s.point(s.at('Lay the beds')); await press(s, 'SPC');
    assert.deepEqual(windows(s), ['*Agent Sessions*', '*Agent Peek*']); assert.equal(s.E.current, s.list());
    assert.match(peek(s), /^Lay the beds out\n~\/garden · claude · ash · 11a\nNeeds you · waiting 3m\nWhich side gets the tomatoes: the south wall, which is warm and dry, or the bed by the tap\?\nIt is answered where/);
    assert.match(await look('gauges'), /Needs you · waiting 2\ds WebFetch: https:\/\/gauges\.example\//);
    assert.match(await look('Water plan'), /Working · 4m Reads the rain records/);
    assert.match(await look('Count the'), /Finished, for you to read · 12m There are 41 boxes\. +Six are past their date\./);
    assert.match(await look('Redraw'), /Stalled · 1h its last turn failed: overloaded You cannot write to it: its terminal has no mailbox/);
    assert.match(await look('Harbour'), /Queued · 50m number 2, the build lane/); assert.match(await look('Sheet 1'), /Stopped · 5h its process is gone/);
    assert.match(await look('hub-asks'), /waiting 1m Matte or glossy\? It is answered in the session: RET, then !/); assert.match(await look('hub-failed'), /Failed · 1m no credit left/); assert.match(await look('hub-gone'), /You cannot write to it: it has ended/);
    s.point(1); await press(s, '0'); assert.match(peek(s), /No agent on this line/);
    assert.deepEqual(s.fake.calls.filter(c => c.method !== 'GET'), [], 'looking acknowledges nothing');
    // An update shows there too.
    await look('Water plan'); const work = s.fake.observed.get('o_work')!; work.doing = 'Draws the pipes'; s.owner.event('observed', work); await s.settle(); await press(s, '0'); assert.match(peek(s), /Draws the pipes/);
    await press(s, 'SPC'); assert.deepEqual(windows(s), ['*Agent Sessions*']);
    await press(s, 'SPC', 'RET'); await s.settle(); assert.ok(!windows(s).includes('*Agent Peek*'), 'it goes with the list');
  });

  /** Holds the peek's questions to the owner: each waits until it is let go, with OTHER in place of the answer. */
  const held = (s: Frame) => {
    const host = s.Ed.hooks.localAgentSessions, call = host.call, asked: { of: string; answer: (other?: Json) => Promise<void> }[] = [];
    host.call = (cmd: string, args: Json[]) => cmd !== 'agent-peek' ? call(cmd, args) : new Promise(resolve => {
      const now = call(cmd, args);
      asked.push({ of: args[0].sid ?? args[0].id, answer: async other => { resolve({ ...await now as Json, ...other }); await s.settle(); } });
    });
    return asked;
  };
  const beat = async (s: Frame) => { s.L.evalText('(agent-sessions--beat)'); await s.settle(); };
  const replace = async (s: Frame, sid: string) => {
    const old = s.fake.sessions.get(sid)!, next = { ...structuredClone(old), createdAt: old.createdAt + 1 }; s.fake.sessions.set(sid, next); s.owner.event('session', next); await s.settle();
  };

  test(`${mode}: the ages go on only while the list is in a window`, async t => {
    const s = await start(t, fill), goes = () => s.L.evalText('(if agent-sessions--timer #t #f)');
    assert.equal(goes(), true); await s.run('(switch-to-buffer "*scratch*")'); await beat(s); assert.equal(goes(), false);
    await s.open(); assert.equal(goes(), true);
  });

  test(`${mode}: P and RET in the peek mean the agent it shows, wherever point is; one that left the list or was replaced is no more to act on`, async t => {
    const s = await start(t, hub => { fill(hub); run(hub.add('hub-one'), ago(5), { cwd: '/home/mira/garden' }); run(hub.add('hub-two'), ago(6), { cwd: '/home/mira/garden' }); });
    const enter = () => { s.Ed.selectWindow(s.Ed.windowList().find((w: Json) => w.buffer.name === '*Agent Peek*')); };
    const look = async (needle: string) => { s.Ed.selectWindow(s.Ed.windowList().find((w: Json) => w.buffer === s.list())); s.point(s.at(needle)); await press(s, '0'); if (!peek(s) || !windows(s).includes('*Agent Peek*')) await press(s, 'SPC'); enter(); };
    // Point of the list goes elsewhere without a command.
    const away = () => { const w = s.Ed.windowList().find((w: Json) => w.buffer === s.list()); s.point(s.at('hub-two')); w.pt = s.list().pt; };
    await look('hub-one'); away(); await press(s, 'P'); assert.ok(s.E.mini); assert.equal(s.E.mini.prompt, 'Prompt hub-one: '); await press(s, 'C-g');
    await look('Count the'); away(); await s.run('(agent-session-open-row)'); await s.settle(); assert.equal(s.E.current.name, '*Session: Count the seeds*');
    await s.open(); await look('Lay the beds'); assert.match(peek(s), /^Lay the beds out/);
    const ask = s.fake.observed.get('o_ask')!; s.owner.event('observed', { ...ask, title: 'Lay the paths out' }); await s.settle();
    assert.match(peek(s), /^Lay the paths out/, 'as it is now, before any key');
    s.owner.event('observed_gone', { id: 'o_ask' }); await s.settle(); assert.match(peek(s), /^That agent is no longer listed/);
    const seen = s.calls.length;
    for (const command of ['agent-sessions-message', 'agent-session-open-row']) await refused(() => s.L.call(command, []), /That agent is no longer listed/);
    assert.equal(s.calls.length, seen); assert.equal(s.E.current.name, '*Agent Peek*');
    await look('hub-one'); await replace(s, 'hub-one'); assert.match(peek(s), /^That agent is no longer listed/, 'another one has its id now');
    await refused(() => s.L.call('agent-sessions-message', []), /no longer listed/);
    assert.deepEqual(s.fake.calls.filter(c => c.method !== 'GET'), []);
  });

  test(`${mode}: the peek asks one question at a time, shows a late answer, and none that is of another agent or of one before it`, async t => {
    const s = await start(t, hub => { fill(hub); run(hub.add('hub-one'), ago(5), { cwd: '/home/mira/garden', state: 'done' }); }), asked = held(s);
    const go = async (needle: string) => { s.point(s.at(needle)); await press(s, '0'); };
    s.point(s.at('Lay the beds')); await press(s, 'SPC'); await go('Water plan'); await go('Count the'); await beat(s); await beat(s);
    assert.deepEqual(asked.map(a => a.of), ['o_ask'], 'one is under way');
    await asked[0].answer({ said: 'Of the beds' }); assert.ok(!peek(s).includes('Of the beds')); assert.deepEqual(asked.map(a => a.of), ['o_ask', 'o_done'], 'then the last one looked at');
    await beat(s); await asked[1].answer({ said: 'Late words' }); assert.match(peek(s), /Late words/); assert.equal(asked.length, 2);
    await beat(s); assert.equal(asked.length, 3); await asked[2].answer();
    await go('hub-one'); await asked[3].answer({ said: 'Words of the first' }); assert.match(peek(s), /Words of the first/);
    await replace(s, 'hub-one'); await go('hub-one'); assert.match(peek(s), /^hub-one/); assert.ok(!peek(s).includes('Words of the first'), 'nothing kept');
    await replace(s, 'hub-one'); await go('hub-one'); await asked[4].answer({ said: 'Words of the second' }); assert.match(peek(s), /^hub-one/); assert.ok(!peek(s).includes('Words of the second'), 'nor what comes late');
    await asked[5].answer({ said: 'Words of the third' }); assert.match(peek(s), /Words of the third/);
    await assert.rejects(s.owner.peek({ sid: 'hub-one', epoch: s.fake.sessions.get('hub-one')!.createdAt - 1 }), /replaced/);
  });

  test(`${mode}: receipts without a time do not stop the peek`, async t => {
    const s = await start(t), request = s.owner.request.bind(s.owner), wire = (id: string, at: unknown) => ({ id, text: 'Word ' + id, at, agent: { state: 'queued', at: 'soon' } });
    s.owner.request = async (method, route, ...rest) => route.endsWith('/messages') ? { steerable: true, messages: [wire('m1', undefined), null, wire('m2', 'today'), wire('m3', 5), wire('m4', null)] } : request(method, route, ...rest);
    s.point(s.at('Count the')); await press(s, 'SPC'); assert.match(peek(s), /You: Word m3/);
  });

  test(`${mode}: C-c a f opens what was chosen, not what took its place meanwhile`, async t => {
    const s = await start(t, hub => { run(hub.add('hub-one'), 2); }), before = s.opens().length;
    for (const k of ['C-c', 'a', 'f']) s.Ed.feedKey(k, true, undefined, true);
    while (!s.E.mini) await new Promise(r => setTimeout(r, 5));
    await replace(s, 'hub-one'); await press(s, 'RET'); await s.settle(); assert.match(s.E.echo, /hub-one was replaced or is no longer listed; choose it again/);
    assert.equal(s.opens().length, before);
  });

  test(`${mode}: a folded group counts all in it and who needs you, keeps the agent at point in sight, and one hidden leaves point on its heading`, async t => {
    const s = await start(t, hub => {
      fill(hub);
      for (const id of ['o_east', 'o_west']) hub.report(id, { ...garden, title: id, parent: 'o_work', ...stands('needs_you', 30) });
      hub.report('o_failed', { ...garden, title: 'Failed helper', parent: 'o_work', ...stands('stalled', 30) });
    });
    s.point(s.at('~/garden')); await press(s, 'TAB'); assert.equal(here(s), '~/garden  … 8 agents · 3 need you');
    await press(s, 'TAB', 's'); s.point(s.lines().indexOf('Finished, for you to read') + 1); await press(s, 'TAB'); assert.match(here(s), /^Finished, for you to read  … 1 agent$/);
    s.point(s.at('Harbour')); const queue = s.fake.observed.get('o_queue')!; s.owner.event('observed', Object.assign(queue, stands('done', 1))); await s.settle();
    assert.match(here(s), /Harbour model/); assert.match(s.lines()[s.at('Harbour') - 2], /^Finished, for you to read  … 2 agents$/);
    s.point(1); await press(s, 'r'); assert.ok(!s.at('Harbour'), 'folded when point has left it');
    await press(s, '/', ...'sheet', 'RET'); s.point(s.at('Sheet 2')); s.owner.event('observed', { ...s.fake.observed.get('o_end2')!, title: 'Page' }); await s.settle();
    assert.equal(here(s), 'Completed'); await press(s, 'ESC', 's');
  });

  test(`${mode}: a large group is gone through once`, async t => {
    const s = await start(t, hub => { for (let i = 0; i < 300; i++) hub.report(`o_${i}`, { ...garden, title: `Old ${i}`, ...stands('ended', 100 + i), endedAt: ago(100 + i) }); });
    s.L.evalText('(define gone 0) (define plain-memq memq) (define (memq x l) (when (pair? l) (set! gone (+ gone (length l)))) (plain-memq x l))');
    s.point(1); s.L.call('agent-sessions-draw!', [s.list()]); assert.ok(s.at('… 297 more')); assert.ok(s.L.get('gone') < 3000, String(s.L.get('gone')));
    s.point(s.at('… 297')); await press(s, 'TAB'); assert.match(here(s), /Old 3 /); assert.ok(s.at('… fewer')); assert.equal(s.lines().filter(l => l.includes('Old ')).length, 300);
  });

  test(`${mode}: P writes a message from the list, the peek says what became of it, and why one cannot be written`, async t => {
    const s = await start(t, hub => { fill(hub); Object.assign(hub.messages.get('o_stall')!, { steerable: false, reason: 'its terminal has no mailbox' }); });
    s.point(s.at('Redraw')); await refused(() => s.run('(agent-sessions-message)'), /Messages cannot reach Redraw the pier: its terminal has no mailbox/);
    s.point(s.at('Lay the beds')); await press(s, 'SPC', 'P'); assert.match(s.E.current.name, /^\*Message to Lay the beds out/);
    s.L.evalText('(insert "The south wall")'); await press(s, 'ESC', 'Z', 'Z'); if (s.E.mini) await press(s, 'y');
    await s.settle(); assert.equal(s.E.current, s.list()); assert.match(here(s), /Lay the beds/); assert.deepEqual(windows(s), ['*Agent Sessions*', '*Agent Peek*']);
    s.L.evalText('(agent-sessions--beat)'); await s.settle();
    assert.match(peek(s), /^Lay the beds out[^]*You: The south wall\n +sent/);
    assert.deepEqual(s.fake.calls.filter(c => c.method === 'POST').map(c => c.path), ['/v1/observed/o_ask/message']);
  });

  test(`${mode}: what agents say reaches the screen cut and without control characters`, async t => {
    const evil = '\u001b[31mred\u001b]0;title\u0007 \u009b2J\u0000\rover\u007f \u202etxt.exe\u202c', long = 'x'.repeat(20000), bad = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/;
    const s = await start(t, hub => {
      hub.report('o_a', { ...garden, title: 'Asks ' + evil, ...stands('needs_you', 9), pending: { kind: 'question', message: evil + long, at: ago(9) } });
      hub.report('o_b', { ...garden, title: 'Runs ' + evil, ...stands('needs_you', 8), pending: { kind: 'permission', tool: 'Bash' + evil, input: { command: evil + long }, at: ago(8) } });
      hub.report('o_c', { ...garden, title: 'Said ' + evil, harness: 'cla' + evil, ...stands('done', 7), lastMessage: evil + '\n' + long });
      hub.report('o_d', { ...garden, title: 'Does ' + evil, ...stands('working', 6, evil), doing: evil + long });
    });
    await press(s, 'SPC');
    for (const name of ['Asks', 'Runs', 'Said', 'Does']) {
      s.point(s.at(name)); await press(s, '0');
      assert.match(peek(s), /xxxx/, name);
      for (const text of [s.list().text, peek(s)]) { assert.ok(!bad.test(text), name); assert.ok(text.split('\n').every((l: string) => s.Ed.display.strWidth(l) < 120), name); }
      assert.ok(peek(s).length < 6000, name);
    }
  });

  test(`${mode}: ? shows the keys in a window of its own; the list neither removes a session nor answers a request`, async t => {
    const s = await start(t); s.point(s.at('Lay the beds'));
    await press(s, '?'); assert.equal(s.E.current.name, '*Agent List Keys*'); assert.match(s.E.current.text, /^SPC +look at it/m); await press(s, 'q');
    assert.deepEqual(windows(s), ['*Agent Sessions*']);
    for (const key of ['D', '!']) assert.equal(s.L.evalText(`(lookup-key agent-sessions-mode-map "${key}")`), false, key);
    assert.deepEqual([...s.Ed.hooks.modeLine(s.list())], ['Agents by folder', 'SPC peek · RET open · / filter · ? keys']);
    await press(s, 'q'); assert.notEqual(s.E.current, s.list());
  });

  test(`${mode}: RET opens the displayed incarnation; a replaced one only after r`, async t => {
    const s = await start(t, hub => { run(hub.add('alpha'), 2); hub.report('o_seen', { title: 'Reported work' }); });
    s.point(s.at('Reported work'));
    assert.throws(() => s.Ed.agentSessions.selected(), /The hub does not run this session/);
    await refused(() => s.run('(agent-row-open (agent-list-row (agent-list) (agent-tree-key)))'), /The hub does not run this session; agent-tree-open/);
    await press(s, 'c'); assert.equal(s.fake.calls.filter(c => c.method !== 'GET').length, 0, 'no hub action on a session it does not run');
    const epoch = s.fake.sessions.get('alpha')!.createdAt;
    s.point(s.at('alpha')); await press(s, 'RET');
    assert.deepEqual(s.opens().at(-1), ['agent-session-open', 'alpha', epoch]); assert.equal(s.E.current.meta.locals.agentSession.epoch, epoch);
    // The hub replaces alpha; this list shows the old incarnation until it is refreshed.
    await s.Ed.agentSessions.show(LIST);
    const next = Object.assign(s.fake.add('alpha'), { createdAt: epoch + 1 }); next.acp.title = 'Second life';
    s.point(s.at('alpha')); await refused(() => s.run('(agent-session-open-row)'), /replaced/);
    assert.equal(s.E.current, s.list()); assert.ok(!s.at('Second life'));
    await press(s, 'r'); s.point(s.at('Second life')); await press(s, 'l');
    assert.deepEqual(s.opens().at(-1), ['agent-session-open', 'alpha', epoch + 1]); assert.equal(s.E.current.meta.locals.agentSession.epoch, epoch + 1);
  });

  test(`${mode}: a row handle opens only the session it was given for; a stale one or a sid string opens nothing`, async t => {
    const s = await start(t, hub => { run(hub.add('first'), 2); run(hub.add('second'), 1); });
    s.L.evalText(`(define kept (agent-list-row (agent-list) "s:first"))`); s.point(s.at('second'));
    const before = s.opens().length;
    for (const x of ['"second"', '(agent-list)']) await refused(() => s.run(`(agent-row-open ${x})`), /Expected an agent session row/);
    await refused(() => s.run('(agent-list-row (agent-list) "s:third")'), /no longer listed/);
    const first = s.fake.sessions.get('first')!; Object.assign(s.fake.add('first'), { createdAt: first.createdAt + 1, updatedAt: 2 });
    await press(s, 'r'); await refused(() => s.run('(agent-row-open kept)'), /was replaced; refresh the list/);
    s.L.call('kill-buffer', [s.list()]); await refused(() => s.run('(agent-row-open kept)'), /session list was killed/);
    assert.equal(s.opens().length, before, 'the hub was never asked');
  });

  test(`${mode}: what Scheme is given is bounded, and a loud agent is one line`, async t => {
    const s = await start(t, hub => { run(hub.add('loud'), 1000).acp.title = 'line one\nline two\u0007 ' + 'z'.repeat(236) + '😀'.repeat(900); });
    const [record] = s.L.evalText('(agent-list-records (agent-list))') as unknown[][];
    assert.ok(record.every(x => typeof x !== 'string' || x.length <= 256 && !/[\u0000-\u001f]/.test(x)));
    assert.equal(s.lines().filter(l => l.includes('line one line two')).length, 1);
  });

  test(`${mode}: / of any agent by words (C-c a f) opens a helper at any depth`, async t => {
    const s = await start(t);
    for (const k of ['C-c', 'a', 'f', ...'tap flow', 'RET']) s.Ed.feedKey(k, true, undefined, true);
    await s.settle(); await s.settle();
    assert.equal(s.E.current.name, '*Session: Tap flow*');
  });

  test(`${mode}: killing the list ends its subscription; the next open starts a new one`, async t => {
    const s = await start(t, hub => { hub.add('one'); });
    const data = s.buffers.get(ROWS);
    assert.ok(data && data.name.startsWith(' '), 'the rows arrive in a hidden buffer'); assert.equal(s.owner.listOpened, true);
    s.L.call('kill-buffer', [s.list()]); await s.settle();
    assert.ok(!s.E.buffers.includes(data), 'the host retires what it subscribed to'); assert.equal(s.owner.listOpened, false);
    await s.open(); assert.ok(s.at('Work')); assert.equal(s.owner.listOpened, true);
  });
}

test('the owner: every reported agent has a row, one that ended does not work, and a peek is of the report its row is made from', async t => {
  const s = await setup(t, 'direct', hub => {
    hub.report('o_lost', { host: undefined, title: 'Without a host' }); hub.report('o_away', { host: undefined, wbSession: 'not-there', title: 'Of a session that is gone' });
    for (const [id, state] of [['o_w', 'working'], ['o_n', 'needs_you'], ['o_d', 'done']]) hub.report(id, { title: id, endedAt: ago(9), pending: { kind: 'question', message: 'Still?' }, ...stands(state, 90) });
    hub.report('o_text', { title: 'Status in words', state: 'idle', status: 'working' });
    hub.add('hub-one'); for (const n of ['first', 'second']) hub.report('o_' + n, { wbSession: 'hub-one', title: n, lastMessage: 'Said by the ' + n, ...stands('working', 5) });
  });
  await s.open(); s.owner.event('observed', s.fake.observed.get('o_text')!); await s.settle();
  const rows = new Map(s.owner.rows().map(r => [r.observedId ?? r.sid, r])), state = (id: string) => rows.get(id)?.state;
  assert.deepEqual([...rows.keys()].sort(), ['hub-one', 'o_away', 'o_d', 'o_lost', 'o_n', 'o_text', 'o_w']);
  assert.deepEqual(['o_w', 'o_n', 'o_d', 'o_text'].map(state), ['ended', 'ended', 'done', 'idle']); assert.match(s.lines()[0], /^Nobody needs you · 3 working$/);
  assert.equal(rows.get('hub-one')!.said, 'Said by the second'); assert.equal((await s.owner.peek({ sid: 'hub-one', epoch: rows.get('hub-one')!.epoch })).said, 'Said by the second');
});

test('the owner: what a hub says in the wrong type counts as not said, and its answers are cut', async t => {
  const s = await setup(t, 'direct', hub => { hub.add('hub-one'); hub.report('o_one', { title: 'Good' }); }), odd = { toString: null }, long = 'x'.repeat(1 << 20);
  await s.open();
  for (const pending of [{}, [null, 'x', { req: 1, kind: odd, title: odd, ts: odd }]]) s.owner.event('session', { ...s.fake.sessions.get('hub-one')!, state: odd, cwd: odd, updatedAt: odd, acp: { title: odd, pending } });
  s.owner.event('session', { ...s.fake.sessions.get('hub-one')!, sid: 'hub-two', acp: 'none', createdAt: odd });
  s.owner.event('observed', { id: 'o_one', title: odd, state: odd, parent: long, host: odd, status: { state: odd }, tool: { name: odd }, background: 7, lastAt: odd, pending: [], lastMessage: odd });
  s.owner.event('observed', { id: 'o_two', title: 'Two', parent: 7, status: { state: 'working', since: odd, reason: odd }, pending: { kind: 'permission', tool: odd, at: odd } });
  s.owner.event('hub', null as never); s.owner.event('hub', { status: 'up' }); await s.settle();
  assert.ok(s.at('Two')); assert.ok(JSON.stringify(s.owner.rows()).length < 5000);
  for (const r of s.owner.rows()) assert.ok(typeof r.since === 'number' && typeof r.updated === 'number' && (r.epoch === undefined || typeof r.epoch === 'number'), JSON.stringify(r));
  const request = s.owner.request;
  s.owner.request = async () => ({ steerable: 'yes', reason: long, messages: Array.from({ length: 500 }, (_, i) => ({ id: long, text: long, at: odd, more: long, agent: { state: long, at: odd, more: long }, parent: i })) });
  const peek = await s.owner.peek({ id: 'o_two' }); assert.equal(peek.steerable, false); assert.equal(peek.messages.length, 64); assert.ok(JSON.stringify(peek).length < 400_000);
  s.owner.request = async () => ({ messages: odd }); assert.deepEqual((await s.owner.peek({ id: 'o_two' })).messages, []);
  s.owner.request = request;
  // The real request, over a transport that answers so.
  const plain = Object.getPrototypeOf(s.owner).request.bind(s.owner), answers = (value: unknown) => {
    const parts = [JSON.stringify(value)]; s.owner['host'].http.open = () => ({ response: Promise.resolve({ status: 200, headers: {}, next: async () => parts.shift() ?? null }), cancel() {} }) as never;
  };
  answers({ sessions: { a: 1 } }); await assert.rejects(plain('GET', 'sessions'), /without a list of sessions/);
  answers({ sessions: [null, { sid: 'ok', acp: { pending: {} }, updatedAt: 'x' }] }); assert.deepEqual((await plain('GET', 'sessions')).sessions, [{ sid: 'ok', acp: { pending: [] } }]);
});
