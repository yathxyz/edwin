/* The rest of the daily desktop stack: savehist, save-place, recentf and prescient persistence,
   calc, yasnippet, the Modus theme commands, project inventory and search,
   the which-key delay, Evil state cursors and snipe highlights.
   Loads before evil-ex.ts (boot evaluates init.scm, which uses define-snippet and the
   variables below), so hooks that evil-ex.ts sets are wrapped once the page has loaded. */
(function () {
'use strict';
/* a token of a calc expression */
type StackCalcTok = { n?: number; id?: string; op?: string };
type StackSnippet = { template: string; doc: string };
type StackSavehist = { kinds?: Record<string, unknown>; mini?: unknown; ex?: unknown; search?: unknown; kills?: unknown };
const L = globalThis.L, Ed = globalThis.Ed, E = Ed.E, H = Ed.hooks, EC = globalThis.EvilCore;
const { intern, signal, truthy, listOf, arr, NIL, Sym } = L;
const { D, CMD } = L;
const cur = () => E.current;
const str = (x: SchemeValue): string => { if (typeof x !== 'string') signal('wrong-type-argument', 'expected a string, got', x); return x as string; };
const nameOf = (x: SchemeValue) => x instanceof Sym ? x.name : str(x);
const host = Ed.host, page = host.page;
const whenLoaded = (f: () => void) => host.whenLoaded(f);

/* ---------- small persistent tables beside the files (the host's storage, in memory when it is unavailable) ---------- */
const mem = new Map<string, unknown>();
const Meta = {
  get(k: string, dflt: unknown): unknown { try { const v = host.storage.get('edwin:' + k); if (v !== null) return JSON.parse(v); } catch (e) { /* fall through */ } return mem.has(k) ? mem.get(k) : dflt; },
  set(k: string, v: unknown) { mem.set(k, v); try { host.storage.set('edwin:' + k, JSON.stringify(v)); } catch (e) { /* in memory only */ } },
};
/* A write that waits MS and runs once for a burst of calls. flush() runs a pending one now: the
   page flushes them all when it is hidden or closed, as Emacs saves from kill-emacs-hook. */
const pending = new Set<() => void>();
const later = (f: () => void, ms: number) => {
  let h: number | null = null;
  const run = () => { if (h) { clearTimeout(h); h = null; } pending.delete(run); f(); };
  const call = () => { if (h) return; pending.add(run); h = setTimeout(run, ms); };
  call.flush = () => { if (h) run(); };
  return call;
};
/* The tables are read when this file loads, and read again by Ed.reloadPersistent() on a host whose storage
   was not there yet when the core loaded (the desktop shell's startup snapshot, DT1). A reader replaces what
   it reads into, so reading twice changes nothing. */
const readers: (() => void)[] = [];
const persistent = (f: () => void) => { readers.push(f); f(); };
Ed.reloadPersistent = () => { for (const f of readers) { try { f(); } catch (e) { console.error(e); } } };
const flushAll = () => { for (const run of [...pending]) { try { run(); } catch (e) { console.error(e); } } };
host.onSuspend(flushAll);
const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

L.defvar('savehist-mode', true, 'Non-#f keeps the minibuffer histories (M-x, files, buffers, ex, search) across reloads.');
L.defvar('save-place-mode', true, 'Non-#f puts point back where it was the last time a file was visited.');
L.defvar('save-place-ignore-files-regexp', '(^|/)(COMMIT_EDITMSG|MERGE_MSG|TAG_EDITMSG|EDIT_DESCRIPTION|git-rebase-todo|addp-hunk-edit\\.diff|svn-commit\\.tmp)$', 'Files whose place is not restored or kept (a regexp on the file name): the messages git and others hand to $EDITOR start at the top, as in Emacs and Vim.');
L.defvar('save-place-limit', 600, 'How many files save-place remembers; the least recently visited go first.');
L.defvar('savehist-additional-variables', listOf([intern('kill-ring'), intern('search-ring')]), 'What savehist keeps besides the minibuffer histories: kill-ring (the last 40 kills) and search-ring.');
L.defvar('recentf-mode', true, 'Non-#f orders find-file and consult-recent-file by last visit.');
L.defvar('recentf-max-saved-items', 300, 'How many recently visited files are remembered.');
L.defvar('prescient-persist-mode', true, 'Non-#f keeps the prescient frequency table (M-x, buffers, files) across reloads.');
L.defvar('which-key-idle-delay', 1.0, 'Seconds a prefix key waits before its bindings are listed in the echo area.');
L.defvar('evil-want-C-u-delete', true, 'Non-#f: C-u in Insert state deletes back to the indentation; #f: C-u is the prefix argument (init.scm binds it).');
L.defvar('evil-undo-system', intern('undo-redo'), "Edwin's undo tree: u undoes, C-r redoes along the preferred branch.");
L.defvar('evil-respect-visual-line-mode', true, 'Non-#f: j and k move by screen lines in buffers where visual-line-mode is on (init.scm binds the -visual-line motions).');
L.defvar('evil-snipe-scope', intern('visible'), 's and S (and f, F, t, T under evil-snipe-override-mode) look in the visible part of the buffer (the only scope Edwin searches).');
L.defvar('evil-snipe-repeat-scope', intern('whole-visible'), '; and , repeat a snipe over the visible part of the buffer; whole-visible also highlights every visible match.');

/* ---------- savehist: minibuffer histories survive a reload ---------- */
function extra(name: string) { try { return arr(L.get('savehist-additional-variables')).some(x => x instanceof Sym && x.name === name); } catch (e) { return false; } }
{
  const strings = (a: unknown): string[] => (Array.isArray(a) ? a.filter(s => typeof s === 'string') : []);
  const fill = (a: string[], v: unknown) => { a.length = 0; a.push(...strings(v)); };
  persistent(() => {
    const saved = Meta.get('savehist', null) as StackSavehist | null;
    if (!saved || typeof saved !== 'object') return;
    for (const [k, v] of Object.entries(saved.kinds || {})) fill(Ed.historyFor(k), v);
    fill(E.history, saved.mini);
    if (E.exHistory) fill(E.exHistory, saved.ex);
    if (E.searchHistory && extra('search-ring')) fill(E.searchHistory, saved.search);
    if (extra('kill-ring') && !E.killRing.length) E.killRing.push(...strings(saved.kills));
  });
  const write = () => {
    if (!truthy(L.get('savehist-mode'))) return;
    const kinds: Record<string, string[]> = {};
    for (const [k, v] of Ed.histories) if (v.length) kinds[k] = v.slice(0, 100);
    Meta.set('savehist', { kinds, mini: E.history.slice(0, 100), ex: (E.exHistory || []).slice(0, 100),
      search: extra('search-ring') ? (E.searchHistory || []).slice(0, 100) : [], kills: extra('kill-ring') ? strings(E.killRing.slice(0, 40)) : [] });
  };
  const save = later(write, 500);
  const prev = H.miniExit;
  H.miniExit = m => { if (prev) prev(m); save(); };
  /* The kill ring changes without the minibuffer: it is written when the page (or the process) goes away. */
  host.onSuspend(write);
}

/* ---------- prescient-persist-mode: the frequency table behind M-x, buffers and files ---------- */
{
  const key = 'edwin:prescient', storage = host.storage;
  const decode = (text: string | null): EdPrescientState => {
    if (text) {
      try {
        const saved = JSON.parse(text) as EdPrescientState | null;
        if (saved?.kinds && typeof saved.kinds === 'object' && !Array.isArray(saved.kinds)) {
          /* Prototype-free tables, so __proto__ is a candidate like any other. */
          const kinds = Object.setPrototypeOf(saved.kinds, null);
          for (const kind in kinds) {
            const table = kinds[kind];
            if (table && typeof table === 'object' && !Array.isArray(table)) Object.setPrototypeOf(table, null);
            else delete kinds[kind];
          }
          return { tick: Number(saved.tick) || 0, kinds };
        }
      } catch (e) { /* Missing or unreadable history starts empty. */ }
    }
    return { tick: 0, kinds: Object.create(null) };
  };
  persistent(() => {
    const saved = decode(storage.get(key));
    Ed.prescient.kinds = saved.kinds; Ed.prescient.tick = saved.tick;
  });
  const write = (update: (value: string | null) => string) => {
    try {
      if (storage.update) {
        const committed = storage.update(key, update);
        if (committed) void committed.catch(e => console.error(e));
      } else storage.set(key, update(storage.get(key))); // The in-process Node host is synchronous.
    } catch (e) { console.error(e); }
  };
  let choices: [string, string][] = [];
  const flush = later(() => {
    if (!choices.length) return;
    const batch = choices; choices = [];
    if (!truthy(L.get('prescient-persist-mode'))) return;
    write(text => {
      const saved = decode(text);
      for (const [kind, candidate] of batch) Ed.prescient.bump(saved, kind, candidate);
      return JSON.stringify(saved);
    });
  }, 500);
  Ed.prescient.save = (kind, candidate) => { choices.push([kind, candidate]); flush(); };
  D('prescient-forget!', '', 'Empty the prescient frequency table.', () => {
    choices.length = 0;
    Ed.prescient.kinds = Object.create(null); Ed.prescient.tick = 0;
    write(() => 'null');
    return false;
  });
}

/* ---------- save-place and recentf ---------- */
/* File -> point, the least recently visited first (a file moves to the end when visited). */
/* With a file system (host.files) the keys are absolute paths, and a file is offered by its label (relative
   to the working directory, or under ~), which visit resolves again. */
const places: Record<string, number> = Object.create(null);
let recent: string[] = [];
persistent(() => {
  for (const k of Object.keys(places)) delete places[k];
  Object.assign(places, Meta.get('places', {}));
  recent = ((Meta.get('recentf', []) as unknown[] | null) || []).filter(s => typeof s === 'string');
});
const fsys = (): Partial<EdHostFiles> | null => host.files || null;
const label = (f: string) => (fsys() && fsys()!.label ? fsys()!.label!(f) : f);
function placeOf(name: string, pt: number) { delete places[name]; places[name] = pt; }
/* Keep save-place-limit files, dropping those deleted from the store and not open in a buffer. */
const savePlaces = later(() => {
  if (!fsys() && !host.asyncFiles) {
    const all = new Set(Ed.Store.list());
    for (const b of E.buffers) if (b.file) all.add(b.file);
    for (const f of Object.keys(places)) if (!all.has(f)) delete places[f];
  }
  const keys = Object.keys(places), max = Math.max(0, Number(L.get('save-place-limit')) || 0);
  for (const f of keys.slice(0, Math.max(0, keys.length - max))) delete places[f];
  Meta.set('places', places);
}, 1000);

/* Show a filename on one line, distinguishing a raw Unix byte from a literal backslash escape. */
const escapeInPath = /[\\\u0000-\u001f\u007f-\u009f\u2028\u2029\udc80-\udcff]/gu;
function displayPath(s: string) {
  if (!escapeInPath.test(s)) return s;
  return s.replace(escapeInPath, ch => {
    const n = ch.charCodeAt(0);
    return n < 32 || ch === '\\' ? JSON.stringify(ch).slice(1, -1) : '\\u' + n.toString(16).padStart(4, '0');
  });
}

const saveRecent = later(() => Meta.set('recentf', recent), 500);
function touchRecent(name: string) {
  if (!truthy(L.get('recentf-mode'))) return;
  const i = recent.indexOf(name);
  if (i >= 0) recent.splice(i, 1);
  recent.unshift(name);
  const max = Number(L.get('recentf-max-saved-items')) || 300;
  if (recent.length > max) recent.length = max;
  saveRecent();
}
const placeIgnored = (name: string) => { const re = L.get('save-place-ignore-files-regexp'); try { return typeof re === 'string' && re !== '' && new RegExp(re).test(name); } catch (e) { return false; } };
H.visited = (b, name, fresh) => {
  touchRecent(name);
  if (fresh && truthy(L.get('save-place-mode')) && !placeIgnored(name) && own(places, name) && typeof places[name] === 'number') { b.pt = Math.max(0, Math.min(b.rope.length, places[name])); placeOf(name, places[name]); }
};
H.wrote = (b, name) => touchRecent(name);
/* Only saved visits, in MRU order. On a filesystem host do not enumerate the working tree for these. */
H.recentVisits = (verify = true) => {
  const fs = fsys(), names = new Set<string>();
  const max = Math.min(5000, Math.max(0, Number(L.get('recentf-max-saved-items')) || 300));
  for (let i = 0; i < recent.length && i < max; i++) {
    const f = recent[i];
    if (H.remoteFiles?.isPath(f)) { names.add(f); continue; }
    const n = label(f);
    if (!names.has(n) && (!verify || (fs?.exists?.(f) ?? (host.asyncFiles || Ed.sync?.started || Ed.Store.get(n) !== null)))) names.add(n);
  }
  return [...names];
};
/* Saved files, the most recently visited first and the rest by name. */
H.recentFiles = () => {
  const all = Ed.Store.list(), left = new Set(all), out: string[] = [];
  for (const f of recent) {
    if (H.remoteFiles?.isPath(f)) { out.push(f); continue; }
    const l = label(f);
    if (left.has(l)) { out.push(l); left.delete(l); }
    else if (fsys() && fsys()!.exists && !out.includes(l) && fsys()!.exists!(f)) out.push(l);
  }
  for (const f of all) if (left.has(f)) out.push(f);
  return out;
};
D('recentf-list', '', 'The recently visited files, most recent first.', () => listOf(H.recentVisits!(false)));
CMD('recentf-cleanup', '', '', 'Forget recent files that no longer exist.', () => {
  if (fsys() && fsys()!.exists) recent = recent.filter(f => H.remoteFiles?.isPath(f) || fsys()!.exists!(f));
  else { const all = new Set(Ed.Store.list()); recent = recent.filter(f => all.has(f)); }
  saveRecent(); return false;
});
{
  const prev = H.postCommand;
  H.postCommand = (def, b, failed) => {
    if (prev) prev(def, b, failed);
    const c = E.current;
    if (c.file && !E.mini && places[c.file] !== c.pt && !placeIgnored(c.file)) { placeOf(c.file, c.pt); savePlaces(); }
  };
}

/* ---------- calc: quick-calc evaluates an expression typed in the minibuffer ---------- */
const FUNCS: Record<string, (...a: number[]) => number> = {
  sqrt: Math.sqrt, sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos, atan: Math.atan,
  ln: Math.log, log10: Math.log10, log2: Math.log2, exp: Math.exp, abs: Math.abs, floor: Math.floor, ceil: Math.ceil,
  round: Math.round, trunc: Math.trunc, log: (x, b) => (b === undefined ? Math.log10(x) : Math.log(x) / Math.log(b)),
  min: Math.min, max: Math.max, pow: Math.pow,
};
const CONSTS: Record<string, number> = { pi: Math.PI, e: Math.E };
/* A small recursive-descent evaluator: + - * / % ^ (right associative), unary minus, parentheses,
   % as Calc's calc-mod (the result has the sign of the divisor: -10 % 3 = 2),
   function calls with one or two arguments, pi and e. Angles are radians. */
function calcEval(src: string): number {
  const toks: StackCalcTok[] = [];
  const re = /\s*(?:(\d+\.?\d*(?:e[+-]?\d+)?|\.\d+(?:e[+-]?\d+)?)|([a-z_][a-z0-9_]*)|(\*\*|[-+*/%^(),]))/giy;
  let m: RegExpExecArray | null, i = 0;
  while (i < src.length) {
    re.lastIndex = i; m = re.exec(src);
    if (!m) { if (/^\s*$/.test(src.slice(i))) break; signal('error', `calc: cannot read "${src.slice(i, i + 10)}"`); }
    i = re.lastIndex;
    if (m![1] !== undefined) toks.push({ n: Number(m![1]) }); else if (m![2] !== undefined) toks.push({ id: m![2].toLowerCase() }); else toks.push({ op: m![3] === '**' ? '^' : m![3] });
  }
  let k = 0;
  const peek = () => toks[k], next = () => toks[k++];
  const expect = (op: string) => { const t = next(); if (!t || t.op !== op) signal('error', `calc: expected ${op}`); };
  function expr(): number { let v = term(); for (;;) { const t = peek(); if (t && (t.op === '+' || t.op === '-')) { next(); const r = term(); v = t.op === '+' ? v + r : v - r; } else return v; } }
  function term(): number { let v = unary(); for (;;) { const t = peek(); if (t && (t.op === '*' || t.op === '/' || t.op === '%')) { next(); const r = unary(); v = t.op === '*' ? v * r : t.op === '/' ? v / r : v - r * Math.floor(v / r); } else return v; } }
  function unary(): number { const t = peek(); if (t && t.op === '-') { next(); return -unary(); } if (t && t.op === '+') { next(); return unary(); } return power(); }
  function power(): number { const b = atom() as number; const t = peek(); if (t && t.op === '^') { next(); return Math.pow(b, unary()); } return b; }
  function atom(): number | undefined {
    const t = next();
    if (!t) signal('error', 'calc: expression ends early');
    if (t.n !== undefined) return t.n;
    if (t.op === '(') { const v = expr(); expect(')'); return v; }
    if (t.id !== undefined) {
      if (peek() && peek().op === '(') {
        const f = FUNCS[t.id]; if (!f) signal('error', `calc: unknown function ${t.id}`);
        next(); const args = [expr()]; while (peek() && peek().op === ',') { next(); args.push(expr()); } expect(')');
        return f(...args);
      }
      if (t.id in CONSTS) return CONSTS[t.id];
      signal('error', `calc: unknown name ${t.id}`);
    }
    signal('error', `calc: unexpected ${t.op}`);
  }
  if (!toks.length) signal('user-error', 'calc: nothing to evaluate');
  const v = expr();
  if (k < toks.length) signal('error', `calc: unexpected ${toks[k].op || toks[k].id || toks[k].n}`);
  if (typeof v !== 'number' || Number.isNaN(v)) signal('error', 'calc: not a number');
  return v;
}
function fmtNum(v: number) { if (Number.isInteger(v)) return String(v); const s = Number(v.toPrecision(12)); return String(s); }
CMD('quick-calc', async () => [await Ed.readMini('Quick calc: ', '', null, { kind: 'calc' })], 'EXPR',
  'Evaluate EXPR (+ - * / % ^, parentheses, sqrt sin cos tan ln log exp abs floor round, pi e; angles in radians); show the result and put it in the kill ring, so p or C-y inserts it. ESC leaves (M-x calc).',
  ([src]: SchemeValue[]) => { const v = calcEval(str(src)), s = fmtNum(v); L.call('kill-new', [s]); Ed.message(`${(src as string).trim()} => ${s}`); return v; });
L.alias('calc', 'quick-calc');
D('calc-eval', 'EXPR', 'The value of the calc expression EXPR.', ([s]: SchemeValue[]) => calcEval(str(s)));

/* ---------- yasnippet: define-snippet in Scheme, TAB after the key expands it ---------- */
const snippets = new Map<string, Map<string, StackSnippet>>(); // mode name or '*' -> Map(key -> { template, doc })
const KEYCH = /[\p{L}\p{N}_-]/u;
function snippetsFor(mode: string) { return [snippets.get(mode), snippets.get('*')].filter(Boolean) as Map<string, StackSnippet>[]; }
function lookupSnippet(mode: string, key: string) { for (const m of snippetsFor(mode)) if (m.has(key)) return m.get(key); return null; }
D('define-snippet', 'mode key template [doc]', 'Define a snippet: in buffers of MODE (a major mode symbol, or #t for every mode) TAB after KEY replaces it with TEMPLATE. ${1:name} is a field asked for in the minibuffer (RET keeps "name"), $1 repeats it, $0 is where point ends.',
  ([mode, key, tpl, doc]: SchemeValue[]) => {
    const m = mode === true || mode === false ? '*' : nameOf(mode);
    if (!snippets.has(m)) snippets.set(m, new Map());
    snippets.get(m)!.set(str(key), { template: str(tpl), doc: typeof doc === 'string' ? doc : '' });
    return intern(key as string);
  });
D('snippet-keys', '[mode]', 'The snippet keys defined for MODE (default: the current buffer’s mode).', ([mode]: SchemeValue[]) => listOf([...new Set(snippetsFor(L.absent(mode) ? cur().mode : nameOf(mode)).flatMap(m => [...m.keys()]))]));
/* The snippet key ending at point, when point is at the end of the word. */
function keyAt(b: EdBuffer) {
  const t = b.rope;
  if (b.pt < t.length && KEYCH.test(t.at(b.pt)!)) return null;
  let s = b.pt;
  while (s > 0 && KEYCH.test(t.at(s - 1)!)) s--;
  if (s === b.pt) return null;
  const key = t.slice(s, b.pt), sn = lookupSnippet(b.mode, key);
  return sn ? { start: s, key, snippet: sn } : null;
}
async function expandTemplate(b: EdBuffer, start: number, end: number, tpl: string) {
  const fields: { n: string; name: string }[] = [];
  for (const m of tpl.matchAll(/\$\{(\d+):([^}]*)\}/g)) if (!fields.some(f => f.n === m[1])) fields.push({ n: m[1], name: m[2] });
  fields.sort((a, c) => +a.n - +c.n);
  const vals: Record<string, string> = {};
  for (const f of fields) { const v = await Ed.readMini(f.name + ': ', '', null, { kind: 'snippet ' + f.name }); vals[f.n] = v || f.name; }
  let text = tpl.replace(/\$\{(\d+):([^}]*)\}/g, (m, n, d) => vals[n] ?? d).replace(/\$(\d+)/g, (m, n) => (n === '0' ? '\u0000' : vals[n] ?? ''));
  const cut = text.indexOf('\u0000'), after = cut >= 0 ? cut : text.length;
  text = text.replace(/\u0000/g, '');
  /* $0 as a line of the expansion and a distance from that line's end, which indenting keeps. */
  const before = text.slice(0, after), zLine = before.split('\n').length - 1;
  const zEol = text.indexOf('\n', after), zFromEnd = (zEol < 0 ? text.length : zEol) - after;
  const lines = text.split('\n').length;
  if (!Ed.isLisp(b) && lines > 1) {
    /* yas-indent-line fixed: the lines after the first take the indentation of the key's line. */
    const t = b.rope, ls = Ed.bol(t, start);
    let ie = ls; while (ie < start && (t.at(ie) === ' ' || t.at(ie) === '\t')) ie++;
    const ind = t.slice(ls, ie);
    if (ind) text = text.split('\n').map((l, i) => (i ? ind + l : l)).join('\n');
  }
  Ed.replaceText(b, start, end, text);
  const first = Ed.lineNoB(b, start);
  /* yas-indent-line auto: in Lisp every line of the expansion, the key's line too, is indented as TAB would. */
  if (Ed.isLisp(b)) for (let i = 0; i < lines; i++) { b.pt = Ed.lineStartB(b, first + i); Ed.indentLine(b); }
  b.pt = Math.max(Ed.lineStartB(b, first + zLine), Ed.eol(b.rope, Ed.lineStartB(b, first + zLine)) - zFromEnd);
  return true;
}
async function expand(b: EdBuffer) { const s = keyAt(b); if (!s) return false; return expandTemplate(b, s.start, b.pt, s.snippet.template); }
CMD('yas-expand', '*', '', 'Expand the snippet key before point (TAB in Insert state).', async () => { if (!await expand(cur())) signal('user-error', 'No snippet key before point'); return false; });
CMD('yas-insert-snippet', async () => {
  const keys = arr(L.call('snippet-keys', []));
  if (!keys.length) signal('user-error', `No snippets for ${cur().mode}`);
  return [await Ed.readMini('Snippet: ', '', () => keys as string[], { kind: 'snippet', require: true, annotate: k => { const s = lookupSnippet(cur().mode, k); return s ? s.doc || s.template.split('\n')[0] : ''; } })];
}, 'KEY', 'Insert the snippet KEY at point, asking for its fields.', async ([key]: SchemeValue[]) => { const b = cur(), s = lookupSnippet(b.mode, str(key)); if (!s) signal('user-error', `No snippet ${key}`); await expandTemplate(b, b.pt, b.pt, s!.template); return false; });
globalThis.Yas = { keyAt, expand, snippets };

