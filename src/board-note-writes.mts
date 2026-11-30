/* Board note writes edit live buffers; opening, authorization, attribution and persistence belong to the host. */
import { publicTask } from './notes-index.mts';
import type { PublicTask } from './notes-index.mts';
import { parseFile } from './notes-parse.mts';
import type { Grammar } from './notes-parse.mts';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const KEY_RE = /^[A-Za-z][\w-]*$/;
type Fields = Record<string, unknown>;
type Edit = [number, string, string];

export interface BoardNoteWriteHost<B, W> {
  grammar(): Grammar;
  tasks(): PublicTask[];
  open(raw: unknown, create: boolean): B | Promise<B>;
  id(b: B): string;
  text(b: B): string;
  exists(id: string): boolean;
  edit(b: B, ops: Edit[], by: W): void | Promise<unknown>;
  save(b: B): void | Promise<unknown>;
  template(day: string): unknown;
  bad(message: string): Error;
  log(fields: Record<string, unknown>): void;
}

export function findTask(id: unknown, tasks: readonly PublicTask[]): PublicTask | null {
  if (typeof id !== 'string' || !id) return null;
  const anchor = '#^' + id.replace(/^\^/, '');
  return tasks.find(t => t.id === id) ?? tasks.find(t => t.node === id) ?? tasks.find(t => t.node.endsWith(anchor)) ?? null;
}

export class BoardNoteWrites<B, W> {
  private readonly host: BoardNoteWriteHost<B, W>;
  private readonly openingJournals = new Map<string, Promise<B>>();
  private readonly filling = new Map<string, Promise<unknown>>();

  constructor(host: BoardNoteWriteHost<B, W>) { this.host = host; }

  findTask(id: unknown): PublicTask | null {
    return typeof id === 'string' && id ? findTask(id, this.host.tasks()) : null;
  }

  /* Change the keyword and the `key::` fields of a task in one edit batch. */
  async taskSet(p: Fields, by: W): Promise<{ value: PublicTask | null; msg?: string }> {
    const t0 = this.findTask(p.id);
    if (!t0) throw this.host.bad(`no task ${p.id}`);
    const kw = p.kw ?? null;
    if (kw !== null && (typeof kw !== 'string' || !this.host.grammar().kws.includes(kw))) throw this.host.bad(`unknown task keyword ${JSON.stringify(kw)}`);
    const set = (p.set && typeof p.set === 'object' && !Array.isArray(p.set) ? p.set : {}) as Record<string, unknown>;
    const fields = Object.entries(set);
    for (const [k, v] of fields) if (!KEY_RE.test(k) || typeof v !== 'string' || /[\n\r]/.test(v)) throw this.host.bad(`bad field ${JSON.stringify(k)}`);
    const opened = this.host.open(t0.path, false);
    const b = opened instanceof Promise ? await opened : opened;
    const g = this.host.grammar();
    const text = this.host.text(b), lines = text.split('\n');
    const live = parseFile(t0.path, text, g).tasks;
    const t = live.find(x => x.line === t0.line && x.title === t0.title) || live.find(x => x.node === t0.node && x.title === t0.title) || live.find(x => x.line === t0.line) || live.find(x => x.title === t0.title && x.kw === t0.kw);
    if (!t) throw this.host.bad(`task ${p.id} is not in the current text of ${t0.path}`);
    const offsets = [0]; for (const l of lines) offsets.push(offsets[offsets.length - 1] + l.length + 1);
    const head = lines[t.line - 1], hm = g.task.exec(head);
    if (!hm) throw this.host.bad(`task ${p.id} is not in the current text of ${t0.path}`);
    const edits: Edit[] = [];
    if (kw !== null && kw !== hm[3]) edits.push([offsets[t.line - 1] + hm[1].length + hm[2].length, hm[3], kw]);
    const indent = hm[2].startsWith('#') ? '' : ' '.repeat(hm[1].length + 2);
    const inserts: string[] = [];
    for (const [k, v] of fields as [string, string][]) {
      let done = false;
      for (let j = t.line; j < t.endLine && j < lines.length; j++) {
        const fm = g.field.exec(lines[j]);
        if (!fm || fm[1].toLowerCase() !== k.toLowerCase()) continue;
        const start = lines[j].indexOf('::') + 2, vs = lines[j].indexOf(fm[2], start);
        edits.push([offsets[j] + vs, fm[2], v]); done = true; break;
      }
      if (!done) inserts.push(`\n${indent}${k}:: ${v}`);
    }
    if (inserts.length) edits.push([offsets[t.line - 1] + head.length, '', inserts.join('')]);
    if (!edits.length) return { value: publicTask(t), msg: 'nothing to change' };
    edits.sort((a, b) => a[0] - b[0]);
    let delta = 0;
    for (const edit of edits) { edit[0] += delta; delta += edit[2].length - edit[1].length; }
    await this.host.edit(b, edits, by);
    this.host.log({ task: t.id, kw, fields: Object.keys(set) });
    return { value: this.host.tasks().find(x => x.path === t.path && x.line === t.line) ?? null };
  }

