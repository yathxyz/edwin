/* Org mode for Edwin: the parts of Org, org-modern and evil-org that the desktop configuration uses
   every day, and new notes and dailies made from templates. Finding a node, linking to one, listing what
   links to it, and the agenda and its tasks ask brain (brain.ts). Buffers are rendered through the span
   mechanism of renderBuffer: hooks.lexSeg classifies the shown segment only (a class per character
   and hidden markers), and b.folds lists the hidden ranges that TAB cycling makes. Headlines are
   found by searching the rope for the next or previous line that starts with stars, never by
   scanning the whole buffer on a key. The index of ids and tags is built by a pure job function
   that runs in the worker pool when it offers EdPool.run, else on the main thread. */
(function () {
'use strict';
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E, H = Ed.hooks, EC = globalThis.EvilCore;
const { intern, signal, truthy, listOf, arr, NIL, Sym } = L;
const { D, CMD } = L;
const cur = () => E.current;
const { bol, eol, lineNoB, lineStartB } = Ed;
const str = (x: SchemeValue) => { if (typeof x !== 'string') signal('wrong-type-argument', 'expected a string, got', x); return x as string; };
const num = (x: SchemeValue) => { if (typeof x !== 'number') signal('wrong-type-argument', 'expected an integer, got', x); return Math.trunc(x as number); };
const sval = (x: SchemeValue) => x instanceof Sym ? x.name : typeof x === 'string' ? x : x === true ? 't' : x === false ? '' : String(x);
/* One key picks an entry, as org-mks does for the note templates. */
const keyOf = async (prompt: string, keys: string[]) => { const c = await Ed.readChar(prompt); const k = L.chr(c) ?? String(c); if (!keys.includes(k)) signal('user-error', `Invalid key ${k}`); return k; };

/* ---------- variables (org.scm sets the real defaults; these keep the code working without it) ---------- */
L.defvar('org-todo-keywords', L.read('((sequence "TODO(t)" "NEXT(n)" "WAITING(w)" "HOLD(h)" "SOMEDAY(s)" "|" "DONE(d)" "CANCELLED(c)"))'), 'Org TODO keyword sequences; keywords after | are done states.');
L.defvar('org-ellipsis', ' [...]', 'What a folded headline ends with.');
L.defvar('org-modern-star', '◉○◈◇✳', 'Bullets shown for the last star of a headline, one per level, cycling.');
L.defvar('org-hide-emphasis-markers', true, 'Non-#f hides the markers of *bold* /italic/ =code= ~verbatim~ text.');
L.defvar('org-tags-column', -77, 'Column where tags end (negative: right-aligned to that column).');
L.defvar('note-directory', '', 'Directory new notes are made in, relative to the notes root (empty: the root itself).');
L.defvar('note-capture-templates', NIL, 'New-note templates: (KEY DESCRIPTION plain TEMPLATE (file+head FILE HEAD)).');
L.defvar('dailies-directory', 'daily/', 'Directory of the dailies, relative to the notes root.');
L.defvar('dailies-capture-templates', NIL, 'Daily note templates: (KEY DESCRIPTION entry TEMPLATE (file+head FILE HEAD)).');
L.defvar('org-after-todo-state-change-hook', NIL, 'Procedures of no arguments called after org-todo changes a state; they read org-state and org-last-state.');
L.defvar('org-state', false, 'The new TODO state (a string, or #f for none) while org-after-todo-state-change-hook runs.');
L.defvar('org-last-state', false, 'The previous TODO state (a string, or #f) while org-after-todo-state-change-hook runs.');
L.defvar('after-save-hook', NIL, 'Procedures called after a buffer is saved.');
Ed.MODE_NAMES['markdown-mode'] = 'Markdown';
CMD('markdown-mode', '', '', 'Switch the current buffer to Markdown mode.', () => Ed.switchMajorMode(cur(), 'markdown-mode'));
H.modeFor = name => /\.org$/i.test(name) ? 'org-mode' : /\.(md|markdown)$/i.test(name) ? 'markdown-mode' : null;
H.ellipsis = () => String(L.get('org-ellipsis') ?? '...');
/* brain.ts writes its buffers (a record, the backlinks) as Org, so they are drawn and their links followed as Org. */
const isOrg = (b: { mode: string }) => b.mode === 'org-mode' || b.mode === 'brain-mode';
const isMd = (b: { mode: string }) => b.mode === 'markdown-mode';
const isOutline = (b: { mode: string }) => isOrg(b) || isMd(b);
const starOf = (b: { mode: string }) => isMd(b) ? '#' : '*';

/* The keyword sets: {all, todo, done, keys: {t: 'TODO'}} from org-todo-keywords, parsed once per value. */
let kwCache: OrgKeywords | null = null;
function todoKeywords() {
  const v = L.get('org-todo-keywords');
  if (kwCache && kwCache.src === v) return kwCache;
  const todo: string[] = [], done: string[] = [], keys: Record<string, string> = {};
  for (const seq of arr(v ?? NIL)) {
    let after = false;
    for (const x of arr(seq)) {
      if (x instanceof Sym) continue;
      const s = String(x);
      if (s === '|') { after = true; continue; }
      const m = /^([^(]+?)(?:\(([^)]*)\))?$/.exec(s); if (!m) continue;
      (after ? done : todo).push(m[1]); if (m[2]) keys[m[2][0]] = m[1];
    }
    if (!after && todo.length) { done.push(todo.pop()!); }
  }
  return kwCache = { src: v, all: [...todo, ...done], todo, done, keys };
}

/* ---------- dates and timestamps ---------- */
const ORG: OrgState = { now: () => new Date() };
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DAYS_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const p2 = (n: number) => String(n).padStart(2, '0');
const ymd = (d: Date) => `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
const hm = (d: Date) => `${p2(d.getHours())}:${p2(d.getMinutes())}`;
const fromYmd = (s: string) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s); return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null; };
const addDays = (d: Date, n: number) => { const x = new Date(d.getFullYear(), d.getMonth(), d.getDate()); x.setDate(x.getDate() + n); return x; };
/* <2026-10-11 Sat 10:00> or [2026-10-11 Sat]: active or inactive, with or without the time. */
function stamp(d: Date, active: boolean, withTime: boolean) {
  const s = `${ymd(d)} ${DAYS[d.getDay()]}${withTime ? ' ' + hm(d) : ''}`;
  return active ? `<${s}>` : `[${s}]`;
}
/* strftime for the formats the templates use. */
function strftime(f: string, d: Date) {
  return f.replace(/%([YmdHMSFTzaAbBeIpjuwy%])/g, (m, c) => {
    switch (c) {
      case 'Y': return String(d.getFullYear()); case 'm': return p2(d.getMonth() + 1); case 'd': return p2(d.getDate());
      case 'H': return p2(d.getHours()); case 'M': return p2(d.getMinutes()); case 'S': return p2(d.getSeconds());
      case 'F': return ymd(d); case 'T': return `${hm(d)}:${p2(d.getSeconds())}`;
      case 'z': { const o = -d.getTimezoneOffset(), a = Math.abs(o); return (o < 0 ? '-' : '+') + p2(Math.floor(a / 60)) + p2(a % 60); }
      case 'a': return DAYS[d.getDay()]; case 'A': return DAYS_LONG[d.getDay()];
      case 'b': return MONTHS[d.getMonth()].slice(0, 3); case 'B': return MONTHS[d.getMonth()];
      case 'e': return String(d.getDate()).padStart(2, ' '); case 'y': return p2(d.getFullYear() % 100);
      case 'j': return String(Math.floor(((d as unknown as number) - (new Date(d.getFullYear(), 0, 1) as unknown as number)) / 86400000) + 1).padStart(3, '0');
      case 'u': return String(d.getDay() || 7); case 'w': return String(d.getDay());
      case 'I': return p2(d.getHours() % 12 || 12); case 'p': return d.getHours() < 12 ? 'AM' : 'PM';
      default: return '%';
    }
  });
}
/* org-read-date, the usual part: empty for today, 2026-10-11, 10-11, 11 (this month or next), +3d +2w +1m,
   today tomorrow yesterday, a weekday name (the next one), each with an optional HH:MM. */
function parseDate(input: string, base?: Date) {
  base = base || ORG.now();
  let s = String(input || '').trim().toLowerCase(), time: string | null = null;
  const tm = /(?:^|\s)(\d{1,2}):(\d{2})\s*$/.exec(s);
  if (tm) { time = `${p2(+tm[1])}:${tm[2]}`; s = s.slice(0, tm.index).trim(); }
  let d = new Date(base.getFullYear(), base.getMonth(), base.getDate()), m: RegExpExecArray | null;
  if (s === '' || s === 'today' || s === '.') { /* today */ }
  else if (s === 'tomorrow' || s === 'tom') d = addDays(d, 1);
  else if (s === 'yesterday') d = addDays(d, -1);
  else if ((m = /^([+-]?)(\d+)([dwmy])?$/.exec(s)) && m[1]) {
    const n = +m[2] * (m[1] === '-' ? -1 : 1), u = m[3] || 'd';
    if (u === 'd') d = addDays(d, n); else if (u === 'w') d = addDays(d, 7 * n);
    else if (u === 'm') d = new Date(d.getFullYear(), d.getMonth() + n, d.getDate()); else d = new Date(d.getFullYear() + n, d.getMonth(), d.getDate());
  }
  else if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s))) d = new Date(+m[1], +m[2] - 1, +m[3]);
  else if ((m = /^(\d{1,2})[-/](\d{1,2})$/.exec(s))) { d = new Date(d.getFullYear(), +m[1] - 1, +m[2]); if (d < base && ymd(d) !== ymd(base)) d = new Date(d.getFullYear() + 1, +m[1] - 1, +m[2]); }
  else if ((m = /^(\d{1,2})$/.exec(s))) { d = new Date(d.getFullYear(), d.getMonth(), +m[1]); if (+m[1] < base.getDate()) d = new Date(d.getFullYear(), d.getMonth() + 1, +m[1]); }
  else if ((m = /^(sun|mon|tue|wed|thu|fri|sat)/.exec(s))) { const want = DAYS.findIndex(x => x.toLowerCase() === m![1]); let k = (want - d.getDay() + 7) % 7; if (!k) k = 7; d = addDays(d, k); }
  else if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s))) d = new Date(+m[1], +m[2] - 1, +m[3]);
  else return null;
  if (isNaN(d.getTime())) return null;
  if (time) { const [h, mi] = time.split(':'); d.setHours(+h, +mi); }
  return { date: d, time };
}
async function readDate(prompt: string, def?: string) {
  const v = await Ed.readMini(prompt, '', null, { kind: 'org-date', history: ORG.dateHistory || (ORG.dateHistory = []) });
  const r = parseDate(v === '' && def !== undefined ? def : v);
  if (!r) signal('user-error', `Not a date: ${v}`);
  return r!;
}
D('org-read-date', '&optional PROMPT DEFAULT', 'Read a date in the minibuffer (today when empty) and return it as YYYY-MM-DD.', async ([p, d]: SchemeValue[]) => ymd((await readDate(L.absent(p) ? 'Date: ' : str(p), L.absent(d) ? undefined : str(d))).date));
D('org-parse-date', 'STRING', 'The date STRING names, as YYYY-MM-DD, or #f.', ([s]: SchemeValue[]) => { const r = parseDate(str(s)); return r ? ymd(r.date) : false; });
D('org-time-stamp-string', '&optional ACTIVE WITH-TIME', 'The current time as an Org timestamp.', ([a, t]: SchemeValue[]) => stamp(ORG.now(), L.absent(a) ? true : truthy(a), truthy(t)));
function uuid() {
  if (globalThis.crypto && crypto.randomUUID) return crypto.randomUUID();
  const h = '0123456789abcdef'; let s = '';
  for (let i = 0; i < 36; i++) s += i === 8 || i === 13 || i === 18 || i === 23 ? '-' : i === 14 ? '4' : i === 19 ? h[8 + Math.floor(Math.random() * 4)] : h[Math.floor(Math.random() * 16)];
  return s;
}
D('org-id-new', '', 'A new UUID for an :ID: property.', () => uuid());

/* ---------- the outline: headlines, subtrees, children ---------- */
/* Level of the headline that starts at LS, or 0. A headline is stars (or #) at column 0 followed by a blank. */
function levelAt(b: OrgOutline, ls: number) {
  const r = b.rope, st = starOf(b);
  if (r.charAt(ls) !== st) return 0;
  let k = ls + 1; while (r.charAt(k) === st) k++;
  const c = r.charAt(k);
  if (c !== ' ' && c !== '\t') return 0;
  return st === '#' && inFence(b, ls) ? 0 : k - ls;
}
/* Markdown: whether the line at LS is inside a ``` fence, where # starts a code comment, not a heading.
   The fence lines are found once per buffer version, and only when a # line asks. */
function inFence(b: OrgOutline, ls: number) {
  let c = b._fences as OrgFences | undefined;
  if (!c || c.ver !== b.ver) {
    const r = b.rope, list: number[] = [];
    for (let k = r.indexOf('```'); k >= 0; ) {
      const l = bol(r, k);
      if (/^[ \t]*$/.test(r.slice(l, k))) { list.push(l); k = eol(r, k); }
      k = r.indexOf('```', k + 1);
    }
    c = b._fences = { ver: b.ver, list };
  }
  const F = c.list;
  let lo = 0, hi = F.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (F[m] < ls) lo = m + 1; else hi = m; }
  return (lo & 1) === 1;
}
/* Start of the headline whose entry holds POS: that line, or the nearest one before it; null above the first. */
function headlineBefore(b: OrgOutline, pos: number) {
  const r = b.rope, st = starOf(b);
  let ls = bol(r, pos);
  for (;;) {
    if (levelAt(b, ls)) return ls;
    if (ls === 0) return null;
    const k = r.lastIndexOf('\n' + st, ls - 2);
    if (k < 0) { ls = 0; continue; }
    ls = k + 1;
  }
}
/* Start of the first headline on a line after position P, or -1. */
function nextHeadline(b: OrgOutline, p: number) {
  const r = b.rope, st = starOf(b);
  if (p === 0 && levelAt(b, 0)) return 0;
  for (let k = r.indexOf('\n' + st, Math.max(0, p - 1)); k >= 0; k = r.indexOf('\n' + st, k + 1)) if (levelAt(b, k + 1)) return k + 1;
  return -1;
}
/* Start of the last headline on a line before position P, or -1. */
function prevHeadline(b: OrgOutline, p: number) {
  const r = b.rope, st = starOf(b);
  for (let k = r.lastIndexOf('\n' + st, p - 2); k >= 0; k = r.lastIndexOf('\n' + st, k - 1)) if (levelAt(b, k + 1)) return k + 1;
  return p > 0 && levelAt(b, 0) ? 0 : -1;
}
/* End of the subtree of the headline at HS: the newline before the next headline of its level or above, or the end of the text. */
function subtreeEnd(b: OrgOutline, hs: number, level?: number) {
  const r = b.rope; level = level || levelAt(b, hs);
  for (let h = nextHeadline(b, eol(r, hs) + 1); h >= 0; h = nextHeadline(b, eol(r, h) + 1)) if (levelAt(b, h) <= level) return h - 1;
  return r.length;
}
/* End of the entry's own text: the newline before the next headline of any level, or the end of the text. */
function entryEnd(b: OrgOutline, hs: number) { const h = nextHeadline(b, eol(b.rope, hs) + 1); return h >= 0 ? h - 1 : b.rope.length; }
/* Where a fold of the region after EOH up to EOS ends: trailing blank lines are hidden too, except that one
   stays visible when there are two or more (org-cycle-separator-lines); -1 when there is nothing to hide. */
function foldEnd(b: OrgOutline, eoh: number, eos: number) {
  const r = b.rope;
  let e = eos, blanks = 0;
  while (e > eoh) { const ls = bol(r, e); if (/\S/.test(r.slice(ls, e))) break; blanks++; e = ls - 1; }
  if (e <= eoh) return -1;
  return blanks >= 2 ? bol(r, eos) - 1 : eos;
}
/* Fold the subtree or entry after EOH up to EOS, when there is something to hide. */
function foldRegion(b: EdBuffer, eoh: number, eos: number) { const e = foldEnd(b, eoh, eos); if (e > eoh) addFold(b, eoh, e); return e > eoh; }
/* The parts of the headline at HS. */
function headingInfo(b: OrgOutline, hs: number) {
  const r = b.rope, level = levelAt(b, hs), le = eol(r, hs), line = r.slice(hs, le), kw = todoKeywords();
  let k = level; while (line[k] === ' ' || line[k] === '\t') k++;
  const textStart = k;
  let todo: string | null = null, priority: string | null = null;
  for (const w of kw.all) if (line.startsWith(w, k) && (line[k + w.length] === ' ' || k + w.length === line.length)) { todo = w; k += w.length; while (line[k] === ' ') k++; break; }
  const pm = /^\[#([A-Z0-9])\]\s*/.exec(line.slice(k)); if (pm) { priority = pm[1]; k += pm[0].length; }
  let end = line.length, tags = '';
  const tm = /\s+(:[\w@#%:]+:)\s*$/.exec(line); if (tm && tm.index >= k) { tags = tm[1]; end = tm.index; }
  const title = line.slice(k, end).trim();
  return { ls: hs, le, level, line, todo, priority, title, tags, tagList: tags ? tags.split(':').filter(Boolean) : [], textStart, titleStart: hs + k, titleEnd: hs + end, done: !!todo && kw.done.includes(todo) };
}
/* Direct children of the headline at HS: the headlines in its subtree down to the level of the first one. */
function children(b: OrgOutline, hs: number, level?: number, eos?: number) {
  const r = b.rope; level = level || levelAt(b, hs); eos = eos === undefined ? subtreeEnd(b, hs, level) : eos;
  const out: number[] = []; let max = 0;
  for (let h = nextHeadline(b, eol(r, hs) + 1); h >= 0 && h <= eos; h = nextHeadline(b, eol(r, h) + 1)) {
    const lv = levelAt(b, h);
    if (!max) max = lv;
    if (lv <= max) out.push(h);
  }
  return out;
}
const headlineOrError = (b: EdBuffer) => { const hs = headlineBefore(b, b.pt); if (hs === null) signal('user-error', 'Before first headline'); return hs!; };

/* ---------- folds: b.folds, sorted, no two overlapping; renderBuffer skips the hidden lines ---------- */
function foldsOf(b: EdBuffer) { return b.folds && b.folds.length ? b.folds : null; }
function setFolds(b: EdBuffer, list: EdFold[]) {
  if (b._ownerFolds) return setSortedOwnerFolds(b, list.sort((x, y) => x.s - y.s));
  list.sort((x, y) => x.s - y.s); b.folds = list; b._foldVer = (b._foldVer || 0) + 1;
}
function addFold(b: EdBuffer, s: number, e: number) {
  if (e <= s) return;
  const list = (b.folds || []).filter(f => f.e < s || f.s > e);
  list.push({ s, e }); setFolds(b, list);
}
function removeFolds(b: EdBuffer, s: number, e: number) { if (!foldsOf(b)) return; setFolds(b, b.folds!.filter(f => f.e < s || f.s > e)); }
/* Owner commands produce a sorted list. They can run from another host task even while a key is pending. */
function setSortedOwnerFolds(b: EdBuffer, list: EdFold[]) {
  b.folds = list; b._foldVer = (b._foldVer || 0) + 1;
  Ed.scheduleRender();
}
/* The first fold whose end is at or after P. Ends, like starts, are sorted since folds are disjoint. */
function foldSlot(folds: EdFold[], p: number) {
  let lo = 0, hi = folds.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (folds[mid].e < p) lo = mid + 1; else hi = mid; }
  return lo;
}
function foldOnHeader(b: EdBuffer, eoh: number) {
  const F = foldsOf(b), f = F && F[foldSlot(F, eoh)];
  return f && f.s === eoh ? f : null;
}
/* Keep the sorted, disjoint folds outside [S,E]. Never mutate the list: it may also be the owner's
   catalogue of folds, including ones that the user has opened and can close again. */
function replaceFoldRange(b: EdBuffer, s: number, e: number, insert?: EdFold) {
  const F = foldsOf(b);
  if (!F) { if (insert) setSortedOwnerFolds(b, [insert]); return; }
  const i = foldSlot(F, s);
  let j = i; while (j < F.length && F[j].s <= e) j++;
  if (insert) setSortedOwnerFolds(b, F.toSpliced(i, j - i, insert));
  else if (j > i) setSortedOwnerFolds(b, F.toSpliced(i, j - i));
}
function foldHiding(b: EdBuffer, p: number) { const F = foldsOf(b); return F ? Ed.foldAt(F, bol(b.rope, p)) : null; }
const isHidden = (b: EdBuffer, p: number) => !!foldHiding(b, p);
/* The end of the fold that starts at the line end E, or E itself: line-wise operators take the hidden part too. */
H.foldEnd = (b, e) => {
  const F = foldsOf(b); if (!F) return e;
  let lo = 0, hi = F.length - 1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (F[mid].s === e) return F[mid].e; if (F[mid].s < e) lo = mid + 1; else hi = mid - 1; }
  return e;
};
/* Show the line of P: remove the fold that hides it. */
function reveal(b: EdBuffer, p: number) { const f = foldHiding(b, p); if (f) setFolds(b, b.folds!.filter(x => x !== f)); return !!f; }
/* Run FN over the subtree from S to E and keep the folds of the headlines inside it (promote, demote,
   planning lines and drawers change the text inside a fold, which would otherwise unfold). Each fold
   remembers its headline, mapped through FN's edits, and whether it hid the entry's body or the whole
   subtree, so a CONTENTS or CHILDREN view comes back the same. */
function mapPos(eds: EdLogEntry[], p: number) {
  for (const ed of eds) {
    const end = ed.pos + ed.del.length;
    if (p >= end && (p > ed.pos || ed.del.length)) p += ed.ins.length - ed.del.length;
    else if (p > ed.pos) p = ed.pos;
  }
  return p;
}
/* Owner offsets expire at the first edit. Only mode folds can be restored after the subtree changes. */
function subtreeEditFolds(b: EdBuffer, owners: EdFold[]) {
  return b.folds === owners ? null : b.folds?.filter(f => !f.owner);
}
function keepingFolds<T>(b: EdBuffer, s: number, e: number, fn: () => T): T {
  const owners = b._ownerFolds;
  const F = owners ? subtreeEditFolds(b, owners) : foldsOf(b), saved: { hs: number; f: EdFold; entry: boolean }[] = [];
  if (F) for (const f of F) if (f.s >= s && f.e <= e) {
    const hs = bol(b.rope, f.s), ee = foldEnd(b, f.s, entryEnd(b, hs));
    saved.push({ hs, f, entry: f.e === ee });
  }
  if (saved.length) { const drop = new Set(saved.map(x => x.f)); setFolds(b, b.folds!.filter(f => !drop.has(f))); }
  const v0 = b.ver, r = fn(), eds = saved.length ? b.log.filter(ed => ed.v > v0) : [];
  for (const x of saved) {
    const hs = mapPos(eds, x.hs);
    if (!levelAt(b, hs) || bol(b.rope, hs) !== hs) continue;
    const eoh = eol(b.rope, hs);
    foldRegion(b, eoh, x.entry ? entryEnd(b, hs) : subtreeEnd(b, hs));
  }
  return r;
}
/* Edits move or remove folds: one before a fold shifts it, one inside unfolds it. New lines put right
   after a fold stay outside it, as an Org overlay does not grow at its end (o below a folded headline,
   a heading added under one). A fold whose headline the edit destroyed (x on its star) is removed. */
const prevEdited = H.edited;
H.edited = (b, ed) => {
  if (prevEdited) prevEdited(b, ed);
  const F = foldsOf(b); if (!ed || !F) return;
  const pos = ed.pos, end = pos + ed.del.length, d = ed.ins.length - ed.del.length;
  const r = b.rope, iend = pos + ed.ins.length;
  let changed = false, near = true;
  const out = [];
  for (const f of F) {
    if (end <= f.s) {
      if (d) { f.s += d; f.e += d; }
      /* Only the first folds after the edit can have their headline line touched by it. */
      if (near) {
        const ls = bol(r, f.s);
        if (ls > iend) near = false;
        else if (!levelAt(b, ls) || eol(r, ls) !== f.s) { changed = true; continue; }
      }
      out.push(f);
    }
    else if (pos > f.e || (pos === f.e && !ed.del.length && ed.ins[0] === '\n')) out.push(f);
    else changed = true;
  }
  if (changed) setFolds(b, out);
};
/* Line motions step over folded lines (evil-core asks when the buffer has folds). */
H.lineTarget = (b, line, c) => {
  const r = b.rope, last = lineNoB(b, Ed.lastLineStart(r));
  let ln = line;
  if ((c as number) > 0) for (let i = 0; i < (c as number); i++) {
    let nx = ln + 1; if (nx > last) break;
    const f = foldHiding(b, lineStartB(b, nx)); if (f) { nx = lineNoB(b, f.e) + 1; if (nx > last) break; }
    ln = nx;
  } else for (let i = 0; i < -(c as number); i++) {
    let pv = ln - 1; if (pv < 1) break;
    const f = foldHiding(b, lineStartB(b, pv)); if (f) pv = lineNoB(b, f.s);
    ln = pv;
  }
  return ln;
};
/* A search or a jump that leaves point inside a fold opens it, as isearch and org-fold-show-context do.
   Any other command (w, b, }, G, %, a mark) moves point to the edge of the fold and keeps it closed,
   as Emacs adjusts point out of invisible text. */
const REVEALS = /search|^consult-|^isearch|occur|bookmark|xref|imenu|^org-|^find-|^switch-to-buffer/;
const prevPre = H.preCommand;
H.preCommand = (def, b) => {
  if (prevPre) prevPre(def, b);
  if (E.depth === 0 && !E.mini) ORG.pre = { b, pt: b.pt };
};
const prevPost = H.postCommand;
H.postCommand = (def, b, failed) => {
  if (prevPost) prevPost(def, b, failed);
  if (E.depth > 0 || E.mini) return;
  const w = E.win, pre = ORG.pre; ORG.pre = null;
  if (w?._ownerFolds) return postOwnerFoldMotion(w, pre);
  if (!w || !foldsOf(w)) return;
  const f = foldHiding(w, w.pt); if (!f) return;
  const name = E.lastCommand instanceof Sym ? E.lastCommand.name : '';
  if (!pre || pre.b !== w || pre.pt === w.pt || REVEALS.test(name)) { reveal(w, w.pt); return; }
  const r = w.rope, back = Math.max(bol(r, f.s), f.s - 1);
  w.pt = w.pt > pre.pt && f.e < r.length ? f.e + 1 : back;
};
function postOwnerFoldMotion(w: EdBuffer, pre: OrgState['pre']) {
  if (!w.folds?.length) return;
  let f = foldHiding(w, w.pt);
  if (!f && w.pt === w.rope.length && pre?.b === w && pre.pt < w.pt) {
    // EOF itself isn't hidden. Check whether the motion started inside the fold on the final newline.
    const last = w.folds[w.folds.length - 1];
    if (last.owner && last.e + 1 === w.pt && pre.pt > last.s) f = last;
  }
  if (!f) return;
  const name = E.lastCommand instanceof Sym ? E.lastCommand.name : '';
  if (!pre || pre.b !== w || pre.pt === w.pt || REVEALS.test(name)) { reveal(w, w.pt); return; }
  // Native outlines can step to EOF. For owner folds the following row must hold a real line.
  const r = w.rope, limit = f.owner ? r.length - 1 : r.length;
  w.pt = w.pt > pre.pt && f.e < limit ? f.e + 1 : Math.max(bol(r, f.s), f.s - 1);
}
D('org-fold-hidden-p', '&optional POS', '#t when POS (default point) is inside a fold.', ([p]: SchemeValue[]) => isHidden(cur(), L.absent(p) ? cur().pt : num(p) - 1));
D('org-folds', '&optional BUFFER', 'The folds of BUFFER as a list of (START . END) pairs.', ([bb]: SchemeValue[]) => listOf((Ed.toBuffer(bb === undefined ? false : bb).folds || []).map(f => new L.Pair(f.s + 1, f.e + 1))));

/* ---------- visibility cycling: TAB and S-TAB ---------- */
/* The owner's heading line and every line it hides operate on the exact supplied range, not the
   surrounding outline. Like a subtree close, closing it supersedes overlapping mode folds. */
function ownerFoldCommand(b: EdBuffer, defs: EdFold[], action: 'toggle' | 'open' | 'open-rec' | 'close') {
  const f = defs[foldSlot(defs, b.pt)];
  if (!f || (b.pt < f.s && eol(b.rope, b.pt) !== f.s)) return false;
  // Native children can have exactly the same bounds. Only a closed catalogue entry is ours.
  const closed = foldOnHeader(b, f.s) === f;
  if (action === 'open' || action === 'open-rec') {
    if (closed) replaceFoldRange(b, f.s, f.e);
    else {
      // An open target can span several headlines. Open the outline at point, not at the owner's
      // header; in plain text or above the first headline there is nothing left to open.
      const hs = isOutline(b) ? headlineBefore(b, b.pt) : null;
      if (hs !== null) {
        if (action === 'open') openFold(b, hs);
        else removeFolds(b, eol(b.rope, hs), subtreeEnd(b, hs));
      }
    }
  } else if (action === 'toggle' && closed) {
    replaceFoldRange(b, f.s, f.e);
  } else {
    if (!closed) replaceFoldRange(b, f.s, f.e, f);
    if (b.pt > f.s) b.pt = bol(b.rope, f.s);
  }
  return true;
}
L.magic('%owner-folds-present', () => !!cur()._ownerFolds, null, '#t when the buffer has owner-supplied fold targets.');
D('%toggle-owner-fold', '', 'Toggle the owner-supplied fold at point, returning #f when there is none.', () => {
  const b = cur(), owners = b._ownerFolds;
  return !!owners && ownerFoldCommand(b, owners, 'toggle');
});
function cycleLocal(b: EdBuffer, hs: number) {
  const r = b.rope, level = levelAt(b, hs), eoh = eol(r, hs), eos = subtreeEnd(b, hs, level), fe = foldEnd(b, eoh, eos);
  const last = E.lastCommand === intern('org-cycle') && b._cycle && (b._cycle as OrgCycle).hs === hs ? (b._cycle as OrgCycle).status : null;
  if (fe < 0) { b._cycle = null; Ed.message('EMPTY ENTRY'); return; }
  const kids = children(b, hs, level, eos);
  const whole = foldsOf(b) && b.folds!.find(f => f.s === eoh && f.e >= fe);
  if (whole && kids.length) {
    removeFolds(b, eoh, eos);
    for (const c of kids) foldRegion(b, eol(r, c), subtreeEnd(b, c));
    b._cycle = { hs, status: 'children' }; Ed.message('CHILDREN'); return;
  }
  if (whole || (last === 'children')) {
    removeFolds(b, eoh, eos);
    b._cycle = { hs, status: 'subtree' }; Ed.message(whole ? 'SUBTREE (NO CHILDREN)' : 'SUBTREE'); return;
  }
  removeFolds(b, eoh, eos); addFold(b, eoh, fe);
  b._cycle = { hs, status: 'folded' }; Ed.message('FOLDED');
}
/* Close all owner targets. Add the mode's usual overview or contents folds wherever they do not
   overlap an owner target. Both sources are in buffer order, so one pass suffices. */
function foldOwnerOutline(b: EdBuffer, owners: EdFold[], view: 'overview' | 'contents') {
  const r = b.rope, list: EdFold[] = [];
  let i = 0;
  for (let h = nextHeadline(b, 0); h >= 0; ) {
    const s = eol(r, h), end = view === 'overview' ? subtreeEnd(b, h) : entryEnd(b, h);
    const e = foldEnd(b, s, end);
    if (e > s) {
      while (i < owners.length && owners[i].e < s) list.push(owners[i++]);
      if (i === owners.length || e < owners[i].s) list.push({ s, e });
    }
    h = end >= r.length ? -1 : nextHeadline(b, end + 1);
  }
  while (i < owners.length) list.push(owners[i++]);
  setSortedOwnerFolds(b, list);
}
/* Fold every top-level subtree (overview), every entry's body (contents), or nothing (all). */
function overview(b: EdBuffer) {
  if (b._ownerFolds) return foldOwnerOutline(b, b._ownerFolds, 'overview');
  const r = b.rope, list: EdFold[] = [];
  let top = 0;
  for (let h = nextHeadline(b, 0); h >= 0; ) {
    const lv = levelAt(b, h);
    if (!top || lv < top) top = lv;
    const e = subtreeEnd(b, h, lv);
    const fe = foldEnd(b, eol(r, h), e); if (fe > 0) list.push({ s: eol(r, h), e: fe });
    h = e >= r.length ? -1 : nextHeadline(b, e + 1);
  }
  setFolds(b, list);
}
function contents(b: EdBuffer) {
  if (b._ownerFolds) return foldOwnerOutline(b, b._ownerFolds, 'contents');
  const r = b.rope, list: EdFold[] = [];
  for (let h = nextHeadline(b, 0); h >= 0; h = nextHeadline(b, eol(r, h) + 1)) { const s = eol(r, h), e = foldEnd(b, s, entryEnd(b, h)); if (e > s) list.push({ s, e }); }
  setFolds(b, list);
}
function showAll(b: EdBuffer) { setFolds(b, []); }
CMD('org-cycle', '', '', 'Toggle the owner fold at point, or cycle a headline: folded, children, subtree (TAB).', () => {
  const b = cur(), hs = bol(b.rope, b.pt);
  if (b._ownerFolds && ownerFoldCommand(b, b._ownerFolds, 'toggle')) return false;
  if (!isOutline(b)) return L.call('indent-for-tab-command', []);
  if (!levelAt(b, hs)) { if (foldHiding(b, b.pt)) reveal(b, b.pt); return false; }
  cycleLocal(b, hs); return false;
});
CMD('org-global-cycle', '', '', 'Cycle the visibility of the whole buffer: overview, contents, show all (S-TAB).', () => {
  const b = cur();
  const last = E.lastCommand === intern('org-global-cycle') ? b._gcycle : null;
  if (last === 'overview') { contents(b); b._gcycle = 'contents'; Ed.message('CONTENTS'); }
  else if (last === 'contents') { showAll(b); b._gcycle = 'all'; Ed.message('SHOW ALL'); }
  else { overview(b); b._gcycle = 'overview'; Ed.message('OVERVIEW'); }
  if (isHidden(b, b.pt)) { const f = foldHiding(b, b.pt); b.pt = bol(b.rope, f!.s); }
  return false;
});
CMD('org-show-all', '', '', 'Show every line of the buffer.', () => { showAll(cur()); return false; });
L.alias('outline-show-all', 'org-show-all');
CMD('org-overview', '', '', 'Close all owner folds and disjoint top-level subtrees.', () => { overview(cur()); const b = cur(); if (isHidden(b, b.pt)) b.pt = bol(b.rope, foldHiding(b, b.pt)!.s); return false; });
CMD('org-content', '', '', 'Close all owner folds and disjoint entry bodies.', () => { contents(cur()); const b = cur(); if (isHidden(b, b.pt)) b.pt = bol(b.rope, foldHiding(b, b.pt)!.s); return false; });
for (const n of ['org-cycle', 'org-global-cycle', 'org-show-all', 'org-overview', 'org-content']) L.put(intern(n), 'evil-repeat', intern('abort'));
/* Vim's fold keys over outline folding, as evil-fold-list does for outline and Org buffers: zc hides
   the subtree of the headline at or before point (hide-subtree), zo shows its children (show-entry and
   show-children), zO all of it (show-subtree), za toggles between the two (outline-toggle-children),
   zM/zm close owner folds and disjoint top-level subtrees, and zR/zr open everything. */
function foldHeadline(b: EdBuffer) {
  const hs = isOutline(b) ? headlineBefore(b, b.pt) : null;
  if (hs === null) signal('user-error', 'E490: No fold found');
  return hs!;
}
function closeFold(b: EdBuffer, hs: number) {
  const r = b.rope, eoh = eol(r, hs), eos = subtreeEnd(b, hs), fe = foldEnd(b, eoh, eos);
  if (fe < 0) signal('user-error', 'E490: No fold found');
  removeFolds(b, eoh, eos); addFold(b, eoh, fe);
  if (b.pt > eoh) b.pt = hs;
}
function openFold(b: EdBuffer, hs: number) {
  const r = b.rope, eoh = eol(r, hs), eos = subtreeEnd(b, hs);
  if (!(foldsOf(b) && b.folds!.some(f => f.s === eoh))) return;
  removeFolds(b, eoh, eos);
  for (const c of children(b, hs, 0, eos)) foldRegion(b, eol(r, c), subtreeEnd(b, c));
}
const foldClosed = (b: EdBuffer, hs: number) => !!(foldsOf(b) && b.folds!.some(f => f.s === eol(b.rope, hs)));
CMD('evil-close-fold', '', '', 'Close the owner fold at point or hide the current subtree (zc).', () => {
  const b = cur();
  if (b._ownerFolds && ownerFoldCommand(b, b._ownerFolds, 'close')) return false;
  closeFold(b, foldHeadline(b)); return false;
});
CMD('evil-open-fold', '', '', 'Open the owner fold at point or show the entry and its child headlines (zo).', () => {
  const b = cur();
  if (b._ownerFolds && ownerFoldCommand(b, b._ownerFolds, 'open')) return false;
  openFold(b, foldHeadline(b)); return false;
});
CMD('evil-open-fold-rec', '', '', 'Open the owner fold at point or show the whole subtree (zO).', () => {
  const b = cur();
  if (b._ownerFolds && ownerFoldCommand(b, b._ownerFolds, 'open-rec')) return false;
  const hs = foldHeadline(b); removeFolds(b, eol(b.rope, hs), subtreeEnd(b, hs)); return false;
});
CMD('evil-toggle-fold', '', '', 'Toggle the owner fold at point or show the children or hide the subtree of its headline (za).', () => {
  const b = cur();
  if (b._ownerFolds && ownerFoldCommand(b, b._ownerFolds, 'toggle')) return false;
  const hs = foldHeadline(b);
  if (foldClosed(b, hs)) openFold(b, hs); else closeFold(b, hs);
  return false;
});
CMD('evil-close-folds', '', '', 'Close owner folds and disjoint top-level subtrees (zM, zm).', () => L.call('org-overview', []));
CMD('evil-open-folds', '', '', 'Show every line (zR, zr).', () => L.call('org-show-all', []));
for (const n of ['evil-close-fold', 'evil-open-fold', 'evil-open-fold-rec', 'evil-toggle-fold', 'evil-close-folds', 'evil-open-folds']) L.put(intern(n), 'evil-repeat', intern('abort'));

/* ---------- the lexer: a class per character of the shown segment, org-modern style ---------- */
/* Class names: oh hidden (display none), ohs hidden star (blank), obN bullet star, olN headline text per
   level, ot/od todo and done keywords, ox done headline text, og tags, ots timestamp, osd planning keyword,
   obb oit ocd ovb oul ost emphasis, okw #+keyword line, oti title, obd block delimiter, osb/oqb block body,
   olk link, ocb/ocx checkbox, odr drawer, opr priority, ocm comment, oli list bullet, otb table, ohr rule. Then
   a source block's body in its grammar's classes (syntax.ts's faces) over its background: 'osb kw' and the rest. */
const ON = ['', 'oh', 'ohs', 'ob1', 'ob2', 'ob3', 'ob4', 'ob5', 'ol1', 'ol2', 'ol3', 'ol4', 'ol5', 'ot', 'od', 'ox', 'og', 'ots', 'osd',
  'obb', 'oit', 'ocd', 'ovb', 'oul', 'ost', 'okw', 'oti', 'obd', 'osb', 'oqb', 'olk', 'ocb', 'ocx', 'odr', 'opr', 'ocm', 'oli', 'otb', 'ohr',
  ...['kw', 'fn', 'st', 'dc', 'cm', 'co', 'nu', 'ty', 'bi', 'pr', 'pa'].map(n => 'osb ' + n)];
const OC: Record<string, number> = {}; ON.forEach((nm, i) => { if (nm) OC[nm] = i; });
const TS_RE = /[<[]\d{4}-\d{2}-\d{2}(?: [^\s>\]]{1,3}\.?)?(?: \d{1,2}:\d{2}(?:-\d{1,2}:\d{2})?)?(?: [+.]+\d+[hdwmy])?(?: -\d+[hdwmy])?[>\]]/g;
const EM: Record<string, string> = { '*': 'obb', '/': 'oit', '_': 'oul', '=': 'ocd', '~': 'ovb', '+': 'ost' };
const EM_MD: Record<string, string> = { '*': 'oit', '_': 'oit', '`': 'ocd' }, EM_MD2: Record<string, string> = { '*': 'obb', '_': 'obb', '~': 'ost' };
const PRE = /[\s\-('"{]/, POST = /[\s\-.,:!?;'")}\\[]/;
/* The block that holds position FROM: the nearest block delimiter before it (within 64K), or null; its kind and,
   in Org, the start of its #+begin_ line (-1 in Markdown). A delimiter may be indented, as lexLine accepts it; in
   Org a headline ends any block, so the search stops there. Markdown fences are counted, since the same ``` line
   opens and closes. */
function blockBefore(b: EdBuffer, from: number): { kind: string; at: number } | null {
  if (from === 0) return null;
  const r = b.rope, md = isMd(b), lim = Math.max(0, from - 65536), needle = md ? '```' : '#+';
  let fences = 0;
  /* The delimiter at I, when only blanks precede it on its line: its line start, else -1. */
  const lineOf = (i: number) => { const ls = bol(r, i); return /^[ \t]*$/.test(r.slice(ls, i)) ? ls : -1; };
  /* HL: the newline before the nearest Org headline above FROM (non-headline lines with stars skipped). */
  let p = from - 1, hl = md ? -1 : r.lastIndexOf('\n*', from - 2);
  for (;;) {
    const i = p >= lim ? r.lastIndexOf(needle, p) : -1;
    if (!md) {
      while (hl >= lim && hl >= i && !levelAt(b, hl + 1)) hl = hl > 0 ? r.lastIndexOf('\n*', hl - 1) : -1;
      if (hl >= lim && hl >= i) return null;
    }
    if (i < lim) break;
    const ls = lineOf(i);
    if (ls >= 0) {
      const line = r.slice(ls, Math.min(eol(r, ls), ls + 120));
      if (md) { if (/^\s*```/.test(line)) fences++; }
      else { const m = /^\s*#\+(begin|end)_(\w+)/i.exec(line); if (m) return m[1].toLowerCase() === 'begin' ? { kind: m[2].toLowerCase(), at: ls } : null; }
    }
    p = i - 1;
  }
  return md && fences % 2 ? { kind: 'src', at: -1 } : null;
}
/* Whether the Markdown front matter that opens the buffer is still open at FROM. */
function frontMatterAt(b: EdBuffer, from: number) {
  const r = b.rope;
  if (!/^---\r?\n/.test(r.slice(0, 5))) return false;
  for (let k = r.indexOf('\n---', 3); k >= 0 && k + 1 < from; k = r.indexOf('\n---', k + 1))
    if (/^---\r?$/.test(r.slice(k + 1, eol(r, k + 1)))) return false;
  return true;
}
/* Only owner folds carry delimiters across hidden text. Match just the state-changing prefixes,
   not whole lines; HIDDEN ends at the newline before the next visible line. */
let mdFoldMarker: RegExp | undefined, orgFoldMarker: RegExp | undefined;
function blockAcrossOwnerFold(hidden: string, block: string | null, md: boolean) {
  const marker = md
    ? (mdFoldMarker ??= /(?:^|\n)(?:(---)\r?(?=\n)|[^\S\n]*```)/g)
    : (orgFoldMarker ??= /(?:^|\n)(?:(---)\r?(?=\n)|(\*+[ \t])|[^\S\n]*#\+(?:begin_(\w+)|end_))/gi);
  for (let m; (m = marker.exec(hidden)); ) {
    if (m[1]) { if (block === 'frontmatter') block = null; } // standalone ---
    else if (m[2]) block = null; // Org headline
    else if (block !== 'frontmatter') {
      if (md) block = block ? null : 'src'; // fence
      else if (!m[3]) block = null; // #+end_
      else if (!block) block = m[3].toLowerCase(); // #+begin_NAME
    }
  }
  return block;
}
function lexOrgSeg(b: EdBuffer, from: number, to: number, seg: string) {
  const n = seg.length, cls = new Uint8Array(n), md = isMd(b), kw = todoKeywords(), F = foldsOf(b);
  const hideEm = truthy(L.get('org-hide-emphasis-markers'));
  const above = blockBefore(b, from);
  let block = above ? above.kind : null;
  if (md && frontMatterAt(b, from)) block = 'frontmatter';
  /* Org's source block open at the line being lexed (its language and where its body begins), and those whose
     end was met, highlighted with their grammars once the lines are lexed. */
  let src = !md && above && above.kind === 'src' ? srcBlock(b.rope.slice(above.at, eol(b.rope, above.at)), eol(b.rope, above.at) + 1) : null;
  const srcs: { lang: string; body: number; end: number }[] = [];
  const srcEnds = (at: number) => { if (src) srcs.push({ ...src, end: at }); src = null; };
  const fill = (a: number, z: number, c: number) => { for (let k = a; k < z; k++) cls[k] = c; };
  const st = md ? '#' : '*';
  /* Markup inside the text from A to Z (segment positions) over BASE: links, timestamps, emphasis. */
  const inline = (line: string, ls: number, a: number, z: number, base: number) => {
    if (z <= a) return;
    fill(a, z, base);
    const s = line.slice(a - ls, z - ls), off = a;
    let m;
    if (md) {
      const re = /\[([^\]\n]*)\]\(([^)\n]+)\)/g;
      while ((m = re.exec(s))) { const i = off + m.index; cls[i] = OC.oh; fill(i + 1, i + 1 + m[1].length, OC.olk); fill(i + 1 + m[1].length, i + m[0].length, OC.oh); }
    } else {
      const re = /\[\[([^\]\n]+)\](?:\[([^\]\n]*)\])?\]/g;
      while ((m = re.exec(s))) {
        const i = off + m.index;
        if (m[2] !== undefined) { const ds = i + 2 + m[1].length + 2; fill(i, ds, OC.oh); fill(ds, ds + m[2].length, OC.olk); fill(ds + m[2].length, i + m[0].length, OC.oh); }
        else { fill(i, i + 2, OC.oh); fill(i + 2, i + 2 + m[1].length, OC.olk); fill(i + 2 + m[1].length, i + m[0].length, OC.oh); }
      }
      const ang = /<(https?:\/\/[^>\n]+)>/g;
      while ((m = ang.exec(s))) { const i = off + m.index; if (cls[i] === base) fill(i, i + m[0].length, OC.olk); }
    }
    const url = /\bhttps?:\/\/[^\s<>\]]+/g;
    while ((m = url.exec(s))) { const i = off + m.index; if (cls[i] === base) fill(i, i + m[0].length, OC.olk); }
    TS_RE.lastIndex = 0;
    while ((m = TS_RE.exec(s))) { const i = off + m.index; if (cls[i] === base) fill(i, i + m[0].length, OC.ots); }
    const ck = /\[\d*\/\d*\]|\[\d{1,3}%\]/g;
    while ((m = ck.exec(s))) { const i = off + m.index; if (cls[i] === base) fill(i, i + m[0].length, OC.ocb); }
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      let style = md ? EM_MD[ch] : EM[ch], dbl = false;
      if (md && EM_MD2[ch] && s[i + 1] === ch) { style = EM_MD2[ch]; dbl = true; }
      if (!style || cls[off + i] !== base) continue;
      if (i > 0 && !PRE.test(s[i - 1])) continue;
      const w = dbl ? 2 : 1;
      if (i + w >= s.length || /\s/.test(s[i + w]) || (!dbl && s[i + w] === ch)) continue;
      let j = i + w, ok = false;
      for (; j < s.length; j++) {
        if (s[j] !== ch || (dbl && s[j + 1] !== ch)) continue;
        if (j > i + w && !/\s/.test(s[j - 1]) && (j + w >= s.length || POST.test(s[j + w]))) { ok = cls[off + j] === base; break; }
      }
      if (!ok) continue;
      const c = OC[style], mk = hideEm ? OC.oh : c;
      fill(off + i, off + i + w, mk); fill(off + i + w, off + j, c); fill(off + j, off + j + w, mk);
      i = j + w - 1;
    }
  };
  const headline = (line: string, ls: number, le: number, k: number) => {
    const level = k, lv = ((level - 1) % 5) + 1;
    fill(ls, ls + k - 1, OC.ohs); cls[ls + k - 1] = OC['ob' + lv];
    let i = k; while (line[i] === ' ' || line[i] === '\t') i++;
    let done = false;
    if (!md) for (const w of kw.all) if (line.startsWith(w, i) && (line[i + w.length] === ' ' || i + w.length === line.length)) { done = kw.done.includes(w); fill(ls + i, ls + i + w.length, done ? OC.od : OC.ot); i += w.length; while (line[i] === ' ') i++; break; }
    const pm = /^\[#[A-Z0-9]\]\s*/.exec(line.slice(i)); if (pm) { fill(ls + i, ls + i + pm[0].length - (pm[0].length - pm[0].trimEnd().length), OC.opr); i += pm[0].length; }
    let end = line.length;
    const tm = md ? null : /\s+(:[\w@#%:]+:)\s*$/.exec(line);
    if (tm && tm.index >= i) { fill(ls + tm.index + (tm[0].length - tm[0].trimStart().length), ls + tm.index + tm[0].trimEnd().length, OC.og); end = tm.index; }
    inline(line, ls, ls + i, ls + end, done ? OC.ox : OC['ol' + lv]);
  };
  const planning = (line: string, ls: number) => {
    let m; const re = /(SCHEDULED|DEADLINE|CLOSED):/g;
    while ((m = re.exec(line))) fill(ls + m.index, ls + m.index + m[0].length, OC.osd);
    TS_RE.lastIndex = 0;
    while ((m = TS_RE.exec(line))) fill(ls + m.index, ls + m.index + m[0].length, OC.ots);
  };
  const lexLine = (line: string, ls: number, le: number) => {
    let m;
    /* In Org a headline ends any block, closed or not. */
    if (block && !md && line[0] === st && /^\*+[ \t]/.test(line)) { block = null; srcEnds(from + ls); }
    if (block) {
      if (block === 'frontmatter') { fill(ls, le, OC.odr); if (from + ls > 0 && /^---\r?$/.test(line)) block = null; return; }
      if (md ? /^\s*```/.test(line) : /^\s*#\+end_/i.test(line)) { fill(ls, le, OC.obd); block = null; srcEnds(from + ls); return; }
      fill(ls, le, /^(src|example|export|comment|frontmatter)$/.test(block) ? OC.osb : OC.oqb); return;
    }
    if (line[0] === st) { let k = 1; while (line[k] === st) k++; if (line[k] === ' ' || line[k] === '\t') { headline(line, ls, le, k); return; } }
    if (md) {
      if (/^\s*```/.test(line)) { fill(ls, le, OC.obd); block = 'src'; return; }
      if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { fill(ls, le, OC.ohr); return; }
      if (/^\s*>/.test(line)) { fill(ls, le, OC.oqb); return; }
    } else {
      if ((m = /^\s*#\+begin_(\w+)/i.exec(line))) {
        fill(ls, le, OC.obd); block = m[1].toLowerCase();
        if (block === 'src') src = srcBlock(line, from + le + 1);
        return;
      }
      if (/^\s*#\+end_/i.test(line)) { fill(ls, le, OC.obd); return; }
      if ((m = /^\s*#\+(\w+):/.exec(line))) { fill(ls, le, OC.okw); if (/^title$/i.test(m[1])) { let k = m[0].length; while (line[k] === ' ') k++; fill(ls + k, le, OC.oti); } return; }
      if (/^\s*#(\s|$)/.test(line)) { fill(ls, le, OC.ocm); return; }
      if (/^\s*:[\w@#%-]+:(\s|$)/.test(line)) { fill(ls, le, OC.odr); return; }
      if (/^\s*(SCHEDULED|DEADLINE|CLOSED):/.test(line)) { planning(line, ls); return; }
      if (/^\s*\|/.test(line)) { fill(ls, le, OC.otb); return; }
      if (/^\s*-{5,}\s*$/.test(line)) { fill(ls, le, OC.ohr); return; }
    }
    if ((m = /^(\s*)([-+*]|\d+[.)])(\s+)/.exec(line)) && (m[1] || m[2] !== st)) {
      const bs = ls + m[1].length, be = bs + m[2].length;
      fill(bs, be, OC.oli);
      let k = m[0].length;
      const cb = /^\[([ xX-])\]/.exec(line.slice(k));
      if (cb) { fill(ls + k, ls + k + 3, cb[1] === ' ' ? OC.ocb : OC.ocx); k += 3; }
      inline(line, ls, ls + k, le, 0); return;
    }
    inline(line, ls, ls, le, 0);
  };
  if (b._ownerFolds && F) {
    let ls = 0;
    while (ls < n) {
      const f = Ed.foldAt(F, from + ls);
      if (f) {
        const next = f.e + 1 - from;
        if (f.owner && next < n) block = blockAcrossOwnerFold(seg.slice(ls, next), block, md);
        ls = next; continue;
      }
      let le = seg.indexOf('\n', ls); if (le < 0) le = n;
      lexLine(seg.slice(ls, le), ls, le);
      ls = le + 1;
    }
    return cls;
  }
  let ls = 0;
  while (ls < n) {
    if (F) { const f = Ed.foldAt(F, from + ls); if (f) { ls = f.e + 1 - from; continue; } }
    let le = seg.indexOf('\n', ls); if (le < 0) le = n;
    lexLine(seg.slice(ls, le), ls, le);
    ls = le + 1;
  }
  if (src) srcEnds(srcEnd(b.rope, (src as { body: number }).body, from + n));
  /* Each source block's shown body in its grammar's classes, over its background (osb). */
  const syn = Ed.syntax;
  for (const s of srcs) {
    const r = s.end >= 0 && syn ? syn.blockClasses(b, s.lang, s.body, s.end, from, to) : null;
    if (!r) continue;
    const to_ = r.names.map(nm => OC['osb ' + nm] ?? OC.osb), at = Math.max(from, s.body) - from;
    for (let i = 0; i < r.cls.length; i++) if (r.cls[i] && cls[at + i] === OC.osb) cls[at + i] = to_[r.cls[i]];
  }
  return cls;
}
/* The source block whose #+begin_src line is LINE and whose body begins at BODY: its language, the word after
   #+begin_src; null with none (Org draws such a block plain too). */
function srcBlock(line: string, body: number) {
  const m = /^\s*#\+begin_src[ \t]+([^\s]+)/i.exec(line);
  return m ? { lang: m[1], body } : null;
}
/* Where the body of the source block begun at BODY ends, looking from P on: the start of its #+end_ line, or of
   a headline (which ends any block), or the buffer's end; -1 past 64K characters of body (not highlighted). */
function srcEnd(r: EdText, body: number, p: number) {
  for (let ls = bol(r, Math.min(p, r.length)); ; ls = eol(r, ls) + 1) {
    if (ls >= r.length) return r.length;
    if (ls - body > 65536) return -1;
    const head = r.slice(ls, Math.min(eol(r, ls), ls + 200));
    if (/^\s*#\+end_/i.test(head) || /^\*+[ \t]/.test(head)) return ls;
  }
}
H.lexSeg = (b, from, to, seg) => {
  if (!isOutline(b)) return null;
  /* The classes also depend on the mode (Org or Markdown) and on org-hide-emphasis-markers. */
  const c = b._olx as OrgLex | undefined, kw = L.get('org-todo-keywords'), fv = b._foldVer || 0, mode = b.mode, he = truthy(L.get('org-hide-emphasis-markers'));
  if (c && c.ver === b.ver && c.from === from && c.to === to && c.fv === fv && c.kw === kw && c.mode === mode && c.he === he) return c;
  const cls = lexOrgSeg(b, from, to, seg as string);
  return b._olx = { ver: b.ver, from, to, fv, kw, mode, he, cls, names: ON };
};

/* ---------- headline editing: todo states, motions, levels, new headings ---------- */
const optNum = (x: SchemeValue, d: number) => L.absent(x) ? d : num(x);
function withBuffer<T>(b: EdBuffer, fn: () => T): T { const saved = E.current; E.current = b; try { return fn(); } finally { E.current = saved; } }
/* The desktop configuration saves a file-backed Org buffer after every state change. */
function autosave(b: EdBuffer) { if (b.file && b.modified && isOrg(b)) withBuffer(b, () => L.call('save-buffer', [])); }
function setTodo(b: EdBuffer, hs: number, kw: string | null) {
  const info = headingInfo(b, hs), r = b.rope;
  const a = hs + info.textStart;
  let z = a;
  if (info.todo) { z = a + info.todo.length; while (r.charAt(z) === ' ') z++; }
  const rep = kw ? kw + (z < info.le || !kw ? ' ' : ' ') : '';
  if (r.slice(a, z) === rep) return;
  Ed.replaceText(b, a, z, rep);
  if (!kw && b.pt > a && b.pt > eol(r, hs)) b.pt = eol(r, hs);
  /* As in Emacs the hook takes no arguments: it reads org-state and org-last-state, bound while it runs. */
  const oldState = L.get('org-state'), oldLast = L.get('org-last-state');
  L.set('org-state', kw || false); L.set('org-last-state', info.todo || false);
  try { L.runHook('org-after-todo-state-change-hook'); } catch (e) { Ed.reportError(e); }
  finally { L.set('org-state', oldState ?? false); L.set('org-last-state', oldLast ?? false); }
  autosave(b); indexDirty();
}
CMD('org-todo', 'P', '&optional ARG', 'Cycle the TODO state of the headline at point through org-todo-keywords. With C-u, pick the state from a list (as C-c C-t does).', async ([arg]: SchemeValue[]) => {
  const b = cur();
  if (!isOrg(b)) signal('user-error', 'Not in an Org buffer');
  if (truthy(arg)) return L.call('org-todo-select', [await pickTodo(b)]);
  const hs = headlineOrError(b), info = headingInfo(b, hs), kw = todoKeywords();
  const i = info.todo ? kw.all.indexOf(info.todo) : -1;
  setTodo(b, hs, i + 1 < kw.all.length ? kw.all[i + 1] : null);
  return false;
});
async function pickTodo(b: EdBuffer) {
  const kw = todoKeywords(), hs = headlineOrError(b), info = headingInfo(b, hs);
  return Ed.readMini('TODO state: ', '', () => [...kw.all, 'none'], { kind: 'org-todo', require: true, def: info.todo || 'none', annotate: k => kw.done.includes(k) ? 'done' : k === 'none' ? 'no keyword' : 'todo' });
}
CMD('org-todo-select', async () => [await pickTodo(cur())], 'STATE', 'Set the TODO state of the headline at point to STATE, chosen in the minibuffer (C-c C-t).', ([state]: SchemeValue[]) => {
  const b = cur(); setTodo(b, headlineOrError(b), state === 'none' || state === '' ? null : str(state)); return false;
});
D('org-get-todo-state', '', 'The TODO keyword of the headline at point, or #f.', () => { const b = cur(), hs = headlineBefore(b, b.pt); return hs === null ? false : headingInfo(b, hs).todo || false; });
D('org-get-heading', '', 'The title of the headline at point, or #f.', () => { const b = cur(), hs = headlineBefore(b, b.pt); return hs === null ? false : headingInfo(b, hs).title; });
D('org-at-heading-p', '', '#t when point is on a headline.', () => { const b = cur(); return !!levelAt(b, bol(b.rope, b.pt)); });
D('org-back-to-heading', '', 'Move point to the headline of the current entry.', () => { const b = cur(); b.pt = headlineOrError(b); return b.pt + 1; });
D('org-outline-level', '', 'Level of the headline at point, or 0.', () => { const b = cur(); return levelAt(b, bol(b.rope, b.pt)); });

/* Motions over headlines. Folded headlines are skipped. */
function visibleHeadlineAfter(b: EdBuffer, p: number) { let h = nextHeadline(b, p); while (h >= 0 && isHidden(b, h)) h = nextHeadline(b, eol(b.rope, h) + 1); return h; }
function visibleHeadlineBefore(b: EdBuffer, p: number) { let h = prevHeadline(b, p); while (h >= 0 && isHidden(b, h)) h = prevHeadline(b, h); return h; }
CMD('org-next-visible-heading', '<c>', '&optional COUNT', 'Move to the next headline (gj).', ([n]: SchemeValue[]) => {
  const b = cur(), r = b.rope; let p = b.pt, moved = false;
  for (let i = 0; i < optNum(n, 1); i++) { const h = visibleHeadlineAfter(b, eol(r, p) + 1); if (h < 0) break; p = h; moved = true; }
  if (!moved) signal('user-error', 'No following headline');
  b.pt = p; return false;
});
CMD('org-previous-visible-heading', '<c>', '&optional COUNT', 'Move to the previous headline, or to this entry’s headline from its body (gk).', ([n]: SchemeValue[]) => {
  const b = cur(), r = b.rope; let p = b.pt, moved = false;
  for (let i = 0; i < optNum(n, 1); i++) { const ls = bol(r, p); const h = visibleHeadlineBefore(b, ls + (levelAt(b, ls) ? 0 : 1)); if (h < 0) break; p = h; moved = true; }
  if (!moved) signal('user-error', 'No previous headline');
  b.pt = p; return false;
});
CMD('outline-up-heading', '<c>', '&optional COUNT', 'Move to the parent headline (gh).', ([n]: SchemeValue[]) => {
  const b = cur();
  let hs = headlineOrError(b);
  for (let i = 0; i < optNum(n, 1); i++) {
    const level = levelAt(b, hs);
    let h = prevHeadline(b, hs);
    while (h >= 0 && levelAt(b, h) >= level) h = prevHeadline(b, h);
    if (h < 0) { if (hs === b.pt || i > 0) break; signal('user-error', 'Already at top level of the outline'); }
    hs = h;
  }
  b.pt = hs; return false;
});
L.alias('org-up-heading', 'outline-up-heading');
function sameLevel(b: EdBuffer, hs: number, dir: number) {
  const level = levelAt(b, hs), r = b.rope;
  for (let h = dir > 0 ? nextHeadline(b, eol(r, hs) + 1) : prevHeadline(b, hs); h >= 0; h = dir > 0 ? nextHeadline(b, eol(r, h) + 1) : prevHeadline(b, h)) {
    const lv = levelAt(b, h);
    if (lv < level) return -1;
    if (lv === level) return h;
  }
  return -1;
}
CMD('org-forward-heading-same-level', '<c>', '&optional COUNT', 'Move to the next headline of the same level (gl).', ([n]: SchemeValue[]) => {
  const b = cur(); let hs = headlineOrError(b);
  for (let i = 0; i < optNum(n, 1); i++) { const h = sameLevel(b, hs, 1); if (h < 0) break; hs = h; }
  b.pt = hs; return false;
});
CMD('org-backward-heading-same-level', '<c>', '&optional COUNT', 'Move to the previous headline of the same level.', ([n]: SchemeValue[]) => {
  const b = cur(); let hs = headlineOrError(b);
  for (let i = 0; i < optNum(n, 1); i++) { const h = sameLevel(b, hs, -1); if (h < 0) break; hs = h; }
  b.pt = hs; return false;
});
for (const n of ['org-next-visible-heading', 'org-previous-visible-heading', 'outline-up-heading', 'org-forward-heading-same-level', 'org-backward-heading-same-level'])
  L.put(intern(n), 'evil-repeat', intern('abort'));

/* Levels: add or remove a star on the headline at HS, and on its subtree when SUBTREE. */
function changeLevel(b: EdBuffer, hs: number, delta: number, subtree: boolean) {
  const r = b.rope, level = levelAt(b, hs), st = starOf(b);
  if (!level) signal('user-error', 'Not at a headline');
  if (level + delta < 1) signal('user-error', 'Cannot promote to level 0');
  const eos = subtree ? subtreeEnd(b, hs, level) : eol(r, hs);
  const heads = [hs];
  if (subtree) for (let h = nextHeadline(b, eol(r, hs) + 1); h >= 0 && h <= eos; h = nextHeadline(b, eol(r, h) + 1)) heads.push(h);
  const pt = b.pt, ln = lineNoB(b, pt), col = pt - bol(r, pt), onHead = heads.includes(bol(r, pt));
  keepingFolds(b, hs, eos, () => {
    for (let i = heads.length - 1; i >= 0; i--) {
      const h = heads[i];
      if (delta > 0) { b.pt = h; Ed.insertText(b, st); } else Ed.deleteText(b, h, h + 1);
    }
  });
  const ls = lineStartB(b, ln);
  b.pt = Math.max(ls, Math.min(eol(b.rope, ls), ls + col + (onHead ? delta : 0)));
}
CMD('org-promote-subtree', '', '', 'Promote the headline at point and its subtree by one level (M-h, M-<left>); << promotes the headline alone.', () => { const b = cur(); changeLevel(b, headlineOrError(b), -1, true); return false; });
CMD('org-demote-subtree', '', '', 'Demote the headline at point and its subtree by one level (M-l, M-<right>); >> demotes the headline alone.', () => { const b = cur(); changeLevel(b, headlineOrError(b), 1, true); return false; });
CMD('org-promote', '', '', 'Promote the headline at point by one level, leaving its subtree alone.', () => { const b = cur(); changeLevel(b, headlineOrError(b), -1, false); return false; });
CMD('org-demote', '', '', 'Demote the headline at point by one level, leaving its subtree alone.', () => { const b = cur(); changeLevel(b, headlineOrError(b), 1, false); return false; });
L.alias('org-do-promote', 'org-promote'); L.alias('org-do-demote', 'org-demote');
/* evil-org's > and <: on headlines they change levels, COUNT times, elsewhere they shift the lines as
   evil-shift-right and evil-shift-left do (which take the count too). */
function orgShift(beg: number, end: number, type: SchemeValue, count: SchemeValue, delta: number) {
  const b = cur(), r = b.rope, s = beg - 1, e = end - 1;
  const heads: number[] = [];
  if (isOutline(b)) for (let ls = bol(r, s); ls < Math.max(e, s + 1); ls = eol(r, ls) + 1) { if (levelAt(b, ls)) heads.push(ls); if (eol(r, ls) >= r.length) break; }
  if (!heads.length) return L.call(delta > 0 ? 'evil-shift-right' : 'evil-shift-left', [beg, end, type, count === undefined ? false : count]);
  const pt = b.pt, times = Math.max(1, Number(count) || 1);
  for (let i = heads.length - 1; i >= 0; i--) for (let k = 0; k < times; k++) changeLevel(b, heads[i], delta, false);
  b.pt = Math.min(pt, b.rope.length);
  return false;
}
CMD('evil-org->', '<R><c>', 'BEG END TYPE &optional COUNT', 'Demote the headlines in the range, or indent its lines (>).', ([s, e, t, c]: SchemeValue[]) => orgShift(s as number, e as number, t, c, 1));
CMD('evil-org-<', '<R><c>', 'BEG END TYPE &optional COUNT', 'Promote the headlines in the range, or dedent its lines (<).', ([s, e, t, c]: SchemeValue[]) => orgShift(s as number, e as number, t, c, -1));
for (const n of ['evil-org->', 'evil-org-<']) L.put(intern(n), 'evil-operator', true);
/* Move a subtree past its next or previous sibling. The pieces are swapped with their newlines: the
   last subtree of the text carries the final newline, which stays at the end. The folds inside both
   pieces move with them. */
function moveSubtree(b: EdBuffer, dir: number) {
  const hs = headlineOrError(b), r = b.rope, level = levelAt(b, hs), eos = subtreeEnd(b, hs, level), pt = b.pt;
  let s1: number, e1: number, s2: number, e2: number;
  if (dir > 0) {
    const ns = eos + 1;
    if (ns >= r.length || levelAt(b, ns) !== level) signal('user-error', 'Cannot move past superior level or buffer limit');
    s1 = hs; e1 = eos; s2 = ns; e2 = subtreeEnd(b, ns, level);
  } else {
    let h = prevHeadline(b, hs);
    while (h >= 0 && levelAt(b, h) > level) h = prevHeadline(b, h);
    if (h < 0 || levelAt(b, h) < level) signal('user-error', 'Cannot move past superior level or buffer limit');
    s1 = h; e1 = hs - 1; s2 = hs; e2 = eos;
  }
  /* First piece S1..E1 (up to its newline at E1), second S2..E2; the result is second, newline, first. */
  const A = r.slice(s1, e1), tail = e2 === r.length && r.charAt(e2 - 1) === '\n' ? '\n' : '', B = r.slice(s2, e2 - tail.length);
  const owners = b._ownerFolds;
  const F = owners ? subtreeEditFolds(b, owners) : foldsOf(b), moved: EdFold[] = [];
  if (F) for (const f of F) {
    if (f.s >= s2 && f.e <= e2) moved.push({ s: f.s - s2 + s1, e: Math.min(f.e - s2, B.length) + s1 });
    else if (f.s >= s1 && f.e <= e1) moved.push({ s: f.s - s1 + s1 + B.length + 1, e: f.e - s1 + s1 + B.length + 1 });
  }
  Ed.replaceText(b, s1, e2, B + '\n' + A + tail);
  for (const f of moved) addFold(b, f.s, f.e);
  b.pt = dir > 0 ? s1 + B.length + 1 + (pt - hs) : s1 + (pt - hs);
}
CMD('org-move-subtree-down', '', '', 'Move the subtree at point past the next one of its level (M-j).', () => { moveSubtree(cur(), 1); return false; });
CMD('org-move-subtree-up', '', '', 'Move the subtree at point before the previous one of its level (M-k).', () => { moveSubtree(cur(), -1); return false; });

/* M-RET: a new headline or list item. From Normal state, evil-org first goes to the end of the line and ends in Insert state. */
CMD('org-meta-return', '', '', 'Insert a new headline or list item after this one, or split the line at point (M-RET).', () => {
  const b = cur(), r = b.rope, st = EC.stateOf(b), star = starOf(b);
  const fromNormal = st === 'normal' || st === 'motion' || st === 'visual';
  if (fromNormal) { if (st === 'visual') EC.setState(b, 'normal'); b.pt = eol(r, b.pt); }
  const ls = bol(r, b.pt), le = eol(r, ls), line = r.slice(ls, le), level = levelAt(b, ls);
  let m;
  if (level) {
    const stars = star.repeat(level) + ' ';
    if (b.pt === ls) { Ed.replaceText(b, ls, ls, stars + '\n'); b.pt = ls + stars.length; }
    else if (b.pt < le) { const rest = r.slice(b.pt, le); Ed.replaceText(b, b.pt, le, '\n' + stars + rest); b.pt = b.pt + 1 + stars.length; }
    else {
      /* After the entry's last line: before the newline that ends it, so the last entry of a buffer that ends in a
         newline gets no blank line before its new headline. */
      let e = entryEnd(b, ls); if (e === r.length && r.charAt(e - 1) === '\n') e--;
      Ed.replaceText(b, e, e, '\n' + stars); b.pt = e + 1 + stars.length;
    }
  } else if ((m = /^(\s*)([-+*]|\d+[.)])(\s+)(\[[ xX-]\]\s+)?/.exec(line)) && (m[1] || m[2] !== star)) {
    const bullet = /^\d/.test(m[2]) ? String(parseInt(m[2], 10) + 1) + m[2].slice(-1) : m[2];
    const head = m[1] + bullet + ' ' + (m[4] ? '[ ] ' : '');
    /* Ed.replaceText moves point past text inserted at point: place it from P, where it was before. */
    const p = b.pt;
    Ed.replaceText(b, p, le, '\n' + head + r.slice(p, le)); b.pt = p + 1 + head.length;
  } else {
    const hs = headlineBefore(b, ls), stars = star.repeat(hs === null ? 1 : levelAt(b, hs)) + ' ';
    const p = b.pt;
    Ed.replaceText(b, p, le, '\n' + stars + r.slice(p, le)); b.pt = p + 1 + stars.length;
  }
  if (fromNormal) EC.enterInsert(b, 1, false);
  return false;
});
CMD('org-insert-heading', '', '', 'Insert a new headline after the current entry.', () => L.call('org-meta-return', []));
CMD('org-insert-todo-heading', '', '', 'Insert a new TODO headline after the current entry (M-S-RET).', () => {
  const b = cur(); L.call('org-meta-return', []);
  const ls = bol(b.rope, b.pt); if (levelAt(b, ls)) { const kw = todoKeywords().todo[0] || 'TODO'; Ed.insertText(b, kw + ' '); }
  return false;
});

/* Checkboxes: - [ ] item, with the parent's [n/m] or [n%] cookie kept up to date. */
const ITEM_RE = /^(\s*)([-+*]|\d+[.)])(\s+)(\[([ xX-])\]\s*)?/;
function itemAt(b: EdBuffer, ls: number) { const r = b.rope, le = eol(r, ls), m = ITEM_RE.exec(r.slice(ls, le)); return m && (m[1] || m[2] !== starOf(b)) ? { ls, le, indent: m[1].length, bullet: m[2], box: m[5], boxPos: m[4] ? ls + m[1].length + m[2].length + m[3].length : -1, headLen: m[0].length } : null; }
function updateCookie(b: EdBuffer, ls: number) {
  const r = b.rope, it = itemAt(b, ls);
  const indent = it ? it.indent : 0;
  /* The parent: the nearest item above with less indentation, else the headline of the entry. */
  let p = ls, parent: { ls: number; head: true } | { ls: number; head: false; indent: number } | null = null;
  while (p > 0) {
    p = bol(r, p - 1);
    if (levelAt(b, p)) { parent = { ls: p, head: true }; break; }
    const pit = itemAt(b, p);
    if (pit && pit.indent < indent) { parent = { ls: p, head: false, indent: pit.indent }; break; }
    if (!pit && r.slice(p, eol(r, p)).trim() === '') break;
  }
  if (!parent) return;
  const ple = eol(r, parent.ls), pline = r.slice(parent.ls, ple);
  const cm = /\[(\d*)\/(\d*)\]|\[(\d*)%\]/.exec(pline);
  if (!cm) return;
  const end = parent.head ? entryEnd(b, parent.ls) : r.length;
  let total = 0, done = 0, childIndent = -1;
  for (let q = ple + 1; q < end; q = eol(r, q) + 1) {
    if (levelAt(b, q) || (!parent.head && r.slice(q, eol(r, q)).trim() === '')) break;
    const ci = itemAt(b, q);
    if (!ci) { if (eol(r, q) >= r.length) break; continue; }
    if (!parent.head && ci.indent <= parent.indent) break;
    if (childIndent < 0) childIndent = ci.indent;
    if (ci.indent === childIndent && ci.box) { total++; if (ci.box !== ' ') done++; }
    if (eol(r, q) >= r.length) break;
  }
  const rep = cm[3] !== undefined ? `[${total ? Math.round(done * 100 / total) : 0}%]` : `[${done}/${total}]`;
  if (rep !== cm[0]) Ed.replaceText(b, parent.ls + cm.index, parent.ls + cm.index + cm[0].length, rep);
}
function toggleCheckbox(b: EdBuffer, ls: number, add: boolean) {
  const it = itemAt(b, ls);
  if (!it) return false;
  if (it.box === undefined) { if (!add) return false; Ed.replaceText(b, ls + it.headLen, ls + it.headLen, '[ ] '); }
  else Ed.replaceText(b, it.boxPos, it.boxPos + 3, it.box === ' ' ? '[X]' : '[ ]');
  updateCookie(b, ls);
  return true;
}
CMD('org-toggle-checkbox', '', '', 'Toggle the checkbox of the item at point, adding one when the item has none (C-c C-x C-b).', () => {
  const b = cur(), r = b.rope;
  if (EC.stateOf(b) === 'visual' && b.mark !== null) {
    const [s, e] = EC.visualRange(b, true);
    for (let ls = bol(r, s); ls < e; ls = eol(b.rope, ls) + 1) { toggleCheckbox(b, ls, true); if (eol(b.rope, ls) >= b.rope.length) break; }
    return false;
  }
  if (!toggleCheckbox(b, bol(r, b.pt), true)) signal('user-error', 'Not at a list item');
  return false;
});
/* Point is on a source block (its #+begin_src or #+end_src line, a line between them, or a #+name:, #+header:
   or #+RESULTS: line): C-c C-c runs the block (babel.scm, hypernotes H1). */
function atSrcBlock(b: EdBuffer, ls: number) {
  const r = b.rope, line = (s: number) => r.slice(s, eol(r, s));
  if (/^[ \t]*#\+(begin_src|end_src|name:|header:|results(\[[^\]\n]*\])?:)/i.test(line(ls))) return true;
  for (let s = ls, n = 0; s > 0 && n < 10000; n++) {
    s = bol(r, s - 1);
    const t = line(s);
    if (/^[ \t]*#\+end_src\b/i.test(t)) return false;
    if (/^[ \t]*#\+begin_src\b/i.test(t)) return true;
  }
  return false;
}
CMD('org-ctrl-c-ctrl-c', '', '', 'Do what the context asks: run the source block at point, toggle a checkbox, set the tags of a headline (C-c C-c).', () => {
  const b = cur(), ls = bol(b.rope, b.pt);
  if (atSrcBlock(b, ls) && L.get('babel-execute-src-block') !== undefined) return L.call('call-interactively', [intern('babel-execute-src-block')]);
  if (itemAt(b, ls) && itemAt(b, ls)!.box !== undefined) { toggleCheckbox(b, ls, false); return false; }
  if (levelAt(b, ls)) return L.call('org-set-tags-command', []);
  signal('user-error', 'C-c C-c can do nothing useful here');
});

/* Links. */
function linkAt(b: EdBuffer, p: number) {
  const r = b.rope, ls = bol(r, p), le = eol(r, p), line = r.slice(ls, le);
  const res: [RegExp, (m: RegExpExecArray) => { target: string; desc?: string }][] = isMd(b) ? [[/\[([^\]\n]*)\]\(([^)\n]+)\)/g, m => ({ target: m[2], desc: m[1] })]]
    : [[/\[\[([^\]\n]+)\](?:\[([^\]\n]*)\])?\]/g, m => ({ target: m[1], desc: m[2] })], [/<(https?:\/\/[^>\n]+)>/g, m => ({ target: m[1] })]];
  res.push([/\bhttps?:\/\/[^\s<>\]]+/g, m => ({ target: m[0] })]);
  for (const [re, mk] of res) { let m; re.lastIndex = 0; while ((m = re.exec(line))) { const s = ls + m.index, e = s + m[0].length; if (p >= s && p < e) return { s, e, ...mk(m) }; } }
  return null;
}
async function openLink(target: string) {
  let m;
  target = target.trim();
  if ((m = /^brain:(.+)$/.exec(target))) { await Brain.open(m[1].trim()); return; }
  if ((m = /^id:(.+)$/.exec(target))) {
    const id = m[1].trim();
    await ensureIndex();
    const file = fileOfId(id);
    if (served()) {
      /* The notes are edwind's. An id in one of its buffers that is open here is followed at once. Any other
         is brain's to find, also when a file of this machine holds it: that file may be a copy of a note, and
         a note is edwind's file. The file here is followed only when brain has no such note, or cannot be
         asked, and the echo area says which. */
      const held = file ? sharedOf(file) : null;
      if (held) { Ed.setWindowBuffer(held); gotoId(held, id); return; }
      try { await Brain.open('org-id:' + id); return; }
      catch (e) { if (!file) throw e; Ed.message(`${Ed.errorText(e)}: following the id in ${Ed.fileLabel(file)}`); }
    }
    if (!file && Ed.host.runProgram && L.get('brain-program') !== false) {
      await Brain.open('org-id:' + id); return;
    }
    if (!file) signal('user-error', `Cannot find entry with ID "${id}"`);
    const b = await Ed.visit(file!);
    if (b instanceof Ed.Buffer) gotoId(b, id);
    return;
  }
  if (/^https?:\/\//.test(target)) { const why = Ed.openUrl(target); Ed.message(why || `Opened ${target}`); return; }
  if ((m = /^file:(.+)$/.exec(target)) || (m = /^(.+\.(?:org|md|txt|scm))(::.*)?$/.exec(target))) {
    let name = m[1], search: string | null = null;
    const k = name.indexOf('::'); if (k >= 0) { search = name.slice(k + 2); name = name.slice(0, k); }
    if (m[2]) search = m[2].slice(2);
    if (cur().brainNote && !/^(?:\/|~\/)/.test(name)) signal('user-error', 'A brain note has no directory for relative file links');
    const remote = H.remoteFiles, file = cur().file;
    const path = remote?.isPath(name) ? name : remote?.isPath(file) && !/^(?:\/|~\/)/.test(name)
      ? remote.parent(file).replace(/\/$/, '') + '/' + name
      : name.replace(/^\.?\//, '');
    const b = await L.call('find-file', [path]);
    if (search && b instanceof Ed.Buffer) {
      const r = b.rope;
      if (/^\*/.test(search)) { const want = search.slice(1).trim(); for (let h = nextHeadline(b, 0); h >= 0; h = nextHeadline(b, eol(r, h) + 1)) if (headingInfo(b, h).title === want) { b.pt = h; reveal(b, h); break; } }
      else if (/^\d+$/.test(search)) b.pt = lineStartB(b, +search);
      else { const i = r.indexOf(search); if (i >= 0) { b.pt = i; reveal(b, i); } }
    }
    return;
  }
  /* A title, with roam: before it or bare, is the note brain has under that title or alias. */
  if ((m = /^roam:(.+)$/.exec(target))) { const ref = await Brain.noteTitled(m[1].trim()); if (!ref) signal('user-error', `No note titled "${m[1].trim()}"`); await Brain.open(ref!); return; }
  if (Ed.Store.get(target) !== null) { L.call('find-file', [target]); return; }
  const ref = await Brain.noteTitled(target);
  if (ref) { await Brain.open(ref); return; }
  signal('user-error', `No link found: ${target}`);
}
CMD('org-open-at-point', '', '', 'Open the link at point: id: and brain: links open the node, file: links the file, https links a new tab (C-c C-o).', async () => {
  const b = cur(), lk = linkAt(b, b.pt);
  if (!lk) signal('user-error', 'No link found');
  await openLink(lk!.target); return false;
});
CMD('org-insert-link', async () => {
  const b = cur();
  let sel: { s: number; e: number; text: string } | null = null;
  if (EC.stateOf(b) === 'visual' && b.mark !== null) { const [s, e] = EC.visualRange(b, true); sel = { s, e, text: b.rope.slice(s, e) }; }
  const hist = ORG.linkHistory || (ORG.linkHistory = []);
  const link = await Ed.readMini('Link: ', '', () => [...hist, ...Ed.Store.list().map(f => 'file:' + f)], { kind: 'org-link', history: hist });
  const desc = await Ed.readMini('Description: ', sel ? sel.text : '', null, { kind: 'org-link-desc' });
  return [link, desc, sel ? sel.s + 1 : false, sel ? sel.e + 1 : false];
}, 'LINK DESCRIPTION &optional BEG END', 'Insert a link, [[LINK][DESCRIPTION]], replacing the text from BEG to END when given (C-c C-l).', ([link, desc, s, e]: SchemeValue[]) => {
  const b = cur(), md = isMd(b);
  const text = md ? `[${desc || link}](${link})` : desc ? `[[${link}][${desc}]]` : `[[${link}]]`;
  if (typeof s === 'number') { Ed.replaceText(b, s - 1, (e as number) - 1, text); b.pt = s - 1 + text.length; }
  else Ed.insertText(b, text);
  return false;
});

/* Planning lines: SCHEDULED: and DEADLINE: on the line after the headline. */
function planningLine(b: EdBuffer, hs: number) {
  const r = b.rope, ns = eol(r, hs) + 1;
  if (ns >= r.length) return null;
  const ne = eol(r, ns), line = r.slice(ns, ne);
  return /^\s*(SCHEDULED|DEADLINE|CLOSED):/.test(line) ? { s: ns, e: ne, line } : null;
}
function setPlanning(b: EdBuffer, hs: number, kind: string, tsText: string | null) {
  const r = b.rope, le = eol(r, hs), pl = planningLine(b, hs);
  keepingFolds(b, hs, subtreeEnd(b, hs), () => {
    if (pl) {
      const re = new RegExp('\\s*' + kind + ':\\s*[<[][^>\\]\\n]*[>\\]]');
      let line = pl.line;
      if (re.test(line)) line = tsText ? line.replace(re, m => (m.match(/^\s*/)![0]) + kind + ': ' + tsText) : line.replace(re, '');
      else if (tsText) line = line.trimEnd() + ' ' + kind + ': ' + tsText;
      if (line.trim() === '') Ed.replaceText(b, pl.s, Math.min(r.length, pl.e + 1), '');
      else if (line !== pl.line) Ed.replaceText(b, pl.s, pl.e, line);
    } else if (tsText) Ed.replaceText(b, le, le, '\n' + kind + ': ' + tsText);
  });
  autosave(b); indexDirty();
}
async function planningCommand(kind: string, prompt: string) {
  const b = cur(), hs = headlineOrError(b);
  if (E.prefixArg !== null && E.prefixArg !== undefined && E.prefixArg !== false) { setPlanning(b, hs, kind, null); Ed.message(`${kind} removed`); return false; }
  const d = await readDate(prompt, '');
  const text = stamp(d.date, true, !!d.time);
  setPlanning(b, hs, kind, text);
  Ed.message(`${kind}: ${text}`); return false;
}
CMD('org-schedule', '', '', 'Schedule the entry at point on a date read in the minibuffer, today by default; with C-u remove it (C-c C-s).', () => planningCommand('SCHEDULED', 'Schedule to (default today): '));
CMD('org-deadline', '', '', 'Set the deadline of the entry at point, today by default; with C-u remove it (C-c C-d).', () => planningCommand('DEADLINE', 'Deadline (default today): '));
CMD('org-time-stamp', '', '', 'Insert an active timestamp for a date read in the minibuffer, today by default (C-c .).', async () => {
  const d = await readDate('Date (default today): ', ''); Ed.insertText(cur(), stamp(d.date, true, !!d.time)); return false;
});
CMD('org-time-stamp-inactive', '', '', 'Insert an inactive timestamp [...] for a date read in the minibuffer (C-c !).', async () => {
  const d = await readDate('Date (default today): ', ''); Ed.insertText(cur(), stamp(d.date, false, !!d.time)); return false;
});

/* Tags. */
function tagsInBuffer(b: EdBuffer) {
  const out = new Set<string>(), re = /^\*+\s.*?\s(:[\w@#%:]+:)\s*$/gm; let m;
  const t = b.text;
  while ((m = re.exec(t))) for (const x of m[1].split(':')) if (x) out.add(x);
  if (ORG.ix) for (const f of ORG.ix.files.values()) for (const x of f.tags) out.add(x);
  return [...out].sort();
}
function setTags(b: EdBuffer, hs: number, tags: SchemeValue) {
  const info = headingInfo(b, hs), r = b.rope;
  const list = String(tags).split(/[\s:]+/).filter(Boolean);
  const tagStr = list.length ? ':' + list.join(':') + ':' : '';
  let rep = '';
  if (tagStr) {
    const col = Number(L.get('org-tags-column')) || -77, titleCol = Ed.column(r, info.titleEnd);
    const want = col < 0 ? -col - tagStr.length : col;
    rep = ' '.repeat(Math.max(1, want - titleCol)) + tagStr;
  }
  if (r.slice(info.titleEnd, info.le) !== rep) Ed.replaceText(b, info.titleEnd, info.le, rep);
  if (b.pt > eol(b.rope, hs)) b.pt = Math.min(b.pt, eol(b.rope, hs));
  autosave(b); indexDirty();
}
CMD('org-set-tags-command', async () => {
  const b = cur(), hs = headlineOrError(b), info = headingInfo(b, hs);
  return [await Ed.readMini('Tags: ', info.tags, () => tagsInBuffer(b), { kind: 'org-tags' })];
}, 'TAGS', 'Set the tags of the headline at point, given as :a:b: or a b (C-c C-q).', ([tags]: SchemeValue[]) => { const b = cur(); setTags(b, headlineOrError(b), tags); return false; });
D('org-get-tags', '', 'The tags of the headline at point as a list of strings.', () => { const b = cur(), hs = headlineBefore(b, b.pt); return hs === null ? NIL : listOf(headingInfo(b, hs).tagList); });

/* ---------- the index: the ids and headline tags of every Org and Markdown file ----------
   orgParseFile is pure: its source is shipped to the worker pool (EdPool.define), so it uses nothing
   from the page. ITEM is {file, text} or {file, buf} (a buffer mirror for ctx.buffer). */
function orgParseFile(item: OrgParseItem, ctx?: { buffer?: (id: string | number) => unknown } | null): OrgParsed {
  const file = item.file, text = item.text != null ? item.text : (ctx && ctx.buffer ? ctx.buffer(item.buf!) as string : '');
  const md = /\.(md|markdown)$/i.test(file), star = md ? '#' : '*';
  const ids: string[] = [], tags = new Set<string>();
  let inFront = false, lineNo = 0, i = 0;
  const n = text.length;
  while (i <= n) {
    let j = text.indexOf('\n', i); if (j < 0) j = n;
    const line = text.slice(i, j); lineNo++;
    let m;
    if (lineNo === 1 && md && /^---\s*$/.test(line)) inFront = true;
    else if (inFront) {
      if (/^---\s*$/.test(line)) inFront = false;
      else if ((m = /^id:\s*(\S+)/.exec(line))) ids.push(m[1]);
    }
    else if (line[0] === star && /^[*#]+[ \t]/.test(line)) {
      if ((m = /\s(:[\w@#%:]+:)\s*$/.exec(line))) for (const t of m[1].split(':')) if (t) tags.add(t);
    }
    else if ((m = /^\s*:ID:\s+(\S+)/.exec(line))) ids.push(m[1]);
    if (j >= n) break;
    i = j + 1;
  }
  return { file, ids, tags: [...tags] };
}
if (globalThis.EdPool && EdPool.define) { try { EdPool.define('org-parse', orgParseFile, []); ORG.poolJob = true; } catch (e) { ORG.poolJob = false; } }
function indexDirty() { if (ORG.ix) ORG.ix.dirty = true; }
/* Every Org and Markdown file in the store, plus the open outline buffers (their text wins over the store). */
function indexSources() {
  const out = new Map<string, { file: string; b?: EdBuffer }>();
  for (const f of Ed.Store.list()) if (/\.(org|md|markdown)$/i.test(f)) out.set(f, { file: f });
  for (const b of E.buffers) if (isOutline(b) && (b.file || /\.(org|md)$/i.test(b.name))) out.set(b.file || b.name, { file: b.file || b.name, b });
  return [...out.values()];
}
function refreshIndex() {
  const ix: OrgIndex = ORG.ix || (ORG.ix = { files: new Map(), dirty: true, built: 0 });
  if (ix.promise) return ix.promise;
  const items: OrgParseItem[] = [], keep = new Map<string, OrgFileIx>(), bufs: EdBuffer[] = [];
  const pool = !!(globalThis.EdPool && EdPool.run as unknown && EdPool.map as unknown && ORG.poolJob);
  for (const src of indexSources()) {
    const old = ix.files.get(src.file);
    if (src.b) {
      if (old && old.bufId === src.b.id && old.ver === src.b.ver) { keep.set(src.file, old); continue; }
      items.push(pool ? { file: src.file, buf: src.b.id } : { file: src.file, text: src.b.text });
      bufs.push(src.b); items[items.length - 1].meta = { bufId: src.b.id, ver: src.b.ver };
    } else {
      const text = Ed.Store.get(src.file) ?? '';
      if (old && old.src === text) { keep.set(src.file, old); continue; }
      items.push({ file: src.file, text }); items[items.length - 1].meta = { src: text };
    }
  }
  const run = async () => {
    let results: OrgFileIx[] | null = null;
    const plain = items.map(({ file, text, buf }) => ({ file, text, buf }));
    if (items.length && pool) { try { results = await EdPool.map<OrgFileIx>('org-parse', plain, { buffers: bufs }); if (!Array.isArray(results) || results.length !== items.length) results = null; } catch (e) { results = null; } }
    if (!results) { const ctx = { buffer: (id: string | number) => { const b = E.buffers.find(x => x.id === id); return b ? b.text : ''; } }; results = plain.map(it => orgParseFile(it, ctx)); }
    results.forEach((res, i) => { Object.assign(res, items[i].meta); keep.set(items[i].file, res); });
    ix.files = keep; ix.dirty = false; ix.built = Date.now();
    buildIds(ix);
  };
  ix.promise = run().finally(() => { ix.promise = null; });
  return ix.promise;
}
/* The index before a command uses it: refreshIndex keeps the files that did not change, so this is cheap. */
async function ensureIndex() { await refreshIndex(); return ORG.ix; }
function scheduleRefresh() {
  indexDirty();
  clearTimeout(ORG.refreshTimer);
  ORG.refreshTimer = setTimeout(() => { refreshIndex().then(() => Ed.render(), () => {}); }, 300);
}
/* Every :ID: of every indexed file with the file that holds it, as org-id-locations: an id: link to one of
   them is followed without asking anyone. */
function buildIds(ix: OrgIndex) {
  const ids = new Map<string, string>();
  for (const f of ix.files.values()) for (const id of f.ids) ids.set(id, f.file);
  ix.ids = ids;
}
const fileOfId = (id: string) => (ORG.ix && ORG.ix.ids && ORG.ix.ids.get(id)) || null;
/* The open buffer of edwind's that the index read FILE from; null when it read a file of this machine, or a
   buffer of its own. */
function sharedOf(file: string) {
  const f = ORG.ix && ORG.ix.files.get(file), b = f && f.bufId !== undefined ? E.buffers.find(x => x.id === f.bufId) : null;
  return b && b.shared ? b : null;
}
/* Point of B on the entry whose :ID: is ID, unfolded: its headline, or the top of the file for the file's own
   drawer, for the id: of a Markdown file's front matter and for an id the text does not hold. */
function gotoId(b: EdBuffer, id: string | null) {
  let hs: number | null = null;
  /* The line is the entry's own only in its property drawer: one quoted in a block names nothing. */
  const re = id ? new RegExp('^[ \\t]*:ID:[ \\t]+' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[ \\t]*$', 'gm') : null, text = b.text;
  for (let m; hs === null && re && (m = re.exec(text));) { const h = headlineBefore(b, m.index); if (h !== null && entryId(b, h) === id) hs = h; }
  b.pt = hs ?? 0;
  if (hs !== null) { while (reveal(b, hs)) { /* every fold over it */ } E.recenter = 'center'; }
}
/* The id: of the front matter of a Markdown buffer, or null. */
function frontMatterId(b: EdBuffer) {
  const head = b.rope.slice(0, 4000);
  if (!/^---\r?\n/.test(head)) return null;
  const end = head.indexOf('\n---', 3), m = /^id:\s*(\S+)/m.exec(end < 0 ? head : head.slice(0, end + 1));
  return m ? m[1] : null;
}
/* The Org id of the note that holds point in B: that of the nearest headline at or above point that has an
   :ID:, else the file's (its drawer above the first headline, or its front matter in Markdown); null with none. */
function idAtPoint(b: EdBuffer): string | null {
  if (!isOutline(b)) return null;
  const r = b.rope;
  for (let hs = headlineBefore(b, b.pt); hs !== null; hs = levelAt(b, hs) > 1 ? parentOf(b, hs) : null) { const id = entryId(b, hs); if (id) return id; }
  if (isMd(b)) return frontMatterId(b);
  const found = propertyIdIn(b, 0, r.length);
  return found ? found.id : null;
}
function parentOf(b: EdBuffer, hs: number) { const level = levelAt(b, hs); let h = prevHeadline(b, hs); while (h >= 0 && levelAt(b, h) >= level) h = prevHeadline(b, h); return h < 0 ? null : h; }

/* ---------- new notes and dailies, from templates ---------- */
const slugOf = (t: string) => t.normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^\p{L}\p{N}]+/gu, '_').replace(/^_+|_+$/g, '').toLowerCase();
/* The directory variable NAME as a prefix: empty for the notes root, else ending in a slash. */
const dirOf = (name: string) => { const d = String(L.get(name) || ''); return d && d.replace(/\/?$/, '/'); };
function noteTemplates(varName: string) {
  return arr(L.get(varName) ?? NIL).map(t => {
    const a = arr(t); if (a.length < 4) return null;
    /* The target is the :target property, or the fifth element. */
    let target: SchemeValue = null;
    for (let i = 4; i < a.length; i++) if (a[i] instanceof Sym && (a[i] as SchemeSym).name === ':target') { target = a[i + 1]; break; }
    if (target === null && a.length > 4 && !(a[4] instanceof Sym)) target = a[4];
    const tg = target ? arr(target).map(x => sval(x)) : [];
    return { key: String(a[0]), desc: String(a[1]), type: sval(a[2]), template: String(a[3]), file: tg[1] || '', head: tg[2] || '' };
  }).filter(Boolean) as OrgNoteTemplate[];
}
/* Replace %U %<...> and the ${...} fields of a note template. */
function fillTemplate(s: string, fields: Record<string, string>, now: Date) {
  return s.replace(/\$\{(\w+)\}/g, (m, k) => fields[k] ?? '').replace(/%<([^>]+)>/g, (m, f) => strftime(f, now))
    .replace(/%U/g, stamp(now, false, true)).replace(/%u/g, stamp(now, false, false)).replace(/%T/g, stamp(now, true, true)).replace(/%t/g, stamp(now, true, false));
}
/* Whether the notes are edwind's files: a served frame, or the desktop program attached to an edwind. */
const served = () => !!(Ed.sync && Ed.sync.started);
/* Visit the file REL of the notes root. Where the notes are edwind's, a file no buffer holds yet opens as a
   replica and the answer is a promise of it. */
const visitNote = (rel: string) => Ed.visit(served() ? Ed.servedName(rel) : rel);
/* Make the file REL of the notes root holding TEXT; false when it is there already. Where the notes are edwind's
   the file is made through it (its buffer opened, filled when empty, and saved), so it is on disk, where the
   projector reads it, before anything links to it: the store of a served browser is memory edwind never sees.
   Elsewhere the store is the files. */
async function makeFile(rel: string, text: string) {
  if (!served()) {
    if (Ed.Store.get(rel) !== null || E.buffers.some(x => x.file === rel)) return false;
    Ed.Store.set(rel, text); indexDirty();
    return true;
  }
  if (Ed.sync.state !== 'online') signal('user-error', 'Not connected to edwind');
  const b = await Ed.sync.open(rel, { create: true }).catch(e => signal('file-error', `Cannot make ${rel}: ${e && e.message ? e.message : e}`) as never);
  if (!b || b.rope.length) return false;
  Ed.replaceText(b, 0, 0, text);
  const r = await Ed.sync.save(b);
  if (r.error) signal('file-error', `Cannot save ${rel}: ${r.error.report}`);
  return true;
}
/* Make a note titled TITLE from one of note-capture-templates (one key picks it when there are several) and
   answer its id, its file and where the template's %? was. The file is made, not shown. */
async function createNote(title: string) {
  const ts = noteTemplates('note-capture-templates');
  if (!ts.length) signal('user-error', 'No note-capture-templates');
  const k = ts.length === 1 ? ts[0].key : await keyOf('Capture template: ' + ts.map(t => `[${t.key}] ${t.desc}`).join('  ') + ' ', ts.map(t => t.key));
  const tpl = ts.find(t => t.key === k)!, now = ORG.now(), id = uuid(), fields = { title, slug: slugOf(title), id };
  const file = dirOf('note-directory') + fillTemplate(tpl.file, fields, now), head = fillTemplate(tpl.head, fields, now);
  let body = fillTemplate(tpl.template, fields, now);
  const at = body.indexOf('%?'); body = body.replace('%?', '');
  const pre = /\.md$/i.test(file) ? '' : `:PROPERTIES:\n:ID: ${id}\n:END:\n`;
  if (!await makeFile(file, pre + head + body)) signal('user-error', `${file} is already there`);
  return { id, file, cursor: pre.length + head.length + (at < 0 ? body.length : at) };
}
function dailiesTemplate() { const ts = noteTemplates('dailies-capture-templates'); return ts[0] || { template: '* %<%H:%M> %?', file: '%<%Y-%m-%d>.org', head: '#+title: %<%Y-%m-%d>\n' }; }
/* Visit the daily note of day D, made from the dailies template when it is new, with point where its %? was. */
async function gotoDaily(d: Date) {
  const tpl = dailiesTemplate(), file = dirOf('dailies-directory') + fillTemplate(tpl.file, {}, d);
  const now = ORG.now(), when = new Date(d.getFullYear(), d.getMonth(), d.getDate(), now.getHours(), now.getMinutes());
  const pre = `:PROPERTIES:\n:ID: ${uuid()}\n:END:\n`, head = fillTemplate(tpl.head, {}, when);
  let body = fillTemplate(tpl.template, {}, when);
  const at = body.indexOf('%?'); body = body.replace('%?', '');
  const made = await makeFile(file, pre + head + body + (body.endsWith('\n') ? '' : '\n'));
  const b = await visitNote(file);
  if (made && b instanceof Ed.Buffer) b.pt = Math.min(pre.length + head.length + (at < 0 ? body.length : at), b.rope.length);
  return b;
}
CMD('dailies-goto-today', '', '', 'Visit today’s daily note, making it from the dailies template when it is new (SPC n r d t).', async () => { await gotoDaily(ORG.now()); return false; });
CMD('dailies-goto-date', async () => [ymd((await readDate('Daily for date (default today): ', '')).date)], 'DATE', 'Visit the daily note of DATE, making it when it is new (SPC n r d d).', async ([d]: SchemeValue[]) => { await gotoDaily(fromYmd(str(d)) || ORG.now()); return false; });
/* :ID: properties. */
function propertyIdIn(b: EdBuffer, from: number, to: number) {
  const r = b.rope;
  if (from >= r.length || !/^\s*:PROPERTIES:\s*$/.test(r.slice(from, eol(r, from)))) return null;
  for (let q = eol(r, from) + 1; q < to; q = eol(r, q) + 1) {
    const line = r.slice(q, eol(r, q)), m = /^\s*:ID:\s+(\S+)/.exec(line);
    if (m) return { id: m[1] };
    if (/^\s*:END:\s*$/.test(line)) return { id: null, insertAt: q };
    if (eol(r, q) >= r.length) break;
  }
  return null;
}
/* The :ID: in the property drawer of the entry at HS, which is under its headline and planning line; null with none. */
function entryId(b: EdBuffer, hs: number) {
  const pl = planningLine(b, hs), found = propertyIdIn(b, (pl ? pl.e : eol(b.rope, hs)) + 1, entryEnd(b, hs));
  return found ? found.id : null;
}
function ensureHeadlineId(b: EdBuffer, hs: number) {
  const r = b.rope, pl = planningLine(b, hs), anchor = pl ? pl.e : eol(r, hs);
  const found = propertyIdIn(b, anchor + 1, entryEnd(b, hs));
  if (found && found.id) return found.id;
  const id = uuid();
  keepingFolds(b, hs, subtreeEnd(b, hs), () => {
    if (found) Ed.replaceText(b, found.insertAt!, found.insertAt!, `:ID: ${id}\n`);
    else Ed.replaceText(b, anchor, anchor, `\n:PROPERTIES:\n:ID: ${id}\n:END:`);
  });
  return id;
}
function ensureFileId(b: EdBuffer) {
  if (isMd(b)) {
    const had = frontMatterId(b);
    if (had) return had;
    const id = uuid(), front = /^---\r?\n/.test(b.rope.slice(0, 5)), pos = front ? b.rope.indexOf('\n') + 1 : 0, ins = front ? `id: ${id}\n` : `---\nid: ${id}\n---\n`, pt = b.pt;
    Ed.replaceText(b, pos, pos, ins); b.pt = pt >= pos ? pt + ins.length : pt;
    return id;
  }
  const found = propertyIdIn(b, 0, b.rope.length);
  if (found && found.id) return found.id;
  const id = uuid();
  if (found) Ed.replaceText(b, found.insertAt!, found.insertAt!, `:ID: ${id}\n`);
  else Ed.replaceText(b, 0, 0, `:PROPERTIES:\n:ID: ${id}\n:END:\n`);
  return id;
}
CMD('org-id-get-create', '', '', 'Give the entry at point (or the file, above the first headline) an :ID: property, and return it (SPC m I).', () => {
  const b = cur(), hs = headlineBefore(b, b.pt);
  const id = hs === null ? ensureFileId(b) : ensureHeadlineId(b, hs);
  indexDirty(); Ed.message(id); return id;
});
D('org-id-get', '', 'The :ID: of the entry at point, or #f.', () => {
  const b = cur(), hs = headlineBefore(b, b.pt);
  const f = hs === null ? propertyIdIn(b, 0, b.rope.length) : propertyIdIn(b, (planningLine(b, hs) ? planningLine(b, hs)!.e : eol(b.rope, hs)) + 1, entryEnd(b, hs));
  return f && f.id ? f.id : false;
});

for (const n of ['dailies-goto-today', 'dailies-goto-date', 'org-id-get-create']) L.put(intern(n), 'evil-repeat', intern('abort'));

/* ---------- saving: after-save-hook, and the indexes follow the files ---------- */
for (const name of ['save-buffer', 'write-file']) {
  const f = L.toFn(intern(name));
  const g: SchemeProcedure = CMD(name, f.interactive as string, f.params as string, f.doc as string, (args: SchemeValue[]) => {
    const b = cur(), r = f(args);
    const finish = () => {
      const prev = E.current; E.current = b;
      try { L.runHook('after-save-hook'); } catch (e) { Ed.reportError(e); } finally { E.current = prev; }
      if (isOutline(b) || /\.(org|md)$/i.test(b.file || '')) scheduleRefresh();
    };
    if (r instanceof Promise) return r.then(value => { finish(); return value; });
    finish(); return r;
  });
  if (f.props) g.props = new Map(f.props);
}

/* ---------- the look: org-modern through CSS classes ---------- */
const CSS = `
.text .oh { display: none; }
.text .cur.oh { display: inline; }
.text .ohs { color: transparent; }
.text .ob1, .text .ob2, .text .ob3, .text .ob4, .text .ob5 { color: transparent; position: relative; }
.text .ob1::after, .text .ob2::after, .text .ob3::after, .text .ob4::after, .text .ob5::after { position: absolute; left: 0; top: 0; color: var(--org-star, var(--kw)); }
.text .ob1::after { content: "◉"; } .text .ob2::after { content: "○"; } .text .ob3::after { content: "◈"; } .text .ob4::after { content: "◇"; } .text .ob5::after { content: "✳"; }
.text .cur.ob1::after, .text .cur.ob2::after, .text .cur.ob3::after, .text .cur.ob4::after, .text .cur.ob5::after { content: none; }
.text .ol1 { color: var(--org-l1, var(--kw)); font-weight: 700; }
.text .ol2 { color: var(--org-l2, var(--fn)); font-weight: 700; }
.text .ol3 { color: var(--org-l3, var(--st)); font-weight: 600; }
.text .ol4 { color: var(--org-l4, var(--dc)); font-weight: 600; }
.text .ol5 { color: var(--org-l5, var(--rb3)); font-weight: 600; }
.text .ox { color: var(--dim); }
.text .ot { color: var(--org-todo, var(--rb1)); font-weight: 700; box-shadow: inset 0 0 0 1px currentColor; border-radius: 3px; }
.text .od { color: var(--dim); font-weight: 600; text-decoration: line-through; box-shadow: inset 0 0 0 1px currentColor; border-radius: 3px; }
.text .og { color: var(--dim); background: var(--org-tag-bg, rgb(127 127 127 / 0.12)); border-radius: 3px; }
.text .ots { color: var(--co); background: var(--org-tag-bg, rgb(127 127 127 / 0.12)); border-radius: 3px; }
.text .osd { color: var(--dim); font-weight: 600; }
.text .obb { font-weight: 700; }
.text .oit { font-style: italic; }
.text .oul { text-decoration: underline; }
.text .ost { text-decoration: line-through; color: var(--dim); }
.text .ocd, .text .ovb { color: var(--st); background: var(--org-code-bg, rgb(127 127 127 / 0.12)); border-radius: 3px; }
.text .okw { color: var(--dim); }
.text .oti { color: var(--fg); font-weight: 700; }
.text .obd { color: var(--dim); }
.text .osb { background: var(--org-block-bg, rgb(127 127 127 / 0.08)); box-shadow: inset 2px 0 0 var(--rule); }
.text .oqb { font-style: italic; color: var(--dim); background: var(--org-block-bg, rgb(127 127 127 / 0.08)); box-shadow: inset 2px 0 0 var(--rule); }
.text .olk { color: var(--st); text-decoration: underline; }
.text .ocb { color: var(--co); font-weight: 600; }
.text .ocx { color: var(--dim); }
.text .odr { color: var(--dim); }
.text .opr { color: var(--rb1); font-weight: 700; }
.text .ocm { color: var(--cm); font-style: italic; }
.text .oli { color: var(--kw); font-weight: 700; }
.text .otb { color: var(--co); }
.text .ohr { color: var(--rule); }
.text .oe { color: var(--dim); }
`;
Ed.host.page.addStyle('org-css', CSS);

globalThis.Org = { ORG, parseFile: orgParseFile, refreshIndex, ensureIndex, index: () => ORG.ix, ON, OC, lexSeg: H.lexSeg, parseDate, stamp, strftime, slugOf, todoKeywords,
  headlineBefore, nextHeadline, prevHeadline, subtreeEnd, entryEnd, children, headingInfo, levelAt, foldsOf, addFold, removeFolds, reveal, isHidden, uuid,
  linkAt, openLink, idAtPoint, gotoId, createNote, visitNote, readDate, keyOf,
  /* The class name of each character of the segment FROM..TO of B, for tests. */
  classesOf(b: EdBuffer, from: number, to: number) { const seg = b.rope.slice(from, to); const r = H.lexSeg!(b, from, to, seg) as OrgLex | null; return r ? Array.from(r.cls, c => ON[c]) : null; } };
/* the keyword sets of org-todo-keywords */
interface OrgKeywords { src: SchemeValue; all: string[]; todo: string[]; done: string[]; keys: Record<string, string> }
/* what the outline functions read: a buffer, or a stand-in over a file's text */
interface OrgOutline { rope: Rope; mode: string; ver?: number; _fences?: unknown }
interface OrgFences { ver: number | undefined; list: number[] }
interface OrgCycle { hs: number; status: 'children' | 'subtree' | 'folded' }
/* what hooks.lexSeg gives back, cached as b._olx */
interface OrgLex { ver: number; from: number; to: number; fv: number; kw: SchemeValue; mode: string; he: boolean; cls: Uint8Array; names: string[] }
interface OrgState {
  now: () => Date;
  dateHistory?: string[];
  linkHistory?: string[];
  pre?: { b: EdBuffer; pt: number } | null;
  poolJob?: boolean;
  ix?: OrgIndex;
  refreshTimer?: number;
}
/* the index: orgParseFile's record of a file, every :ID: in it and the tags of its headlines */
interface OrgParsed { file: string; ids: string[]; tags: string[] }
/* an indexed file: the parse, and what it was parsed from */
interface OrgFileIx extends OrgParsed { bufId?: number | string; ver?: number; src?: string }
interface OrgParseItem {
  file: string; text?: string; buf?: number | string;
  meta?: { bufId?: number | string; ver?: number; src?: string };
}
interface OrgIndex {
  files: Map<string, OrgFileIx>;
  dirty: boolean;
  built: number;
  promise?: Promise<void> | null;
  /* every :ID: and the file that holds it */
  ids?: Map<string, string>;
}
interface OrgNoteTemplate { key: string; desc: string; type: string; template: string; file: string; head: string }
})();