/* ---------- themes: the two Modus tinted palettes of the CSS, by name ---------- */
const THEMES: Record<string, string> = { 'modus-operandi-tinted': 'light', 'modus-vivendi-tinted': 'dark' };
/* data-theme is the one setting every frame shows (Ed.display.themeOf). It is shared with the host page: the
   value Edwin did not set itself is the host's, and auto (disable-theme) puts it back instead of removing it. */
let hostTheme = page.getAttr('theme'), ownTheme: unknown;
function setThemeAttr(v: string | undefined) {
  const now = page.getAttr('theme');
  if (now !== ownTheme) hostTheme = now;
  ownTheme = v;
  if (v === undefined) { page.setAttr('theme', hostTheme); ownTheme = hostTheme; }
  else page.setAttr('theme', v);
}
function applyTheme(name: string) {
  if (!name || name === 'auto') { setThemeAttr(undefined); Meta.set('theme', null); }
  else { if (!THEMES[name]) signal('error', `Unknown theme: ${name}`); setThemeAttr(THEMES[name]); Meta.set('theme', name); }
  E.metricsGen++;
}
ownTheme = hostTheme;
persistent(() => { const saved = Meta.get('theme', null) as string | null; if (saved && THEMES[saved]) setThemeAttr(THEMES[saved]); });
const currentTheme = () => (L.call('theme-dark?', []) ? 'modus-vivendi-tinted' : 'modus-operandi-tinted');
const themeCompleter = (extra: string[]) => () => [...Object.keys(THEMES), ...extra];
const themeAnnotate = (n: string) => (n === 'auto' ? 'each frame follows its terminal, window or page' : THEMES[n] === 'light' ? 'light, warm background' : 'dark, blue-black background');
CMD('load-theme', async () => [await Ed.readMini('Load custom theme: ', '', themeCompleter(['auto']), { kind: 'theme', require: true, annotate: themeAnnotate })], 'THEME',
  'Enable THEME: modus-operandi-tinted (light), modus-vivendi-tinted (dark), or auto for each frame to follow its terminal, window or page.', ([t]: SchemeValue[]) => { const n = nameOf(t); applyTheme(n); Ed.message(n === 'auto' ? 'Each frame follows its own theme' : `Loaded ${n}`); return false; });
