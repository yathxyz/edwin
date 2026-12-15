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
  task('alpha-id', '20261201-151207', 'Alpha next task', { state: 'next' }, 'Original task body'),
  task('beta-id', 3, 'Beta next task', { state: 'next' }),
  task('waiting-id', 4, 'Waiting task body', { state: 'waiting' }),
  task('old-done-id', 5, 'Earlier done task', { state: 'done', closed: '2026-11-02T08:00:00Z' }),
  task('new-done-id', 6, 'Latest done task', { state: 'done', closed: '2026-11-03T20:00:00Z' }),
  note('note-id', 'Recent note', 'Original note body'),
  note('linked-id', 'Outgoing note', 'Linked body opened'),
  note('back-id', 'Incoming note', 'The incoming note body'),
];
if (existsSync('seed-today')) initial.push(task('today-id', 7, 'A task for today', { state: 'todo' }));
initial[1].links = [
  { rel: 'links to', id: 'linked-id', kind: 'note', title: 'Outgoing note' },
  { rel: 'linked from', id: 'back-id', kind: 'note', title: 'Incoming note' },
];
function gate(key) {
  if (!existsSync(`hold-${key}`)) return;
  try { writeFileSync(`held-${key}`, '', { flag: 'wx' }); }
  catch (e) { if (e.code === 'EEXIST') return; throw e; }
  const wait = new Int32Array(new SharedArrayBuffer(4)), end = Date.now() + 10_000;
  while (!existsSync(`release-${key}`) && Date.now() < end) Atomics.wait(wait, 0, 0, 10);
  if (!existsSync(`release-${key}`)) refuse(`fixture gate ${key} timed out`);
}
if (command === 'tasks') gate(option('state'));
if (command === 'edit' && option('body-file') === '-') gate('body-write');
if (command === 'task' && sub === 'set') {
  if (option('body-file') === '-') gate('body-write');
  if (option('priority') === 'none') gate(`undo-${positional[0]}`);
  if (option('title') === 'Delayed title') gate('title-write');
}
const nodes = existsSync('nodes.json') ? JSON.parse(readFileSync('nodes.json', 'utf8')) : initial;
const fields = n => ({ title: n.title, body: n.body, ...n.props });
if (existsSync('remote.json')) for (const [id, change] of Object.entries(JSON.parse(readFileSync('remote.json', 'utf8')))) {
  const n = nodes.find(node => node.id === id);
  if (!n) { nodes.splice(change.index, 0, task(id, 42, change.title, change.props)); continue; }
  if (n.revision >= change.revision) continue;
  const { props, ...rest } = change;
  (n.history ??= {})[n.revision] = fields(n);
  Object.assign(n, rest);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === null) delete n.props[key]; else n.props[key] = value;
  }
}
const save = (value, invalid = false) => {
  writeFileSync('nodes.json', JSON.stringify(nodes));
  if (invalid) console.log('unusable reply'); else out(value);
};
const byId = id => nodes.find(n => n.id === id) || refuse('Unknown fixture reference: ' + id);
const from = option('from');
const open = n => n.kind === 'task' && !['done', 'cancelled'].includes(n.props.state);
if (command === 'whoami') out({ actor_name: 'Fixture User', trust: 'owner', hiding: existsSync('journal-cleared') ? { prv: 'Only this fixture' } : {} });
else if (command === 'journal' && sub === 'list') {
  const [day] = positional, end = option('to') ?? day, limit = Number(option('limit'));
  if (!day || !Number.isInteger(limit) || limit < 1 || limit > 200) refuse('Invalid journal query');
  const entries = nodes.filter(n => n.props.journal && n.props.journal.date >= day && n.props.journal.date <= end)
    .map(n => ({ id: n.id, title: n.title, revision: n.revision, tags: n.tags, ...n.props.journal,
      occurred_at: n.props.journal.date + 'T00:00:00Z', snippet: 'Journal list snippet' }));
  out({ entries: entries.slice(0, limit), next_cursor: null });
} else if (command === 'journal' && sub === 'add') {
  if (option('body-file') !== '-') refuse('Use stdin for journal text');
  const [date] = positional, tz = option('tz'), n = note('00000000-0000-4000-8000-000000000033', date, readFileSync(0, 'utf8'));
  n.tags = many('tag'); n.props.journal = { date, tz };
  nodes.push(n); save({ id: n.id, revision: n.revision });
}
else if (command === 'agenda') {
  const hasDate = (n, pred) => ['due', 'scheduled'].some(k => n.props[k] && pred(n.props[k].slice(0, 10)));
  const today = nodes.filter(n => open(n) && (hasDate(n, d => d === from) || n.id === 'today-id'));
  out({ overdue: nodes.filter(n => open(n) && hasDate(n, d => d < from)), dated: [{ date: from, tasks: today }], next: [] });
  writeFileSync('agenda-read', '');
} else if (command === 'tasks') {
  const state = option('state');
  const items = state === 'open' ? nodes.filter(open) : state === 'done' ? nodes.filter(n => n.props.state === 'done') : refuse('Unknown task list');
  out({ tasks: existsSync('reorder') ? items.reverse() : items });
} else if (command === 'recent' || command === 'search') {
  const kind = option('kind') || 'note', q = positional[0]?.toLowerCase();
  const results = nodes.filter(n => n.kind === kind && (q ? n.title.toLowerCase().includes(q) : !['linked-id', 'back-id'].includes(n.id)))
    .reverse().map(({ id, kind, title, tags }) => ({ id, kind, title, tags }));
  if (existsSync('reorder')) results.push({ id: 'newer-note-id', kind: 'note', title: 'New from refresh', tags: [] });
  out({ results });
} else if (command === 'show') {
  const id = positional[0], n = byId(id);
  gate(`show-${id}`);
  out(n);
  writeFileSync(`show-returned-${id}-${n.revision}`, '');
}
else if (command === 'task' && sub === 'add') {
  const n = task(`created-task-${nodes.length}`, nodes.length + 1, positional[0], { state: option('state') || 'todo' });
  if (option('body-file') === '-') {
    n.body = readFileSync(0, 'utf8');
    writeFileSync(`${n.id}.stdin`, n.body);
  }
  n.tags = many('tag'); nodes.push(n); save(n, n.title === 'Unconfirmed task');
} else if (command === 'task' && sub === 'set') {
  const n = byId(positional[0]);
  if (option('title') === 'Denied edit') {
    writeFileSync('write-started', '');
    const wait = new Int32Array(new SharedArrayBuffer(4)), end = Date.now() + 10_000;
    while (!existsSync('release-write') && Date.now() < end) Atomics.wait(wait, 0, 0, 10);
    refuse('fixture refused the title');
  }
  const prior = fields(n), base = n.history?.[option('base-revision')], clashes = [];
  (n.history ??= {})[n.revision] = prior;
  function set(key, value, record) {
    if (value === undefined || base && (value ?? null) === (base[key] ?? null)) return;
    const was = prior[key] ?? null;
    if (base && was !== (base[key] ?? null)) clashes.push({ field: key, was });
    if (value === null) delete record[key]; else record[key] = value;
  }
  set('title', option('title'), n);
  for (const key of ['state', 'priority', 'due', 'scheduled']) {
    const value = option(key);
    set(key, value === 'none' ? null : value, n.props);
  }
  n.tags = [...new Set(n.tags.filter(t => !many('untag').includes(t)).concat(many('tag')))].sort();
  if (option('body-file') === '-') {
    set('body', readFileSync(0, 'utf8'), n);
    writeFileSync(`${n.id}.stdin`, n.body);
  }
  n.revision++;
  save({ ...n, clashes }, option('title') === 'Unconfirmed edit');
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
