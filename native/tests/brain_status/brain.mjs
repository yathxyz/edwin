// The second-brain program in a terminal test: the stand-in of test/fake-brain.mts, kept in a file between requests.
// Copied into each test's private directory. No real second-brain is started.
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { FakeBrain } from './fake-brain.mts';

const [command, method, path] = process.argv.slice(2), input = method === 'POST' ? readFileSync(0, 'utf8') : '';
// The test itself asks as somebody else: nothing is recorded, held, lost or refused.
const edwin = !process.env.SOMEBODY_ELSE;
if (command !== 'request') { console.error('Unexpected command'); process.exit(2); }
if (edwin) {
  appendFileSync('argv', JSON.stringify(process.argv.slice(2)) + '\n');
  appendFileSync('calls', `${method} ${path}${input && ' ' + input}\n`);
}
const kind = method === 'POST' ? 'write' : path.includes('open=1') ? 'open' : path.includes('has=resolved') ? 'done' : path.startsWith('/v1/show/') ? 'show' : 'other';
if (edwin && existsSync(`hold-${kind}`) && !existsSync(`held-${kind}`)) {
  writeFileSync(`held-${kind}`, '');
  const wait = new Int32Array(new SharedArrayBuffer(4)), end = Date.now() + 10_000;
  while (!existsSync(`release-${kind}`) && Date.now() < end) Atomics.wait(wait, 0, 0, 10);
}
const fake = new FakeBrain();
if (existsSync('brain.json')) fake.take(JSON.parse(readFileSync('brain.json', 'utf8')));
else {
  const add = (n, body) => fake.request('POST', '/v1/save', { id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, body });
  const task = (n, title, state, more) => add(n, { title, tags: ['issue', 'old'], state, ...more });
  task(1, 'Overdue agenda task', 'todo', { due: '2000-01-01' });
  add(9, { title: 'Incoming note', tags: ['note'], text: 'The incoming note body, of [Alpha](id:00000000-0000-4000-8000-000000000002)' });
  add(8, { title: 'Outgoing note', tags: ['note'], text: 'Linked body opened' });
  task(2, 'Alpha next task', 'next', { names: ['task:20261201-151207'], text: 'Original task body' });
  task(3, 'Beta next task', 'next');
  task(4, 'Waiting task body', 'waiting');
  task(5, 'Earlier done task', 'done', { resolved: '2026-11-02T08:00:00Z' });
  task(6, 'Latest done task', 'done', { resolved: '2026-11-03T20:00:00Z' });
  add(7, { title: 'Recent note', tags: ['note'], text: 'Original note body' });
  if (existsSync('seed-today')) {
    const now = new Date(), two = n => String(n).padStart(2, '0');
    task(10, 'A task for today', 'todo', { due: `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}` });
  }
}
if (existsSync('hides-nothing')) fake.key.sees = [];
const once = name => edwin && kind === 'write' && existsSync(name) && (rmSync(name), true);
if (once('refuse-write')) {
  console.log(JSON.stringify({ code: 403, answer: { error: 'fixture refused this' } }));
  process.exit(0);
}
const answer = fake.request(method, path, input ? JSON.parse(input) : undefined);
const file = `brain.json.${process.pid}`;
if (method === 'POST') { writeFileSync(file, JSON.stringify(fake.kept())); renameSync(file, 'brain.json'); }
if (edwin) writeFileSync(`read-${kind}`, '');
if (once('lose-write')) { console.error('no answer from the fixture'); process.exit(1); }
console.log(JSON.stringify(answer));