CMD('modus-themes-select', async () => [await Ed.readMini('Select Modus theme: ', '', themeCompleter([]), { kind: 'theme', require: true, annotate: themeAnnotate })], 'THEME',
  'Switch to one of the Modus tinted themes.', ([t]: SchemeValue[]) => { const n = nameOf(t); applyTheme(n); Ed.message(`Loaded ${n}`); return false; });
CMD('modus-themes-toggle', '', '', 'Switch between modus-operandi-tinted and modus-vivendi-tinted.', () => { const n = currentTheme() === 'modus-vivendi-tinted' ? 'modus-operandi-tinted' : 'modus-vivendi-tinted'; applyTheme(n); Ed.message(`Loaded ${n}`); return false; });
CMD('disable-theme', '', '', 'Let each frame follow its terminal, window or page again.', () => { applyTheme('auto'); Ed.message('Each frame follows its own theme'); return false; });
D('custom-enabled-themes', '', 'The theme in effect, as a one-element list.', () => listOf([intern(currentTheme())]));

/* ---------- project files ---------- */
L.defvar('project-root', false, 'The root for project file picks and searches; #f uses the current project or directory.');
const PROJECT_LIMIT = 5000, PROJECT_WORK = 50_000, PROJECT_BATCH = 128;
const PROJECT_SKIP: Record<string, true> = { node_modules: true, target: true, result: true, __pycache__: true, dist: true, build: true, vendor: true };
type ProjectScanContext = Pick<EdJobContext, 'throwIfCancelled' | 'onCancel'>;
const trimDir = (p: string) => p.replace(/\/+$/, '') || '/';
const dirOf = (p: string) => {
  const k = p.lastIndexOf('/');
  return k < 0 ? null : p.slice(0, k) + (k === 0 || /^[a-z]:$/i.test(p.slice(0, k)) ? '/' : '');
};
function tick() {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, 0);
  return promise;
}

