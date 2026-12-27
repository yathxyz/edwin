/* Motion: the text property `motion` gives a stretch of a buffer's text to a field, a procedure that says what is
   painted there. (FIELD BEAT ON?) answers (NEXT . PIECES). PIECES are strings and (TEXT . FACE), together as many
   characters as the stretch has; NEXT is the number of beats until the field wants to be asked again, or #f for not
   before something happens (motion-refresh!). With ON? #f it gives its picture at rest and NEXT is not used. The text stays what it is, so
   undo, search, copies, files and shared buffers know nothing of it. One clock of twelve beats a second serves every
   frame; it sleeps until a field on the screen is due, and a frame is painted only when a picture changed. */
(function () {
'use strict';
const Ed = globalThis.Ed, L = globalThis.L, E = Ed.E;
const BEAT = 1000 / 12;
// By the time of day, so that a field can compare beats with the times of events.
const now = () => Math.floor(Date.now() / BEAT);

interface Picture extends EdMotionPicture { on: boolean; round: number; asked: number; due: number }
interface View { beat: number; on: boolean; due: number; seen: Map<object, Picture>; revision: number }
const pictures = new WeakMap<object, Picture>(), failed = new WeakSet<object>(), views = new WeakMap<EdFrame, View>();
let round = 0, asking = false, timer: number | undefined;

function read(answer: SchemeValue, asked: number, on: boolean): Picture {
  const next = answer instanceof L.Pair ? answer.car : undefined, text: string[] = [], face: string[] = [];
  if (!(answer instanceof L.Pair) || next !== false && !(Number.isSafeInteger(next) && (next as number) > 0))
    return L.signal('wrong-type-argument', 'A motion field must give (NEXT . PIECES), NEXT #f or a positive number of beats', answer) as never;
  for (const piece of L.arr(answer.cdr)) {
    const styled = piece instanceof L.Pair, name = styled && piece.cdr instanceof L.Sym ? piece.cdr.name : '';
    if (styled && !Ed.validTextFace(name)) L.signal('wrong-type-argument', 'A motion field must give (TEXT . FACE), FACE an existing face', piece);
    for (const ch of L.S.str(styled ? piece.car : piece, 'motion')) {
      text.push(/\p{C}/u.test(ch) ? ' ' : ch); face.push(name);
      if (ch.length > 1) { text.push(''); face.push(''); }   // by UTF-16 unit, as positions are
    }
  }
  return { text, face, on, round, asked, due: on && next !== false ? asked + (next as number) : Infinity };
}
/* A picture that did not change stays the same object. One that moves is not asked for before it is due, whatever
   happened; one that stands still, or is not on the screen, is out of date with each refresh. */
function ask(field: object, on: boolean, beat: number): Picture | null {
  if (failed.has(field)) return null;
  const old = pictures.get(field);
  if (asking || old && old.on === on && old.asked <= beat && beat < old.due && (old.due < Infinity || old.round === round)) return old ?? null;
  asking = true;
  try {
    L.resetOps();
    const p = read(L.apply(field as SchemeValue, [beat, on]), beat, on);
    if (old && old.text.length === p.text.length && old.text.every((ch, i) => ch === p.text[i] && old.face[i] === p.face[i])) {
      old.on = on; old.round = round; old.asked = beat; old.due = p.due; return old;
    }
    pictures.set(field, p); return p;
  } catch (e) {
    failed.add(field); Ed.reportError(e); return null;
  } finally { asking = false; }
}

function begin(f: EdFrame) {
  views.set(f, { beat: now(), on: Ed.jobActivity.moves(f), due: Infinity, seen: new Map(), revision: views.get(f)?.revision ?? 0 });
}
function picture(f: EdFrame, field: SchemeValue) {
  if (!views.has(f)) begin(f);
  const v = views.get(f)!, p = ask(field as unknown as object, v.on, v.beat);
  if (p) { v.seen.set(field as unknown as object, p); v.due = Math.min(v.due, p.due); }
  return p;
}
function arm() {
  clearTimeout(timer);
  const due = Math.min(...E.frames.map(f => views.get(f)?.due ?? Infinity));
  timer = due < Infinity ? setTimeout(tick, Math.min(2 ** 31 - 1, Math.max(1, Math.ceil(due * BEAT - Date.now())))) : undefined;
  (timer as { unref?(): void } | undefined)?.unref?.();   // where a process may end, this does not hold it
}
function tick() {
  timer = undefined;
  const beat = now();
  let changed = false;
  for (const f of E.frames) {
    const v = views.get(f);
    if (!v || v.due > beat) continue;
    const on = v.on = Ed.jobActivity.moves(f), before = v.revision;
    v.due = Infinity;
    for (const [field, shown] of v.seen) {
      const p = ask(field, on, beat);
      if (p) v.due = Math.min(v.due, p.due);
      if (p !== shown) { v.revision = before + 1; if (p) v.seen.set(field, p); else v.seen.delete(field); }
    }
    if (v.revision !== before) changed = true;
  }
  if (changed) Ed.scheduleJobRender();
  arm();
}
/* What came is shown at the next beat, however much of it there is, also beside a sign that moves later. ALL is at once. */
function refresh(all = false) {
  round++;
  for (const f of E.frames) { const v = views.get(f); if (v?.seen.size) v.due = all ? 0 : Math.min(v.due, now() + 1); }
  arm();
}

/* ---------- the page ---------- */
/* A drawn line as editor-core.ts keeps it: _o where it starts, _h its HTML. A line with signs has its spans cut so that
   every character of a sign is a cell of its own, and then only the cells that differ are written. */
type Line = HTMLElement & { _o?: number; _h?: string };
interface Cell { el: HTMLElement; node: Text; text: string; base: string; face: string }
interface Stretch { span: EdTextSpan; s: number; e: number; cells: (Cell | undefined)[]; shown: Picture | null }
const lines = new WeakMap<Line, { html: string; start: number; stretches: Stretch[]; first?: HTMLElement }>();
function cut(line: Line, from: number, to: number) {
  const cells: (Cell | undefined)[] = [], add = (el: HTMLElement, at: number) => { const node = el.firstChild as Text; cells[at - from] = { el, node, text: node.data, base: el.className, face: '' }; };
  for (const span of [...line.children] as HTMLElement[]) {
    const o = Number(span.dataset.o), node = span.firstChild as Text | null;
    if (span.dataset.o === undefined || node?.nodeType !== 3 || span.dataset.len === '0' || o >= to || o + node.length <= from) continue;
    if (span.dataset.len) { add(span, o); continue; }   // a cursor is one cell already
    const text = node.data, a = Math.max(0, from - o), z = Math.min(text.length, to - o), parts: HTMLElement[] = [];
    const part = (s: number, e: number) => {
      const el = span.cloneNode(false) as HTMLElement;
      el.textContent = text.slice(s, e); el.dataset.o = String(o + s); parts.push(el); return el;
    };
    if (a) part(0, a);
    for (let k = a; k < z;) { const n = text.codePointAt(k)! > 0xffff ? 2 : 1; add(part(k, k + n), o + k); k += n; }
    if (z < text.length) part(z, text.length);
    span.replaceWith(...parts);
  }
  return cells;
}
const width = (ch: string) => Ed.display.charWidth(ch.codePointAt(0)!);
function paint(f: EdFrame, w: EdWindow) {
  const b = w.buffer, spans = b.textProperties?.get('motion') ?? [];
  let i = 0;
  for (const line of w.view!.children as HTMLCollectionOf<Line>) {
    const start = line._o;
    let held = lines.get(line);
    if (start === undefined || line._h === undefined || !spans.length && !held) continue;
    const end = Ed.eol(b.rope, start);
    while (i < spans.length && spans[i].e <= start) i++;
    const own: EdTextSpan[] = [];
    for (let k = i; k < spans.length && spans[k].s < end; k++) own.push(spans[k]);
    const cutHere = held?.first?.parentNode === line;
    if (!held || !cutHere || held.html !== line._h || held.start !== start || held.stretches.length !== own.length ||
        held.stretches.some((t, k) => t.span.value !== own[k].value || t.s !== own[k].s - start || t.e !== own[k].e - start)) {
      if (cutHere) line.innerHTML = line._h;
      if (!own.length) { lines.delete(line); continue; }
      const stretches = own.map((span): Stretch => ({ span, s: span.s - start, e: span.e - start, cells: cut(line, Math.max(0, span.s - start), Math.min(end, span.e) - start), shown: null }));
      lines.set(line, held = { html: line._h, start, stretches, first: stretches.flatMap(t => t.cells).find(c => c)?.el });
    }
    for (const t of held.stretches) {
      const p = picture(f, t.span.value) as Picture | null, skip = Math.max(0, -t.s);
      if (t.shown === p) continue;
      t.shown = p;
      t.cells.forEach((c, k) => {
        if (!c) return;
        // Where there is no picture, or a character of another size, the text itself shows, as in a grid.
        const sign = p?.text[k + skip], fits = !!sign && sign.length === c.text.length && width(sign) === width(c.text);
        const ch = fits ? sign : c.text, face = fits ? p!.face[k + skip] : '';
        if (c.node.data !== ch) c.node.data = ch;
        if (c.face !== face) { c.face = face; c.el.className = face ? `${c.base} ${face}` : c.base; }
      });
    }
  }
}
Ed.motion = {
  begin, end: arm, picture, paint, refresh,
  revision: f => views.get(f)?.revision ?? 0,
  get timerPending() { return timer !== undefined; },
};
L.D('motion-put!', 'START END FIELD', 'Let FIELD paint the text from START to END of the current buffer: a procedure of the beat, twelve a second, and whether motion is on, that gives (NEXT . PIECES). PIECES are strings and (TEXT . FACE), as many characters as the text has; NEXT is the beats until FIELD is asked again, or #f for not before motion-refresh!. The text itself does not change.', ([s, e, field]: SchemeValue[]) => {
  L.call('put-text-property', [s, e, L.intern('motion'), field]); return false;
});
L.D('motion-refresh!', '', 'Something happened that motion fields show: ask those that stand still again. One that moves is asked when its NEXT beats are over.', () => { refresh(); return false; });
L.D('motion-beat', '', 'The beat it is now: twelve a second, counted from 1970 as the times of events are.', () => now());
L.CMD('motion-toggle', '', '', 'Stop or start all motion.', () => {
  const on = L.get('motion-moves?') === false;
  L.set('motion-moves?', on); Ed.message(on ? 'Motion is on' : 'Motion is off'); return false;
});
})();
