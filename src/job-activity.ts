/* Job activity is redisplay state, never buffer state. One clock serves every frame and only
   wakes for the first reveal, a pending progress change, or an actual animation step. */
(function () {
'use strict';
const Ed = globalThis.Ed, L = globalThis.L, E = Ed.E;
// The standalone page owns its frame CSS; the console and embedded frames use FRAME_CSS.
// Install activity styles once for both, with palette variable fallbacks for the standalone page.
Ed.host.page.addStyle('edwin-job-activity-style', `
:where(.edwin-frame, #frame) .win[data-job-cursor="busy"] { --ed-job-cursor-color: var(--ed-fn, var(--fn)); }
:where(.edwin-frame, #frame) .win[data-job-cursor="writing"] { --ed-job-cursor-color: var(--ed-st, var(--st)); }
:where(.edwin-frame, #frame):not(.unfocused) .win.selected[data-job-cursor] .text .cur:not(.ghost) {
  --ed-cursor-paint: color-mix(in srgb, var(--ed-cursor, var(--cursor)), var(--ed-job-cursor-color) var(--ed-job-cursor-mix));
}
:where(.edwin-frame, #frame) .job-marks { position: absolute; overflow: hidden; pointer-events: none; }
:where(.edwin-frame, #frame) .job-mark { position: absolute; color: var(--ed-fn, var(--fn)); background: var(--ed-bg, var(--bg)); line-height: 1.5; white-space: pre; }
:where(.edwin-frame, #frame) .job-mark.at-cursor { font-size: 0.68em; transform: translateX(0.75em); border-radius: 2px; }
:where(.edwin-frame, #frame) :is(.ml-job-owner, .ml-job-global) { color: var(--ed-fn, var(--fn)); font-weight: 600; }
`);
const REVEAL = 300, STEP = 125;
const sets = new Map<string, readonly string[]>([
  ['ascii', ['|', '/', '-', '\\']],
  ['dots', [...'⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏']],
  ['bar', [...'▁▂▃▄▅▆▇█▇▆▅▄▃▂']],
  ['box', [...'◰◳◲◱']],
]);
const kindStyle = new Map<EdJobKind, string>([['network', 'dots'], ['ai', 'bar'], ['tangle', 'box']]);
const kinds: Record<EdJobKind, true> = { work: true, network: true, ai: true, tangle: true };
let defaultStyle = 'ascii', enabled = true, nativeReduced = false;
const query = '(prefers-reduced-motion: reduce)';
const media = typeof matchMedia === 'function' ? matchMedia(query) : null;
const motion = (f: EdFrame) => enabled && (f.root ? !media?.matches && !f.root.ownerDocument?.hidden
  : !f.backend?.gui || (!nativeReduced && !f.backend.hidden && L.get('gui-motion') !== false));

type Entry = { job: EdJob<unknown>; meter: string };
let running: EdJob<unknown>[] = [];
let visible: Entry[] = [], timer: number | undefined, due = Infinity, signature = '', lastPaint = -Infinity, phase = 0, revision = 0;
const empty: EdJobWindowActivity = { owner: null, global: null, placeholders: [], cursor: null };
function progressBar(progress: EdJobProgress | null) {
  const p = progress?.fraction ?? (progress?.count !== undefined && progress.total && progress.total > 0 ? progress.count / progress.total : undefined);
  if (p === undefined || !Number.isFinite(p)) return '';
  const n = Math.max(0, Math.min(5, Math.round(p * 5)));
  return '[' + '='.repeat(n) + '-'.repeat(5 - n) + ']';
}
function project(f: EdFrame) {
  const root = f === E.frame ? L.get('project-root') : f.tab?.project;
  return typeof root === 'string' && root ? root.replace(/[\\/]+$/, '') || '/' : null;
}
const relevant = (job: EdJob<unknown>, b: EdBuffer, root: string | null) => job.owner === b || (typeof job.owner === 'string'
  && !!root && (job.owner.replace(/[\\/]+$/, '') || '/') === root);
function position(job: EdJob<unknown>) {
  const mark = job.placeholder;
  const p = mark?.position();
  return mark && p !== undefined && Number.isInteger(p) && p >= 0 && p <= mark.buffer.rope.length ? p : null;
}
function preferred(old: Entry | undefined, next: Entry) {
  return !old || (next.job.foreground && !old.job.foreground) || (next.job.foreground === old.job.foreground && next.job.id > old.job.id) ? next : old;
}
function glyph(job: EdJob<unknown>, tick: number) {
  const frames = sets.get(kindStyle.get(job.kind) ?? defaultStyle)!;
  return frames[tick % frames.length];
}
function activity(f: EdFrame, w: EdWindow): EdJobWindowActivity {
  if (!visible.length || w.previewOnly) return empty;
  const b = w.buffer, selected = w === f.sel && f === E.frame, root = selected ? project(f) : null;
  const tick = motion(f) ? phase : 0;
  let owner: Entry | undefined, global: Entry | undefined, count = 0, busy = false, writing = false;
  const placeholders: EdJobActivityMark[] = [];
  for (const v of visible) {
    const job = v.job, applies = relevant(job, b, root);
    if (applies) { owner = preferred(owner, v); count++; }
    if (selected) global = preferred(global, v);
    if (selected && job.foreground && (applies || job.owner === null)) busy = true;
    if (job.placeholder?.buffer === b) {
      const p = position(job);
      if (p !== null) {
        if (!placeholders.some(mark => mark.pos === p)) placeholders.push({ pos: p, glyph: glyph(job, tick) });
        if (selected && job.kind === 'ai' && p === b.pt) writing = true;
      }
    }
  }
  const field = (v: Entry, n: number, suffix = '') => ({ text: (v.meter || glyph(v.job, tick)) + suffix, count: n, title: n === 1 ? v.job.name : `${n} jobs · ${v.job.name}` });
  const cursor = f.focused && !f.mini ? writing ? { kind: 'writing' as const, mix: 0.68 } : busy ?
    { kind: 'busy' as const, mix: tick ? 0.48 - 0.17 * Math.cos(tick * Math.PI / 8) : 0.31 } : null : null;
  return { owner: owner ? field(owner, count, count > 1 ? `+${count - 1}` : '') : null, global: global ? field(global, visible.length) : null, placeholders, cursor };
}

function arm(at: number) {
  if (due === at) return;
  clearTimeout(timer);
  due = at;
  timer = Number.isFinite(at) ? setTimeout(() => { due = Infinity; timer = undefined; refresh(); }, Math.max(0, Math.ceil(at - performance.now()))) : undefined;
}
function refresh(painting = false, settings = false) {
  if (!running.length && !visible.length) {
    if (timer !== undefined) arm(Infinity);
    return;
  }
  const now = performance.now(), frames = E.frames;
  let reveal = Infinity, next: Entry[] = [], ticking = false, marks = '';
  if (frames.length) for (const job of running) {
    const at = job.startedAt + REVEAL;
    if (at > now) { reveal = Math.min(reveal, at); continue; }
    next.push({ job, meter: progressBar(job.progress) });
    if (job.placeholder) marks += ':' + job.id + '@' + position(job);
  }
  if (next.length && frames.some(motion)) {
    const selected = E.frame;
    const cursor = selected && !selected.backend?.tty && (selected.root || selected.backend?.gui) && motion(selected)
      && selected.focused && !selected.mini && selected.sel;
    const root = cursor ? project(selected!) : null;
    ticking = next.some(({ job, meter }) => !meter || job.placeholder || (cursor && job.foreground && (job.owner === null || relevant(job, cursor.buffer, root))));
  }
  const key = next.map(({ job, meter }) => `${job.id}${meter}`).join(',') + marks;
  const elapsed = now - lastPaint;
  // Preserve immediate lifecycle and settings feedback, but coalesce noisy progress into the next beat.
  const lifecycle = next.length !== visible.length || next.some((x, i) => x.job !== visible[i]?.job);
  const advance = ticking && visible.length > 0 && elapsed >= STEP;
  if (lifecycle || (settings && next.length) || advance || (key !== signature && elapsed >= STEP)) {
    if (!next.length || !visible.length) phase = 0;
    else if (advance) phase++;
    visible = next;
    signature = key;
    revision++;
    lastPaint = now;
    if (!painting) Ed.scheduleJobRender();
  }
  arm(Math.min(reveal, ticking || key !== signature ? lastPaint + STEP : Infinity));
}

function name(value: SchemeValue) { return value instanceof L.Sym ? value.name : typeof value === 'string' ? value : ''; }
function style(value: SchemeValue) {
  const n = name(value);
  return sets.has(n) ? n : L.signal('wrong-type-argument', 'Unknown spinner frame set', value);
}
L.magic('job-spinner-style', () => L.intern(defaultStyle), value => {
  defaultStyle = style(value); refresh(false, true);
}, 'Default named spinner frame set. Use set-job-spinner-style! for a particular job kind.');
L.D('set-job-spinner-style!', 'kind style', 'Set the spinner frame set STYLE for KIND (work, network, ai or tangle); #f uses job-spinner-style.', ([k, s]: SchemeValue[]) => {
  const kind = name(k);
  if (!Object.hasOwn(kinds, kind)) L.signal('wrong-type-argument', 'Unknown job kind', k);
  if (s === false) kindStyle.delete(kind as EdJobKind); else kindStyle.set(kind as EdJobKind, style(s));
  refresh(false, true);
  return s;
});
L.D('define-spinner-frames!', 'name frames', 'Define a spinner frame set NAME. FRAMES is a string, list or vector of visible one-cell characters.', ([key, frames]: SchemeValue[]) => {
  const n = name(key);
  const xs = typeof frames === 'string' ? [...frames] : Array.isArray(frames) ? frames : L.arr(frames);
  const glyphs = xs.map(x => typeof x === 'string' ? x : x instanceof L.Char ? L.chr(x) : null);
  if (!n || !glyphs.length || glyphs.some(x => !x || !/^[^\p{C}\p{Z}]$/u.test(x) || Ed.display.charWidth(x.codePointAt(0)!) !== 1)) {
    L.signal('wrong-type-argument', 'Expected a name and visible one-cell spinner frames', key, frames);
  }
  sets.set(n, glyphs as string[]);
  refresh(false, true);
  return L.intern(n);
});
function setEnabled(value: SchemeValue) { enabled = L.truthy(value); settings(); return enabled; }
L.magic('motion-moves?', () => enabled, setEnabled, 'Whether anything moves in Edwin: jobs and motion fields. A reduced-motion preference of the system always takes precedence.');
L.D('set-animations!', 'enabled', 'Enable or disable motion in every display, as motion-moves? does.', ([value]: SchemeValue[]) => setEnabled(value));
/* Whether something may move has changed. */
function settings() { refresh(false, true); Ed.motion?.refresh(true); }
Ed.jobActivity = {
  forWindow: activity,
  refresh,
  moves: motion,
  settings,
  setNativeReduced(value) { if (nativeReduced !== value) { nativeReduced = value; settings(); } },
  get visible() { return visible.length !== 0; },
  get revision() { return revision; },
  get timerPending() { return timer !== undefined; },
};
Ed.host.page.onMedia(query, settings);
if (typeof document === 'object') document.addEventListener?.('visibilitychange', settings);
Ed.onFrameEvent(({ type }) => { if (type === 'focus' || type === 'blur') refresh(); });
Ed.jobs.subscribe(() => { running = Ed.jobs.list().filter(job => job.state === 'running'); refresh(); });
})();
