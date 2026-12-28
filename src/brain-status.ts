/* The second-brain dashboard (*second-brain status*). Its commands, keys and lines are Scheme
   (brain-agenda.scm); here are its reads, which replace snapshots, and its writes, which overlay only their own
   rows until second-brain replies. */
(function () {
'use strict';
const { Ed, L, EvilCore: Evil, Brain } = globalThis;
const { E } = Ed, H = Ed.hooks, { CMD, intern, signal } = L;
const brain = Brain.status, { open } = Brain, { TEXT, stateOf } = brain, changeFields = brain.fields;
const NAME = '*second-brain status*', MODE = 'second-brain-status-mode';
const SECTIONS = { agenda: 'Today’s agenda', next: 'Next tasks', waiting: 'Waiting', notes: 'Recently changed', done: 'Recently done' } as const;
type Section = keyof typeof SECTIONS;
const sections = Object.keys(SECTIONS) as Section[];
const RECENT = 20, DONE = 200;
type Fields = Record<string, unknown>;
type Item = (BrainTask & { kind: 'task' }) | { kind: 'note'; id: string; title: string; tags: string[]; base: number };
interface Line { start: number; end: number; section?: Section; id?: string; task?: boolean }
interface Anchor { line?: Line; column: number; atEnd: boolean }
type Task = Item & { kind: 'task' };
interface Plan { before: Task; fields: Fields }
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
  /* Stops the reads under way: a dashboard that is killed stops them. */
  stops: Set<() => void>;
}
const models = new WeakMap<EdBuffer, Status>();
const linkBuffers = new WeakSet<EdBuffer>();
let activeWrite: Status | null = null;
const closed = (t: BrainTask) => Date.parse(String(t.view.resolved ?? '')) || 0;
const live = (s: Status) => E.buffers.includes(s.b) && s.b.mode === MODE;

function status() {
  const s = models.get(E.current);
  if (!s || !live(s)) return signal('user-error', 'Not in second-brain status');
  return s;
}

/* The host's own line for ITEM, for when brain-status-item-line fails. */
function formatItem(item: Item) {
  const parts = item.kind === 'task' ? [item.ref, stateOf(item).toUpperCase()] : ['note'];
  if (item.kind === 'task' && item.view.priority) parts.push(`[#${item.view.priority}]`);
  parts.push(item.title || '(no title)');
  if (item.tags.length) parts.push(`:${item.tags.join(':')}:`);
  if (item.kind === 'task') for (const field of ['due', 'scheduled']) if (item.view[field]) parts.push(`${field} ${item.view[field]}`);
  return brain.oneLine(parts.join('  '));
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
  line(`second-brain · ${s.identity}${s.loading ? ' · Refreshing…' : ''}   [? keys]`);
  for (const section of sections) {
    const ids = s.rows[section], folded = s.folded.has(section), err = s.errors[section];
    const said = err === undefined ? false : brain.oneLine(err);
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

const tasks = (list: BrainTask[]) => list.map(t => ({ ...t, kind: 'task' as const }));

async function refresh(s: Status) {
  if (activeWrite || s.reading) { s.refreshQueued = true; render(s); return; }
  if (!brain.enabled()) return signal('user-error', 'This frame cannot reach second-brain: use desktop `edwin`, or a frame attached to edwind');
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
  // Settle independently so an unavailable identity or one failed list does not erase other sections.
  const stop = (cancel: () => void) => { s.stops.add(cancel); };
  const [identity, open, notes, done] = await Promise.allSettled([
    brain.identity(stop).then(brain.oneLine),
    brain.openTasks(stop).then(tasks),
    brain.notes(RECENT, stop).then(rows => rows.map(({ id, title, tags, base }) => ({ kind: 'note' as const, id, title, tags, base }))),
    brain.doneTasks(DONE, stop).then(tasks),
  ]);
  if (s.refresh === generation) s.stops.clear();
  if (!live(s) || s.refresh !== generation) return;
  s.loading = false;
  const items = new Map<string, Item>();
  function newest(rows: Item[]) {
    for (const item of rows) {
      const previous = items.get(item.id) ?? s.items.get(item.id);
      items.set(item.id, previous && previous.kind === item.kind && previous.base > item.base ? previous : item);
    }
  }
  for (const result of [open, done, notes]) if (result.status === 'fulfilled') newest(result.value);
  function replace(section: Section, rows: Item[]) {
    delete s.errors[section];
    s.rows[section] = [...new Set(rows.map(item => item.id))];
  }
  s.identity = identity.status === 'fulfilled' ? identity.value : brain.oneLine(Ed.errorText(identity.reason));
  if (open.status === 'fulfilled') {
    s.day = day;
    replace('agenda', tasks(brain.upTo(open.value, day)));
    replace('next', tasks(brain.inOrder(open.value)));
    replace('waiting', tasks(brain.inOrder(open.value)));
  } else failed(open.reason, 'agenda', 'next', 'waiting');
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
  return id ?? signal('user-error', 'No second-brain item selected');
}

function existing(s: Status, id: string) {
  const item = s.items.get(id);
  if (!item) return signal('user-error', 'That item is no longer in second-brain status');
  return item;
}

function ready(s: Status) {
  if (!live(s)) signal('user-error', 'Open second-brain status before saving this change');
  if (!brain.enabled()) signal('user-error', 'This frame cannot reach second-brain: use desktop `edwin`, or a frame attached to edwind');
  if (activeWrite) signal('user-error', 'A second-brain status write is already running');
}

const patched = (before: Task, fields: Fields): Task => ({ ...brain.changed(before, fields), kind: 'task' });

/* The fields that take AFTER, made from BEFORE with FIELDS, back to it. */
function inverse(before: Task, after: Task, fields: Fields) {
  const back: Fields = {};
  for (const k of ['title', 'state', 'resolved', 'priority', 'due', 'scheduled', 'waiting_on'])
    if ((k in fields || k === 'resolved' && 'state' in fields) && (before.view[k] ?? null) !== (after.view[k] ?? null)) back[k] = before.view[k] ?? null;
  const add = (fields.remove_tags as string[] | undefined)?.filter(t => before.tags.includes(t) && !after.tags.includes(t));
  const remove = (fields.add_tags as string[] | undefined)?.filter(t => !before.tags.includes(t) && after.tags.includes(t));
  if (add?.length) back.add_tags = add;
  if (remove?.length) back.remove_tags = remove;
  return back;
}

function belongs(section: Section, task: BrainTask, day: string) {
  const state = stateOf(task);
  if (section === 'notes') return false;
  if (section !== 'agenda') return state === section;
  return state !== 'done' && state !== 'cancelled' && ['due', 'scheduled'].some(key => {
    const value = task.view[key];
    return typeof value === 'string' && value.slice(0, 10) <= day;
  });
}

function place(s: Status, item: Task) {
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
  if (!previous || previous.kind !== 'task' || ['state', 'due', 'scheduled'].some(key => previous.view[key] !== item.view[key]))
    s.refreshQueued = true;
  // Only the authoritative agenda can add an occurrence; remove one known to be obsolete now.
  if (!belongs('agenda', item, s.day)) show('agenda', false);
  for (const section of ['next', 'waiting', 'done'] as const)
    show(section, belongs(section, item, s.day), section === 'done' && !s.rows.done.includes(item.id));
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

/* Each change goes against what its row was read as. One second-brain does not take is reported and not sent again; the
   dashboard is then read again. */
async function change(s: Status, plans: Plan[], undo = false) {
  begin(s);
  const back: Plan[] = [], failed: Plan[] = [], reports: string[] = [];
  try {
    for (const { before, fields } of plans) {
      const now = s.items.get(before.id);
      s.pending.set(before.id, patched(now?.kind === 'task' ? now : before, fields));
    }
    render(s);
    for (const plan of plans) {
      const { before, fields } = plan, title = brain.oneLine(before.title);
      try {
        const { task, also } = await brain.change(before, fields), after: Task = { ...task, kind: 'task' };
        place(s, after);
        if (also) reports.push(title + also);
        back.push({ before: after, fields: inverse(before, after, fields) });
      } catch (e) {
        failed.push(plan);
        s.refreshQueued = true;
        reports.push(`${title}: ${Ed.errorText(e)}`);
      } finally {
        s.pending.delete(before.id);
        render(s);
      }
    }
    if (undo) s.undo = failed;
    else if (back.length) s.undo = back;
    Ed.message([`${undo ? 'Undid' : 'Saved'} ${back.length}/${plans.length} second-brain item(s)`, ...reports].join(' — '));
  } finally { finish(s); }
}

function selectedFrom(s: Status) {
  const w = E.sel;
  // Do not steal focus if the user left this window while second-brain was answering.
  return () => live(s) && E.sel === w && w?.buffer === s.b && !E.mini;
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
    text = brain.oneLine(v);
  } catch (e) {
    if (!l.failed) { l.failed = true; Ed.message(`${name}: ${Ed.errorText(e)}; second-brain status shows its own lines`); }
    text = fallback();
  }
  l.now.set(key, text);
  return text;
}
/* An item as brain-status-item-line is given it (and its line kept by itemKey, what it shows): #(KIND REF STATE PRIORITY TITLE TAGS DUE SCHEDULED), KIND task or
   note and the rest strings, "" for none, but TAGS a list of strings. */
const itemKey = (item: Item) => {
  const task = item.kind === 'task' ? item : null;
  return JSON.stringify([item.kind, task && task.ref, task && stateOf(task), task?.view.priority, item.title, item.tags, task?.view.due, task?.view.scheduled]);
};
function itemData(item: Item): SchemeValue {
  const text = (v: unknown) => (typeof v === 'string' ? brain.oneLine(v).slice(0, TEXT) : '');
  const task = item.kind === 'task' ? item : null;
  return [intern(item.kind), task ? task.ref : '', task ? stateOf(task) : '', text(task?.view.priority), text(item.title),
    L.listOf(item.tags.slice(0, 64).map(text)), text(task?.view.due), text(task?.view.scheduled)];
}

/* The tasks a dashboard command was pressed on, issued here: Scheme hands it back and cannot make one. */
class StatusPick implements SchemeForeign {
  readonly s: Status; readonly shown: Task[]; readonly sections: Section[]; readonly epoch: number;
  constructor(s: Status, shown: Task[], sections: Section[], epoch: number) { this.s = s; this.shown = shown; this.sections = sections; this.epoch = epoch; }
  __print() { return '#<brain-status-pick>'; }
}
/* A section that could not be read keeps its rows to look at; they take no change until it is read again. */
function readable(s: Status, sections: Section[]) {
  const failed = sections.find(section => s.errors[section] !== undefined);
  if (failed) signal('user-error', `${SECTIONS[failed]} could not be read; g reads it again before its rows can change`);
}
const prim = (name: string, args: string, doc: string, run: (args: SchemeValue[]) => SchemeValue) => L.D(name, args, `${doc} (internal).`, run);
prim('%brain-status-show', '', 'Show the dashboard, made the first time, and read it again', () => {
  if (!brain.enabled()) return signal('user-error', 'This frame cannot reach second-brain: use desktop `edwin`, or a frame attached to edwind');
  const b = Ed.getBufferCreate(NAME);
  let s = models.get(b);
  if (!s || b.mode !== MODE) {
    Ed.switchMajorMode(b, MODE);
    b.evilState = 'motion'; b.readOnly = true;
    s = { b, identity: 'Identity not loaded', day: L.S.str(L.call('journal-day-string')), folded: new Set(),
      rows: { agenda: [], next: [], waiting: [], notes: [], done: [] }, items: new Map(), lines: [], errors: {}, pending: new Map(), refresh: 0,
      loading: false, reading: null, regionEpoch: 0, reselect: false, refreshQueued: false, undo: [], stops: new Set() };
    models.set(b, s);
  }
  const window = Ed.windowFor(b), shown = s;
  if (window) Ed.selectWindow(window); else Ed.setWindowBuffer(b);
  return start('second-brain refresh', () => refresh(shown));
});
// Edwin may have changed second-brain elsewhere: read the dashboard again, after any write of its own.
H.brainChanged = () => {
  const b = Ed.getBuffer(NAME), s = b && models.get(b);
  if (!s || !live(s)) return;
  s.refreshQueued = true;
  resumeRefresh(s);
};
const killed = H.bufferKilled;
H.bufferKilled = b => {
  const s = models.get(b);
  if (s) { s.refresh++; for (const stop of s.stops) stop(); s.stops.clear(); }
  killed?.(b);
};
prim('%brain-status-refresh', '', 'Read the dashboard again', () => { const s = status(); return start('second-brain refresh', () => refresh(s)); });
prim('%brain-status-fold', '', 'Fold or unfold the section at point', () => {
  const s = status(), section = s.lines[Ed.lineNoB(s.b, s.b.pt) - 1]?.section;
  if (section === undefined) return signal('user-error', 'No section on this line');
  if (!s.folded.delete(section)) s.folded.add(section);
  E.noUndo = true;
  render(s);
  return false;
});
prim('%brain-status-pick', '', 'The tasks of the region, or the task at point, as #(PICK COUNT TITLE), TITLE that of the only one or #f', () => {
  const s = status();
  ready(s);
  const region = regionLines(s);
  if (s.reselect && !region) return signal('user-error', 'second-brain selection changed; reselect tasks before writing');
  const lines = region ?? [s.lines[Ed.lineNoB(s.b, s.b.pt) - 1]].filter(Boolean);
  const ids = region ? [...new Set(region.map(l => l.id!))] : [itemAt(s)];
  const shown = ids.map(id => existing(s, id)).filter((t): t is Task => t.kind === 'task');
  if (!shown.length) return signal('user-error', 'No task selected; RET opens a document to change it');
  const sections = [...new Set(lines.map(l => l.section!).filter(Boolean))];
  readable(s, sections);
  s.reselect = false;
  return [new StatusPick(s, shown, sections, s.regionEpoch), shown.length, shown.length === 1 ? brain.oneLine(shown[0].title.slice(0, TEXT)) : false];
});
prim('%brain-status-change', 'PICK FIELDS', 'Change the tasks of PICK with FIELDS, an alist, each against the revision it showed', ([p, f]) => {
  if (!(p instanceof StatusPick)) return signal('wrong-type-argument', 'Expected the tasks a second-brain status key was pressed on', p);
  const s = p.s, fields = changeFields(f);
  if ('text' in fields) return signal('user-error', 'RET opens the task to edit its text');
  ready(s);
  if (s.regionEpoch !== p.epoch) return signal('user-error', 'second-brain selection changed; reselect tasks before writing');
  readable(s, p.sections);
  const plans = p.shown.map(old => {
    if (existing(s, old.id).kind !== 'task') return signal('user-error', 'That item is no longer a second-brain task');
    return { before: old, fields };
  }).filter(({ before }) => [before, existing(s, before.id) as Task].every(t => Object.keys(inverse(t, patched(t, fields), fields)).length));
  if (!plans.length) { Ed.message('No second-brain changes'); return false; }
  if (Evil.stateOf(s.b) === 'visual') Evil.setState(s.b, 'motion');
  s.b.markActive = false;
  return start('second-brain write', () => change(s, plans));
});
prim('%brain-status-undo', '', 'Undo the last change made from the dashboard', () => {
  const s = status();
  ready(s);
  if (!s.undo.length) return signal('user-error', 'Nothing to undo');
  return start('second-brain undo', () => change(s, s.undo, true));
});
prim('%brain-status-visit', '', 'Open the item at point', () => {
  const s = status(), id = itemAt(s), selected = selectedFrom(s);
  return start('second-brain open', async () => { await open(id, selected); Ed.scheduleRender(); });
});
prim('%brain-status-links', 'BACK', 'Follow the link of the item at point, or list its links; with BACK true its backlinks', ([back]) => {
  const s = status(), id = itemAt(s), selected = selectedFrom(s), name = back === false ? 'follow' : 'backlinks';
  return start(`second-brain ${name}`, async () => {
    const n = await brain.node(id);
    if (!selected()) return;
    const links = n.links.filter(l => (l.section === 'Backlinks') === (back !== false)), one = links.length === 1 && back === false && links[0].target;
    if (!links.length) return signal('user-error', `No ${back === false ? 'outgoing links' : 'backlinks'}`);
    if (one && one.startsWith('id:')) await open(one.slice(3), selected);
    else {
      const b = brain.showLinks(`*second-brain ${name}*`, `${back === false ? 'Follow outgoing link' : 'Show backlinks'}: ${n.title}`, links);
      linkBuffers.add(b);
      Ed.popToBuffer(b, true);
    }
    Ed.scheduleRender();
  });
});
CMD('%brain-status-exit-visual', '', '', 'Return from a second-brain status region to Motion state.', () => { Evil.setState(E.current, 'motion'); return false; });
/* A link list the dashboard showed takes second-brain-status-links-map's keys (brain-agenda.scm) outside Normal state. */
const previousMaps = H.stateMaps;
H.stateMaps = b => {
  const maps = previousMaps?.(b) || [], links = L.get('second-brain-status-links-map');
  return linkBuffers.has(b) && b.mode === 'second-brain-mode' && Evil.stateOf(b) !== 'normal' && links instanceof Ed.Keymap ? [links, ...maps] : maps;
};
/* Open REF from a link list, dropped when its window is left, its buffer changed or a minibuffer opened meanwhile. */
const openLink = async ([ref]: SchemeValue[]): Promise<SchemeValue> => {
  if (typeof ref !== 'string' || !ref) return signal('wrong-type-argument', 'Expected a second-brain reference', ref);
  const b = E.current, w = E.sel;
  if (!linkBuffers.has(b)) return signal('user-error', 'Not in a second-brain status link list');
  await open(ref, () => E.sel === w && w?.buffer === b && !E.mini);
  Ed.scheduleRender();
  return false;
};
const openLinkProc = L.D<SchemeProcedure>('%brain-status-open-link', 'REF', 'Open REF from this dashboard link list, unless its window was left meanwhile (internal).', openLink);
openLinkProc.gen = function* (args: SchemeValue[]): SchemeGen {
  if (!L.S.canSuspendHere()) return openLink(args) as unknown as SchemeValue; // tail result awaited by the command loop
  return (yield new L.S.Block(openLink(args), 'the second-brain link')) as SchemeValue;
};
prim('%brain-status-link-list?', '', 'Whether the current buffer is a link list the dashboard showed', () => linkBuffers.has(E.current));
})();
