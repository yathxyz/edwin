// Copied into each terminal test's private directory. No real Brain is started.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
appendFileSync('calls', JSON.stringify(args) + '\n');
const [json, command, sub] = args;
const dash = args.indexOf('--');
const positional = dash < 0 ? [] : args.slice(dash + 1);
const option = name => args.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const many = name => args.filter(a => a.startsWith(`--${name}=`)).map(a => a.slice(name.length + 3));
const out = value => console.log(JSON.stringify(value));
const refuse = why => { console.error(why); process.exit(1); };
if (json !== '--json') refuse('Expected --json');
const task = (id, number, title, props, body = null) => ({ id, kind: 'task', number, title, props, body, revision: 1, tags: ['old'], trust: 'owner', links: [] });
const note = (id, title, body) => ({ id, kind: 'note', title, body, props: {}, revision: 1, tags: [], links: [] });
const initial = [
  task('agenda-id', 1, 'Overdue agenda task', { state: 'todo', due: '2000-01-01' }),
  task('alpha-id', 2, 'Alpha next task', { state: 'next' }, 'Original task body'),
  task('beta-id', 3, 'Beta next task', { state: 'next' }),
  task('waiting-id', 4, 'Waiting task body', { state: 'waiting' }),
  task('old-done-id', 5, 'Earlier done task', { state: 'done', closed: '2026-11-02T08:00:00Z' }),
  task('new-done-id', 6, 'Latest done task', { state: 'done', closed: '2026-11-03T20:00:00Z' }),
  note('note-id', 'Recent note', 'Original note body'),
  note('linked-id', 'Outgoing note', 'Linked body opened'),
  note('back-id', 'Incoming note', 'The incoming note body'),
];
initial[1].links = [
  { rel: 'links to', id: 'linked-id', kind: 'note', title: 'Outgoing note' },
  { rel: 'linked from', id: 'back-id', kind: 'note', title: 'Incoming note' },
];
const nodes = existsSync('nodes.json') ? JSON.parse(readFileSync('nodes.json', 'utf8')) : initial;
const save = value => { writeFileSync('nodes.json', JSON.stringify(nodes)); out(value); };
const byId = id => nodes.find(n => n.id === id) || refuse('Unknown fixture reference: ' + id);
const from = option('from');
const open = n => n.kind === 'task' && !['done', 'cancelled'].includes(n.props.state);
if (command === 'whoami') out({ actor_name: 'Fixture User', trust: 'owner' });
else if (command === 'agenda') {
  const hasDate = (n, pred) => ['due', 'scheduled'].some(k => n.props[k] && pred(n.props[k].slice(0, 10)));
  out({ overdue: nodes.filter(n => open(n) && hasDate(n, d => d < from)), dated: [{ date: from, tasks: nodes.filter(n => open(n) && hasDate(n, d => d === from)) }], next: [] });
} else if (command === 'tasks') {
  const state = option('state');
  const items = state === 'open' ? nodes.filter(open) : state === 'done' ? nodes.filter(n => n.props.state === 'done') : refuse('Unknown task list');
  out({ tasks: existsSync('reorder') ? items.reverse() : items });
} else if (command === 'recent') {
  const results = nodes.filter(n => n.kind === 'note' && !['linked-id', 'back-id'].includes(n.id)).reverse().map(({ id, kind, title, tags }) => ({ id, kind, title, tags }));
  if (existsSync('reorder')) results.push({ id: 'newer-note-id', kind: 'note', title: 'New from refresh', tags: [] });
  out({ results });
} else if (command === 'show') out(byId(positional[0]));
else if (command === 'task' && sub === 'add') {
  const n = task('created-task-id', 7, positional[0], { state: option('state') || 'todo' });
  n.tags = many('tag'); nodes.push(n); save(n);
} else if (command === 'task' && sub === 'set') {
  const n = byId(positional[0]);
  if (String(n.revision) !== option('base-revision')) refuse('Wrong task revision');
  if (option('title') === 'Denied edit') {
    writeFileSync('write-started', '');
    const wait = new Int32Array(new SharedArrayBuffer(4)), end = Date.now() + 15_000;
    while (!existsSync('release-write') && Date.now() < end) Atomics.wait(wait, 0, 0, 20);
    refuse('fixture refused the title');
  }
  if (option('title') !== undefined) n.title = option('title');
  for (const key of ['state', 'priority', 'due', 'scheduled']) {
    const value = option(key);
    if (value === 'none') delete n.props[key]; else if (value !== undefined) n.props[key] = value;
  }
  n.tags = [...new Set(n.tags.filter(t => !many('untag').includes(t)).concat(many('tag')))].sort();
  if (option('body-file') === '-') {
    n.body = readFileSync(0, 'utf8');
    writeFileSync(`${n.id}.stdin`, n.body);
  }
  n.revision++;
  save(n);
} else if (command === 'add' && positional[0] === 'note') {
  const n = note('created-note-id', positional[1], readFileSync(0, 'utf8'));
  n.tags = many('tag'); nodes.push(n); save(n);
} else if (command === 'edit') {
  const n = byId(positional[0]);
  if (String(n.revision) !== option('expect-revision')) refuse('Wrong note revision');
  n.body = readFileSync(0, 'utf8');
  writeFileSync(`${n.id}.stdin`, n.body);
  n.revision++;
  save(n);
} else refuse('Unexpected argv: ' + JSON.stringify(args));