  /* Create journal/<day>.md from the host's journal template when absent. */
  async journal(p: Fields, by: W) {
    const day = p.day;
    if (typeof day !== 'string' || !DAY_RE.test(day)) throw this.host.bad('day must be YYYY-MM-DD');
    const id = `journal/${day}.md`;
    if (this.host.exists(id)) return { value: { path: id, created: false } };
    // An asynchronous visit may not have installed the buffer yet. Only its first caller may initialize it.
    const opening = this.openingJournals.get(id);
    if (opening) { await opening; return { value: { path: id, created: false } }; }
    const opened = this.host.open(id, true);
    let b: B;
    if (opened instanceof Promise) {
      this.openingJournals.set(id, opened);
      try { b = await opened; } finally { this.openingJournals.delete(id); }
    } else b = opened;
    const text = this.host.template(day);
    if (typeof text !== 'string') throw this.host.bad('journal-template did not give a string');
    if (text) await this.host.edit(b, [[0, this.host.text(b), text]], by);
    await this.host.save(b);
    this.host.log({ journal: id, created: true });
    return { value: { path: id, created: true } };
  }

  /* Append the supplied text on its own lines. */
  async append(p: Fields, by: W) {
    if (typeof p.text !== 'string') throw this.host.bad('text must be a string');
    const opened = this.host.open(p.path, true);
    const b = opened instanceof Promise ? await opened : opened;
    const cur = this.host.text(b);
    let ins = p.text;
    if (cur.length && !cur.endsWith('\n')) ins = '\n' + ins;
    if (ins.length && !ins.endsWith('\n')) ins += '\n';
    if (ins) await this.host.edit(b, [[cur.length, '', ins]], by);
    const id = this.host.id(b);
    this.host.log({ append: id, chars: ins.length });
    return { value: { path: id } };
  }

  /* Fill and save only an empty note. A path renamed away is left alone. */
  async fill(p: Fields, by: W) {
    const { path, text } = p;
    if (typeof text !== 'string') throw this.host.bad('text must be a string');
    const opened = this.host.open(path, true);
    const b = opened instanceof Promise ? await opened : opened;
    const id = this.host.id(b);
    if (id !== path) return { value: { path: id, same: false } };
    const cur = this.host.text(b);
    if (cur !== '' || !text) return { value: { path: id, same: cur === text } };
    // Keep the check and edit in the same turn; a host with deferred edits must not fill twice.
    const pending = this.filling.get(id);
    if (pending) await pending;
    else {
      const edit = this.host.edit(b, [[0, '', text]], by);
      if (edit instanceof Promise) {
        this.filling.set(id, edit);
        try { await edit; } finally { this.filling.delete(id); }
      }
      await this.host.save(b);
    }
    return { value: { path: this.host.id(b), same: this.host.text(b) === text } };
  }
}