/* Purely lexical on the editor thread. In particular don't probe .git/.jj or call servedPath,
   which canonicalizes a local name on attached native frames. */
function projectScope(b: EdBuffer): EdProjectScope {
  const files = host.files, remote = H.remoteFiles;
  const configured = L.get('project-root'), explicit = typeof configured === 'string' && configured ? configured : null;
  const directory = b.directory;
  const remoteRoot = explicit ?? directory?.dir ?? (remote?.isPath(b.file) ? remote.parent(b.file) : null);
  if (remote?.isPath(remoteRoot)) return { kind: 'ssh', root: remoteRoot };
  if (host.asyncFiles) {
    const root = Ed.browserFilePath(explicit ?? directory?.dir ?? '.', b);
    if (root !== null) return { kind: 'browser', root: explicit || directory || b.file ? root : null };
  }
  if (Ed.sync?.started) {
    const notes = L.get('notes-directory'), absolute = explicit && files?.resolve(explicit);
    const notesDir = typeof notes === 'string' && notes ? trimDir(notes) : null;
    if (!files || directory?.served || (!explicit && b.shared)
        || (notesDir && absolute && (absolute === notesDir || absolute.startsWith(notesDir === '/' ? '/' : notesDir + '/')))) {
      return { kind: 'served', root: explicit ?? directory?.dir ?? (b.shared && b.file ? dirOf(b.file) : null) };
    }
  }
  if (!files) return { kind: 'saved', root: explicit ?? directory?.dir ?? null };
  if (explicit || directory) return { kind: 'local', root: explicit ?? directory!.dir };
  const dir = b.file ? dirOf(files.resolve(b.file)) : null;
  return { kind: 'local', root: dir === files.cwd ? null : dir, discover: true };
}

