/* Native Brain dashboard. Reads replace snapshots; writes overlay only their own rows until Brain replies. */
(function () {
'use strict';
const { Ed, L, Org, EvilCore: Evil, Brain } = globalThis;
const { E } = Ed, { CMD, intern, signal } = L;
const cli = Brain.status;
const NAME = '*Brain Status*', MODE = 'brain-status-mode';
const SECTIONS = { agenda: 'Today’s agenda', next: 'Next tasks', waiting: 'Waiting', notes: 'Recently changed notes', done: 'Recently done' } as const;
type Section = keyof typeof SECTIONS;
const sections = Object.keys(SECTIONS) as Section[];
const RECENT = 20, PAGE = 200;
type Fields = Record<string, unknown>;
type Item = (BrainTask & { kind: 'task'; updated_at?: string }) | {
  kind: 'note'; id: string; title: string; tags: string[]; revision?: number; body?: string | null;
};
interface Line { start: number; end: number; section?: Section; id?: string }
interface Anchor { line?: Line; column: number; atEnd: boolean }
interface Plan { before: Item; fields: Fields }
interface Status {
  b: EdBuffer;
  day: string;
  identity: string;
  rows: Record<Section, string[]>;
  items: Map<string, Item>;
  lines: Line[];
  folded: Set<Section>;
  errors: Partial<Record<Section, string>>;
  pending: Map<string, Item>;
  refresh: number;
  loading: boolean;
  reading: boolean;
  busy: boolean;
  refreshQueued: boolean;
  undo: Plan[];
  undoNote: string;
}
const models = new WeakMap<EdBuffer, Status>();
const linkBuffers = new WeakSet<EdBuffer>();
const drafts = new WeakMap<EdBuffer, string>();
const object = (x: unknown): x is Fields => !!x && typeof x === 'object' && !Array.isArray(x);
const stateOf = (t: BrainTask) => t.props.state || 'todo';
const closed = (t: BrainTask & { updated_at?: string }) => Date.parse(String(t.props.closed ?? t.updated_at ?? '')) || 0;
const live = (s: Status) => E.buffers.includes(s.b) && s.b.mode === MODE;

function status() {
  const s = models.get(E.current);
  if (!s || !live(s)) return signal('user-error', 'Not in Brain status');
  return s;
}

function formatItem(item: Item) {
  const parts = item.kind === 'task' ? [typeof item.number === 'number' ? `task:${item.number}` : 'task', String(stateOf(item)).toUpperCase()] : ['note'];
  if (item.kind === 'task' && item.props.priority) parts.push(`[#${item.props.priority}]`);
  parts.push(item.title || '(no title)');
  if (item.tags.length) parts.push(`:${item.tags.join(':')}:`);
  if (item.kind === 'task') for (const field of ['due', 'scheduled']) if (item.props[field]) parts.push(`${field} ${item.props[field]}`);
  return cli.oneLine(parts.join('  '));
}

function render(s: Status) {
  if (!live(s)) return;
  const b = s.b, old = s.lines;
  const anchor = (p: number) => {
    const line = old[Ed.lineNoB(b, p) - 1];
    return { line, column: line ? Math.max(0, p - line.start) : 0, atEnd: !!line && p >= line.end };
  };
  const point = anchor(b.pt), mark = b.mark === null ? null : anchor(b.mark);
  const windows = Ed.windowList().filter(w => w.buffer === b).map(w => ({ w, point: anchor(w.pt), start: anchor(w.start) }));
  let text = '';
  const lines: Line[] = [];
  const line = (content: string, section?: Section, id?: string) => {
    lines.push({ start: text.length, end: text.length + content.length, section, id });
    text += content + '\n';
  };
  line(`Brain · ${s.identity}${s.loading ? ' · Refreshing…' : ''}   [? keys]`);
  for (const section of sections) {
    const ids = s.rows[section], folded = s.folded.has(section), err = s.errors[section];
    line(`${folded ? '▸' : '▾'} ${SECTIONS[section]} (${ids.length})${err ? ' ! ' + cli.oneLine(err) : ''}`, section);
    if (!folded) for (const id of ids) {
      const optimistic = s.pending.get(id), item = optimistic || s.items.get(id)!;
      line(`  ${formatItem(item)}${optimistic ? '  [saving…]' : ''}`, section, id);
    }
  }
  function relocate(a: Anchor) {
    const { line, column, atEnd } = a;
    const inSection = (l: Line) => l.section === line?.section;
    const same = (l: Line) => l.id === line?.id;
    const to = lines.find(l => inSection(l) && same(l))
      || (line?.id !== undefined && lines.find(same)) || lines.find(l => inSection(l) && l.id === undefined) || lines[0];
    return atEnd && to.id !== undefined && to.id === line?.id ? to.end : Math.min(to.end, to.start + column);
  }
  const nextPoint = relocate(point), nextMark = mark && relocate(mark);
  if (b.text !== text) b.text = text;
  s.lines = lines;
  b.pt = nextPoint;
  b.mark = nextMark;
  for (const { w, point, start } of windows) {
    w.pt = w === E.sel ? b.pt : relocate(point);
    w.start = relocate(start);
  }
  b.modified = false;
  Ed.scheduleRender();
}

function tasks(value: unknown, key: string) {
  if (!Array.isArray(value)) return signal('user-error', `Brain did not return ${key}`);
  return cli.tasksOf(value).filter(t => t.id && Number.isSafeInteger(t.revision)).map(t => ({ ...t, kind: 'task' as const }));
}

async function refresh(s: Status) {
  if (s.busy || s.reading) { s.refreshQueued = true; return; }
  if (!cli.enabled()) return signal('user-error', 'Brain status requires the local Brain CLI');
  s.reading = true;
  s.refreshQueued = false;
  try { await loadSnapshot(s); }
  finally { s.reading = false; resumeRefresh(s); }
}

function resumeRefresh(s: Status) {
  if (s.refreshQueued && !s.reading && !s.busy && live(s))
    void refresh(s).catch(e => { Ed.message(Ed.errorText(e)); Ed.scheduleRender(); });
}

async function loadSnapshot(s: Status) {
  const generation = ++s.refresh, day = Org.strftime('%F', Org.ORG.now());
  s.loading = true;
  render(s);
  const failed = (err: unknown, ...group: Section[]) => {
    for (const section of group) s.errors[section] = Ed.errorText(err);
  };
  // Settle independently so an unavailable identity or one unsupported list does not erase other sections.
  const [identity, agenda, open, notes, done] = await Promise.allSettled([
    cli.identity().then(value => {
      if (!object(value) || typeof value.actor_name !== 'string' || !value.actor_name.trim())
        return signal('user-error', 'Brain did not report an identity');
      return cli.oneLine(value.actor_name + (typeof value.trust === 'string' ? ` (${value.trust})` : ''));
    }),
    cli.request('brain-agenda', { from: day, days: 1 }).then(value => {
      const dates = object(value) ? value.dated : null;
      if (!Array.isArray(dates)) return signal('user-error', 'Brain did not return an agenda');
      const today = dates.find(d => object(d) && d.date === day);
      return [...tasks((value as Fields).overdue, 'overdue tasks'), ...(today ? tasks(today.tasks, 'dated tasks') : [])];
    }),
    cli.request('brain-tasks', { state: 'open', limit: PAGE }).then(value => tasks(object(value) && value.tasks, 'open tasks')),
    cli.request('brain-titles', { q: '', kind: 'note', limit: RECENT }).then(value => {
      if (!object(value) || !Array.isArray(value.results)) return signal('user-error', 'Brain did not return recent notes');
      return value.results.filter(n => object(n) && n.kind === 'note' && typeof n.id === 'string' && n.id && typeof n.title === 'string')
        .slice(0, RECENT).map(n => ({ kind: 'note' as const, id: n.id as string, title: n.title as string,
          tags: Array.isArray(n.tags) ? n.tags.filter((tag: unknown): tag is string => typeof tag === 'string') : [] }));
    }),
    cli.request('brain-tasks', { state: 'done', limit: PAGE }).then(value => tasks(object(value) && value.tasks, 'done tasks')
      .filter(t => stateOf(t) === 'done').sort((a, b) => closed(b) - closed(a)).slice(0, RECENT)),
  ]);
  if (!live(s) || s.refresh !== generation) return;
  s.loading = false;
  const items = new Map<string, Item>();
  function replace(section: Section, rows: Item[]) {
    delete s.errors[section];
    s.rows[section] = [...new Set(rows.map(item => {
      if (item.kind === 'note' || (items.get(item.id)?.revision ?? -1) <= item.revision) items.set(item.id, item);
      return item.id;
    }))];
  }
  s.identity = identity.status === 'fulfilled' ? identity.value : cli.oneLine(Ed.errorText(identity.reason));
  if (agenda.status === 'fulfilled') { s.day = day; replace('agenda', agenda.value); }
  else failed(agenda.reason, 'agenda');
  if (open.status === 'fulfilled') {
    replace('next', open.value.filter(t => stateOf(t) === 'next'));
    replace('waiting', open.value.filter(t => stateOf(t) === 'waiting'));
  } else failed(open.reason, 'next', 'waiting');
  if (notes.status === 'fulfilled') replace('notes', notes.value); else failed(notes.reason, 'notes');
  if (done.status === 'fulfilled') replace('done', done.value); else failed(done.reason, 'done');
  // Keep the last snapshot of a section that could not refresh, but prefer a newer copy of any shared item.
  for (const section of sections) for (const id of s.rows[section]) if (!items.has(id)) items.set(id, s.items.get(id)!);
  s.items = items;
  render(s);
}

function start(name: string, run: () => Promise<unknown>): false {
  // The command loop awaits any promise returned by a command. Start the work now, but do not return it.
  E.noUndo = true;
  void run().catch(e => { Ed.message(`${name}: ${Ed.errorText(e)}`); Ed.scheduleRender(); });
  return false;
}

function targets(s: Status, several: boolean) {
  const b = s.b, visual = Evil.stateOf(b) === 'visual';
  const lo = several && b.markActive && b.mark !== null ? Math.min(b.pt, b.mark) : b.pt;
  const hi = several && b.markActive && b.mark !== null ? Math.max(b.pt, b.mark) + (visual ? 1 : 0) : b.pt;
  const first = Ed.lineNoB(b, lo) - 1, last = Ed.lineNoB(b, Math.max(lo, hi - 1)) - 1;
  const ids = [...new Set(s.lines.slice(first, last + 1).flatMap(l => l.id === undefined ? [] : [l.id]))];
  if (!ids.length) return signal('user-error', 'No Brain item selected');
  return ids;
}

function existing(s: Status, id: string) {
  const item = s.items.get(id);
  if (!item) return signal('user-error', 'That item is no longer in Brain status');
  return item;
}

function ready(s: Status) {
  if (!live(s)) signal('user-error', 'Open Brain status before saving this change');
  if (!cli.enabled()) signal('user-error', 'Brain status requires the local Brain CLI');
  if (s.busy) signal('user-error', 'A Brain status write is already running');
}

function patched(before: Item, fields: Fields): Item {
  const title = typeof fields.title === 'string' ? fields.title : before.title;
  const body = typeof fields.body === 'string' ? fields.body : before.body;
  if (before.kind === 'note') return { ...before, title, body: typeof body === 'string' ? body : null };
  const props = { ...before.props };
  for (const field of ['state', 'priority', 'due', 'scheduled']) if (Object.hasOwn(fields, field)) props[field] = fields[field];
  const add = (fields.add_tags as string[] | undefined) || [], remove = (fields.remove_tags as string[] | undefined) || [];
  const tags = add.length || remove.length ? [...new Set([...before.tags.filter(t => !remove.includes(t)), ...add])].sort() : before.tags;
  return { ...before, title, body, tags, props };
}

function inverse(before: Item, after: Item, fields: Fields) {
  const back: Fields = {};
  if ('body' in fields && (before.body ?? '') !== (after.body ?? '')) back.body = before.body ?? '';
  if (before.kind === 'task' && after.kind === 'task') {
    if ('title' in fields && before.title !== after.title) back.title = before.title;
    if ('state' in fields && stateOf(before) !== stateOf(after)) back.state = stateOf(before);
    for (const k of ['priority', 'due', 'scheduled']) if (k in fields && (before.props[k] ?? null) !== (after.props[k] ?? null)) back[k] = before.props[k] ?? null;
    const added = fields.add_tags as string[] | undefined, removed = fields.remove_tags as string[] | undefined;
    const add = removed?.filter(t => before.tags.includes(t) && !after.tags.includes(t));
    const remove = added?.filter(t => !before.tags.includes(t) && after.tags.includes(t));
    if (add?.length) back.add_tags = add;
    if (remove?.length) back.remove_tags = remove;
  }
  return back;
}

function place(s: Status, item: Item, fields: Fields | null) {
  s.items.set(item.id, item);
  function show(section: Section, yes: boolean, recent = false) {
    const ids = s.rows[section], at = ids.indexOf(item.id);
    if (at >= 0 && (!yes || recent)) ids.splice(at, 1);
    if (yes && (at < 0 || recent)) {
      if (recent) { ids.unshift(item.id); ids.splice(RECENT); }
      else ids.push(item.id);
    }
  }
  if (item.kind === 'note') { show('notes', true, true); return; }
  const state = stateOf(item);
  // Do not reclassify an agenda occurrence on an unrelated write; the server owns that query.
  if (!fields || 'state' in fields || 'due' in fields || 'scheduled' in fields) {
    const dated = ['due', 'scheduled'].some(k => typeof item.props[k] === 'string' && item.props[k].slice(0, 10) <= s.day);
    show('agenda', state !== 'done' && state !== 'cancelled' && dated);
  }
  show('next', state === 'next');
  show('waiting', state === 'waiting');
  show('done', state === 'done', !s.rows.done.includes(item.id));
}

function taskReply(value: unknown, id?: string) {
  const t = tasks([value], 'a saved task')[0];
  if (!t || (id !== undefined && t.id !== id)) return signal('user-error', 'Brain did not confirm the saved task');
  return t;
}

function noteReply(value: unknown, predicted: Item & { kind: 'note' }, id?: string) {
  if (!object(value) || typeof value.id !== 'string' || !value.id || (id !== undefined && value.id !== id)
      || typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision))
    return signal('user-error', 'Brain did not confirm the saved note');
  return { ...predicted, id: value.id, revision: value.revision,
    title: typeof value.title === 'string' ? value.title : predicted.title,
    body: typeof value.body === 'string' || value.body === null ? value.body : predicted.body,
    tags: Array.isArray(value.tags) ? value.tags.filter((t): t is string => typeof t === 'string') : predicted.tags };
}

function begin(s: Status) {
  ready(s);
  s.busy = true;
  if (s.loading) s.refreshQueued = true;
  s.refresh++;
  s.loading = false;
}

function finish(s: Status) {
  s.busy = false;
  s.pending.clear();
  render(s);
  resumeRefresh(s);
}

async function change(s: Status, plans: Plan[], undo = false, saved?: (item: Item) => void) {
  begin(s);
  const back: Plan[] = [], failedUndos: Plan[] = [], reports: string[] = [], irreversible: string[] = [];
  let succeeded = 0;
  try {
    if (undo) for (const { before } of plans) {
      // Note edits already compare the expected revision in the CLI. Tasks only have a merge base.
      if (before.kind === 'note') continue;
      const latest = await cli.node(before.id);
      if (latest.id !== before.id || latest.revision !== before.revision)
        return signal('user-error', `Cannot undo ${cli.oneLine(before.title)}: its revision changed`);
    }
    for (const { before, fields } of plans) {
      s.pending.set(before.id, patched(s.items.get(before.id) || before, fields));
    }
    render(s);
    // A batch is not atomic in Brain. Confirm or roll back each id independently, using bounded concurrency.
    for (const plan of plans) {
      const { before, fields } = plan;
      try {
        const value = before.kind === 'task'
          ? await cli.request('brain-task-set', { ...fields, base_revision: before.revision }, before.id)
          : await cli.request('brain-note-set', { ...fields, expect_revision: before.revision }, before.id);
        const after = before.kind === 'task' ? taskReply(value, before.id) : noteReply(value, { ...before, body: fields.body as string }, before.id);
        place(s, after, fields);
        succeeded++;
        const clash = cli.replacedText(value);
        if (clash) reports.push(cli.oneLine(before.title) + clash);
        if (!undo) {
          const repeating = before.kind === 'task' && fields.state === 'done' && (before.props.recur || (after.kind === 'task' && stateOf(after) !== 'done'));
          if (repeating || clash) irreversible.push(cli.oneLine(before.title));
          else {
            const fieldsBack = inverse(before, after, fields);
            if (Object.keys(fieldsBack).length) back.push({ before: after, fields: fieldsBack });
          }
        }
        saved?.(after);
      } catch (e) {
        if (undo) failedUndos.push(plan);
        reports.push(`${cli.oneLine(before.title)}: ${Ed.errorText(e)}`);
      } finally {
        s.pending.delete(before.id);
        render(s);
      }
    }
    if (undo) { s.undo = failedUndos; s.undoNote = 'Nothing to undo'; }
    else if (succeeded) {
      s.undo = back;
      s.undoNote = irreversible.length ? `Cannot undo: ${irreversible.join(', ')} (recurrence or concurrent edits)` : 'Nothing to undo';
    }
    Ed.message([`${undo ? 'Undid' : 'Saved'} ${succeeded}/${plans.length} Brain item(s)`, ...reports,
      ...(irreversible.length ? [s.undoNote] : [])].join(' — '));
  } finally { finish(s); }
}

async function create(s: Status, kind: Item['kind'], title: string) {
  const tags = kind === 'task' ? cli.namedTags() : [];
  begin(s);
  const section = kind === 'task' ? 'next' : 'notes';
  const optimistic: Item = kind === 'task' ? { kind, id: '', title, tags, props: { state: 'next' }, number: null, revision: 0, trust: '' }
    : { kind, id: '', title, tags };
  s.pending.set('', optimistic);
  s.rows[section].unshift('');
  render(s);
  try {
    const after = optimistic.kind === 'task'
      ? taskReply(await cli.request('brain-task-add', { title, state: 'next', ...(tags.length ? { tags } : {}) }))
      : noteReply(await cli.request('brain-note-add', { title, body: '' }), optimistic);
    s.rows[section].shift();
    for (const line of s.lines) if (line.id === '') line.id = after.id;
    place(s, after, null);
    s.undo = [];
    s.undoNote = 'Brain CLI does not expose deletion; creation cannot be undone';
    Ed.message(`Added Brain ${kind}: ${cli.oneLine(after.title)}`);
  } finally {
    if (s.rows[section][0] === '') s.rows[section].shift();
    finish(s);
  }
}

function selectedFrom(s: Status) {
  const w = E.sel;
  // Do not steal focus if the user left this window while Brain was answering.
  return () => live(s) && E.sel === w && w?.buffer === s.b && !E.mini;
}

async function editBody(s: Status, item: Item) {
  const selected = selectedFrom(s), existingDraft = E.buffers.find(b => drafts.get(b) === item.id);
  if (existingDraft && (existingDraft.modified || existingDraft.saving)) { Ed.setWindowBuffer(existingDraft); return; }
  const n = await cli.node(item.id);
  if (!selected()) return;
  if (existingDraft && (existingDraft.modified || existingDraft.saving)) { Ed.setWindowBuffer(existingDraft); return; }
  if (n.id !== item.id || !Number.isSafeInteger(n.revision)) return signal('user-error', 'Brain did not return this item and its revision');
  if (item.kind === 'note' && n.props && Object.hasOwn(n.props, 'sources'))
    return signal('user-error', 'This note is projected from a file; use RET to visit the source');
  let before: Item = item.kind === 'task' ? { ...item, props: n.props || {}, title: n.title, body: n.body, revision: n.revision }
    : { ...item, title: n.title, body: n.body, revision: n.revision };
  const b = existingDraft ?? Ed.getBufferCreate(L.call('generate-new-buffer-name', [`*Brain body: ${cli.oneLine(n.title)}*`]) as string);
  if (!existingDraft) Ed.switchMajorMode(b, 'markdown-mode');
  if (b.text !== (n.body ?? '')) {
    const point = b.pt;
    b.text = n.body ?? '';
    b.pt = Math.min(point, b.rope.length);
    b.undo = []; b.redo = [];
  }
  Ed.markSaved(b);
  drafts.set(b, item.id);
  b.brainBodySave = () => {
    const body = b.text;
    if (body === (before.body ?? '')) { Ed.markSaved(b); Ed.message('No Brain body changes'); return false; }
    const current = Ed.getBuffer(NAME), owner = current && models.get(current);
    if (!owner) return signal('user-error', 'Open Brain status before saving this draft');
    ready(owner);
    return start('Brain body', async () => {
      b.saving = true;
      try { await change(owner, [{ before, fields: { body } }], false, after => {
        before = after;
        if (b.text === body) Ed.markSaved(b); else b.modified = true;
      }); } finally { b.saving = false; }
    });
  };
  Ed.setWindowBuffer(b);
  Ed.message('C-x C-s saves this body to Brain');
  Ed.scheduleRender();
}

interface MenuEntry { key: string; command: string; label: string }
const menu: MenuEntry[] = [];
const keymap = new Ed.Keymap(MODE + '-keys'), linksMap = new Ed.Keymap('brain-status-links');
const visualMap = new Ed.Keymap('brain-status-visual');
const previousMaps = Ed.hooks.stateMaps;
Ed.hooks.stateMaps = b => {
  const maps = previousMaps?.(b) || [];
  const state = Evil.stateOf(b);
  if (models.has(b) && b.mode === MODE) {
    if (state === 'visual') return [visualMap, keymap, ...maps];
    if (state === null || state === 'emacs' || state === 'motion') return [keymap, ...maps];
  }
  if (linkBuffers.has(b) && b.mode === 'brain-mode' && state !== 'normal') return [linksMap, ...maps];
  return maps;
};
Ed.defineKey(linksMap, 'RET', intern('brain-status-follow-link'));
Ed.defineKey(linksMap, 'q', intern('quit-window'));
CMD('brain-status-follow-link', '', '', 'Follow the link on this row of a Brain status link list.', () => {
  const b = E.current, w = E.sel;
  if (!linkBuffers.has(b)) return signal('user-error', 'Not in a Brain status link list');
  const row = Ed.bol(b.rope, b.pt), col = b.rope.slice(row, Ed.eol(b.rope, row)).indexOf('[[');
  const link = col < 0 ? null : Org.linkAt(b, row + col);
  if (!link?.target.startsWith('brain:')) return signal('user-error', 'No Brain link on this line');
  return start('Brain link', async () => {
    await Brain.open(link.target.slice(6), () => E.sel === w && w?.buffer === b && !E.mini);
    Ed.scheduleRender();
  });
});
for (const key of ['ESC', 'C-g']) Ed.defineKey(visualMap, key, intern('%brain-status-exit-visual'));
CMD('%brain-status-exit-visual', '', '', 'Return from a Brain status region to Motion state.', () => {
  Evil.setState(E.current, 'motion');
  return false;
});
Ed.MODE_NAMES[MODE] = 'Brain Status';

function command(key: string, suffix: string, label: string, run: () => SchemeValue | Promise<SchemeValue>) {
  const name = `brain-status-${suffix}`;
  menu.push({ key, command: name, label });
  CMD(name, '', '', `${label} in Brain status.`, run);
  L.put(intern(name), 'evil-repeat', intern('abort'));
  Ed.defineKey(keymap, key, intern(name));
}

CMD('brain-status', '', '', 'Open the local Brain CLI dashboard.', () => {
  if (!cli.enabled()) return signal('user-error', 'Brain status requires the local Brain CLI');
  const b = Ed.getBufferCreate(NAME);
  let s = models.get(b);
  if (!s || b.mode !== MODE) {
    Ed.switchMajorMode(b, MODE);
    b.evilState = 'motion'; b.readOnly = true;
    s = { b, identity: 'Identity not loaded', day: Org.strftime('%F', Org.ORG.now()), folded: new Set(),
      rows: { agenda: [], next: [], waiting: [], notes: [], done: [] }, items: new Map(), lines: [], errors: {}, pending: new Map(),
      refresh: 0, loading: false, reading: false, busy: false, refreshQueued: false, undo: [], undoNote: 'Nothing to undo' };
    models.set(b, s);
  }
  const window = Ed.windowFor(b);
  if (window) Ed.selectWindow(window); else Ed.setWindowBuffer(b);
  return start('Brain refresh', () => refresh(s));
});
L.put(intern('brain-status'), 'evil-repeat', intern('abort'));
command('TAB', 'fold', 'Fold or unfold section', () => {
  const s = status(), section = s.lines[Ed.lineNoB(s.b, s.b.pt) - 1]?.section;
  if (section === undefined) return signal('user-error', 'No section on this line');
  if (!s.folded.delete(section)) s.folded.add(section);
  E.noUndo = true;
  render(s);
  return false;
});
command('g', 'refresh', 'Refresh', () => { const s = status(); return start('Brain refresh', () => refresh(s)); });

function editTask(key: string, name: string, label: string, read: (first: BrainTask) => Fields | Promise<Fields>) {
  command(key, name, label, async () => {
    const s = status();
    ready(s);
    const ids = targets(s, true), first = existing(s, ids[0]);
    if (first.kind !== 'task' || ids.some(id => existing(s, id).kind !== 'task'))
      return signal('user-error', 'Select tasks only; the Brain CLI cannot change note titles or tags');
    const fields = await read(first);
    const plans = ids.map(id => ({ before: existing(s, id), fields }))
      .filter(({ before }) => Object.keys(inverse(before, patched(before, fields), fields)).length);
    if (!plans.length) { Ed.message('No Brain changes'); return false; }
    if (Evil.stateOf(s.b) === 'visual') Evil.setState(s.b, 'motion');
    s.b.markActive = false;
    return start('Brain write', () => change(s, plans));
  });
}
editTask('x', 'done', 'Mark done', () => ({ state: 'done' }));
editTask('t', 'state', 'Change state', async () => {
  const states: Record<string, string> = { t: 'todo', n: 'next', w: 'waiting', h: 'hold', s: 'someday', c: 'cancelled' };
  const key = await Org.keyOf('State: [t]odo [n]ext [w]aiting [h]old [s]omeday [c]ancelled ', Object.keys(states));
  return { state: states[key] };
});
editTask('p', 'priority', 'Set priority', async () => {
  const key = await Org.keyOf('Priority: [a] [b] [c]; SPC clears ', ['a', 'b', 'c', 'A', 'B', 'C', ' ']);
  return { priority: key === ' ' ? null : key.toUpperCase() };
});
for (const [key, name, field] of [['d', 'due', 'due'], ['s', 'schedule', 'scheduled']]) {
  editTask(key, name, `Set or clear ${field} date`, async () => {
    const value = (await Ed.readMini(`${field}: +3d, mon, YYYY-MM-DD; blank clears: `, '', null, { kind: 'org-date' })).trim();
    if (!value) return { [field]: null };
    const date = Org.parseDate(value);
    if (!date) return signal('user-error', `Not a date: ${value}`);
    const day = Org.strftime('%F', date.date);
    if (/^\d{4}-\d{2}-\d{2}$/.test(value) && value !== day) return signal('user-error', `Not a date: ${value}`);
    return { [field]: day + (date.time ? `T${date.time}` : '') };
  });
}
editTask(':', 'tag', 'Add or remove tags', async () => {
  const add: string[] = [], remove: string[] = [];
  for (const word of (await Ed.readMini('Tags (+tag -tag): ', '')).toLowerCase().split(/\s+/).filter(Boolean)) {
    const tag = word.replace(/^[+-]/, '');
    if (!tag) return signal('user-error', `No tag in ${word}`);
    (word.startsWith('-') ? remove : add).push(tag);
  }
  return { ...(add.length ? { add_tags: add } : {}), ...(remove.length ? { remove_tags: remove } : {}) };
});
editTask('e', 'title', 'Edit title', async t => {
  const title = (await Ed.readMini('Title: ', cli.oneLine(t.title))).trim();
  if (!title) return signal('user-error', 'No title');
  return { title };
});
command('b', 'body', 'Edit body', () => {
  const s = status(), item = existing(s, targets(s, false)[0]);
  return start('Brain body', () => editBody(s, item));
});
for (const [key, kind] of [['a', 'task'], ['n', 'note']] as const) command(key, `add-${kind}`, `Add ${kind}`, async () => {
  const s = status();
  ready(s);
  const title = (await Ed.readMini(`New ${kind} title: `, '')).trim();
  if (!title) return signal('user-error', 'No title');
  return start('Brain add', () => create(s, kind, title));
});
command('u', 'undo', 'Undo last Brain change', () => {
  const s = status();
  ready(s);
  if (!s.undo.length) return signal('user-error', s.undoNote);
  return start('Brain undo', () => change(s, s.undo, true));
});
command('RET', 'open', 'Open item', () => {
  const s = status(), id = targets(s, false)[0], selected = selectedFrom(s);
  if (!id) return signal('user-error', 'This item is still being created');
  return start('Brain open', async () => { await Brain.open(id, selected); Ed.scheduleRender(); });
});
for (const [key, name, label] of [['o', 'follow', 'Follow outgoing link'], ['l', 'backlinks', 'Show backlinks']]) {
  command(key, name, label, () => {
    const s = status(), id = targets(s, false)[0], selected = selectedFrom(s);
    if (!id) return signal('user-error', 'This item is still being created');
    return start(`Brain ${name}`, async () => {
      const n = await cli.node(id);
      if (!selected()) return;
      const links = n.links.filter(l => (l.rel === 'linked from') === (name === 'backlinks'));
      if (!links.length) return signal('user-error', `No ${name === 'backlinks' ? 'backlinks' : 'outgoing links'}`);
      if (links.length === 1 && name === 'follow') await Brain.open(links[0].id, selected);
      else {
        const b = cli.showLinks(`*Brain ${name}*`, `${label}: ${n.title}`, links);
        linkBuffers.add(b);
        Ed.popToBuffer(b, true);
      }
      Ed.scheduleRender();
    });
  });
}
command('q', 'quit', 'Quit window', () => L.call('quit-window', []));
command('?', 'help', 'Show this menu', async () => {
  status();
  const b = Ed.getBufferCreate(' *Brain status keys*');
  const options = menu.filter(entry => entry.key !== '?');
  const labels = options.map(({ key, label }) => `${key.padEnd(4)} ${label}`.padEnd(33));
  const rows = ['Brain status keys   (ESC or C-g dismiss)', ''];
  for (let i = 0; i < labels.length; i += 2) rows.push(labels.slice(i, i + 2).join('').trimEnd());
  b.text = rows.join('\n') + '\n'; b.readOnly = true; b.modified = false; b.pt = 0;
  const w = Ed.splitWindow(E.sel, 'below');
  Ed.setWindowBuffer(b, w);
  let key: string;
  try { key = await Ed.readKeySeq('Brain action: '); }
  finally { Ed.deleteWindow(w); }
  if (key === 'ESC' || key === 'C-g') return false;
  const action = options.find(entry => entry.key === key);
  if (!action) return signal('user-error', `No Brain action for ${key}`);
  return Ed.callInteractively(intern(action.command));
});
})();
