/* The Brain dashboard (*Brain Status*), on the desktop's Brain CLI only. Its commands, keys and lines are Scheme
   (brain-agenda.scm); here are its reads, which replace snapshots, and its writes, which overlay only their own
   rows until Brain replies. */
(function () {
'use strict';
const { Ed, L, EvilCore: Evil, Brain } = globalThis;
const { E } = Ed, H = Ed.hooks, { CMD, intern, signal } = L;
const cli = Brain.status, { open } = Brain, { TEXT } = cli, changeFields = cli.fields;
const NAME = '*Brain Status*', MODE = 'brain-status-mode';
const SECTIONS = { agenda: 'Today’s agenda', next: 'Next tasks', waiting: 'Waiting', notes: 'Recently changed notes', done: 'Recently done' } as const;
type Section = keyof typeof SECTIONS;
const sections = Object.keys(SECTIONS) as Section[];
const RECENT = 20, PAGE = 200;
type Fields = Record<string, unknown>;
type Item = (BrainTask & { kind: 'task'; updated_at?: string }) | {
  kind: 'note'; id: string; title: string; tags: string[]; revision?: number; body?: string | null;
};
interface Line { start: number; end: number; section?: Section; id?: string; task?: boolean }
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
  reading: Promise<void> | null;
  regionEpoch: number;
  reselect: boolean;
  refreshQueued: boolean;
  undo: Plan[];
  undoNote: string;
  /* A change's answer was lost: no change until the dashboard is read again. */
  lost: boolean;
  /* Stops the reads under way: a dashboard that is killed stops them. */
  stops: Set<() => void>;
}
const models = new WeakMap<EdBuffer, Status>();
const linkBuffers = new WeakSet<EdBuffer>();
let activeWrite: Status | null = null;
const object = (x: unknown): x is Fields => !!x && typeof x === 'object' && !Array.isArray(x);
const stateOf = (t: BrainTask) => t.props.state || 'todo';
const closed = (t: BrainTask & { updated_at?: string }) => Date.parse(String(t.props.closed ?? t.updated_at ?? '')) || 0;
const live = (s: Status) => E.buffers.includes(s.b) && s.b.mode === MODE;

function status() {
  const s = models.get(E.current);
  if (!s || !live(s)) return signal('user-error', 'Not in Brain status');
  return s;
}

/* The host's own line for ITEM, for when brain-status-item-line fails. */
function formatItem(item: Item) {
  const parts = item.kind === 'task' ? [cli.refOfTask(item), String(stateOf(item)).toUpperCase()] : ['note'];
  if (item.kind === 'task' && item.props.priority) parts.push(`[#${item.props.priority}]`);
  parts.push(item.title || '(no title)');
  if (item.tags.length) parts.push(`:${item.tags.join(':')}:`);
  if (item.kind === 'task') for (const field of ['due', 'scheduled']) if (item.props[field]) parts.push(`${field} ${item.props[field]}`);
  return cli.oneLine(parts.join('  '));
}

function render(s: Status) {
  if (!live(s)) return;
  const b = s.b, old = s.lines;
  const selected = taskRegion(s);
  const anchor = (p: number) => {
    const line = old[Ed.lineNoB(b, p) - 1];
    return { line, column: line ? Math.max(0, p - line.start) : 0, atEnd: !!line && p >= line.end };
  };
  const point = anchor(b.pt), mark = b.mark === null ? null : anchor(b.mark);
  const windows = Ed.windowList().filter(w => w.buffer === b).map(w => ({ w, point: anchor(w.pt), start: anchor(w.start) }));
  let text = '';
  const lines: Line[] = [];
  const line = (content: string, section?: Section, id?: string, task?: boolean) => {
    lines.push({ start: text.length, end: text.length + content.length, section, id, task });
    text += content + '\n';
  };
  line(`Brain · ${s.identity}${s.loading ? ' · Refreshing…' : ''}   [? keys]`);
  for (const section of sections) {
    const ids = s.rows[section], folded = s.folded.has(section), err = s.errors[section];
    const said = err === undefined ? false : cli.oneLine(err);
    line(laid('brain-status-heading', JSON.stringify([section, ids.length, folded, said]), () => [intern(section), ids.length, folded, said],
      () => `${folded ? '▸' : '▾'} ${SECTIONS[section]} (${ids.length})${said ? ' ! ' + said : ''}`), section);
    if (!folded) for (const id of ids) {
      const optimistic = s.pending.get(id), item = optimistic || s.items.get(id)!;
      line(`  ${laid('brain-status-item-line', itemKey(item), () => [itemData(item)], () => formatItem(item))}${optimistic ? '  [saving…]' : ''}`,
        section, id, !!id && item.kind === 'task');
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
  for (const l of layouts.values()) if (l.now.size > 4 * lines.length + 256) { l.was = l.now; l.now = new Map(); }
  const nextPoint = relocate(point), nextMark = mark && relocate(mark);
  if (b.text !== text) b.text = text;
  s.lines = lines;
  b.pt = nextPoint;
  b.mark = nextMark;
  if (selected) {
    const now = taskRegion(s);
    if (!now || selected.size !== now.size || [...selected].some(id => !now.has(id))) {
      s.regionEpoch++;
      s.reselect = true;
      if (Evil.stateOf(b) === 'visual') Evil.setState(b, 'motion');
      b.markActive = false;
    }
  }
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
  if (activeWrite || s.reading) { s.refreshQueued = true; render(s); return; }
  if (!cli.enabled()) return signal('user-error', 'Brain status requires the local Brain CLI');
  s.refreshQueued = false;
  s.reading = loadSnapshot(s);
  try { await s.reading; }
  finally { s.reading = null; resumeRefresh(s); }
}

function resumeRefresh(s: Status) {
  if (s.refreshQueued && !s.reading && !activeWrite && live(s))
    void refresh(s).catch(e => { Ed.message(Ed.errorText(e)); Ed.scheduleRender(); });
}

async function loadSnapshot(s: Status) {
  const generation = ++s.refresh, day = L.S.str(L.call('journal-day-string'));
  s.loading = true;
  render(s);
  const failed = (err: unknown, ...group: Section[]) => {
    for (const section of group) s.errors[section] = Ed.errorText(err);
  };
  // Settle independently so an unavailable identity or one unsupported list does not erase other sections.
  const stop = (cancel: () => void) => { s.stops.add(cancel); };
  const [identity, agenda, open, notes, done] = await Promise.allSettled([
    cli.identity(stop).then(value => {
      if (!object(value) || typeof value.actor_name !== 'string' || !value.actor_name.trim())
        return signal('user-error', 'Brain did not report an identity');
      return cli.oneLine(value.actor_name + (typeof value.trust === 'string' ? ` (${value.trust})` : ''));
    }),
    cli.request('brain-agenda', { from: day, days: 1 }, undefined, stop).then(value => {
      const dates = object(value) ? value.dated : null;
      if (!Array.isArray(dates)) return signal('user-error', 'Brain did not return an agenda');
      const today = dates.find(d => object(d) && d.date === day);
      return [...tasks((value as Fields).overdue, 'overdue tasks'), ...(today ? tasks(today.tasks, 'dated tasks') : [])];
    }),
    cli.request('brain-tasks', { state: 'open', limit: PAGE }, undefined, stop).then(value => tasks(object(value) && value.tasks, 'open tasks')),
    cli.request('brain-titles', { q: '', kind: 'note', limit: RECENT }, undefined, stop).then(value => {
      if (!object(value) || !Array.isArray(value.results)) return signal('user-error', 'Brain did not return recent notes');
      return value.results.filter(n => object(n) && n.kind === 'note' && typeof n.id === 'string' && n.id && typeof n.title === 'string')
        .slice(0, RECENT).map(n => ({ kind: 'note' as const, id: n.id as string, title: n.title as string,
          tags: Array.isArray(n.tags) ? n.tags.filter((tag: unknown): tag is string => typeof tag === 'string') : [] }));
    }),
    cli.request('brain-tasks', { state: 'done', limit: PAGE }, undefined, stop).then(value => tasks(object(value) && value.tasks, 'done tasks')),
  ]);
  if (s.refresh === generation) s.stops.clear();
  if (!live(s) || s.refresh !== generation) return;
  s.loading = false;
  // Only a read of every section, begun after the lost answer (begin() dropped any read under way), lets changes through.
  if ([agenda, open, notes, done].every(r => r.status === 'fulfilled')) s.lost = false;
  const items = new Map<string, Item>();
  function newest(rows: Item[]) {
    for (const item of rows) {
      const previous = items.get(item.id) ?? s.items.get(item.id);
      items.set(item.id, previous && (previous.revision ?? -1) > (item.revision ?? -1) && item.kind === 'task' ? previous : item);
    }
  }
  for (const result of [agenda, open, done, notes]) if (result.status === 'fulfilled') newest(result.value);
  function replace(section: Section, rows: Item[]) {
    delete s.errors[section];
    s.rows[section] = [...new Set(rows.map(item => item.id))];
  }
  s.identity = identity.status === 'fulfilled' ? identity.value : cli.oneLine(Ed.errorText(identity.reason));
  if (agenda.status === 'fulfilled') { s.day = day; replace('agenda', agenda.value); }
  else failed(agenda.reason, 'agenda');
  if (open.status === 'fulfilled') {
    replace('next', open.value);
    replace('waiting', open.value);
  } else failed(open.reason, 'next', 'waiting');
  if (notes.status === 'fulfilled') replace('notes', notes.value); else failed(notes.reason, 'notes');
  if (done.status === 'fulfilled') replace('done', done.value); else failed(done.reason, 'done');
  // Keep the last snapshot of a section that could not refresh, but prefer a newer copy of any shared item.
  for (const section of sections) {
    s.rows[section] = s.rows[section].filter(id => {
      const item = items.get(id) ?? s.items.get(id);
      if (!item || item.kind === 'task' && !belongs(section, item, s.day)) return false;
      items.set(id, item);
      return true;
    });
  }
  s.rows.done.sort((a, b) => closed(items.get(b) as BrainTask) - closed(items.get(a) as BrainTask));
  s.rows.done.splice(RECENT);
  s.items = items;
  render(s);
}

function start(name: string, run: () => Promise<unknown>): false {
  // The command loop awaits any promise returned by a command. Start the work now, but do not return it.
  E.noUndo = true;
  void run().catch(e => { Ed.message(`${name}: ${Ed.errorText(e)}`); Ed.scheduleRender(); });
  return false;
}

/* The task lines of the region, or null without one. */
function regionLines(s: Status): Line[] | null {
  const b = s.b, visual = Evil.stateOf(b) === 'visual';
  if (!b.markActive || b.mark === null || !visual && b.mark === b.pt) return null;
  const lo = Math.min(b.pt, b.mark), hi = Math.max(b.pt, b.mark) + (visual ? 1 : 0);
  const first = Ed.lineNoB(b, lo) - 1, last = Ed.lineNoB(b, Math.max(lo, hi - 1)) - 1;
  return s.lines.slice(first, last + 1).filter(row => row.task && row.id);
}
function taskRegion(s: Status): Set<string> | null {
  const lines = regionLines(s);
  return lines && new Set(lines.map(row => row.id!));
}

function itemAt(s: Status) {
  const id = s.lines[Ed.lineNoB(s.b, s.b.pt) - 1]?.id;
  if (id === undefined) return signal('user-error', 'No Brain item selected');
  if (!id) return signal('user-error', 'This item is still being created');
  return id;
}

function existing(s: Status, id: string) {
  const item = s.items.get(id);
  if (!item) return signal('user-error', 'That item is no longer in Brain status');
  return item;
}

function ready(s: Status) {
  if (!live(s)) signal('user-error', 'Open Brain status before saving this change');
  if (!cli.enabled()) signal('user-error', 'Brain status requires the local Brain CLI');
  if (activeWrite) signal('user-error', 'A Brain status write is already running');
  if (s.lost) signal('user-error', 'Brain may have made the last change; g reads the dashboard again before another');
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

function belongs(section: Section, task: BrainTask, day: string) {
  const state = stateOf(task);
  if (section === 'notes') return false;
  if (section !== 'agenda') return state === section;
  return state !== 'done' && state !== 'cancelled' && ['due', 'scheduled'].some(key => {
    const value = task.props[key];
    return typeof value === 'string' && value.slice(0, 10) <= day;
  });
}

function place(s: Status, item: Item) {
  const previous = s.items.get(item.id);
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
  if (!previous || previous.kind !== 'task' || ['state', 'due', 'scheduled'].some(key => previous.props[key] !== item.props[key]))
    s.refreshQueued = true;
  // Only the authoritative agenda can add an occurrence; remove one known to be obsolete now.
  if (!belongs('agenda', item, s.day)) show('agenda', false);
  for (const section of ['next', 'waiting', 'done'] as const)
    show(section, belongs(section, item, s.day), section === 'done' && !s.rows.done.includes(item.id));
}

function taskReply(value: unknown, id?: string) {
  const t = tasks([value], 'a saved task')[0];
  if (!t || (id !== undefined && t.id !== id)) throw new BrainWriteError('Brain did not confirm the saved task', true);
  return t;
}

function noteReply(value: unknown, predicted: Item & { kind: 'note' }, id?: string) {
  if (!object(value) || typeof value.id !== 'string' || !value.id || (id !== undefined && value.id !== id)
      || typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision))
    throw new BrainWriteError('Brain did not confirm the saved note', true);
  return { ...predicted, id: value.id, revision: value.revision,
    title: typeof value.title === 'string' ? value.title : predicted.title,
    body: typeof value.body === 'string' || value.body === null ? value.body : predicted.body,
    tags: Array.isArray(value.tags) ? value.tags.filter((t): t is string => typeof t === 'string') : predicted.tags };
}

function begin(s: Status) {
  ready(s);
  activeWrite = s;
  if (s.loading) s.refreshQueued = true;
  s.refresh++;
  s.loading = false;
}

function finish(s: Status) {
  activeWrite = null;
  s.pending.clear();
  render(s);
  resumeRefresh(s);
  const current = Ed.getBuffer(NAME), reopened = current && models.get(current);
  if (reopened && reopened !== s) resumeRefresh(reopened);
}

function bodyConflict(b: EdBuffer, text: string) {
  const current = Ed.getBufferCreate(`*brain current: ${b.name}*`);
  Ed.switchMajorMode(current, 'markdown-mode');
  current.text = text; current.pt = 0; current.readOnly = true;
  current.modified = false; Ed.clearUndo(current);
  if (E.sel?.buffer === b && !E.mini) Ed.popToBuffer(current, false);
  return current.name;
}

function taskFieldsMatch(before: BrainTask, latest: BrainTask, fields: Fields) {
  if (before.revision !== latest.revision) return false;
  return Object.keys(fields).every(key => {
    if (key === 'body') return (before.body ?? '') === (latest.body ?? '');
    if (key === 'title') return before.title === latest.title;
    if (key === 'add_tags' || key === 'remove_tags')
      return (fields[key] as string[]).every(tag => before.tags.includes(tag) === latest.tags.includes(tag));
    return (before.props[key] ?? null) === (latest.props[key] ?? null);
  });
}


async function change(s: Status, plans: Plan[], undo = false, draft?: EdBuffer, saved?: (item: Item) => void) {
  begin(s);
  const back: Plan[] = [], failedUndos: Plan[] = [], reports: string[] = [], irreversible: string[] = [];
  let succeeded = 0, unknown = false;
  try {
    for (const { before, fields } of plans) s.pending.set(before.id, patched(s.items.get(before.id) || before, fields));
    render(s);
    // Check each guarded task immediately before its own merge, not before the batch.
    for (const plan of plans) {
      const { before, fields } = plan;
      let sent = false;
      try {
        if (before.kind === 'task' && (undo || 'body' in fields)) {
          const latest = taskReply(await cli.node(before.id), before.id);
          if (!taskFieldsMatch(before, latest, fields)) {
            place(s, latest);
            throw new BrainWriteError('Brain task changed since it was seen; no write sent', false,
              'body' in fields ? (typeof latest.body === 'string' ? latest.body : '') : undefined);
          }
        }
        sent = true;
        const value = before.kind === 'task'
          ? await cli.change(before, fields)
          : await cli.write('brain-note-set', { ...fields, expect_revision: before.revision }, before.id);
        const after = before.kind === 'task' ? taskReply(value, before.id) : noteReply(value, { ...before, body: fields.body as string }, before.id);
        place(s, after);
        const clash = cli.replacedText(value);
        if (clash) {
          let report = cli.oneLine(before.title) + clash;
          const replaced = object(value) && Array.isArray(value.clashes) ? value.clashes.find(c => object(c) && c.field === 'body') : undefined;
          if (draft) {
            draft.modified = true;
            if (replaced && (typeof replaced.was === 'string' || replaced.was === null))
              report += `; replaced body in ${bodyConflict(draft, replaced.was ?? '')}`;
          }
          reports.push(report);
          irreversible.push(cli.oneLine(before.title));
          if (undo || draft) continue;
        }
        succeeded++;
        if (!undo && !clash) {
          const repeating = before.kind === 'task' && fields.state === 'done' && (before.props.recur || (after.kind === 'task' && stateOf(after) !== 'done'));
          if (repeating) irreversible.push(cli.oneLine(before.title));
          else {
            const fieldsBack = inverse(before, after, fields);
            if (Object.keys(fieldsBack).length) back.push({ before: after, fields: fieldsBack });
          }
        }
        saved?.(after);
      } catch (e) {
        const message = e instanceof BrainWriteError ? e.message : Ed.errorText(e);
        let report = `${cli.oneLine(before.title)}: ${message}`;
        if (draft) draft.modified = true;
        if (sent && e instanceof BrainWriteError && e.unknownOutcome) {
          // As on the agenda: nothing is sent again, and nothing more changes, until the dashboard is read again.
          unknown = true;
          s.lost = true;
          s.refreshQueued = true;
          report += '; Brain may have made it; nothing changes until the dashboard is read again';
        } else if (undo) failedUndos.push(plan);
        if (draft && e instanceof BrainWriteError && e.currentBody !== undefined)
          report += `; current body in ${bodyConflict(draft, e.currentBody)}`;
        reports.push(report);
      } finally {
        s.pending.delete(before.id);
        render(s);
      }
    }
    if (undo) { s.undo = failedUndos; s.undoNote = 'Nothing to undo'; }
    else if (succeeded || irreversible.length || unknown) {
      s.undo = back;
      s.undoNote = irreversible.length ? `Cannot undo: ${irreversible.join(', ')} (recurrence or concurrent edits)`
        : unknown ? 'Cannot undo a write with an unknown outcome' : 'Nothing to undo';
    }
    Ed.message([`${undo ? 'Undid' : 'Saved'} ${succeeded}/${plans.length} Brain item(s)`, ...reports,
      ...(!undo && irreversible.length ? [s.undoNote] : [])].join(' — '));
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
      ? taskReply(await cli.write('brain-task-add', { title, state: 'next', ...(tags.length ? { tags } : {}) }))
      : noteReply(await cli.write('brain-note-add', { title, body: '' }), optimistic);
    s.rows[section].shift();
    for (const line of s.lines) if (line.id === '') line.id = after.id;
    place(s, after);
    s.undo = [];
    s.undoNote = 'Brain CLI does not expose deletion; creation cannot be undone';
    Ed.message(`Added Brain ${kind}: ${cli.oneLine(after.title)}`);
  } catch (e) {
    if (!(e instanceof BrainWriteError)) throw e;
    if (!e.unknownOutcome) return signal('user-error', e.message);
    s.rows[section].shift();
    s.pending.delete('');
    s.undo = [];
    s.undoNote = 'Cannot undo a creation with an unknown outcome';
    render(s);
    Ed.message(`Brain creation outcome unknown: ${e.message}; checking status before retry`);
    await s.reading;
    const current = Ed.getBuffer(NAME), displayed = current && models.get(current);
    if (displayed && live(displayed)) {
      displayed.refreshQueued = false;
      await loadSnapshot(displayed);
    }
    Ed.message(`Brain creation outcome unknown: ${e.message}; ${displayed && live(displayed) && !displayed.errors[section]
      ? 'check refreshed status before retrying; a retry can duplicate it'
      : 'could not confirm in status; refresh before retrying'}`);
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

function enableBodySave(b: EdBuffer, opened: Item) {
  if (b.brainBody || b.brainNote?.journal) return;
  let baseline = opened;
  b.brainBody = { id: opened.id, save() {
    if (b.saving) return signal('user-error', 'Brain save in progress');
    const body = b.text, note = b.brainNote;
    const before = note ? { ...baseline, title: note.title, revision: note.revision, body: note.body } : baseline;
    if (body === (before.body ?? '')) { Ed.markSaved(b); Ed.message('No Brain body changes'); return false; }
    const current = Ed.getBuffer(NAME), owner = current && models.get(current);
    if (!owner) return signal('user-error', 'Open Brain status before saving this draft');
    ready(owner);
    return start('Brain body', async () => {
      b.saving = true;
      try { await change(owner, [{ before, fields: { body } }], false, b, after => {
        baseline = after;
        if (note) { note.revision = after.revision!; note.body = body; }
        if (b.text === body) Ed.markSaved(b); else { Ed.invalidateSaved(b); b.modified = true; }
      }); } finally { b.saving = false; }
    });
  } };
}

async function editBody(s: Status, item: Item) {
  const selected = selectedFrom(s);
  if (item.kind === 'task') {
    const existing = cli.draft(item.id);
    if (existing?.brainBody) { Ed.setWindowBuffer(existing); return; }
  }
  const n = await cli.node(item.id);
  if (!selected()) return;
  if (n.id !== item.id || !Number.isSafeInteger(n.revision)) return signal('user-error', 'Brain did not return this item and its revision');
  if (item.kind === 'note') {
    if (n.props && Object.hasOwn(n.props, 'sources')) return signal('user-error', 'This note is projected from a file; use RET to visit the source');
    const display = await cli.prepareNoteDraft(n);
    if (!selected()) return;
    const b = display();
    if (b.brainNote?.journal) { Ed.scheduleRender(); return; }
    enableBodySave(b, { kind: 'note', id: n.id, title: n.title, tags: n.tags ?? [], revision: n.revision, body: n.body });
  } else {
    const liveDraft = cli.draft(item.id);
    if (liveDraft) { Ed.setWindowBuffer(liveDraft); Ed.scheduleRender(); return; }
    const b = Ed.freshBuffer(`*Brain body: ${cli.oneLine(n.title)}*`);
    Ed.registerBuffer(b);
    Ed.switchMajorMode(b, 'markdown-mode');
    b.text = n.body ?? ''; b.pt = 0;
    Ed.clearUndo(b); Ed.markSaved(b);
    enableBodySave(b, taskReply(n, item.id));
    if (E.booted) Ed.runHookSafely('buffer-list-update-hook', []);
    Ed.setWindowBuffer(b);
  }
  Ed.message('C-x C-s saves this body to Brain');
  Ed.scheduleRender();
}

/* What Scheme's line procedures gave, by what each line shows, while each is the same procedure: those used
   lately, and before them, so a draw lays out only what changed, and at most a few times what it shows is kept. A procedure that fails or gives what is
   not a line of text is reported once, and the host's own line shown instead. */
const layouts = new Map<string, { by: SchemeValue; was: Map<string, string>; now: Map<string, string>; failed: boolean }>();
function laid(name: string, key: string, args: () => SchemeValue[], fallback: () => string) {
  const by = L.get(name);
  let l = layouts.get(name);
  if (!l || l.by !== by) layouts.set(name, l = { by, was: new Map(), now: new Map(), failed: false });
  let text = l.now.get(key) ?? l.was.get(key);
  if (text !== undefined) { l.now.set(key, text); return text; }
  try {
    const v = L.call(name, args());
    if (typeof v !== 'string' || v.length > TEXT * 2) return signal('wrong-type-argument', `${name} did not give a line of at most ${TEXT * 2} characters`, v);
    text = cli.oneLine(v);
  } catch (e) {
    if (!l.failed) { l.failed = true; Ed.message(`${name}: ${Ed.errorText(e)}; Brain status shows its own lines`); }
    text = fallback();
  }
  l.now.set(key, text);
  return text;
}
/* An item as brain-status-item-line is given it (and its line kept by itemKey, what it shows): #(KIND REF STATE PRIORITY TITLE TAGS DUE SCHEDULED), KIND task or
   note and the rest strings, "" for none, but TAGS a list of strings. */
const itemKey = (item: Item) => {
  const task = item.kind === 'task' ? item : null;
  return JSON.stringify([item.kind, task && cli.refOfTask(task), task && stateOf(task), task?.props.priority, item.title, item.tags, task?.props.due, task?.props.scheduled]);
};
function itemData(item: Item): SchemeValue {
  const text = (v: unknown) => (typeof v === 'string' ? cli.oneLine(v).slice(0, TEXT) : '');
  const task = item.kind === 'task' ? item : null;
  return [intern(item.kind), task ? cli.refOfTask(task) : '', task ? String(stateOf(task)) : '', text(task?.props.priority), text(item.title),
    L.listOf(item.tags.slice(0, 64).map(text)), text(task?.props.due), text(task?.props.scheduled)];
}

/* The tasks a dashboard command was pressed on, issued here: Scheme hands it back and cannot make one. */
class StatusPick implements SchemeForeign {
  readonly s: Status; readonly shown: Item[]; readonly sections: Section[]; readonly epoch: number;
  constructor(s: Status, shown: Item[], sections: Section[], epoch: number) { this.s = s; this.shown = shown; this.sections = sections; this.epoch = epoch; }
  __print() { return '#<brain-status-pick>'; }
}
/* A section that could not be read keeps its rows to look at; they take no change until it is read again. */
function readable(s: Status, sections: Section[]) {
  const failed = sections.find(section => s.errors[section] !== undefined);
  if (failed) signal('user-error', `${SECTIONS[failed]} could not be read; g reads it again before its rows can change`);
}
const prim = (name: string, args: string, doc: string, run: (args: SchemeValue[]) => SchemeValue) => L.D(name, args, `${doc} (internal).`, run);
prim('%brain-status-show', '', 'Show the dashboard, made the first time, and read it again', () => {
  if (!cli.enabled()) return signal('user-error', 'Brain status requires the local Brain CLI');
  const b = Ed.getBufferCreate(NAME);
  let s = models.get(b);
  if (!s || b.mode !== MODE) {
    Ed.switchMajorMode(b, MODE);
    b.evilState = 'motion'; b.readOnly = true;
    s = { b, identity: 'Identity not loaded', day: L.S.str(L.call('journal-day-string')), folded: new Set(),
      rows: { agenda: [], next: [], waiting: [], notes: [], done: [] }, items: new Map(), lines: [], errors: {}, pending: new Map(), refresh: 0,
      loading: false, reading: null, regionEpoch: 0, reselect: false, refreshQueued: false, undo: [], undoNote: 'Nothing to undo', lost: false, stops: new Set() };
    models.set(b, s);
  }
  const window = Ed.windowFor(b), shown = s;
  if (window) Ed.selectWindow(window); else Ed.setWindowBuffer(b);
  return start('Brain refresh', () => refresh(shown));
});
const killed = H.bufferKilled;
H.bufferKilled = b => {
  const s = models.get(b);
  if (s) { s.refresh++; for (const stop of s.stops) stop(); s.stops.clear(); }
  killed?.(b);
};
prim('%brain-status-refresh', '', 'Read the dashboard again', () => { const s = status(); return start('Brain refresh', () => refresh(s)); });
prim('%brain-status-fold', '', 'Fold or unfold the section at point', () => {
  const s = status(), section = s.lines[Ed.lineNoB(s.b, s.b.pt) - 1]?.section;
  if (section === undefined) return signal('user-error', 'No section on this line');
  if (!s.folded.delete(section)) s.folded.add(section);
  E.noUndo = true;
  render(s);
  return false;
});
prim('%brain-status-ready', '', 'Refuse unless the dashboard is current and no write of it is under way', () => { ready(status()); return false; });
prim('%brain-status-pick', '', 'The tasks of the region, or the task at point, as #(PICK COUNT TITLE), TITLE that of the only one or #f', () => {
  const s = status();
  ready(s);
  const region = regionLines(s);
  if (s.reselect && !region) return signal('user-error', 'Brain selection changed; reselect tasks before writing');
  const lines = region ?? [s.lines[Ed.lineNoB(s.b, s.b.pt) - 1]].filter(Boolean);
  const ids = region ? [...new Set(region.map(l => l.id!))] : [itemAt(s)];
  const shown = ids.map(id => existing(s, id)).filter(t => t.kind === 'task');
  if (!shown.length) return signal('user-error', 'No task selected; the Brain CLI cannot change note titles or tags');
  const sections = [...new Set(lines.map(l => l.section!).filter(Boolean))];
  readable(s, sections);
  s.reselect = false;
  return [new StatusPick(s, shown, sections, s.regionEpoch), shown.length, shown.length === 1 ? cli.oneLine(shown[0].title).slice(0, TEXT) : false];
});
prim('%brain-status-change', 'PICK FIELDS', 'Change the tasks of PICK with FIELDS, an alist, each against the revision it showed', ([p, f]) => {
  if (!(p instanceof StatusPick)) return signal('wrong-type-argument', 'Expected the tasks a Brain status key was pressed on', p);
  const s = p.s, fields = changeFields(f);
  if ('body' in fields) return signal('user-error', 'b edits a body in its own buffer');
  ready(s);
  if (s.regionEpoch !== p.epoch) return signal('user-error', 'Brain selection changed; reselect tasks before writing');
  readable(s, p.sections);
  const plans = p.shown.map(old => {
    const before = existing(s, old.id);
    if ('title' in fields && old.title !== before.title) return signal('user-error', 'Brain title changed while prompting; start the edit again');
    return { before, fields };
  }).filter(({ before }) => Object.keys(inverse(before, patched(before, fields), fields)).length);
  if (!plans.length) { Ed.message('No Brain changes'); return false; }
  if (Evil.stateOf(s.b) === 'visual') Evil.setState(s.b, 'motion');
  s.b.markActive = false;
  return start('Brain write', () => change(s, plans));
});
prim('%brain-status-add', 'KIND TITLE', 'Add a task (KIND task) or a held note (KIND note) titled TITLE', ([kind, title]) => {
  const s = status();
  if (kind !== intern('task') && kind !== intern('note')) return signal('wrong-type-argument', 'Expected task or note', kind);
  const t = typeof title === 'string' && title.length <= TEXT ? title.trim() : signal('wrong-type-argument', `Expected a title of at most ${TEXT} characters`, title);
  if (!t) return signal('user-error', 'No title');
  ready(s);
  return start('Brain add', () => create(s, (kind as SchemeSym).name as Item['kind'], t));
});
prim('%brain-status-undo', '', 'Undo the last change made from the dashboard', () => {
  const s = status();
  ready(s);
  if (!s.undo.length) return signal('user-error', s.undoNote);
  return start('Brain undo', () => change(s, s.undo, true));
});
prim('%brain-status-body', '', 'Edit the body of the item at point', () => {
  const s = status(), item = existing(s, itemAt(s));
  return start('Brain body', () => editBody(s, item));
});
prim('%brain-status-visit', '', 'Open the item at point', () => {
  const s = status(), id = itemAt(s), selected = selectedFrom(s);
  return start('Brain open', async () => { await open(id, selected); Ed.scheduleRender(); });
});
prim('%brain-status-links', 'BACK', 'Follow the link of the item at point, or list its links; with BACK true its backlinks', ([back]) => {
  const s = status(), id = itemAt(s), selected = selectedFrom(s), name = back === false ? 'follow' : 'backlinks';
  return start(`Brain ${name}`, async () => {
    const n = await cli.node(id);
    if (!selected()) return;
    const links = n.links.filter(l => (l.rel === 'linked from') === (back !== false));
    if (!links.length) return signal('user-error', `No ${back === false ? 'outgoing links' : 'backlinks'}`);
    if (links.length === 1 && back === false) await open(links[0].id, selected);
    else {
      const b = cli.showLinks(`*Brain ${name}*`, `${back === false ? 'Follow outgoing link' : 'Show backlinks'}: ${n.title}`, links);
      linkBuffers.add(b);
      Ed.popToBuffer(b, true);
    }
    Ed.scheduleRender();
  });
});
CMD('%brain-status-exit-visual', '', '', 'Return from a Brain status region to Motion state.', () => { Evil.setState(E.current, 'motion'); return false; });
const linksMap = new Ed.Keymap('brain-status-links'), previousMaps = H.stateMaps;
H.stateMaps = b => {
  const maps = previousMaps?.(b) || [];
  return linkBuffers.has(b) && b.mode === 'brain-mode' && Evil.stateOf(b) !== 'normal' ? [linksMap, ...maps] : maps;
};
Ed.defineKey(linksMap, 'RET', intern('brain-status-follow-link'));
Ed.defineKey(linksMap, 'q', intern('quit-window'));
CMD('brain-status-follow-link', '', '', 'Follow the link on this row of a Brain status link list.', () => {
  const b = E.current, w = E.sel;
  if (!linkBuffers.has(b)) return signal('user-error', 'Not in a Brain status link list');
  const link = cli.linkOnLine(b);
  if (!link?.target.startsWith('brain:')) return signal('user-error', 'No Brain link on this line');
  return start('Brain link', async () => {
    await open(link.target.slice(6), () => E.sel === w && w?.buffer === b && !E.mini);
    Ed.scheduleRender();
  });
});
})();