async function savedProjectFiles(root: string | null, ctx: ProjectScanContext, publish: EdProjectPublish): Promise<EdProjectInventory> {
  const storage = host.storage, prefix = root && root !== '/' ? trimDir(root) + '/' : '';
  const seen = new Set<string>();
  let batch: string[] = [], count = 0, work = 0, deadline = performance.now() + 6, truncated = false;
  for (const key of storage.iterKeys?.() ?? storage.keys()) {
    if (performance.now() >= deadline) {
      if (batch.length) { publish(batch, count); batch = []; }
      await tick();
      ctx.throwIfCancelled();
      deadline = performance.now() + 6;
    }
    if (++work > PROJECT_WORK) { truncated = true; break; }
    const name = Ed.Store.savedName(key);
    if (!name || !name.startsWith(prefix) || seen.has(name)) continue;
    const parts = name.slice(prefix.length).split('/');
    if (parts.some((part, i) => part.startsWith('.') || (i < parts.length - 1 && Object.hasOwn(PROJECT_SKIP, part)))) continue;
    if (count === PROJECT_LIMIT) { truncated = true; break; }
    seen.add(name);
    batch.push(name); count++;
    if (batch.length === PROJECT_BATCH) { publish(batch, count); batch = []; }
  }
  if (batch.length) publish(batch, count);
  return { truncated };
}

async function browserProjectFiles(root: string | null, ctx: ProjectScanContext, publish: EdProjectPublish): Promise<EdProjectInventory> {
  const files = host.asyncFiles!, dirs = [root ?? '/browser'];
  let count = 0, work = 0, skippedDirs = 0, truncated = false;
  for (let i = 0; i < dirs.length; i++) {
    ctx.throwIfCancelled();
    let listing: EdHostDirectoryListing;
    try { listing = await files.list(dirs[i]); }
    catch (e) { ctx.throwIfCancelled(); if (i === 0) throw e; skippedDirs++; continue; }
    ctx.throwIfCancelled();
    truncated ||= !!listing.truncated;
    let batch: string[] = [];
    for (const entry of listing.entries) {
      if (++work > PROJECT_WORK) { truncated = true; break; }
      if (entry.name.startsWith('.')) continue;
      const path = `${listing.dir}/${entry.name}`;
      if (entry.kind === 'dir') {
        if (!Object.hasOwn(PROJECT_SKIP, entry.name)) dirs.push(path);
      } else if (entry.kind === 'file') {
        if (count === PROJECT_LIMIT) { truncated = true; break; }
        batch.push(path); count++;
        if (batch.length === PROJECT_BATCH) { publish(batch, count); batch = []; }
      }
    }
    if (batch.length) publish(batch, count);
    if (work > PROJECT_WORK || count === PROJECT_LIMIT) return { skippedDirs, truncated: truncated || i + 1 < dirs.length };
    await tick();
  }
  return { truncated, skippedDirs };
}

async function servedProjectFiles(root: string | null, ctx: ProjectScanContext, publish: EdProjectPublish, frame: EdFrame | null): Promise<EdProjectInventory> {
  type Page = EdProjectInventory & { names: string[]; cursor?: string };
  const sync = Ed.sync;
  let cursor: string | undefined, stopped: string | undefined, count = 0;
  const stop = () => {
    if (cursor === undefined) return;
    const id = cursor;
    cursor = undefined;
    if (id === stopped) return;
    stopped = id;
    void sync.call({ cmd: 'fs-project-files-cancel', args: [{ cursor: id }], frame }).catch(() => {});
  };
  ctx.onCancel(stop);
  try {
    do {
      const { error, value } = await sync.call({ cmd: 'fs-project-files', frame,
        args: [cursor !== undefined ? { cursor } : root ? { dir: trimDir(root) } : {}] });
      const page = value as Page | undefined;
      if (typeof page?.cursor === 'string') cursor = page.cursor;
      ctx.throwIfCancelled();
      if (error || !Array.isArray(page?.names))
        throw new L.SchemeError('file-error', `Cannot list project: ${error?.report || error?.condition || 'invalid directory listing'}`, []);
      cursor = page.cursor;
      const batch = page.names.slice(0, PROJECT_LIMIT - count);
      if (batch.length) { count += batch.length; publish(batch, count); }
      if (page.names.length > batch.length) return { ...page, truncated: true };
      if (!cursor) return page;
      await tick();
      ctx.throwIfCancelled();
    } while (cursor !== undefined);
    return {};
  } finally { stop(); }
}

async function projectFiles(scope: EdProjectScope, ctx: ProjectScanContext, publish: EdProjectPublish, frame = E.frame): Promise<EdProjectInventory> {
  ctx.throwIfCancelled();
  const { root, kind, discover } = scope;
  if (kind === 'ssh') return H.remoteFiles!.projectFiles(root!, publish, ctx.onCancel);
  if (kind === 'served') return servedProjectFiles(root, ctx, publish, frame);
  if (kind === 'browser') return browserProjectFiles(root, ctx, publish);
  if (kind === 'local') return await host.files?.projectFiles?.(root, publish, ctx.onCancel, discover) ?? {};
  return savedProjectFiles(root, ctx, publish);
}
const projectHome = (): EdProjectScope => ({
  root: null, kind: host.files ? 'local' : host.asyncFiles && !Ed.sync?.ready ? 'browser' : Ed.sync?.started ? 'served' : 'saved',
});
function projectFolders(dirs: Set<string>, names: string[]) {
  const browserPrefix = '/browser/';
  for (const f of names) {
    const start = f.startsWith(browserPrefix) ? browserPrefix.length : 0, k = f.indexOf('/', start);
    if (k > start) dirs.add(f.slice(0, k + 1));
  }
}
D('project-folders', '', 'The top-level folders represented in the bounded project inventory.', async () => {
  const dirs = new Set<string>();
  const job = Ed.jobs.start({ name: 'Project folders', foreground: true }, ctx =>
    projectFiles(projectHome(), ctx, names => projectFolders(dirs, names)));
  await Ed.jobs.wait(job);
  return listOf([...dirs].sort());
});
D('%project-inventory', 'WORKSPACE?', 'Return #(ROOT-OR-#F BACKEND START) for the workspace or current project. START takes JOB-NAME, ON-BATCH, ON-DONE and returns a cancel procedure. ON-BATCH receives a vector of raw paths; ON-DONE receives TRUNCATED?, SKIPPED-NAMES, SKIPPED-DIRS and may return a progress notice.',
  ([workspaceArg]: SchemeValue[]) => {
    const workspace = truthy(workspaceArg), scope = workspace ? projectHome() : projectScope(E.current);
    const { root, kind } = scope;
    const start: SchemeProcedure = ([name, batch, done]) => {
      const ownerFrame = E.frame, frame = ownerFrame || E.implicit, reader = frame.mini;
      const onBatch = L.toFn(batch), onDone = L.toFn(done);
      const call = (proc: SchemeProcedure, args: SchemeValue[]) => Ed.withFrame(frame, () => {
        L.resetOps();
        return L.apply(proc, args);
      });
      const job = Ed.jobs.start({
        name: str(name), quiet: true,
        owner: !workspace && kind === 'local' ? host.files!.resolve(root ?? host.files!.cwd) : root,
        kind: kind === 'served' || kind === 'ssh' ? 'network' : 'work',
      }, async ctx => {
        const scan = new ProjectCancel(), pending: string[][] = [];
        let next = 0, offset = 0, count = 0, first = true, wake: (() => void) | undefined;
        let outcome: { status: EdProjectInventory } | { error: unknown } | undefined;
        const notify = () => { const resume = wake; wake = undefined; resume?.(); };
        ctx.onCancel(() => { scan.cancel(); notify(); });
        void projectFiles(scope, {
          onCancel: scan.register,
          throwIfCancelled() {
            ctx.throwIfCancelled();
            if (scan.cancelled) throw new L.SchemeError('job-cancelled', 'Job cancelled', []);
          },
        }, (names, total) => {
          if (scan.cancelled || !names.length) return;
          if (count !== total) ctx.progress({ count: count = total, message: 'Files indexed' });
          if (first) {
            // Make the first page visible to the reader immediately; queue the rest in bounded slices.
            first = false;
            try { call(onBatch, [names.length <= PROJECT_BATCH ? names : names.slice(0, PROJECT_BATCH)]); }
            catch (error) { outcome = { error }; scan.cancel(); notify(); return; }
            if (names.length <= PROJECT_BATCH) return;
            offset = PROJECT_BATCH;
          }
          pending.push(names);
          notify();
        }, ownerFrame).then(
          status => { outcome ??= { status }; notify(); },
          error => { outcome ??= { error }; notify(); },
        );
        try {
          // Transport callbacks can deliver a burst. Drain in bounded calls and yield between slices.
          let deadline = performance.now() + 6;
          for (;;) {
            ctx.throwIfCancelled();
            if (outcome && 'error' in outcome) throw outcome.error;
            if (next === pending.length) {
              if (outcome) {
                const { truncated, skippedNames, skippedDirs } = outcome.status;
                const notice = call(onDone, [!!truncated, skippedNames ?? 0, skippedDirs ?? 0]);
                if (typeof notice === 'string') ctx.progress({ count: count || undefined, message: notice });
                return;
              }
              const { promise, resolve } = Promise.withResolvers<void>();
              wake = resolve;
              await promise;
              deadline = performance.now() + 6;
              continue;
            }
            const names = pending[next], end = offset + PROJECT_BATCH;
            const paths = offset || end < names.length ? names.slice(offset, end) : names;
            if (end < names.length) offset = end;
            else { offset = 0; next++; }
            call(onBatch, [paths]);
            if (next === pending.length) next = pending.length = 0;
            else if (performance.now() >= deadline) {
              await tick();
              deadline = performance.now() + 6;
            }
          }
        } finally {
          pending.length = 0;
          if (!outcome && !scan.cancelled) scan.cancel();
        }
      });
      void job.promise.catch(error => {
        if (job.state === 'failed' && (!ownerFrame || E.frames.includes(ownerFrame))
            && frame.mini === reader && !reader?.done && !L.isQuit(error))
          Ed.withFrame(frame, () => { Ed.reportError(error); Ed.scheduleRender(); });
      });
      const cancel: SchemeProcedure = () => { job.cancel(); return false; };
      return cancel;
    };
    return [root ?? false, kind, start];
  });
