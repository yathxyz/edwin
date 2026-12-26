/* Lmacs Evil core: the modal machinery that evil.el builds on.
   States and their keymaps, counts and registers, the operator-pending reader, ranges,
   visual selections, dot repeat, keyboard macros, marks and jumps, Vim-style search,
   and the ex command line. Motions, operators, text objects and key bindings live in evil.el. */
(function () {
'use strict';
const L: LispApi = globalThis.L, Ed: EdApi = globalThis.Ed, E = Ed.E, H = Ed.hooks;
const { intern, NIL, signal, pr, arr, listOf, truthy, Sym } = L;
const bool = (b: unknown) => !!b, T = true;
const cur = () => E.current;
const num = (x: SchemeValue) => { if (typeof x !== 'number') signal('wrong-type-argument', 'expected an integer, got', x); return Math.trunc(x as number); };
const str = (x: SchemeValue) => { if (typeof x !== 'string') signal('wrong-type-argument', 'expected a string, got', x); return x as string; };
const optNum = (x: SchemeValue, d: number) => L.absent(x) ? d : num(x);
const chr = L.chr;
const { D, CMD, alias } = L;
const get = (s: SchemeValue, p: string) => L.prop(s, p);
const put = <T extends SchemeValue>(name: string, p: string, v: T) => L.put(intern(name), p, v);
const { bol, eol, column, lineNo, posAtColumn, lineStartOf } = Ed;
const KM = (name: string) => { const v = L.get(name); return v instanceof Ed.Keymap ? v : null; };
const defvar = L.defvar;
type EvilVisualType = 'char' | 'line' | 'block';
interface EvilFenceModal { buffer: EdBuffer; owner: EdBuffer; valid: () => boolean }
let fenceModal: EvilFenceModal | null = null;
let insertOrigin = 0;
Ed.onFrameEvent(ev => { if (ev.type === 'input-target-invalidated') insertOrigin++; });
/* The size of the Visual selection a change was made on, to select it again on repeat. */
interface EvilVisShape { type: EvilVisualType; lines: number; chars: number; endCol: number; width: number; toEol: boolean }
const visualToEol = new WeakSet<EdBuffer>();
/* The selection that evil-select-region made; it holds what it was told to, also the final newline. */
let selectedRegion: { b: EdBuffer; mark: number; pt: number } | null = null;
/* The last change, for dot repeat (E.dotLast). */
interface EvilDot { vis: EvilVisShape | null; keys: string[]; count: number | null; reg: string | null }

E.evil = true;
E.registers = {}; E.search = { pattern: null, dir: 1 };
E.exHistory = []; E.dotLast = null; E.dotCand = null; E.macro = null; E.lastMacro = null;
E.ins = null; E.countStr = ''; E.register = null; E.opShow = ''; E.ex = null; E.oneShot = 0;
E.aux = new Map(); E.blockCols = null;

defvar('evil-default-state', intern('normal'), 'State a new buffer starts in.');
defvar('evil-motion-state-modes', listOf([intern('special-mode')]), 'Major modes whose buffers start in Motion state.');
defvar('evil-emacs-state-modes', NIL, 'Major modes whose buffers start in Emacs state.');
defvar('evil-shift-width', 2, 'Columns that > and < shift by.');
defvar('evil-ex-search-case', intern('smart'), 'Case sensitivity of / and :s: smart, sensitive or insensitive.');
defvar('evil-ex-search-highlight-all', true, 'Non-#f to highlight a bounded set of matches of the last search in its window.');
defvar('evil-search-wrap', true, 'Non-#f to let searches wrap around the end of the buffer.');
defvar('evil-this-type', false, 'Set by a motion to override its type for this use: exclusive, inclusive or line.');
defvar('display-line-numbers', false, "#f, #t for absolute numbers, or 'relative.");
defvar('truncate-lines', false, 'Non-#f to show long lines without wrapping.');

/* ---------- states ---------- */
const STATES: EdEvilState[] = ['normal', 'insert', 'visual', 'replace', 'operator', 'motion', 'emacs'];
const TAGS = { normal: 'N', insert: 'I', visual: 'V', replace: 'R', operator: 'O', motion: 'M', emacs: 'E' };
function memqMode(listSym: string, mode: string) { return arr(L.get(listSym) ?? NIL).some(s => s instanceof Sym && s.name === mode); }
function initialState(b: EdBuffer): EdEvilState {
  if (memqMode('evil-emacs-state-modes', b.mode)) return 'emacs';
  if (memqMode('evil-motion-state-modes', b.mode)) return 'motion';
  const d = L.get('evil-default-state');
  return d instanceof Sym && (STATES as string[]).includes(d.name) ? d.name as EdEvilState : 'normal';
}
function stateOf(b?: EdBuffer | null): EdEvilState | null {
  b = b || E.current;
  if (!E.evil || !b || b.minibuf) return null;
  if (b.evilState === undefined) b.evilState = initialState(b);
  return b.evilState;
}
const ECHO: { insert: string; replace: string; emacs: string; [st: string]: string | undefined } = { insert: '-- INSERT --', replace: '-- REPLACE --', emacs: '-- EMACS --' };
const VIS_ECHO = { char: '-- VISUAL --', line: '-- VISUAL LINE --', block: '-- VISUAL BLOCK --' };
function runStateHook(st: string, what: string) { try { L.runHook(`evil-${st}-state-${what}-hook`); } catch (e) { Ed.reportError(e); } }
function setState(b: EdBuffer, s: EdEvilState) {
  const old = stateOf(b);
  if (old === s) return;
  if (old === 'visual') exitVisual(b);
  b.evilState = s;
  if ((s === 'visual' || s === 'insert' || s === 'replace') && E.current === b && !Ed.inlineSource(b) && fenceModal?.owner !== b) {
    const valid = Ed.captureFenceTarget();
    if (valid?.()) fenceModal = { buffer: b, owner: b, valid };
  }
  if (s === 'operator' || old === 'operator') return;
  if (old) runStateHook(old, 'exit');
  if (ECHO[s]) E.echo = ECHO[s];
  else if (s === 'visual') E.echo = VIS_ECHO[b.visual!] || '';
  else if (old && ECHO[old] && E.echo === ECHO[old]) E.echo = '';
  runStateHook(s, 'entry');
}
/* Start of the last line that holds text. The newline at the end of the text, or of a narrowed part of it, begins no
   line of its own, unless the text goes on with an empty line there. */
function lastRowStart(b: EdBuffer) {
  const t = b.rope, { s, e } = b.restriction ?? { s: 0, e: t.length };
  return bol(t, e > s && t.at(e - 1) === '\n' && t.at(e) !== '\n' ? e - 1 : e);
}
function clampNormal(b: EdBuffer) {
  const t = b.rope;
  // A missed search can preserve a restored non-index point. It is not a
  // text gap for the grapheme scanner to normalize.
  if (!Number.isInteger(b.pt) || b.pt < 0 || b.pt > t.length) return;
  // Empty slots and endpoint affinity in a composition are real insertion
  // points. Normal-state clamping must not put them on another occurrence.
  if (b.excerptList) {
    const o = Ed.listOccurrence(b);
    if (o && b.pt === o.base + o.lo - o.start) return;
  }
  if (b.pt === (b.restriction?.e ?? t.length) && lastRowStart(b) < bol(t, b.pt)) b.pt = lastRowStart(b);
  let p = graphemeEdge(b, b.pt, false);
  if ((p === (b.restriction?.e ?? t.length) || t.charCodeAt(p) === 10 || t.charCodeAt(p) === 13 && t.charCodeAt(p + 1) === 10) &&
      p > Math.max(b.restriction?.s ?? 0, bol(t, p))) p = graphemeEdge(b, p - 1, false);
  b.pt = Ed.clampPoint(b, p);
}
function isFenceModal(b: EdBuffer) {
  const s = stateOf(b);
  const inserting = E.ins?.buffer;
  return s === 'visual' || s === 'insert' || s === 'replace' ||
    !!((E.oneShot || typedRuns.length) && inserting && (inserting === b || fenceModal?.owner === b && inserting === fenceModal.buffer));
}
function discardFenceModal(owner: EdBuffer, buffer: EdBuffer) {
  if (fenceModal?.owner === owner) fenceModal = null;
  if (E.ins && (E.ins.buffer === buffer || E.ins.buffer === owner)) {
    cancelInsert(); E.oneShot = 0; typedRuns.length = 0;
  }
  for (const b of [owner, buffer]) {
    if (isFenceModal(b)) b.evilState = 'normal';
    if (b.visual) { b.visual = null; b.markActive = false; }
  }
  if (E.blockCols?.buffer === buffer || E.blockCols?.buffer === owner) E.blockCols = null;
  E.dotCand = null; E.countStr = ''; E.register = null; E.prefixArg = null;
}
H.cancelStaleFenceModal = () => {
  const modal = fenceModal;
  if (!modal) return false;
  if (!isFenceModal(modal.owner)) { fenceModal = null; return false; }
  if (modal.valid()) return false;
  discardFenceModal(modal.owner, modal.buffer);
  Ed.message('Fence session cancelled: its source, point or window changed');
  return true;
};
H.finishFenceModal = (view, owner, accepted, selection) => {
  if (!accepted) {
    if (fenceModal?.owner === owner || isFenceModal(view)) discardFenceModal(owner, view);
    return;
  }
  const modal = isFenceModal(owner), remember = selection && !view.visual;
  const valid = modal || remember ? Ed.captureFenceTarget() : null;
  if (remember && valid?.()) {
    selection.valid = () => valid() && Ed.excerptPoint(view, selection.mark) !== null && Ed.excerptPoint(view, selection.pt) !== null;
    rememberVisual(owner, selection);
  }
  if (!modal) {
    if (fenceModal?.owner === owner) fenceModal = null;
  } else if (valid?.()) fenceModal = { buffer: view, owner, valid };
  else discardFenceModal(owner, view);
};

/* ---------- keymaps for each state, plus per-mode auxiliary maps ---------- */
function aux(mode: string, st: string, create?: boolean) {
  const key = mode + ':' + st;
  let m = E.aux.get(key);
  if (!m && create) { m = new Ed.Keymap(`${mode}-${st}-state`); E.aux.set(key, m); }
  return m || null;
}
/* The modes whose per-state maps apply in B: the minor modes on in B, then the major mode and the
   modes it derives from. Within each state their maps come before the state's global map. */
function auxModes(b: EdBuffer) {
  const out: string[] = [];
  for (const m of Ed.minorModes.values()) if (Ed.minorOn(b, m)) out.push(m.name);
  out.push(...(Ed.modeParents.size ? Ed.modeChain(b.mode) : [b.mode]));
  return out;
}
const STATE_CHAIN: Record<EdEvilState, string[]> = { normal: ['normal', 'motion'], visual: ['visual', 'normal', 'motion'], motion: ['motion'],
  insert: ['insert'], replace: ['replace', 'insert'], emacs: ['emacs'], operator: ['operator', 'motion'] };
function mapsFor(b: EdBuffer, st: EdEvilState) {
  const out: EdKeymap[] = [], modes = auxModes(b);
  for (const s of STATE_CHAIN[st]) {
    for (const m of modes) { const a = aux(m, s, false); if (a) out.push(a); }
    const g = KM(`evil-${s}-state-map`); if (g) out.push(g);
  }
  return out;
}
H.stateMaps = b => { const st = stateOf(b); return st ? mapsFor(b, st) : []; };
const opMaps = (b: EdBuffer) => mapsFor(b, 'operator');
function modeNameOf(m: SchemeValue) {
  if (m instanceof Sym) return m.name.replace(/-map$/, '');
  if (m instanceof Ed.Keymap && m.name) return m.name.replace(/-map$/, '');
  signal('wrong-type-argument', 'expected a keymap, a major or minor mode, or global, got', m);
}
function stateTargets(states: SchemeValue, map: SchemeValue) {
  const sts = states instanceof L.Pair || states === NIL ? arr(states) : [states];
  return sts.map(s => {
    const name = s instanceof Sym ? s.name : String(s);
    if (!(STATES as string[]).includes(name)) signal('error', `Unknown Evil state: ${name}`);
    if (map === intern('global') || map === false) return KM(`evil-${name}-state-map`);
    return aux(modeNameOf(map)!, name, true);
  });
}
D('evil-define-key', 'STATE KEYMAP KEY DEF &rest BINDINGS', 'Bind KEY to DEF in STATE (a state or a list of states) for KEYMAP: a major or minor mode, its keymap, or global. A minor mode\'s keys apply while it is on and come before the major mode\'s.',
  ([states, map, ...pairs]: SchemeValue[]) => {
    for (const target of stateTargets(states, map))
      for (let k = 0; k + 1 < pairs.length; k += 2) Ed.defineKey(target!, str(pairs[k]), pairs[k + 1]);
    return false;
  });
D('evil-global-set-key', 'STATE KEY DEF', 'Bind KEY to DEF in the global keymap of STATE.', ([s, k, d]: SchemeValue[]) => { for (const m of stateTargets(s, false)) Ed.defineKey(m!, str(k), d); return d; });
D('evil-state-keymap', 'STATE', 'The global keymap of STATE.', ([s]: SchemeValue[]) => stateTargets(s, false)[0]);
D('evil-set-mode-state-map!', 'MODE STATE MAP', 'Use MAP as the auxiliary keymap for MODE in STATE, retaining the map identity.', ([mode, state, map]: SchemeValue[]) => {
  if (!(mode instanceof Sym) || !(state instanceof Sym) || !(STATES as string[]).includes(state.name) || !(map instanceof Ed.Keymap))
    return signal('wrong-type-argument', 'Expected a mode, an Evil state and a keymap');
  E.aux.set(`${mode.name}:${state.name}`, map); return map;
});

/* ---------- registers ---------- */
function publishRegister(b: EdBuffer, selection: EdClipboardSelection, entry: EdRegister) {
  if (Ed.yankState(b) !== E) return;
  const clipboard = E.frame?.backend?.clipboard, primary = !globalThis.EdCursors?.secondary();
  if (selection === 'primary' && clipboard?.primary) {
    E.registers['*'] = entry;
    if (primary) Ed.afterTextPublication(b, () => { clipboard.write('primary', entry.text); });
    return;
  }
  if (clipboard) E.registers['+'] = entry;
  if (primary) Ed.afterTextPublication(b, () => Ed.host.setClipboard(entry.text));
}
function regKey(r: SchemeValue) { return r === null || L.absent(r) ? '"' : (chr(r) ?? String(r)); }
function clipboardRegister(c: string) {
  return c === '*' && !E.frame?.backend?.clipboard?.primary ? '+' : c;
}
function regGet(r?: SchemeValue): EdRegister | null {
  const c = regKey(r), b = cur(), { registers, killRing } = Ed.yankState(b);
  switch (c) {
    case '"': return registers['"'] || (killRing[0] ? { text: killRing[0], type: 'char' } : null);
    case '_': return { text: '', type: 'char' };
    case '/': return E.search.pattern ? { text: E.search.pattern, type: 'char' } : null;
    case ':': return E.lastEx ? { text: E.lastEx, type: 'char' } : null;
    case '%': return { text: (E.win || b).file || (E.win || b).name, type: 'char' };
    case '*': case '+': return E.frame?.backend?.clipboard ? registers[clipboardRegister(c)] || null : registers['+'] || registers['"'] || null;
    default: return registers[/[A-Z]/.test(c) ? c.toLowerCase() : c] || null;
  }
}
function checkYankRegister(c: string) {
  if (!/^["_\-+*a-zA-Z0-9]$/.test(c)) signal('error', `Invalid register: ${c}`);
}
function publishYank(b: EdBuffer, f: () => void) {
  // Cursor visits already own private registers and delay clipboard output.
  if (globalThis.EdCursors?.replaying()) f(); else Ed.afterMappedEdit(b, f);
}
D('evil--prepare-delete-yank', 'TEXT TYPE REGISTER', 'Capture a delete yank. Call the returned procedure after the deletion succeeds.', ([text, type, r]: SchemeValue[]) => {
  const b = cur(), value = str(text), kind = yankKind(type), key = regKey(r);
  checkYankRegister(key);
  return () => {
    // A deletion of nothing leaves the registers alone.
    if (key !== '_' && (value || kind === 'line')) publishYank(b, () => storeYank(b, value, kind, key, true));
    return false;
  };
});
function storeYank(b: EdBuffer, text: string, type: EdRegister['type'], c: string, isDelete: boolean) {
  const { registers } = Ed.yankState(b);
  if (type === 'line' && !text.endsWith('\n')) text += '\n';
  const taken: EdRegister = { text, type };
  let entry = taken;
  if (c !== '"') {
    if (/[A-Z]/.test(c)) {
      const lc = c.toLowerCase(), old = registers[lc];
      if (old) {
        const lineish = old.type === 'line' || type === 'line';
        entry = { text: lineish ? (old.text.endsWith('\n') ? old.text : old.text + '\n') + text : old.text + text,
          type: lineish ? 'line' : old.type };
      }
      registers[lc] = entry;
    } else registers[clipboardRegister(c)] = entry;
    if (c === '+' || c === '*') publishRegister(b, c === '+' ? 'clipboard' : 'primary', entry);
  }
  // Deleted lines are in register 1 also when a register was named for them.
  if (isDelete && (type === 'line' || text.includes('\n'))) {
    for (let k = 9; k > 1; k--) {
      const last = registers[String(k - 1)];
      if (last) registers[String(k)] = last; else delete registers[String(k)];
    }
    registers['1'] = taken;
  } else if (c === '"') registers[isDelete ? '-' : '0'] = taken;
  registers['"'] = entry;
  Ed.pushKill(entry.text, b);
  if (c === '"') publishRegister(b, 'clipboard', entry);
}
D('evil-set-register', 'REGISTER TEXT &optional TYPE', 'Store TEXT in REGISTER.', ([r, t, ty]: SchemeValue[]) => {
  const c = regKey(r); const e = { text: str(t), type: ty instanceof Sym ? ty.name : 'char' };
  Ed.yankState().registers[/[A-Z]/.test(c) ? c.toLowerCase() : clipboardRegister(c)] = e;
  if (c === '"') Ed.pushKill(e.text);
  else if ((c === '+' || c === '*') && E.frame?.backend?.clipboard) publishRegister(cur(), c === '+' ? 'clipboard' : 'primary', e);
  return t;
});
/* Emacs kills feed the unnamed register, so p pastes what C-k killed. */
{
  for (const name of ['kill-new', 'kill-append']) {
    const kill = L.toFn(intern(name));
    D(name, kill.params!, kill.doc!, (a: SchemeValue[]) => {
      const b = cur(), r = kill(a);
      publishYank(b, () => {
        const { killRing, registers } = Ed.yankState(b);
        const entry = { text: killRing[0], type: 'char' };
        registers['"'] = entry;
        if (E.frame?.backend?.clipboard) registers['+'] = entry;
      });
      return r;
    });
  }
}

/* Desktop grants and fallback policy belong here. Return only data so an
   interrupted Scheme caller never commits an edit from an abandoned read. */
function putRegisterData(r: SchemeValue, readDefault: SchemeValue, suspend: boolean) {
  const c = regKey(r), local = regGet(r);
  const row = (entry: EdRegister | null): SchemeValue => entry ? [entry.text, intern(entry.type)] : false;
  const stored = readDefault === intern('stored'), implicit = !stored && truthy(readDefault) && L.absent(r);
  const clipboard = E.frame?.backend?.clipboard;
  if (stored || (implicit && (globalThis.EdCursors?.replaying() || Ed.yankState() !== E || Ed.inBufferEditPlan())) || !clipboard || (!implicit && c !== '+' && c !== '*')) return row(local);
  if (!suspend) return signal('cannot-block', 'Reading a desktop register requires a cooperative command');
  return Ed.display.readClipboard(c === '*' && clipboard.primary ? 'primary' : 'clipboard', text => {
    if (!text || (implicit && text === Ed.host.clipboard)) return row(implicit ? local : null);
    return row(local?.text === text ? local : { text, type: 'char' });
  });
}
const putRegister = D<SchemeProcedure>('evil-read-register', 'REGISTER [DESKTOP-DEFAULT]', 'Read #(TEXT TYPE) from REGISTER, or #f if empty. System registers require the desktop grant unless DESKTOP-DEFAULT is stored. #t lets an unspecified register try the desktop before falling back to the unnamed register.', ([r, d]: SchemeValue[]) =>
  putRegisterData(r, d, false) as SchemeValue);
putRegister.gen = function* ([r, d]) {
  const row = putRegisterData(r, d, L.S.canSuspendHere());
  return row instanceof Promise ? (yield new L.S.Block(row, 'evil-read-register')) as SchemeValue : row;
};
function yankKind(type: SchemeValue) {
  if (type !== intern('char') && type !== intern('line') && type !== intern('block'))
    return signal('wrong-type-argument', 'Expected char, line or block register text', type);
  return (type as SchemeSym).name;
}
D('evil-store-yank!', 'TEXT TYPE REGISTER [DELETE]', 'Store typed TEXT in REGISTER using automatic yank or DELETE registers, updating the kill ring and permitted clipboard selections.', ([text, type, r, del]: SchemeValue[]) => {
  const value = str(text), kind = yankKind(type), key = regKey(r), deleted = truthy(del);
  checkYankRegister(key);
  if (key === '_') return false;
  const b = cur();
  publishYank(b, () => storeYank(b, value, kind, key, deleted));
  return false;
});

/* ---------- interactive codes used by evil.el ---------- */
const sc = Ed.specCodes;
sc.c = async () => [E.prefixArg === null ? false : Ed.prefixNumeric(E.prefixArg)];
sc.x = async () => {
  if (E.ex && E.ex.arg && /^[a-zA-Z0-9"\-_+*](\s|$)/.test(E.ex.arg)) return [L.mkchar(E.ex.arg)];
  return [E.register ? L.mkchar(E.register) : false];
};
sc.C = async () => { const r = await Ed.readChar(''); return [r]; };
sc['edit-char'] = async () => {
  const target = L.call('capture-buffer-edit-target', []);
  return [await Ed.readChar(''), target];
};
/* The pair character of a surround, and for f the name of the function to call, read from the minibuffer. */
async function surroundChar(): Promise<SchemeValue[]> {
  const c = await Ed.readChar('');
  return [c, chr(c) === 'f' ? await Ed.readMini('Function: ', '') : false];
}
sc.surround = surroundChar;
sc.R = async () => { const [b, e, t] = await readRange(); return [b + 1, e + 1, intern(t)]; };
sc.r = async () => { const [b, e] = await readRange(); return [b + 1, e + 1]; };
sc.a = async () => [E.ex && E.ex.arg ? E.ex.arg : false];
/* In a file name % is this buffer's file and # the last one's, with Vim's modifiers :p :h :t :r :e; \% and \# are the characters.
   The # before the port in /ssh:HOST#PORT: is none of these. */
sc.f = async () => {
  const arg = E.ex?.arg;
  if (!arg) return [false];
  return [arg.replace(/^\/ssh:(?:\[[^\]/]*\]|[^/:[\]\\])*:|\\([%#])|([%#])((?::[phtre])*)/g, (all, plain: string | undefined, mark: string | undefined, modifiers: string) => {
    if (!mark) return plain ?? all;
    return modifiedBy(markedBuffer(mark).file!, modifiers);
  })];
};
function markedBuffer(mark: string) {
  const b = mark === '%' ? cur() : L.call('%last-file-buffer', []) as EdBuffer | false;
  return b && b.file ? b : signal('user-error', mark === '%' ? 'E499: No file name for %' : 'E194: No alternate file name for #') as never;
}
const modifiedBy = (name: string, modifiers: string) => (modifiers.match(/(:e)+|:[phtr]/g) ?? []).reduce(modifiedName, name);
function modifiedName(name: string, modifier: string) {
  const tail = name.slice(name.lastIndexOf('/') + 1), parts = tail.split(/(?<=[^.].*)\./s);
  switch (modifier) {
    case ':p': return name;
    case ':h': return H.remoteFiles?.isPath(name) ? H.remoteFiles.parent(name) : name === tail ? '.' : name.slice(0, -tail.length - 1) || '/';
    case ':t': return tail;
    case ':r': return parts.length > 1 ? name.slice(0, -parts.at(-1)!.length - 1) : name;
    default: return parts.slice(1).slice(-modifier.length / 2).join('.'); // one :e is the last extension, :e:e the last two
  }
}
/* In a shell line % and # are those files where the mark is a word by itself, bare or in quotes, or with an ending
   (%.bak), or has modifiers (%:r.o, /tmp/%:t): not in date +%F, 100% or printf "%s". \% and \# are the characters.
   The name goes in as one quoted word, always outside the line's own quotes. That needs to know what they enclose,
   so after what this reader does not follow (LOST, or a comment) a mark is refused, not guessed. And quotes hold for
   one reader only: arithmetic, eval, ssh or make read the name once more. So a name is refused, too, unless every
   character of it is known to be harmless there (PLAIN; for make without the blank, as its rules quote no name). */
const MODIFIED = String.raw`((?::[phtre])+)(?![\p{L}\p{N}_])`;
const BARE_MARK = new RegExp(String.raw`([%#])(?:${MODIFIED}|(?=$|[\s;|&<>()"'\x60}\]]|\.\p{L}))`, 'yu');
const QUOTED_MARK = new RegExp(String.raw`(["'])([%#])(?:${MODIFIED}|(?=\1))`, 'yu');
const MARK_IN_WORD = new RegExp('([%#])' + MODIFIED, 'yu');
const PLAIN = /[^\p{L}\p{M}\p{N}_./+:@, -]/u, PLAIN_FOR_MAKE = /^[-+@]|[^\p{L}\p{M}\p{N}_./+:@,-]/u;
const LOST = /`|\$'|\$?\(\(|\$\[|<<|\$\{(?!\w+\})|\w\[(?![^\s\]=(<>;|&]*\])|\[\[\s/y, LOST_IN_QUOTES = /`|\$[([]|\$\{(?!\w+\})/y;
function shellLine(line: string, plain = PLAIN) {
  const at = (re: RegExp, i: number) => { re.lastIndex = i; return re.exec(line); };
  let out = '', quote = '', start = true, lost = false;
  for (let i = 0; i < line.length;) {
    const c = line[i], next = line[i + 1];
    const quoted = !quote && start ? at(QUOTED_MARK, i) : null, mark = quoted ?? at(!quote && start ? BARE_MARK : MARK_IN_WORD, i);
    if (mark) {
      const [sign, modifiers = ''] = mark.slice(quoted ? 2 : 1);
      if (lost) return signal('user-error', `Cannot quote the file name for ${sign} safely after what stands before it: put it earlier in the line, or type \\${sign} for the character`) as never;
      let name = modifiedBy(shellFile(sign), modifiers);
      if (!name) return signal('user-error', `The file name for ${sign}${modifiers} is empty`) as never;
      const odd = plain.exec(name)?.[0];
      if (odd) return signal('user-error', `The file name for ${sign} has ${odd === ' ' ? 'a blank' : /[^\p{L}\p{M}\p{N}\p{P}\p{S}]/u.test(odd) ? 'a special character' : odd} in it, which another program may read as more than a name: type the name by hand`) as never;
      // At the start of a word a name is no option (-x, +x) and no list of options (@x).
      if (start && !quote) name = name.replace(/^[-+@]/, './$&');
      out += `${quote}'${name}'${quote}`;
      i += mark[0].length; start = false;
      if (quoted && line[i] === quoted[1]) i++;
      else if (quoted) { quote = quoted[1]; out += quote; }
      continue;
    }
    if (c === '\\' && (quote !== "'" || next === '%' || next === '#')) {
      if (next === '\n') lost = true; // the shell takes both away and reads on: # may begin a comment, $ a quote
      // Outside quotes the shell takes the backslash of \# away itself; without it a comment would begin.
      out += next === '%' || next === '#' && quote ? next : line.slice(i, i + 2);
      i += 2; start = false; continue;
    }
    if (quote !== "'" && at(quote ? LOST_IN_QUOTES : LOST, i) || !quote && start && c === '#') { lost = true; quote = ''; }
    else if (quote === c) quote = '';
    else if (!quote && !lost && (c === '"' || c === "'")) quote = c;
    start = /[\s=<>();|&]/.test(c) || lost && /["'`]/.test(c);
    out += c; i++;
  }
  return out;
}
/* The path of that file for a program on this machine. */
function shellFile(mark: string): string {
  const b = markedBuffer(mark), files = Ed.host.files, file = b.file!;
  if (H.remoteFiles?.isPath(file)) return signal('user-error', `${mark} is a file on an SSH host: a command here cannot open it`) as never;
  if (!b.shared) return files ? files.resolve(file) : file;
  if (!files || !H.localDaemonFiles || !H.servedRoot) return signal('user-error', `${mark} is a file on the machine of edwind: a command here cannot open it`) as never;
  return files.resolve(`${H.servedRoot}/${file}`);
}
sc.sh = async () => [E.ex?.arg ? shellLine(E.ex.arg) : false];
sc.make = async () => [E.ex?.arg ? shellLine(E.ex.arg, PLAIN_FOR_MAKE) : false];
/* A file, or a shell line after !. A file whose own name begins with ! is still a file. */
sc.fsh = async () => {
  const arg = E.ex?.arg;
  if (arg?.[0] === '!') return ['!' + shellLine(arg.slice(1))];
  const [name] = await sc.f();
  return [typeof name === 'string' && name[0] === '!' ? './' + name : name];
};
/* A file to show: # by itself is the last buffer, which may be a page without a file. */
sc.F = async () => E.ex?.arg === '#' ? [L.call('%last-file-buffer', []) || signal('user-error', 'E23: No alternate file')] : sc.f();
sc['!'] = async () => [bool(E.ex && E.ex.bang)];
sc.L = async () => { const r = exRange(false); return [r[0] + 1, r[1] + 1]; };
sc['%'] = async () => { const r = exRange(true); return [r[0] + 1, r[1] + 1]; };
sc['%?'] = async () => E.ex?.lines ? sc['%']() : [false, false];
function exRange(whole: boolean): [number, number] {
  const b = cur(), t = b.rope;
  const accessible = (s: number, e: number): [number, number] => [Ed.clampPoint(b, s), Ed.clampPoint(b, e)];
  if (E.ex?.lines) {
    let [l1, l2] = E.ex.lines;
    if (E.ex.owner !== b && b.excerpt?.source === E.ex.owner) {
      const bounds = Ed.excerptBounds(b);
      if (!bounds) return signal('user-error', 'Fence command cancelled: its source or window changed') as never;
      const first = lineNo(E.ex.owner.rope, bounds.start);
      l1 = Math.max(1, l1 - first + 1);
      l2 = Math.min(lineNo(t, t.length), l2 - first + 1);
      if (l1 > l2) return signal('user-error', 'E16: Ex range is outside the fence body') as never;
    }
    return accessible(lineStartOf(t, l1), Math.min(t.length, eol(t, lineStartOf(t, l2)) + 1));
  }
  if (whole) return accessible(0, t.length);
  const s = bol(t, b.pt), e = eol(t, b.pt); return accessible(s, Math.min(t.length, e + 1));
}

/* ---------- the operator-pending reader ---------- */
/* In :g … :norm a key that fails is counted; a quiet quit is for keys that end within a command. */
function noMotion(keys: string): never {
  if (Ed.inBufferEditPlan()) return signal('user-error', `${keys} is undefined`) as never;
  Ed.ding(); return Ed.quietQuit();
}
class OpDone { }
E.OpDone = OpDone;
function isTextObject(cmd: SchemeValue) { return truthy(get(cmd, 'evil-text-object')); }
function motionType(cmd: SchemeValue) { const t = get(cmd, 'evil-motion-type'); return t instanceof Sym ? t.name : 'exclusive'; }
function firstNonBlank(t: EdText, p: number) { let k = bol(t, p); for (let c = t.charAt(k); c === ' ' || c === '\t'; c = t.charAt(++k)); return k; }
/* A folded line (markdown-outline.ts keeps b.folds) counts with its hidden part: in Vim an operator takes a closed
   fold as a whole, whether it comes from dd, a motion (dj) or Visual-line (Vd). */
const lineEndWithFold = (b: EdBuffer, e: number) => H.foldEnd && b.folds && b.folds.length ? H.foldEnd(b, e) : e;
const editLineRanges = (cmd: SchemeValue) => cmd !== intern('evil-yank') && cmd !== intern('evil-yank-whole-lines');
function listWholeLines(b: EdBuffer, first: number, last: number, count = 1) {
  return Ed.resolveListLineRange(b, (t, offset, owner) => {
    let end = last + offset;
    if (owner.rope !== t || !owner.folds?.length || !H.foldEnd) {
      end = Math.min(t.length, eol(t, t.lineStart(t.lineOf(end) + count - 1)) + 1);
    } else {
      for (let i = 0; i < count && end < t.length; i++)
        end = Math.min(t.length, lineEndWithFold(owner, eol(t, end)) + 1);
    }
    return [bol(t, first + offset), end];
  }, [first, last]);
}
function listLineEnd(b: EdBuffer, count: number) {
  return Ed.resolveListLineRange(b, (t, offset) => {
    const p = b.pt + offset, e = eol(t, t.lineStart(t.lineOf(p) + count - 1));
    return [p, Ed.physicalContentEnd(t, e)];
  });
}
D('evil--list-whole-lines', 'BEG COUNT [LAST]', 'Range of complete lines in the active list hit, or #f outside a list.', ([beg, count, last]: SchemeValue[]) => {
  const first = num(beg) - 1, r = listWholeLines(cur(), first, L.absent(last) ? first : num(last) - 1, num(count));
  return r ? listOf([r[0] + 1, r[1] + 1]) : false;
});
D('evil--list-line-end', 'COUNT', 'Natural line end for an edit in a list, or #f outside a list.', ([count]: SchemeValue[]) => {
  const r = listLineEnd(cur(), num(count)); return r ? r[1] + 1 : false;
});
D('evil--list-line-delete-start', 'BEG END', 'Include the preceding line break only for a real unterminated EOF in a list.', ([s, e]: SchemeValue[]) => {
  const b = cur(), beg = num(s) - 1, end = num(e) - 1;
  const r = Ed.resolveListLineRange(b, (t, offset) => {
    const a = bol(t, beg + offset), z = Math.min(t.length, eol(t, Math.max(a, end + offset - 1)) + 1);
    const start = a > 0 && z === t.length && t.charCodeAt(z - 1) !== 10 ? Ed.physicalContentEnd(t, a - 1) : a;
    return [start, z];
  }, [beg, end]);
  return r ? r[0] + 1 : false;
});
function lineRange(b: EdBuffer, count: number | null, editing: boolean): EdRange {
  const range = editing && listWholeLines(b, b.pt, b.pt, count || 1);
  if (range) return [...range, 'line'];
  const t = b.rope, beg = Ed.clampPoint(b, bol(t, b.pt));
  let end = beg;
  for (let i = 0; i < (count || 1); i++) { const e = lineEndWithFold(b, eol(t, end)); end = Ed.clampPoint(b, e < t.length ? e + 1 : e); if (e >= (b.restriction?.e ?? t.length)) break; }
  return [beg, end, 'line'];
}
function normalize(b: EdBuffer, s: number, e: number, type: string, editing: boolean): EdRange {
  const t = b.rope;
  let beg = Math.min(s, e), end = Math.max(s, e);
  if (type === 'inclusive') {
    beg = graphemeEdge(b, beg, false);
    end = end >= Ed.physicalContentEnd(t, eol(t, end)) ? graphemeEdge(b, end, false) : graphemeEdge(b, end, true);
  } else if (type === 'exclusive' && end > beg && t.at(end - 1) === '\n' && lineNo(t, end) > lineNo(t, beg)) {
    if (beg <= firstNonBlank(t, beg)) type = 'line';
    end = Ed.physicalContentEnd(t, end - 1);
  }
  if (type === 'line') {
    const r = editing && listWholeLines(b, beg, end);
    if (r) return [...r, 'line'];
    beg = bol(t, beg);
    const le = lineEndWithFold(b, eol(t, end)); end = le < t.length ? le + 1 : le;
  }
  if (type === 'block') end = graphemeEdge(b, end, true);
  const a = Ed.clampPoint(b, beg), z = Ed.clampPoint(b, end);
  if ((a !== beg && graphemeEdge(b, a, false) !== a) || (z !== end && graphemeEdge(b, z, false) !== z))
    return signal('user-error', 'The accessible operator range splits a grapheme');
  return [a, z, type];
}
async function readRange(): Promise<EdRange> {
  const b = cur(), st = stateOf(b);
  const opSym = E.thisCommand, editing = editLineRanges(opSym);
  if (E.ex) { const [s, e] = exRange(false); return [s, e, 'line']; }
  if (st === 'visual') return visualRange(b, true, editing);
  if (st === null || st === 'emacs' || st === 'insert') {
    if (b.mark === null) signal('user-error', 'The mark is not set now, so there is no region');
    return [Math.min(b.pt, b.mark!), Math.max(b.pt, b.mark!), 'exclusive'];
  }
  const opKeys = E.thisKeys ? E.thisKeys.split(' ') : [];
  const count1 = E.prefixArg === null ? null : Ed.prefixNumeric(E.prefixArg);
  setState(b, 'operator');
  E.opShow = opKeys.join('');
  try { return await Ed.withKeyOrigin(() => readOperatorMotion(b, opSym, opKeys, count1, editing)); }
  finally {
    if (stateOf(b) === 'operator') b.evilState = 'normal';
    E.opShow = ''; E.prefixArg = null;
  }
}
async function readOperatorMotion(b: EdBuffer, opSym: SchemeValue, opKeys: string[], count1: number | null, editing: boolean): Promise<EdRange> {
  let count2 = '', forced: string | null = null, seq = '';
  for (;;) {
    const k = await Ed.nextKey();
    if (k === 'ESC' || k === 'C-g') Ed.quietQuit();
    if (!seq) {
      if (/^[1-9]$/.test(k) || (k === '0' && count2)) { count2 += k; E.opShow += k; continue; }
      if (!Ed.inBufferEditPlan() && opSym === intern('evil-delete') && opKeys.join(' ') === 'd' &&
          (k === 'o' || k === 'p') && E.sel && globalThis.EdSideDiff?.active(E.sel)) {
        L.call(k === 'o' ? 'diff-take-change' : 'diff-push-change', []);
        throw new OpDone();
      }
      if (k === 'v' || k === 'V' || k === 'C-v') { forced = ({ v: 'char', V: 'line', 'C-v': 'block' } as Record<string, string>)[k]; E.opShow += k; continue; }
    }
    seq = seq ? seq + ' ' + k : k;
    E.opShow += k.length > 1 ? `<${k}>` : k;
    const count = count1 === null && !count2 ? null : (count1 || 1) * (+count2 || 1);
    if (seq === opKeys.join(' ') || (opKeys.length > 1 && seq === opKeys[opKeys.length - 1])) return lineRange(b, count, editing);
    const def = Ed.lookupWith(opMaps(b), seq);
    if (def === Ed.PREFIX) continue;
    if (def === undefined) noMotion(E.opShow!);
    Ed.requireLocalReplay(def as SchemeValue);
    if (truthy(get(def as SchemeValue, 'evil-surround-edit'))) { await surroundEdit(b, opSym, count); throw new OpDone(); }
    return await motionRange(b, def as SchemeValue, count, forced, opSym);
  }
}
/* ys{motion}{char}, ds{char} and cs{old}{new}: the s after an operator means surround. ys takes a count before
   its motion (ys2e), as the operator does (2ysiw), and . repeats it although y alone is not repeated. */
async function surroundEdit(b: EdBuffer, opSym: SchemeValue, count: number | null) {
  const name = opSym instanceof Sym ? opSym.name : '';
  if (name === 'evil-delete') { const c = await Ed.readChar(''); L.call('evil-surround-delete', [c]); return; }
  if (name === 'evil-change') {
    // both characters are read, so the new one never runs as a command, but the pair is found before f asks
    // for a function name
    const o = await Ed.readChar(''), c = await Ed.readChar('');
    if (!truthy(L.call('evil--surround-bounds', [o]))) signal('user-error', `No surrounding ${chr(o)}`);
    L.call('evil-surround-change', [o, c, chr(c) === 'f' ? await Ed.readMini('Function: ', '') : false]);
    return;
  }
  // yank (or any other operator): read a count, a motion or text object, then the pair character
  let seq = '', forced: string | null = null, count2 = '';
  for (;;) {
    const k = await Ed.nextKey();
    if (k === 'ESC' || k === 'C-g') Ed.quietQuit();
    if (!seq && (/^[1-9]$/.test(k) || (k === '0' && count2))) { count2 += k; E.opShow += k; continue; }
    if (!seq && (k === 'v' || k === 'V')) { forced = k === 'v' ? 'char' : 'line'; continue; }
    seq = seq ? seq + ' ' + k : k;
    E.opShow += k;
    const n = count === null && !count2 ? null : (count || 1) * (+count2 || 1);
    let range: EdRange;
    if (seq === 's') range = lineRange(b, n, editLineRanges(opSym));
    else {
      const def = Ed.lookupWith(opMaps(b), seq);
      if (def === Ed.PREFIX) continue;
      if (def === undefined) noMotion(E.opShow!);
      // ysw wraps as cw changes: the word without the blanks after it, as evil-surround does
      range = await motionRange(b, def as SchemeValue, n, forced, intern('evil-change'));
    }
    const [bg, en, ty] = range;
    const [c, fname] = await surroundChar();
    L.call('evil--surround-insert', [bg + 1, en + 1, intern(ty), c, fname, false]);
    if (E.dotCand && E.dotCand.buf === b) E.dotCand.cmd = intern('evil-surround-region');
    return;
  }
}
/* Vim's :help d-special: d over several lines with only blanks before its start and after its end deletes whole lines. */
function wholeLineDelete(b: EdBuffer, range: EdRange, forced: string | null, opSym: SchemeValue, editing: boolean): EdRange {
  const t = b.rope, [s, e, type] = range;
  if (opSym !== intern('evil-delete') || forced !== null || type === 'line' || type === 'block' || s > firstNonBlank(t, s)) return range;
  const end = Ed.physicalContentEnd(t, eol(t, e));
  let k = e; while (k < end && (t.at(k) === ' ' || t.at(k) === '\t')) k++;
  return k === end && lineNo(t, s) < lineNo(t, e) ? normalize(b, s, e, 'line', editing) : range;
}
let operatorMotionPublication: SchemeValue = false;
async function motionRange(b: EdBuffer, def: SchemeValue, count: number | null, forced: string | null, opSym: SchemeValue): Promise<EdRange> {
  let cmd = def;
  const start = b.pt;
  const editing = editLineRanges(opSym);
  if (editing && cmd === intern('evil-end-of-line') && forced === null) {
    const r = listLineEnd(b, count || 1);
    if (r) return [...r, 'exclusive'];
  }
  if (opSym === intern('evil-change') && cmd instanceof Sym) {
    const ch = b.rope.at(b.pt);
    const big = cmd === intern('evil-forward-WORD-begin');
    if (ch !== undefined && !/\s/.test(ch) && (big || cmd === intern('evil-forward-word-begin'))) {
      // cw is ce, except that, as in Vim, point on a word's last character counts that word as the first of
      // the count: cw there changes the one character, c2w goes on to the next word's end
      cmd = intern(big ? 'evil-forward-WORD-end' : 'evil-forward-word-end');
      const next = graphemeEdge(b, start, true);
      if (next >= b.rope.length || runBoundary(b.rope, start, next + 1, big) === next) {
        if ((count ?? 1) <= 1) return [start, next, 'exclusive'];
        count = (count as number) - 1;
      }
    }
  }
  E.prefixArg = count;
  if (isTextObject(cmd)) {
    const r = arr(await Ed.callInteractively(cmd));
    b.pt = start;
    if (r.length < 2) Ed.quietQuit();
    let type = r[2] instanceof Sym ? r[2].name : 'exclusive';
    if (forced === 'line') type = 'line'; else if (forced === 'char' && type === 'line') type = 'exclusive';
    const [s, e] = [(r[0] as number) - 1, (r[1] as number) - 1];
    return type === 'line' ? normalize(b, s, Math.max(s, e - 1), 'line', editing)
      : wholeLineDelete(b, [Math.min(s, e), Math.max(s, e), type === 'inclusive' ? 'exclusive' : type], forced, opSym, editing);
  }
  const savedType = L.get('evil-this-type'), savedPublication = L.get('evil--motion-publication');
  let dyn: SchemeValue, publication: SchemeValue;
  L.set('evil-this-type', false);
  L.set('evil--motion-publication', true);
  try {
    await Ed.callInteractively(cmd);
    dyn = L.get('evil-this-type');
    publication = L.get('evil--motion-publication');
  } finally {
    L.set('evil-this-type', savedType);
    L.set('evil--motion-publication', savedPublication);
  }
  const end = b.pt; b.pt = start;
  let type = dyn instanceof Sym ? dyn.name : motionType(cmd);
  if (forced === 'line') type = 'line';
  else if (forced === 'block') type = 'block';
  else if (forced === 'char') type = type === 'line' ? 'exclusive' : type === 'exclusive' ? 'inclusive' : 'exclusive';
  if (type === 'block') E.blockCols = null;
  const range = wholeLineDelete(b, normalize(b, start, end, type, editing), forced, opSym, editing);
  if (publication !== true && !globalThis.EdCursors?.secondary()) operatorMotionPublication = publication;
  return range;
}

/* ---------- visual selections ---------- */
// Match the grid's code-point widths, but never project a rectangle through
// the middle of a grapheme. Ordinary ASCII needs neither a copy nor ICU.
let graphemes: Intl.Segmenter | undefined;
// Both sides of an ordinary ASCII gap are independent clusters (except CRLF).
// Ask ICU about other gaps, but cut at nearby independent gaps when possible.
function asciiGraphemeGap(t: EdText, p: number) {
  const l = t.charCodeAt(p - 1), r = t.charCodeAt(p);
  return l < 128 && r < 128 && !(l === 13 && r === 10);
}
const graphemeRows = new WeakMap<EdBuffer, { text: EdText; version: number; start: number; end: number; segments: Intl.Segments }>();
function graphemeEdge(b: EdBuffer, p: number, after: boolean, maxRow = Infinity): number {
  const t = b.rope;
  if (p === t.length || !after && !p) return p;
  const gap = after ? p + 1 : p;
  if (gap === t.length) return gap;
  const left = t.charCodeAt(gap - 1), right = t.charCodeAt(gap);
  if (left < 128 && right < 128) return left === 13 && right === 10 ? gap + (after ? 1 : -1) : gap;
  let row = graphemeRows.get(b);
  if (!row || row.text !== t || row.version !== b.ver || p < row.start || p >= row.end || row.end - row.start > maxRow) {
    const line = t.lineOf(p), bol = t.lineStart(line), eol = line <= t.newlines() ? t.lineStart(line + 1) : t.length;
    let start = p, end = p + 1;
    const left = Math.max(bol, p - 128), right = Math.min(eol, p + 128);
    while (start > left && !asciiGraphemeGap(t, start)) start--;
    while (end < right && !asciiGraphemeGap(t, end)) end++;
    // Don't segment unbounded Unicode context in small pieces: RI parity, ZWJ
    // sequences and combining runs may depend on arbitrarily distant text.
    if (start === left && left !== bol) start = bol;
    if (end === right && right !== eol) end = eol;
    if (end - start > maxRow) return signal('user-error', 'Text too large to locate a grapheme safely');
    const segments = (graphemes ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' })).segment(t.slice(start, end));
    graphemeRows.set(b, row = { text: t, version: b.ver, start, end, segments });
  }
  const part = row.segments.containing(p - row.start)!;
  return row.start + part.index + (after ? part.segment.length : 0);
}
D('grapheme-start-position', 'POSITION [MAX-ROW]', 'Return the start of the grapheme at POSITION, without moving point. Existing gaps between graphemes are unchanged. Refuse when Unicode segmentation needs a row larger than MAX-ROW UTF-16 units.', ([position, maxRow]: SchemeValue[]) => {
  const b = cur(), p = graphemeEdge(b, displayGap(b, position), false, L.absent(maxRow) ? Infinity : displayGoal(maxRow));
  if (p < (b.restriction?.s ?? 0)) return signal('user-error', 'The accessible range splits a grapheme');
  return p + 1;
});
const complexGrapheme = /[^\x00-\x7f]|\r\n/;
D('grapheme-offset-position', 'POSITION COUNT LIMIT [EXACT?]', 'Walk COUNT graphemes from POSITION toward LIMIT without moving point. Stop at the last complete unit; return #f on a short walk when EXACT? is true.', ([position, count, bound, exact]: SchemeValue[]) => {
  const b = cur(), n = num(count), limit = displayGap(b, bound);
  let p = displayGap(b, position);
  if (n > 0 && p > limit || n < 0 && p < limit) return signal('args-out-of-range', position, bound);
  const end = p + n, text = b.rope.flat;
  if (text != null && Math.abs(n) >= 64 && (n < 0 ? end >= limit : end <= limit) &&
      !complexGrapheme.test(text.slice(Math.max(0, Math.min(p, end) - 1), Math.max(p, end) + 1)))
    return end + 1;
  for (let left = Math.abs(n); left; left--) {
    const next = p === limit ? p : n < 0 ? graphemeEdge(b, p - 1, false) : graphemeEdge(b, p, true);
    if (p === next || (n < 0 ? next < limit : next > limit)) return truthy(exact) ? false : p + 1;
    p = next;
  }
  return p + 1;
});
D('evil--overwrite-characters', 'STRING CHAR', 'STRING with every grapheme but the line breaks replaced by CHAR.', ([text, c]: SchemeValue[]) => {
  let out = '';
  for (const { segment } of (graphemes ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' })).segment(str(text)))
    out += segment.endsWith('\n') ? segment : chr(c);
  return out;
});
function scanCells(t: EdText, p: number, end: number, col: number, goal: number, stop = end, roundUp = false): [number, number] {
  let segments: Iterator<Intl.SegmentData> | undefined;
  while (p < end && p < stop && col < goal) {
    const cp = t.charCodeAt(p);
    let size = 1, width = cp === 9 ? 8 - col % 8 : cp < 32 || cp === 127 ? 2 : 1;
    if (segments || cp >= 128 || p + 1 < end && t.charCodeAt(p + 1) >= 128) {
      segments ??= (graphemes ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' })).segment(t.slice(p, end))[Symbol.iterator]();
      const cluster: string = segments.next().value.segment;
      size = cluster.length;
      if (cp >= 32 && cp !== 127) width = Math.max(1, Ed.display.strWidth(cluster));
    }
    if (!roundUp && (p + size > stop || col + width > goal)) break;
    p += size; col += width;
  }
  return [p, col];
}
function cellColumn(t: EdText, p: number) {
  const ls = bol(t, p), end = Ed.physicalContentEnd(t, eol(t, p));
  return scanCells(t, ls, end, 0, Infinity, Math.min(end, p))[1];
}
function blockSpan(t: EdText, ls: number, le: number, c1: number, c2: number): [number, number] {
  const [a, col] = scanCells(t, ls, le, 0, c1);
  return [a, scanCells(t, a, le, col, c2 + 1, le, true)[0]];
}
/* The first and last column of the block with the corners MARK and POINT. It goes to the far side of the character in its
   right corner, a tab for example; where both are in one column, of the lower one. */
function blockColumns(b: EdBuffer, mark: number, point: number): [number, number] {
  const t = b.rope, cm = cellColumn(t, mark), cp = cellColumn(t, point);
  if (visualToEol.has(b)) return [cm, Infinity];
  const right = cm === cp ? Math.max(mark, point) : cm > cp ? mark : point;
  return [Math.min(cm, cp), Math.max(cm, cp, cellColumn(t, graphemeEdge(b, right, true)) - 1)];
}
function visualBounds(b: EdBuffer): EdRange {
  const t = b.rope, a = b.mark ?? b.pt, p = b.pt, s = Math.min(a, p), e = Math.max(a, p);
  if (b.visual === 'line')
    return [Ed.clampPoint(b, bol(t, s)), Ed.clampPoint(b, Math.min(t.length, lineEndWithFold(b, eol(t, e)) + 1)), 'line'];
  if (b.visual === 'block') {
    const source = Ed.inlineSource(b);
    if (source) return inlineBlockBounds(b, source, a, p);
    const [c1, c2] = blockColumns(b, a, p);
    const l1 = bol(t, s), l2 = bol(t, e);
    const beg = scanCells(t, l1, Ed.physicalContentEnd(t, eol(t, l1)), 0, c1)[0];
    const le = Ed.physicalContentEnd(t, eol(t, l2)), end = scanCells(t, l2, le, 0, c2 + 1, le, true)[0];
    E.blockCols = { buffer: b, beg, end, c1, c2, l1, l2 };
    return [beg, Math.max(beg, end), 'block'];
  }
  return [graphemeEdge(b, s, false), Ed.clampPoint(b, graphemeEdge(b, e, true)), 'inclusive'];
}
function inlineBlockBounds(b: EdBuffer, source: EdBuffer, a: number, p: number): EdRange {
  E.blockCols = null;
  const outside = () => signal('user-error', 'The displayed block crosses the logical fence body');
  const x = Ed.excerptSourcePoint(b, a), y = Ed.excerptSourcePoint(b, p), t = source.rope;
  if (x === null || y === null) return outside();
  const [c1, c2] = blockColumns(source, x, y);
  const l1 = bol(t, Math.min(x, y)), l2 = bol(t, Math.max(x, y)), rows: [number, number][] = [];
  for (let ls = l1; ls <= l2; ls = eol(t, ls) + 1) {
    const le = Ed.physicalContentEnd(t, eol(t, ls));
    const [from, to] = blockSpan(t, ls, le, c1, c2);
    const s = Ed.excerptPoint(b, from), e = Ed.excerptPoint(b, to);
    if (s === null || e === null || e - s !== to - from || Ed.clampPoint(b, s) !== s || Ed.clampPoint(b, e) !== e)
      return outside();
    rows.push([s, e]);
  }
  const beg = rows[0][0], end = rows[rows.length - 1][1];
  E.blockCols = { buffer: b, beg, end, c1, c2, l1, l2, rows };
  return [beg, end, 'block'];
}
function visualRange(b: EdBuffer, exit?: boolean, editing?: boolean): EdRange {
  const first = Math.min(b.pt, b.mark ?? b.pt), last = Math.max(b.pt, b.mark ?? b.pt);
  const whole = editing && b.visual === 'line' && listWholeLines(b, first, last);
  const r: EdRange = whole ? [...whole, 'line'] : visualBounds(b);
  // v$ on the last line stops before the final newline: there is no next line to join.
  const told = selectedRegion?.b === b && selectedRegion.mark === b.mark && selectedRegion.pt === b.pt;
  if (!told && b.visual === 'char' && r[1] === (b.restriction?.e ?? b.rope.length) && r[1] > r[0] && b.rope.at(r[1] - 1) === '\n')
    r[1] = Math.max(r[0], Ed.physicalContentEnd(b.rope, r[1] - 1));
  if (exit) setState(b, 'normal');
  return r;
}
function rememberVisual(b: EdBuffer, selection: NonNullable<EdBuffer['lastVisual']>) {
  b.marks['<'] = Math.min(selection.mark, selection.pt);
  b.marks['>'] = Math.max(selection.mark, selection.pt);
  selection.toEol = visualToEol.has(b);
  b.lastVisual = selection;
  changedVisual = null;
  leftVisual = { b, ver: b.ver, length: b.rope.length, rows: lineNo(b.rope, b.rope.length), ends: (['<', '>'] as const).map(k => [k, lineNo(b.rope, b.marks[k]!), b.marks[k]! - bol(b.rope, b.marks[k]!)]) };
}
/* The marks < and > as [NAME, LINE, COLUMN], and the version, length and last line of the text they are in. */
interface EvilLeftVisual { b: EdBuffer; ver: number; length: number; rows: number; ends: [string, number, number][] }
/* A command that leaves Visual state and changes the text keeps the lines and columns that were selected, as in Vim:
   after V j > the marks < and > are on both lines. Where it adds or takes lines they go along with the text, and
   only the columns stay. From then on they move with the text. */
let leftVisual: EvilLeftVisual | null = null;
/* The same after such a change, with the version the change made, for an undo that comes next. */
let changedVisual: EvilLeftVisual | null = null;
function settleVisual(b: EdBuffer, failed: unknown) {
  if (leftVisual?.b !== b) return;
  const left = leftVisual, { ver, rows, ends } = left, t = b.rope;
  leftVisual = null;
  if (failed || b.ver === ver) return;
  changedVisual = { ...left, ver: b.ver };
  for (const [k, line, col] of ends) {
    const s = lineNo(t, t.length) === rows ? lineStartOf(t, line) : bol(t, b.marks[k]!);
    b.marks[k] = graphemeEdge(b, Math.min(s + col, eol(t, s)), false);
  }
}
function exitVisual(b: EdBuffer) {
  if (!b.visual) return;
  if (!Ed.inlineSource(b)) {
    const valid = fenceModal?.owner === b ? fenceModal.valid : undefined;
    rememberVisual(b, { type: b.visual, mark: b.mark ?? b.pt, pt: b.pt, valid });
  }
  b.visual = null; b.markActive = false;
}
function enterVisual(b: EdBuffer, type: EvilVisualType) {
  const st = stateOf(b);
  selectedRegion = null;
  if (type === 'block' || st !== 'visual') visualToEol.delete(Ed.inlineSource(b) ?? b);
  if (st === 'visual') {
    if (b.visual === type) { setState(b, 'normal'); return; }
    b.visual = type; E.echo = VIS_ECHO[type]; return;
  }
  if (st === 'insert' || st === 'replace') setState(b, 'normal');
  b.mark = b.pt; b.markActive = true; b.visual = type;
  setState(b, 'visual');
}
CMD('evil-visual-char', '', '', 'Start or end characterwise Visual state.', () => { enterVisual(cur(), 'char'); return false; });
CMD('evil-visual-line', '', '', 'Start or end linewise Visual state.', () => { enterVisual(cur(), 'line'); return false; });
CMD('evil-visual-block', '', '', 'Start or end blockwise Visual state.', () => { enterVisual(cur(), 'block'); return false; });
CMD('evil-exit-visual-state', '', '', 'Leave Visual state.', () => { setState(cur(), 'normal'); return false; });
D('evil-visual-kind', '', 'Selection shape (char, line, block), or #f with no Visual selection.', () => {
  const shape = cur().visual;
  return shape ? intern(shape) : false;
});
CMD('evil-visual-restore', '', '', 'Select the previous Visual selection again.', () => {
  const b = cur(), v = b.lastVisual;
  if (!v) return signal('user-error', 'No previous selection');
  if (v.valid && !v.valid()) {
    b.lastVisual = undefined;
    return signal('user-error', 'The previous fence selection is no longer here');
  }
  // The marks < and > moved with the text since; those of the other cursors are not kept.
  let lo = Math.min(v.mark, v.pt), hi = Math.max(v.mark, v.pt);
  if (!globalThis.EdCursors?.replaying()) { lo = b.marks['<'] ?? lo; hi = b.marks['>'] ?? hi; }
  if (stateOf(b) === 'visual') exitVisual(b);
  if (v.toEol) visualToEol.add(b); else visualToEol.delete(b);
  if (v.pt < v.mark) [lo, hi] = [hi, lo];
  b.mark = Math.min(lo, b.rope.length); b.pt = Math.min(hi, b.rope.length); b.markActive = true; b.visual = v.type; b.evilState = 'normal'; setState(b, 'visual');
  return false;
});
D('evil-visual-range', '[KEEP]', 'Selection as (BEG END TYPE). Leave Visual state unless KEEP is true.', ([keep]: SchemeValue[]) => {
  const [s, e, t] = visualRange(cur(), !truthy(keep)); return L.list(s + 1, e + 1, intern(t));
});
D('evil--left-selection-start', '', 'Start of the selection this command took from Visual state, or #f.', () => {
  const b = cur();
  return leftVisual?.b === b && b.marks['<']! + 1;
});
D('evil--apply-text-object', 'RANGE', 'In Visual state, extend the selection to RANGE, a list (BEG END TYPE [ALONE]); with ALONE, pair or string, select RANGE only. Return RANGE.', ([r]: SchemeValue[]) => {
  const b = cur(), a = arr(r);
  if (stateOf(b) !== 'visual' || a.length < 2) return r;
  let s = (a[0] as number) - 1, e = (a[1] as number) - 1;
  const type = a[2] instanceof Sym ? a[2].name : 'exclusive';
  const alone = a[3] instanceof Sym ? a[3].name : null;
  if (e <= s && alone) return r; // nothing between the two
  /* The selection takes the object's type, so a( from linewise Visual selects the list, not its lines. As in Vim a
     word or a string leaves a block a block. */
  if (type === 'line') b.visual = 'line';
  else if (b.visual === 'line' || alone === 'pair') b.visual = 'char';
  if (e <= s) return r;
  const single = b.mark === b.pt, backward = b.pt < b.mark!;
  if (!single && !alone) { s = Math.min(s, b.mark!, b.pt); e = Math.max(e, graphemeEdge(b, Math.max(b.mark!, b.pt), true)); }
  const first = graphemeEdge(b, s, false), last = graphemeEdge(b, Math.max(s, e - 1), false);
  [b.mark, b.pt] = backward ? [last, first] : [first, last]; E.keepMark = true;
  return r;
});

/* ---------- insert, replace and emacs states ---------- */
function enterInsert(b: EdBuffer, count?: number, open?: boolean, finish: EdInsertFinish | null = null) {
  cancelInsert();
  if (stateOf(b) === 'visual') setState(b, 'normal');
  setState(b, 'insert');
  E.ins = { buffer: b, count: typeof count === 'number' && count > 1 ? count : 1, prefix: open ? ['RET'] : [], keys: [], replaying: false, finish, replaced: [], indented: null, left: null };
}
/* Call F with B current, which another window may have replaced while keys were typed. */
function inBuffer(b: EdBuffer, f: () => void) {
  const from = E.current;
  if (b === from || !Ed.bufferLive(b)) return f();
  E.current = b;
  try { f(); } finally { E.current = from; }
}
function cancelInsert() {
  const ins = E.ins; E.ins = null;
  if (ins?.finish) inBuffer(ins.buffer, () => L.callProc(ins.finish!.callback, [false]));
}
/* End the insertion, which may be in another buffer than the current one, without the key that would. */
function endInsertion() {
  const b = E.ins?.buffer;
  if (b) inBuffer(b, () => {
    try { cancelInsert(); }
    finally { if (stateOf(b) === 'insert' || stateOf(b) === 'replace') { setState(b, 'normal'); clampNormal(b); } }
    Ed.finishInsertionUndo(b);
  });
}
D('evil-insert-state', '[COUNT [OPEN [FINISH ANCHORS]]]', 'Enter Insert state. COUNT repeats the inserted text on exit; OPEN repeats it on new lines. FINISH receives #f if cancelled or #t on exit; a true result keeps point as set by FINISH. ANCHORS track positions during the session.',
  ([c, o, f, anchors]: SchemeValue[]) => {
    let finish: EdInsertFinish | null = null;
    if (!L.absent(f)) {
      if (!Array.isArray(anchors) || anchors.some(m => !(m instanceof Ed.Marker)))
        return signal('wrong-type-argument', 'expected a vector of marker anchors', anchors);
      finish = { callback: L.toFn(f), anchors: anchors as EdMarker[], origin: insertOrigin };
    }
    enterInsert(cur(), L.absent(c) ? 1 : num(c), truthy(o), finish); return false;
  });
D('evil-replace-state', '&optional COUNT', 'Enter Replace state: typed characters overwrite the text.', ([c]: SchemeValue[]) => {
  const b = cur(); enterInsert(b, optNum(c, 1), false); b.evilState = 'replace'; E.echo = ECHO.replace; return false;
});
/* A new line's blanks go again when Insert state is left, or RET typed, with nothing typed after them. */
function dropIndentation(b: EdBuffer, ins = E.ins) {
  const made = ins?.indented;
  if (!made || ins!.keys.length - made.keys > (E.thisKeys ? E.thisKeys.split(' ').length : 1)) return;
  const from = bol(b.rope, b.pt), to = Ed.physicalContentEnd(b.rope, eol(b.rope, b.pt));
  if (b.rope.slice(from, to) === made.text) Ed.deleteText(b, from, to);
}
D('evil--drop-indentation', '', 'Take away the blanks of the line at point if a command put them there and nothing was typed since.', () => { dropIndentation(cur()); return false; });
D('evil--line-opened', '[START]', 'Tell the Insert session that a command just made the line at point, in Replace state with the text from START to point.', ([start]: SchemeValue[]) => {
  const b = cur(), ins = E.ins;
  if (!ins) return false;
  const text = b.rope.slice(bol(b.rope, b.pt), Ed.physicalContentEnd(b.rope, eol(b.rope, b.pt)));
  ins.indented = /^[ \t]+$/.test(text) ? { text, keys: ins.keys.length } : null;
  if (stateOf(b) === 'replace' && !L.absent(start)) for (let at = num(start) - 1; at < b.pt; at += b.rope.slice(at, at + 2) === '\r\n' ? 2 : 1) ins.replaced.push({ at, old: null });
  return false;
});
function leaveInsert(b: EdBuffer) {
  const ins = E.ins; E.ins = null; // the session is over, also when something below is refused
  let keepPoint = false;
  try {
    try { dropIndentation(b, ins); }
    finally {
      if (ins?.finish) {
        const current = ins.finish.origin === insertOrigin && ins.buffer === b;
        keepPoint = truthy(L.callProc(ins.finish.callback, [current]));
        if (!current) Ed.message('Insert session cancelled: its window changed');
      }
    }
  } finally {
    const point = b.pt;
    b.marks['^'] = point;
    if (ins) Ed.yankState(ins.buffer).registers['.'] = { text: keysToText(ins.keys.filter(k => [...k].length === 1 || k === 'SPC' || k === 'RET')), type: 'char' };
    setState(b, 'normal');
    if (keepPoint) b.pt = point;
    else if (b.pt > bol(b.rope, b.pt)) b.pt = Ed.clampPoint(b, graphemeEdge(b, b.pt - 1, false));
  }
}
CMD('evil-normal-state', '', '', 'Return to Normal state from any other state.', () => {
  const b = cur(), st = stateOf(b);
  E.countStr = ''; E.register = null;
  if ((st === 'insert' || st === 'replace') && E.ins && E.ins.count > 1 && !E.ins.replaying) {
    const exitLen = E.thisKeys ? E.thisKeys.split(' ').length : 1;
    const typed = E.ins.keys.slice(0, Math.max(0, E.ins.keys.length - exitLen));
    const rep: string[] = [];
    for (let i = 1; i < E.ins.count; i++) rep.push(...E.ins.prefix, ...typed);
    E.ins.replaying = true; E.ins.count = 1;
    Ed.unreadKeys([...rep, 'ESC']);
    return false;
  }
  if (st === 'insert' || st === 'replace') leaveInsert(b);
  else if (st === 'visual' || st === 'operator' || st === 'motion' || st === 'emacs') setState(b, st === 'motion' ? 'motion' : 'normal');
  return false;
});
CMD('evil-force-normal-state', '', '', 'Leave Visual state and cancel any count or register.', () => {
  const b = cur(); E.countStr = ''; E.register = null; E.prefixArg = null;
  if (stateOf(b) === 'visual') setState(b, 'normal');
  return false;
});
CMD('evil-emacs-state', '', '', 'Switch this buffer to Emacs state: plain Emacs keys.', () => {
  const b = cur(), st = stateOf(b);
  if (st === 'insert' || st === 'replace') leaveInsert(b);
  setState(b, 'emacs'); return false;
});
CMD('evil-exit-emacs-state', '', '', 'Leave Emacs state for Normal state.', () => { const b = cur(); setState(b, initialState(b) === 'emacs' ? 'normal' : initialState(b)); E.echo = ''; return false; });
CMD('evil-toggle-emacs-state', '', '', 'Switch between Emacs state and Normal state.', () => L.apply(intern(stateOf(cur()) === 'emacs' ? 'evil-exit-emacs-state' : 'evil-emacs-state'), []));
CMD('evil-execute-in-normal-state', '', '', 'Run one Normal-state command, then return to Insert state.', () => {
  const b = cur(), state = stateOf(b) === 'replace' ? 'replace' : 'insert';
  dropIndentation(b);
  const at = b.pt;
  b.evilState = 'normal'; E.oneShot = 1; E.echo = `-- (${state}) --`; clampNormal(b);
  if (E.ins) {
    E.ins.count = 1;
    E.ins.left = { state, at, clamped: b.pt, ver: b.ver, line: lineNo(b.rope, at), atEnd: at === Ed.physicalContentEnd(b.rope, eol(b.rope, at)) };
  }
  return false;
});
/* A macro or . after Insert C-o is one command that types many: all of them are Normal-state commands, and
   Insert state comes back after the last. Each entry is such a command still typing. */
const typedRuns: { buffer: EdBuffer; left: NonNullable<NonNullable<EdState['ins']>['left']>; onLine?: boolean }[] = [];
const INSERT_AGAIN = '<cmd:evil--insert-again>';
let lastTyped: SchemeValue = false; // the last command before it
/* Called by a command before it queues its keys. */
function typeAsOneCommand() {
  if (E.oneShot !== 2) return;
  E.oneShot = 0;
  if (!E.ins?.left) return;
  typedRuns.push({ buffer: cur(), left: E.ins.left });
  Ed.unreadKeys([INSERT_AGAIN]);
}
CMD('evil--insert-again', '', '', 'Return to Insert state after the keys that one Normal-state command typed.', () => {
  const b = cur(), run = typedRuns.at(-1);
  if (!run || run.buffer !== b || stateOf(b) !== 'normal') return false; // settleOneShot ends the session
  // An insertion among the keys ended the one that C-o left.
  E.ins ??= { buffer: b, count: 1, prefix: [], keys: [], replaying: false, finish: null, replaced: [], indented: null, left: null };
  const line = lineNo(b.rope, b.pt);
  run.onLine ??= line === run.left.line; // of the main cursor, which comes first
  E.ins.left ??= { ...run.left, line, atEnd: run.left.atEnd && run.onLine };
  E.oneShot = 2;
  return false;
});
CMD('evil-mode', '', '&optional ARG', 'Toggle Evil: Vim states and keys in every buffer.', () => {
  E.evil = !E.evil;
  Ed.wakeInput();
  if (E.evil) for (const b of E.buffers) b.evilState = undefined; else for (const b of E.buffers) { b.visual = null; }
  cancelInsert(); fenceModal = null;
  Ed.message(E.evil ? 'Evil mode enabled' : 'Evil mode disabled: plain Emacs keys'); return false;
});
for (const s of STATES) { D(`evil-${s}-state?`, '[buffer]', `#t if BUFFER is in ${s[0].toUpperCase() + s.slice(1)} state.`, ([b]: SchemeValue[]) => stateOf(b instanceof Ed.Buffer ? b : cur()) === s); alias(`evil-${s}-state-p`, `evil-${s}-state?`); }
L.magic('evil-state', () => { const st = stateOf(cur()); return st ? intern(st) : false; }, null, 'The current Evil state as a symbol.');

/* Replace state: typed characters overwrite; DEL brings the old ones back. */
{
  const sic = L.toFn(intern('self-insert-command'));
  CMD('self-insert-command', sic.interactive as string | ((...args: unknown[]) => unknown), sic.params!, sic.doc!, ([n]: SchemeValue[]) => {
    const b = cur();
    if (stateOf(b) !== 'replace') return sic([n]);
    const ch = chr(L.get('last-command-event'));
    if (ch === null || ch === undefined) return false;
    for (let k = 0; k < Math.max(1, optNum(n, 1)); k++) {
      const over = b.pt < Ed.physicalContentEnd(b.rope, eol(b.rope, b.pt)) && ch !== '\n' ? graphemeEdge(b, b.pt, true) : b.pt;
      const at = b.pt, old = b.rope.slice(at, over), end: EdTempMarker = { pos: over };
      Ed.checkWritableText(b, at, over);
      b.temps.add(end); // a change hook can move the letters
      try {
        Ed.insertText(b, ch); // first, so that a mark on the next letter stays there
        if (old && b.rope.slice(end.pos - old.length, end.pos) === old) Ed.deleteText(b, end.pos - old.length, end.pos);
      } finally { b.temps.delete(end); }
      if (E.ins) E.ins.replaced.push({ at, old: old || null });
    }
    return false;
  });
}
/* What the character before point, which may be a surrogate pair or CR LF, was typed over in this Replace state. */
function replacedBefore(b: EdBuffer) {
  if (b.pt <= 0) return undefined;
  const before = b.rope.slice(Math.max(0, b.pt - 2), b.pt), at = b.pt - (before === '\r\n' ? 2 : [...before].at(-1)!.length);
  return E.ins?.replaced.findLast(typed => typed.at === at);
}
CMD('evil-replace-backspace', '', '', 'In Replace state, move back and restore the character that was replaced.', () => {
  const b = cur();
  if (b.pt <= 0) return false;
  const typed = replacedBefore(b);
  if (!typed) { b.pt = graphemeEdge(b, b.pt - 1, false); return false; }
  const { replaced } = E.ins!;
  replaced.splice(replaced.lastIndexOf(typed), 1);
  Ed.deleteText(b, typed.at, b.pt);
  if (typed.old !== null) { Ed.insertText(b, typed.old); b.pt = typed.at; }
  return false;
});

CMD('quoted-insert', async () => {
  Ed.checkWritableText(cur(), cur().pt, cur().pt);
  const k = await Ed.nextKey(), text = k === 'RET' ? '\r' : keysToText([k]);
  return [[...text].length === 1 ? text : signal('user-error', `${k} is not a character`), E.prefixArg === null ? 1 : Ed.prefixNumeric(E.prefixArg)];
}, 'CHARACTER N', 'Insert the next key as the character it is, N times: ESC, C-o and the like too (C-v or C-q in Insert state and after : and /).',
([text, n]: [string, number]) => {
  L.set('last-command-event', L.mkchar(text));
  if (stateOf(cur()) === 'replace') return L.call('self-insert-command', [n]);
  Ed.insertText(cur(), text.repeat(Math.max(0, n)));
  return false;
});

put('quoted-insert', 'input-at-origin', true);

/* ---------- keys typed: counts, registers, dot repeat, macros ---------- */
const KEY2CH: Record<string, string | undefined> = { SPC: ' ', RET: '\n', TAB: '\t', ESC: '\x1b', DEL: '\x7f' };
function keysToText(keys: string[]) { return keys.map(k => KEY2CH[k] ?? (/^C-[a-z]$/.test(k) ? String.fromCharCode(k.charCodeAt(2) - 96) : [...k].length === 1 ? k : `<${k}>`)).join(''); }
function textToKeys(text: string) {
  const out: string[] = [];
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (ch === ' ') out.push('SPC'); else if (ch === '\n' || ch === '\r') out.push('RET'); else if (ch === '\t') out.push('TAB');
    else if (code === 27) out.push('ESC'); else if (code === 127) out.push('DEL');
    else if (code > 0 && code < 27) out.push('C-' + String.fromCharCode(code + 96));
    else out.push(ch);
  }
  return out;
}
// Keys that . types again are not recorded as a new change; those of a macro or :normal are. Publish a count
// or register override only if their completed change would qualify for dot.
let repeating: { dot: EvilDot; keys: string[]; read: number } | null = null;
let typedAgain = false, ofMacro = false; // the last key: by . or a counted insertion, by a macro
H.recordKey = (it, macro = false) => {
  typedAgain = !!it.again; ofMacro = macro;
  if (repeating && (it.real || repeating.keys[repeating.read++] !== it.k)) repeating = null;
  if (E.macro && it.real) E.macro.keys.push(it.k);
  if (E.dotCand && !it.again && !typedRuns.length) E.dotCand.keys.push(it.k);
  if (E.ins && !E.ins.replaying) E.ins.keys.push(it.k);
};
/* An insertion that is to call back when it ends belongs to the window it began in. */
const insertMoved = () => !!E.ins?.finish && E.ins.finish.origin !== insertOrigin;
let begun = { ins: 0, dot: 0 }; // how many keys the insertion and the change had before the last command
/* The keys of that command are not typed again. */
function forgetCommand() {
  if (E.ins) E.ins.keys.length = Math.min(E.ins.keys.length, begun.ins);
  if (E.dotCand) E.dotCand.keys.length = Math.min(E.dotCand.keys.length, begun.dot);
}
let kept = false, cancelled = false; // what became of the last command that did not run to its end
/* A key that finds nothing in the copies of a counted insertion found nothing also when it was typed, and the text went on after it. */
H.keepReplay = why => { cancelled = why === 'quit'; return kept = why === 'nothing' && !!E.ins?.replaying && E.ins.buffer === cur(); };
H.beforeKey = async k => {
  cancelled = false;
  const before = (keys: string[] = []) => Math.max(0, keys.length - (typedAgain ? 0 : 1)); // K itself is among them
  begun = { ins: before(E.ins?.keys), dot: before(E.dotCand?.keys) };
  if (!E.mini && E.ins && insertMoved()) {
    const b = E.ins.buffer;
    endInsertion();
    E.oneShot = 0; typedRuns.length = 0; E.dotCand = null;
    Ed.message('Insert session cancelled: its window changed');
    if (b === cur() && (k === 'ESC' || k === 'C-g')) return true;
  }
  const b = cur(), st = stateOf(b);
  if (E.depth === normalDepth && !E.dotCand && (st === 'normal' || st === 'visual'))
    E.dotCand = { keys: E.lastKeyReal || !typedAgain ? [k] : [], startVer: b.ver, buf: b, startState: st, cmd: null, vis: null };
  if (st !== 'normal' && st !== 'visual' && st !== 'motion') return false;
  if (/^[1-9]$/.test(k) || (k === '0' && E.countStr)) { E.countStr += k; E.prefixArg = +E.countStr!; return true; }
  if (k === '"') {
    const r = await Ed.nextKey();
    if (r === 'ESC' || r === 'C-g') { E.register = null; return true; }
    const c = Ed.keyChar(r);
    if (!c || !/^[a-zA-Z0-9"\-_+*/:.%]$/.test(c)) { Ed.ding(); return true; }
    E.register = c; return true;
  }
  return false;
};
H.undefinedKey = (_seq, cancelled) => {
  E.countStr = ''; E.register = null; E.dotCand = null;
  if (cancelled) return; // a prefix that ESC took back
  if (!H.keepReplay!('nothing')) Ed.flushReplay();
  if (!E.depth) endFailedReplay();
};
H.nativePaste = () => { if (E.mini) return true; const st = stateOf(E.current); return st === 'insert' || st === 'replace' || st === null; };
H.clampPoint = b => { const st = stateOf(b); if (st === 'normal' || st === 'motion' || st === 'visual') clampNormal(b); };
H.canSelfInsert = b => { const st = stateOf(b); return st === null || st === 'insert' || st === 'replace' || st === 'emacs'; };
H.inSession = b => { const st = stateOf(b); return st === 'insert' || st === 'replace'; };
/* The Insert C-o return adjusts point at every cursor; state advances once
   in postCommand, after all positions have been saved. */
H.cursorPostPoint = (def, b) => {
  if (E.oneShot !== 2 || stateOf(b) !== 'normal' || !E.ins?.left) return false;
  if (def === intern('evil--insert-again')) def = lastTyped;
  if (truthy(get(def, 'evil-motion-type'))) clampNormal(b);
  const { left } = E.ins, end = Ed.physicalContentEnd(b.rope, eol(b.rope, b.pt));
  if (def === intern('evil-end-of-line')) b.pt = end;
  // A put leaves point on its last character; typing goes on after it.
  else if ((def === intern('evil-paste-after') || def === intern('evil-paste-before')) && b.pt < end && b.pt === b.marks[']']) b.pt = graphemeEdge(b, b.pt, true);
  // Typing at the end of a line goes on there, unless the command went to the start of the line.
  else if (left.atEnd && def !== intern('evil-beginning-of-line') && def !== intern('evil-first-non-blank')) {
    if (b.ver === left.ver && b.pt === left.clamped) b.pt = left.at;
    else if (lineNo(b.rope, b.pt) === left.line && b.pt < end && graphemeEdge(b, b.pt, true) === end) b.pt = end;
  }
  return true;
};
H.sexpEnd = b => { const st = stateOf(b); return (st === 'normal' || st === 'visual' || st === 'motion') && b.pt < b.rope.length && b.rope.at(b.pt) !== '\n' ? graphemeEdge(b, b.pt, true) : b.pt; };
/* The keys that select V's shape again from point, or as much of it as the lines there hold. */
function visualKeys(b: EdBuffer, v: EvilVisShape) {
  const t = b.rope, first = lineNo(t, b.pt), last = lineNo(t, lastRowStart(b));
  let down = Math.min(v.lines - 1, last - first);
  const move = (n: number, key: string) => n > 0 ? [...String(n).split(''), key] : [];
  if (v.type === 'line') return ['V', ...move(down, 'j')];
  const enter = v.type === 'block' ? 'C-v' : 'v';
  if (v.toEol) return [enter, ...move(down, 'j'), '$'];
  if (v.type === 'char' && v.lines > 1) return ['v', ...move(down, 'j'), ...move(v.endCol + 1, '|')];
  const line = (n: number) => { const s = lineStartOf(t, n); return [s, Ed.physicalContentEnd(t, eol(t, s))] as const; };
  /* The steps right from P on line N, at most MAX of them, up to the cell column RIGHT. */
  const along = (n: number, p: number, max: number, right = Infinity) => {
    const [s, e] = line(n), stop = right === Infinity ? e : scanCells(t, s, e, 0, right)[0];
    let k = 0;
    for (let q = graphemeEdge(b, p, true); k < max && q <= stop && q < e; q = graphemeEdge(b, q, true)) k++;
    return k;
  };
  if (v.type === 'char') return ['v', ...move(along(first, b.pt, v.chars - 1), 'l')];
  const left = cellColumn(t, b.pt), right = left + v.width - 1, cells = (n: number) => cellColumn(t, line(n)[1]);
  // Lines that end before the block hold none of it, and a corner there would turn it round.
  while (down && cells(first + down) <= left) down--;
  const low = first + down, wide = cells(low);
  if (wide > right || wide >= cells(first))
    return ['C-v', ...move(down, 'j'), ...move(along(low, scanCells(t, ...line(low), 0, left)[0], Infinity, right), 'l')];
  return ['C-v', ...move(along(first, b.pt, Infinity, right), 'l'), 'o', ...move(down, 'j')];
}
function finishDot(c: NonNullable<EdState['dotCand']>): EvilDot {
  const keys = c.keys; let i = 0, count = '', reg: string | null = null;
  for (;;) {
    if (keys[i] === '"' && i + 1 < keys.length) { reg = keys[i + 1]; i += 2; continue; }
    if (/^[1-9]$/.test(keys[i]) || (count && /^[0-9]$/.test(keys[i]))) { count += keys[i++]; continue; }
    break;
  }
  return { vis: c.startState === 'visual' ? c.vis as EvilVisShape | null : null, keys: keys.slice(i), count: count ? +count : null, reg };
}
// Operators consume <R> before running, but a list write can still be
// refused after the operator returns. Keep the prior selection until then.
let finishVisual: ((failed: boolean) => void) | undefined;
function guardVisual(b: EdBuffer) {
  const type = b.visual!, history = b.lastVisual, active = b.markActive;
  const pt = b.marker(b.pt), mark = b.marker(b.mark);
  const saved = ['<', '>', '[', ']'].map(k => [k, b.marks[k] == null ? null : b.marker(b.marks[k]!)] as const);
  return (failed: boolean) => {
    if (failed) {
      if (E.ins?.buffer === b) cancelInsert();
      b.evilState = 'visual'; b.visual = type; b.markActive = active;
      b.pt = pt.pos!; b.mark = mark.pos; b.lastVisual = history;
      for (const [k, m] of saved) {
        if (m) b.marks[k] = m.pos!; else delete b.marks[k];
      }
    }
    pt.release(); mark.release(); for (const [, m] of saved) m?.release();
  };
}
let jumpFrom: { window: EdWindow; b: EdBuffer; pt: number; place: JumpPoint } | null = null;
/* DEF is the command of the change begun with the keys typed. */
function startDot(def: SchemeValue, b: EdBuffer) {
  if (!E.dotCand || E.dotCand.cmd) return;
  E.dotCand.cmd = def;
  if (E.dotCand.startState === 'visual' && b.visual && !truthy(get(def, 'evil-motion-type'))) {
    const owner = Ed.inlineSource(b) ?? b, { rope: t, pt, mark } = owner;
    const s = Math.min(pt, mark!), e = Math.max(pt, mark!), lines = lineNo(t, e) - lineNo(t, s) + 1;
    let chars = 1;
    if (b.visual === 'char' && lines === 1)
      for (let p = s; p < e; p = graphemeEdge(owner, p, true)) chars++;
    // Up to the far side of a wide character, not to its first cell.
    const cells = [pt, mark!].flatMap(p => [cellColumn(t, p), cellColumn(t, graphemeEdge(owner, p, true))]);
    E.dotCand.vis = { type: b.visual, lines, chars, endCol: column(t, e),
      width: b.visual === 'block' ? Math.max(1, Math.max(...cells) - Math.min(...cells)) : 0, toEol: visualToEol.has(owner) && (b.visual === 'block' || e >= Ed.physicalContentEnd(t, eol(t, e))) };
  }
}
/* What ; and , repeat after an operator with f or t: that motion, once the operator is done. */
function publishMotion(failed: boolean) {
  const publication = operatorMotionPublication; operatorMotionPublication = false;
  if (!failed && publication) L.apply(publication);
}
H.replayCommand = (def, draft, when) => {
  if (when === 'before') { startDot(def, draft); return; }
  publishMotion(when === 'failed');
  if (when === 'after') {
    noteLineEnd(def, draft);
    if (stateOf(draft) === 'normal') clampNormal(draft);
  }
  settleDot(when === 'failed');
  E.countStr = ''; E.register = null; // each command has its own
};
H.preCommand = (def, b) => {
  b._lastVer ??= b.ver;
  if (!E.depth && b.visual && !Ed.inlineSource(b) &&
      (truthy(get(def, 'evil-operator')) || truthy(get(def, 'evil-keep-visual-on-error'))))
    finishVisual = guardVisual(b);
  startDot(def, b);
  // An external point (e.g. a UTF-16 protocol offset) may split a glyph.
  // A motion can still repair it; it must not make that invalid gap a jump.
  if (!E.depth) jumpFrom = E.sel && truthy(get(def, 'evil-jump')) && graphemeEdge(b, b.pt, false) === b.pt
    ? { window: E.sel, b, pt: b.pt, place: jumpOrigin(b, b.pt) } : null;
};
/* The places of a buffer's last 100 changes, oldest first (g; and g,). A change near the last one, on its line, or
   of the same insertion INS, takes its place, as in Vim. AT is the entry gone to, or the length of the list after a
   change. */
const CHANGES_MAX = 100, CHANGE_COLUMNS = 79;
const changeLists = new WeakMap<EdBuffer, { places: EdMarker[]; at: number; ins: EdState['ins'] }>();
function recordChange(b: EdBuffer) {
  let list = changeLists.get(b);
  if (!list) changeLists.set(b, list = { places: [], at: 0, ins: null });
  const { places } = list, last = places.at(-1);
  if (last && (E.ins && E.ins === list.ins ||
      Math.abs(last.pos! - b.pt) < CHANGE_COLUMNS && lineNo(b.rope, last.pos!) === lineNo(b.rope, b.pt))) places.pop()!.release();
  else if (places.length === CHANGES_MAX) places.shift()!.release();
  places.push(b.marker(b.pt));
  list.at = places.length; list.ins = E.ins;
}
D('%change-position', 'STEPS', 'Position of the change STEPS entries on in the change list of the current buffer, back when negative; the last one there when there are fewer.', ([steps]: SchemeValue[]) => {
  const b = cur(), list = changeLists.get(b);
  if (!list) return signal('user-error', 'E664: Changelist is empty');
  const to = list.at + L.S.int(steps), end = list.places.length - 1;
  if (to < 0 && list.at === 0) signal('user-error', 'E662: At start of changelist');
  if (to > end && list.at >= end) signal('user-error', 'E663: At end of changelist');
  const at = list.at = Math.max(0, Math.min(to, end));
  return Ed.clampPoint(b, list.places[at].pos!) + 1;
});
/* Keep the edit log back to the versions compared above. */
H.logFloor = b => Math.min(b._lastVer ?? Infinity, E.dotCand && E.dotCand.buf === b ? E.dotCand.startVer : Infinity);
/* After a command: the change it ended, if it did, is the one that . repeats. */
function settleDot(failed: boolean) {
  const cs = stateOf(E.current);
  const replay = repeating && repeating.read === repeating.keys.length ? repeating.dot : null;
  if (failed || replay) repeating = null;
  if (E.dotCand && cs !== 'insert' && cs !== 'replace' && !E.oneShot && !typedRuns.length) {
    const c = E.dotCand; E.dotCand = null;
    const abort = get(c.cmd, 'evil-repeat') === intern('abort');
    // An operator, or ~, is repeated also when it found nothing to change here.
    const edits = truthy(get(c.cmd, 'evil-operator')) || Ed.changedSince(c.buf, c.startVer);
    if (!failed && !abort && (replay || c.keys.length) && edits) E.dotLast = replay ?? finishDot(c);
  }
}
/* After a command: C-o waits for the next one, or the one it waited for is over and Insert state comes back. */
function settleOneShot(def: SchemeValue, b: EdBuffer) {
  const again = def === intern('evil--insert-again');
  if (again) typedRuns.pop(); else lastTyped = def;
  if (E.oneShot === 1) { E.oneShot = 2; return; }
  if (E.oneShot === 2) {
    const cb = E.current;
    if (cb === b && H.cursorPostPoint!(def, cb)) { const state = E.ins!.left!.state; cb.evilState = state; E.echo = ECHO[state]!; }
    E.oneShot = 0;
  } else if (!again) return;
  if (!typedRuns.length) endLeftInsert();
}
/* C-o left an insertion to which nothing comes back: its command went to another buffer, say. */
function endLeftInsert() { if (E.ins && !H.inSession!(E.ins.buffer)) cancelInsert(); }
H.replayEnded = () => {
  if (E.ins?.replaying) endInsertion(); // its count goes with the ESC at the end
  if (!typedRuns.length) return false;
  const back = typedRuns[0].buffer === cur() && stateOf(cur()) === 'normal' && !insertMoved();
  typedRuns.length = back ? 1 : 0; E.oneShot = 0;
  if (back) Ed.unreadKeys([INSERT_AGAIN]); else endLeftInsert();
  return back;
};
let normalDepth = 0; // of the command loop whose keys make changes for . : the first, or that of :normal
/* Type the keys of :normal: they are changes of their own, an insertion they leave open ends as with ESC, and a count or
   a register they leave without a command is forgotten. */
async function typeNormally(keys: string[]) {
  const outer = E.dotCand, depth = normalDepth, { countStr, register, prefixArg, oneShot, ins } = E, runs = typedRuns.splice(0);
  E.ins = null; E.dotCand = null; normalDepth = E.depth + 1; E.countStr = ''; E.register = null; E.prefixArg = null; E.oneShot = 0;
  try {
    await Ed.executeKeys(keys);
    if (cancelled) forgetCommand(); // the keys ended within it
    if (H.inSession!(cur())) await Ed.executeKeys(['ESC']);
  } finally {
    try { endInsertion(); } // one that failed keys left
    finally {
      E.ins = ins; E.dotCand = outer; normalDepth = depth; E.countStr = countStr; E.register = register; E.prefixArg = prefixArg; E.oneShot = oneShot;
      typedRuns.splice(0, Infinity, ...runs);
    }
  }
}
/* After $ a selection reaches the end of each of its lines, until another motion than j or k. */
function noteLineEnd(def: SchemeValue, b: EdBuffer) {
  if (!b.visual || !truthy(get(def, 'evil-motion-type')) && def !== intern('evil-insert-0-line')) return;
  const owner = Ed.inlineSource(b) ?? b;
  if (def === intern('evil-end-of-line')) visualToEol.add(owner);
  else if (def !== intern('evil-next-line') && def !== intern('evil-previous-line')) visualToEol.delete(owner);
}
/* An insertion that is typed again ends with ESC, also when its other keys are gone after one that failed. So does one that
   a macro began, as in Evil. Nor does a failure in the keys of a macro run by Insert C-o leave Normal state on. */
function endFailedReplay() {
  if (typedRuns.length) { typedRuns.length = 1; Ed.unreadKeys([INSERT_AGAIN]); }
  else if (!kept && (typedAgain || ofMacro))
    if (H.inSession!(E.current) && (!E.ins || E.ins.buffer === E.current)) Ed.unreadKeys(['ESC']); else endInsertion();
  kept = false;
}
H.postCommand = (def, b, failed) => {
  publishMotion(!!failed);
  if (!failed) noteLineEnd(def, b);
  if (E.depth > 0) {
    if (!failed && stateOf(E.current) === 'normal') clampNormal(E.current); // for the next key of :normal
    if (E.depth === normalDepth) { settleOneShot(def, b); settleDot(failed); E.countStr = ''; E.register = null; }
    return;
  }
  settleVisual(b, failed);
  finishVisual?.(failed); finishVisual = undefined;
  const w = E.win, st = stateOf(w);
  if (st === 'operator') w!.evilState = 'normal';
  const origin = jumpFrom; jumpFrom = null;
  if (!failed && origin && origin.window === E.sel)
    commitJump(origin.window, origin.place, false, false);
  /* Versions, not text copies: comparing whole texts would flatten the rope after every edit. */
  if (b._lastVer !== undefined && Ed.changedSince(b, b._lastVer)) { b.marks['.'] = b.pt; recordChange(b); }
  b._lastVer = b.ver;
  settleOneShot(def, b);
  if (failed) endFailedReplay();
  const cs = stateOf(E.current);
  settleDot(failed);
  // A refused command did not place point. In particular a layout restore that
  // lost its buffer during a prompt must not normalize the old window's point.
  if (!failed && (cs === 'normal' || cs === 'motion')) clampNormal(E.current);
  if (!failed && cs === 'visual') E.current.pt = Ed.clampPoint(E.current, graphemeEdge(E.current, E.current.pt, false));
  if (cs === 'visual' && E.current.mark === null) setState(E.current, 'normal');
  if (fenceModal?.owner === b && E.current === b && !isFenceModal(b)) fenceModal = null;
  E.blockCols = null;
  E.countStr = ''; E.register = null;
};
CMD('evil-repeat', '<c>', '&optional COUNT', 'Repeat the last change. A COUNT replaces the count of that change, unless it was made in Visual state.', ([count]: SchemeValue[]) => {
  const d = E.dotLast as EvilDot;
  if (!d) signal('user-error', 'Nothing to repeat');
  const n = count === false || d.vis ? d.count : count as number;
  const reg = d.reg && /^[1-8]$/.test(d.reg) ? String(+d.reg + 1) : d.reg;
  const keys = [...(d.vis ? visualKeys(cur(), d.vis) : []), ...(reg ? ['"', reg] : []), ...(n ? String(n).split('') : []), ...d.keys];
  if (n !== d.count || reg !== d.reg) repeating = { dot: { ...d, count: n, reg }, keys, read: 0 };
  typeAsOneCommand();
  Ed.unreadKeys(keys);
  return false;
});
CMD('evil-record-macro', async () => E.macro ? [false] : [await Ed.readChar('')], 'REGISTER', 'Record keys into REGISTER until q is pressed again.', ([r]: SchemeValue[]) => {
  if (E.macro) {
    const m = E.macro; E.macro = null;
    const n = E.thisKeys ? E.thisKeys.split(' ').length : 0;
    const keys = m.keys.slice(0, Math.max(0, m.keys.length - n));
    const entry: EdRegister = { text: keysToText(keys), type: 'char', keys };
    const { registers } = Ed.yankState();
    if (/[A-Z]/.test(m.reg)) { const old = registers[m.reg.toLowerCase()]; const ok = old ? (old.keys || textToKeys(old.text)) : []; entry.keys = ok.concat(keys); entry.text = keysToText(entry.keys); registers[m.reg.toLowerCase()] = entry; }
    else registers[m.reg] = entry;
    E.echo = ''; return false;
  }
  const c = chr(r);
  if (!/^[a-zA-Z0-9"]$/.test(c!)) signal('user-error', `Invalid register: ${c}`);
  E.macro = { reg: c === '"' ? '"' : c!, keys: [] };
  return false;
});
CMD('evil--replay-last-ex', '', '', 'Run one queued invocation of the last Ex command.', async () => {
  const line = E.lastEx;
  if (!line) return signal('user-error', 'No previous command line');
  await globalThis.EvilCore.exExecute!(line);
  return false;
});
put('evil--replay-last-ex', 'multiple-cursors', intern('once'));
put('evil--replay-last-ex', 'evil-repeat', intern('abort'));
CMD('evil-execute-macro', async () => [E.prefixArg === null ? 1 : Ed.prefixNumeric(E.prefixArg), await Ed.readChar('')], 'COUNT REGISTER',
  'Run the keys in REGISTER COUNT times. @@ repeats the last one, @: the last ex command.', ([count, r]: SchemeValue[]) => {
    let c: string | null | undefined = chr(r);
    if (c === '@') { if (!E.lastMacro) signal('user-error', 'No previously used register'); c = E.lastMacro; }
    let keys: string[];
    E.lastMacro = c; // @@ runs it also when it is recorded only later
    if (c === ':') {
      if (!E.lastEx) return signal('user-error', 'No previous command line');
      keys = ['<cmd:evil--replay-last-ex>'];
    } else {
      const e = regGet(c);
      if (!e) return signal('user-error', `Register ${c} is empty`);
      keys = e.keys || textToKeys(e.text);
    }
    typeAsOneCommand();
    Ed.replayMacro(keys, count as number);
    return false;
  });

/* ---------- undo, marks and jumps ---------- */
/* One u or C-r: a step, or all steps of a macro. For a key of that macro each of its commands is a step. */
function historyStep(b: EdBuffer, undo: boolean): void | Promise<void> {
  const next = () => (b.excerpt || b.excerptList ? null : EdHistory.macro(b, undo));
  let macro = next();
  for (; !macro || macro.run === E.macroRun; macro = next())
    if ((undo ? Ed.undoStep(b, true) : Ed.redoStep(b, undefined, true)) !== true) return;
  const { to, run } = macro, done = () => { if (undo && to.run === run) Ed.message('Only the last part of the macro can be undone'); };
  if (!b.shared) {
    void EdHistory.checkout(b, to.id, undefined, true);
    return done();
  }
  const abort = { aborted: false }, off = Ed.onForegroundQuit(() => abort.aborted = true, E.frame ?? E.implicit);
  return globalThis.EdSharedHistory!.walk(b, to, undo, abort).finally(off)
    .then(changed => (changed ? done() : historyStep(b, undo))); // like a single step, past what changed nothing
}
function historySteps(b: EdBuffer, undo: boolean, count: number): SchemeValue | Promise<SchemeValue> {
  while (count-- > 0) {
    const long = historyStep(b, undo);
    if (long) return long.then(() => { clampNormal(b); return historySteps(b, undo, count); });
    if (!b.excerptList) clampNormal(b); // now, as the next step may be refused
  }
  return false;
}
CMD('evil-undo', '<c>', '&optional COUNT', 'Undo COUNT changes. A macro is one change.', ([n]: SchemeValue[]) => {
  const b = cur(), visual = changedVisual;
  const undone = visual?.b === b && visual.ver === b.ver;
  const finish = () => {
    if (undone && b.rope.length === visual.length) for (const [k, line, col] of visual.ends) b.marks[k] = lineStartOf(b.rope, line) + col;
    return false;
  };
  const done = historySteps(b, true, optNum(n, 1));
  return done instanceof Promise ? done.then(finish) : finish();
});
CMD('evil-redo', '<c>', '&optional COUNT', 'Redo COUNT changes. A macro is one change.', ([n]: SchemeValue[]) => historySteps(cur(), false, optNum(n, 1)));
type JumpPoint = Omit<EdJumpEntry, 'marker'> & { marker: Pick<EdMarker, 'buffer' | 'pos'> };
function inaccessibleJump(): never { return signal('user-error', 'Jump target is not accessible'); }
function checkedJumpGap(b: EdBuffer, p: number) {
  if (!Number.isSafeInteger(p) || p !== Ed.clampPoint(b, p)) return inaccessibleJump();
  if (graphemeEdge(b, p, false) !== p) return signal('user-error', 'Jump position splits a grapheme');
}
function jumpOrigin(b: EdBuffer, p: number, fence?: EdBuffer): JumpPoint {
  checkedJumpGap(b, p);
  const list = Ed.listLanguageDisplay(b), inline = Ed.inlineSource(b);
  const display = list ?? inline ?? b;
  if (!E.buffers.includes(display)) return inaccessibleJump();
  if (list) {
    p = Ed.readListLanguage(list, (_, toDisplay) => toDisplay(p)) ?? inaccessibleJump();
    if (b.excerpt) fence = b;
  } else if (inline || b.excerpt) {
    fence = b;
    p = Ed.excerptSourcePoint(b, p) ?? inaccessibleJump();
  }
  const occ = display.excerptList && (p === display.pt ? Ed.listOccurrence(display) : display.excerptList.occurrenceAt(p));
  if (occ) p += occ.start - occ.base;
  const owner = occ?.source ?? display.excerpt?.source ?? display;
  return { display, marker: { buffer: owner, pos: p }, occurrence: occ?.id, fence };
}
// Resolve by the original owner and occurrence, never by buffer name or by
// the first occurrence of a source. An unavailable view is not a new place.
function jumpPosition(entry: JumpPoint, check: boolean) {
  const { display, marker, fence, occurrence } = entry, owner = marker.buffer!, p = marker.pos!;
  if (check) checkedJumpGap(owner, p);
  let at: number | null = p;
  if (fence && (fence.excerpt?.source !== owner || Ed.excerptPoint(fence, p) === null)) at = null;
  else if (occurrence !== undefined) {
    const o = display.excerptList?.occurrence(occurrence);
    at = o && o.source === owner && p >= (check ? o.lo : o.start) && p <= (check ? o.hi : o.end)
      ? p + o.base - o.start : null;
  } else if (display.excerpt) at = Ed.excerptPoint(display, p);
  if (check) {
    if (at === null || !E.buffers.includes(display)) return inaccessibleJump();
    if (display !== owner) checkedJumpGap(display, at);
  }
  return at;
}
function commitJump(w: EdWindow, origin: JumpPoint | null, count: number | false, backward: boolean) {
  if (w !== E.sel && !Ed.windowList().includes(w)) return inaccessibleJump();
  const old = w.jumps, at = origin && jumpPosition(origin, true)!;
  const line = origin && origin.display.rope.lineOf(at!);
  const entries = old.map(entry => {
    if (!entry) return false;
    if (entry.display !== origin?.display) return true;
    const p = jumpPosition(entry, false);
    return p !== null && entry.display.rope.lineOf(p) === line ? intern('same-line') : true;
  });
  const [index, slots] = L.call('evil--jump-plan', [w.jumpIdx, entries, count, backward]) as [number, false | number[]];
  const k = slots ? slots[index] : index;
  const dest = count === false ? null : k === -1 ? origin : old[k];
  let point = dest && jumpPosition(dest, true);
  if (count !== false && (!dest || point === null)) return inaccessibleJump();
  if (dest) {
    const b = cur(), inline = Ed.inlineSource(b), list = Ed.listLanguageDisplay(b);
    if (inline || list) {
      if (dest.display !== (inline ?? list)) return inaccessibleJump();
      if (inline) point = Ed.excerptPoint(b, point!) ?? inaccessibleJump();
      else {
        const o = Ed.listOccurrence(list!);
        if (!o || o.id !== dest.occurrence) return inaccessibleJump();
        point = b.excerpt ? Ed.excerptPoint(b, dest.marker.pos!) ?? inaccessibleJump() : dest.marker.pos! - o.lo;
      }
      checkedJumpGap(b, point);
    } else if (dest.display !== w.buffer) {
      if (w.dedicated) return inaccessibleJump();
      Ed.setWindowBuffer(dest.display, w);
    }
    (inline || list ? b : dest.display).pt = point!;
  }
  if (slots) {
    const retained = new Set(slots);
    w.jumps = slots.map(i => i === -1
      ? { ...origin!, marker: origin!.marker.buffer!.marker(origin!.marker.pos) } : old[i]);
    for (let i = 0; i < old.length; i++) if (!retained.has(i)) old[i]?.marker.release();
    origin!.display.marks['`'] = at!;
  }
  w.jumpIdx = index;
  return false;
}
// Pickers can preview another buffer or change selection before acceptance.
// Capture the occurrence now; cancellation creates no tracked marker.
function prepareJump(w: EdWindow, b: EdBuffer, pos: number, fence?: EdBuffer) {
  const place = jumpOrigin(b, pos, fence), owner = place.marker.buffer!, version = owner.ver;
  return () => {
    if (owner.ver !== version || !E.buffers.includes(owner)) return inaccessibleJump();
    return commitJump(w, place, false, false);
  };
}
D('%window-jump!', 'POSITION COUNT BACKWARD?', 'Record POSITION, or visit a counted jump in the selected window.', ([position, count, backward]: SchemeValue[]) => {
  const w = E.sel!, append = count === false || truthy(backward) && w.jumpIdx === w.jumps.length;
  const origin = append ? jumpOrigin(cur(), displayGap(cur(), position)) : null;
  return commitJump(w, origin, count === false ? false : L.S.int(count), truthy(backward));
});
D('evil-set-marker', 'CHAR &optional POS', 'Set mark CHAR at POS (default point).', ([c, p]: SchemeValue[]) => {
  const ch = chr(c), b = cur();
  if (!/^[a-zA-Z`'<>\[\].^]$/.test(ch!)) signal('user-error', `Invalid mark: ${ch}`);
  b.marks[ch === "'" ? '`' : ch!] = L.absent(p) ? b.pt : num(p) - 1;
  // The command that sets < and > itself has put them where they belong.
  if ((ch === '<' || ch === '>') && leftVisual?.b === b) leftVisual = null;
  return false;
});
D('evil--marks', '', 'The marks of the current buffer, a list of (NAME POSITION).', () => {
  const { marks } = cur();
  return listOf(Object.keys(marks).map(k => L.list(k, marks[k]! + 1)));
});
D('evil-get-marker', 'CHAR', 'Position of mark CHAR, or nil.', ([c]: SchemeValue[]) => {
  const ch = chr(c), b = cur(); const v = b.marks[ch === "'" ? '`' : ch!];
  return v === undefined ? false : Math.min(v, b.rope.length) + 1;
});

/* ---------- character classes, lines and pairs, used by motions and text objects ---------- */
const WORDCH = /[\p{L}\p{N}_]/u;
function cclass(ch: string | undefined, big: boolean) {
  if (ch === undefined) return 4;
  if (ch === '\n') return 3;
  if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === ' ') return 0;
  if (big) return 1;
  return WORDCH.test(ch) ? 1 : 2;
}
const EMOJI = /[\p{Extended_Pictographic}\p{Emoji_Presentation}\p{Emoji_Modifier}]/u; // of a flag too, as its halves are Emoji_Presentation
/* Han, kana and Hangul are written without blanks: there a word also ends where the script changes, as in Evil and
   Neovim. Other alphabets and half-width letters are one kind; ー and ゛ go with the kana on either side of them. */
const KANA_MARK = 9, SCRIPTS: [RegExp, number][] = [[/[ー゛゜]/, KANA_MARK], [/[々〇]/, 5], [/[ｦ-ﾟ]/, 1], [/\p{sc=Han}/u, 6],
  [/\p{sc=Hiragana}/u, 7], [/\p{sc=Katakana}/u, 8], [/\p{sc=Hangul}/u, 10]];
function letterKind(t: EdText, p: number, big: boolean) {
  const code = t.charCodeAt(p), ch = code >= 0xd800 && code < 0xdc00 ? t.slice(p, p + 2) : t.at(p), kind = cclass(ch, big);
  if (!big && kind === 2 && code >= 0x100 && EMOJI.test(ch!)) return 11; // a word of its own, apart from punctuation
  if (big || code < 0x300 || kind !== 1 && !/[゛゜]/.test(ch!)) return kind;
  return SCRIPTS.find(([re]) => re.test(ch!))?.[1] ?? kind;
}
const sameWord = (a: number, b: number) => a === b || a === KANA_MARK && (b === 7 || b === 8) || b === KANA_MARK && (a === 7 || a === 8);
/* Whether the unit at P belongs to the letter before it: a combining mark or a joiner, or the second half of a pair. */
function insideLetter(t: EdText, p: number) {
  const code = t.charCodeAt(p);
  if (code < 0x300 || p === 0 || t.charCodeAt(p - 1) === 10) return false;
  if (code >= 0xdc00 && code < 0xe000) { const lead = t.charCodeAt(p - 1); return lead >= 0xd800 && lead < 0xdc00; }
  return /^[\p{M}ﾞﾟ\u200d]/u.test(code >= 0xd800 && code < 0xdc00 ? t.slice(p, p + 2) : t.at(p)!);
}
/* From P toward LIMIT, the end of the run of one kind of letters beside P. */
function runBoundary(t: EdText, p: number, limit: number, big: boolean) {
  const start = (q: number, lo: number) => { while (q > lo && insideLetter(t, q)) q--; return q; };
  let kind: number | undefined;
  if (p < limit) {
    kind = letterKind(t, start(p, 0), big);
    for (p++; p < limit; p++) {
      if (insideLetter(t, p)) continue;
      const next = letterKind(t, p, big);
      if (!sameWord(kind, next)) break;
      kind = next;
    }
  } else while (p > limit) {
    const q = start(p - 1, limit), last = letterKind(t, q, big);
    if (kind !== undefined && !sameWord(last, kind)) break;
    kind = last; p = q;
  }
  return p;
}
D('evil--class', 'CHAR &optional BIG', 'Syntax class of CHAR for word motions: 0 blank, 1 word, 2 punctuation, 3 newline, 4 none.',
  ([c, big]: SchemeValue[]) => cclass(chr(c) ?? undefined, truthy(big)));
D('evil--last-line-position', '', 'Start of the last line that holds text.', () => lastRowStart(cur()) + 1);
const PAIRS: Record<string, string | undefined> = { '(': ')', '[': ']', '{': '}' }, CLOSE: Record<string, string | undefined> = { ')': '(', ']': '[', '}': '{' };
/* Outside Lisp, in a programming language's buffer (a mode derived from prog-mode): the classes of Ed.codeLexOf
   by its mode's quotes and comment-syntax, so that % passes over a bracket in a string or a comment (B11); null
   in any other buffer, where every bracket counts. */
function codeClasses(b: EdBuffer): Uint8Array | null {
  if (Ed.isLisp(b) || !Ed.modeChain(b.mode).includes('prog-mode')) return null;
  const [line, open, close] = arr(L.call('comment-syntax', [])).map(s => typeof s === 'string' ? s : null);
  return Ed.codeLexOf(b, line ?? null, open ?? null, close ?? null);
}
D('syntax-text-class-at', 'POSITION', 'Class of the character at POSITION (code, comment or string) from the programming lexer, or #f without a character or lexer.', ([position]: SchemeValue[]) => {
  const b = cur(), p = displayGap(b, position);
  if (p === (b.restriction?.e ?? b.rope.length)) return false;
  const cls = Ed.isLisp(b) ? Ed.lexOf(b) : codeClasses(b);
  return cls ? intern(cls[p] === Ed.C.CMT ? 'comment' : cls[p] === Ed.C.STR || cls[p] === Ed.C.DOC ? 'string' : 'code') : false;
});
D('block-comment-continuation?', 'BOL OPEN CLOSE', 'Could a non-nesting OPEN … CLOSE block begun on an earlier row enclose this line? Uses the owning text, including context outside a narrowed range or excerpt-list occurrence.', ([position, opening, closing]: SchemeValue[]) => {
  const b = cur(), p = displayGap(b, position), open = str(opening), close = str(closing);
  if (!open || !close) return signal('args-out-of-range', 'Expected nonempty block delimiters');
  let inside = false;
  const inspect: EdListLineRangeResolver = (text, offset, owner) => {
    const bol = p + offset;
    if (bol && text.charCodeAt(bol - 1) !== 10) return signal('user-error', 'Block comment needs a complete line');
    const last = bol < open.length ? -1 : text.lastIndexOf(open, bol - open.length);
    if (last >= 0 && (bol < close.length || text.lastIndexOf(close, bol - close.length) < last + open.length)) {
      // Disambiguate an apparent opener inside a program string. In prose or
      // an unpublished draft there is no trustworthy lexer: stay conservative.
      inside = text !== owner.rope || !Ed.modeChain(owner.mode).includes('prog-mode') ||
        Ed.codeLexOf(owner, null, open, close)[bol - 1] === Ed.C.CMT;
    }
    return [bol, bol];
  };
  if (!Ed.resolveListLineRange(b, inspect, [p, p])) inspect(b.rope, 0, b);
  return inside;
});
/* The bracket matching the bracket at K, counting only the brackets CODE (codeClasses) classes as code. */
function matchBracket(b: EdBuffer, k: number, code: Uint8Array | null): number | null {
  const t = b.rope, ch = t.at(k)!;
  if (Ed.isLisp(b) && (PAIRS[ch] || CLOSE[ch])) { const cls = Ed.lexOf(b)!; if (cls[k] === Ed.C.PAR) { const o = Ed.matchParen(t, cls, k); return o === null || o === undefined ? null : o; } }
  const counts = (j: number) => !code || code[j] === Ed.C.PLAIN;
  if (PAIRS[ch]) { let d = 0; for (let j = k; j < t.length; j++) { if (!counts(j)) continue; if (t.at(j) === ch) d++; else if (t.at(j) === PAIRS[ch] && --d === 0) return j; } return null; }
  if (CLOSE[ch]) { let d = 0; for (let j = k; j >= 0; j--) { if (!counts(j)) continue; if (t.at(j) === ch) d++; else if (t.at(j) === CLOSE[ch] && --d === 0) return j; } return null; }
  return null;
}
D('symbol-bounds-at-point', '', 'Start and end (exclusive) of the symbol at point as a list, or #f.', () => {
  const b = cur(), t = b.rope, re = Ed.isLisp(b) ? /[\p{L}\p{N}_\-+*\/<>=!?:&%$^~.]/u : /[\p{L}\p{N}_]/u;
  let s = b.pt, e = b.pt;
  while (s > 0 && re.test(t.at(s - 1)!)) s--;
  while (e < t.length && re.test(t.at(e)!)) e++;
  return s < e ? L.list(s + 1, e + 1) : false;
});
D('syntax-node-bounds', 'BEG END', 'Start and end (exclusive) of each node of the buffer\'s syntax tree holding BEG..END, innermost first, as a list of lists; #f when the buffer has no tree (a web frame, edwind, a mode with no grammar).', ([s, e]: SchemeValue[]) => {
  const ns = Ed.syntax ? Ed.syntax.nodes(cur(), num(s) - 1, num(e) - 1) : null;
  return ns ? L.listOf(ns.map(([a, z]) => L.list(a + 1, z + 1))) : false;
});
D('syntax-indent-line', '[new]', 'Indent the current line by its buffer\'s tree (the grammar\'s indents query), blank or not; point in its blanks goes to its first non-blank character. NEW non-#f: the line was just opened, so a Python statement\'s line takes the likeliest level rather than keep its own. #t when it did, #f when the buffer has no indent rules (a web frame, edwind, a mode with no grammar or no indents query) or they leave the line as it is (inside a string or comment begun above).', ([fresh]: SchemeValue[]) => {
  const b = cur();
  return (Ed.syntax?.indent(b, b.pt, b.pt, true, fresh !== undefined && truthy(fresh) ? 'new' : undefined) ?? 0) > 0;
});
D('evil-select-region', 'BEG END', 'Select the text from BEG to END in characterwise Visual state.', ([s, e]: SchemeValue[]) => {
  const b = cur(); const beg = num(s) - 1, end = Math.max(beg, num(e) - 2);
  if (stateOf(b) !== 'visual') { b.mark = beg; b.pt = end; b.markActive = true; b.visual = 'char'; setState(b, 'visual'); }
  else { b.mark = beg; b.pt = end; b.visual = 'char'; }
  selectedRegion = { b, mark: beg, pt: end };
  E.keepMark = true; return false;
});
D('evil--jump-item', '', 'Position of the bracket matching the first bracket at or after point on this line, or nil.', () => {
  const b = cur(), t = b.rope, le = eol(t, b.pt);
  /* In Lisp a ( ) [ or ] in a string, a comment or a character literal (#\() is not a bracket, nor in Clojure a { or };
     in another programming language no bracket in a string or a comment is one. */
  const cls = Ed.isLisp(b) ? Ed.lexOf(b)! : null, braces = !cls || Ed.lispDialect(b) !== 'clojure', code = codeClasses(b);
  const bracket = (k: number) => { const c = t.at(k)!; return (PAIRS[c] || CLOSE[c]) && (!cls || (braces && (c === '{' || c === '}')) || cls[k] === Ed.C.PAR) && (!code || code[k] === Ed.C.PLAIN); };
  let k = b.pt; while (k < le && !bracket(k)) k++;
  if (k >= le) return false;
  const m = matchBracket(b, k, code); return m === null ? false : m + 1;
});
D('evil--class-run-boundary', 'POSITION LIMIT BIG', 'Scan the character class adjacent to POSITION toward LIMIT and return the run boundary. BIG treats all nonblank characters except newlines as one class.', ([at, to, big]: SchemeValue[]) => {
  const b = cur(), t = b.rope, lo = b.restriction?.s ?? 0, hi = b.restriction?.e ?? t.length;
  const within = (p: SchemeValue) => Math.max(lo, Math.min(hi, num(p) - 1));
  return runBoundary(t, within(at), within(to), truthy(big)) + 1;
});
/* The COUNTth pair of OPEN and CLOSE around P, as the positions of its two delimiters, or null. Only the positions
   REAL accepts are delimiters; the scan stays within LO and HI. */
function scanPair(t: EdText, open: string, close: string, count: number, p: number, lo: number, hi: number, real: (k: number) => boolean): [number, number] | null {
  let o: number | null = null;
  for (let c = 0; c < count; c++) {
    o = null;
    if (c === 0 && p < hi && t.at(p) === open && real(p)) o = p;
    else {
      let d = 0;
      for (let k = p - 1; k >= lo; k--) {
        if (!real(k)) continue;
        if (t.at(k) === close && open !== close) d++;
        else if (t.at(k) === open) { if (d === 0) { o = k; break; } d--; }
      }
    }
    if (o === null) return null;
    p = o;
  }
  let d = 0;
  for (let k = o!; k < hi; k++) {
    if (!real(k)) continue;
    if (t.at(k) === open) d++; else if (t.at(k) === close && --d === 0) return [o!, k];
  }
  return null;
}
/* Which positions hold a delimiter for a search from P: in programming buffers only code delimiters count (in Lisp,
   ( ) [ ] must be of class PAR). RUN is the string or comment P is in: what is inside it counts first, so di( still
   works in a commented-out form. */
function delimiterScope(b: EdBuffer, open: string, close: string, p: number, min: number, max: number): { real: (k: number) => boolean; run: [number, number] | null } {
  const lisp = Ed.isLisp(b), cls = lisp ? Ed.lexOf(b)! : codeClasses(b), C = Ed.C;
  if (!cls) return { real: () => true, run: null };
  const kind = (k: number) => (cls[k] === C.DOC ? C.STR : cls[k]), pk = kind(p);
  let run: [number, number] | null = null;
  if (pk === C.STR || pk === C.CMT) {
    let lo = p, hi = Math.min(max, p + 1);
    while (lo > min && kind(lo - 1) === pk) lo--;
    while (hi < max && kind(hi) === pk) hi++;
    run = [lo, hi];
  }
  const brackets = lisp && '()[]'.includes(open) && '()[]'.includes(close);
  return { run, real: brackets ? k => cls[k] === C.PAR : k => { const c = kind(k); return c !== C.STR && c !== C.CMT && c !== C.NUM; } };
}
D('delimiter-pair-at', 'OPEN CLOSE POSITION [COUNT]', 'Bounded delimiter positions as (OPEN . CLOSE) for the COUNTth enclosing pair. Use the programming syntax cache when available.', ([a, z, position, n]: SchemeValue[]) => {
  const b = cur(), open = chr(a), close = chr(z), count = optNum(n, 1), p = num(position) - 1;
  const t = b.rope, min = b.restriction?.s ?? 0, max = b.restriction?.e ?? t.length;
  if (open === null || close === null || p < min || p > max) return false;
  const { real, run } = delimiterScope(b, open, close, p, min, max);
  let pair: [number, number] | null = null, owed = count, from = p;
  if (run) {
    /* One pair out at a time: the 2nd pair from an open delimiter is the one around its own. */
    for (; owed > 0; owed--) {
      const q = scanPair(t, open, close, pair ? 2 : 1, pair ? pair[0] : p, run[0], run[1], () => true);
      if (!q) break;
      pair = q;
    }
    if (pair) from = run[0];
  }
  if (owed > 0) pair = scanPair(t, open, close, owed, from, min, max, real);
  return pair ? new L.Pair(pair[0] + 1, pair[1] + 1) : false;
});
D('evil--unmatched-delimiter', 'OPEN CLOSE COUNT', 'Position of the COUNTth OPEN before point that nothing before point closes, or with a negative COUNT of the CLOSE after point that nothing after it opens; the furthest there is when there are fewer, #f for none.', ([a, z, n]: SchemeValue[]) => {
  const b = cur(), t = b.rope, open = chr(a)!, close = chr(z)!, p = b.pt, step = num(n) < 0 ? 1 : -1;
  const min = b.restriction?.s ?? 0, max = b.restriction?.e ?? t.length, { real, run } = delimiterScope(b, open, close, p, min, max);
  const [target, other] = step > 0 ? [close, open] : [open, close];
  let owed = Math.abs(num(n)), found = -1;
  const scan = (from: number, lo: number, hi: number, counts: (k: number) => boolean) => {
    let depth = 0;
    for (let k = from; k >= lo && k < hi && owed > 0; k += step) {
      const c = t.at(k);
      if (c !== target && c !== other || !counts(k)) continue;
      if (c === other) depth++;
      else if (depth) depth--;
      else { found = k; owed--; }
    }
  };
  if (run) scan(p + step, run[0], run[1], () => true);
  scan(run ? step > 0 ? run[1] : run[0] - 1 : p + step, min, max, real);
  return found < 0 ? false : found + 1;
});
/* An opening tag up to the end of its NAME, or a closing tag as (, NAME). */
const TAG = /<(?:([^/\s<>!?"=][^/\s<>"=]*)(?=[\s>])|\/([^\s<>]+)\s*>)/g;
/* Where the opening tag whose name ends at FROM ends, or -1. A > in a quoted value is no end, nor is that of => if one
   comes after it. KNOWN holds the answers by the place of each quote passed: two tags that come to the same quote go on
   alike, so a text full of tags that never end is read once and not once for each of them. */
function tagEnd(text: string, from: number, known: Map<number, number>) {
  const mark = /["<>]|=(?:\s*'|>)/g, passed: [number, number][] = [];
  let arrow = -1, end = -1, m: RegExpExecArray | null;
  mark.lastIndex = from;
  while ((m = mark.exec(text)) && m[0] !== '<') {
    if (m[0] === '>') { end = m.index + 1; break; }
    if (m[0] === '=>') { arrow = mark.lastIndex; continue; }
    const quote = mark.lastIndex - 1, before = known.get(quote);
    if (before !== undefined) { end = before; break; }
    passed.push([quote, arrow]);
    const close = text.indexOf(text[quote], quote + 1);
    if (close < 0) break;
    mark.lastIndex = close + 1;
  }
  for (const [quote, seen] of passed) known.set(quote, end >= 0 || arrow === seen ? end : arrow);
  return end >= 0 ? end : arrow;
}
D('evil--tags-around', 'POSITION', 'The elements around POSITION, the innermost first, each #(BEG INNER-BEG INNER-END END). A tag that nothing closes, or that closes nothing, is no element. O(accessible text).', ([position]: SchemeValue[]) => {
  const b = cur(), lo = b.restriction?.s ?? 0, text = b.rope.slice(lo, b.restriction?.e ?? b.rope.length), p = num(position) - 1 - lo;
  const opened: { name: string; beg: number; end: number }[] = [], open = new Map<string, number>(), known = new Map<number, number>(), out: SchemeValue[] = [];
  TAG.lastIndex = 0;
  for (let m; (m = TAG.exec(text));) {
    const name = (m[1] ?? m[2]).toLowerCase(), many = open.get(name) ?? 0;
    if (m[1] !== undefined) {
      const end = tagEnd(text, TAG.lastIndex, known);
      if (end < 0) continue;
      TAG.lastIndex = end;
      if (text[end - 2] !== '/') { opened.push({ name, beg: m.index, end }); open.set(name, many + 1); }
      continue;
    }
    if (!many) continue;
    let o;
    do { o = opened.pop()!; open.set(o.name, open.get(o.name)! - 1); } while (o.name !== name);
    const end = TAG.lastIndex;
    if (o.beg <= p && p < end) out.push([o.beg, o.end, m.index, end].map(x => x + lo + 1));
  }
  return listOf(out);
});
/* Sentences as in Vim: one ends at . ! or ?, with any )]"' after it, before a blank or a line end, and at an empty line.
   Positions are offsets in the accessible text without its last line break. */
class Sentences {
  /* The first character of a sentence: before it, over blanks and line ends, stands such an end or an empty line. */
  static readonly START = /(?=[^ \t\r\n])(?<=(?:[.!?][)\]"']*(?=\s)|(?<![^\n])\r?\n)[ \t\r\n]*)/y;
  readonly lo: number;
  readonly text: string;
  constructor(b: EdBuffer) {
    this.lo = b.restriction?.s ?? 0;
    this.text = b.rope.slice(this.lo, b.restriction?.e ?? b.rope.length).replace(/\r?\n$/, '');
  }
  lineStart(i: number) { return i === 0 || this.text[i - 1] === '\n'; }
  lineEnd(i: number) { return i >= this.text.length || this.text[i] === '\n' || this.text[i] === '\r' && this.text[i + 1] === '\n'; }
  empty(i: number) { return this.lineStart(i) && this.lineEnd(i); }
  blank(i: number) { return this.text[i] === ' ' || this.text[i] === '\t'; }
  /* The next and the last character. The end of a line counts as one only on an empty line. */
  next(i: number) {
    if (this.lineEnd(i)) return Math.min(this.text.length, i + (this.text[i] === '\r' ? 2 : 1));
    const k = i + (this.text.codePointAt(i)! > 0xffff ? 2 : 1);
    return this.lineEnd(k) ? Math.min(this.text.length, k + (this.text[k] === '\r' ? 2 : 1)) : k;
  }
  last(i: number) {
    const before = (k: number) => k - (/\r\n|[\ud800-\udbff][\udc00-\udfff]/.test(this.text.slice(Math.max(0, k - 2), k)) ? 2 : 1);
    if (i === 0) return 0;
    const k = before(i);
    return this.lineEnd(k) && !this.lineStart(k) ? before(k) : k;
  }
  firstBlank(i: number) { while (i > 0 && this.blank(this.last(i))) i = this.last(i); return i; }
  /* Where ) and ( stop next: at a sentence, at the near end of a run of empty lines, and at the ends of the text. */
  stop(i: number, step: 1 | -1) {
    const n = this.text.length, first = this.firstBlank(i);
    /* The blanks before the first sentence of a paragraph belong to it. */
    if (step > 0 && this.blank(i) && (first === 0 || this.empty(this.last(first)))) {
      while (this.blank(i)) i = this.next(i);
      if (this.empty(i)) return i;
    }
    for (i += step; i > 0 && i < n; i += step) {
      Sentences.START.lastIndex = i;
      if (Sentences.START.test(this.text)) return i;
      if (this.empty(i) && !this.empty(step > 0 ? this.last(i) : this.next(i))) return i;
    }
    return Math.max(0, Math.min(n, i));
  }
  /* The last character of the COUNTth part after I, where sentences and the blanks between them are the parts by turns.
     SENTENCE: the first part is a sentence. */
  end(i: number, count: number, sentence: boolean) {
    for (; count > 0; count--, sentence = !sentence) {
      i = this.stop(i, 1);
      if (i === this.text.length && count > 2) count = 2 - count % 2; // from here on the parts are the last two by turns
      if (sentence) i = this.firstBlank(i);
      if (sentence || count === 1) i = this.last(i);
    }
    return i;
  }
}
D('evil--sentence-stop', 'COUNT', 'Position of the COUNTth start of a sentence after point, or before it with a negative COUNT; an empty line and the ends of the text count too. With fewer, the last of them.', ([count]: SchemeValue[]) => {
  const b = cur(), s = new Sentences(b), step = num(count) < 0 ? -1 : 1;
  let p = Math.min(b.pt - s.lo, s.text.length);
  for (let n = Math.abs(num(count)); n > 0; n--) {
    const next = s.stop(p, step);
    if (next === p) break;
    p = next;
  }
  return p + s.lo + 1;
});
D('evil--sentence-object', 'COUNT OUTER', 'COUNT sentences around point, or parts, as the blanks between two sentences are one; with OUTER sentences with their blanks. In Visual state a selection grows by them at the end point is at.', ([n, o]: SchemeValue[]) => {
  const b = cur(), s = new Sentences(b), at = (k: number) => Math.min(k - s.lo, s.text.length), p = at(b.pt);
  const outer = truthy(o), count = optNum(n, 1), visual = stateOf(b) === 'visual', after = s.stop(p, 1);
  const blanks = (from: number, to: number) => { while (from < to && s.blank(from)) from = s.next(from); return from >= to; };
  const selected = (from: number, to: number, kind: string) => L.list(from + s.lo + 1, to + s.lo + 2, intern(b.visual === 'line' && kind !== 'pair' ? 'line' : 'exclusive'), intern(kind));
  if (visual && b.mark !== b.pt) {
    const mark = at(b.mark!);
    if (p > mark) {
      const next = s.next(p) === after, inside = !blanks(s.next(p), after);
      return selected(mark, s.end(next ? after : inside ? s.stop(after, -1) : p, outer ? 2 * count : count, next || inside), 'string');
    }
    const before = blanks(s.last(p), after), start = s.stop(after, -1);
    let c = !before && start === p ? p : after, first = before || start === p;
    for (let k = outer ? 2 * count : count; k > 0 && c > 0; k--, first = !first) {
      if (first) c = s.firstBlank(c);
      if (!first || !outer && !s.blank(c)) c = s.stop(c, -1);
    }
    return selected(c, mark, 'string');
  }
  const blank = blanks(p, after), parts = outer ? 2 * count : blank ? count - 1 : count;
  let beg = blank ? s.firstBlank(p) : s.stop(after, -1), end = parts ? s.end(blank ? after : beg, parts, true) : s.last(after);
  if (outer && blank) { end = s.firstBlank(end); if (s.blank(end)) end = s.last(end); }
  else if (outer && !s.blank(end)) beg = s.firstBlank(beg);
  if (visual) return selected(beg, end, 'pair');
  const [from, to, type] = normalize(b, beg + s.lo, s.next(end) + s.lo, 'exclusive', false);
  return L.list(from + 1, to + 1, intern(type));
});
/* Whether the character at K is escaped: an odd run of backslashes before it. */
function escaped(t: EdText, k: number) { let n = 0; while (k - n > 0 && t.at(k - n - 1) === '\\') n++; return n % 2 === 1; }
/* The positions of the two quotes of the string QUOTE delimits around or after point. In a Lisp buffer, for ",
   the strings are the lexer's: the one point is in, which may run over lines, or else the first that starts
   after point on its line, so #\" is no quote; with point in a comment, the comment's text is scanned as in
   other buffers. Elsewhere, the unescaped QUOTEs of point's line, paired from its start. */
function quoteObject(b: EdBuffer, ch: string, p: number): [number, number] | null {
  const t = b.rope;
  if (ch === '"' && Ed.isLisp(b)) {
    const cls = Ed.lexOf(b)!, C = Ed.C, str = (k: number) => cls[k] === C.STR || cls[k] === C.DOC;
    if (cls[p] !== C.CMT) {
      let k = p;
      if (!str(k)) { const le = eol(t, p); k = p + 1; while (k < le && !str(k)) k++; if (k >= le) return null; }
      /* A run of string characters may hold several strings ("a""b"): walk it from its start as the lexer does. */
      let s = k; while (s > 0 && str(s - 1)) s--;
      for (;;) {
        let e = s + 1;
        while (e < t.length && t.at(e) !== '"') e += t.at(e) === '\\' ? 2 : 1;
        if (e >= t.length) return null;
        if (k <= e) return [s, e];
        s = e + 1;
        if (!str(s)) return null;
      }
    }
  }
  const ls = bol(t, p), le = eol(t, p), qs: number[] = [];
  for (let k = ls; k < le; k++) if (t.at(k) === ch && !escaped(t, k)) qs.push(k);
  for (let i = 0; i + 1 < qs.length; i += 2) if (qs[i] <= p && p <= qs[i + 1]) return [qs[i], qs[i + 1]];
  for (let i = 0; i + 1 < qs.length; i += 2) if (qs[i] > p) return [qs[i], qs[i + 1]];
  return null;
}
D('quote-pair-at', 'QUOTE POSITION', 'Bounded quote delimiter positions as (OPEN . CLOSE) for the string at or after POSITION. In Lisp a double quote uses the lexer when not in a comment.', ([q, position]: SchemeValue[]) => {
  const b = cur(), p = num(position) - 1, lo = b.restriction?.s ?? 0, hi = b.restriction?.e ?? b.rope.length;
  const quote = chr(q);
  if (quote === null || p < lo || p >= hi) return false;
  const pair = quoteObject(b, quote, p);
  return pair && pair[0] >= lo && pair[1] < hi ? new L.Pair(pair[0] + 1, pair[1] + 1) : false;
});
D('evil--block-ranges', 'BEG END', 'List of (LINE-BEG . LINE-END) pieces of the block from BEG to END.', ([s, e]: SchemeValue[]) => listOf(blockRanges(cur(), num(s) - 1, num(e) - 1).map(([a, z]) => new L.Pair(a + 1, z + 1))));
function blockRanges(b: EdBuffer, beg: number, end: number): [number, number][] {
  const t = b.rope, captured = E.blockCols;
  const block = captured?.buffer === b && captured.beg === beg && captured.end === end ? captured : null;
  if (block?.rows) return block.rows;
  const last = Math.max(beg, end - 1);
  const left = block ? block.c1 : cellColumn(t, beg), right = block ? block.c2 : cellColumn(t, last);
  const c1 = Math.min(left, right), c2 = Math.max(left, right);
  const from = block?.l1 ?? bol(t, beg), to = block?.l2 ?? bol(t, last);
  const out: [number, number][] = [], occ = b.excerptList && Ed.listOccurrence(b);
  for (let ls = from; ls <= to; ls = eol(t, ls) + 1) {
    const le = Ed.physicalContentEnd(t, eol(t, ls));
    const [start, end] = blockSpan(t, ls, le, c1, c2);
    const a = Ed.clampPoint(b, start), z = Ed.clampPoint(b, end);
    if (a !== start && scanCells(t, ls, le, 0, Infinity, a)[0] !== a ||
        z !== end && scanCells(t, ls, le, 0, Infinity, z)[0] !== z) {
      Ed.failedTextWrite(b); signal('user-error', 'The accessible block edge splits a grapheme');
    }
    // At a shared gap the following newline belongs to the empty row, not
    // to the occurrence ending at that gap. A zero-byte splice cannot say so.
    if (b.excerptList && (!occ || a < occ.base + occ.lo - occ.start || z > occ.base + occ.hi - occ.start ||
        a === z && b.excerptList.occurrenceAt(a)?.id !== occ.id)) {
      Ed.failedTextWrite(b); signal('user-error', 'The selected block crosses an excerpt occurrence boundary');
    }
    out.push([a, z]);
  }
  return out;
}
D('evil--block-overwrite', 'BEG END CHAR', 'The block from BEG to END filled with CHAR, a list of #(LINE-BEG LINE-END TEXT) after the blanks before the first CHAR. What stands beside the block stays in its column.', ([s, e, c]: SchemeValue[]) => {
  const b = cur(), t = b.rope, beg = num(s) - 1, end = num(e) - 1, block = E.blockCols, ch = chr(c)!;
  const known = block?.buffer === b && block.beg === beg && block.end === end ? block : null;
  const edges = [cellColumn(t, beg), cellColumn(t, Math.max(beg, end - 1))];
  const c1 = known?.rows ? 0 : known?.c1 ?? Math.min(...edges), c2 = known?.rows ? Infinity : known?.c2 ?? Math.max(...edges);
  const cells = Math.max(1, Ed.display.strWidth(ch));
  let indent: number | undefined;
  const rows = blockRanges(b, beg, end).map(([a, z]) => {
    let col = cellColumn(t, a), out = '', covered = 0, after = 0;
    // Of a tab or a wide letter on the edge, the part outside the block becomes blanks.
    const before = a < z ? Math.max(0, c1 - col) : 0;
    indent ??= before;
    out += ' '.repeat(before);
    for (const { segment } of (graphemes ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' })).segment(t.slice(a, z))) {
      const next = scanCells(segment, 0, segment.length, col, Infinity)[1];
      if (ch === '\n') out += ch; else covered += Math.min(next, c2 + 1) - Math.max(col, c1);
      after = Math.max(0, next - c2 - 1);
      col = next;
    }
    if (covered) {
      const n = Math.max(1, Math.floor(covered / cells));
      out += ch.repeat(n);
      after += covered - n * cells; // a letter too wide for the block takes the blanks beside it
    }
    out += ' '.repeat(Math.max(0, after));
    return [a + 1, z + 1, out];
  });
  return new L.Pair(indent ?? 0, listOf(rows));
});
D('evil--block-left-column', 'BEG END', 'Displayed column of the left edge of the block from BEG to END.', ([beg, end]: SchemeValue[]) => {
  const b = cur(), block = E.blockCols, s = num(beg) - 1, e = num(end) - 1;
  return block?.buffer === b && block.beg === s && block.end === e ? block.c1 :
    Math.min(cellColumn(b.rope, s), cellColumn(b.rope, Math.max(s, e - 1)));
});
D('evil--block-edge', 'RIGHT', 'Project the current block edge to rows of #(POSITION MISSING-COLUMNS).', ([right]: SchemeValue[]) => {
  const b = cur(), block = E.blockCols;
  if (b.visual !== 'block' || block?.buffer !== b) return signal('user-error', 'No projected Visual block');
  const { c1, c2, l1, l2 } = block, source = Ed.inlineSource(b), t = source?.rope ?? b.rope;
  const col = truthy(right) ? c2 + 1 : c1, rows: [number, number][] = [];
  for (let ls = l1; ls <= l2; ls = eol(t, ls) + 1) {
    const le = Ed.physicalContentEnd(t, eol(t, ls)), [p, actual] = scanCells(t, ls, le, 0, col, le, truthy(right));
    const at = source ? Ed.excerptPoint(b, p) : Ed.clampPoint(b, p);
    if (at === null || (source && Ed.clampPoint(b, at) !== at))
      return signal('user-error', 'The displayed block crosses the logical fence body');
    rows.push([at + 1, col === Infinity ? 0 : Math.max(0, col - (source || at === p ? actual : cellColumn(t, at)))]);
  }
  return listOf(rows);
});
function displayGap(b: EdBuffer, value: SchemeValue) {
  const p = value instanceof Ed.Marker ? value.buffer === b ? value.pos : null :
    typeof value === 'number' && Number.isSafeInteger(value) ? value - 1 : null;
  if (p === null || p < (b.restriction?.s ?? 0) || p > (b.restriction?.e ?? b.rope.length)) return signal('args-out-of-range', value);
  return p;
}
function displayGoal(value: SchemeValue, infinity = false) {
  if (typeof value !== 'number' || value < 0 || !Number.isSafeInteger(value) && !(infinity && value === Infinity))
    return signal('args-out-of-range', value);
  return value;
}
function prefixColumn(b: EdBuffer, start: number) {
  if (!Ed.inlineSource(b)) return 0;
  // Markdown's hidden row prefix consists of ASCII quoting and indentation.
  const original = b.pt; b.pt = start;
  try { return Ed.displayedColumn(b); } finally { b.pt = original; }
}
D('display-string-column', 'STRING [INITIAL]', 'Ending display column of a single-row STRING starting at INITIAL (default zero), including tab stops and grapheme widths.', ([text, initial]: SchemeValue[]) => {
  const s = str(text);
  return scanCells(s, 0, s.length, L.absent(initial) ? 0 : displayGoal(initial), Infinity)[1];
});
D('displayed-column-at', 'POSITION [AFTER]', 'Displayed column at POSITION, or just after its grapheme when AFTER is true.', ([pos, after]: SchemeValue[]) => {
  const b = cur(), t = b.rope, p = displayGap(b, pos), start = bol(t, p), limit = Ed.physicalContentEnd(t, eol(t, p));
  const [at, col] = scanCells(t, start, limit, prefixColumn(b, start), Infinity, Math.min(limit, p));
  return truthy(after) && at < limit ? scanCells(t, at, limit, col, col + 1, limit, true)[1] : col;
});
D('display-row-at', 'POSITION [COLUMN]', 'Return #(CONTENT-END NEXT-ROW) for the accessible row containing POSITION. With COLUMN, append its projected position and actual column.', ([pos, col]: SchemeValue[]) => {
  const b = cur(), t = b.rope, p = displayGap(b, pos), lf = eol(t, p), hi = b.restriction?.e ?? t.length;
  const end = Math.min(hi, Ed.physicalContentEnd(t, lf)), next = lf < hi ? lf + 2 : false;
  if (L.absent(col)) return [end + 1, next];
  const goal = displayGoal(col, true), start = bol(t, p), initial = prefixColumn(b, start);
  if (goal < initial) return signal('user-error', 'The displayed column crosses the logical fence body');
  const [at, c] = scanCells(t, start, end, initial, goal), lo = b.restriction?.s ?? 0;
  return at < lo ? [end + 1, next, lo + 1, scanCells(t, start, end, initial, Infinity, lo)[1]] : [end + 1, next, at + 1, c];
});
D('scan-display-column', 'BEG END START-COLUMN COLUMN', 'From BEG at START-COLUMN, scan text toward COLUMN without crossing END. Return #(POSITION COLUMN).', ([beg, end, initial, col]: SchemeValue[]) => {
  const b = cur(), p = displayGap(b, beg), z = displayGap(b, end);
  if (z < p) return signal('args-out-of-range', beg, end);
  const [at, c] = scanCells(b.rope, p, z, displayGoal(initial), displayGoal(col, true));
  return [at + 1, c];
});
D('new-line-start-display-column', '', 'Displayed column of the logical start of a newly inserted line.', () => {
  const b = cur(), prefix = Ed.inlineSource(b) && Ed.excerptBounds(b)?.prefix;
  let col = 0;
  if (prefix) for (let i = 0; i < prefix.length; i++) col = prefix.charCodeAt(i) === 9 ? (col + 8) & ~7 : col + 1;
  return col;
});
D('evil--publish-range-markers!', 'BEG END [COPY]', 'Set the inclusive yank or put marks on publication. COPY belongs to the whole command even without a text splice.', ([s, e, copy]: SchemeValue[]) => {
  const b = cur(), beg = num(s) - 1, end = num(e) - 1, source = Ed.inlineSource(b);
  const display = Ed.listLanguageDisplay(b) ?? b, occ = display.excerptList && Ed.listOccurrence(display);
  if (Ed.inBufferEditPlan(b)) { b.marks['['] = beg; b.marks[']'] = end; return false; }
  const range = display === b ? [beg, end] : Ed.readListLanguage(display, (_, project) => [project(beg), project(end)])!;
  const publish = () => {
    let shift = 0;
    if (occ) {
      const live = display.excerptList!.occurrence(occ.id);
      if (!live || range[0] - occ.base < live.lo - live.start || range[1] - occ.base > live.hi - live.start) return;
      shift = live.base - occ.base;
    }
    display.marks['['] = range[0] + shift; display.marks[']'] = range[1] + shift;
    if (source) {
      const a = Ed.excerptSourcePoint(b, beg), z = Ed.excerptSourcePoint(b, end);
      if (a !== null && z !== null) { source.marks['['] = a; source.marks[']'] = z; }
    }
  };
  if (truthy(copy)) publishYank(b, publish); else Ed.afterTextPublication(b, publish);
  return false;
});

/* evil-open-below (o) goes here before it opens its line: the new line goes below a closed fold. */
D('evil--end-of-line-or-fold', '', 'Move point to the end of the line, or of the closed fold that starts there.', () => {
  const b = cur(); let e = eol(b.rope, b.pt);
  if (H.foldEnd && b.folds && b.folds.length) e = H.foldEnd(b, e);
  b.pt = Ed.clampPoint(b, e); return false;
});
D('evil-first-non-blank-position', '&optional POS', 'Position of the first non-blank character on the line of POS.', ([p]: SchemeValue[]) => { const b = cur(); return firstNonBlank(b.rope, L.absent(p) ? b.pt : num(p) - 1) + 1; });
D('thing-at-point', 'THING', 'The symbol or word at point, as a string, or nil.', ([th]: SchemeValue[]) => {
  const b = cur(), t = b.rope, re = th === intern('word') ? /[\p{L}\p{N}_]/u : /[\p{L}\p{N}_\-+*/<>=!?:&%$^~.]/u;
  let s = b.pt, e = b.pt;
  while (s > 0 && re.test(t.at(s - 1)!)) s--;
  while (e < t.length && re.test(t.at(e)!)) e++;
  return s < e ? t.slice(s, e) : false;
});

for (const n of ['evil-repeat', 'evil-undo', 'evil-redo', 'evil-execute-macro', 'undo', 'undo-redo', 'evil-record-macro']) put(n, 'evil-repeat', intern('abort'));
put('evil-undo', 'evil-ex-address', intern('lines')); // :,u undoes, as in Evil
globalThis.EvilCore = { stateOf, setState, visualBounds, visualRange, readRange, keysToText, textToKeys, typeNormally, clampNormal, graphemeEdge, replacedBefore, firstNonBlank, prepareJump, exitVisual, enterInsert, defvar, D, CMD, put, get, aux, KM };
})();
