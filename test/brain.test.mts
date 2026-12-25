// Nodes and tasks from brain (src/brain.ts, server/brain.mts) in a served Edwin against a real edwind and a
// loopback stand-in for brain: edwind sends the read token and logs neither it nor what was asked; brain's
// refusal and an edwind with no brain to read are told apart; brain-node-find names nodes as they are typed and
// opens a note as its file and anything else as a Markdown record. brain-node-insert links to Brain IDs and
// creates Markdown notes; backlinks follow point and Markdown ID links prefer indexed notes. Dailies are
// private held journal notes; browsing a missing day makes no record. Tasks: edwind reads with the read token and
// writes with the task token, a task's fields only; the agenda shows the week and every open task; its keys
// change the task at point against the revision shown, say what brain replaced and what it refused;
// a task is written in a buffer of its own, its fields in the front matter, from a selection and the note's id.
// Held notes are fileless Markdown, saved against the exact revision read, using a notes-only token.
import { test, before, after, afterEach, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { setImmediate as ioTurn } from 'node:timers/promises';
import { createRequire } from 'node:module';
import type { AddressInfo } from 'node:net';
import { makeDir, startEdwind, stopEdwind, EditClient } from './edit-client.mts';
import type { TestDir, EdwindChild, Msg } from './edit-client.mts';
import { freshFrame } from './frame-runtime.mts';
import { checkedLocalFiles } from './checked-local-files.mts';
import { TaskFeed, brainRequest } from '../server/brain.mts';
import { Credential } from '../server/models.mts';
import type { Client } from '../server/session.mts';

type EdwinCore = any; // any: Edwin's core (src) is outside this program's types

const require = createRequire(import.meta.url);
const { createHost, loadEdwin, memoryStorage } = require('../src/host-node.cts');
const runtime = globalThis as unknown as { L: EdwinCore; Notes: EdwinCore };

const TOKEN = 'brain-read-token-for-the-tests-0123456789', TASK_TOKEN = 'brain-task-token-for-the-tests-9876543210';
const NOTES_TOKEN = 'brain-notes-token-for-the-tests-1204987653';
interface Node { id: string; kind: string; title: string; aliases?: string[]; tags: string[]; noteId?: string; path?: string; body?: string; props?: Record<string, unknown>; links?: string[][]; revision?: number }
const id = (n: number, tail = '') => `${String(n).repeat(8)}-0000-4000-8000-${(tail || String(n).repeat(12)).padStart(12, '0')}`;
const ALPHA: Node = { id: id(1), kind: 'note', title: 'Alpha note', aliases: ['First letter'], tags: ['roam'], noteId: 'a-file', path: 'alpha.md' };
const SECTION: Node = { id: id(2), kind: 'note', title: 'Section', tags: ['roam'], noteId: 'a-section', path: 'alpha.md' };
const BETA: Node = { id: id(3), kind: 'note', title: 'Beta', tags: ['roam'], noteId: 'b-file', path: 'sub/beta.md' };
const DEEP: Node = { id: id(4), kind: 'note', title: 'Deep heading', tags: ['roam'], noteId: 'deep-id', path: 'deep/only.md' };
const TASK: Node = { id: id(5), kind: 'task', title: 'Ship the thing', tags: ['prv'], body: 'Do it.\n* a star line of the body\n', props: { status: 'open', priority: 2, nested: { x: 1 } } };
const MEET_NOTE: Node = { id: id(6), kind: 'note', title: 'Meeting', tags: ['roam'], noteId: 'm-file', path: 'meeting.md' };
const MEET_TASK: Node = { id: id(7), kind: 'task', title: 'Meeting', tags: ['prv'] };
const STAND_1: Node = { id: id(8, 'a1'), kind: 'memory', title: 'Standup', tags: ['own'] };
const STAND_2: Node = { id: id(8, 'a2'), kind: 'memory', title: 'Standup', tags: ['own'] };
const EXACT: Node = { id: id(8, 'b1'), kind: 'reference', title: 'Note', tags: ['ref'] };
const WIP: Node = { id: id(8, 'b2'), kind: 'reference', title: '[WIP] Roadmap', tags: [] };
/* FAR is a note no case opens before the one that follows a link to it; brain still has VANISHED and MISLAID,
   whose file and directory are gone. */
const FAR: Node = { id: id(8, 'c1'), kind: 'note', title: 'Faraway', tags: ['roam'], noteId: 'far-id', path: 'far/away.md' };
const VANISHED: Node = { id: id(8, 'c2'), kind: 'note', title: 'Vanished', tags: ['roam'], noteId: 'vanished-id', path: 'vanished.md' };
const MISLAID: Node = { id: id(8, 'c3'), kind: 'note', title: 'Mislaid', tags: ['roam'], noteId: 'mislaid-id', path: 'nowhere/mislaid.md' };
const HELD: Node = { id: id(9, 'a1'), kind: 'note', title: 'Held note', tags: ['own'], body: '# Markdown\n\nExact text  \n', revision: 4 };
const STALE: Node = { id: id(9, 'a2'), kind: 'note', title: 'Stale note', tags: [], body: 'Old text', revision: 6 };
const TOMBSTONE: Node = { id: id(9, 'a3'), kind: 'note', title: 'Tombstone', tags: [], props: { sources: [] } };
const NODES = [ALPHA, SECTION, BETA, DEEP, TASK, MEET_NOTE, MEET_TASK, STAND_1, STAND_2, EXACT, WIP, FAR, VANISHED, MISLAID, HELD, STALE, TOMBSTONE];
ALPHA.links = [['linked from', BETA.id], ['linked from', TASK.id], ['links_to', SECTION.id]];
TASK.links = [['about', ALPHA.id]];
type JournalNode = Node & { body: string; revision: number; props: { journal: { date: string; tz: string } }; occurred_at: string };
const journal: JournalNode[] = [];
const byId = (i: string) => NODES.find(n => n.id === i) ?? journal.find(n => n.id === i)!;
const row = (n: Node, alias: string | null = null) => ({ id: n.id, kind: n.kind, title: n.title, alias, tags: n.tags, path: n.path ?? null, updated_at: '2026-11-10T10:00:00Z' });
/* brain's GET /v1/titles: the nodes whose title or an alias holds q; with no q the two changed last. The query
   "al" is answered late and wrongly, as an answer that the next letters overtake. */
let releaseAl: Promise<void> | undefined;
function titles(q: string, kind: string | null) {
  const t = q.toLowerCase();
  if (t === 'al') return [{ ...row(ALPHA), id: id(9), title: 'Alpha stale answer', path: 'stale.md' }];
  if (t === 'meetin') return [row({ ...MEET_NOTE, id: id(8, 'c4'), title: 'Meeting minutes' }), row(MEET_NOTE), row(MEET_TASK)];
  const rows = !t ? [row(TASK), row(ALPHA)] : NODES.flatMap(n => { if (n.title.toLowerCase().includes(t)) return [row(n)]; const a = (n.aliases || []).find(x => x.toLowerCase().includes(t)); return a ? [row(n, a)] : []; });
  return rows.filter(r => !kind || r.kind === kind);
}
function nodeOf(ref: string) {
  const n = byId(ref) ?? NODES.find(x => x.noteId && 'markdown-id:' + x.noteId === ref), t = taskByRef(ref);
  if (t) return { ...taskView(t), identifiers: [], links: [] };
  if (!n) return null;
  return { id: n.id, kind: n.kind, title: n.title, body: n.body ?? null, props: n.path ? { sources: [n.path] } : n.props ?? {}, tags: n.tags, trust: 'owner', revision: n.revision ?? 1, updated_at: '2026-11-10T10:00:00Z',
    ...('occurred_at' in n ? { occurred_at: n.occurred_at } : {}),
    identifiers: n.noteId ? [{ scheme: 'markdown-id', value: n.noteId }] : [],
    links: (n.links || []).map(([rel, to], i) => ({ rel, forward: rel !== 'linked from', edge_id: `e${i}`, id: to, kind: byId(to).kind, title: byId(to).title, tags: byId(to).tags })) };
}

/* brain's tasks. A task keeps what it was at each revision, as brain's history does. */
interface Task { id: string; serial: number; number: string | number; title: string; body: string | null; tags: string[]; trust: string; revision: number; props: Record<string, unknown>; history: Map<number, Record<string, unknown>> }
type Send = (status: number, body: unknown) => void;
let TASKS: Task[] = [];
/* Every write brain was sent. */
const written: { method: string; path: string; auth: string | undefined; session: unknown; body: Record<string, unknown> }[] = [];
const fieldsOf = (t: Task): Record<string, unknown> => ({ title: t.title, body: t.body, tags: t.tags, trust: t.trust, ...t.props });
/* Tags as brain keeps them: lower case, each once, in order. */
const tagList = (x: unknown): string[] => [...new Set((Array.isArray(x) ? x : []).map(t => String(t).toLowerCase()))].sort();
function task(serial: number, title: string, tags: string[], props: Record<string, unknown>, trust = 'owner', revision = 1, number: Task['number'] = serial): Task {
  const t: Task = { id: id(0, String(serial)), serial, number, title, body: null, tags, trust, revision, props, history: new Map() };
  t.history.set(revision, fieldsOf(t));
  return t;
}
/* The tasks as each case finds them, in brain's order. Today is Tuesday 10 November 2026. */
function resetTasks() {
  TASKS = [
    task(1, 'Pay the invoice', ['prv'], { state: 'todo', priority: 'A', due: '2026-11-07' }, 'owner', 3),
    task(2, 'Call the plumber', ['home', 'phone', 'prv'], { state: 'todo', scheduled: '2026-11-10T14:30' }, 'owner', 1, '20261105-151207'),
    task(3, 'Write the report', ['prv'], { state: 'next', due: '2026-11-12' }, 'agent', 2),
    task(4, 'Read the paper', ['ref'], { state: 'next' }),
    task(5, 'Water the plants', [], { state: 'waiting', scheduled: '2026-11-08', recur: '+1w' }),
    task(6, 'Learn the cello', [], { state: 'someday' }),
    task(7, 'Closed long ago', ['prv'], { state: 'done', closed: '2026-11-01T10:00:00Z' }),
  ];
  written.length = 0;
}
const taskN = (n: number) => TASKS.find(t => t.serial === n)!;
const taskByRef = (ref: string) => TASKS.find(t => ref === t.id || ref === `task:${t.number}` || ref === `task:${t.serial}`);
const taskView = (t: Task) => ({ id: t.id, kind: 'task', title: t.title, body: t.body, props: t.props, tags: t.tags, trust: t.trust, revision: t.revision, number: t.number, created_by_title: t.trust === 'owner' ? 'Yanni' : 'agents@test', updated_at: '2026-11-10T08:00:00Z' });
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const plusDays = (day: string, n: number) => new Date(Date.parse(day.slice(0, 10) + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
/* brain's PATCH: with base_revision a field left as it was then is not written, and one that changed on both
   sides is written and listed as a clash. add_tags and remove_tags change the tags the task has now. Done on a
   task that repeats moves its dates a week on instead. */
function change(t: Task, fields: Record<string, unknown>) {
  const base = typeof fields.base_revision === 'number' ? t.history.get(fields.base_revision) : null, clashes: unknown[] = [];
  for (const [k, v] of Object.entries(fields)) {
    if (k === 'base_revision' || k === 'add_tags' || k === 'remove_tags') continue;
    const was = fieldsOf(t)[k];
    if (base) { if (same(v, base[k])) continue; if (!same(was, base[k])) clashes.push({ field: k, was: was ?? null, base: base[k] ?? null, now: v }); }
    if (k === 'title') t.title = String(v); else if (k === 'tags') t.tags = tagList(v); else if (k === 'body') t.body = v as string | null; else if (v === null) delete t.props[k]; else t.props[k] = v;
  }
  if (fields.add_tags || fields.remove_tags) t.tags = tagList([...t.tags.filter(x => !tagList(fields.remove_tags).includes(x)), ...tagList(fields.add_tags)]);
  if (t.props.state === 'done' && t.props.recur) { t.props.state = 'todo'; for (const k of ['due', 'scheduled']) if (typeof t.props[k] === 'string') t.props[k] = plusDays(t.props[k] as string, 7); }
  t.revision++; t.history.set(t.revision, fieldsOf(t));
  return clashes;
}
/* brain's GET /v1/agenda over the open tasks. */
function agendaOf(open: Task[], from: string, days: number) {
  const end = plusDays(from, days), overdue: unknown[] = [], dated: Record<string, unknown[]> = {}, next: unknown[] = [];
  for (const t of open) {
    let placed = false;
    for (const why of ['due', 'scheduled']) {
      if (typeof t.props[why] !== 'string') continue;
      const day = (t.props[why] as string).slice(0, 10); placed = true;
      if (day < from) { if (why === 'due' || !t.props.due) overdue.push({ ...taskView(t), why, day }); }
      else if (day < end) (dated[day] = dated[day] || []).push({ ...taskView(t), why });
    }
    if (!placed && t.props.state === 'next') next.push(taskView(t));
  }
  return { from, days, overdue, dated: Object.keys(dated).sort().map(date => ({ date, tasks: dated[date] })), next };
}
/* The task routes. brain takes the read token on the two that read and the task token on the two that write.
   It has no scopes, and says so to a write that names one; the tag `own` hides a task, and the task token is
   not cleared for it. */
function tasksRoute(method: string, u: URL, auth: string | undefined, session: unknown, body: Record<string, unknown>, send: Send) {
  if (method === 'GET') {
    if (auth !== `Bearer ${TOKEN}`) return send(403, { error: 'this token does not read' });
    const open = TASKS.filter(t => !['done', 'cancelled'].includes(String(t.props.state)));
    if (u.pathname === '/v1/agenda') return send(200, agendaOf(open, u.searchParams.get('from')!, Number(u.searchParams.get('days'))));
    const offset = Number(u.searchParams.get('offset'));
    return send(200, { tasks: open.slice(offset, offset + Number(u.searchParams.get('limit'))).map(taskView) });
  }
  written.push({ method, path: u.pathname, auth, session, body });
  if (auth !== `Bearer ${TASK_TOKEN}`) return send(403, { error: 'this token does not write tasks' });
  if ('scope' in body) return send(400, { error: 'scope is no more: a record carries tags' });
  if ([body.tags, body.add_tags].flatMap(tagList).includes('own')) return send(403, { error: 'outside your clearance: own' });
  if (method === 'POST' && u.pathname === '/v1/tasks') {
    const { title, body: text, tags, ...props } = body;
    const serial = Math.max(...TASKS.map(x => x.serial)) + 1;
    const number = new Date(Date.UTC(2026, 10, 10, 8, 0, serial)).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
    const t = task(serial, String(title), tagList(tags), { state: 'todo', ...props }, 'owner', 1, number);
    t.body = typeof text === 'string' ? text : null; TASKS.push(t);
    return send(201, taskView(t));
  }
  const t = method === 'PATCH' ? taskByRef(decodeURIComponent(u.pathname.slice('/v1/tasks/'.length))) : null;
  if (!t) return send(404, { error: 'no such task' });
  const clashes = change(t, body);
  return send(200, { ...taskView(t), clashes });
}

let compactCopyReceipt = false;
let nodeUpdateReceipt: ((n: Node) => unknown) | undefined;
/* The next held-note write's answer never arrives: brain drops the connection before or after committing it. */
let loseNodeReply: 'before' | 'after' | undefined;
/* While set, brain holds each held-note write until it resolves. */
let holdNodeWrite: Promise<void> | undefined;
/* The next note write is answered with a redirect this client does not follow. */
let redirectNodeWrite = false;
function writeNode(method: string, u: URL, auth: string | undefined, session: unknown, body: Record<string, unknown>, send: Send) {
  written.push({ method, path: u.pathname, auth, session, body });
  if (auth !== `Bearer ${NOTES_TOKEN}`) return send(403, { error: 'this token does not write notes' });
  if (Buffer.byteLength(JSON.stringify(body)) > 2 * 1024 * 1024) return send(413, { error: 'body too large' });
  if (tagList(body.tags).includes('denied')) return send(403, { error: 'outside your clearance: denied' });
  if (method === 'POST' && u.pathname === '/v1/nodes') {
    const n: Node = { id: id(9, String(NODES.length)), kind: String(body.kind), title: String(body.title), body: String(body.body), tags: tagList(body.tags), revision: 1 };
    NODES.push(n);
    return send(201, compactCopyReceipt ? { id: n.id, revision: n.revision } : nodeOf(n.id));
  }
  const n = method === 'PATCH' ? byId(u.pathname.slice('/v1/nodes/'.length)) : null;
  if (n && n.id === echoJournalRejection) return send(422, { error: `Rejected ${body.body} / ${n.title}` });
  if (!n) return send(404, { error: 'no such node' });
  if (n.kind !== 'note' || n.path || Object.hasOwn(n.props ?? {}, 'sources')) return send(403, { error: 'not a held note' });
  if (body.expect_revision !== n.revision) return send(409, { error: `stale revision: current revision is ${n.revision}` });
  if (typeof body.title === 'string') n.title = body.title;
  if (typeof body.body === 'string') n.body = body.body;
  if (Array.isArray(body.tags)) n.tags = tagList(body.tags);
  n.revision = n.revision! + 1;
  return send(200, nodeUpdateReceipt ? nodeUpdateReceipt(n) : nodeOf(n.id));
}

let echoJournalRejection: string | undefined;
/* The read token sees open entries. Only the notes token also sees prv and diary; nobody here sees sealed.
   An ordinary label (including a misspelled hiding tag) does not hide a record in Brain. */
const journalHiding: Record<string, string> = { prv: 'the owner', diary: 'the owner and diarist' };
const taskHiding: Record<string, string> = { ...journalHiding };
const visibleJournal = (tags: string[], auth: string | undefined) => tags.every(tag => tag !== 'sealed' && (!Object.hasOwn(journalHiding, tag) || auth === `Bearer ${NOTES_TOKEN}`));
let journalSerial = 0, journal404: 'GET' | 'POST' | undefined;
let afterJournalCreate: ((n: JournalNode) => void) | undefined;
// Two independent writers can both finish their empty-day checks before Brain commits either POST.
let journalCommitBarrier: (() => Promise<void>) | undefined;
let journalPageSize = 200;
function entry(date: string, tz: string, instant: string, body: string, tags = ['prv', 'journal'], title = 'A held entry'): JournalNode {
  const n = { id: id(9, `d${++journalSerial}`), kind: 'note', title, body, tags, revision: 1,
    props: { journal: { date, tz } }, occurred_at: new Date(instant).toISOString() };
  journal.push(n);
  return n;
}
/* At which instant does this authored date start? The fixture's days can be on either side of UTC. */
function dayStart(date: string, tz: string) {
  const day = new Intl.DateTimeFormat('sv-SE', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  const midnight = Date.parse(date + 'T00:00:00Z');
  let lo = midnight - 86400000, hi = midnight + 86400000;
  while (lo < hi) { const mid = Math.floor((lo + hi) / 2); if (day.format(mid) < date) lo = mid + 1; else hi = mid; }
  if (day.format(lo) !== date) throw new RangeError('not a local date');
  return new Date(lo).toISOString();
}
async function journalRoute(method: string, u: URL, auth: string | undefined, session: unknown, body: Record<string, unknown>, send: Send) {
  const notes = auth === `Bearer ${NOTES_TOKEN}`;
  if (!notes && auth !== `Bearer ${TOKEN}`) return send(403, { error: 'unknown journal reader' });
  if (method !== 'GET' && (method !== 'POST' || u.pathname !== '/v1/journal')) return send(405, { error: 'method not allowed' });
  if (u.pathname === '/v1/whoami') return send(200, { actor: notes ? 'diarist' : 'reader', hiding: notes ? journalHiding : {}, clearance: notes ? Object.keys(journalHiding) : [] });
  if (method === 'POST') written.push({ method, path: u.pathname, auth, session, body });
  if (journal404 === method) return send(404, { error: 'no such route' });
  const day = /^\d{4}-\d\d-\d\d$/;
  if (method === 'POST') {
    if (!notes) return send(403, { error: 'this token does not write notes' });
    const { date, tz = 'UTC', tags, body: text } = body;
    if (typeof date !== 'string' || !day.test(date) || typeof tz !== 'string' || !Array.isArray(tags) ||
        !tags.every(t => typeof t === 'string') || typeof text !== 'string' || !text.trim() || 'scope' in body) return send(400, { error: 'invalid journal entry' });
    if (!visibleJournal(tags, auth)) return send(403, { error: 'outside your clearance' });
    if (journalCommitBarrier) await journalCommitBarrier();
    let instant: string; try { instant = dayStart(date, tz); } catch { return send(400, { error: 'invalid date or time zone' }); }
    const n = entry(date, tz, instant, text, tagList(tags), String(body.title ?? date));
    afterJournalCreate?.(n);
    return send(201, { id: n.id, revision: n.revision });
  }
  const q = u.searchParams, date = q.get('date') ?? '', to = q.get('to') ?? date, limit = Number(q.get('limit') ?? 20);
  if (!day.test(date) || !day.test(to) || to < date || !Number.isInteger(limit) || limit < 1 || limit > 200) return send(400, { error: 'invalid range or page size' });
  const rows = journal.filter(n => n.props.journal.date >= date && n.props.journal.date <= to && visibleJournal(n.tags, auth))
    .sort((a, b) => a.occurred_at.localeCompare(b.occurred_at) || a.id.localeCompare(b.id));
  const cursor = (n: JournalNode) => `j/${n.id}+=`, after = q.get('after');
  const start = after === null ? 0 : rows.findIndex(n => cursor(n) === after) + 1;
  if (after !== null && !start) return send(400, { error: 'invalid journal cursor' });
  const page = rows.slice(start, start + Math.min(limit, journalPageSize));
  return send(200, { entries: page.map(n => ({ ...n.props.journal, id: n.id, title: n.title, occurred_at: n.occurred_at, tags: n.tags, revision: n.revision, snippet: n.body.slice(0, 240) })),
    next_cursor: start + page.length < rows.length ? cursor(page[page.length - 1]) : null });
}
const asked: { url: string; auth: string | undefined }[] = [];
/* While set, brain answers no question about tasks: a write is taken and the view after it is not given. */
let readsFail = false;
/* Called with the offset of each page of open tasks, before brain answers it. */
let onTaskPage: ((offset: number) => void) | undefined;
/* The next task change: brain commits it and its answer is lost ('lost'), or brain refuses it as a conflict (409). */
let taskWrite: 'lost' | 409 | undefined;
/* While set, brain holds the next task change until it resolves. */
let holdTaskWrite: Promise<void> | undefined;
/* An agenda read answered as brain had it when asked, once this settles; ANSWERED then says so. */
let heldAgenda: Promise<void> | undefined, answered = false;
/* brain's feed of changes (GET /v1/changes), as edwind follows it. What it was asked is in `fed`, not in
   `asked`, with how many other questions came before it. The feed has a change when a case says so
   (taskChanged), not when a task is written, so a case that counts brain's questions counts its own. A question
   with `wait` and nothing to answer is held until there is, as brain holds it. */
const fed: { url: string; auth: string | undefined; before: number }[] = [];
const held = new Set<() => void>();
/* What a change in the feed says of its task, which edwind has no use for and passes on to nobody. */
const FEED_TITLE = 'Feed-only-title-words';
let feedAt = 100, feedAway = false;
function feedRoute(u: URL, auth: string | undefined, res: http.ServerResponse, send: Send) {
  const after = u.searchParams.get('after');
  const answer = () => {
    if (feedAway) return send(503, { error: 'brain is away' });
    if (auth !== `Bearer ${TOKEN}`) return send(403, { error: 'this token does not read' });
    if (after === 'now') return send(200, { changes: [], cursor: String(feedAt) });
    const node = { id: taskN(1).id, kind: 'task', title: FEED_TITLE, props: {}, tags: ['prv'], trust: 'owner', revision: 9, deleted_at: null, updated_at: '2026-11-10T08:00:00Z', number: 1 };
    send(200, Number(after) < feedAt ? { changes: [{ cursor: String(feedAt), op: 'update', at: '2026-11-10T08:00:00Z', node }], cursor: String(feedAt) } : { changes: [], cursor: after });
  };
  if (feedAway || after === 'now' || Number(after) < feedAt || !u.searchParams.get('wait')) return answer();
  held.add(answer); res.on('close', () => held.delete(answer));
}
const answerHeld = () => { for (const answer of [...held]) { held.delete(answer); answer(); } };
/* A task changed in brain, from anywhere. */
function taskChanged() { feedAt++; answerHeld(); }
function feedIsAway(away: boolean) { feedAway = away; answerHeld(); }
const brain = http.createServer((req, res) => {
  let sent = '';
  req.setEncoding('utf8'); req.on('data', d => { sent += d; });
  req.on('end', () => {
    const u = new URL(req.url!, 'http://brain');
    const send: Send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (u.pathname === '/v1/changes') { fed.push({ url: req.url!, auth: req.headers.authorization, before: asked.length }); return feedRoute(u, req.headers.authorization, res, send); }
    asked.push({ url: req.url!, auth: req.headers.authorization });
    if (readsFail && req.method === 'GET' && (u.pathname === '/v1/agenda' || u.pathname === '/v1/tasks')) return send(503, { error: 'brain is away' });
    if (u.pathname === '/v1/whoami' && req.headers.authorization === `Bearer ${TASK_TOKEN}`)
      return send(200, { actor: 'task writer', hiding: taskHiding });
    if (u.pathname === '/v1/journal' || u.pathname === '/v1/whoami') return journalRoute(req.method!, u, req.headers.authorization, req.headers['x-brain-session'], sent ? JSON.parse(sent) : {}, send);
    if (req.method === 'GET' && u.pathname === '/v1/tasks') onTaskPage?.(Number(u.searchParams.get('offset')));
    if ((req.method === 'PATCH' || req.method === 'POST' && u.pathname === '/v1/tasks') && taskWrite) {
      const how = taskWrite; taskWrite = undefined;
      if (how === 409) { written.push({ method: 'PATCH', path: u.pathname, auth: req.headers.authorization, session: req.headers['x-brain-session'], body: JSON.parse(sent) }); return send(409, { error: 'revision conflict' }); }
      return tasksRoute(req.method, u, req.headers.authorization, req.headers['x-brain-session'], JSON.parse(sent), () => { res.socket?.destroy(); });
    }
    if (holdTaskWrite && req.method === 'PATCH' && u.pathname.startsWith('/v1/tasks/')) {
      const h = holdTaskWrite; holdTaskWrite = undefined;
      return void h.then(() => tasksRoute(req.method!, u, req.headers.authorization, req.headers['x-brain-session'], JSON.parse(sent), send));
    }
    if (heldAgenda && req.method === 'GET' && u.pathname === '/v1/agenda') {
      const h = heldAgenda; heldAgenda = undefined;
      return tasksRoute(req.method, u, req.headers.authorization, req.headers['x-brain-session'], {}, (status, body) => { void h.then(() => { send(status, body); answered = true; }); });
    }
    if (u.pathname === '/v1/agenda' || u.pathname === '/v1/tasks' || u.pathname.startsWith('/v1/tasks/')) return tasksRoute(req.method!, u, req.headers.authorization, req.headers['x-brain-session'], sent ? JSON.parse(sent) : {}, send);
    if (req.method !== 'GET' && (u.pathname === '/v1/nodes' || u.pathname.startsWith('/v1/nodes/'))) {
      const lose = loseNodeReply, write = () => {
        if (lose === 'before') { written.push({ method: req.method!, path: u.pathname, auth: req.headers.authorization, session: req.headers['x-brain-session'], body: JSON.parse(sent) }); res.socket?.destroy(); return; }
        writeNode(req.method!, u, req.headers.authorization, req.headers['x-brain-session'], JSON.parse(sent), lose ? () => { res.socket?.destroy(); } : send);
      };
      loseNodeReply = undefined;
      if (redirectNodeWrite) { redirectNodeWrite = false; return send(307, { location: '/elsewhere' }); }
      return holdNodeWrite ? void holdNodeWrite.then(write) : write();
    }
    if (req.method !== 'GET') return send(404, { error: 'no such route' });
    if (u.pathname === '/v1/titles') {
      const q = u.searchParams.get('q') || '', kind = u.searchParams.get('kind');
      const answer = () => send(200, { results: titles(q, kind).slice(0, Number(u.searchParams.get('limit'))) });
      if (q === 'al' && releaseAl) void releaseAl.then(answer); else answer();
      return;
    }
    const n = u.pathname.startsWith('/v1/nodes/') ? nodeOf(decodeURIComponent(u.pathname.slice('/v1/nodes/'.length))) : null;
    if (n && Object.hasOwn(n.props, 'journal') && !visibleJournal(n.tags, req.headers.authorization)) return send(404, { error: 'no such node' });
    return n ? send(200, n) : send(404, { error: 'no such node' });
  });
});

const ALPHA_MD = `---
id: a-file
title: Alpha note
aliases: ["First letter"]
---

Some text, and a heading example that does not name an entry:

~~~markdown
# Quoted section {#a-section}
~~~

# Section {#a-section}
Under the section.
# Unknown to brain {#not-in-brain}
`;
const DEEP_MD = '# Deep file\n\n## First\n### Deep heading {#deep-id}\nDown here.\n## Last\n';
const FAR_MD = '---\nid: "far-id"\ntitle: Faraway\n---\n\nThe note as edwind has it.\n';

let dir: TestDir, child: EdwindChild, creds: string, url: string, Ed: EdwinCore, E: EdwinCore, L: EdwinCore, sync: EdwinCore;
const note = (p: string, text: string) => { fs.mkdirSync(path.dirname(path.join(dir.dirs.notes, p)), { recursive: true }); fs.writeFileSync(path.join(dir.dirs.notes, p), text); };
const onDisk = (p: string) => { try { return fs.readFileSync(path.join(dir.dirs.notes, p), 'utf8'); } catch (e) { return null; } };
const trackCalls = (t: TestContext) => t.mock.method(sync as { call(opts: Msg): Promise<Msg> }, 'call');
const watchdogTimer = setTimeout;
const sleep = (ms: number) => new Promise(r => watchdogTimer(r, ms));
async function until(pred: () => unknown, what = 'condition', ms = 8000) { const t0 = performance.now(); while (!pred()) { if (performance.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`); await sleep(10); } }
/* A WebSocket-like object over the unix socket, as frame.test.mts has it. */
let holdMessage: ((msg: Msg) => Promise<void> | undefined) | undefined;
/* Sees each message the editor sends to edwind before edwind does. */
let beforeSend: ((msg: Msg) => void) | undefined;
function transport(sockPath: string) {
  return () => {
    const s = net.connect(sockPath); s.setEncoding('utf8');
    const ws: { onopen: (() => void) | null; onmessage: ((e: { data: string }) => void) | null; onclose: (() => void) | null; onerror: ((e: Error) => void) | null; send(str: string): void; close(): void } =
      { onopen: null, onmessage: null, onclose: null, onerror: null, send: str => { beforeSend?.(JSON.parse(str)); s.write(str + '\n'); }, close: () => s.destroy() };
    let buf = '';
    s.on('connect', () => ws.onopen && ws.onopen());
    s.on('data', d => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line || !ws.onmessage) continue;
        const held = holdMessage?.(JSON.parse(line));
        if (held) void held.then(() => ws.onmessage?.({ data: line }));
        else ws.onmessage({ data: line });
      }
    });
    s.on('close', () => ws.onclose && ws.onclose());
    s.on('error', e => ws.onerror && ws.onerror(e));
    return ws;
  };
}
const feed = async (ks: string[]) => { for (const k of ks) Ed.feedKey(k); await Ed.whenIdle(); };
const keys = (s: string) => feed(Ed.kbd(s).split(' '));
const type = (s: string) => feed([...s].map(ch => (ch === ' ' ? 'SPC' : ch === '\n' ? 'RET' : ch)));
const messages = (): string => Ed.getBuffer('*Messages*').text;
const cur = () => E.current;
const lineAt = (b = cur()): string => b.text.split('\n')[Ed.lineNoB(b, b.pt) - 1];
const candidates = (): string[] => Ed.miniCandidates();
const annotation = (label: string): string => E.mini.opts.annotate(label);
/* Empty the minibuffer, a key at a time as a hand would. */
const clear = () => feed([...E.minibuf.text].map(() => 'DEL'));
/* Visit the notes file P in the only window; a minibuffer that a failed case left open is closed first. */
async function visit(p: string) {
  if (E.mini) await keys('C-g');
  Ed.deleteOtherWindows();
  const b = await Ed.visit(p); await Ed.whenIdle();
  assert.ok(b instanceof Ed.Buffer, `${p} is visited`); assert.equal(cur(), b);
  return b;
}
/* Start a command that reads a node and wait for its minibuffer. */
async function ask(k: string) { await keys(k); await until(() => E.mini, 'the minibuffer'); assert.equal(E.mini.prompt, 'Node: '); }
const closedPort = () => new Promise<number>(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = (s.address() as AddressInfo).port; s.close(() => r(p)); }); });
const makeCreds = (d: TestDir) => {
  const c = path.join(d.root, 'creds'); fs.mkdirSync(c, { mode: 0o700 });
  for (const [n, token] of Object.entries({ 'brain-token': TOKEN, 'brain-read-token': TOKEN, 'brain-task-token': TASK_TOKEN, 'brain-notes-token': NOTES_TOKEN }))
    fs.writeFileSync(path.join(c, n), token + '\n', { mode: 0o400 });
  return c;
};

before(async () => {
  url = await new Promise<string>(r => brain.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(brain.address() as AddressInfo).port}`)));
  dir = makeDir({ brain: { url, readCredential: 'brain-read-token', taskCredential: 'brain-task-token', notesCredential: 'brain-notes-token', noteTags: ['prv'] }, logLevel: 'debug' });
  creds = makeCreds(dir);
  note('alpha.md', ALPHA_MD);
  note('sub/beta.md', '---\nid: b-file\ntitle: Beta\n---\n\nSee [Alpha](brain:markdown-id:a-file).\n');
  note('deep/only.md', DEEP_MD);
  note('host.md', '# Host\n\n');
  note('far/away.md', FAR_MD);
  note('page.md', '# Page\n\n');
  child = await startEdwind(dir, { env: { CREDENTIALS_DIRECTORY: creds } });
  const host = createHost({ storage: memoryStorage(), workers: false });
  Ed = loadEdwin(host, { mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' }); E = Ed.E; L = runtime.L;
  sync = await Ed.bootServed({ transport: transport(dir.cfg.socket), device: 'brain-test' });
  await Ed.whenIdle();
});
after(async () => { if (sync) sync.shutdown(); if (child) await stopEdwind(child); brain.close(); brain.closeAllConnections(); fs.rmSync(dir.root, { recursive: true, force: true }); });

test('edwind asks brain with the read token, and logs neither the token nor what was asked', async () => {
  const r = await sync.call({ cmd: 'brain-titles', args: [{ q: 'zebra-query-text', kind: 'note', limit: 7 }] });
  assert.deepEqual(r.value, { results: [] });
  const last = asked[asked.length - 1];
  assert.equal(last.auth, `Bearer ${TOKEN}`);
  assert.equal(last.url, '/v1/titles?q=zebra-query-text&limit=7&kind=note');
  const n = await sync.call({ cmd: 'brain-node', args: ['markdown-id:a-file'] });
  assert.equal(n.value.id, ALPHA.id); assert.deepEqual(n.value.props, { sources: ['alpha.md'] });
  assert.equal(asked[asked.length - 1].url, '/v1/nodes/markdown-id%3Aa-file');
  assert.match(child.logs, /brain-read/, 'the request is logged');
  assert.ok(!child.logs.includes(TOKEN), 'no token in the log');
  assert.ok(!child.logs.includes('zebra-query-text') && !child.logs.includes('a-file'), 'nothing asked for in the log');
});

test('brain’s refusal is brain-refused in its words; no token to read with and no brain to reach are brain-unavailable', async () => {
  const r = await sync.call({ cmd: 'brain-node', args: ['markdown-id:nobody'] });
  assert.equal(r.error.condition, 'brain-refused'); assert.equal(r.error.report, 'brain: no such node');
  const errorOf = async (extra: Record<string, unknown>) => {
    const d = makeDir(extra), c = await startEdwind(d, { env: { CREDENTIALS_DIRECTORY: makeCreds(d) } });
    try {
      const cl = new EditClient(d.cfg.socket); await cl.connect(); assert.equal((await cl.hello()).t, 'welcome');
      const m = await cl.call('brain-titles', [{ q: 'x' }]); cl.close();
      assert.ok(!c.logs.includes(TOKEN));
      return m.error || m;
    } finally { await stopEdwind(c); fs.rmSync(d.root, { recursive: true, force: true }); }
  };
  const none = await errorOf({ brain: { url, credential: 'brain-token' } });
  assert.equal(none.condition, 'brain-unavailable'); assert.match(none.report, /no brain to read/);
  const away = await errorOf({ brain: { url: `http://127.0.0.1:${await closedPort()}`, readCredential: 'brain-read-token' } });
  assert.equal(away.condition, 'brain-unavailable'); assert.match(away.report, /^brain cannot be reached/);
});

test('brain-node-find: candidates follow the typing, a late answer is dropped, and a note opens as its file on its heading', async t => {
  await visit('host.md');
  assert.equal(Ed.getBuffer('alpha.md'), null, 'the note’s file is not open');
  await ask('SPC n r f');
  assert.deepEqual(candidates(), ['Ship the thing', 'Alpha note'], 'with nothing typed, the nodes changed last, in brain’s order');
  assert.equal(annotation('Ship the thing'), 'task       :prv:'); assert.equal(annotation('Alpha note'), 'note       alpha.md');
  const held = Promise.withResolvers<void>(), calls = trackCalls(t);
  t.after(() => { held.resolve(); releaseAl = undefined; });
  releaseAl = held.promise;
  const request = (q: string) => calls.mock.calls.find(({ arguments: [opts] }) => opts.cmd === 'brain-titles' && opts.args[0].q === q);
  // Hold "al" until the server's actual reply for "alpha" has been processed.
  const from = asked.length;
  await type('al');
  await until(() => asked.slice(from).some(a => a.url.startsWith('/v1/titles?q=al&')), 'brain is asked for al');
  await type('pha');
  await until(() => request('alpha'), 'the alpha request');
  assert.ok((await request('alpha')!.result)?.value);
  await ioTurn();
  assert.deepEqual(candidates(), ['Alpha note'], 'the current input has its answer');
  held.resolve();
  assert.equal((await request('al')!.result)?.value.results[0].title, 'Alpha stale answer');
  await ioTurn();
  assert.deepEqual(candidates(), ['Alpha note'], 'the answer for "al" came after and is not shown');
  await clear(); await type('sect');
  await until(() => candidates()[0] === 'Section', 'the names for what is typed now');
  assert.deepEqual(candidates(), ['Section']);
  await keys('RET');
  await until(() => cur().id === 'alpha.md', 'the note’s file');
  assert.equal(cur().shared, true); assert.equal(lineAt(), '# Section {#a-section}', 'point is on the heading that holds the ID');
  assert.equal(E.mini, null);
});

async function paletteBrain(query: string, preview: RegExp) {
  await keys('SPC SPC');
  await type(query);
  await until(() => preview.test((E.frame || E.implicit).preview?.buffer.text ?? ''), `the Brain preview for ${query}`);
}

test('C-g discards a late palette Brain record without changing either window', { timeout: 5000 }, async t => {
  const origin = await visit('host.md'), originWindow = E.sel;
  const other = Ed.getBufferCreate('other Brain test window'), otherWindow = Ed.splitWindow(originWindow, 'right');
  Ed.setWindowBuffer(other, otherWindow);
  const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const call = sync.call;
  await paletteBrain('t:ship', /Do it\./);
  t.mock.method(sync, 'call', async (opts: Msg) => {
    const reply = await call.call(sync, opts);
    if (opts.cmd === 'brain-node' && opts.args[0] === TASK.id) {
      arrived.resolve();
      await release.promise;
    }
    return reply;
  });
  try {
    Ed.feedKey('RET');
    await arrived.promise;
    Ed.feedKey('C-g');
    await ioTurn();
    const detached = E.idle;
    Ed.selectWindow(otherWindow);
    release.resolve();
    await ioTurn();
    await Ed.whenIdle();
    assert.equal(originWindow.buffer.name, origin.name);
    assert.equal(otherWindow.buffer.name, other.name);
    assert.equal(detached, true, 'C-g returned to input before the reply');
  } finally {
    release.resolve();
    Ed.selectWindow(originWindow);
    Ed.deleteOtherWindows();
  }
});

test('C-g discards a late palette Brain projection visit, and RET can still open its heading', { timeout: 5000 }, async () => {
  const origin = await visit('host.md');
  await paletteBrain('n:deep heading', /Down here\./);
  const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  holdMessage = msg => {
    if (msg.t !== 'opened' || msg.buf !== DEEP.path) return undefined;
    arrived.resolve();
    return release.promise;
  };
  try {
    Ed.feedKey('RET');
    await arrived.promise;
    Ed.feedKey('C-g');
    await ioTurn();
    const detached = E.idle;
    release.resolve();
    await ioTurn();
    await Ed.whenIdle();
    assert.equal(cur().name, origin.name);
    assert.equal(detached, true, 'C-g returned to input before the projected file finished opening');
  } finally {
    holdMessage = undefined;
    release.resolve();
  }
  await paletteBrain('n:deep heading', /Down here\./);
  await keys('RET');
  assert.equal(cur().id, DEEP.path);
  assert.equal(lineAt(), '### Deep heading {#deep-id}');
});

test('an alias names its note; a file-level note opens at the top', async () => {
  await visit('host.md');
  await ask('SPC n r f');
  await type('first');
  await until(() => candidates()[0] === 'First letter', 'the alias');
  assert.deepEqual(candidates(), ['First letter']);
  assert.equal(annotation('First letter'), 'note       alpha.md  → Alpha note');
  await keys('RET');
  await until(() => cur().id === 'alpha.md', 'the note’s file');
  assert.equal(cur().pt, 0);
});

test('nodes with one title are told apart by kind, then by the end of their id', async () => {
  await visit('host.md');
  await ask('SPC n r f');
  await type('meeting');
  await until(() => candidates().length === 2 && candidates()[0].startsWith('Meeting'), 'both meetings');
  assert.deepEqual(candidates(), ['Meeting (note)', 'Meeting (task)']);
  assert.equal(annotation('Meeting (note)'), 'note       meeting.md'); assert.equal(annotation('Meeting (task)'), 'task       :prv:');
  await clear(); await type('standup');
  await until(() => candidates().length === 2 && candidates()[0].startsWith('Standup'), 'both standups');
  assert.deepEqual(candidates(), ['Standup (memory 000000a1)', 'Standup (memory 000000a2)']);
  await keys('C-n RET');
  await until(() => cur().name === '*brain: Standup*', 'the record');
  assert.deepEqual(cur().brain, { ref: STAND_2.id }, 'the second of the two is the one opened');
});

test('RET typed ahead of brain’s answer takes brain’s node for what was typed: not an earlier name, not a new note', async () => {
  await visit('host.md');
  await ask('SPC n r f');
  // "Alpha note", a name of the empty input, holds "note"; brain's answer for it has a node titled just so.
  await feed(['n', 'o', 't', 'e', 'RET']);
  await until(() => cur().name === '*brain: Note*', 'the node titled as typed');
  assert.deepEqual(cur().brain, { ref: EXACT.id });
  await visit('host.md');
  const made = messages().split('New note').length;
  await ask('SPC n r f');
  // No earlier name holds "sect" and no node is titled so: brain's first node for it.
  await feed(['s', 'e', 'c', 't', 'RET']);
  await until(() => cur().id === 'alpha.md', 'brain’s first node for what was typed');
  assert.equal(lineAt(), '# Section {#a-section}', 'on the heading whose ID is not quoted in a fence');
  assert.equal(messages().split('New note').length, made, 'no note was made');
});

test('brain’s answer is listed as brain gave it: capitals in the input, and a title with brackets links', async () => {
  note('brackets.md', '# Brackets\n\n');
  const b = await visit('brackets.md');
  await ask('SPC n r f');
  await type('Thing');
  await until(() => candidates().length === 1, 'the node brain found, whatever the case');
  assert.deepEqual(candidates(), ['Ship the thing']);
  await keys('C-g');
  b.pt = b.text.length;
  await ask('SPC n r i');
  await type('roadmap'); await until(() => candidates()[0] === '[WIP] Roadmap', 'the title as it is');
  await keys('RET');
  await until(() => b.text.includes(`[(WIP) Roadmap](brain:${WIP.id})`), 'a description that cannot end the link');
  b.pt = b.text.indexOf('(WIP)');
  await Ed.callInteractively(L.intern('wiki-follow'));
  await until(() => cur().name === '*brain: [WIP] Roadmap*', 'the link opens its node');
});

test('a highlight moved off the first name stays on its node when brain answers, and a completed name is not asked for', async t => {
  await visit('host.md');
  await ask('SPC n r f');
  await type('meeting');
  await until(() => candidates().length === 2 && candidates()[0] === 'Meeting (note)', 'both meetings');
  // The input loses a letter, and the highlight moves to the task before brain has answered for it.
  const calls = trackCalls(t);
  await feed(['DEL', 'C-n']);
  const request = () => calls.mock.calls.find(({ arguments: [opts] }) => opts.cmd === 'brain-titles' && opts.args[0].q === 'meetin');
  await until(request, 'brain is asked again');
  await request()!.result;
  await ioTurn();
  assert.deepEqual(candidates(), ['Meeting minutes', 'Meeting (note)', 'Meeting (task)']);
  assert.equal(candidates()[E.mini.index], 'Meeting (task)');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const n = calls.mock.callCount();
    await keys('TAB');
    assert.equal(E.minibuf.text, 'Meeting (task)');
    t.mock.timers.tick(120);
    assert.ok(!calls.mock.calls.slice(n).some(({ arguments: [opts] }) => opts.cmd === 'brain-titles'),
      'the name of a candidate is not a question');
  } finally { t.mock.timers.reset(); }
  await keys('RET');
  await until(() => cur().name === '*brain: Meeting*', 'the record');
  assert.deepEqual(cur().brain, { ref: MEET_TASK.id });
});

test('a node that is not a note opens as a record: read only, in Motion state, RET follows a link, q leaves', async () => {
  await visit('host.md');
  await L.call('brain-node-find', [TASK.id]);
  const b = cur();
  assert.equal(b.name, '*brain: Ship the thing*'); assert.equal(b.mode, 'brain-mode'); assert.equal(b.readOnly, true); assert.equal(b.evilState, 'motion');
  assert.equal(b.text, `# Ship the thing\n\ntask · :prv: · owner\n\nstatus: open\npriority: 2\n\nDo it.\n* a star line of the body\n\n## about (1)\n- [Alpha note](brain:${ALPHA.id}) · note\n`);
  assert.equal(classAt(b, 2), 'markdown-heading-1');
  b.pt = b.text.indexOf('- [Alpha note]'); await keys('RET');
  await until(() => cur().id === 'alpha.md', 'the note the record links to');
  await L.call('brain-node-find', [TASK.id]);
  assert.equal(cur().name, '*brain: Ship the thing*');
  await keys('q');
  assert.equal(cur().id, 'alpha.md');
});

test('brain-node-insert writes Markdown links and uses a visual selection as the label', async () => {
  note('links.md', '# Links\n\n');
  const b = await visit('links.md');
  b.pt = b.text.length;
  await ask('SPC n r i');
  await type('alpha note'); await until(() => candidates()[0] === 'Alpha note', 'the note');
  await keys('RET');
  await until(() => b.text.includes(`[Alpha note](brain:${ALPHA.id})`), 'the link to the note');
  assert.equal(cur(), b, 'the buffer stays');
  await keys('o'); await type('see Ship the thing here'); await keys('ESC');
  b.pt = b.text.indexOf('Ship'); await keys('v e e e');
  await ask('SPC n r i');
  assert.equal(E.minibuf.text, 'Ship the thing', 'the selection is what is looked for');
  assert.deepEqual(candidates(), ['Ship the thing']);
  await keys('RET');
  await until(() => b.text.includes(`(brain:${TASK.id})`), 'the link to the task');
  assert.equal(b.text, `# Links\n\n[Alpha note](brain:${ALPHA.id})\nsee [Ship the thing](brain:${TASK.id}) here`);
});

test('Markdown Brain links open graph nodes and source files', async () => {
  const b = await visit('page.md');
  b.pt = b.text.length;
  await Ed.callWithEditorIO(L.intern('brain-node-insert'), [ALPHA.id]);
  Ed.insertText(b, '\n');
  await Ed.callWithEditorIO(L.intern('brain-node-insert'), [TASK.id]);
  assert.equal(b.text, `# Page\n\n[Alpha note](brain:${ALPHA.id})\n[Ship the thing](brain:${TASK.id})`);
  b.pt = b.text.indexOf('[Ship') + 2;
  await Ed.callInteractively(L.intern('wiki-follow'));
  await until(() => cur().name === '*brain: Ship the thing*', 'the task’s record');
  await visit('page.md');
  b.pt = b.text.indexOf('[Alpha') + 2;
  await Ed.callInteractively(L.intern('wiki-follow'));
  await until(() => cur().id === 'alpha.md', 'the note’s file');
});

test('typed and linked task references resolve both the timestamp and the legacy alias', async () => {
  resetTasks();
  note('task-refs.md', '# Task references\n\n[Plumber](brain:task:20261105-151207)\n');
  const b = await visit('task-refs.md');
  b.pt = b.text.indexOf('[Plumber]');
  await Ed.callInteractively(L.intern('wiki-follow'));
  await until(() => cur().name === '*brain: Call the plumber*', 'the task linked by its timestamp');
  await visit('task-refs.md');
  await ask('SPC n r f'); await type('task:20261105-151207\n');
  await until(() => cur().name === '*brain: Call the plumber*', 'the task found by its timestamp');
  await visit('task-refs.md');
  b.pt = b.text.length;
  await ask('SPC n r i'); await type('task:2\n');
  await until(() => b.text.endsWith(`[Call the plumber](brain:${taskN(2).id})`), 'the task linked by its legacy alias');
});

test('a new title captures a Markdown note on edwind with a link to its front matter ID', async () => {
  note('capture.md', '# Capture\n\n');
  const b = await visit('capture.md');
  b.pt = b.text.length;
  await ask('SPC n r i');
  await type('Brand new idea');
  await until(() => candidates().length === 0, 'no candidate');
  await keys('RET');
  await until(() => /Capture template/.test(E.prompt || ''), 'the template is asked for');
  await type('n');
  const link = /\[Brand new idea\]\(brain:markdown-id:([0-9a-f-]{36})\)$/;
  await until(() => link.test(b.text), 'the link to the new note');
  assert.equal(cur(), b, 'the new note is not shown');
  const newId = link.exec(b.text)![1];
  const file = fs.readdirSync(dir.dirs.notes).find(f => /^\d{14}-brand_new_idea\.md$/.test(f));
  assert.ok(file, `the note’s file is in the notes directory: ${fs.readdirSync(dir.dirs.notes)}`);
  await until(() => (onDisk(file!) || '').includes('title: "Brand new idea"'), 'the file is saved');
  assert.match(onDisk(file!)!, new RegExp(`^---\\nid: ${newId}\\ntitle: "Brand new idea"\\ncreated: "[^"]+"\\ntags: \\[\\]\\n---\\n\\n$`));
  const n = asked.length;
  b.pt = b.text.indexOf('[Brand new idea]'); await Ed.callInteractively(L.intern('wiki-follow'));
  await until(() => cur().id === file, 'the captured file opens from its ID before projection');
  assert.equal(asked.length, n, 'the new link needs no Brain query');
  await visit('capture.md');
  // Capturing from brain-node-find visits the note and respects the selected Markdown template.
  await ask('SPC n r f');
  await type('Other new idea'); await until(() => candidates().length === 0, 'no candidate');
  await keys('RET');
  await until(() => /Capture template/.test(E.prompt || ''), 'the template is asked for');
  await type('c');
  await until(() => /-other_new_idea\.md$/.test(cur().id || ''), 'the new note is visited');
  assert.match(cur().text, /^---\nid: [0-9a-f-]{36}\ntitle: "Other new idea"\n/);
  assert.match(cur().text, /tags: \["concept"\]\n---\n\n## Claim\n\n\n## Context\n\n## Links\n$/);
  assert.equal(cur().pt, cur().text.indexOf('## Claim\n') + '## Claim\n'.length, 'point is where the template’s %? was');
  await until(() => (onDisk(cur().id) || '').startsWith('---\nid: '), 'the file is saved');
  assert.match(messages(), /New note \d{14}-other_new_idea\.md/);
});

const createAt = (ed: EdwinCore, l: EdwinCore, file: string, text: string) => ed.callWithEditorIO(
  l.ev(l.readAll('(lambda (file text) (%notes-create! (%notes-capture-origin) file text))')[0]), [file, text]);

test('note capture backend: two prepared frames cannot both create one file', async t => {
  const { Ed: other, L: l } = freshFrame(L.S.mode);
  const session = await other.bootServed({ device: 'note-capture-race', transport: transport(dir.cfg.socket) });
  t.after(() => session.shutdown());
  const origin = await visit('host.md'), otherOrigin = await other.visit('host.md');
  const file = 'capture-race/once.md';
  const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
  const waiting = [first, second];
  holdMessage = msg => {
    if (msg.t === 'result' && msg.value?.permit && msg.value.exists === false) return waiting.shift()?.promise;
  };
  try {
    const winner = createAt(Ed, L, file, '# First\n');
    await Promise.race([until(() => waiting.length === 1, 'first missing-file receipt'),
      winner.then(() => assert.fail('the first capture completed without waiting'))]);
    const loser = createAt(other, l, file, '# Second\n');
    const refused = assert.rejects(loser, /save-as target changed/);
    await Promise.race([until(() => waiting.length === 0, 'second missing-file receipt'),
      refused.then(() => assert.fail('the second capture was rejected before preparing'))]);
    assert.equal(onDisk(file), null, 'neither preparation published bytes');
    const attempted = sync.buffers.get(file);
    assert.equal(attempted.text, '', 'the checked save does not insert speculative template text');
    first.resolve();
    const created = await winner;
    assert.equal(created, attempted, 'returns the saved replica itself');
    assert.equal(created.text, '# First\n');
    second.resolve();
    await refused;
    assert.equal(onDisk(file), '# First\n');
    assert.equal(cur(), origin);
    assert.equal(other.E.current, otherOrigin);
  } finally { holdMessage = undefined; first.resolve(); second.resolve(); }
});

test('note capture backend: an existing empty file is not a missing file', async () => {
  const file = 'capture-already-empty.md', origin = await visit('host.md');
  note(file, '');
  assert.equal(await createAt(Ed, L, file, '# Must not replace\n'), false);
  assert.equal(onDisk(file), '');
  assert.equal(cur(), origin);
});

test('note capture backend: a stale origin or a foreign task cannot publish', async () => {
  const origin = await visit('host.md'), foreign = L.call('%notes-capture-origin', []);
  await assert.rejects(Ed.callWithEditorIO(L.intern('%notes-create!'), [foreign, 'capture-foreign.md', 'Foreign']), /original command/);
  assert.equal(onDisk('capture-foreign.md'), null);
  const file = 'capture-stale.md', release = Promise.withResolvers<void>();
  let ready = false;
  const root = L.get('notes-directory');
  holdMessage = msg => {
    if (msg.t === 'result' && msg.value?.permit) { ready = true; return release.promise; }
  };
  try {
    const pending = assert.rejects(createAt(Ed, L, file, 'Stale'), /capture origin changed/);
    await Promise.race([until(() => ready, 'missing-file receipt'),
      pending.then(() => assert.fail('capture was rejected before preparing'))]);
    L.set('notes-directory', '/unrelated');
    release.resolve();
    await pending;
    assert.equal(onDisk(file), null);
    assert.equal(sync.buffers.get(file).text, '');
    assert.equal(cur(), origin);
  } finally { holdMessage = undefined; L.set('notes-directory', root); release.resolve(); }
});

test('note capture backend: an acknowledged create reports a late origin change', async () => {
  const origin = await visit('host.md'), file = 'capture-acknowledged.md', root = L.get('notes-directory');
  const release = Promise.withResolvers<void>();
  let ready = false;
  holdMessage = msg => {
    if (msg.t === 'result' && msg.value?.saved === true) { ready = true; return release.promise; }
  };
  try {
    const pending = assert.rejects(createAt(Ed, L, file, 'Written\n'), /note was created, but the capture origin changed/);
    await Promise.race([until(() => ready, 'save acknowledgement'),
      pending.then(() => assert.fail('capture was rejected before the write'))]);
    L.set('notes-directory', '/unrelated');
    release.resolve();
    await pending;
    assert.equal(onDisk(file), 'Written\n');
    assert.equal(cur(), origin);
  } finally { holdMessage = undefined; L.set('notes-directory', root); release.resolve(); }
});

test('note capture backend: local checked creation binds the disk receipt and refuses escape', async () => {
  const { Ed: local, L: l, EdHost: host, EdFileCodec: codec } = freshFrame(L.S.mode);
  const root = path.join(dir.root, 'capture-local'), outside = path.join(dir.root, 'capture-outside');
  fs.mkdirSync(root); fs.mkdirSync(outside);
  const files = checkedLocalFiles(root, codec);
  host.files = { ...files, resolve: (name: string) => files.resolve(name).replace(/\\/g, '/'),
    truename: (name: string) => files.truename(name).replace(/\\/g, '/') };
  local.boot({ host });
  await local.whenIdle();
  l.evalText('(global-auto-revert-mode 0)');
  l.set('notes-directory', root);
  const inside = path.join(root, 'capture.md'), origin = local.E.current;
  const b = await createAt(local, l, 'capture.md', '# Saved locally\n');
  assert.equal(fs.readFileSync(inside, 'utf8'), '# Saved locally\n');
  assert.deepEqual(b.disk.revision, files.diskState(inside));
  assert.equal(b.modified, false);
  assert.equal(local.E.current, origin);
  fs.writeFileSync(path.join(root, 'empty.md'), '');
  assert.equal(await createAt(local, l, 'empty.md', 'Must not replace'), false);
  assert.equal(fs.readFileSync(path.join(root, 'empty.md'), 'utf8'), '');
  fs.symlinkSync(outside, path.join(root, 'escape'), 'dir');
  for (const [file, refusal] of [['escape/no.md', /left the notes root/], ['../no.md', /relative Markdown file/]] as const)
    await assert.rejects(createAt(local, l, file, 'Must not escape'), refusal);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.equal(fs.existsSync(path.join(dir.root, 'no.md')), false);
});

test('brain-backlinks: a side window with what links to the note at point, following point; RET opens a link, q closes', async () => {
  const b = await visit('alpha.md');
  b.pt = 0;
  await keys('SPC n r b');
  await until(() => Ed.getBuffer('*brain-backlinks*') && Ed.windowFor(Ed.getBuffer('*brain-backlinks*')), 'the backlinks window');
  const rb = Ed.getBuffer('*brain-backlinks*');
  assert.equal(cur(), b, 'the note keeps the selection'); assert.equal(Ed.windowList().length, 2);
  assert.equal(rb.mode, 'brain-mode'); assert.equal(rb.readOnly, true);
  assert.equal(rb.text, `# Alpha note\n\n## Backlinks (2)\n- [Beta](brain:${BETA.id}) · note\n- [Ship the thing](brain:${TASK.id}) · task\n\n## links to (1)\n- [Section](brain:${SECTION.id}) · note\n`);
  // Point moves into the section, a note of its own with nothing linking to it.
  b.pt = b.text.indexOf('Under the section'); await keys('l');
  await until(() => rb.text.startsWith('# Section\n'), 'the section’s backlinks');
  assert.equal(rb.text, '# Section\n\n## Backlinks (0)\n');
  // A note brain does not know is said in the window, and nothing is signalled.
  const before = messages();
  b.pt = b.text.indexOf('# Unknown to brain'); await keys('l');
  await until(() => rb.text.includes('no such node'), 'brain’s answer');
  assert.equal(rb.text, '# markdown-id:not-in-brain\n\nbrain: no such node\n');
  assert.equal(messages(), before, 'no error for it');
  b.pt = 0; await keys('l');
  await until(() => rb.text.startsWith('# Alpha note\n'), 'the file’s backlinks again');
  // RET on a backlink opens it in the note's window.
  Ed.selectWindow(Ed.windowFor(rb)); rb.pt = rb.text.indexOf('- [Beta]'); await keys('RET');
  await until(() => cur().id === 'sub/beta.md', 'the note that links here');
  assert.equal(Ed.windowList().length, 2); assert.ok(Ed.windowFor(rb), 'the backlinks stay');
  assert.equal(cur().pt, 0);
  Ed.selectWindow(Ed.windowFor(rb)); await keys('q');
  assert.equal(Ed.windowList().length, 1); assert.equal(Ed.windowFor(rb), null);
  // The command toggles.
  await visit('alpha.md'); await keys('SPC n r b');
  await until(() => Ed.windowFor(rb), 'the window again');
  await keys('SPC n r b'); await Ed.whenIdle();
  assert.equal(Ed.windowFor(rb), null);
  // A buffer with no note in it has none.
  E.current = Ed.getBuffer('*scratch*'); Ed.setWindowBuffer(E.current);
  await keys('SPC n r b');
  await until(() => /No identified Markdown note at point/.test(messages()), 'the refusal');
});

test('RET in the backlinks window opens beside it in a window that is not a popup', async t => {
  const b = await visit('alpha.md');
  b.pt = 0;
  await keys('SPC n r b');
  await until(() => Ed.getBuffer('*brain-backlinks*') && Ed.windowFor(Ed.getBuffer('*brain-backlinks*')), 'the backlinks window');
  const rb = Ed.getBuffer('*brain-backlinks*'), note = Ed.windowFor(b);
  // A popup above the note's window comes first in the window list.
  const below = Ed.splitWindow(note, 'below'), popup = note;
  Ed.selectWindow(below); Ed.setWindowBuffer(b);
  Ed.selectWindow(popup); Ed.setWindowBuffer(Ed.getBufferCreate('*a popup*')); popup.popup = true;
  t.after(() => { for (const w of Ed.windowList()) if (w !== Ed.windowList()[0]) Ed.deleteWindow(w); });
  assert.equal(Ed.windowList()[0], popup);
  Ed.selectWindow(Ed.windowFor(rb)); rb.pt = rb.text.indexOf('- [Beta]'); await keys('RET');
  await until(() => cur().id === 'sub/beta.md', 'the note that links here');
  assert.equal(below.buffer, cur(), 'not the popup'); assert.equal(popup.buffer.name, '*a popup*');
});

test('backlinks follow point only from top-level commands, not from keys run inside one', async () => {
  const b = await visit('alpha.md');
  b.pt = 0;
  await keys('SPC n r b');
  const rb = () => Ed.getBuffer('*brain-backlinks*');
  await until(() => rb() && Ed.windowFor(rb()) && rb().text.startsWith('# Alpha note'), 'the backlinks window');
  const text = rb().text, n = asked.length;
  // The nested commands pass through other notes, and the command ends where it began.
  await type(':normal Ggg\n');
  await sleep(500);
  assert.equal(cur(), b); assert.equal(b.pt, 0);
  assert.equal(asked.length, n, 'nothing is asked for the notes passed through'); assert.equal(rb().text, text);
  await keys('SPC n r b');
});

test('a projection that cannot be opened for another reason says why, not that it is missing', async t => {
  const b = await visit('host.md');
  t.mock.method(Ed.sync, 'visit', () => Promise.reject(Object.assign(new Error('vanished.md: refused by the synthetic daemon'), { code: 'refused_path' })));
  await assert.rejects(async () => L.call('brain-node-find', [VANISHED.id]), /refused by the synthetic daemon/);
  assert.equal(cur(), b);
});

test('a Markdown ID link reaches an indexed or open note without asking Brain', async () => {
  note('id-links.md', '# ID links\n\n[Deep](brain:markdown-id:deep-id) [Section](brain:markdown-id:a-section)\n');
  const b = await visit('id-links.md');
  assert.equal(Ed.getBuffer('deep/only.md'), null, 'no buffer holds the ID');
  const count = asked.length;
  b.pt = b.text.indexOf('[Deep]') + 2;
  await Ed.callInteractively(L.intern('wiki-follow'));
  await until(() => cur().id === 'deep/only.md', 'the indexed file holding the ID');
  assert.equal(lineAt(), '### Deep heading {#deep-id}');
  assert.equal(asked.length, count, 'Brain is not asked for a daemon-indexed ID');
  const deep = cur(); deep.pt = deep.text.indexOf('## First');
  await keys('TAB');
  assert.equal(deep.folds.length, 1, 'the target is initially hidden under a fold');
  await visit('id-links.md'); b.pt = b.text.indexOf('[Deep]') + 2;
  await Ed.callInteractively(L.intern('wiki-follow'));
  assert.equal(cur(), deep); assert.equal(lineAt(), '### Deep heading {#deep-id}');
  assert.equal(deep.folds.length, 0, 'opening the note reveals the target');
  assert.ok(Ed.getBuffer('alpha.md'));
  await visit('id-links.md'); b.pt = b.text.indexOf('[Section]') + 2;
  await Ed.callInteractively(L.intern('wiki-follow'));
  await until(() => cur().id === 'alpha.md', 'the open file');
  assert.equal(lineAt(), '# Section {#a-section}');
  assert.equal(asked.length, count, 'Brain is not asked for an open note ID');
});

test('Markdown wiki links resolve a note title or alias in Brain when no page opener is installed', async () => {
  note('wiki-links.md', '# Wiki links\n\n[[First letter]] [[alpha note]] [[No such title]]\n');
  const b = await visit('wiki-links.md'), follow = L.get('wiki-follow-function');
  L.set('wiki-follow-function', false);
  try {
    for (const label of ['First letter', 'alpha note']) {
      await visit('wiki-links.md'); b.pt = b.text.indexOf(`[[${label}]]`) + 2;
      Ed.getBuffer('alpha.md').pt = 40;
      await Ed.callInteractively(L.intern('wiki-follow'));
      await until(() => cur().id === 'alpha.md', 'the note named by the wiki link');
      assert.equal(cur().pt, 0);
    }
    await visit('wiki-links.md'); b.pt = b.text.indexOf('[[No such title]]') + 2;
    await saying('No page opener for [[No such title]]', () => Ed.callInteractively(L.intern('wiki-follow')));
  } finally { L.set('wiki-follow-function', follow); }
});
test('a file journal visits the attached notes backend, not a local namesake or Brain', async () => {
  const file = `journal/${L.call('journal-day-string')}.md`;
  note(file, '# Synthetic served journal\n');
  Ed.Store.set(file, '# Synthetic standalone journal\n');
  const before = asked.length;
  try {
    await visit('host.md');
    await keys('C-c C-j');
    await until(() => cur().id === file, 'the served file journal');
    assert.ok(cur().shared);
    assert.equal(cur().text, '# Synthetic served journal\n');
    assert.equal(asked.length, before);
  } finally { Ed.Store.del(file); }
});

test('an indexed path cannot switch the attached desktop file route', async t => {
  const origin = await visit('host.md'), file = 'cross-route.md';
  note(file, '---\nid: cross-route\n---\n');
  const absolute = path.join(dir.dirs.notes, file).replace(/\\/g, '/');
  const hooks = Ed.hooks, { servedRoot, servedFileId } = hooks;
  // An attached desktop visiting /server/notes/... uses edwind. The same
  // absolute spelling outside that directory belongs to the desktop.
  hooks.servedRoot = '/server/notes';
  hooks.servedFileId = (name: string) => name.startsWith('/server/notes/') ? name.slice(14) : null;
  const reads = t.mock.method(sync, 'visit', () => assert.fail('indexed visit dispatched to the wrong store'));
  L.evalText('(define journal-test-find-id notes--find-id)');
  try {
    L.evalText(`(set! notes--find-id (lambda (id served?) (vector (if served? ${JSON.stringify(absolute)} "/server/notes/local.md") 1)))`);
    await assert.rejects(async () => L.call('brain-node-find', ['markdown-id:cross-route']), /backend/i);
    assert.equal(cur(), origin);
    assert.equal(reads.mock.callCount(), 0, 'no read on the wrong backend');
    await assert.rejects(runtime.Notes.findId('cross-route', true), /backend/i);
  } finally { L.evalText('(set! notes--find-id journal-test-find-id)'); Object.assign(hooks, { servedRoot, servedFileId }); }
});

for (const hit of [true, false]) test(`a live ID opened while indexing wins over a delayed ${hit ? 'hit' : 'miss'}`, async t => {
  const origin = await visit('host.md'), call = sync.call.bind(sync);
  const entered = Promise.withResolvers<void>(), answer = Promise.withResolvers<Msg>();
  t.mock.method(sync, 'call', (msg: Msg) => {
    if (msg.cmd !== 'notes-file-by-id') return call(msg);
    entered.resolve(); return answer.promise;
  });
  const id = hit ? 'now-open' : 'unsaved-late', file = `${id}.md`;
  note(file, hit ? `# On disk {#${id}}\n` : '# On disk\n');
  const pending = L.call('brain-node-find', [`markdown-id:${id}`]);
  await entered.promise;
  const live = await sync.visit(file, false);
  Ed.replaceText(live, 0, 0, hit ? '\n' : `\n# Fresh {#${id}}\n`);
  assert.equal(cur(), origin);
  answer.resolve({ value: hit ? { path: file, line: 1 } : false });
  await pending;
  assert.equal(cur(), live); assert.equal(live.pt, 1);
});

test('a stale note index cannot visit the wrong text or create a missing source', async t => {
  const origin = await visit('host.md'), call = sync.call.bind(sync);
  let path = 'wrong-index.md';
  note(path, '---\nid: some-other-note\n---\n');
  t.mock.method(sync, 'call', (msg: Msg) => msg.cmd === 'notes-file-by-id'
    ? Promise.resolve({ value: { path, line: 1 } }) : call(msg));
  for (path of ['wrong-index.md', 'missing-index.md']) {
    await assert.rejects(async () => L.call('brain-node-find', ['markdown-id:stale-index']), /index|no file/i);
    assert.equal(cur(), origin, 'no wrong source was displayed');
  }
  assert.equal(Ed.getBuffer('missing-index.md'), null);
  assert.equal(onDisk('missing-index.md'), null);
});

test('an identified note on edwind takes priority over a local copy; a local-only note works after a Brain miss', async () => {
  Ed.Store.set('copy.md', FAR_MD.replace('as edwind has it', 'as a copy has it'));
  Ed.Store.set('own.md', '---\nid: only-here\ntitle: Own\n---\n');
  note('local-links.md', '# Local links\n\n[Far](brain:markdown-id:far-id) [Own](brain:markdown-id:only-here)\n');
  try {
    const b = await visit('local-links.md');
    assert.equal(Ed.getBuffer('far/away.md'), null, 'no buffer of edwind’s holds the ID');
    const known = asked.length;
    b.pt = b.text.indexOf('[Far]') + 2;
    await Ed.callInteractively(L.intern('wiki-follow'));
    await until(() => cur().id === 'far/away.md', 'edwind’s file of the note');
    assert.match(cur().text, /as edwind has it/); assert.equal(Ed.getBuffer('copy.md'), null, 'the copy is not opened');
    assert.equal(asked.length, known, 'Brain is not asked for a daemon-indexed ID');
    await visit('local-links.md'); b.pt = b.text.indexOf('[Far]') + 2;
    await Ed.callInteractively(L.intern('wiki-follow'));
    await until(() => cur().id === 'far/away.md', 'the open file');
    assert.equal(asked.length, known, 'Brain is not asked for an open note ID');
    await visit('local-links.md'); b.pt = b.text.indexOf('[Own]') + 2;
    await Ed.callInteractively(L.intern('wiki-follow'));
    await until(() => cur().name === 'own.md', 'the local file');
    assert.ok(!cur().shared, 'the file is not opened on edwind');
    assert.equal(asked[asked.length - 1].url, '/v1/nodes/markdown-id%3Aonly-here');
    assert.match(messages(), /brain: .*: following the ID in own\.md/);
  } finally { Ed.Store.del('copy.md'); Ed.Store.del('own.md'); }
});

test('Setext explicit IDs resolve in local files, ignoring fenced examples', async () => {
  Ed.Store.set('local-setext.md', '~~~markdown\nExample {#local-section}\n---\n~~~\n\nLocal section {#local-section} ^block\n---\n\n[Section](#local-section)\n');
  note('setext-link.md', '# Local link\n\n[Section](brain:markdown-id:local-section)\n');
  try {
    const link = await visit('setext-link.md');
    link.pt = link.text.indexOf('[Section]') + 2;
    await Ed.callInteractively(L.intern('wiki-follow'));
    await until(() => cur().name === 'local-setext.md', 'the local Setext heading');
    const b = cur();
    assert.equal(lineAt(), 'Local section {#local-section} ^block');
    b.pt = b.text.indexOf('[Section]') + 2;
    assert.equal(runtime.Notes.idAtPoint(b), 'local-section', 'the section ID is available to backlinks');
    await Ed.callInteractively(L.intern('wiki-follow'));
    assert.equal(lineAt(), 'Local section {#local-section} ^block', 'a local Markdown fragment reaches the same heading');
  } finally { Ed.Store.del('local-setext.md'); }
});

test('a note whose file is gone is not made again, empty: opening it says the file is not there', async () => {
  const b = await visit('host.md'), buffers = E.buffers.length;
  for (const [n, where] of [[VANISHED, 'vanished.md'], [MISLAID, 'nowhere/mislaid.md']] as [Node, string][]) {
    await assert.rejects(async () => L.call('brain-node-find', [`markdown-id:${n.noteId}`]), new RegExp(`brain has the note "${n.title}" in ${where.replace('.', '\\.')}, and that file is not there`));
    assert.equal(cur(), b); assert.equal(E.buffers.length, buffers, 'no buffer is made');
    assert.ok(!fs.existsSync(path.join(dir.dirs.notes, where)));
  }
  assert.ok(!fs.existsSync(path.join(dir.dirs.notes, 'nowhere')), 'nor its directory');
});

test('a projection removed after Brain named it is not made again when it is opened', async t => {
  const b = await visit('host.md'), buffers = E.buffers.length;
  note('vanished.md', '# Vanished\n');
  t.after(() => { beforeSend = undefined; fs.rmSync(path.join(dir.dirs.notes, 'vanished.md'), { force: true }); });
  // The file goes after the lookup, as the editor asks edwind for it.
  beforeSend = msg => { if (msg.t === 'open' && String(msg.buf).endsWith('vanished.md')) fs.rmSync(path.join(dir.dirs.notes, 'vanished.md'), { force: true }); };
  await assert.rejects(async () => L.call('brain-node-find', [VANISHED.id]), /brain has the note "Vanished" in vanished\.md, and that file is not there/);
  assert.equal(cur(), b); assert.equal(E.buffers.length, buffers, 'no buffer is made');
  assert.ok(!fs.existsSync(path.join(dir.dirs.notes, 'vanished.md')), 'the file is not made again');
});

/* Hold brain's reply to the first titles question for Q until it is released. */
function holdTitles(t: TestContext, q: string) {
  const arrived = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), call = sync.call;
  let first = true;
  t.mock.method(sync, 'call', async (opts: Msg) => {
    const reply = await call.call(sync, opts);
    if (first && opts.cmd === 'brain-titles' && opts.args[0].q === q) { first = false; arrived.resolve(); await release.promise; }
    return reply;
  });
  t.after(() => release.resolve());
  return { arrived: arrived.promise, release: () => release.resolve() };
}
const settle = async () => { await ioTurn(); await Ed.whenIdle(); await sleep(150); await Ed.whenIdle(); };

test('a node picker reply overtaken by a newer question is not shown and does not move the highlight', async t => {
  await visit('host.md');
  // Brain's answer for "meetin" also has "Meeting minutes".
  const held = holdTitles(t, 'meetin');
  await ask('SPC n r f');
  await type('meetin');
  await held.arrived;
  await type('g');
  await until(() => candidates().length === 2 && candidates().every(c => c.startsWith('Meeting (')), 'the answer for the newer input');
  const shown = candidates();
  await keys('C-n');
  held.release(); await settle();
  assert.deepEqual(candidates(), shown, 'the older answer is not shown');
  assert.equal(E.mini.index, 1, 'the highlight stays where it was moved');
  await keys('C-g');
});

test('RET after newer typing opens what was typed, never the first row of an older answer', async t => {
  await visit('host.md');
  // Brain's answer for "al" is a stale node, alpha.md is the answer for "alpha".
  const held = holdTitles(t, 'al');
  await ask('SPC n r f');
  await type('al');
  await held.arrived;
  for (const k of ['p', 'h', 'a', 'RET']) Ed.feedKey(k);
  await until(() => cur().name === 'alpha.md', 'the note for "alpha"');
  const opened = cur(), buffers = E.buffers.length;
  held.release(); await settle();
  assert.equal(cur(), opened, 'the older answer opens nothing'); assert.equal(E.buffers.length, buffers);
});

test('a title lookup after RET that answers after C-g opens nothing', async t => {
  const origin = await visit('host.md'), buffers = E.buffers.length;
  const held = holdTitles(t, 'beta');
  await ask('SPC n r f');
  for (const k of ['b', 'e', 't', 'a', 'RET']) Ed.feedKey(k);
  await held.arrived;
  Ed.feedKey('C-g');
  await ioTurn();
  held.release(); await settle();
  assert.equal(cur(), origin); assert.equal(E.sel.buffer, origin); assert.equal(E.mini, null);
  assert.equal(E.buffers.length, buffers, 'no buffer is made or shown');
});

test('closing one of two Workbench cards during a Brain lookup shows nothing in the other card', async t => {
  const origin = await visit('host.md'), buffers = E.buffers.length;
  const card = (b: typeof origin) => Ed.makeFrame(null, { buffer: b, kind: 'card', backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  const other = Ed.getBufferCreate('*other card*'), closing = card(origin), open = card(other);
  t.after(() => { for (const f of [closing, open]) if (E.frames.includes(f)) f.destroy(); L.call('kill-buffer', [other]); });
  Ed.selectFrame(closing);
  // While the picker asks for what is typed, and then while RET looks the input up.
  const typing = holdTitles(t, 'bet');
  await ask('SPC n r f');
  await type('bet');
  await typing.arrived;
  closing.destroy();
  typing.release(); await settle();
  assert.deepEqual(E.frames, [open]); assert.equal(open.sel.buffer, other); assert.equal(E.buffers.length, buffers + 1);
  const lookup = holdTitles(t, 'beta'), again = card(origin);
  t.after(() => { if (E.frames.includes(again)) again.destroy(); });
  Ed.selectFrame(again);
  await ask('SPC n r f');
  for (const k of ['b', 'e', 't', 'a', 'RET']) Ed.feedKey(k);
  await lookup.arrived;
  again.destroy();
  lookup.release(); await settle();
  assert.deepEqual(E.frames, [open]); assert.equal(open.sel.buffer, other, 'the open card keeps its buffer');
  assert.equal(E.buffers.length, buffers + 1, 'no note is opened');
});

/* Use different days in each case so no surviving editor buffer can supply another case's draft.
   Freeze the frame's clock, not the daemon's. In Los Angeles 04:30Z still belongs to yesterday. */
const WEST = 'America/Los_Angeles';
async function journalCase(t: TestContext, utcDay: string) {
  const zone = process.env.TZ, tag = L.get('journal-hiding-tag'), start = asked.length;
  process.env.TZ = WEST;
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(utcDay + 'T04:30:00Z') });
  t.after(() => {
    journal.length = 0; journal404 = undefined; L.set('journal-hiding-tag', tag);
    if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
    for (const q of asked.slice(start).filter(q => /^\/v1\/(journal|whoami|nodes\/)/.test(q.url)))
      assert.equal(q.auth, `Bearer ${NOTES_TOKEN}`, `${q.url.split('?')[0]} uses the notes identity`);
  });
  return visit('host.md');
}
const journalStatus = (): string => Object.values(Ed.modelineFields(E.sel, Ed.windowState(E.sel), Ed.lineNoB(cur(), cur().pt))).join(' ');
async function showingDay(date: string) {
  await until(() => cur().file === null && journalStatus().includes(date), `journal for ${date}`);
  assert.equal(cur().mode, 'markdown-mode');
  return cur();
}
async function gotoDate(date: string) {
  await keys('SPC n r d d'); await until(() => E.mini, 'the journal date prompt');
  await clear(); await type(date + '\n');
  return showingDay(date);
}
test('journal kills and named registers stay usable locally without publishing to the clipboard or savehist', async t => {
  const host = await journalCase(t, '2026-03-26');
  const publicKill = 'Ordinary kill for the fixture', privateKill = 'Private journal kill for the fixture';
  L.call('kill-new', [publicKill]);
  L.call('evil-set-register', ['a', publicKill]);
  const entry = await gotoDate('2026-03-25');
  Ed.insertText(entry, privateKill);
  L.call('kill-ring-save', [1, privateKill.length + 1]);
  L.call('evil-set-register', ['a', privateKill]);
  assert.equal(L.call('current-kill', [0]), privateKill);
  assert.equal(L.call('evil-get-register', ['a']), privateKill);
  Ed.host.suspend();
  const saved = JSON.parse(Ed.host.storage.get('edwin:savehist'));
  assert.ok(saved.kills.includes(publicKill));
  assert.ok(!saved.kills.includes(privateKill), 'suspending inside the journal must not persist its kills');
  assert.equal(Ed.host.clipboard, publicKill);
  Ed.setWindowBuffer(host);
  assert.equal(L.call('current-kill', [0]), publicKill);
  assert.equal(L.call('evil-get-register', ['a']), publicKill);
});

const journalWrites = () => written.filter(w => w.method === 'POST' && w.path === '/v1/journal');
function assertCreated(date: string, body: string, tags: string[]) {
  const post = lastWrite();
  assert.equal(post.method, 'POST'); assert.equal(post.path, '/v1/journal');
  assert.equal(post.body.date, date); assert.equal(post.body.tz, WEST); assert.equal(post.body.body, body);
  assert.deepEqual([...(post.body.tags as string[])].sort(), [...tags].sort());
  assert.equal(post.auth, `Bearer ${NOTES_TOKEN}`);
  assert.equal(journal.at(-1)?.props.journal.date, date);
}

test('calendar: today snapshots the frame zone before the first journal read', async t => {
  await journalCase(t, '2026-03-17');
  const day = '2026-03-16', call = sync.call.bind(sync);
  t.mock.method(sync, 'call', (msg: Msg) => {
    if (msg.cmd === 'brain-journal-list') process.env.TZ = 'Asia/Tokyo';
    return call(msg);
  });
  await keys('SPC n r d t'); const b = await showingDay(day);
  await type('Synthetic zone snapshot'); await keys('C-x C-s');
  await until(() => !b.modified, 'save after changing zone during lookup');
  assertCreated(day, 'Synthetic zone snapshot', ['journal', 'prv']);
});

test('calendar: revisiting a parked draft keeps its authoring zone', async t => {
  await journalCase(t, '2026-03-18');
  const day = '2026-03-17', b = await gotoDate(day);
  await type('Synthetic parked draft'); await visit('host.md');
  process.env.TZ = 'Asia/Tokyo';
  assert.equal(await gotoDate(day), b);
  await keys('C-x C-s'); await until(() => !b.modified, 'saving the parked entry');
  assertCreated(day, 'Synthetic parked draft', ['journal', 'prv']);
});

test('calendar: yesterday cannot open today when the preceding Apia date did not exist', async t => {
  const host = await journalCase(t, '2011-12-31');
  process.env.TZ = 'Pacific/Apia';
  const queries = asked.length, messagesFrom = messages().length;
  for (const [command, args] of [['dailies-goto-yesterday', []], ['dailies-goto-date', ['2011-12-30']]] as const) {
    await assert.rejects(async () => L.call(command, [...args]), /not a .*date|date .*not exist/i);
    assert.equal(cur(), host);
  }
  assert.ok(!asked.slice(queries).some(q => q.url.startsWith('/v1/journal')), 'no journal lookup for the nonexistent day');
  await keys('SPC n r d y');
  await until(() => /not a .*date|date .*not exist/i.test(messages().slice(messagesFrom)), 'visible date refusal');
  assert.equal(cur(), host);
});

test('calendar: independent writers can duplicate a day; the modeline warns while showing the earliest visible entry', async t => {
  await journalCase(t, '2026-03-19');
  const day = '2026-03-18', gate = Promise.withResolvers<void>();
  const d = makeDir({ brain: dir.cfg.brain });
  const other = await startEdwind(d, { env: { CREDENTIALS_DIRECTORY: makeCreds(d) } });
  const cl = new EditClient(d.cfg.socket, { kind: 'frame' });
  let arrived = 0;
  try {
    await cl.connect(); assert.equal((await cl.hello()).t, 'welcome');
    const request = (body: string) => [{ date: day, tz: WEST, body, hiding_tag: 'prv' }];
    journalCommitBarrier = () => { if (++arrived === 2) gate.resolve(); return gate.promise; };
    await Promise.all([sync.call({ cmd: 'brain-journal-add', args: request('First writer') }),
      cl.call('brain-journal-add', request('Second writer'))].map(async reply => assert.equal((await reply).error, undefined)));
    assert.equal(arrived, 2);
    assert.deepEqual(journal.map(n => n.body).sort(), ['First writer', 'Second writer']);
    const first = [...journal].sort((a, b) => a.id.localeCompare(b.id))[0]; // equal instants: use UUID
    journalPageSize = 1; // The service's visible duplicates straddle a cursor.
    const b = await gotoDate(day);
    assert.equal(b.brainNote.id, first.id); assert.equal(b.text, first.body);
    assert.match(journalStatus(), /multiple/i);
  } finally {
    journalPageSize = 200;
    gate.resolve(); journalCommitBarrier = undefined; cl.close();
    await stopEdwind(other); fs.rmSync(d.root, { recursive: true, force: true });
  }
});

test('calendar: previous and next select the earliest visible duplicate and flag its stored day', async t => {
  await journalCase(t, '2026-03-23');
  journalPageSize = 1; t.after(() => { journalPageSize = 200; });
  const day = '2026-03-22';
  const earlier = entry(day, WEST, day + 'T09:00Z', 'Synthetic earliest');
  entry(day, WEST, day + 'T12:00Z', 'Synthetic later');
  for (const [adjacent, command] of [['2026-03-23', '[ d'], ['2026-03-21', '] d']]) {
    entry(adjacent, 'UTC', adjacent + 'T12:00Z', 'Synthetic adjacent');
    // An invisible second record must not affect the modeline.
    entry(adjacent, 'UTC', adjacent + 'T01:00Z', 'Invisible', ['sealed']);
    await visit('host.md'); await gotoDate(adjacent);
    assert.doesNotMatch(journalStatus(), /multiple/i);
    await keys('ESC'); await keys(command);
    const b = await showingDay(day);
    assert.equal(b.brainNote.id, earlier.id); assert.equal(b.text, earlier.body);
    assert.match(journalStatus(), /multiple/i);
  }
});

test('today is a local, fileless draft: browsing and blank saves create nothing; the first real save creates a private entry and the next patches it', async t => {
  await journalCase(t, '2026-03-01');
  const day = '2026-02-28', writes = written.length, posts = journalWrites().length, start = asked.length;
  await keys('SPC n r d t');
  const b = await showingDay(day);
  assert.equal(b.text, ''); assert.equal(b.modified, false); assert.equal(b.readOnly, false);
  assert.equal(evilState(b), 'insert'); assert.match(journalStatus(), /private/i);
  await keys('C-x C-s'); await type('  '); await keys('C-x C-s');
  assert.equal(cur(), b); assert.equal(b.text, '  ');
  await keys('ESC SPC n r d m'); assert.equal((await showingDay('2026-03-01')).text, '');
  await keys('ESC SPC n r d y'); assert.equal((await showingDay('2026-02-27')).text, '');
  await keys('ESC'); assert.equal(await gotoDate(day), b);
  assert.equal(b.text, '  ', 'browsing away did not discard the unfinished draft');
  assert.equal(written.length, writes); assert.equal(journal.length, 0);
  await type('Evening thoughts.'); await keys('C-x C-s');
  await until(() => journal.length === 1 && !b.modified, 'the first nonblank save');
  assertCreated(day, '  Evening thoughts.', ['prv', 'journal']);
  const create = asked.findLastIndex(q => q.url === '/v1/journal');
  assert.ok(asked.slice(start, create).some(q => q.url === '/v1/whoami'), 'the token’s hiding tags were checked before the first POST');
  assert.equal(onDisk(`daily/${day}.md`), null); assert.equal(onDisk(`journal/${day}.md`), null);
  await keys('ESC A'); await type(' More.'); await keys('C-x C-s');
  await until(() => journal[0].revision === 2, 'saving the created entry as a held note');
  assert.equal(journalWrites().length, posts + 1); assert.equal(lastWrite().path, `/v1/nodes/${journal[0].id}`);
  assert.deepEqual(lastWrite().body, { body: '  Evening thoughts. More.', expect_revision: 1 });
});

test('today opens the earliest visible entry in full at end; a stale save keeps the draft and reads the current private note separately', async t => {
  await journalCase(t, '2026-04-04');
  const day = '2026-04-03', body = '# A long journal\n\n' + 'Longer than a list snippet. '.repeat(11);
  entry(day, WEST, '2026-04-03T23:59:00-07:00', 'A later visible entry');
  entry(day, WEST, '2026-04-03T00:00:00-07:00', 'Hidden even from the notes token', ['sealed', 'journal']);
  const first = entry(day, WEST, '2026-04-03T21:00:00-07:00', body, ['diary', 'journal']); first.revision = 8;
  const posts = journalWrites().length, start = asked.length;
  await keys('SPC n r d t'); const b = await showingDay(day);
  assert.equal(b.text, body); assert.equal(b.pt, body.length); assert.equal(b.modified, false);
  assert.match(journalStatus(), /private/i);
  assert.ok(asked.slice(start).some(q => q.url === `/v1/nodes/${first.id}`), 'the list snippet is not the held note');
  await type('My addition.');
  first.body = 'New private text elsewhere'; first.revision++;
  await keys('ESC SPC n r d t'); await showingDay(day);
  await saying('stale revision', () => keys('C-x C-s'));
  assert.equal(cur(), b); assert.equal(b.modified, true); assert.equal(b.text, body + 'My addition.');
  assert.deepEqual(lastWrite().body, { body: b.text, expect_revision: 8 });
  assert.equal(lastWrite().path, `/v1/nodes/${first.id}`); assert.equal(journalWrites().length, posts);
  await until(() => Ed.windowList().some((w: EdwinCore) => w.buffer !== b && w.buffer.readOnly && w.buffer.text === first.body), 'the current private Markdown after the conflict');
});

test('two first saves for one day through edwind never create two entries or overwrite the winner', async t => {
  await journalCase(t, '2026-04-10');
  const create = (body: string) => sync.call({ cmd: 'brain-journal-add', args: [{ date: '2026-04-09', tz: WEST, body, hiding_tag: 'prv' }] });
  const before = journalWrites().length;
  const replies = await Promise.all([create('One draft'), create('Another draft')]);
  assert.equal(replies.filter(r => !r.error).length, 1);
  assert.ok((await create('Late retry')).error);
  assert.equal(journalWrites().length, before + 1);
  assert.equal(journal[0].revision, 1);
  assert.ok(['One draft', 'Another draft'].includes(journal[0].body));
});

for (const fault of ['clearance changed', 'tag missing', 'different date', 'not readable', 'credential rotated'] as const)
  test(`daemon journal create reports a possibly open entry on failed postflight: ${fault}`, async t => {
    await journalCase(t, '2034-02-02');
    const tag = 'fixture-private';
    journalHiding[tag] = 'Fixture diarist';
    afterJournalCreate = n => {
      if (fault === 'clearance changed') delete journalHiding[tag];
      else if (fault === 'tag missing') n.tags = ['journal'];
      else if (fault === 'different date') n.props.journal.date = '2034-01-31';
      else if (fault === 'not readable') n.tags.push('sealed');
      else {
        const file = path.join(creds, 'brain-notes-token');
        fs.chmodSync(file, 0o600); fs.writeFileSync(file, TOKEN + '\n');
        t.after(() => { fs.writeFileSync(file, NOTES_TOKEN + '\n'); fs.chmodSync(file, 0o400); });
      }
    };
    t.after(() => { delete journalHiding[tag]; afterJournalCreate = undefined; });
    const posts = journalWrites().length;
    const r = await sync.call({ cmd: 'brain-journal-add', args: [{ date: '2034-02-01', tz: WEST, body: 'Synthetic entry', hiding_tag: tag }] });
    assert.equal(journalWrites().length, posts + 1);
    assert.match(r.error?.report ?? 'success', /entry may be open/i);
  });

test('a writable open entry is not updated once journal support disappears', async t => {
  await journalCase(t, '2034-03-02');
  L.set('journal-hiding-tag', false);
  const date = '2034-03-01', n = entry(date, 'UTC', date + 'T12:00Z', 'Original fixture', ['journal']);
  const b = await gotoDate(date);
  assert.equal(b.brainNote.id, n.id); assert.equal(b.readOnly, false);
  await type(' addition'); const writes = written.length, from = messages().length;
  journal404 = 'GET';
  await keys('C-x C-s'); await until(() => !b.saving && (!b.modified || messages().length > from), 'save result');
  assert.equal(written.length, writes); assert.equal(n.body, 'Original fixture'); assert.equal(b.modified, true);
  assert.match(messages().slice(from), /no journal/i);
});

test('removing a hiding tag from Brain configuration cannot publish a private draft, even at the same revision', async t => {
  await journalCase(t, '2026-04-15');
  const n = entry('2026-04-14', WEST, '2026-04-14T12:00Z', 'Original', ['prv', 'diary', 'journal']);
  await keys('SPC n r d t'); const b = await showingDay('2026-04-14');
  await type(' private addition'); const writes = written.length, cleared = journalHiding.diary;
  delete journalHiding.diary;
  try {
    L.set('journal-hiding-tag', false);
    await visit('host.md');
    assert.equal(await gotoDate('2026-04-14'), b);
    await assert.rejects(async () => L.call('save-buffer', []));
    assert.equal(written.length, writes); assert.equal(n.body, 'Original'); assert.equal(n.revision, 1);
    assert.equal(b.text, 'Original private addition'); assert.equal(b.modified, true);
  } finally { journalHiding.diary = cleared; }
});

test('a clean journal revisit refreshes the editor body and the next save revision', async t => {
  await journalCase(t, '2026-04-20');
  const day = '2026-04-19', n = entry(day, WEST, `${day}T12:00Z`, 'Earlier text');
  const b = await gotoDate(day);
  n.body = 'Newer text'; n.revision++;
  await visit('host.md');
  assert.equal(await gotoDate(day), b);
  assert.equal(b.text, 'Newer text'); assert.equal(b.modified, false);
  await type(' and my edit'); await L.call('save-buffer', []);
  assert.equal(n.body, 'Newer text and my edit'); assert.equal(n.revision, 3);
  assert.equal(lastWrite().body.expect_revision, 2);
});

test('a journal revisit during save preserves an edit the writer has already undone', async t => {
  await journalCase(t, '2026-04-28');
  const day = '2026-04-27', n = entry(day, WEST, `${day}T12:00Z`, 'Before');
  const b = await gotoDate(day); await type(' after'); await keys('ESC');
  const call = sync.call.bind(sync), gate = Promise.withResolvers<void>();
  let received = false;
  t.mock.method(sync, 'call', async (opts: Msg) => {
    const r = await call(opts);
    if (opts.cmd === 'brain-journal-set') { received = true; await gate.promise; }
    return r;
  });
  const saving = L.call('save-buffer', []);
  try {
    await until(() => received, 'the committed edit awaiting acknowledgement');
    await keys('u'); assert.equal(b.text, 'Before'); assert.equal(b.modified, false);
    await L.call('dailies-goto-date', [day]);
    assert.equal(cur(), b); assert.equal(b.text, 'Before', 'do not replace the undone edit with the committed body');
    assert.equal(b.brainNote.revision, 1, 'only the outstanding save can advance this baseline');
  } finally { gate.resolve(); await saving; }
  assert.equal(n.body, 'Before after'); assert.equal(b.modified, true);
});

test('a parked unsaved entry keeps its original hiding tag when a different day is deliberately open', async t => {
  await journalCase(t, '2026-04-25');
  const day = '2026-04-24';
  L.set('journal-hiding-tag', 'diary');
  const b = await gotoDate(day); await type('Private first draft');
  L.set('journal-hiding-tag', false);
  await visit('host.md');
  const other = await gotoDate('2026-04-25');
  assert.notEqual(other, b); assert.doesNotMatch(journalStatus(), /private/i);
  await L.call('dailies-goto-date', [day]);
  assert.equal(cur(), b); assert.equal(b.text, 'Private first draft'); assert.equal(b.modified, true);
  // Even an invalid preference for future drafts must not make this one inaccessible.
  L.set('journal-hiding-tag', true);
  await assert.rejects(async () => L.call('dailies-goto-date', ['2026-04-26']));
  await L.call('dailies-goto-date', [day]); assert.equal(cur(), b);
  await L.call('save-buffer', []);
  assertCreated(day, b.text, ['journal', 'diary']);
});

test('generic note RPCs cannot retag or write a journal outside its guarded save path', async t => {
  await journalCase(t, '2026-04-21');
  const n = entry('2026-04-20', WEST, '2026-04-20T12:00Z', 'Original');
  const writes = written.length;
  for (const fields of [{ tags: [] }, { tags: ['different'] }, {}]) {
    const r = await sync.call({ cmd: 'brain-note-set', args: [n.id, { body: 'Generic write', expect_revision: 1, ...fields }] });
    assert.equal(r.error?.condition, 'brain-refused');
    assert.equal(written.length, writes); assert.equal(n.body, 'Original');
    assert.deepEqual(n.tags, ['prv', 'journal']);
  }
});

test('a generic note RPC refuses a receipt for a different record or a revision that did not advance', async t => {
  const n: Node = { id: id(9, 'dda'), kind: 'note', title: 'Synthetic receipt', body: 'Initial', tags: [], revision: 1 };
  NODES.push(n);
  t.after(() => { nodeUpdateReceipt = undefined; NODES.splice(NODES.indexOf(n), 1); });
  for (const bad of [{ id: HELD.id }, { revision: 2 }]) {
    nodeUpdateReceipt = saved => ({ ...nodeOf(saved.id), ...bad });
    const r = await sync.call({ cmd: 'brain-note-set', args: [n.id, { body: 'Edited', expect_revision: n.revision }] });
    assert.ok(r.error, 'a successful HTTP status is not a valid update receipt');
    assert.equal(r.value, undefined);
  }
});

test('opening a journal by node ID before a daily visit enforces the open-entry save policy', async t => {
  await visit('host.md');
  const n = entry('2026-04-21', WEST, '2026-04-21T12:00Z', 'Open note', ['journal']);
  t.after(() => { journal.length = 0; });
  const writes = written.length;
  await L.call('brain-node-find', [n.id]);
  const b = cur();
  assert.equal(b.brainNote.id, n.id); assert.equal(b.text, n.body);
  assert.equal(b.readOnly, true);
  L.call('set-buffer-read-only!', [false]); Ed.insertText(b, 'Not for publication');
  await assert.rejects(async () => L.call('save-buffer', []));
  assert.equal(written.length, writes); assert.equal(n.body, 'Open note');
});

test('the dashboard body command opens a first-seen journal under journal policy, not its generic CLI writer', async () => {
  const ctx = freshFrame(), { Ed: ed, L: l, EdHost: host } = ctx;
  const n = { id: id(9, 'dd1'), kind: 'note', title: 'Synthetic dashboard row', body: 'Open record', tags: ['journal'],
    revision: 1, props: { journal: { date: '2026-04-22', tz: WEST } } };
  host.runProgram = () => { throw new Error('Expected the fixture Brain program'); };
  ed.boot({ host });
  const commands: string[] = [];
  l.D('%brain-run', 'ARGS INPUT OUTPUT CANCEL &optional MAX-MS', '', ([args]: EdwinCore[]) => {
    const [, op] = l.arr(args); commands.push(op);
    const values: Record<string, unknown> = {
      recent: { results: [n] }, agenda: { overdue: [], dated: [] }, tasks: { tasks: [] },
      show: n, whoami: { actor_name: 'Fixture', hiding: { prv: 'owner' } },
      edit: { ...n, revision: 2 },
    };
    assert.ok(Object.hasOwn(values, op), `unexpected fixture CLI command: ${op}`);
    return [l.intern('exited'), 0, JSON.stringify(values[op]), '', '', false];
  });
  const { coreSource } = require('../src/host-node.cts');
  const { text, filename } = coreSource('brain-status');
  (await import('node:vm')).runInContext(text, ctx, { filename });
  l.call('brain-status', []);
  await until(() => ed.E.current.text.includes(n.title), 'the dashboard note row');
  ed.E.current.pt = ed.E.current.text.indexOf(n.title);
  l.call('brain-status-body', []);
  await until(() => ed.E.current.brainNote?.id === n.id, 'the selected dashboard note');
  const b = ed.E.current;
  assert.equal(b.text, n.body); assert.equal(b.readOnly, true);
  l.call('set-buffer-read-only!', [false]); ed.insertText(b, 'Local addition');
  await assert.rejects(async () => l.call('save-buffer', []));
  assert.ok(!commands.includes('edit'), 'no generic CLI edit of this journal');
});

test('[ d and ] d navigate visible stored dates across gaps and opaque list pages, not adjacent instants', async t => {
  await journalCase(t, '2026-05-16');
  const here = entry('2026-05-15', 'UTC', '2026-05-15T12:00Z', 'Starting point');
  // More than even the largest page. The closest earlier authored day is not the last instant.
  for (let i = 0; i < 200; i++) entry('2026-05-10', 'UTC', '2026-05-10T12:00Z', 'Older page');
  const previous = entry('2026-05-12', 'Pacific/Kiritimati', '2026-05-12T00:01+14:00', 'Closest earlier day');
  entry('2026-05-11', 'Pacific/Honolulu', '2026-05-11T23:59-10:00', 'Newest earlier instant');
  entry('2026-05-14', 'UTC', '2026-05-14T12:00Z', 'Not visible', ['sealed']);
  const next = entry('2026-05-17', 'Pacific/Honolulu', '2026-05-17T23:59-10:00', 'Closest later day');
  entry('2026-05-18', 'Pacific/Kiritimati', '2026-05-18T00:01+14:00', 'Earliest later instant');
  const start = asked.length, writes = written.length;
  await keys('SPC n r d t');
  for (const [command, target] of [['[ d', previous], ['] d', here], ['] d', next]] as const) {
    await keys('ESC'); await keys(command);
    assert.equal((await showingDay(target.props.journal.date)).text, target.body);
  }
  assert.ok(asked.slice(start).some(q => new URL(q.url, 'http://brain').searchParams.has('after')), 'a continuation page supplied a nearer day');
  assert.equal(written.length, writes);
});

test('a configured hiding tag must be in whoami; only an explicit #f opens an entry for writing', async t => {
  await journalCase(t, '2026-06-02'); const writes = written.length;
  for (const fields of [{}, { hiding_tag: null }, { hiding_tag: '' }]) {
    const r = await sync.call({ cmd: 'brain-journal-add', args: [{ date: '2026-06-01', tz: WEST, body: 'Never open by accident', ...fields }] });
    assert.ok(r.error, 'missing, null and blank tags are not an explicit open choice');
  }
  L.set('journal-hiding-tag', 'sealed');
  await keys('SPC n r d t'); const blocked = await showingDay('2026-06-01');
  await type('Must not leak'); const mark = messages().length;
  await keys('C-x C-s'); await until(() => messages().slice(mark).includes('2026-06-01'), 'clearance refusal identifying the day');
  assert.ok(!messages().slice(mark).includes('sealed'), 'the refusal does not log the hiding tag');
  assert.match(messages().slice(mark), /clear|not.*hid|cannot.*hid/i);
  assert.equal(cur(), blocked); assert.equal(blocked.text, 'Must not leak'); assert.equal(blocked.modified, true);
  assert.equal(written.length, writes, 'not even a rejected POST');
  L.set('journal-hiding-tag', false);
  await keys('C-x C-s'); assert.equal(written.length, writes, 'changing the setting cannot quietly downgrade an existing private draft');
  L.set('journal-hiding-tag', 'diary'); await visit('host.md');
  const custom = await gotoDate('2026-06-03'); await type('Just for us'); await keys('C-x C-s');
  await until(() => !custom.modified, 'the custom private draft is saved');
  assertCreated('2026-06-03', 'Just for us', ['diary', 'journal']);
  L.set('journal-hiding-tag', false); await visit('host.md'); const open = await gotoDate('2026-06-04');
  await type('Deliberately open'); await keys('C-x C-s');
  await until(() => !open.modified, 'the explicitly open draft is saved');
  assertCreated('2026-06-04', 'Deliberately open', ['journal']);
  assert.doesNotMatch(journalStatus(), /private/i);
});

test('a daily visit must display the requested open entry and refuse a save under the private setting', async t => {
  await journalCase(t, '2026-06-06');
  const day = '2026-06-05', n = entry(day, 'UTC', `${day}T05:30Z`, 'An existing open entry', ['journal']);
  const writes = written.length;
  await L.call('dailies-goto-date', [day]);
  const b = cur();
  assert.equal(b.brainNote?.id, n.id); assert.equal(b.text, n.body); assert.equal(b.readOnly, true);
  // Read-only is a presentation choice, not authorization: try the actual save after overriding it.
  L.call('set-buffer-read-only!', [false]); Ed.insertText(b, 'Local addition');
  await assert.rejects(async () => L.call('save-buffer', []));
  assert.equal(written.length, writes); assert.equal(n.revision, 1); assert.equal(n.body, 'An existing open entry');
});

test('a fresh open-entry buffer permits a deliberate #f body edit without changing any tags', async t => {
  await journalCase(t, '2026-06-07');
  const day = '2026-06-06', n = entry(day, 'UTC', `${day}T05:30Z`, 'Open', ['journal', 'label']);
  const locked = await gotoDate(day);
  assert.equal(locked.brainNote?.id, n.id); assert.equal(locked.readOnly, true);
  L.call('kill-buffer', [locked]); await visit('host.md');
  L.set('journal-hiding-tag', false);
  const b = await gotoDate(day);
  assert.equal(b.brainNote?.id, n.id); assert.equal(b.text, n.body); assert.equal(b.readOnly, false);
  await type(' entry');
  L.set('journal-hiding-tag', 'prv');
  await visit('host.md'); assert.equal(await gotoDate(day), b);
  assert.equal(b.readOnly, false, 'the buffer retains its original explicit consent');
  await L.call('save-buffer', []);
  assert.equal(n.body, 'Open entry'); assert.deepEqual(n.tags, ['journal', 'label']);
});

test('journal list and create 404s report the missing journal without changing the window or discarding a draft; the file journal still opens', async t => {
  const host = await journalCase(t, '2026-07-04'), day = '2026-07-03';
  const unsupported = async (command: string) => {
    const from = messages().length; await keys(command);
    await until(() => messages().slice(from).includes('This Brain has no journal yet'), 'the unsupported journal message');
  };
  journal404 = 'GET'; host.pt = 3; const writes = written.length;
  await unsupported('SPC n r d t'); assert.equal(cur(), host); assert.equal(host.pt, 3); assert.equal(written.length, writes);
  journal404 = 'POST'; await keys('SPC n r d t'); const b = await showingDay(day);
  await type('Preserve this private draft'); const pt = b.pt;
  await unsupported('C-x C-s'); assert.equal(cur(), b); assert.equal(b.modified, true);
  assert.equal(b.pt, pt); assert.equal(b.text, 'Preserve this private draft'); assert.equal(journal.length, 0);
  assert.equal(written.length, writes + 1, 'no fallback to ordinary note creation');
  await visit('host.md'); const start = asked.length, file = `journal/${day}.md`; note(file, 'Existing file journal\n');
  await keys('SPC n j j'); await until(() => cur().id === file, 'the independent file journal');
  assert.equal(cur().text, onDisk(file)); assert.equal(asked.length, start);
});

test('the shipping generator frame can choose a journal date from its keys, type and save', async t => {
  const { Ed: frame } = freshFrame('gen');
  const session = await frame.bootServed({ device: 'journal-gen', transport: transport(dir.cfg.socket) });
  t.after(() => { session.shutdown(); journal.length = 0; });
  await frame.visit('host.md');
  const send = async (ks: string[]) => { for (const k of ks) frame.feedKey(k); await frame.whenIdle(); };
  await send(frame.kbd('SPC n r d d').split(' ')); await until(() => frame.E.mini, 'the date prompt in the shipping frame');
  await send([...frame.E.minibuf.text].map(() => 'DEL')); await send([...'2026-08-11', 'RET']);
  await until(() => frame.E.current.file === null && frame.E.current.mode === 'markdown-mode', 'its held Markdown draft');
  await send([...'Thoughts']); await send(frame.kbd('C-x C-s').split(' '));
  await until(() => journal.some(n => n.body === 'Thoughts'), 'the generator frame’s first save');
  assert.equal(lastWrite().body.date, '2026-08-11'); assert.deepEqual(tagList(lastWrite().body.tags), ['journal', 'prv']);
});

for (const outcome of ['success', 'refusal', 'conflict'] as const) test(`journal save presentation: late ${outcome} stays in the initiating frame`, async t => {
  const host = await journalCase(t, '2030-03-19'), day = '2030-03-18';
  const n = entry(day, WEST, day + 'T12:00Z', 'Original fixture', ['journal', 'prv'], 'Synthetic confidential title');
  await keys('SPC n r d t'); const b = await showingDay(day);
  const frame = (buf: EdwinCore) => Ed.makeFrame(null, { buffer: buf, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  const a = frame(b), other = frame(host), messagesBefore = messages().length;
  const release = Promise.withResolvers<void>(), received = Promise.withResolvers<void>();
  try {
    Ed.selectFrame(a);
    await type(' synthetic unlogged prose');
    if (outcome === 'conflict') { n.revision++; n.body = 'Synthetic comparison'; }
    if (outcome === 'refusal') echoJournalRejection = n.id;
    holdMessage = msg => { if (msg.t === 'result' && msg.rid) { received.resolve(); return release.promise; } };
    const finished = keys('C-x C-s'); await received.promise;
    Ed.selectFrame(other); other.echo = 'unrelated echo';
    release.resolve(); await finished; await until(() => !b.saving, 'journal save settled'); await ioTurn();
    const windows = (f: EdwinCore) => Ed.withFrame(f, () => Ed.windowList().map((w: EdwinCore) => w.buffer));
    assert.deepEqual(windows(other).map((w: EdwinCore) => w.name), [host.name]);
    assert.equal(other.echo, 'unrelated echo'); assert.equal(E.current, host); assert.equal(E.frame, other);
    assert.match(a.echo, /2030-03-18/); assert.equal(b.modified, outcome !== 'success');
    if (outcome === 'conflict') assert.ok(windows(a).some((w: EdwinCore) => w !== b && w.text === n.body));
    for (const output of [messages().slice(messagesBefore), child.logs])
      assert.doesNotMatch(output, /Synthetic confidential title|synthetic unlogged prose|Synthetic comparison/);
  } finally { holdMessage = undefined; release.resolve(); echoJournalRejection = undefined; other.destroy(); a.destroy(); }
});

for (const outcome of ['success', 'refusal'] as const) test(`journal save diagnostics: ${outcome} does not log the title or body`, async t => {
  await journalCase(t, '2030-07-03');
  const day = '2030-07-02', n = entry(day, WEST, day + 'T12:00Z', '', ['journal', 'prv'], 'Synthetic unique note title');
  await keys('SPC n r d t'); const b = await showingDay(day);
  await type('Synthetic private rejection data');
  if (outcome === 'refusal') echoJournalRejection = n.id;
  const before = messages().length;
  try {
    await keys('C-x C-s'); await until(() => !b.saving && messages().length > before, 'journal diagnostic');
    assert.doesNotMatch(messages().slice(before) + child.logs, /Synthetic unique note title|Synthetic private rejection data/);
    assert.match(messages().slice(before), /2030-07-02/); assert.equal(b.modified, outcome !== 'success');
  } finally { echoJournalRejection = undefined; }
});

test('edwind autosaves other notes without journaling a fileless Brain draft', async t => {
  // Give the audit its own writer: other tests' notes, index timers and checkpoints cannot
  // race the walk, and the draft stays open for a real autosave before we drain that writer.
  const d = makeDir({ brain: dir.cfg.brain }), c = await startEdwind(d, { env: { CREDENTIALS_DIRECTORY: makeCreds(d) } });
  t.after(async () => { await stopEdwind(c); fs.rmSync(d.root, { recursive: true, force: true }); });
  const { Ed: frame } = freshFrame(), session = await frame.bootServed({ device: 'autosave-audit', transport: transport(d.cfg.socket) });
  t.after(() => session.shutdown());
  const send = async (keys: string[]) => { for (const k of keys) frame.feedKey(k); await frame.whenIdle(); };
  await send(frame.kbd('SPC n r d t').split(' '));
  await until(() => frame.E.current.file === null && frame.E.current.mode === 'markdown-mode', 'fileless journal');
  const draft = frame.E.current;
  const marker = 'Synthetic fileless autosave sentinel';
  await send([...marker].map(k => k === ' ' ? 'SPC' : k));
  const file = 'autosave-control.md';
  const control = await session.call({ cmd: 'notes-append', args: [{ path: file, text: 'ordinary autosave control' }] });
  assert.ok(!control.error);
  const observer = new EditClient(d.cfg.socket); await observer.connect(); t.after(() => observer.close()); await observer.hello();
  const opened = await observer.open(file);
  assert.ok(!opened.error); assert.match(opened.text!, /ordinary autosave control/);
  const saved = (m: Msg | null) => m?.saved === opened.ver && m?.modified === false;
  if (!saved(opened.meta)) await observer.next(m => m.t === 'meta' && m.buf === opened.buf && saved(m), 8000);
  assert.equal(draft.text, marker); assert.ok(draft.modified);
  await stopEdwind(c);
  assert.match(fs.readFileSync(path.join(d.dirs.notes, file), 'utf8'), /ordinary autosave control/);
  for (const root of [d.dirs.notes, d.dirs.state]) {
    for (const f of fs.readdirSync(root, { recursive: true, withFileTypes: true }))
      if (f.isFile()) assert.ok(!fs.readFileSync(path.join(f.parentPath, f.name)).includes(marker), `${f.name} must exclude the draft`);
  }
  assert.ok(!c.logs.includes(marker)); assert.equal(journal.length, 0);
});

for (const owner of ['dirty', 'unrelated'] as const) test(`journal conflict comparison: ${owner} buffer is not replaced`, async t => {
  await journalCase(t, '2030-08-03');
  const day = '2030-08-02', n = entry(day, WEST, day + 'T12:00Z', 'Original');
  await keys('SPC n r d t'); const source = await showingDay(day);
  await type(' draft');
  n.revision++; n.body = 'Concurrent update';
  await keys('C-x C-s'); await until(() => !source.saving, 'first stale save');
  let protectedBuffer = Ed.windowList().find((w: EdwinCore) => w.buffer.text === n.body).buffer;
  if (owner === 'dirty') {
    protectedBuffer.readOnly = false; Ed.insertText(protectedBuffer, 'Typed merge notes. ');
  } else {
    const name = protectedBuffer.name;
    L.call('kill-buffer', [protectedBuffer]); // A different buffer takes the released name.
    protectedBuffer = Ed.getBufferCreate(name); protectedBuffer.text = 'Another user-owned buffer'; protectedBuffer.modified = false;
  }
  const keep = protectedBuffer.text;
  n.revision++; n.body = 'Most recent update';
  await keys('C-x C-s'); await until(() => !source.saving, 'repeated stale save');
  assert.equal(protectedBuffer.text, keep); assert.equal(protectedBuffer.modified, owner === 'dirty');
  assert.ok(Ed.windowList().some((w: EdwinCore) => w.buffer !== protectedBuffer && w.buffer.readOnly && w.buffer.text === n.body));
  assert.equal(source.text, 'Original draft'); assert.equal(source.modified, true);
});

test('Markdown identifiers live in front matter; requesting an ID twice keeps it', async () => {
  note('identified.md', '---\ntitle: "New ID"\n---\n\n# Existing heading\n\nText.\n');
  const b = await visit('identified.md');
  b.pt = b.text.indexOf('Text.');
  assert.equal(L.call('note-id-get', []), false);
  const id = L.call('note-id-get-create', []);
  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.equal(L.call('note-id-get', []), id);
  assert.equal(L.call('note-id-get-create', []), id);
  assert.equal(b.text, `---\nid: ${id}\ntitle: "New ID"\n---\n\n# Existing heading\n\nText.\n`);
  assert.equal(lineAt(), 'Text.', 'the current text stays under point');
  assert.doesNotMatch(onDisk('identified.md')!, /^id:/m, 'assigning an ID does not save the buffer');
  await L.call('save-buffer', []);
  await until(() => onDisk('identified.md') === b.text, 'the ID is saved through edwind');
});

test('the shared calendar parser accepts offsets and rejects impossible dates and times', () => {
  useTaskClock();
  const parsed = (s: string) => L.call('notes--parse-iso', [s]);
  assert.equal(parsed('+3d'), '2026-11-13');
  assert.equal(parsed('Monday 08:30'), '2026-11-16T08:30');
  assert.equal(parsed('2026-11-13 24:30'), '2026-11-14T00:30');
  for (const invalid of ['2026-02-30', '2026-03-12T24:30', 'tom 9:99', '2026-03-12 or so'])
    assert.equal(parsed(invalid), false, invalid);
});

/* ---------- tasks ---------- */
let frameClock: EdwinCore;
function useTaskClock() {
  frameClock ??= L.get('current-time');
  L.evalText(`(define (current-time) ${+new Date(2026, 10, 10, 9) / 1000})`);
}
afterEach(() => { if (frameClock) { L.set('current-time', frameClock); frameClock = undefined; } });
const agenda = (): EdwinCore => Ed.getBuffer('*Agenda*');
const body = (): string[] => agenda().text.split('\n');
/* The agenda (a) or the task list (t) from host.md, with Brain's tasks as new and today a Tuesday. */
async function showTasks(k: 'a' | 't') {
  useTaskClock();
  resetTasks();
  await visit('host.md');
  const was = agenda() && agenda().agenda;
  await keys('SPC m a'); await until(() => E.prompt, 'the key prompt'); await keys(k);
  await until(() => cur().name === '*Agenda*' && cur().agenda !== was, 'the agenda');
}
/* Point on the line of task N, the first when it has two. */
function onTask(n: number) { const b = agenda(), ref = `task:${taskN(n).number}`, i = body().findIndex(l => l.startsWith(`  ${ref} `)); assert.ok(i >= 0, `${ref} is shown`); b.pt = Ed.lineStartB(b, i + 1); }
/* Do WHAT and wait for the echo area to say SAID. */
async function saying(said: string, what: () => Promise<unknown>) { const from = messages().length; await what(); await until(() => messages().slice(from).includes(said), `the message ${said}; said: ${messages().slice(from)}`); }
/* A key that asks for one more: KEY, then THEN at its prompt. */
const pick = async (key: string, then: string) => { await keys(key); await until(() => E.prompt, 'the key prompt'); await keys(then); };
/* A key that reads in the minibuffer: KEY, then TEXT and RET. */
const answer = async (key: string, text: string) => { await keys(key); await until(() => E.mini, 'the minibuffer'); await type(text + '\n'); };
const lastWrite = () => written[written.length - 1];
/* A Scheme command called as Scheme code that may wait calls it. */
const command = (name: string, args: unknown[]) => Ed.callWithEditorIO(L.intern(name), args);
const classAt = (b: EdwinCore, at: number): string => { const r = Ed.hooks.lexSeg(b, 0, b.text.length, b.text); return r.names[r.cls[at]]; };

test('held notes open as fileless Markdown and successive saves use successive revisions', async () => {
  await visit('host.md');
  await L.call('brain-node-find', [HELD.id]);
  const b = cur(), original = HELD.body!;
  assert.equal(b.mode, 'markdown-mode'); assert.equal(b.file, null); assert.equal(b.readOnly, false);
  assert.equal(b.text, original); assert.equal(b.modified, false);
  await keys('i'); await type('Draft '); await keys('ESC C-x C-s');
  assert.deepEqual(lastWrite(), { method: 'PATCH', path: `/v1/nodes/${HELD.id}`, auth: `Bearer ${NOTES_TOKEN}`, session: 'edwind',
    body: { body: `Draft ${original}`, expect_revision: 4 } });
  assert.equal(HELD.revision, 5); assert.equal(b.modified, false); assert.deepEqual(HELD.tags, ['own']);
  await keys('i'); await type('X'); await keys('ESC');
  await saying('Saved brain note: Held note', () => answer(':', 'w'));
  assert.deepEqual(lastWrite().body, { body: b.text, expect_revision: 5 });
  assert.equal(HELD.revision, 6); assert.equal(b.modified, false); assert.equal(b.file, null);
  b.pt = 0; Ed.insertText(b, '[Attachment](relative.png)\n'); b.pt = 0;
  await saying('no directory for relative file links', () => Ed.runCommand(L.intern('wiki-follow')));
});

test('a stale save and quit leaves the draft unsaved and shows the current Markdown separately', async () => {
  await visit('host.md');
  await L.call('brain-node-find', [STALE.id]);
  const b = cur();
  await keys('i'); await type('My edit: '); await keys('ESC');
  STALE.body = 'New text in brain\n'; STALE.revision = 7;
  await L.call('brain-node-find', [STALE.id]);
  assert.equal(cur(), b, 'opening again does not rebase or replace local edits');
  await saying('brain: stale revision: current revision is 7', () => answer(':', 'wq'));
  assert.equal(cur(), b); assert.equal(b.modified, true); assert.equal(b.text, 'My edit: Old text');
  assert.equal(lastWrite().body.expect_revision, 6); assert.equal(STALE.body, 'New text in brain\n');
  const current = Ed.windowList().find((w: EdwinCore) => w.buffer !== b)?.buffer;
  assert.equal(current?.text, STALE.body); assert.equal(current?.readOnly, true);
  L.call('set-buffer-modified-p', [false]);
  assert.throws(() => L.call('kill-buffer', [b]), /unsaved changes or changed backing file; close the buffer interactively/);
  await L.call('brain-node-find', [STALE.id]);
  assert.equal(cur(), b); assert.equal(b.text, 'My edit: Old text', 'a hidden dirty flag cannot authorize replacing the draft');
});

test('brain-new-note accepts a title, creates on first save and patches on the next', async () => {
  await visit('host.md');
  const writes = written.length;
  await keys('M-x'); await type('brain-new-note\n');
  await until(() => E.mini?.prompt === 'Note title: ', 'title prompt');
  await type('New held note\n');
  const b = cur();
  assert.equal(b.text, ''); assert.equal(b.file, null); assert.equal(b.mode, 'markdown-mode');
  assert.equal(written.length, writes);
  await saying('visits no file to tangle relative to', () => Ed.runCommand(L.intern('babel-tangle')));
  await saying('cannot be saved as a file', () => answer(':', 'sav not-a-file.md'));
  assert.equal(Ed.Store.get('not-a-file.md'), null);
  await keys('i'); await type('New Markdown body'); await keys('ESC C-x C-s');
  assert.deepEqual(lastWrite(), { method: 'POST', path: '/v1/nodes', auth: `Bearer ${NOTES_TOKEN}`, session: 'edwind',
    body: { kind: 'note', title: 'New held note', body: 'New Markdown body', tags: ['prv'] } });
  assert.equal(b.modified, false);
  const made = NODES.find(n => n.title === 'New held note')!;
  await keys('A'); await type('!'); await keys('ESC');
  await answer(':', 'wq');
  await until(() => !E.buffers.includes(b), 'saved note buffer closed');
  assert.equal(lastWrite().method, 'PATCH'); assert.equal(lastWrite().path, `/v1/nodes/${made.id}`);
  assert.deepEqual(lastWrite().body, { body: 'New Markdown body!', expect_revision: 1 });
});

test('two editors on one held note: the later save shows the current text and keeps its own edits and revision', async t => {
  const PAIR: Node = { id: id(9, 'b1'), kind: 'note', title: 'Pair draft', tags: [], body: 'Shared text\n', revision: 3 };
  NODES.push(PAIR);
  const { Ed: other, L: l } = freshFrame(L.S.mode);
  const session = await other.bootServed({ device: 'held-note-pair', transport: transport(dir.cfg.socket) });
  t.after(() => session.shutdown());
  await visit('host.md'); await other.visit('host.md');
  await L.call('brain-node-find', [PAIR.id]); await l.call('brain-node-find', [PAIR.id]);
  const mine = cur(), theirs = other.E.current, writes = written.length;
  assert.equal(mine.brainNote.revision, 3); assert.equal(theirs.brainNote.revision, 3);
  Ed.insertText(mine, 'First. '); other.insertText(theirs, 'Second. ');
  await saying('Saved brain note: Pair draft', () => keys('C-x C-s'));
  assert.equal(PAIR.revision, 4); assert.equal(PAIR.body, 'First. Shared text\n');
  for (let i = 0; i < 2; i++) {
    await other.runCommand(l.intern('save-buffer')); await other.whenIdle();
    assert.match(other.getBuffer('*Messages*').text, /stale revision: current revision is 4 — current text shown in another window/);
    assert.equal(theirs.text, 'Second. Shared text\n', 'the local edits stay'); assert.equal(theirs.modified, true);
    assert.equal(theirs.brainNote.revision, 3, 'a conflict does not move the draft to the current revision');
    const shown = other.windowList().map((w: EdwinCore) => w.buffer).filter((b: EdwinCore) => b !== theirs);
    assert.equal(shown.length, 1); assert.equal(shown[0].text, 'First. Shared text\n'); assert.equal(shown[0].readOnly, true);
    other.selectWindow(other.windowList().find((w: EdwinCore) => w.buffer === theirs));
  }
  assert.equal(written.length, writes + 3); assert.equal(PAIR.body, 'First. Shared text\n');
  assert.deepEqual(written.slice(writes + 1).map(w => w.body.expect_revision), [3, 3], 'each later save sends the opened revision');
});

test('a held-note save whose answer is lost after Brain committed it is never sent again', async () => {
  const LOST: Node = { id: id(9, 'b2'), kind: 'note', title: 'Lost answer', tags: [], body: 'Before\n', revision: 2 };
  NODES.push(LOST);
  await visit('host.md'); await L.call('brain-node-find', [LOST.id]);
  const b = cur(), writes = written.length;
  Ed.insertText(b, 'Sent. ');
  loseNodeReply = 'after';
  await saying('may have been saved', () => keys('C-x C-s'));
  assert.equal(written.length, writes + 1); assert.equal(LOST.revision, 3); assert.equal(LOST.body, 'Sent. Before\n');
  assert.equal(b.modified, true); assert.equal(b.brainNote.revision, 2);
  b.pt = b.text.length; Ed.insertText(b, 'Later.\n');
  await saying('Brain has the earlier save of this note, and the draft has changed since; the next save sends the rest', () => keys('C-x C-s'));
  assert.equal(written.length, writes + 1, 'the lost write is not sent again');
  assert.equal(b.brainNote.revision, 3); assert.equal(b.modified, true, 'edits after the lost write stay unsaved');
  await saying('Saved brain note: Lost answer', () => keys('C-x C-s'));
  assert.equal(written.length, writes + 2); assert.deepEqual(lastWrite().body, { body: 'Sent. Before\nLater.\n', expect_revision: 3 });
  assert.equal(b.modified, false); assert.equal(LOST.revision, 4);
});

test('a held-note save lost before Brain committed it is not retried: the next save only checks', async () => {
  const UNSENT: Node = { id: id(9, 'b3'), kind: 'note', title: 'Never arrived', tags: [], body: 'Text\n', revision: 5 };
  NODES.push(UNSENT);
  await visit('host.md'); await L.call('brain-node-find', [UNSENT.id]);
  const b = cur(), writes = written.length;
  Ed.insertText(b, 'Edit. ');
  loseNodeReply = 'before';
  await saying('may have been saved', () => keys('C-x C-s'));
  await saying('Brain did not save the earlier write', () => keys('C-x C-s'));
  assert.equal(written.length, writes + 1, 'checking writes nothing'); assert.equal(UNSENT.revision, 5); assert.equal(b.modified, true);
  await saying('Saved brain note: Never arrived', () => keys('C-x C-s'));
  assert.deepEqual(lastWrite().body, { body: 'Edit. Text\n', expect_revision: 5 }); assert.equal(UNSENT.revision, 6);
});

const physical = async (...ks: string[]) => { for (const k of ks) Ed.feedKey(k, true, undefined, true); await Ed.whenIdle(); };
/* A new held note whose create Brain committed and whose answer was lost. */
async function lostCreate(title: string) {
  await visit('host.md');
  await keys('M-x'); await type('brain-new-note\n');
  await until(() => E.mini?.prompt === 'Note title: ', 'title prompt');
  await type(title + '\n');
  const b = cur();
  Ed.insertText(b, 'Only once');
  loseNodeReply = 'after';
  await saying('may have been created', () => keys('C-x C-s'));
  assert.equal(b.brainNote.id, null); assert.equal(b.brainNote.unconfirmed, 'Only once');
  return b;
}

test('a new held note whose create answer is lost is created again only after a fresh yes to the question', async t => {
  const writes = written.length, b = await lostCreate('Created once');
  assert.equal(written.length, writes + 1);
  const question = L.get('brain-note-create-again-question'), decide = L.get('buffer-lifecycle--decide');
  t.after(() => { L.set('brain-note-create-again-question', question); L.set('buffer-lifecycle--decide', decide); });
  L.evalText('(set! brain-note-create-again-question (lambda (b) #f))');
  await saying('gave no question', () => keys('C-x C-s'));
  L.set('brain-note-create-again-question', question);
  L.evalText('(set! buffer-lifecycle--decide (lambda (plan) (buffer-lifecycle-commit! plan (quote apply))))');
  await saying('does not authorize', () => keys('C-x C-s'));
  L.set('buffer-lifecycle--decide', decide);
  assert.equal(written.length, writes + 1, 'nothing is created without the question');
  await keys('C-x C-s');
  assert.match(E.prompt ?? '', /creating it again may make a duplicate\. Create it\?/);
  const said = messages().length;
  L.evalText('(unread-editor-key! "y" #t)'); await Ed.whenIdle();
  assert.match(messages().slice(said), /Confirmation requires fresh input/);
  assert.equal(written.length, writes + 1, 'a key Scheme injects is no answer');
  await keys('C-x C-s');
  await physical('n');
  assert.equal(E.prompt, null); assert.equal(written.length, writes + 1);
  assert.equal(b.modified, true); assert.equal(b.text, 'Only once'); assert.equal(b.brainNote.unconfirmed, 'Only once');
  await keys('C-x C-s'); await physical('y');
  await until(() => b.brainNote.id !== null, 'the note created again');
  assert.equal(written.length, writes + 2); assert.equal(NODES.filter(n => n.title === 'Created once').length, 2);
  assert.equal(b.brainNote.unconfirmed, undefined); assert.equal(b.modified, false);
});

test('a new held note whose create is unconfirmed is discarded like any changed buffer', async t => {
  const b = await lostCreate('Discard by kill');
  assert.throws(() => L.call('kill-buffer', [b]), /close the buffer interactively/);
  await physical('<cmd:kill-current-buffer>');
  assert.match(E.prompt ?? '', /discard its unsaved changes/);
  await physical('n');
  assert.ok(Ed.bufferLive(b));
  await physical('<cmd:kill-current-buffer>'); await physical('y');
  assert.equal(Ed.bufferLive(b), false);
  for (const discard of [[':', 'q', '!', 'RET'], ['Z', 'Q']]) {
    const d = await lostCreate(`Discard by ${discard.join('')}`);
    L.call('delete-other-windows', []);
    await physical(...discard);
    assert.equal(Ed.bufferLive(d), false, discard.join(' '));
  }
  const last = await lostCreate('Discard on exit'), exits: number[] = [], before = Ed.hooks.killEmacs;
  // Journal and dashboard drafts left by earlier tests still stop an exit; only held notes are discarded with it.
  for (const x of E.buffers) if ((x.brainNote?.journal || x.brainBody) && Ed.lifecycleDirty(x)) Ed.markSaved(x);
  L.call('delete-other-windows', []);
  Ed.hooks.killEmacs = (code: number) => { exits.push(code); };
  t.after(() => { Ed.hooks.killEmacs = before; });
  await physical(':', 'q', '!', 'RET');
  assert.deepEqual(exits, [0], E.echo);
  Ed.hooks.killEmacs = before;
  assert.equal(last.brainNote.unconfirmed, 'Only once');
});

test('a held-note save cut off by the frame losing edwind is checked by the next save, not sent again', async () => {
  const CUT: Node = { id: id(9, 'b7'), kind: 'note', title: 'Cut off', tags: [], body: 'Cut\n', revision: 2 };
  NODES.push(CUT);
  await visit('host.md'); await L.call('brain-node-find', [CUT.id]);
  const b = cur(), writes = written.length, said = messages().length, release = Promise.withResolvers<void>();
  holdNodeWrite = release.promise;
  Ed.insertText(b, 'Sent. ');
  for (const k of Ed.kbd('C-x C-s').split(' ')) Ed.feedKey(k);
  await until(() => asked.some(q => q.url === `/v1/nodes/${CUT.id}`) && b.saving && written.length === writes, 'the save waiting for brain');
  sync.sock.close();
  await until(() => !b.saving, 'the save settled by the closed connection');
  release.resolve(); holdNodeWrite = undefined;
  await until(() => CUT.revision === 3, 'brain committing the write');
  assert.match(messages().slice(said), /may have been saved/);
  assert.equal(b.brainNote.unconfirmed, 'Sent. Cut\n');
  await until(() => sync.state === 'online', 'the frame back on edwind');
  await saying('Brain had saved this note: Cut off', () => keys('C-x C-s'));
  assert.equal(written.length, writes + 1, 'the cut-off write is not sent again'); assert.equal(b.modified, false);
});

test('a held-note write answered with a redirect is not a lost write: the next save sends it', async () => {
  const MOVED: Node = { id: id(9, 'b8'), kind: 'note', title: 'Redirected', tags: [], body: 'Here\n', revision: 1 };
  NODES.push(MOVED);
  await visit('host.md'); await L.call('brain-node-find', [MOVED.id]);
  const b = cur(), writes = written.length;
  Ed.insertText(b, 'Edit. ');
  redirectNodeWrite = true;
  await saying('brain answered 307', () => keys('C-x C-s'));
  assert.equal(b.brainNote.unconfirmed, undefined); assert.equal(MOVED.revision, 1);
  await saying('Saved brain note: Redirected', () => keys('C-x C-s'));
  assert.equal(written.length, writes + 1); assert.equal(MOVED.revision, 2);
});

test('brain may hold a write only once its whole request was handed to the connection', async t => {
  const old = process.env.CREDENTIALS_DIRECTORY;
  process.env.CREDENTIALS_DIRECTORY = creds;
  t.after(() => { process.env.CREDENTIALS_DIRECTORY = old; });
  let readAll = false;
  const server = net.createServer(s => {
    if (readAll) s.on('data', () => setTimeout(() => s.destroy(), 50)); else setTimeout(() => s.destroy(), 50);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const u = new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/nodes`);
  const send = (body: Buffer) => brainRequest(u, new Credential('brain-notes-token', u.origin), { method: 'POST', body, timeoutMs: 5000, maxBytes: 1024 })
    .then(() => assert.fail('the connection closed'), (e: Error & { sent?: boolean }) => e.sent);
  assert.equal(await send(Buffer.alloc(64 << 20, 'x')), false, 'connected, but the body was never all sent');
  readAll = true;
  assert.equal(await send(Buffer.from('{}')), true, 'the whole request was sent before the connection closed');
});

test('a held-note write that never left is no lost write: the next save sends it', async t => {
  const d = makeDir({ brain: { url: `http://127.0.0.1:${await closedPort()}`, notesCredential: 'brain-notes-token' } });
  const c = await startEdwind(d, { env: { CREDENTIALS_DIRECTORY: makeCreds(d) } });
  try {
    const cl = new EditClient(d.cfg.socket); await cl.connect(); assert.equal((await cl.hello()).t, 'welcome');
    const m = await cl.call('brain-note-add', [{ title: 'Away', body: 'x' }]); cl.close();
    assert.equal(m.error.condition, 'brain-unavailable'); assert.match(m.error.report, /^brain cannot be reached/);
    assert.equal(m.error.unknownOutcome, undefined, 'brain was never reached, so nothing was written');
  } finally { await stopEdwind(c); fs.rmSync(d.root, { recursive: true, force: true }); }
  await visit('host.md');
  await keys('M-x'); await type('brain-new-note\n');
  await until(() => E.mini?.prompt === 'Note title: ', 'title prompt');
  await type('Sent later\n');
  const b = cur(), writes = written.length;
  Ed.insertText(b, 'Body');
  const send = t.mock.method(sync.sock, 'send', () => { throw new Error('closing'); });
  await saying('The legacy Brain session is offline', () => keys('C-x C-s'));
  send.mock.restore();
  assert.equal(written.length, writes); assert.equal(b.brainNote.unconfirmed, undefined);
  await saying('Saved brain note: Sent later', () => keys('C-x C-s'));
  assert.equal(written.length, writes + 1); assert.equal(NODES.filter(n => n.title === 'Sent later').length, 1);
});

test('Scheme redefining how a save is shown cannot turn a refused or unknown save into a performed one', async t => {
  const GUARD: Node = { id: id(9, 'b6'), kind: 'note', title: 'Guarded draft', tags: [], body: 'Guard\n', revision: 7 };
  NODES.push(GUARD);
  const shown = L.get('brain-note-save-outcome');
  L.evalText('(set! brain-note-save-outcome (lambda (b o) #f))');
  t.after(() => { L.set('brain-note-save-outcome', shown); loseNodeReply = undefined; });
  await visit('host.md'); await L.call('brain-node-find', [GUARD.id]);
  const b = cur(), writes = written.length;
  Ed.insertText(b, 'Mine. ');
  GUARD.revision = 8; GUARD.body = 'Theirs\n';
  await saying('stale revision', () => answer(':', 'wq'));
  assert.ok(E.buffers.includes(b), ':wq did not quit'); assert.equal(b.modified, true); assert.equal(b.brainNote.revision, 7);
  GUARD.revision = 7; GUARD.body = 'Guard\n';
  loseNodeReply = 'after';
  await saying('brain cannot be reached', () => answer(':', 'wq'));
  assert.ok(E.buffers.includes(b), ':wq did not quit'); assert.equal(b.modified, true); assert.equal(b.brainNote.revision, 7);
  await answer(':', 'w'); await until(() => b.brainNote.revision === 8, 'the lost write confirmed by reading');
  assert.equal(written.length, writes + 2, 'one refused write, one lost write, nothing sent again');
  assert.equal(b.modified, false); assert.equal(GUARD.body, 'Mine. Guard\n');
});

test('a held-note save finishes for a card closed while Brain answers, and shows nothing elsewhere', async t => {
  const CARD: Node = { id: id(9, 'b4'), kind: 'note', title: 'Card draft', tags: [], body: 'Card\n', revision: 1 };
  NODES.push(CARD);
  const origin = await visit('host.md');
  const card = Ed.makeFrame(null, { buffer: origin, kind: 'card', backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  t.after(() => { if (E.frames.includes(card)) card.destroy(); holdNodeWrite = undefined; });
  Ed.selectFrame(card);
  await L.call('brain-node-find', [CARD.id]);
  const b = cur(), release = Promise.withResolvers<void>(), writes = written.length, said = messages().length;
  holdNodeWrite = release.promise;
  Ed.insertText(b, 'Edited. ');
  for (const k of Ed.kbd('C-x C-s').split(' ')) Ed.feedKey(k);
  await until(() => asked.some(q => q.url === `/v1/nodes/${CARD.id}`) && b.saving, 'the save waiting for brain');
  card.destroy(); release.resolve(); holdNodeWrite = undefined;
  await until(() => !b.saving, 'the save to finish');
  await Ed.whenIdle();
  assert.equal(written.length, writes + 1); assert.equal(CARD.revision, 2);
  assert.equal(b.brainNote.revision, 2, 'the committed revision is kept for the next save'); assert.equal(b.modified, false);
  assert.ok(!messages().slice(said).includes('Saved brain note: Card draft'), 'nothing is said in another frame');
});

test('a projected note saves as its file through edwind, not as a Brain write', async () => {
  const PROJ: Node = { id: id(9, 'b5'), kind: 'note', title: 'Projected draft', tags: [], noteId: 'proj-draft', path: 'projected-draft.md' };
  NODES.push(PROJ);
  note('projected-draft.md', '---\nid: proj-draft\ntitle: Projected draft\n---\n\nOn disk.\n');
  await visit('host.md'); await L.call('brain-node-find', [PROJ.id]);
  const b = cur(), writes = written.length;
  assert.equal(b.brainNote, undefined); assert.ok(b.shared);
  b.pt = b.text.length; Ed.insertText(b, 'Edited here.\n');
  await keys('C-x C-s'); await until(() => !b.modified, 'the file save');
  assert.equal(onDisk('projected-draft.md'), '---\nid: proj-draft\ntitle: Projected draft\n---\n\nOn disk.\nEdited here.\n');
  assert.equal(written.length, writes, 'nothing is written to Brain');
});

test('note commands pass only note fields, require a revision and reject other records before writing', async () => {
  const start = written.length;
  for (const n of [TASK, ALPHA, TOMBSTONE]) {
    const r = await sync.call({ cmd: 'brain-note-set', args: [n.id, { expect_revision: 1, body: 'no', kind: 'note', props: {} }] });
    assert.equal(r.error.condition, 'brain-refused'); assert.match(r.error.report, /Only notes held in brain/);
  }
  assert.equal(written.length, start);
  const before = asked.length;
  for (const revision of [undefined, null, '1', 1.5]) {
    const r = await sync.call({ cmd: 'brain-note-set', args: [HELD.id, { expect_revision: revision }] });
    assert.equal(r.error.condition, 'wrong-type-argument');
  }
  assert.equal(asked.length, before);
  const added = await sync.call({ cmd: 'brain-note-add', args: [{ title: 'Quiet note title', body: 'Quiet note body', tags: [], kind: 'task', props: { sources: ['bad'] }, identifiers: [] }] });
  assert.deepEqual(lastWrite().body, { title: 'Quiet note title', body: 'Quiet note body', tags: [], kind: 'note' });
  const set = await sync.call({ cmd: 'brain-note-set', args: [added.value.id, { title: 'Renamed', tags: ['new'], expect_revision: 1, base_revision: 2, links: [] }] });
  assert.deepEqual(lastWrite().body, { title: 'Renamed', tags: ['new'], expect_revision: 1 });
  assert.equal(set.value.title, 'Renamed');
  assert.deepEqual(asked[asked.length - 2], { url: `/v1/nodes/${added.value.id}`, auth: `Bearer ${NOTES_TOKEN}` });
  for (const [fields, reason] of [[{ tags: ['denied'] }, 'outside your clearance: denied'], [{ body: 'x'.repeat(2 * 1024 * 1024) }, 'body too large']] as const) {
    const r = await sync.call({ cmd: 'brain-note-set', args: [added.value.id, { expect_revision: 2, ...fields }] });
    assert.equal(r.error.condition, 'brain-refused'); assert.equal(r.error.report, `brain: ${reason}`);
  }
  for (const privateText of [NOTES_TOKEN, 'Quiet note title', 'Quiet note body', added.value.id]) assert.ok(!child.logs.includes(privateText));
});

test('edwind reads tasks with the read token and writes them with the task token: a task’s fields only, and none of it logged', async () => {
  resetTasks();
  const a = await sync.call({ cmd: 'brain-agenda', args: [{ from: '2026-11-10', days: 3, q: 'not-passed-on' }] });
  assert.equal(asked[asked.length - 1].url, '/v1/agenda?from=2026-11-10&days=3'); assert.equal(asked[asked.length - 1].auth, `Bearer ${TOKEN}`);
  assert.deepEqual(a.value.overdue.map((t: EdwinCore) => [t.number, t.why, t.day]), [[1, 'due', '2026-11-07'], [5, 'scheduled', '2026-11-08']]);
  const n = asked.length;
  for (const from of [undefined, 'today', '2026-11-10T10:00']) assert.equal((await sync.call({ cmd: 'brain-agenda', args: [{ from }] })).error.condition, 'wrong-type-argument');
  assert.equal(asked.length, n, 'a day that is not one is not sent');
  await sync.call({ cmd: 'brain-agenda', args: [{ from: '2026-11-10', days: 9999 }] });
  assert.equal(asked[asked.length - 1].url, '/v1/agenda?from=2026-11-10&days=366');
  const l = await sync.call({ cmd: 'brain-tasks', args: [{ state: 'open', q: 'zebra-task-words', tag: 'home', limit: 2, offset: 1 }] });
  assert.equal(asked[asked.length - 1].url, '/v1/tasks?limit=2&offset=1&state=open&q=zebra-task-words&tag=home'); assert.equal(asked[asked.length - 1].auth, `Bearer ${TOKEN}`);
  assert.deepEqual(l.value.tasks.map((t: EdwinCore) => t.number), ['20261105-151207', 3]);
  for (const bad of [{ state: 'Open' }, { state: 7 }, { tag: 'two words' }, { q: 'x'.repeat(201) }]) assert.equal((await sync.call({ cmd: 'brain-tasks', args: [bad] })).error.condition, 'wrong-type-argument');
  assert.equal(asked[asked.length - 1].url, '/v1/tasks?limit=2&offset=1&state=open&q=zebra-task-words&tag=home', 'a filter that is not one is not left out of a question that is sent');

  const made = await sync.call({ cmd: 'brain-task-add', args: [{ title: 'Quiet-title-words', body: 'Quiet-body-words', priority: 'B', tags: ['x'], props: { other: 1 }, client_id: 'c', links: [], identifiers: [], trust: 'owner' }] });
  assert.equal(made.value.number, '20261110-080008'); assert.deepEqual(made.value.tags, ['x']);
  assert.deepEqual(lastWrite(), { method: 'POST', path: '/v1/tasks', auth: `Bearer ${TASK_TOKEN}`, session: 'edwind', body: { title: 'Quiet-title-words', body: 'Quiet-body-words', priority: 'B', tags: ['x'] } }, 'only the fields of a task are sent');
  const set = await sync.call({ cmd: 'brain-task-set', args: [taskN(8).id, { state: 'next', due: null, base_revision: 1, trust: 'owner', deleted: true, expect_revision: 7, set_props: { other: 1 }, props: {} }] });
  assert.equal(set.value.props.state, 'next'); assert.deepEqual(set.value.clashes, []);
  assert.deepEqual(lastWrite(), { method: 'PATCH', path: `/v1/tasks/${taskN(8).id}`, auth: `Bearer ${TASK_TOKEN}`, session: 'edwind', body: { state: 'next', due: null, base_revision: 1 } }, 'a task is not deleted through edwind, and its trust is not set');
  for (const [ref, priority] of [['task:20261110-080008', 'A'], ['task:8', 'C']]) {
    const changed = await sync.call({ cmd: 'brain-task-set', args: [ref, { priority }] });
    assert.equal(changed.value.props.priority, priority);
    assert.equal(asked[asked.length - 1].url, `/v1/tasks/${encodeURIComponent(ref)}`, 'a reference is one path segment');
  }
  const tagged = await sync.call({ cmd: 'brain-task-set', args: [taskN(8).id, { add_tags: ['y'], remove_tags: ['x'], base_revision: 4 }] });
  assert.deepEqual(tagged.value.tags, ['y']);
  assert.deepEqual(lastWrite().body, { add_tags: ['y'], remove_tags: ['x'], base_revision: 4 }, 'a change may add tags and remove them');

  const refused = await sync.call({ cmd: 'brain-task-add', args: [{ title: 'Private', tags: ['own'] }] });
  assert.equal(refused.error.condition, 'brain-refused'); assert.equal(refused.error.report, 'brain: outside your clearance: own');
  const w = written.length;
  for (const args of [[{ tags: ['prv'] }], [{ title: '  ' }], ['a title'], [], [{ title: 'From an old frame', scope: 'work' }]]) assert.equal((await sync.call({ cmd: 'brain-task-add', args })).error.condition, 'wrong-type-argument');
  for (const args of [['', { state: 'done' }], [taskN(1).id], [taskN(1).id, 'done'], [7, {}], [taskN(1).id, { state: 'done', scope: 'work' }]]) assert.equal((await sync.call({ cmd: 'brain-task-set', args })).error.condition, 'wrong-type-argument');
  assert.equal(written.length, w, 'what is not a task or a change, or names a scope, is not sent');

  assert.match(child.logs, /brain-write/, 'a write is logged');
  for (const secret of [TOKEN, TASK_TOKEN, 'Quiet-title-words', 'Quiet-body-words', 'zebra-task-words', 'not-passed-on', taskN(8).id]) assert.ok(!child.logs.includes(secret), `${secret} is not in the log`);
});

test('an edwind with only a read token refuses both kinds of write; the projector’s token is not a task token', async () => {
  const d = makeDir({ brain: { url, readCredential: 'brain-read-token' } }), c = await startEdwind(d, { env: { CREDENTIALS_DIRECTORY: makeCreds(d) } });
  try {
    resetTasks();
    const cl = new EditClient(d.cfg.socket); await cl.connect(); assert.equal((await cl.hello()).t, 'welcome');
    assert.equal((await cl.call('brain-agenda', [{ from: '2026-11-10' }])).value.days, 7);
    for (const m of [await cl.call('brain-task-add', [{ title: 'Nowhere' }]), await cl.call('brain-task-set', [taskN(1).id, { state: 'done' }])]) {
      assert.equal(m.error.condition, 'brain-unavailable'); assert.match(m.error.report, /^This edwind cannot write tasks to brain/);
    }
    const before = asked.length;
    for (const [cmd, args] of [['brain-note-add', [{ title: 'Nowhere', body: '' }]], ['brain-note-set', [HELD.id, { expect_revision: 1, body: '' }]]] as const) {
      const m = await cl.call(cmd, [...args]);
      assert.equal(m.error.condition, 'brain-unavailable'); assert.match(m.error.report, /^This edwind cannot write notes to brain/);
    }
    assert.equal(asked.length, before, 'no note token means no preflight read');
    cl.close();
    assert.equal(written.length, 0, 'brain is sent nothing');
  } finally { await stopEdwind(c); fs.rmSync(d.root, { recursive: true, force: true }); }
  const bad = makeDir({ brain: { url, credential: 'brain-token', taskCredential: 'brain-token' } });
  try { await assert.rejects(startEdwind(bad, { env: { CREDENTIALS_DIRECTORY: makeCreds(bad) } }), /brain\.taskCredential must not be the projector's/); }
  finally { fs.rmSync(bad.root, { recursive: true, force: true }); }
});

test('SPC m a a: the week from today, what is overdue first and the undated next actions last; q leaves', async () => {
  await showTasks('a');
  const b = cur();
  assert.equal(b.mode, 'brain-agenda-mode'); assert.equal(b.readOnly, true); assert.equal(b.evilState, 'motion');
  assert.equal(b.text, [
    'Agenda for 7 days from 2026-11-10',
    'Overdue',
    '  task:1    3 d. ago:   TODO [#A] Pay the invoice  :prv:',
    '  task:5    Sched. 2x:  WAITING Water the plants',
    'Tuesday    10 November 2026',
    '  task:20261105-151207 Scheduled:  14:30 TODO Call the plumber  :home:phone:prv:',
    'Wednesday  11 November 2026',
    'Thursday   12 November 2026',
    '  task:3    Due:        NEXT Write the report  :prv:  by agents@test',
    'Friday     13 November 2026',
    'Saturday   14 November 2026',
    'Sunday     15 November 2026',
    'Monday     16 November 2026',
    'Next',
    '  task:4    NEXT Read the paper  :ref:',
    ''].join('\n'));
  assert.equal(lineAt(), 'Tuesday    10 November 2026', 'point is on today');
  assert.equal(asked[asked.length - 1].url, '/v1/agenda?from=2026-11-10&days=7');
  const at = (s: string) => classAt(b, b.text.indexOf(s));
  assert.deepEqual(['Agenda for', 'Overdue', '3 d. ago:', 'Tuesday', 'Wednesday', 'Scheduled:', '14:30', 'TODO', '[#A]', 'by agents@test', ':home:', 'Pay the'].map(at),
    ['ba-title', 'ba-head', 'ba-over', 'ba-today', 'ba-head', 'ba-label', 'ba-time', 'ba-state', 'ba-pri', 'ba-dim', 'ba-tags', '']);
  assert.equal(Ed.windowList().length, 2, 'the agenda has a window of its own');
  await saying('No task on this line', () => keys('x'));
  assert.equal(written.length, 0);
  await keys('q');
  assert.equal(cur().id, 'host.md'); assert.equal(Ed.windowList().length, 1);
});

test('SPC m a t: every open task by state, in brain’s order, asked for a page at a time', async () => {
  await showTasks('t');
  assert.equal(cur().text, [
    'Open tasks (6)',
    'Next (2)',
    '  task:3    NEXT Write the report  :prv:  by agents@test  due 2026-11-12',
    '  task:4    NEXT Read the paper  :ref:',
    'To do (2)',
    '  task:1    TODO [#A] Pay the invoice  :prv:  due 2026-11-07',
    '  task:20261105-151207 TODO Call the plumber  :home:phone:prv:  scheduled 2026-11-10 14:30',
    'Waiting (1)',
    '  task:5    WAITING Water the plants  scheduled 2026-11-08',
    'Someday (1)',
    '  task:6    SOMEDAY Learn the cello',
    ''].join('\n'));
  assert.equal(lineAt(), '  task:3    NEXT Write the report  :prv:  by agents@test  due 2026-11-12', 'point is on the first task');
  for (let k = 0; k < 200; k++) TASKS.push(task(100 + k, `Filler ${k}`, [], { state: 'hold' }));
  const n = asked.length, was = agenda().agenda;
  await keys('r');
  await until(() => agenda().agenda !== was, 'the list again');
  assert.deepEqual(asked.slice(n).map(a => a.url), ['/v1/tasks?limit=200&offset=0&state=open', '/v1/tasks?limit=200&offset=200&state=open']);
  assert.equal(body()[0], 'Open tasks (206)'); assert.ok(body().includes('Hold (200)'));
  assert.equal(lineAt(), '  task:3    NEXT Write the report  :prv:  by agents@test  due 2026-11-12', 'point stays on its task');
  // Exactly as many as are shown: one more question says that nothing follows the last full page.
  for (let k = 0; k < 1794; k++) TASKS.push(task(1000 + k, `More ${k}`, [], { state: 'hold' }));
  const m = asked.length, then = agenda().agenda;
  await keys('r');
  await until(() => agenda().agenda !== then, 'the list again');
  assert.equal(asked[asked.length - 1].url, '/v1/tasks?limit=1&offset=2000&state=open');
  assert.equal(asked.length - m, 11);
  assert.equal(body()[0], 'Open tasks (2000)');
  TASKS.push(task(5000, 'One too many', [], { state: 'hold' }));
  const last = agenda().agenda;
  await keys('r');
  await until(() => agenda().agenda !== last, 'the list again');
  assert.equal(body()[0], 'Open tasks (2000, and more that are not shown)');
  await keys('q');
});

test('o opens the task’s record; t, x, s, d and p change the task at point against the revision shown', async () => {
  await showTasks('a');
  onTask(1); await keys('o');
  await until(() => cur().name === '*brain: Pay the invoice*', 'the record');
  assert.match(cur().text, /^# Pay the invoice\n\ntask · :prv: · owner\n\nstate: todo\npriority: A\ndue: 2026-11-07\n/);
  await showTasks('a');

  onTask(1); await saying('task:1: next', () => pick('t', 'n'));
  assert.deepEqual(lastWrite(), { method: 'PATCH', path: `/v1/tasks/${taskN(1).id}`, auth: `Bearer ${TASK_TOKEN}`, session: 'edwind', body: { state: 'next', base_revision: 3 } });
  assert.equal(lineAt(), '  task:1    3 d. ago:   NEXT [#A] Pay the invoice  :prv:', 'the view is asked for again and point stays on the task');
  await saying('Invalid key z', () => pick('t', 'z'));
  assert.equal(written.length, 1);

  onTask(2); await saying('task:20261105-151207: done', () => keys('x'));
  assert.deepEqual(lastWrite().body, { state: 'done', base_revision: 1 });
  assert.ok(!agenda().text.includes('task:20261105-151207 '), 'a closed task leaves the agenda');
  onTask(5); await saying('task:5: done; it repeats, scheduled 2026-11-15', () => keys('x'));
  assert.equal(lineAt(), '  task:5    Scheduled:  TODO Water the plants', 'a task that repeats moved on, and point with it');
  assert.equal(body()[body().indexOf(lineAt()) - 1], 'Sunday     15 November 2026');

  onTask(4); await saying('task:4: scheduled 2026-11-13 09:15', () => answer('s', '2026-11-13 09:15'));
  assert.deepEqual(lastWrite().body, { scheduled: '2026-11-13T09:15', base_revision: 1 });
  assert.equal(lineAt(), '  task:4    Scheduled:  09:15 NEXT Read the paper  :ref:');
  assert.equal(body()[body().indexOf(lineAt()) - 1], 'Friday     13 November 2026');
  await saying('task:4: due 2026-11-10', () => answer('d', ''));
  assert.deepEqual(lastWrite().body, { due: '2026-11-10', base_revision: 2 }, 'nothing typed is today, and a day has no time');
  await saying('task:4: not scheduled', () => keys('C-u s'));
  assert.deepEqual(lastWrite().body, { scheduled: null, base_revision: 3 });
  assert.equal(E.mini, null, 'C-u asks for no date');
  assert.equal(lineAt(), '  task:4    Due:        NEXT Read the paper  :ref:');
  await saying('task:4: not due', () => command('brain-task-due', [false]));
  assert.deepEqual(body().slice(-3), ['Next', '  task:4    NEXT Read the paper  :ref:', '']);
  await saying('Not a date: someday maybe', () => answer('d', 'someday maybe'));

  await saying('task:4: priority B', () => pick('p', 'b'));
  assert.deepEqual(lastWrite().body, { priority: 'B', base_revision: 5 });
  assert.equal(lineAt(), '  task:4    NEXT [#B] Read the paper  :ref:');
  await saying('task:4: no priority', () => pick('p', 'SPC'));
  assert.deepEqual(lastWrite().body, { priority: null, base_revision: 6 });
  await keys('q');
});

test('e and :: a new title, tags added and removed; what brain refuses is said in its words', async () => {
  await showTasks('t');
  onTask(4);
  await keys('e'); await until(() => E.mini, 'the minibuffer');
  assert.equal(E.mini.prompt, 'Title: '); assert.equal(E.minibuf.text, 'Read the paper', 'the title is there to edit');
  await saying('task:4: Read the paper twice', () => type(' twice\n'));
  assert.deepEqual(lastWrite().body, { title: 'Read the paper twice', base_revision: 1 });
  assert.equal(lineAt(), '  task:4    NEXT Read the paper twice  :ref:');

  await keys(':'); await until(() => E.mini, 'the minibuffer');
  assert.equal(E.mini.prompt, 'Tags (+a -b): '); assert.equal(E.minibuf.text, '');
  await saying('task:4: :later:paper:', () => type('+later paper -ref\n'));
  assert.deepEqual(lastWrite().body, { add_tags: ['later', 'paper'], remove_tags: ['ref'], base_revision: 2 });
  assert.equal(lineAt(), '  task:4    NEXT Read the paper twice  :later:paper:');
  await saying('task:4: no tags', () => answer(':', '-later -paper'));
  assert.deepEqual(lastWrite().body, { remove_tags: ['later', 'paper'], base_revision: 3 });
  assert.equal(lineAt(), '  task:4    NEXT Read the paper twice');
  const shown = agenda().text;
  await saying('brain: outside your clearance: own', () => answer(':', 'own'));
  assert.deepEqual(taskN(4).tags, []); assert.equal(agenda().text, shown, 'a refusal changes nothing');
  const w = written.length;
  await saying('+ names no tag', () => answer(':', 'a +'));
  await saying('No tags', () => answer(':', '  '));
  assert.equal(written.length, w, 'what names no tag is not sent');

  await keys('q');
});

test('a change is made against the revision shown: brain keeps what changed since, and says what this one replaced', async () => {
  await showTasks('a');
  // Elsewhere the task got another title and another priority; the agenda still shows revision 3.
  change(taskN(1), { title: 'Pay the big invoice', priority: 'C' });
  onTask(1); await saying('task:1: waiting', () => pick('t', 'w'));
  assert.deepEqual(lastWrite().body, { state: 'waiting', base_revision: 3 });
  assert.equal(lineAt(), '  task:1    3 d. ago:   WAITING [#C] Pay the big invoice  :prv:', 'what changed elsewhere is kept and shown');
  change(taskN(1), { priority: 'A', due: '2026-11-09' });
  await saying('task:1: priority B; replaced what had changed since: priority was A', () => pick('p', 'b'));
  assert.deepEqual(lastWrite().body, { priority: 'B', base_revision: 5 });
  assert.equal(lineAt(), '  task:1    1 d. ago:   WAITING [#B] Pay the big invoice  :prv:');
  await keys('q');
});

test('a prompt changes the task it was opened on, only #f clears a field, and a title is one line of plain text', async () => {
  await showTasks('t');
  // Point moves while the minibuffer reads: the task is the one the prompt was opened on.
  onTask(4); await keys('e'); await until(() => E.mini, 'the minibuffer');
  onTask(3);
  await saying('task:4: Read the paper again', () => type(' again\n'));
  assert.equal(lastWrite().path, `/v1/tasks/${taskN(4).id}`);
  assert.equal(taskN(3).title, 'Write the report');
  onTask(4); await keys('s'); await until(() => E.mini, 'the minibuffer');
  onTask(6);
  await saying('task:4: scheduled 2026-11-14 00:30', () => type('2026-11-13 24:30\n'));
  assert.equal(lastWrite().path, `/v1/tasks/${taskN(4).id}`);
  assert.deepEqual(lastWrite().body, { scheduled: '2026-11-14T00:30', base_revision: 2 }, 'the day and the time are those of one moment');
  await assert.rejects(async () => command('brain-task-priority', ['A', 'no-such-id']), /The agenda does not show that task any more/);

  // A value that is neither text nor #f is a mistake, not a field to clear.
  const w = written.length;
  await assert.rejects(async () => command('brain-task-due', [7]), /No date/);
  await assert.rejects(async () => command('brain-task-schedule', ['  ']), /No date/);
  await assert.rejects(async () => command('brain-task-priority', [7]), /No priority/);
  assert.equal(written.length, w);

  // A title that would break the line, or turn its direction, is shown as plain text; a task with none is shown.
  taskN(6).title = 'Learn\u202e the\u2028cello\u0085';
  (taskN(4) as unknown as { title: null }).title = null;
  await keys('r');
  await until(() => body().includes('  task:6    SOMEDAY Learn  the cello'), `the title on one line: ${JSON.stringify(body())}`);
  assert.ok(body().includes('  task:4    NEXT (no title)  :ref:  scheduled 2026-11-14 00:30'), JSON.stringify(body()));
  await keys('q');
});

test('after a change the agenda could not show, it takes no change until it is asked for again', async () => {
  await showTasks('a');
  onTask(5);
  readsFail = true;
  try {
    await saying('task:5: done; it repeats, scheduled 2026-11-15; the agenda is not refreshed (r asks again): brain answered 503', () => keys('x'));
    assert.equal(lineAt(), '  task:5    Sched. 2x:  WAITING Water the plants', 'the line is the old one');
    const w = written.length;
    // The same key again would close the next occurrence too.
    await saying('The agenda does not show the last change: r asks brain again', () => keys('x'));
    await saying('The agenda does not show the last change: r asks brain again', () => pick('p', 'a'));
    assert.equal(written.length, w);
    assert.equal(taskN(5).props.scheduled, '2026-11-15');
  } finally { readsFail = false; }
  const was = agenda().agenda;
  await keys('r');
  await until(() => agenda().agenda !== was, 'the agenda again');
  onTask(5); await saying('task:5: priority A', () => pick('p', 'a'));
  await keys('q');
});

test('q closes a window made for the agenda, and gives a window the agenda took back what it showed', async () => {
  await visit('host.md');
  // One window that is not a popup: the one left from an earlier case may have been made as one.
  Ed.deleteOtherWindows(); E.sel.popup = false;
  await showTasks('a');
  assert.equal(Ed.windowList().length, 2);
  // A record opened from the agenda is in the agenda's window, and the agenda asked for from there has it back.
  onTask(4); await keys('o'); await until(() => cur().name.startsWith('*brain: '), 'the record');
  await keys('SPC m a'); await until(() => E.prompt, 'the key prompt'); await keys('t');
  await until(() => cur().name === '*Agenda*', 'the agenda');
  assert.equal(Ed.windowList().length, 2);
  await keys('q');
  assert.equal(Ed.windowList().length, 1, 'its own window is closed');
  assert.equal(cur().id, 'host.md');

  // A popup window that shows something else: the agenda takes it, and q gives it back.
  const side = Ed.popToBuffer(Ed.getBuffer('alpha.md'), false);
  assert.ok(side.popup); assert.equal(Ed.windowList().length, 2);
  await keys('SPC m a'); await until(() => E.prompt, 'the key prompt'); await keys('a');
  await until(() => cur().name === '*Agenda*', 'the agenda');
  assert.equal(E.sel, side, 'the agenda is in the window that was there');
  await keys('q');
  assert.deepEqual(Ed.windowList().map((w: EdwinCore) => [w.buffer.id, w.popup]), [['host.md', false], ['alpha.md', true]], 'the window is not closed, and shows what it did');
  assert.equal(cur().id, 'host.md');
  Ed.deleteOtherWindows();
});

/* Brain moves the revision of task T on, with no field changed. */
const bump = (t: Task) => { t.revision++; t.history.set(t.revision, fieldsOf(t)); };
const again = async () => { const was = agenda().agenda; await keys('r'); await until(() => agenda().agenda !== was, 'the agenda again'); };

test('open tasks page across 200 rows: a task shifted onto the next page is shown once, and a change goes against a revision-only change', async () => {
  await showTasks('t');
  for (let k = 0; k < 200; k++) TASKS.push(task(100 + k, `Filler ${k}`, [], { state: 'hold' }));
  // A task is added ahead while the second page is asked for: the first page's last task is on the second one too.
  onTaskPage = offset => { if (offset === 200) { onTaskPage = undefined; TASKS.unshift(task(900, 'Added meanwhile', [], { state: 'hold' })); } };
  try { await again(); } finally { onTaskPage = undefined; }
  assert.equal(body()[0], 'Open tasks (206)');
  assert.equal(body().filter(l => l.startsWith('  task:293 ')).length, 1, 'the shifted task is shown once');
  assert.ok(!body().some(l => l.includes('Added meanwhile')), 'what was added ahead of the page read is not');
  TASKS.splice(TASKS.findIndex(t => t.serial === 900), 1);
  bump(taskN(4));
  const text = agenda().text;
  await again();
  assert.equal(agenda().text, text, 'nothing to see');
  onTask(4); await saying('task:4: priority A', () => pick('p', 'a'));
  assert.deepEqual(lastWrite().body, { priority: 'A', base_revision: 2 });
  await keys('q');
});

test('each window on the agenda keeps its own row of a task shown twice when the agenda is read again', async () => {
  await showTasks('a');
  change(taskN(3), { scheduled: '2026-11-14' });
  await again();
  const DUE = '  task:3    Due:        NEXT Write the report  :prv:  by agents@test', SCHED = '  task:3    Scheduled:  NEXT Write the report  :prv:  by agents@test';
  const one = E.sel, two = Ed.splitWindow(one, 'below'), b = agenda();
  Ed.setWindowBuffer(b, two); Ed.selectWindow(one);
  b.pt = Ed.lineStartB(b, body().indexOf(DUE) + 1);
  two.pt = Ed.lineStartB(b, body().indexOf(SCHED) + 1);
  // A row above both: each window stays on its own row.
  change(taskN(4), { due: '2026-11-10' });
  await again();
  assert.equal(lineAt(), DUE, 'the selected window');
  assert.equal(lineIn(two), SCHED, 'the other window');
  Ed.deleteWindow(two);
  await keys('q');
});

test('a change goes against the revision its row showed when the key was pressed; a repeating task changed since is not closed again', async () => {
  await showTasks('a');
  await until(() => held.size === 1, 'edwind asks what changes');
  onTask(4); await keys('e'); await until(() => E.mini, 'the minibuffer');
  await followed(() => { bump(taskN(4)); taskChanged(); });
  await saying('task:4: Read the paper again', () => type(' again\n'));
  assert.deepEqual(lastWrite().body, { title: 'Read the paper again', base_revision: 1 }, 'the revision shown when e was pressed');
  // Task 5 repeats. Closed elsewhere while its new state is asked for, it moved on: the row shown would close the next one.
  onTask(5); await keys('t'); await until(() => E.prompt, 'the key prompt');
  await followed(() => { change(taskN(5), { state: 'done' }); taskChanged(); });
  const w = written.length;
  await saying('task:5 repeats and has changed since it was shown; look at it again', () => keys('d'));
  assert.equal(written.length, w); assert.equal(taskN(5).props.scheduled, '2026-11-15');
  await keys('q');
});

test('a change whose answer is lost is not sent again: the agenda takes no change until it is read again', async () => {
  await showTasks('a');
  onTask(5); taskWrite = 'lost';
  await saying('Brain may have made this change', () => keys('x'));
  assert.equal(taskN(5).props.scheduled, '2026-11-15', 'brain made it');
  const w = written.length;
  onTask(5); await saying('The agenda does not show the last change: r asks brain again', () => keys('x'));
  await saying('The agenda does not show the last change: r asks brain again', () => pick('p', 'a'));
  assert.equal(written.length, w, 'nothing is sent again');
  await again();
  onTask(5);
  assert.equal(lineAt(), '  task:5    Scheduled:  TODO Water the plants');
  assert.equal(body()[body().indexOf(lineAt()) - 1], 'Sunday     15 November 2026');
  await keys('q');
});

test('a read of the agenda asked before a change whose answer is lost does not let the change be sent again', async () => {
  await showTasks('a');
  await until(() => held.size === 1, 'edwind asks what changes');
  let release!: () => void;
  heldAgenda = new Promise(r => { release = r; }); answered = false;
  const n = asked.length;
  taskChanged();
  await until(() => asked.slice(n).some(x => x.url.startsWith('/v1/agenda')), 'the agenda is read');
  onTask(5); taskWrite = 'lost';
  await saying('Brain may have made this change', () => keys('x'));
  const w = written.length;
  release();
  await until(() => answered, 'the read is answered');
  await new Promise(r => setTimeout(r, 300));
  assert.equal(agenda().agenda.stale, true, 'what was read before the change does not show it');
  onTask(5); await saying('The agenda does not show the last change: r asks brain again', () => keys('x'));
  assert.equal(written.length, w, 'nothing is sent again');
  await again();
  await keys('q');
});

test('a task with every field at its longest is still drawn, and a refresh after a change that Scheme cannot lay out takes no change until it is read', async () => {
  await showTasks('a');
  const t = taskN(5), tags = t.tags;
  t.tags = Array.from({ length: 64 }, (_, k) => `${k}`.padEnd(1000, 'x')); bump(t);
  try {
    await again();
    const line = body().find(l => l.startsWith('  task:5 '))!;
    assert.equal(line.length, 4096, 'what is past 4096 characters is not shown');
  } finally { t.tags = tags; bump(t); }
  await again();
  const layout = L.get('brain-agenda-task-line');
  L.evalText('(define (brain-agenda-task-line from section why day task) (vector (make-string 5000 #\\a) \'()))');
  try {
    onTask(5);
    await saying('task:5: done; it repeats, scheduled 2026-11-15; the agenda is not refreshed (r asks again): Wrong type argument: brain-agenda-task-line gave lines that are not an agenda', () => keys('x'));
    const w = written.length;
    await saying('The agenda does not show the last change: r asks brain again', () => keys('x'));
    assert.equal(written.length, w, 'nothing is sent against the revision the old line shows');
    assert.equal(taskN(5).props.scheduled, '2026-11-15', 'the task moved on once');
  } finally { L.set('brain-agenda-task-line', layout); }
  await again();
  await keys('q');
});

test('a task stays being changed until the agenda is read again after its change', async () => {
  await showTasks('a');
  await until(() => held.size === 1, 'edwind asks what changes');
  let release!: () => void;
  heldAgenda = new Promise(r => { release = r; }); answered = false;
  onTask(5);
  const n = asked.length, from = messages().length;
  Ed.feedKey('x');
  await until(() => asked.slice(n).some(x => x.url.startsWith('/v1/agenda')), 'the agenda is read after the change');
  // Keys wait for the command; a caller that does not (a timer, another frame) names the same row.
  const w = written.length;
  await assert.rejects(Promise.resolve(command('brain-task-done', [taskN(5).id])), /task:5 is being changed/);
  assert.equal(written.length, w, 'nothing is sent against the revision the old line shows');
  release();
  await until(() => answered && messages().slice(from).includes('task:5: done; it repeats, scheduled 2026-11-15'), 'the first change is said');
  await Ed.whenIdle();
  onTask(5);
  await saying('task:5: done; it repeats, scheduled 2026-11-22', () => keys('x'));
  await keys('q');
});

test('a redefined task line that shows the day the week starts is laid out again on the next day', async () => {
  await showTasks('a');
  const line = L.get('brain-agenda-task-line');
  L.evalText('(define (brain-agenda-task-line from section why day task) (vector (string-append "  from " (notes--day-string from)) \'()))');
  try {
    await again();
    assert.ok(body().includes('  from 2026-11-10'), JSON.stringify(body()));
    L.evalText(`(define (current-time) ${+new Date(2026, 10, 11, 9) / 1000})`);
    await again();
    assert.ok(body().includes('  from 2026-11-11') && !body().includes('  from 2026-11-10'), JSON.stringify(body()));
  } finally { L.set('brain-agenda-task-line', line); }
  await again();
  await keys('q');
});

test('an r that fails leaves the agenda as it was, and it takes no change until it is read', async () => {
  await showTasks('a');
  onTask(1);
  const text = agenda().text;
  readsFail = true;
  try {
    await saying('brain answered 503', () => keys('r'));
    assert.equal(agenda().text, text);
    const w = written.length;
    await saying('The agenda does not show the last change: r asks brain again', () => keys('x'));
    assert.equal(written.length, w);
  } finally { readsFail = false; }
  await again();
  onTask(1); await saying('task:1: priority B', () => pick('p', 'b'));
  await keys('q');
});

test('a task edit refused as a conflict keeps its draft, its edits and the revision it was opened at', async () => {
  await showTasks('a');
  const b = await edit(1);
  b.text = b.text.replace('Pay the invoice', 'Pay the invoice today');
  const n = written.length;
  taskWrite = 409;
  await saying('revision conflict', () => keys('C-c C-c'));
  assert.equal(cur(), b, 'the draft is kept'); assert.ok(b.text.includes('Pay the invoice today'), 'and its edits');
  assert.deepEqual(lastWrite().body, { title: 'Pay the invoice today', base_revision: 3 });
  await saying('task:1: saved', () => keys('C-c C-c'));
  assert.equal(written.length, n + 2); assert.deepEqual(lastWrite().body, { title: 'Pay the invoice today', base_revision: 3 }, 'the base it was opened at');
  assert.equal(Ed.getBuffer(TASK_BUFFER), null);
  await keys('q');
});

/* Do WHAT and wait for a message that matches SAID. */
async function sayingLike(said: RegExp, what: () => Promise<unknown>) { const from = messages().length; await what(); await until(() => messages().slice(from).split('\n').some(m => said.test(m)), `a message like ${said}; said: ${messages().slice(from)}`); }
test('saving the task draft does not send again after a lost answer: the next save asks Brain whether it has it', async () => {
  await showTasks('a');
  const b = await edit(1), n = written.length;
  b.text = b.text.replace('Pay the invoice', 'Pay the invoice today');
  taskWrite = 'lost';
  await sayingLike(/; C-c C-c checks whether Brain has it$/, () => keys('C-c C-c'));
  assert.equal(written.length, n + 1); assert.equal(cur(), b, 'the draft is kept'); assert.equal(agenda().agenda.stale, true);
  await saying('task:1: saved; Brain had the earlier save', () => keys('C-c C-c'));
  assert.equal(written.length, n + 1, 'nothing is sent again'); assert.equal(taskN(1).title, 'Pay the invoice today');
  assert.equal(Ed.getBuffer(TASK_BUFFER), null); assert.equal(cur(), agenda()); assert.equal(agenda().agenda.stale, false);
  await keys('q');
});

test('capture handoff preserves its draft on conflict: a lost change Brain does not hold as sent keeps the draft and its base', async () => {
  await showTasks('a');
  const b = await edit(1), n = written.length;
  b.text = b.text.replace('Pay the invoice', 'Pay the invoice today');
  taskWrite = 'lost';
  await sayingLike(/checks whether Brain has it$/, () => keys('C-c C-c'));
  change(taskN(1), { title: 'Pay the invoice soon' });
  await saying('Brain task changed since it was opened. The draft is kept; Brain has task:1 as Pay the invoice soon, todo', () => keys('C-c C-c'));
  assert.equal(cur(), b); assert.ok(b.text.includes('Pay the invoice today'), 'and its edits'); assert.equal(written.length, n + 1);
  await saying('task:1: saved; replaced what had changed since: title was Pay the invoice soon', () => keys('C-c C-c'));
  assert.deepEqual(lastWrite().body, { title: 'Pay the invoice today', base_revision: 3 }, 'the base it was opened at');
  assert.equal(Ed.getBuffer(TASK_BUFFER), null);
  await keys('q');
});

test('a lost task change Brain has, with the draft edited since, takes Brain\'s revision as its base and keeps the draft for the rest', async t => {
  leaveNoDraft(t); await showTasks('a');
  const b = await edit(1), n = written.length;
  b.text = b.text.replace('Pay the invoice', 'Pay the invoice today');
  taskWrite = 'lost';
  await sayingLike(/checks whether Brain has it$/, () => keys('C-c C-c'));
  b.text = b.text.replace('priority: A', 'priority: B');
  await saying('Brain has the earlier save of this task, and the draft has changed since; the next save sends the rest', () => keys('C-c C-c'));
  assert.equal(cur(), b, 'the draft is kept'); assert.ok(b.text.includes('priority: B')); assert.equal(written.length, n + 1);
  await saying('task:1: saved', () => keys('C-c C-c'));
  assert.equal(written.length, n + 2); assert.equal(lastWrite().body.base_revision, 4, 'against the revision Brain has');
  assert.equal(taskN(1).props.priority, 'B'); assert.equal(taskN(1).title, 'Pay the invoice today');
  assert.equal(Ed.getBuffer(TASK_BUFFER), null);
  await keys('q');
});

test('a lost task change Brain holds with its text trimmed otherwise, or a cleared field held as empty, is confirmed', async t => {
  leaveNoDraft(t); await showTasks('a');
  for (const [what, edited, held] of [
    ['a body', (s: string) => s.replace(/\n---\n[^]*$/, '\n---\n\nNew body words.\n'), () => { taskN(1).body += '\n\n'; }],
    ['a cleared due date', (s: string) => s.replace(/^due:.*\n/m, ''), () => { taskN(1).props.due = ''; }],
  ] as const) {
    const b = await edit(1), n = written.length;
    b.text = edited(b.text);
    taskWrite = 'lost';
    await sayingLike(/checks whether Brain has it$/, () => keys('C-c C-c'));
    held(); // as Brain keeps it, in the same revision
    await saying('task:1: saved; Brain had the earlier save', () => keys('C-c C-c'));
    assert.equal(written.length, n + 1, what); assert.equal(Ed.getBuffer(TASK_BUFFER), null, what);
  }
  await keys('q');
});

/* After a case: no task change held, and no task draft left for the next case. */
function leaveNoDraft(t: TestContext) {
  t.after(async () => {
    holdTaskWrite = undefined;
    const pending = Ed.getBuffer(TASK_BUFFER);
    if (!pending?.capture) return;
    const w = Ed.windowFor(pending);
    if (w) Ed.selectWindow(w); else Ed.popToBuffer(pending, true);
    await discardCapture();
  });
}
/* A change saved from the draft of task 1, answered once the draft's window shows another buffer. */
async function savedAway(t: TestContext) {
  leaveNoDraft(t);
  await showTasks('a');
  const b = await edit(1), n = written.length, go = Promise.withResolvers<void>();
  b.text = b.text.replace('Pay the invoice', 'Pay the invoice now');
  holdTaskWrite = go.promise;
  for (const k of Ed.kbd('C-c C-c').split(' ')) Ed.feedKey(k);
  await until(() => b.saving, 'the save sent');
  Ed.setWindowBuffer(Ed.getBuffer('host.md'));
  go.resolve();
  await until(() => !b.saving, 'the save answered'); await Ed.whenIdle();
  assert.equal(written.length, n + 1); assert.equal(taskN(1).title, 'Pay the invoice now');
  return b;
}
test('a task draft saved while its window shows another buffer leaves the agenda stopped until it is read again', async t => {
  const b = await savedAway(t);
  assert.equal(agenda().agenda.stale, true, 'the agenda was not read again after the change');
  Ed.setWindowBuffer(b);
  await saying('task:1: saved', () => keys('C-c C-c'));
  assert.equal(Ed.getBuffer(TASK_BUFFER), null); assert.equal(agenda().agenda.stale, false);
  await keys('q');
});
test('dropping a task draft saved and edited since says it was saved and the later edits are dropped', async t => {
  const b = await savedAway(t);
  Ed.setWindowBuffer(b); b.text += 'Later.\n';
  await saying('task:1: saved; later edits dropped', () => discardCapture());
  assert.equal(Ed.bufferLive(b), false);
});

test('a task draft refuses a state for a task that repeats once the agenda shows it has moved on', async t => {
  leaveNoDraft(t); await showTasks('a');
  const b = await edit(5), n = written.length;
  b.text = b.text.replace('state: waiting', 'state: done');
  change(taskN(5), { state: 'done' }); // closed elsewhere: it moves on to its next date
  Ed.selectWindow(Ed.windowFor(agenda())); await again(); Ed.selectWindow(Ed.windowFor(b));
  await saying('task:5 repeats and has changed since it was opened; C-c C-k and open it again', () => keys('C-c C-c'));
  assert.equal(written.length, n); assert.equal(cur(), b);
  await saying('task:5 is as it was', () => discardCapture());
  await keys('q');
});

test('the fields a task draft is opened with are bounded: a task too long is refused, not cut', async t => {
  leaveNoDraft(t); await showTasks('a');
  const four = taskN(4);
  for (const [k, ok, long] of [['title', 'x'.repeat(1024), 'x'.repeat(1025)], ['waiting_on', 'w'.repeat(1024), 'w'.repeat(1025)],
    ['body', 'b'.repeat(128 * 1024), 'b'.repeat(128 * 1024 + 1)]] as const) {
    const was = k === 'title' ? four.title : k === 'body' ? four.body : null;
    change(four, { [k]: long }); await again(); onTask(4);
    await assert.rejects(Promise.resolve(command('brain-task-edit', [])), /task:4 is too long to change here/, k);
    assert.equal(Ed.getBuffer(TASK_BUFFER), null, k);
    change(four, { [k]: ok }); await again(); onTask(4);
    const b = await edit(4);
    assert.ok(b.text.includes(ok), k);
    await saying('task:4 is as it was', () => discardCapture());
    change(four, { [k]: was }); await again();
  }
  await keys('q');
});

test('journal related new link refused for clearance writes nothing and says nothing was created', async t => {
  const b = await selectionJournal(t, '2027-01-16'), files = fs.readdirSync(dir.dirs.notes), start = written.length, text = b.text, old = journalHiding.diary;
  delete journalHiding.diary; // the notes writer no longer recognizes the entry's hiding tag
  try {
    await assert.rejects(Promise.resolve(Ed.callWithEditorIO(L.intern('brain-node-insert'), [false, journalSentence, 1, journalSentence.length + 1, journalSentence])),
      (e: Error) => e.message === 'Journal 2027-01-16: could not verify destination hiding tags; nothing was created.');
  } finally { journalHiding.diary = old; }
  assert.equal(written.length, start); assert.deepEqual(fs.readdirSync(dir.dirs.notes), files); assert.equal(b.text, text);
});
test('journal related task draft refused for clearance is a refusal: the next save sends it, with no question', async t => {
  await selectionJournal(t, '2027-01-15');
  const b = await capture(); await keys('ESC');
  b.text = b.text.replace(/^title:.*$/m, 'title: Separate title');
  const before = written.length, old = taskHiding.diary;
  delete taskHiding.diary;
  try { await sayingLike(/could not verify destination hiding tags; nothing was created\.$/, () => keys('C-c C-c')); }
  finally { taskHiding.diary = old; }
  assert.equal(written.length, before); assert.equal(cur(), b, 'the draft is kept');
  await keys('C-c C-c');
  await until(() => Ed.getBuffer(TASK_BUFFER) === null, `the task copied; said: ${messages().slice(-200)}`);
  assert.equal(written.length, before + 1, 'sent once, with no question');
});

/* A new task whose add Brain took but whose answer was lost. */
async function lostAdd(title: string) {
  resetTasks(); await visit('host.md');
  const b = await capture(); await type(title); await keys('ESC');
  const n = written.length;
  taskWrite = 'lost';
  await sayingLike(/; C-c C-c asks before adding it again$/, () => keys('C-c C-c'));
  assert.equal(written.length, n + 1); assert.equal(cur(), b);
  return b;
}
test('a new task whose add answer was lost is added again only after a fresh yes', async t => {
  const b = await lostAdd('Added once'), n = written.length;
  await keys('C-c C-c'); assert.match(E.prompt ?? '', /adding it again may make a duplicate\. Add it\?/);
  const said = messages().length;
  L.evalText('(unread-editor-key! "y" #t)'); await Ed.whenIdle();
  assert.match(messages().slice(said), /Confirmation requires fresh input/);
  await saying('Brain did not confirm creating this task; C-c C-c asks before adding it again', async () => { await keys('C-c C-c'); await physical('n'); });
  assert.equal(written.length, n, 'a key Scheme injects is no answer, nor is no'); assert.equal(cur(), b);
  // A question Scheme does not give is the host's.
  const question = L.get('brain-task-create-again-question');
  t.after(() => L.set('brain-task-create-again-question', question));
  L.evalText('(define (brain-task-create-again-question) #f)');
  await keys('C-c C-c'); assert.match(E.prompt ?? '', /adding it again may make a duplicate\. Add it\?/);
  await physical('y');
  await until(() => Ed.getBuffer(TASK_BUFFER) === null, 'the task added again');
  assert.equal(written.length, n + 1); assert.equal(TASKS.filter(x => x.title === 'Added once').length, 2);
});

test('a task draft whose add is unconfirmed can still be dropped: C-c C-k, kill-buffer, :q! and ZQ', async () => {
  let b = await lostAdd('Dropped by C-c C-k');
  await saying('The draft is dropped; Brain may have its last save', () => discardCapture());
  assert.equal(Ed.bufferLive(b), false);
  b = await lostAdd('Dropped by kill');
  await physical('<cmd:kill-current-buffer>');
  assert.match(E.prompt ?? '', /\*Task\*/);
  await physical('n'); assert.ok(Ed.bufferLive(b));
  await physical('<cmd:kill-current-buffer>'); await physical('y');
  assert.equal(Ed.bufferLive(b), false);
  for (const discard of [[':', 'q', '!', 'RET'], ['Z', 'Q']]) {
    const d = await lostAdd(`Dropped by ${discard.join('')}`);
    L.call('delete-other-windows', []);
    await physical(...discard);
    assert.equal(Ed.bufferLive(d), false, discard.join(' '));
  }
  await capture(); await saying('The task is dropped', () => discardCapture());
});

test('a task draft whose frame was closed passes to the frame that asks for it', async t => {
  resetTasks(); const host = await visit('host.md');
  const card = Ed.makeFrame(null, { buffer: host, backend: { size: () => ({ cols: 80, rows: 24 }), draw() {} } });
  t.after(() => { if (E.frames.includes(card)) card.destroy(); });
  Ed.selectFrame(card);
  Ed.feedKey('<cmd:brain-task-capture>', true, card); await until(() => cur().name === TASK_BUFFER, `the buffer of the task; said: ${messages().slice(-200)}`);
  const b = cur();
  card.destroy();
  await saying('A task is being written already: C-c C-c adds the task, C-c C-k drops it', () => keys('SPC o'));
  assert.equal(cur(), b);
  await saying('The task is dropped', () => discardCapture());
  assert.equal(Ed.bufferLive(b), false);
});

test('Scheme redefining how a task draft save is said cannot save what the host refused; what Scheme gives is bounded', async t => {
  resetTasks(); await visit('host.md');
  const presenter = L.get('brain-task-draft-outcome');
  t.after(() => L.set('brain-task-draft-outcome', presenter));
  L.evalText('(define (brain-task-draft-outcome ref outcome) (message "saved anyway"))');
  const b = await capture(); await keys('ESC');
  b.text = '---\ntitle: Private\nstate: todo\ntags: own\n---\n';
  const n = written.length;
  await saying('saved anyway', () => keys('C-c C-c'));
  assert.equal(written.length, n + 1); assert.equal(cur(), b, 'the draft stays');
  L.set('brain-task-draft-outcome', presenter);
  await saying('brain: outside your clearance: own', () => keys('C-c C-c'));
  assert.equal(written.length, n + 2, 'a refused add is sent again, as it was not made');
  const save = (fields: unknown) => command('%brain-task-draft-save', [fields]);
  for (const fields of [L.listOf([L.cons('title', '')]), L.listOf([L.cons('title', 'x'.repeat(1025))]), L.listOf([L.cons('title', 'x'), L.cons('body', 'x'.repeat(128 * 1024 + 1))]),
    L.listOf([L.cons('title', 'x'), L.cons('tags', L.listOf(Array.from({ length: 65 }, (_, k) => `t${k}`)))]), L.listOf([L.cons('title', 'x'), L.cons('colour', 'red')]), L.listOf([L.cons('title', 'x'), L.cons('state', false)])])
    await assert.rejects(Promise.resolve(save(fields)), /fields of a new task/);
  assert.equal(written.length, n + 2);
  await saying('The task is dropped', () => discardCapture());
  // A draft opened with text that is not one starts blank.
  await command('%brain-task-draft', ['no front matter', 0, false, false]);
  assert.equal(cur().text, '---\ntitle: \nstate: todo\n---\n\n'); assert.equal(cur().pt, '---\ntitle: '.length);
  await saying('The task is dropped', () => discardCapture());
});

test('Scheme redefining how a change is shown cannot make a refused or lost change succeed, nor change a task not shown', async () => {
  await showTasks('a');
  const presenter = L.get('brain-task-change-outcome');
  L.evalText('(define (brain-task-change-outcome row outcome) #f)');
  try {
    onTask(4);
    await assert.rejects(Promise.resolve(command('brain-task-tag', ['own'])), /outside your clearance: own/);
    taskWrite = 'lost';
    await assert.rejects(Promise.resolve(command('brain-task-priority', ['C'])));
    assert.equal(agenda().agenda.stale, true, 'the lost change still stops the agenda');
  } finally { L.set('brain-task-change-outcome', presenter); }
  await again();
  const w = written.length;
  await assert.rejects(Promise.resolve(command('brain-task-priority', ['A', 'no-such-id'])), /The agenda does not show that task any more/);
  await assert.rejects(Promise.resolve(command('%brain-task-change', [[taskN(4).id, 1], L.listOf([L.cons('priority', 'A')])])), /Brain task row/);
  onTask(4);
  await assert.rejects(Promise.resolve(command('brain-task-tag', [Array.from({ length: 65 }, (_, k) => `t${k}`).join(' ')])), /fields of a task change/, 'at most 64 tags in a change');
  await assert.rejects(Promise.resolve(command('brain-task-title', ['x'.repeat(1025)])), /fields of a task change/);
  assert.equal(written.length, w);
  await keys('q');
});

test('the agenda layout is given each text cut at 1024 characters and at most 64 tags, and lines that are not an agenda are refused', async () => {
  await showTasks('t');
  const t = taskN(6), was = { title: t.title, tags: t.tags };
  change(t, { title: `${'x'.repeat(5000)} end`, tags: Array.from({ length: 100 }, (_, k) => `t${k}`) });
  try {
    await again();
    const line = body().find(l => l.startsWith('  task:6 '))!;
    assert.ok(line.includes(` ${'x'.repeat(1024)}  :t0:`), 'the title is cut, and the cut part is not shown');
    assert.equal(/  (:\S+:)$/.exec(line)![1].split(':').filter(x => x).length, 64, '64 tags');
    const text = agenda().text, layout = L.get('brain-agenda-layout');
    for (const bad of ['(vector (vector (vector "a\\nb" \'())) #f)', '(vector (vector (vector "ab" (list 0 3 \'title))) #f)',
      '(vector (vector (vector "ab" (list 0 1 \'bold))) #f)', '(vector (vector 9999) #f)', '(vector (vector -1) #f)', '(vector (vector) 0)']) {
      L.evalText(`(define (brain-agenda-layout view from days rows more) ${bad})`);
      try { await saying('brain-agenda-layout gave lines that are not an agenda', () => keys('r')); } finally { L.set('brain-agenda-layout', layout); }
      assert.equal(agenda().text, text, bad);
    }
  } finally { change(t, was); }
  await again();
  await keys('q');
});

test('SPC m a takes the window it was pressed in before its prompt, and shows nothing once another is selected', async () => {
  useTaskClock(); resetTasks();
  const host = await visit('host.md'), one = E.sel, two = Ed.splitWindow(one, 'right'), other = Ed.getBufferCreate('other agenda test window');
  Ed.setWindowBuffer(other, two);
  try {
    await keys('SPC m a'); await until(() => E.prompt, 'the key prompt');
    Ed.selectWindow(two);
    await keys('a'); await Ed.whenIdle();
    assert.equal(one.buffer, host); assert.equal(two.buffer, other);
    assert.ok(!agenda() || !Ed.windowFor(agenda()), 'no window shows the agenda');
  } finally { Ed.deleteOtherWindows(); }
});

test('r lays out again only the lines of tasks that changed, and every line once brain-agenda-task-line is defined again', async () => {
  await showTasks('a');
  const line = L.get('brain-agenda-task-line'), tasks = () => body().filter(l => l.startsWith('  task:'));
  const laid = () => L.get('brain-agenda--laid');
  L.evalText('(define brain-agenda--laid 0)');
  try {
    L.evalText('(define brain-agenda-task-line (let ((f brain-agenda-task-line)) (lambda args (set! brain-agenda--laid (+ brain-agenda--laid 1)) (apply f args))))');
    await again();
    assert.equal(laid(), tasks().length, 'a procedure defined again lays out every line');
    L.evalText('(set! brain-agenda--laid 0)');
    await again();
    assert.equal(laid(), 0, 'nothing changed, nothing is laid out');
    change(taskN(2), { title: 'Synthetic title laid out again' });
    await again();
    const shown = tasks().filter(l => l.includes('Synthetic title laid out again')).length;
    assert.ok(shown > 0);
    assert.equal(laid(), shown, 'only the changed task is laid out');
    L.evalText('(define (brain-agenda-task-line from section why day task) (vector "  mine" \'()))');
    await again();
    assert.ok(tasks().length === 0 && body().filter(l => l === '  mine').length > 0, 'the new definition takes effect on the next r');
    const text = agenda().text;
    L.evalText('(define (brain-agenda-task-line from section why day task) (vector "a\\nb" \'()))');
    await saying('brain-agenda-task-line gave lines that are not an agenda', () => keys('r'));
    assert.equal(agenda().text, text);
  } finally { L.set('brain-agenda-task-line', line); }
  await again();
  await keys('q');
});

/* Related-record commands must carry the journal's original clearance even after a
   task's editable front matter or the global journal preference changes. */
const journalSentence = 'Synthetic orchid sentence';
async function selectionJournal(t: TestContext, day: string) {
  const h = L.get('journal-hiding-tag'), tags = L.get('brain-task-tags'), templates = L.get('note-capture-templates');
  const baselineNodes = NODES.length;
  t.after(async () => {
    if (E.mini) await keys('C-g');
    const pending = Ed.getBuffer('*Task*');
    if (pending?.capture) {
      const w = Ed.windowFor(pending);
      if (w) Ed.selectWindow(w); else Ed.popToBuffer(pending, true);
      await discardCapture();
    }
    L.set('journal-hiding-tag', h); L.set('brain-task-tags', tags); L.set('note-capture-templates', templates);
    NODES.length = baselineNodes;
    journal.length = 0;
  });
  resetTasks(); await visit('host.md');
  L.set('brain-task-tags', 'work');
  L.set('note-capture-templates', L.listOf([L.arr(templates)[0]]));
  entry(day, 'UTC', day + 'T12:00Z', journalSentence, ['journal', 'prv', 'diary', 'ordinary']);
  const b = await gotoDate(day); L.set('journal-hiding-tag', false);
  await keys('ESC'); b.pt = 0; await keys('v $');
  return b;
}
test('journal related task prompt names the copy and inherited hiding tags; quit sends nothing', async t => {
  await selectionJournal(t, '2027-01-01');
  const start = asked.length;
  await keys('<cmd:brain-task-add>'); await until(() => E.mini, 'task title');
  const prompt = E.mini.prompt, history = E.mini.history;
  await keys('C-g');
  assert.equal(asked.length, start); assert.match(prompt, /selection/i);
  assert.match(prompt, /diary/); assert.match(prompt, /prv/); assert.notEqual(history, E.history);
});
test('journal related direct task submit includes every required tag, but not ordinary journal labels', async t => {
  await selectionJournal(t, '2027-01-02');
  await command('brain-task-add', ['Separate title', journalSentence]);
  assert.deepEqual(lastWrite().body.body, journalSentence);
  assert.deepEqual(tagList(lastWrite().body.tags), ['diary', 'prv', 'work']);
});
test('journal related capture cannot publish private text by editing away the tags', async t => {
  await selectionJournal(t, '2027-01-03');
  const start = asked.length;
  const b = await capture();
  const instruction = E.echo, initial = b.text;
  b.text = b.text.replace(/^title:.*$/m, 'title: Separate title').replace(/^tags:.*$/m, 'tags: edited');
  assert.equal(asked.length, start); await command('brain-capture-finalize', []);
  assert.ok(lastWrite().body.body?.toString().includes(journalSentence));
  assert.deepEqual(tagList(lastWrite().body.tags), ['diary', 'edited', 'prv']);
  assert.match(initial, /^tags:.*diary/m); assert.match(instruction, /diary/); assert.match(instruction, /prv/);
});
test('journal related node prompt does not search before RET and cancellation sends nothing', async t => {
  await selectionJournal(t, '2027-01-04');
  const start = asked.length;
  await keys('<cmd:brain-node-insert>'); await until(() => E.mini, 'node title');
  const prompt = E.mini.prompt, history = E.mini.history;
  await keys('C-g');
  assert.deepEqual(asked.slice(start), []);
  assert.match(prompt, /search/i); assert.match(prompt, /diary/); assert.match(prompt, /prv/);
  assert.notEqual(history, E.history);
});
test('journal related new link creates a hidden held note, never a projected filename', async t => {
  const b = await selectionJournal(t, '2027-01-05'), files = fs.readdirSync(dir.dirs.notes), start = written.length;
  await Ed.callWithEditorIO(L.intern('brain-node-insert'), [false, journalSentence, 1, journalSentence.length + 1, journalSentence]);
  assert.deepEqual(fs.readdirSync(dir.dirs.notes), files);
  const [created] = written.slice(start);
  assert.equal(created?.path, '/v1/nodes'); assert.deepEqual(tagList(created.body.tags), ['diary', 'prv']);
  assert.equal(created.body.title, journalSentence); assert.equal(created.body.body, journalSentence);
  assert.ok(b.text.includes(`(brain:${NODES.at(-1)!.id})`));
});
test('journal related local note fallback refuses to turn journal prose into a filename', async t => {
  await selectionJournal(t, '2027-01-06');
  const files = fs.readdirSync(dir.dirs.notes);
  await assert.rejects(runtime.Notes.createNote('Unfiled ' + journalSentence), /journal/i);
  assert.deepEqual(fs.readdirSync(dir.dirs.notes), files);
});
test('journal related creation verifies current hiding clearance before sending the title or body', async t => {
  await selectionJournal(t, '2027-01-07');
  const before = written.length, old = taskHiding.diary;
  delete taskHiding.diary; // The source's notes token is still cleared.
  try { await assert.rejects(command('brain-task-add', [journalSentence, journalSentence]), /journal/i); }
  finally { taskHiding.diary = old; }
  assert.equal(written.length, before);
});
test('journal related capture diagnostics do not quote private field text', async t => {
  await selectionJournal(t, '2027-01-08');
  const b = await capture(); b.text = `---\ntitle: T\npriority: ${journalSentence}\n---\n\n${journalSentence}`;
  const mark = messages().length;
  await keys('C-c C-c');
  assert.doesNotMatch(messages().slice(mark), /Synthetic orchid/);
  assert.equal(Ed.getBuffer('*Task*'), b); assert.equal(TASKS.length, 7);
});

test('journal related confirmed link copies the selection, not the query, as the held note body', async t => {
  const b = await selectionJournal(t, '2027-01-09'), start = asked.length;
  await keys('<cmd:brain-node-insert>'); await until(() => E.mini, 'node title');
  await clear(); await type('Independent node title\n');
  await until(() => b.text.includes('](brain:'), 'link inserted');
  assert.equal(lastWrite().body.title, 'Independent node title'); assert.equal(lastWrite().body.body, journalSentence);
  assert.deepEqual(tagList(lastWrite().body.tags), ['diary', 'prv']);
  const queries = asked.slice(start).flatMap(a => new URL(a.url, 'http://fixture').searchParams.getAll('q'));
  assert.ok(queries.includes('Independent node title')); assert.ok(!queries.includes(journalSentence));
  assert.ok(!E.history.includes('Independent node title'));
});
test('journal related task rejection never puts echoed private text in messages or title history', async t => {
  await selectionJournal(t, '2027-01-10');
  const mark = messages().length, raw = sync.call.bind(sync);
  t.mock.method(sync, 'call', (opts: { cmd: string }) =>
    opts.cmd === 'brain-task-add' || opts.cmd === 'brain-journal-copy'
      ? Promise.resolve({ error: { condition: 'brain-refused', report: 'Rejected body: ' + journalSentence } }) : raw(opts));
  await keys('<cmd:brain-task-add>'); await until(() => E.mini, 'task title');
  await type(journalSentence + '\n');
  await until(() => messages().length > mark, 'a refusal');
  assert.doesNotMatch(messages().slice(mark), /Synthetic orchid/);
  assert.ok(!E.history.includes(journalSentence)); assert.equal(TASKS.length, 7);
});

test('journal related creation from a read-only open entry keeps the original private preference', async t => {
  const tag = L.get('journal-hiding-tag');
  t.after(() => { L.set('journal-hiding-tag', tag); journal.length = 0; });
  resetTasks(); await visit('host.md');
  L.set('journal-hiding-tag', 'diary');
  entry('2027-01-11', 'UTC', '2027-01-11T12:00Z', journalSentence, ['journal']);
  const b = await gotoDate('2027-01-11'); assert.equal(b.readOnly, true);
  L.set('journal-hiding-tag', false);
  await command('brain-task-add', ['Separate title', journalSentence]);
  assert.ok(tagList(lastWrite().body.tags).includes('diary'));
});

for (const [command, day] of [['brain-task-add', '2027-01-12'], ['brain-node-insert', '2027-01-13']]) {
  test(`journal related suspended ${command} cannot export to the newly selected buffer`, async t => {
    await selectionJournal(t, day);
    const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<string>();
    t.mock.method(Ed, 'readMini', () => { entered.resolve(); return finish.promise; });
    const files = fs.readdirSync(dir.dirs.notes), clean = Ed.getBuffer('host.md');
    const run = Ed.callInteractively(L.intern(command)).catch(() => false);
    await entered.promise;
    Ed.setWindowBuffer(clean); finish.resolve('Changed origin'); await run;
    assert.equal(written.length, 0); assert.deepEqual(fs.readdirSync(dir.dirs.notes), files);
    assert.ok(!clean.text.includes(journalSentence));
  });
}
test('journal related compact note receipt is verified using the notes writer', async t => {
  const b = await selectionJournal(t, '2027-01-14'), start = asked.length;
  compactCopyReceipt = true;
  try { await Ed.callWithEditorIO(L.intern('brain-node-insert'), [false, 'Compact receipt', 1, journalSentence.length + 1, journalSentence]); }
  finally { compactCopyReceipt = false; }
  const node = NODES.at(-1)!;
  assert.ok(b.text.includes(`(brain:${node.id})`)); assert.deepEqual(tagList(node.tags), ['diary', 'prv']);
  const readback = asked.slice(start).find(a => a.url === `/v1/nodes/${node.id}`);
  assert.equal(readback?.auth, `Bearer ${NOTES_TOKEN}`);
});
test('the open tasks come from one question to the Brain program; only the first when they are too long', async () => {
  const { Ed: ed, EdHost: host, L: l } = freshFrame();
  host.runProgram = () => { throw new Error('Expected the fixture Brain program'); };
  ed.boot({ host });
  let count = 2001, small = Infinity;
  const limits: number[] = [];
  l.D('%brain-run', 'ARGS INPUT OUTPUT CANCEL &optional MAX-MS', '', ([args]: EdwinCore[]) => {
    const argv = Array.from(l.arr(args)) as string[], limit = Number(argv.find(a => a.startsWith('--limit='))!.slice(8));
    assert.deepEqual(argv, ['--json', 'tasks', '--state=open', `--limit=${limit}`]);
    limits.push(limit);
    const tasks = Array.from({ length: Math.min(limit, count) }, (_, k) => taskView(task(k + 1, `Listed ${k + 1}`, [], { state: 'todo' })));
    return [l.intern('exited'), 0, limit > small ? '{' : JSON.stringify({ tasks }), '', '', limit > small];
  });
  const listed = async () => { await ed.callWithEditorIO(l.intern('brain-agenda'), ['t']); return ed.E.current.text as string; };
  assert.match(await listed(), /^Open tasks \(2000, and more that are not shown\)/);
  assert.deepEqual(limits.splice(0), [2001]);
  count = 3; assert.match(await listed(), /^Open tasks \(3\)/); assert.deepEqual(limits.splice(0), [2001]);
  count = 2001; small = 500; await listed(); assert.deepEqual(limits.splice(0), [2001, 200]);
  assert.match(ed.E.current.text, /^Open tasks \(200, and more that are not shown\)/);
  l.call('kill-buffer', [ed.E.current]); // a visible agenda asks again every few seconds
});

test('journal related CLI note creation sends the required tags as well as configured note tags', async () => {
  const { Ed: ed, EdHost: host, L: l } = freshFrame();
  ed.boot({ host });
  let argv: string[] = [];
  l.D('%brain-run', 'ARGS INPUT OUTPUT CANCEL &optional MAX-MS', '', ([args]: EdwinCore[]) => {
    argv = Array.from(l.arr(args)); return [l.intern('exited'), 0, '{}', '', '', false];
  });
  l.evalText(`(set! brain-note-tags '("configured"))
    (%brain-request 'brain-note-add #f '(("title" . "Private title") ("body" . "") ("tags" "diary" "prv")) #f)`);
  assert.deepEqual(argv.filter(a => a.startsWith('--tag=')).sort(), ['--tag=configured', '--tag=diary', '--tag=prv']);
});

/* The buffer a task is written in, shown by KEY. */
const TASK_BUFFER = '*Task*', BLANK = '---\ntitle: \nstate: todo\n---\n\n';
const evilState = (b: EdwinCore): string => (globalThis as unknown as { EvilCore: EdwinCore }).EvilCore.stateOf(b);
async function capture(key = 'SPC o') { await keys(key); await until(() => cur().name === TASK_BUFFER, 'the buffer of the task'); return cur(); }
const fieldLine = (key: string) => Ed.getBuffer(TASK_BUFFER).text.split('\n').find((l: string) => l.startsWith(key + ':'));
async function discardCapture(key: 'y' | 'n' = 'y') {
  await keys('C-c C-k');
  await until(() => /Discard.*task draft/i.test(E.prompt ?? ''), 'the task discard question');
  Ed.feedKey(key, true); await Ed.whenIdle();
}

test('SPC o writes a task in a buffer of its own: Markdown with its fields in the front matter; C-c C-c adds it, C-c C-k drops it', async () => {
  resetTasks();
  const host = await visit('host.md');
  const b = await capture();
  assert.equal(b.mode, 'markdown-mode'); assert.equal(L.call('minor-mode-active-p', [L.intern('brain-capture-mode')]), true);
  assert.equal(b.text, BLANK);
  assert.equal(evilState(b), 'insert'); assert.equal(b.pt, '---\ntitle: '.length, 'point is where the title goes');
  assert.equal(Ed.windowList().length, 2, 'the note is still shown');
  assert.ok(messages().endsWith('C-c C-c adds the task, C-c C-k drops it\n'));
  await type('Buy milk');
  await saying('task:20261110-080008 added', () => keys('C-c C-c'));
  assert.deepEqual(lastWrite(), { method: 'POST', path: '/v1/tasks', auth: `Bearer ${TASK_TOKEN}`, session: 'edwind', body: { title: 'Buy milk', state: 'todo' } });
  assert.equal(Ed.getBuffer(TASK_BUFFER), null, 'the buffer is gone');
  assert.equal(cur(), host); assert.equal(Ed.windowList().length, 1, 'the windows are as they were');

  // No title: nothing is sent and the buffer stays. C-c C-k drops it.
  const w = written.length;
  await capture(); await keys('ESC G'); await type('oIts text');
  await saying('No title', () => keys('C-c C-c'));
  assert.equal(cur().name, TASK_BUFFER); assert.equal(cur().text, BLANK + 'Its text\n');
  const draft = cur(), showing = E.sel;
  await discardCapture('n');
  assert.equal(cur(), draft); assert.equal(E.sel, showing); assert.equal(Ed.windowList().length, 2);
  assert.equal(draft.text, BLANK + 'Its text\n');
  await saying('The task is dropped', () => discardCapture());
  assert.equal(written.length, w); assert.equal(Ed.getBuffer(TASK_BUFFER), null);
  assert.equal(cur(), host); assert.equal(Ed.windowList().length, 1);
  await saying('No task is being written', () => command('brain-capture-finalize', []).catch((e: Error) => Ed.message(e.message)));
});

test('a late edit of a task capture is kept while the earlier revision is acknowledged', async t => {
  resetTasks(); const origin = await visit('host.md'), b = await capture(), win = E.sel;
  await type('Submitted title');
  const call = sync.call.bind(sync), dispatched = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.mock.method(sync, 'call', async (opts: Msg) => {
    const reply = await call(opts);
    if (opts.cmd === 'brain-task-add') { dispatched.resolve(); await release.promise; }
    return reply;
  });
  const saving = command('brain-capture-finalize', []);
  try {
    await Promise.race([dispatched.promise, saving]);
    Ed.insertText(b, ' plus more');
  } finally { release.resolve(); await saving; }
  assert.equal(cur(), b); assert.equal(E.sel, win); assert.ok(!b.readOnly);
  assert.match(b.text, /Submitted title plus more/);
  assert.equal(written.length, 1); assert.equal(lastWrite().body.title, 'Submitted title');
  await keys('C-c C-c');
  assert.equal(written.length, 1); assert.equal(cur(), b);
  await discardCapture();
  assert.equal(cur(), origin); assert.equal(Ed.getBuffer(TASK_BUFFER), null); assert.equal(written.length, 1);
});

test('a task starts with the tags of brain-task-tags, the selection and the id of the note at point; its keys set its fields', async () => {
  useTaskClock();
  resetTasks();
  const note = await visit('alpha.md');
  note.pt = note.text.indexOf('Under the section.');
  await keys('V');
  L.set('brain-task-tags', 'prv  Home');
  let b: EdwinCore;
  try { b = await capture(); } finally { L.set('brain-task-tags', ''); }
  assert.equal(b.text, BLANK.replace('---\n\n', 'tags: prv Home\n---\n\n') + 'Under the section.\n\n[markdown-id:a-section](brain:markdown-id:a-section)\n', 'a field has a line when it has a value');
  assert.notEqual(evilState(note), 'visual', 'the selection is over');
  await type('Follow this up');
  await saying('state: next', () => pick('C-c C-t', 'n'));
  // A key writes the line of a field that has none, where the fields are in their order.
  await saying('due: 2026-11-13T17:00', () => answer('C-c C-d', 'fri 17:00'));
  assert.equal(b.text.split('\n').slice(0, 6).join('|'), '---|title: Follow this up|state: next|due: 2026-11-13T17:00|tags: prv Home|---');
  await saying('scheduled: 2026-11-18', () => answer('C-c C-s', '2026-11-18'));
  await saying('priority: A', () => pick('C-c ,', 'a'));
  await keys('C-c C-q'); await until(() => E.mini, 'the minibuffer');
  assert.equal(E.mini.prompt, 'Tags: '); assert.equal(E.minibuf.text, 'prv Home');
  await saying('tags: prv Home work', () => type(' work\n'));
  assert.equal(b.text, '---\ntitle: Follow this up\nstate: next\npriority: A\nscheduled: 2026-11-18\ndue: 2026-11-13T17:00\ntags: prv Home work\n---\n\nUnder the section.\n\n[markdown-id:a-section](brain:markdown-id:a-section)\n');
  // #f clears a date, space a priority: the line goes. Clearing a field that has no line changes nothing.
  await saying('No scheduled', () => L.call('brain-capture-schedule', [false]));
  await saying('No priority', () => pick('C-c ,', 'SPC'));
  assert.equal(fieldLine('scheduled'), undefined); assert.equal(fieldLine('priority'), undefined);
  const cleared = b.text;
  await saying('No priority', () => pick('C-c ,', 'SPC'));
  assert.equal(b.text, cleared);
  await saying('scheduled: 2026-11-12T08:30', () => L.call('brain-capture-schedule', ['+2d 8:30']));
  assert.ok(b.text.includes('state: next\nscheduled: 2026-11-12T08:30\ndue: 2026-11-13T17:00\ntags: prv Home work\n---\n'));
  await saying('task:20261110-080008 added :home:prv:work:, scheduled 2026-11-12 08:30, due 2026-11-13 17:00', () => keys('C-c C-c'));
  assert.deepEqual(lastWrite().body, { title: 'Follow this up', state: 'next', scheduled: '2026-11-12T08:30', due: '2026-11-13T17:00', tags: ['prv', 'Home', 'work'], body: 'Under the section.\n\n[markdown-id:a-section](brain:markdown-id:a-section)' });
  assert.equal(cur(), note);
});

test('fields typed by hand are read as the keys write them; a line brain cannot take is said by its number, and the buffer stays', async () => {
  useTaskClock();
  resetTasks();
  await visit('host.md');
  const b = await capture(); await keys('ESC');
  const refused = async (text: string, said: string) => { b.text = text; await saying(said, () => keys('C-c C-c')); assert.equal(cur(), b); assert.equal(b.text, text); };
  await refused('---\ntitle: Typed\nstate: Later\n---\n', 'Line 3: Later is not a state (todo, next, waiting, hold, someday, done, cancelled)');
  await refused('---\ntitle: Typed\n\npriority: D\n---\n', 'Line 4: D is not a priority (A, B or C)');
  await refused('---\ntitle: Typed\ndue: 2026-11-20 or so\n---\n', 'Line 3: 2026-11-20 or so is not a date');
  await refused('---\ntitle: Typed\nscheduled: whenever\n---\n', 'Line 3: whenever is not a date');
  await refused('---\ntitle: Typed\ncolour: red\n---\n', 'Line 3 is not a field of a task (title, state, priority, scheduled, due, tags, recur, waiting_on)');
  await refused('---\ntitle: Typed\ntitle: Twice\n---\n', 'Line 3: title is there twice');
  await refused('title: Typed\n', 'The fields of the task are between two lines of ---, the first at the top');
  await refused('---\ntitle: Typed\n', 'The fields of the task are between two lines of ---, the first at the top');
  assert.equal(written.length, 0);
  // What brain refuses is said in its words, and the buffer stays too.
  await refused('---\ntitle: Private\ntags: own\n---\n', 'brain: outside your clearance: own');
  assert.equal(written.length, 1); assert.equal(TASKS.length, 7);
  // SPC o again goes on with the task being written.
  Ed.selectWindow(Ed.windowList().find((w: EdwinCore) => w.buffer !== b));
  await saying('A task is being written already: C-c C-c adds the task, C-c C-k drops it', () => keys('SPC o'));
  assert.equal(cur(), b); assert.equal(b.text, '---\ntitle: Private\ntags: own\n---\n');
  b.text = '---\ntitle:   Typed by hand  \nstate: WAITING\npriority:b\nscheduled: +2d\ndue: 2026-11-20T17:00\ntags: [x, y]\nrecur: +1w\nwaiting_on: the bank\n---\n\n\nFirst line.\n\n- [ ] a box\n\n';
  // A second C-c C-c while brain is asked adds nothing.
  const from = messages().length, first = command('brain-capture-finalize', []);
  await assert.rejects(Promise.resolve(command('brain-capture-finalize', [])), /^Error: The task is being added$/);
  await first;
  assert.ok(messages().slice(from).includes('task:20261110-080008 added :x:y:, scheduled 2026-11-12, due 2026-11-20 17:00'));
  assert.equal(TASKS.length, 8); assert.equal(written.length, 2);
  assert.deepEqual(lastWrite().body, { title: 'Typed by hand', state: 'waiting', priority: 'B', scheduled: '2026-11-12', due: '2026-11-20T17:00', tags: ['x', 'y'], recur: '+1w', waiting_on: 'the bank', body: 'First line.\n\n- [ ] a box' });
});

/* RET on task N of the agenda: the buffer it is changed in. */
async function edit(n: number) { onTask(n); await keys('RET'); await until(() => cur().name === TASK_BUFFER, 'the buffer of the task'); return cur(); }
test('RET in the agenda changes the task at point in such a buffer: it starts as the task is, and C-c C-c saves what was changed, against the revision shown', async () => {
  await showTasks('a');
  change(taskN(2), { body: 'Ask about the boiler.\n\nAnd the tap.\n', waiting_on: 'the landlord' });
  const last = agenda().agenda; await keys('r'); await until(() => agenda().agenda !== last, 'the agenda again');
  const AS_IT_IS = '---\ntitle: Call the plumber\nstate: todo\nscheduled: 2026-11-10T14:30\ntags: home phone prv\nwaiting_on: the landlord\n---\n\nAsk about the boiler.\n\nAnd the tap.\n';
  let b = await edit(2);
  assert.equal(b.mode, 'markdown-mode'); assert.equal(L.call('minor-mode-active-p', [L.intern('brain-capture-mode')]), true);
  assert.equal(b.text, AS_IT_IS, 'the fields the task has, and no line for one it has not');
  assert.equal(evilState(b), 'normal'); assert.equal(b.pt, '---\ntitle: '.length);
  assert.ok(messages().endsWith('C-c C-c saves task:20261105-151207, C-c C-k leaves it as it was\n'));
  // Nothing changed: brain is not asked. C-c C-k leaves the task too.
  const w = written.length;
  await saying('task:20261105-151207: nothing changed', () => keys('C-c C-c'));
  assert.equal(Ed.getBuffer(TASK_BUFFER), null); assert.equal(cur(), agenda(), 'the agenda is selected again');
  b = await edit(2); b.text = b.text.replace('Call the plumber', 'Never mind');
  await saying('task:20261105-151207 is as it was', () => discardCapture());
  assert.equal(written.length, w); assert.equal(taskN(2).title, 'Call the plumber'); assert.equal(cur(), agenda());

  // Only what was changed is sent: a field by its key, the rest typed. Tags go as those added and removed.
  b = await edit(2);
  await pick('C-c C-t', 'n'); await until(() => fieldLine('state') === 'state: next', 'the state');
  await saying('priority: B', () => pick('C-c ,', 'b'));
  await saying('No scheduled', () => L.call('brain-capture-schedule', [false]));
  assert.equal(b.text.split('\n').slice(0, 7).join('|'), '---|title: Call the plumber|state: next|priority: B|tags: home phone prv|waiting_on: the landlord|---');
  b.text = b.text.replace('home phone prv', 'home urgent prv').replace('\n\nAnd the tap.\n', '\n');
  await saying('task:20261105-151207: saved', () => keys('C-c C-c'));
  assert.deepEqual(lastWrite(), { method: 'PATCH', path: `/v1/tasks/${taskN(2).id}`, auth: `Bearer ${TASK_TOKEN}`, session: 'edwind',
    body: { state: 'next', priority: 'B', scheduled: null, add_tags: ['urgent'], remove_tags: ['phone'], body: 'Ask about the boiler.', base_revision: 2 } });
  assert.equal(cur(), agenda()); assert.equal(Ed.getBuffer(TASK_BUFFER), null);
  assert.ok(body().includes('  task:20261105-151207 NEXT [#B] Call the plumber  :home:prv:urgent:'), `the agenda shows the task as it is now: ${body().join('|')}`);
  assert.equal(taskN(2).props.waiting_on, 'the landlord', 'a field that was not changed is not written');

  // The first line of the text keeps its indentation, here of code, in the buffer and in what is saved.
  change(taskN(3), { body: '\n    make\n    make check\n\nThen look.\n' });
  const shown = agenda().agenda; await keys('r'); await until(() => agenda().agenda !== shown, 'the agenda with the code');
  b = await edit(3);
  assert.ok(b.text.endsWith('---\n\n    make\n    make check\n\nThen look.\n'), b.text);
  b.text = b.text.replace('Then look.', 'Then wait.');
  await sayingLike(/: saved$/, () => keys('C-c C-c'));
  assert.equal(lastWrite().body.body, '    make\n    make check\n\nThen wait.');

  // Its text emptied is no text; a task has a title and a state; a line brain cannot take is said by its number.
  b = await edit(2);
  const refused = async (text: string, said: string) => { const n = written.length; b.text = text; await saying(said, () => keys('C-c C-c')); assert.equal(cur(), b); assert.equal(written.length, n); };
  const now = b.text;
  await refused(now.replace('title: Call the plumber', 'title: '), 'No title');
  await refused(now.replace('state: next', 'state: '), 'No state');
  await refused(now.replace('state: next', 'state: Later'), 'Line 3: Later is not a state');
  // RET on another task, or SPC o, goes on with this one.
  Ed.selectWindow(Ed.windowFor(agenda())); onTask(1);
  await saying('A task is being written already: C-c C-c saves task:20261105-151207, C-c C-k leaves it as it was', () => keys('RET'));
  assert.equal(cur(), b);
  b.text = now.replace('Ask about the boiler.\n', '').replace('title: Call the plumber', 'title:   Ring the plumber ');
  // A second C-c C-c while brain is asked saves nothing more.
  const from = messages().length, n = written.length, first = command('brain-capture-finalize', []);
  await assert.rejects(Promise.resolve(command('brain-capture-finalize', [])), /^Error: The task is being saved$/);
  await first;
  assert.ok(messages().slice(from).includes('task:20261105-151207: saved'));
  assert.equal(written.length, n + 1); assert.deepEqual(lastWrite().body, { title: 'Ring the plumber', body: null, base_revision: 3 });
  assert.equal(taskN(2).body, null);

  // Elsewhere the task got another title and another priority since the agenda showed it: the title is kept,
  // and the priority changed here replaces the other, which is said.
  b = await edit(1);
  assert.equal(b.text, '---\ntitle: Pay the invoice\nstate: todo\npriority: A\ndue: 2026-11-07\ntags: prv\n---\n\n');
  change(taskN(1), { title: 'Pay the big invoice', priority: 'C' });
  b.text = b.text.replace('priority: A', 'priority: B');
  await saying('task:1: saved; replaced what had changed since: priority was C', () => keys('C-c C-c'));
  assert.deepEqual(lastWrite().body, { priority: 'B', base_revision: 3 });
  assert.equal(taskN(1).title, 'Pay the big invoice');
  // An agenda that does not show the last change opens no task.
  agenda().agenda.stale = true; onTask(1);
  await saying('The agenda does not show the last change: r asks brain again', () => keys('RET'));
  assert.equal(Ed.getBuffer(TASK_BUFFER), null);
  agenda().agenda.stale = false;
  await keys('q');
});

test('brain-task-add adds a task from Scheme with the tags of brain-task-tags, and M-x reads its title', async () => {
  resetTasks();
  await visit('host.md');
  await saying('task:20261110-080008 added', () => command('brain-task-add', ['From Scheme', 'Its body']));
  assert.deepEqual(lastWrite().body, { title: 'From Scheme', body: 'Its body' });
  await keys('M-x'); await type('brain-task-add\n'); await until(() => E.mini && E.mini.prompt === 'Task: ', 'the title prompt');
  L.set('brain-task-tags', 'prv');
  try { await saying('task:20261110-080009 added :prv:', () => type('Read in the minibuffer\n')); } finally { L.set('brain-task-tags', ''); }
  assert.deepEqual(lastWrite().body, { title: 'Read in the minibuffer', tags: ['prv'] });
  L.set('brain-task-tags', 'own');
  try { await assert.rejects(command('brain-task-add', ['Private']), /^Error: brain: outside your clearance: own$/); } finally { L.set('brain-task-tags', ''); }
  assert.equal(TASKS.length, 9);
});

test('a in the agenda writes a task, and an agenda that is shown follows a task added from another window', async () => {
  await showTasks('t');
  onTask(1);
  await capture('a'); await type('Ring the bank');
  await saying('task:20261110-080008 added', () => keys('C-c C-c'));
  assert.equal(cur(), agenda(), 'the agenda is selected again');
  assert.ok(body().includes('  task:20261110-080008 TODO Ring the bank'), 'the list shows the new task');
  assert.equal(body()[0], 'Open tasks (7)');
  assert.equal(lineAt(), '  task:1    TODO [#A] Pay the invoice  :prv:  due 2026-11-07', 'point stays on its task');
  onTask(6);
  const shown = Ed.windowFor(agenda()), other = Ed.windowList().find((w: EdwinCore) => w.buffer !== agenda());
  Ed.selectWindow(other);
  assert.equal(cur().id, 'host.md');
  await saying('task:20261110-080009 added', () => command('brain-task-add', ['Post the letter']));
  assert.ok(body().includes('  task:20261110-080009 TODO Post the letter'));
  assert.equal(body()[Ed.lineNoB(agenda(), shown.pt) - 1], '  task:6    SOMEDAY Learn the cello', 'the agenda’s window is not the selected one, and its point is on its task still');
  await saying('task:6: next', () => command('brain-task-state', ['next', taskN(6).id]));
  assert.equal(body()[Ed.lineNoB(agenda(), shown.pt) - 1], '  task:6    NEXT Learn the cello', 'and when its line moves to another place, the window’s point goes with it');
  assert.equal(cur().id, 'host.md', 'the window that added it stays selected');
  // An agenda in no window is left as it is.
  Ed.selectWindow(Ed.windowFor(agenda())); await keys('q');
  const text = agenda().text;
  await saying('task:20261110-080010 added', () => command('brain-task-add', ['Unseen']));
  assert.equal(agenda().text, text);
});

/* The agenda's window, with another one selected. */
function agendaAside() { const shown = Ed.windowFor(agenda()); Ed.selectWindow(Ed.windowList().find((w: EdwinCore) => w.buffer !== agenda())); return shown; }
const lineIn = (w: EdwinCore): string => body()[Ed.lineNoB(agenda(), w.pt) - 1];
/* The agenda is asked for again, with no key: what it then shows. */
async function followed(what: () => unknown) { const was = agenda().agenda; await what(); await until(() => agenda().agenda !== was, 'the agenda follows brain'); }

test('an agenda in a window follows brain: a task changed elsewhere is in it without r, and point stays on its task', async t => {
  const f = fed.length, a = asked.length;
  await showTasks('a');
  assert.equal(fed[f].url, '/v1/changes?after=now'); assert.equal(fed[f].auth, `Bearer ${TOKEN}`, 'the read token');
  assert.equal(fed[f].before, a, 'edwind has its place in the feed before the agenda is asked for');
  await until(() => held.size === 1, 'edwind asks what changes');
  assert.equal(fed.length, f + 2); assert.equal(fed[f + 1].url, `/v1/changes?after=${feedAt}&kind=task&limit=200&wait=50`); assert.equal(fed[f + 1].auth, `Bearer ${TOKEN}`);
  // From the CLI, say: the task at point moves a day on, and another is closed.
  onTask(3);
  const n = asked.length;
  await followed(() => { change(taskN(3), { due: '2026-11-13' }); change(taskN(2), { state: 'done' }); taskChanged(); });
  assert.ok(!body().some(l => l.includes('Call the plumber')), 'what was closed is gone');
  assert.equal(body()[body().indexOf('Friday     13 November 2026') + 1], '  task:3    Due:        NEXT Write the report  :prv:  by agents@test');
  assert.equal(lineAt(), '  task:3    Due:        NEXT Write the report  :prv:  by agents@test', 'point is on its task');
  assert.deepEqual(asked.slice(n).map(x => x.url), ['/v1/agenda?from=2026-11-10&days=7'], 'the agenda is asked for once');
  assert.equal(agenda().modified, false); assert.equal(agenda().readOnly, true);
  // In a window that is not the selected one, while the minibuffer reads: both are left alone.
  const shown = agendaAside();
  await keys('SPC n r f'); await until(() => E.mini, 'the minibuffer');
  const mini = E.mini;
  await followed(() => { change(taskN(3), { state: 'todo', priority: 'B' }); change(taskN(4), { title: 'Read the other paper' }); taskChanged(); });
  assert.equal(lineIn(shown), '  task:3    Due:        TODO [#B] Write the report  :prv:  by agents@test', 'the window’s point is on its task');
  assert.ok(body().includes('  task:4    NEXT Read the other paper  :ref:'));
  assert.equal(E.mini, mini, 'the minibuffer reads on');
  await keys('C-g');
  assert.equal(cur().id, 'host.md', 'and the selected window is the one it was');
  // Changes that come together are one question.
  const calls = trackCalls(t);
  let notices = 0;
  const off = sync.on('tasks', () => { notices++; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    change(taskN(6), { state: 'next' }); taskChanged();
    await until(() => notices === 1 && held.size === 1, 'the first notice and the next feed request');
    t.mock.timers.tick(200);
    change(taskN(6), { priority: 'C' }); taskChanged();
    await until(() => notices === 2, 'the second notice');
    const agendaCalls = () => calls.mock.calls.filter(({ arguments: [opts] }) => opts.cmd === 'brain-agenda');
    t.mock.timers.tick(299);
    assert.equal(agendaCalls().length, 0, 'wait for 300 ms after the latest notification');
    await followed(() => t.mock.timers.tick(1));
    t.mock.timers.tick(300);
    assert.equal(agendaCalls().length, 1, 'one agenda request for both notices');
  } finally { off(); t.mock.timers.reset(); }
  assert.ok(body().includes('  task:6    NEXT [#C] Learn the cello'));
  // The task at point is gone: point stays on its line.
  const at = Ed.lineNoB(agenda(), shown.pt);
  await followed(() => { change(taskN(3), { state: 'cancelled' }); taskChanged(); });
  assert.equal(Ed.lineNoB(agenda(), shown.pt), at);
  Ed.selectWindow(shown); await keys('q');
});

test('edwind follows brain only while an agenda is shown, once for every frame that shows one', async () => {
  await visit('host.md');
  await until(() => held.size === 0, 'no question is held with no agenda in a window');
  // No agenda: edwind asks the feed nothing, whatever changes.
  const f = fed.length;
  taskChanged();
  assert.ok(!(await sync.call({ cmd: 'status' })).error, 'the frame has processed its post-command follow decision');
  assert.equal(fed.length, f, 'the feed is not asked');
  // Another client watches, then this frame: one follower, with one place in the feed.
  const cl = new EditClient(dir.cfg.socket); await cl.connect(); assert.equal((await cl.hello()).t, 'welcome');
  assert.equal((await cl.call('brain-tasks-follow', [true])).value, true);
  assert.equal(fed.length, f + 1); assert.equal(fed[f].url, '/v1/changes?after=now');
  await showTasks('a');
  await until(() => held.size === 1, 'edwind asks what changes');
  assert.deepEqual(fed.slice(f).map(x => x.url), ['/v1/changes?after=now', `/v1/changes?after=${feedAt}&kind=task&limit=200&wait=50`]);
  await followed(() => { change(taskN(4), { title: 'Read both papers' }); taskChanged(); });
  assert.deepEqual(await cl.next(x => x.t === 'tasks'), { t: 'tasks' }, 'a watcher is told that tasks changed, and nothing of them');
  // One stops watching: the other is still told, and it is not.
  assert.equal((await cl.call('brain-tasks-follow', [false])).value, false);
  await followed(() => { change(taskN(4), { title: 'Read no paper' }); taskChanged(); });
  assert.ok(body().includes('  task:4    NEXT Read no paper  :ref:'));
  await cl.call('status'); // a same-socket fence after the other watcher has processed the notification
  assert.ok(!cl.queue.some(x => x.t === 'tasks'), 'the client that stopped was told nothing more');
  await until(() => held.size === 1, 'edwind asks again');
  // The agenda leaves its window: the frame stops watching, and edwind drops the question brain holds.
  await keys('q');
  await until(() => held.size === 0, 'the question is dropped');
  const g = fed.length, text = agenda().text;
  change(taskN(4), { title: 'Unseen change' }); taskChanged();
  assert.ok(!(await sync.call({ cmd: 'status' })).error, 'the frame has processed its decision to stop following');
  assert.equal(fed.length, g); assert.equal(agenda().text, text, 'an agenda in no window is left as it is');
  // The last watcher leaves by disconnecting.
  assert.equal((await cl.call('brain-tasks-follow', [true])).value, true);
  assert.equal(fed[g].url, '/v1/changes?after=now', 'the next follower starts a new feed instead of inheriting a hidden one');
  await until(() => held.size === 1, 'edwind asks what changes');
  cl.close();
  await until(() => held.size === 0, 'the question is dropped with the connection');
  // An agenda shown some other way than asked for is followed too, and asked for again.
  const w = Ed.windowFor(cur());
  await followed(async () => { await keys('M-x'); await type('switch-to-buffer\n'); await until(() => E.mini && /buffer/i.test(E.mini.prompt), 'the buffer prompt'); await type('*Agenda*\n'); });
  assert.ok(body().includes('  task:4    NEXT Unseen change  :ref:'));
  // A new connection is a new client to edwind: the frame asks it to follow again, and asks for the agenda.
  const h = fed.length;
  await followed(() => { change(taskN(4), { title: 'Changed while away' }); sync.sock.close(); });
  assert.ok(body().includes('  task:4    NEXT Changed while away  :ref:'));
  await until(() => held.size === 1, 'edwind asks what changes');
  assert.equal(fed[h].url, '/v1/changes?after=now');
  assert.equal(Ed.windowFor(agenda()), w); await keys('q');
  await until(() => held.size === 0, 'the question is dropped');
});

test('the task feed backs off after a failed answer, doubling on the next failure', async t => {
  assert.equal(held.size, 0, 'the frame left the feed');
  const old = process.env.CREDENTIALS_DIRECTORY;
  process.env.CREDENTIALS_DIRECTORY = creds;
  const log = { error() {}, warn() {}, info() {}, debug() {} };
  const feed = new TaskFeed(log, new URL(url), new Credential('brain-read-token', new URL(url).origin));
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  try {
    assert.equal(await feed.follow({ send() {} } as unknown as Client), true);
    t.mock.timers.tick(1000);
    await until(() => held.size === 1, 'the feed request is held');
    const waiting = feed.wake;
    const n = fed.length;
    feedIsAway(true);
    await until(() => feed.wake !== waiting && feed.req === null, 'the first retry is armed');
    t.mock.timers.tick(999);
    await ioTurn();
    assert.ok(!feed.req, 'no retry before one second');
    assert.equal(fed.length, n);
    const retry = feed.wake;
    t.mock.timers.tick(1);
    await until(() => feed.wake !== retry && feed.req === null, 'the second retry is armed');
    assert.equal(fed.length, n + 1);
    feedIsAway(false);
    t.mock.timers.tick(1999);
    await ioTurn();
    assert.ok(!feed.req, 'no second retry before two seconds');
    assert.equal(fed.length, n + 1);
    t.mock.timers.tick(1);
    await until(() => held.size === 1, 'the second retry reaches brain');
    assert.equal(fed.length, n + 2);
  } finally {
    feed.stop();
    feedAway = false;
    if (old === undefined) delete process.env.CREDENTIALS_DIRECTORY;
    else process.env.CREDENTIALS_DIRECTORY = old;
    await until(() => held.size === 0, 'the task feed closed');
  }
});

test('when brain is back, the agenda shows what changed meanwhile and reports a failed refresh only once', async t => {
  await showTasks('a');
  await until(() => held.size === 1, 'edwind asks what changes');
  const f = fed.length, warned = () => child.logs.split('\n').filter(l => l.includes('"what":"changes"') && !l.includes('"ms"')).length, w = warned();
  onTask(1);
  feedIsAway(true);
  change(taskN(1), { priority: 'C' }); feedAt++;
  await until(() => fed.length === f + 1, 'another question');
  feedIsAway(false);
  await followed(() => {});
  assert.equal(lineAt(), '  task:1    3 d. ago:   TODO [#C] Pay the invoice  :prv:');
  const again = fed.slice(f);
  assert.equal(again.length, 2, 'brain was asked twice in all');
  assert.ok(again.every(x => x.url === fed[f - 1].url), 'from the place edwind had: brain has kept what changed');
  assert.equal(warned(), w + 1, 'the log says once that brain did not answer');
  // The agenda's own question fails: the view is left as it is, takes no change, and that is said once.
  const text = agenda().text, from = messages().length;
  readsFail = true;
  try {
    change(taskN(1), { title: 'Pay both invoices' });
    taskChanged();
    await until(() => agenda().agenda.stale, 'the agenda is known not to show brain’s tasks');
    const calls = trackCalls(t);
    taskChanged();
    const request = () => calls.mock.calls.find(({ arguments: [opts] }) => opts.cmd === 'brain-agenda');
    await until(request, 'the agenda is asked for again');
    assert.match((await request()!.result)?.error.report ?? '', /brain answered 503/);
    await ioTurn();
    assert.equal(agenda().text, text);
    assert.equal(messages().slice(from).split('The agenda could not follow a change in brain (r asks again): brain answered 503').length, 2, 'said once');
    await saying('The agenda does not show the last change: r asks brain again', () => keys('x'));
  } finally { readsFail = false; }
  await followed(() => taskChanged());
  assert.equal(agenda().agenda.stale, false);
  assert.equal(lineAt(), '  task:1    3 d. ago:   TODO [#C] Pay both invoices  :prv:');
  await keys('q');
});

test('an edwind with no brain to read follows nothing, and an agenda there is as it was', async () => {
  const d = makeDir({ brain: { url, credential: 'brain-token' } }), c = await startEdwind(d, { env: { CREDENTIALS_DIRECTORY: makeCreds(d) } });
  try {
    const f = fed.length, cl = new EditClient(d.cfg.socket); await cl.connect(); assert.equal((await cl.hello()).t, 'welcome');
    const m = await cl.call('brain-tasks-follow', [true]);
    assert.equal((await cl.call('brain-tasks-follow', [false])).value, false);
    cl.close(); await stopEdwind(c);
    assert.equal(fed.length, f, 'brain is asked nothing');
    assert.equal(m.error?.condition, 'brain-unavailable'); assert.match(m.error.report, /no brain to read/);
  } finally { await stopEdwind(c); fs.rmSync(d.root, { recursive: true, force: true }); }
});

test('nothing typed or looked up reached edwind’s log, and offline the commands say so', async () => {
  assert.ok(!child.logs.includes(TOKEN));
  assert.ok(!child.logs.includes(TASK_TOKEN));
  assert.ok(child.logs.includes('"what":"changes"'), 'the feed is in the log by its name');
  for (const fromFeed of [FEED_TITLE, 'after=', 'wait=', taskN(1).id]) assert.ok(!child.logs.includes(fromFeed), `${fromFeed} is not in the log`);
  for (const typed of ['Brand new idea', 'Other new idea', 'standup', 'meeting', 'First letter', 'deep-id', 'zebra-query-text', 'Buy milk', 'Follow this up', 'Under the section', 'invoice', 'plumber', 'twice', '2026-11-13'])
    assert.ok(!child.logs.includes(typed), `${typed} is not in the log`);
  await visit('host.md');
  await stopEdwind(child);
  await until(() => sync.state !== 'online', 'the connection is seen to be gone');
  const before = asked.length;
  await keys('SPC n r f');
  await until(() => /Brain session is offline.*local Brain CLI/.test(messages()), 'the refusal and the local alternative');
  assert.equal(E.mini, null); assert.equal(asked.length, before);
});