D('%switch-project-tab', 'ROOT', 'Switch to an existing project tab, or set up ROOT (#f for the default). Return #t if a tab already existed.',
  ([root]: SchemeValue[]) => Ed.tabs.switchProject(root === false ? null : str(root)));
const { grepLines, projectGrepJob } = globalThis.EdProjectGrep;
EdPool.define('project-grep', projectGrepJob, [grepLines]);
const MAX_PROJECT_HITS = 5000, GREP_IN_FLIGHT = 4;
type GrepFile = string | EdLocalFileSnapshot | (EdDecodedFile & { revision?: string });
type GrepSource = { buffer: EdBuffer; version: number } | { revision: number | string };
type GrepMatch = EdProjectGrepHit & { source: GrepSource };

/* Only active transport work retains cancellation hooks. */
class ProjectCancel {
  private actions: (() => void)[] = [];
  cancelled = false;
  register: EdRegisterCancel = action => { if (this.cancelled) action(); else this.actions.push(action); };
  cancel() {
    this.cancelled = true;
    const actions = this.actions;
    this.actions = [];
    for (let i = actions.length - 1; i >= 0; i--) {
      try { actions[i](); } catch (error) { console.error(error); }
    }
  }
}

async function readGrepFile(files: EdHostFiles | undefined, name: string, register: EdRegisterCancel): Promise<GrepFile | null> {
  if (host.asyncFiles && /^\/(?:browser|device)\//.test(name)) {
    const saved = await host.asyncFiles.read(name);
    if (!saved) return null;
    const file = EdFileCodec.decode(saved.bytes);
    return file.binary ? null : { ...file, revision: saved.revision };
  }
  const file = files?.readForVisit ? await files.readForVisit(name, register)
    : files?.readDisk ? files.readDisk(name) : Ed.Store.get(name);
  if (file !== null && typeof file !== 'string' && ('rope' in file ? file.format.binary : file.binary)) return null;
  return file;
}
const grepText = (file: GrepFile) => typeof file === 'string' ? file : 'rope' in file ? file.rope.toString() : file.text;
const grepRevision = (file: GrepFile) => typeof file === 'string' ? EdOT.hash(file) : file.revision ?? EdOT.hash(grepText(file));

