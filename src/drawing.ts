/// <reference path="./drawing.d.ts" />
/// <reference path="./babel-core.d.ts" />
/* Drawing results are data. Only explicit Babel execution in a live frame installs a callback. */
type EdDrawingPlayback = { period: number; draw(now: number): EdDrawingPicture };
type EdDrawingResult = { picture: EdDrawingPicture; animation?: EdDrawingPlayback };

const EdDrawingValues = (function () {
'use strict';
const MAX_DIMENSION = 4096, MAX_COORD = 1_000_000, MAX_COMMANDS = 1024, MAX_TEXT = 256;
const MAX_PAYLOAD = 2 * 1024 * 1024;
const DEFAULT_COLOR = '#808080';
const HEX = /^#[\da-f]{3}(?:[\da-f]{3})?$/i;
const COLORS: Readonly<Record<string, string>> = {
  black: '#000000', white: '#ffffff', red: '#ff0000', green: '#008000',
  blue: '#0000ff', yellow: '#ffff00', orange: '#ffa500', purple: '#800080',
  gray: '#808080', grey: '#808080', cyan: '#00ffff', magenta: '#ff00ff',
};
const cleanText = (s: string) => s.replace(/[\x00-\x1f\x7f]/g, ' ').toWellFormed();
const between = (x: unknown, min: number, max: number): x is number => typeof x === 'number' && x >= min && x <= max;
const coord = (x: unknown): x is number => between(x, -MAX_COORD, MAX_COORD);
const size = (x: unknown): x is number => between(x, 0, MAX_COORD);
const positive = (x: unknown, max = MAX_COORD): x is number => between(x, Number.MIN_VALUE, max);
const dimension = (x: unknown): x is number => positive(x, MAX_DIMENSION);
const hex = (s: unknown): s is string => typeof s === 'string' && (s.length === 4 || s.length === 7) && HEX.test(s);

/* One versioned JSON array on one physical line. Fixed command tags/arity, strict colors and bounded
   inputs make any persisted note safe to display without running Scheme or interpreting markup. */
function validCommand(c: unknown): c is EdDrawingCommand {
  if (!Array.isArray(c) || !hex(c[c.length - 1]) || !coord(c[1]) || !coord(c[2])) return false;
  switch (c[0]) {
    case 'l': return c.length === 7 && coord(c[3]) && coord(c[4]) && positive(c[5]);
    case 'r': return c.length === 6 && size(c[3]) && size(c[4]);
    case 'c': return c.length === 5 && size(c[3]);
    case 't': return c.length === 6 && typeof c[3] === 'string' && c[3].length <= MAX_TEXT && positive(c[4]);
    default: return false;
  }
}
type Stored = { payload: string; picture: EdDrawingPicture & { commands: EdDrawingCommand[] }; id?: string };
function decode(payload: string): Stored | undefined {
  if (payload.length > MAX_PAYLOAD) return;
  let data: unknown;
  try { data = JSON.parse(payload); } catch { return; }
  if (!Array.isArray(data) || (data.length !== 4 && data.length !== 5) || data[0] !== 1 || !dimension(data[1]) ||
      !dimension(data[2]) || !Array.isArray(data[3]) || data[3].length > MAX_COMMANDS ||
      (data.length === 5 && (typeof data[4] !== 'string' || !/^[a-z0-9.]{1,64}$/.test(data[4])))) return;
  const commands: EdDrawingCommand[] = [];
  for (const c of data[3]) {
    if (!validCommand(c)) return;
    commands.push(c[0] === 't' ? ['t', c[1], c[2], cleanText(c[3]), c[4], c[5]] : c);
  }
  return { payload, picture: { width: data[1], height: data[2], commands }, id: data[4] };
}

const esc = (s: string) => s.replace(/[&<>"']/g, c => c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c === '"' ? '&quot;' : '&#39;');
function svg(p: EdDrawingPicture): string {
  let body = '';
  for (const c of p.commands) {
    switch (c[0]) {
      case 'l': body += `<line x1="${c[1]}" y1="${c[2]}" x2="${c[3]}" y2="${c[4]}" stroke-width="${c[5]}" stroke="${c[6]}" stroke-linecap="round"/>`; break;
      case 'r': body += `<rect x="${c[1]}" y="${c[2]}" width="${c[3]}" height="${c[4]}" fill="${c[5]}"/>`; break;
      case 'c': body += `<circle cx="${c[1]}" cy="${c[2]}" r="${c[3]}" fill="${c[4]}"/>`; break;
      case 't': body += `<text x="${c[1]}" y="${c[2]}" font-family="monospace" font-size="${c[4]}" fill="${c[5]}">${esc(c[3])}</text>`; break;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${p.width} ${p.height}" overflow="hidden" role="img" aria-label="Drawing">${body}</svg>`;
}

function install(S: SchemeApi, resetOps?: () => void) {
  const { D, watchdog } = S;
  const fail = (message: string): never => { throw new S.SchemeError('user-error', message, []); };

  class Surface implements SchemeForeign {
    readonly __type = 'drawing';
    color = DEFAULT_COLOR;
    commands: EdDrawingCommand[];
    callback?: { proc: SchemeProcedure | SchemeParam; period: number };
    readonly width: number;
    readonly height: number;
    constructor(width: number, height: number, commands: EdDrawingCommand[] = []) {
      this.width = width;
      this.height = height;
      this.commands = commands;
    }
    __print() { return `#<drawing ${this.width}×${this.height}>`; }
    add(command: EdDrawingCommand) {
      if (this.commands.length >= MAX_COMMANDS) fail('Drawing has too many commands');
      this.commands.push(command);
      return this;
    }
  }

  const surface = (v: SchemeValue, who: string): Surface => {
    if (v instanceof Surface) return v;
    throw S.typeErr('drawing', v, who);
  };
  function number(v: SchemeValue, who: string, ok: (n: unknown) => boolean): number {
    const n = S.num(v, who);
    if (!ok(n)) fail(`${who}: drawing number out of range`);
    return n;
  }
  D('drawing', 'width height', 'Create an empty drawing of WIDTH × HEIGHT units.', ([w, h]) =>
    new Surface(number(w, 'drawing', dimension), number(h, 'drawing', dimension)));
  D('drawing?', 'value', 'Return #t if VALUE is a drawing.', ([v]) => v instanceof Surface);
  D('drawing-color!', 'drawing color', 'Set the drawing color to #RGB, #RRGGBB, or a basic color name.', ([v, c]) => {
    const who = 'drawing-color!', d = surface(v, who), name = S.str(c, who).toLowerCase();
    const color = Object.hasOwn(COLORS, name) ? COLORS[name] : name;
    if (!hex(color)) fail(`${who}: expected a hex color or a basic color name`);
    d.color = color;
    return d;
  });
  D('drawing-line!', 'drawing x1 y1 x2 y2 &optional width', 'Stroke a line, one unit wide by default.', ([v, x1, y1, x2, y2, w]) => {
    const who = 'drawing-line!', d = surface(v, who);
    return d.add(['l', number(x1, who, coord), number(y1, who, coord), number(x2, who, coord), number(y2, who, coord), w === undefined ? 1 : number(w, who, positive), d.color]);
  });
  D('drawing-rect!', 'drawing x y width height', 'Fill a rectangle with top left at (X, Y).', ([v, x, y, w, h]) => {
    const who = 'drawing-rect!', d = surface(v, who);
    return d.add(['r', number(x, who, coord), number(y, who, coord), number(w, who, size), number(h, who, size), d.color]);
  });
  D('drawing-circle!', 'drawing x y radius', 'Fill a circle centered at (X, Y).', ([v, x, y, r]) => {
    const who = 'drawing-circle!', d = surface(v, who);
    return d.add(['c', number(x, who, coord), number(y, who, coord), number(r, who, size), d.color]);
  });
  D('drawing-text!', 'drawing x y text &optional size', 'Draw TEXT with left baseline at (X, Y), in 12-unit monospace by default.', ([v, x, y, t, z]) => {
    const who = 'drawing-text!', d = surface(v, who), text = S.str(t, who);
    if (text.length > MAX_TEXT) fail(`${who}: drawing text is too long`);
    return d.add(['t', number(x, who, coord), number(y, who, coord), cleanText(text), z === undefined ? 12 : number(z, who, positive), d.color]);
  });
  D('drawing-on-frame!', 'drawing proc &optional fps', 'While this result is visible in its evaluating frame, call PROC with a blank drawing and elapsed seconds. FPS defaults to 30 and is clamped to 1–30.', ([v, p, fps]) => {
    const who = 'drawing-on-frame!', d = surface(v, who), hz = fps === undefined ? 30 : number(fps, who, n => positive(n, Number.MAX_VALUE));
    d.callback = { proc: S.proc(p, who), period: 1000 / Math.min(30, Math.max(1, hz)) };
    return d;
  });

  function animation(d: Surface): EdDrawingPlayback | undefined {
    const callback = d.callback;
    if (!callback) return;
    const color = d.color;
    let started: number | undefined;
    return {
      period: callback.period,
      draw(now: number): EdDrawingPicture {
        started ??= now;
        const commands = d.commands, previousColor = d.color, previousCallback = d.callback;
        const limit = watchdog.limitMs;
        try {
          d.commands = [];
          d.color = color;
          watchdog.limitMs = Math.min(limit, 50);
          if (resetOps) resetOps(); else watchdog.reset();
          // Generator-mode closures also have a synchronous entry point for callProc.
          S.callProc(callback.proc, [d, (now - started) / 1000]);
          return { width: d.width, height: d.height, commands: d.commands };
        } finally {
          watchdog.limitMs = limit;
          d.commands = commands;
          d.color = previousColor;
          d.callback = previousCallback;
        }
      },
    };
  }
  function result(value: SchemeValue): EdDrawingResult | undefined {
    if (!(value instanceof Surface)) return;
    const { width, height, commands } = value;
    const picture = { width, height, commands: commands.slice() }, playback = animation(value);
    return playback ? { picture, animation: playback } : { picture };
  }
  function fromPayload(payload: string) {
    const p = decode(payload)?.picture;
    if (!p) return fail('Invalid drawing result');
    return new Surface(p.width, p.height, p.commands);
  }
  return { result, svg, decode, surface, animation, fromPayload };
}

/* The standalone share bundle only uses the value runtime. */
if (globalThis.Ed) globalThis.EdDrawing = (function () {
const { Ed, L } = globalThis, { E } = Ed, { S, D } = L;
const { surface, animation, fromPayload } = install(S, L.resetOps);

function encode(p: EdDrawingPicture, id?: string): string {
  return JSON.stringify(id === undefined ? [1, p.width, p.height, p.commands] : [1, p.width, p.height, p.commands, id]);
}

const indices = new WeakMap<EdBuffer, { ver: number; rows: Map<number, Stored> }>();
function index(b: EdBuffer): Map<number, Stored> | undefined {
  if (b.mode !== 'markdown-mode' && (!Ed.modeParents.has(b.mode) || !Ed.modeChain(b.mode).includes('markdown-mode'))) return;
  let cached = indices.get(b);
  if (cached?.ver === b.ver) return cached.rows;
  const rows = new Map<number, Stored>();
  const text = b.text;
  if (text.includes('result') && text.includes('image')) {
    for (const r of EdBabelCore.parse(text).results) {
      if (r.bodyStart === undefined) continue;
      const stored = decode(r.text);
      if (stored) rows.set(r.bodyStart, stored);
    }
  }
  cached = { ver: b.ver, rows };
  indices.set(b, cached);
  return rows;
}

/* A marker follows editing above the result. A matching snapshot is required before the local
   closure can run, so edited/replaced results cannot accidentally inherit another result's loop. */
type Animation = {
  kind: 'local';
  buffer: EdBuffer; marker: EdMarker; payload: string;
  playback: EdDrawingPlayback; next: number; picture?: EdDrawingPicture;
  id?: string; framePayload?: string;
};
type RemoteLoop = {
  kind: 'remote'; buffer: EdBuffer; line: number; stored: Stored; next: number;
  pending?: boolean; done?: boolean; picture?: EdDrawingPicture;
};
type FrameTarget = Animation | RemoteLoop;
type BufferLoops = { items: Set<Animation>; rows: Map<number, Animation>; ver: number };
type Registrations = { buffers: Map<EdBuffer, BufferLoops>; shown?: Set<FrameTarget>; seen?: Set<FrameTarget> };
type FrameLoops = Registrations & {
  shown: Set<FrameTarget>; seen: Set<FrameTarget>; remote: WeakMap<Stored, RemoteLoop>;
  timer?: number; due?: number; unlisten?: () => void;
};
const loops = new WeakMap<EdFrame, FrameLoops>();
const pending = new WeakMap<EdBuffer, Set<string>>();
const daemonLoops = new Map<EdDrawingOwner, Registrations>();
let currentOwner: (() => EdDrawingOwner | null) | undefined;
let daemonEpoch = '', serial = 0;
function remove(s: Registrations, list: BufferLoops, a: Animation) {
  if (a.marker.pos !== null) list.rows.delete(a.marker.pos);
  a.marker.release();
  list.items.delete(a);
  s.shown?.delete(a);
  s.seen?.delete(a);
  if (!list.items.size) s.buffers.delete(a.buffer);
}
function loopRows(s: Registrations, b: EdBuffer) {
  const list = s.buffers.get(b);
  if (!list || list.ver === b.ver) return list;
  list.ver = b.ver;
  list.rows.clear();
  const stored = index(b);
  for (const a of list.items) {
    const pos = a.marker.pos;
    if (pos === null || stored?.get(pos)?.payload !== a.payload) remove(s, list, a);
    else list.rows.set(pos, a);
  }
  return list;
}
function stop(s: FrameLoops) {
  clearTimeout(s.timer);
  s.timer = s.due = undefined;
}

function drawFrame(a: Animation, now: number): EdDrawingPicture {
  a.next = now + a.playback.period;
  return a.playback.draw(now);
}
function poll(f: EdFrame, s: FrameLoops, a: RemoteLoop, now: number) {
  if (a.buffer.inflight || a.buffer.queue?.length || a.buffer.sync?.opening) {
    a.next = now + 100;
    return;
  }
  const id = a.stored.id!;
  let requests = pending.get(a.buffer);
  if (!requests) pending.set(a.buffer, requests = new Set());
  if (requests.has(id)) { a.next = now + 100; return; }
  requests.add(id);
  a.pending = true;
  void Ed.sync.call({ cmd: '%drawing-frame', buf: String(a.buffer.id), args: [a.line, id], ctx: {}, frame: f }).then(reply => {
    requests.delete(id);
    a.pending = false;
    a.next = now + 100;
    let value: SchemeValue;
    if (typeof reply.value === 'string') {
      try { value = S.read(reply.value); } catch { value = false; }
    }
    if (Array.isArray(value) && value.length === 2 && between(value[0], 1000 / 30, 1000) && typeof value[1] === 'string') {
      a.next = now + value[0];
      const frame = decode(value[1])?.picture;
      if (frame && frame.width === a.stored.picture.width && frame.height === a.stored.picture.height) {
        a.picture = frame;
        if (s.shown.has(a) && !f.root?.ownerDocument.hidden) { f._rkey = null; Ed.scheduleRender(); }
      } else a.done = true;
    } else if (reply.error?.condition !== 'offline' && reply.error?.condition !== 'disconnected') {
      a.done = true;
    }
    arm(f, s);
  });
}
function arm(f: EdFrame, s: FrameLoops) {
  let due = Infinity;
  if (!f.root?.ownerDocument.hidden) {
    for (const a of s.shown) {
      if (a.kind === 'remote' && (a.done || a.pending || Ed.sync?.state !== 'online')) continue;
      due = Math.min(due, a.next);
    }
  }
  if (due === s.due) return;
  stop(s);
  if (due === Infinity) return;
  s.due = due;
  s.timer = setTimeout(() => {
    s.timer = s.due = undefined;
    if (f.root?.ownerDocument.hidden) return;
    let changed = false;
    for (const a of s.shown) {
      const now = performance.now();
      if (now < a.next) continue;
      if (a.kind === 'remote') {
        if (!a.done && !a.pending && Ed.sync?.state === 'online') {
          if (index(a.buffer)?.get(a.line) === a.stored) poll(f, s, a, now);
          else s.shown.delete(a);
        }
        continue;
      }
      if (!loopRows(s, a.buffer)?.items.has(a)) continue;
      try {
        Ed.withFrame(f, () => {
          const save = E.current;
          E.current = a.buffer;
          try { a.picture = drawFrame(a, now); }
          finally { E.current = save; }
        });
      } catch (e) {
        const list = s.buffers.get(a.buffer);
        if (list) remove(s, list, a);
        Ed.reportError(e);
      }
      changed = true;
    }
    if (changed) { f._rkey = null; Ed.scheduleRender(); }
    arm(f, s);
  }, Math.max(0, Math.ceil(due - performance.now())));
}
function state(f: EdFrame) {
  let s = loops.get(f);
  if (!s) {
    const made: FrameLoops = { buffers: new Map(), shown: new Set(), seen: new Set(), remote: new WeakMap() };
    loops.set(f, s = made);
    const doc = f.root?.ownerDocument;
    const change = () => arm(f, made);
    const disconnect = Ed.sync?.on('state', change);
    doc?.addEventListener('visibilitychange', change);
    made.unlisten = () => { doc?.removeEventListener('visibilitychange', change); disconnect?.(); };
  }
  return s;
}
Ed.onFrameEvent(({ type, frame: f, buffer: b }) => {
  if (!f) return;
  const s = loops.get(f);
  if (!s) return;
  if (type === 'blur' && !E.frames.includes(f)) {
    for (const list of s.buffers.values()) for (const a of list.items) remove(s, list, a);
    s.shown.clear();
    s.seen.clear();
    s.unlisten?.();
    stop(s);
    loops.delete(f);
  } else if (type === 'edited' && b && s.buffers.has(b)) {
    loopRows(s, b);
    arm(f, s);
  }
});
D('%release-buffer-drawings', '', 'Release this buffer’s local drawing callbacks.', () => {
  for (const f of E.frames) {
    const s = loops.get(f), list = s?.buffers.get(E.current);
    if (s && list) { for (const a of list.items) remove(s, list, a); arm(f, s); }
  }
  for (const s of daemonLoops.values()) {
    const list = s.buffers.get(E.current);
    if (list) for (const a of list.items) remove(s, list, a);
  }
  return false;
});
L.addHook('kill-buffer-hook', L.intern('%release-buffer-drawings'));

function register([v, pos, body]: SchemeValue[]): false {
  const d = surface(v, '%drawing-image-register'), start = S.int(pos) - 1, payload = S.str(body);
  const f = E.frame, b = E.current, owner = !f && currentOwner?.();
  const row = b.rope.lineStart(b.rope.lineOf(start) + 1);
  const stored = index(b)?.get(row);
  if (stored?.payload !== payload) return false;
  let s = f ? loops.get(f) : owner ? daemonLoops.get(owner) : undefined;
  let list = s && loopRows(s, b);
  const old = list?.rows.get(row);
  if (s && list && old) remove(s, list, old);
  const playback = d.callback && (f || (owner && !owner.closed && stored.id)) ? animation(d) : undefined;
  if (playback) {
    if (f) s ??= state(f);
    else if (!s && owner) {
      const registered: Registrations = { buffers: new Map() };
      daemonLoops.set(owner, s = registered);
      owner.onClose(() => {
        for (const list of registered.buffers.values()) for (const a of list.items) remove(registered, list, a);
        daemonLoops.delete(owner);
      });
    }
    if (!s) return false;
    list = s.buffers.get(b);
    if (!list) s.buffers.set(b, list = { items: new Set(), rows: new Map(), ver: b.ver });
    const loop: Animation = { kind: 'local', buffer: b, marker: b.marker(row, 'after'), payload,
      playback, id: stored.id, next: 0 };
    list.items.add(loop);
    list.rows.set(row, loop);
  }
  if (f && (old || d.callback)) { f._rkey = null; Ed.scheduleRender(); }
  return false;
}

/* The same transport frame that explicitly ran Babel may pull frames; no timers run in edwind.
   The opaque per-execution ID is inert after the owning frame goes away or the result is edited. */
function daemonFrame(line: number, id: string): SchemeValue {
  const owner = currentOwner?.(), s = owner && !owner.closed && daemonLoops.get(owner);
  if (!s) return false;
  const list = loopRows(s, E.current), a = list?.rows.get(line);
  if (!list || !a || a.id !== id) return false;
  const now = performance.now();
  try {
    if (now >= a.next) a.framePayload = encode(drawFrame(a, now));
    return a.framePayload ? [a.playback.period, a.framePayload] : false;
  } catch (e) {
    remove(s, list, a);
    Ed.reportError(e);
    return false;
  }
}

D('%drawing-image-payload', 'drawing', 'Serialize a drawing snapshot, never the procedure that animates it.', ([v]: SchemeValue[]) => {
  const d = surface(v, '%drawing-image-payload');
  const id = d.callback && currentOwner?.() ? `${daemonEpoch}.${(++serial).toString(36)}` : undefined;
  return encode(d, id);
});
D('%drawing-image-value', 'payload', 'Read a persisted drawing as a Scheme value, without running code.', ([v]: SchemeValue[]) =>
  fromPayload(S.str(v, '%drawing-image-value')));
D('%drawing-image-register', 'drawing start payload', 'Attach the drawing’s local callback to the stored Babel result.', register);

return {
  active: b => !!index(b)?.size,
  at(b, line, f) {
    const stored = index(b)?.get(line);
    if (!stored) return;
    const s = f && loops.get(f);
    return (s && (loopRows(s, b)?.rows.get(line)?.picture ?? s.remote.get(stored)?.picture)) ?? stored.picture;
  },
  svg,
  begin(f) { loops.get(f)?.seen.clear(); },
  visible(f, b, line) {
    const local = loops.get(f);
    const a = local && loopRows(local, b)?.rows.get(line);
    if (a) { local!.seen.add(a); return; }
    if (!b.shared) return;
    const stored = index(b)?.get(line);
    if (!stored?.id) return;
    const s = local ?? state(f);
    let remote = s.remote.get(stored);
    if (!remote) s.remote.set(stored, remote = { kind: 'remote', buffer: b, line, stored, next: 0 });
    if (!remote.done) s.seen.add(remote);
  },
  end(f) {
    const s = loops.get(f);
    if (s) { const prev = s.shown; s.shown = s.seen; s.seen = prev; arm(f, s); }
  },
  daemon(owner) {
    currentOwner = owner;
    daemonEpoch = Math.random().toString(36).slice(2);
  },
  daemonFrame,
} satisfies EdDrawingApi;
})();

return { install, svg, decode };
})();