async function grepAll(scope: EdProjectScope, pat: string, ctx: EdJobContext): Promise<GrepMatch[]> {
  const { src, flags, literal } = patternOf(pat), max = 2000, files = host.files;
  const path = (name: string) => files ? files.resolve(name) : name;
  const prefix = scope.root && path(scope.root).replace(/\/?$/, '/');
  const bufs = E.buffers.filter(b => !b.name.startsWith(' ') && b.mode !== 'special-mode' && !b.directory && !b.fileFormat?.binary
    && !H.remoteFiles?.isPath(b.file) && (!prefix || b.file && path(b.file).startsWith(prefix)));
  const open = new Set(bufs.flatMap(b => b.file ? [files ? files.resolve(b.file) : b.file] : []));
  const targets: (EdBuffer | string)[] = [...bufs];
  const addNames = (names: string[]) => {
    if (ctx.cancelled) return;
    for (const f of names) {
      const name = files ? files.resolve(f) : f;
      if (!open.has(name)) targets.push(name);
    }
  };
  ctx.progress({ message: 'Indexing project files' });
  // Browser grep searches open buffers and the browser store, not unopened daemon files.
  await projectFiles(scope.kind === 'served' ? { kind: 'saved', root: scope.root } : scope, ctx, addNames);
  ctx.throwIfCancelled();

  const total = targets.length, hits: GrepMatch[] = [], running = new Set<ProjectCancel>();
  let count = 0, deadline = performance.now() + 8;
  const useWorkers = EdPool.ok;
  if (!useWorkers && !literal) signal('user-error', 'Regular expressions require a search worker; literal project search is available');
  const progress = () => ctx.progress({ count, total, message: `${count}/${total} files` });
  // Remove queued native reads before cancelling the active visit, so it cannot hand off to one of ours.
  const cancelReads = () => { for (const task of [...running].reverse()) task.cancel(); };
  ctx.onCancel(cancelReads);
  progress();
  const scan = async (target: EdBuffer | string): Promise<GrepMatch[]> => {
    ctx.throwIfCancelled();
    const task = new ProjectCancel();
    running.add(task);
    try {
      const b = typeof target === 'string' ? null : target;
      const name = typeof target === 'string' ? target : target.file || target.name;
      let file: GrepFile | null = null;
      if (!b) {
        try { file = await readGrepFile(files, name, task.register); }
        catch (e) { if (!files) throw e; } // Unreadable or vanished descendant.
        ctx.throwIfCancelled();
        if (file === null) return [];
      }
      if (b && !E.buffers.includes(b)) return [];
      const text = file === null ? null : grepText(file);
      let result: EdProjectGrepBatch | undefined;
      if (useWorkers) {
        const item: EdProjectGrepItem = b ? { name, id: b.id, src, flags, max } : { name, text: text!, src, flags, max };
        const work = EdPool.run<EdProjectGrepBatch>('project-grep', item, { buffers: b ? [b] : undefined });
        task.register(() => work.cancel?.({ hard: true }));
        result = await work;
      }
      ctx.throwIfCancelled();
      if (!result) result = { version: b?.ver, hits: grepLines(name, text ?? b!.text, src, flags, max) };
      if (!result.hits.length) return [];
      const source: GrepSource = b ? { buffer: b, version: result.version! } : { revision: grepRevision(file!) };
      return result.hits.map(hit => ({ ...hit, source }));
    } finally {
      running.delete(task);
      count++; progress();
    }
  };
  try {
    // Queue only a few snapshots at once, retaining file order for the match picker.
    for (let i = 0; i < total; i += GREP_IN_FLIGHT) {
      if (performance.now() >= deadline) {
        const turn = Promise.withResolvers<void>();
        setTimeout(turn.resolve, 0);
        await turn.promise;
        deadline = performance.now() + 8;
      }
      const batch = await Promise.all(targets.slice(i, i + GREP_IN_FLIGHT).map(scan));
      ctx.throwIfCancelled();
      for (const matched of batch) {
        for (const hit of matched) {
          hits.push(hit);
          if (hits.length === MAX_PROJECT_HITS) return hits;
        }
      }
    }
    return hits;
  } finally { cancelReads(); }
}
/* A pattern is a JS regexp, case-insensitive unless it has a capital; one that does not parse is literal. */
function patternOf(pat: string) {
  const ci = pat === pat.toLowerCase() ? 'i' : '';
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  try { new RegExp(pat, 'u'); return { src: pat, flags: 'u' + ci, literal: pat === escape(pat) }; }
  catch { return { src: escape(pat), flags: 'u' + ci, literal: true }; }
}
/* Quote paths so a colon in a file name cannot be mistaken for the line or text delimiter. */
const quoteGrepField = (s: string) => JSON.stringify(s).replace(/[\u007f-\u009f\u2028\u2029]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
function grepLiveBuffer(x: GrepMatch) {
  if (!('buffer' in x.source)) return null;
  const { buffer: b, version } = x.source;
  return E.buffers.includes(b) && b.ver === version && (b.file || b.name) === x.name ? b : null;
}
const grepOpenFile = (name: string) => E.buffers.some(b => b.file === name);
const grepStale = () => signal('user-error', 'Project match is stale; run project search again');
function makeGrepBuffer(name: string, file: GrepFile, temporary = false) {
  const b = Ed.getBufferCreate(Ed.getBuffer(name) ? L.call('generate-new-buffer-name', [name]) as string : name);
  if (!temporary) b.file = name;
  if (!temporary && host.asyncFiles && typeof file !== 'string' && typeof file.revision === 'string') b.browserRevision = file.revision;
  b.mode = Ed.modeFor(name);
  if (typeof file === 'string') { b.text = file; Ed.clearUndo(b); Ed.markSaved(b); }
  else Ed.installDiskFile(b, file);
  return b;
}
function showGrepHit(b: EdBuffer, x: { line: number; col: number }, w = E.sel!) {
  if (w.buffer !== b) Ed.setWindowBuffer(b, w);
  b.pt = Math.min(b.rope.length, Ed.lineStartB(b, x.line) + x.col);
  E.recenter = 'center';
}

CMD('project-find-regexp', async () => {
  const scope = projectScope(cur()), dir = scope.root, remote = H.remoteFiles;
  const at = dir && quoteGrepField(dir);
  const pat = await Ed.readMini(`Find regexp${at ? ' in ' + at : ''}: `, '', null, { kind: 'grep' });
  if (!pat.trim()) signal('user-error', 'No pattern');
  if (remote?.isPath(dir)) {
    const origin = cur(), pt = origin.pt;
    const results = await remote.grep(dir, pat);
    if (!results.length) signal('user-error', `No matches for ${pat}`);
    const hits = new Map<string, EdProjectGrepHit>();
    for (const x of results) hits.set(`${quoteGrepField(x.name)}:${x.line}: ${quoteGrepField(x.text).slice(1, -1)}`, x);
    const labels = [...hits.keys()];
    const picked = await Ed.readMini('Match: ', '', () => labels, { kind: 'grep-match', require: true, keepOrder: true });
    const x = hits.get(picked)!;
    return [x.name, x.line, x.col, origin, pt];
  }
  const job = Ed.jobs.start({ name: 'Project search', owner: dir, foreground: true }, ctx => grepAll(scope, pat, ctx));
  const results = await Ed.jobs.wait(job);
  if (!results.length) signal('user-error', `No matches for ${pat}`);
  const byLabel = new Map<string, GrepMatch>();
  for (const x of results) { const l = `${quoteGrepField(x.name)}:${x.line}: ${quoteGrepField(x.text).slice(1, -1)}`; byLabel.set(l, x); }
  const labels = [...byLabel.keys()], files = host.files, frame = E.frame, owner = frame || E.implicit;
  /* Only the currently selected preview may change this window. It never counts as a file visit. */
  const w = E.sel!, orig = { b: w.buffer, pt: w.buffer.pt, start: w.start };
  let temporary: EdBuffer | null = null, displayed = false, selected: GrepMatch | null = null, read: ProjectCancel | null = null;
  const currentWindow = () => owner.sel === w && (!frame || E.frames.includes(frame));
  const clear = () => {
    read?.cancel();
    read = null;
    if (displayed && currentWindow() && E.buffers.includes(orig.b)) {
      Ed.setWindowBuffer(orig.b, w); orig.b.pt = orig.pt; w.start = orig.start;
    }
    displayed = false;
    if (temporary && E.buffers.includes(temporary)) L.call('kill-buffer', [temporary]);
    temporary = null;
  };
  const show = (b: EdBuffer, x: GrepMatch) => {
    showGrepHit(b, x, w);
    displayed = true;
    Ed.scheduleRender();
  };
  const preview = (c: string | null) => {
    const x = c ? byLabel.get(c) ?? null : null;
    if (selected === x && (!x || !('buffer' in x.source) || grepLiveBuffer(x))) return;
    clear();
    selected = x;
    if (!x || !currentWindow()) return;
    if ('buffer' in x.source) {
      const b = grepLiveBuffer(x);
      if (b) show(b, x);
      return;
    }
    if (grepOpenFile(x.name)) return;
    const revision = x.source.revision, request = read = new ProjectCancel();
    void readGrepFile(files, x.name, request.register).then(file => {
      if (read !== request) return;
      read = null;
      if (!owner.mini || !currentWindow() || file === null || grepRevision(file) !== revision || grepOpenFile(x.name)) return;
      Ed.withFrame(owner, () => show(temporary = makeGrepBuffer(x.name, file, true), x));
    }, () => { if (read === request) read = null; }).catch(error => Ed.withFrame(owner, () => Ed.reportError(error)));
  };
  let x: GrepMatch;
  try {
    const picked = await Ed.readMini('Match: ', '', () => labels, { kind: 'grep-match', require: true, keepOrder: true, onSelect: preview });
    x = byLabel.get(picked)!;
  } finally { Ed.withFrame(owner, clear); }
  let b: EdBuffer, version: number;
  if ('buffer' in x.source) {
    b = grepLiveBuffer(x) ?? grepStale();
    version = x.source.version;
  } else {
    const { revision } = x.source;
    if (grepOpenFile(x.name)) return grepStale();
    const load = Ed.jobs.start({ name: `Read match ${x.name}`, owner: dir, foreground: true, quiet: true }, async ctx => {
      let file: GrepFile | null = null, stamp: string | null | undefined;
      try {
        if (!files?.readForVisit) stamp = Ed.diskStamp(x.name);
        file = await readGrepFile(files, x.name, ctx.onCancel);
      } catch (e) { ctx.throwIfCancelled(); }
      if (file === null || grepRevision(file) !== revision) return grepStale();
      return { file, stamp };
    });
    const { file, stamp } = await Ed.jobs.wait(load);
    if (grepOpenFile(x.name)) return grepStale();
    b = makeGrepBuffer(x.name, file);
    version = b.ver; // A visit hook may edit the buffer after the checked snapshot was installed.
    if (stamp !== undefined) Ed.noteDisk(b, stamp);
    else if (typeof file !== 'string' && 'rope' in file && file.diskStamp !== undefined && Ed.looksAt(x.name))
      Ed.noteDisk(b, file.diskStamp);
    H.visited?.(b, b.name, false);
    Ed.runFileVisitHooks(b);
  }
  return [x.name, x.line, x.col, orig.b, orig.pt, b, version];
}, 'FILE LINE COL', 'Search the current project directory, or saved and open files. Pick a match and jump to it (SPC p g).', ([name, line, col, ob, opt, target, version]: SchemeValue[]) => {
  const go = (b: EdBuffer | null | false) => {
    if (!b) return false;
    if (target && (!E.buffers.includes(b) || b.ver !== version || (b.file || b.name) !== name)) return grepStale();
    if (ob instanceof Ed.Buffer && E.buffers.includes(ob)) EC.pushJump(ob, opt as number);
    showGrepHit(b, { line: line as number, col: col as number });
    return false;
  };
  /* In served mode a direct call may need to open an unopened file as a replica. */
  const b = target instanceof Ed.Buffer ? target : E.buffers.find(x => x.file === name) || Ed.getBuffer(name as string) || Ed.visit(name as string);
  return b instanceof Promise ? b.then(go) : go(b);
});
L.put(intern('project-find-regexp'), 'evil-jump', true);
L.addHook('post-command-pulse', intern('project-find-regexp'));
globalThis.Stack = { grepLines, calcEval, Meta, places: () => places, recent: () => recent, projectScope, projectFiles, displayPath };

/* ---------- the echo area: which-key waits, the root carries the Evil state, snipe matches are boxed ---------- */
/* The bindings of a pending prefix are rendered at once (the echo text is what it always was) and
   shown after which-key-idle-delay: until then data-which-key="wait" on the root hides them. */
let wkKeys = '', wkSince = 0, wkTimer: number | null = null;
function wrapLook() {
  const prevLook = H.look;
  H.look = (b, w) => {
    const o: EdLook = prevLook ? prevLook(b, w) : {};
    let wait = false;
    if (o.prefixHelp) {
      const delay = Math.max(0, Number(L.get('which-key-idle-delay')) || 0) * 1000;
      if (E.pendingKeys !== wkKeys) { wkKeys = E.pendingKeys; wkSince = Date.now(); }
      const left = wkSince + delay - Date.now();
      if (left > 0) {
        wait = true;
        if (!wkTimer) wkTimer = setTimeout(() => { wkTimer = null; if (E.pendingKeys && E.pendingKeys === wkKeys) Ed.render(); }, left + 5);
      }
    } else wkKeys = '';
    page.setAttr('which-key', wait ? 'wait' : undefined);
    if (wait) o.prefixWait = true;
    return o;
  };
}
whenLoaded(wrapLook);
/* Snipe highlight: after s, S (f, F, t, T under evil-snipe-override-mode), ; or , the visible matches of the snipe are boxed until the next command:
   those ahead of point, or every one when the scope is whole-visible. */
const SNIPERS = new Set(['evil-snipe-s', 'evil-snipe-S', 'evil-snipe-f', 'evil-snipe-F', 'evil-snipe-t', 'evil-snipe-T', 'evil-repeat-find-char', 'evil-repeat-find-char-reverse']);
{
  const prev = H.postCommand;
  H.postCommand = (def, b, failed) => {
    if (prev) prev(def, b, failed);
    const name = L.cmdSym(def).name, last = L.get('evil-snipe-last');
    if (failed || !SNIPERS.has(name) || !last || last === NIL || truthy(L.get('evil-last-find'))) { E.snipeHl = null; return; }
    const whole = L.get(name.startsWith('evil-snipe') ? 'evil-snipe-scope' : 'evil-snipe-repeat-scope') === intern('whole-visible');
    const fwd = truthy(L.car(L.cdr(last))) !== (name === 'evil-repeat-find-char-reverse');
    E.snipeHl = { b: E.current, str: L.car(last) as string, whole, fwd, pt: E.current.pt };
  };
}
/* The client rect of LEN characters at buffer position P in window W, from the rendered lines. */
function rectAt(w: EdWindow, p: number, len: number) {
  const view = w.view!, t = w.buffer.rope, ls = Ed.bol(t, p);
  const ln = view.querySelector(`.ln[data-o="${ls}"]`);
  if (!ln) return null;
  let off = p - ls, startNode: Node | null = null, startOff = 0;
  const doc = ln.ownerDocument, walker = doc.createTreeWalker(ln, 4 /* NodeFilter.SHOW_TEXT */);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const n = node.nodeValue!.length;
    if (!startNode) { if (off < n) { startNode = node; startOff = off; off += len; } else { off -= n; continue; } }
    if (startNode && off <= n) { const r = doc.createRange(); r.setStart(startNode, startOff); r.setEnd(node, off); const rs = r.getClientRects(); return rs.length ? rs[0] : null; }
    if (startNode) off -= n;
  }
  return null;
}
function drawSnipe() {
  const f = E.frame; if (!f) return;
  let el = f.el('snipe');
  const h = E.snipeHl, w = E.sel;
  if (!h || !w || w.buffer !== h.b || E.mini) { if (el) el.hidden = true; return; }
  if (!el) { el = f.root!.ownerDocument.createElement('div'); el.className = 'snipe'; if (f.legacy) el.id = 'snipe'; f.root!.appendChild(el); f.parts.snipe = el; }
  const b = h.b, t = b.rope, fold = h.str === h.str.toLowerCase();
  const first = w.start, last = Ed.eol(t, Ed.lineStartB(b, Math.max(1, w.lastLine || Ed.lineNoB(b, w.start))));
  const hay = t.slice(first, Math.min(t.length, last + h.str.length)), nd = fold ? h.str.toLowerCase() : h.str, src = fold ? hay.toLowerCase() : hay;
  const frame = f.root!.getBoundingClientRect(), boxes: string[] = [], sc = Ed.frameScale(f);
  for (let k = src.indexOf(nd), n = 0; k >= 0 && n < 200; k = src.indexOf(nd, k + 1), n++) {
    if (!h.whole && (h.fwd ? first + k < h.pt : first + k > h.pt)) continue;
    const r = rectAt(w, first + k, h.str.length);
    if (r && r.width) boxes.push(`<div style="left:${(r.left - frame.left) / sc}px;top:${(r.top - frame.top) / sc}px;width:${r.width / sc}px;height:${r.height / sc}px"></div>`);
  }
  el.innerHTML = boxes.join(''); el.hidden = !boxes.length;
}
{
  const prev = H.renderOverlay;
  H.renderOverlay = () => {
    if (prev) prev();
    const b = E.sel && E.sel.buffer, st = b && E.evil ? EC.stateOf(b) : null;
    page.setAttr('evil-state', E.mini ? 'minibuffer' : st || 'emacs');
    drawSnipe();
  };
}
})();
