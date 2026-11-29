/* Inline images are frame-local display attachments, not buffer annotations or daemon data. */
(function () {
'use strict';
const { Ed, L } = globalThis, { E, host } = Ed, { CMD, D, absent, signal, truthy } = L;
type Attachment = { marker: EdMarker; path: string; replace: boolean; source?: string };
type BufferImages = { entries: Attachment[]; ver: number; rows: Map<number, Attachment[]> };
type Load = { result?: EdInlineImageLoadResult };
type FrameImages = {
  buffers: Map<EdBuffer, BufferImages>;
  loads: Map<string, Load>;
  seen: Set<string>;
  running: boolean;
  load(path: string): Promise<EdInlineImageLoadResult>;
  release(id: number): void;
};
const states = new WeakMap<EdFrame, FrameImages>();
const MAX_CACHED = 64;
const NONLOCAL = 'Only local image files are allowed';

function redraw(f: EdFrame) { f._rkey = null; Ed.scheduleRender(); }
function state(f: EdFrame) {
  let s = states.get(f);
  if (s) return s;
  const backend = f.backend;
  const load = backend?.loadImage?.bind(backend) ?? (f.root && host.loadLocalImage?.bind(host));
  if (!load) return;
  const release = backend?.releaseImage?.bind(backend) ?? host.releaseLocalImage?.bind(host) ?? (() => {});
  s = { buffers: new Map(), loads: new Map(), seen: new Set(), running: false, load, release };
  states.set(f, s);
  return s;
}
function forget(s: FrameImages, path: string) {
  const r = s.loads.get(path)?.result;
  if (r && 'id' in r) s.release(r.id);
  s.loads.delete(path);
}
function dropUnused(s: FrameImages) {
  const used = new Set<string>();
  for (const b of s.buffers.values()) for (const e of b.entries) used.add(e.path);
  for (const p of s.loads.keys()) if (!used.has(p)) forget(s, p);
}
Ed.onFrameEvent(({ type, frame }) => {
  if (type !== 'blur' || !frame || E.frames.includes(frame)) return;
  const s = states.get(frame);
  if (!s) return;
  for (const b of s.buffers.values()) for (const e of b.entries) e.marker.release();
  for (const p of s.loads.keys()) forget(s, p);
  states.delete(frame);
});
D('%release-buffer-images', '', 'Release inline display attachments when the buffer is killed.', () => {
  for (const f of E.frames) {
    const s = states.get(f), a = s?.buffers.get(E.current);
    if (s && a) {
      for (const e of a.entries) e.marker.release();
      s.buffers.delete(E.current);
      dropUnused(s);
      redraw(f);
    }
  }
  return false;
});
L.addHook('kill-buffer-hook', L.intern('%release-buffer-images'));

/* Preserve raw paths on the page: only the browser host can interpret them relative to its grants. */
const windowsPaths = host.kind !== 'native' || globalThis.__n?.windows() === true;
const pathLike = (p: string) => windowsPaths && /^[a-z]:[\\/]/i.test(p);
const remote = (p: string) => (windowsPaths ? /^[/\\]{2}/.test(p) : p.startsWith('//')) || (/^[a-z][a-z0-9+.-]*:/i.test(p) && !pathLike(p));
function imagePath(b: EdBuffer, p: string) {
  if (!p || p.includes('\0') || remote(p)) return '';
  if (host.kind === 'browser') return p; // Browser buffer filenames are storage keys; the grant supplies the base.
  const independent = p.startsWith('/') || p === '~' || p.startsWith('~/') ||
    (windowsPaths && (p.startsWith('\\') || p.startsWith('~\\'))) || pathLike(p);
  if (!independent && b.file && !remote(b.file)) {
    // Native host paths already use the platform's canonical separators; a Unix backslash is a filename byte.
    const i = host.kind === 'native' ? b.file.lastIndexOf('/') : Math.max(b.file.lastIndexOf('/'), b.file.lastIndexOf('\\'));
    if (i >= 0) p = b.file.slice(0, i + 1) + p;
  }
  return host.files ? host.files.resolve(p) : p;
}

type Link = { from: number; source: string; path: string };
type ImageToken = { s: number; e: number; path: string };
const markdownImages = Markdown.imagesInLine as (b: EdBuffer, line: string, start: number) => ImageToken[];
function* links(b: EdBuffer, all: boolean): Generator<Link> {
  const r = b.rope, pt = b.pt;
  for (let ls = all ? 0 : Ed.bol(r, pt), le = 0; ls < r.length; ls = le + 1) {
    le = Ed.eol(r, ls);
    const line = r.slice(ls, le);
    if (line.includes('![') || /\[\[file:/i.test(line)) {
      const tokens = markdownImages(b, line, ls);
      let end = ls;
      for (const { s, e, path } of tokens) {
        if (s < end) continue;
        end = e;
        if (all ? line[s - ls] === '[' && !/\.(?:png|jpe?g)$/i.test(path) : pt < s || pt >= e) continue;
        yield { from: s, source: line.slice(s - ls, e - ls), path };
      }
    }
    if (!all) return;
  }
}

function attach(s: FrameImages, b: EdBuffer, pos: number, path: string, replace: boolean, source?: string) {
  let a = s.buffers.get(b);
  if (!a) s.buffers.set(b, a = { entries: [], ver: -1, rows: new Map() });
  a.entries.push({ marker: b.marker(pos, 'after'), path: imagePath(b, path), replace, source });
  a.ver = -1;
}
function remove(s: FrameImages, b: EdBuffer, matches: (e: Attachment) => boolean) {
  const a = s.buffers.get(b);
  if (!a) return false;
  let n = 0;
  for (const e of a.entries) {
    if (matches(e)) e.marker.release(); else a.entries[n++] = e;
  }
  if (n === a.entries.length) return false;
  a.entries.length = n;
  if (!n) s.buffers.delete(b);
  a.ver = -1;
  dropUnused(s);
  return true;
}
function index(s: FrameImages, b: EdBuffer, a: BufferImages) {
  if (a.ver === b.ver) return;
  // Removing or editing a link removes that attachment, rather than leaving an image of the old path behind.
  remove(s, b, e => e.marker.pos === null || (e.source !== undefined && b.rope.slice(e.marker.pos, e.marker.pos + e.source.length) !== e.source));
  a.ver = b.ver;
  a.rows.clear();
  for (const e of a.entries) {
    const p = Ed.bol(b.rope, e.marker.pos!), row = a.rows.get(p);
    if (row) row.push(e); else a.rows.set(p, [e]);
  }
}
/* After layout, evict only a path that was not requested in this draw. Do not churn the
   cache if a viewport contains more distinct images than it can hold. */
function loadNext(f: EdFrame, s: FrameImages) {
  const seen = s.seen;
  s.seen = new Set();
  if (s.running || states.get(f) !== s) return;
  for (const p of seen) {
    if (s.loads.has(p)) continue;
    if (s.loads.size === MAX_CACHED) {
      for (const old of s.loads.keys()) if (!seen.has(old)) { forget(s, old); break; }
      if (s.loads.size === MAX_CACHED) return;
    }
    loadOne(f, s, p);
    return;
  }
}
function loadOne(f: EdFrame, s: FrameImages, p: string) {
  const pending: Load = {};
  s.loads.set(p, pending);
  s.running = true;
  void Promise.resolve().then(() => s.load(p)).catch(() => ({ error: 'Cannot read image' })).then(result => {
    s.running = false;
    if (s.loads.get(p) === pending) pending.result = result;
    else if ('id' in result) s.release(result.id);
    redraw(f);
  });
}
function getImage(f: EdFrame, s: FrameImages, p: string) {
  if (!p) return { error: NONLOCAL };
  if (!s.seen.has(p) && s.seen.size >= MAX_CACHED) return { error: 'Too many images in this view' };
  if (!s.seen.size) queueMicrotask(() => loadNext(f, s));
  s.seen.add(p);
  return s.loads.get(p)?.result;
}
Ed.inlineImages = {
  active: (f, b) => states.get(f)?.buffers.has(b) ?? false,
  at(f, b, line) {
    const s = states.get(f), a = s?.buffers.get(b);
    if (!s || !a) return;
    index(s, b, a);
    return a.rows.get(line)?.map(e => {
      const r = getImage(f, s, e.path), replace = e.replace;
      if (!r) return { replace, note: '[Image: loading…]' };
      if ('error' in r) return { replace, note: '[Image: ' + r.error.replace(/[\s\u2028\u2029]+/g, ' ').slice(0, 96) + ']' };
      return { replace, ...r };
    });
  },
};

function context() {
  const f = E.frame, b = E.current, s = f && state(f);
  if (!s || !f) { Ed.message('Inline images need an Edwin window or browser frame'); return null; }
  const a = s.buffers.get(b);
  if (a) index(s, b, a);
  return { f, b, s };
}
CMD('image-display', async () => {
  const replace = E.prefixArg != null && !absent(E.prefixArg);
  const link = links(E.current, false).next().value;
  return [link || !E.frame || !state(E.frame) ? false : await Ed.readMini('Local image file: '), replace];
}, '[path] [replace]', 'Display a PNG or JPEG below point. With no PATH, use the image link at point; REPLACE (C-u) replaces its line away from point.', ([path, replace]: SchemeValue[]) => {
  const c = context(); if (!c) return false;
  const { f, b, s } = c;
  const lk = absent(path) ? links(b, false).next().value : undefined;
  if (!lk && absent(path)) return signal('user-error', 'No image link at point');
  if (!lk && typeof path !== 'string') return signal('wrong-type-argument', 'expected an image path', path);
  const pos = lk?.from ?? Ed.bol(b.rope, b.pt);
  remove(s, b, e => e.marker.pos === pos && e.source === lk?.source);
  attach(s, b, pos, lk?.path ?? path as string, truthy(replace), lk?.source);
  redraw(f);
  return true;
});
CMD('image-remove', 'P', '[all]', 'Remove images on this line, or with ALL (C-u) all images in the buffer in this frame.', ([all]: SchemeValue[]) => {
  const c = context(); if (!c) return false;
  const { f, b, s } = c, line = Ed.bol(b.rope, b.pt);
  const changed = remove(s, b, e => truthy(all) || Ed.bol(b.rope, e.marker.pos!) === line);
  if (changed) redraw(f);
  return changed;
});
CMD('image-toggle-inline', 'P', '[all]', 'Toggle the Markdown or Org image link at point; with ALL (C-u), toggle all image links in this buffer in this frame.', ([all]: SchemeValue[]) => {
  const c = context(); if (!c) return false;
  const { f, b, s } = c, every = truthy(all);
  const link = every ? undefined : links(b, false).next().value;
  if (!every && !link) return signal('user-error', 'No image link at point');
  if (remove(s, b, e => e.source !== undefined && (every || e.marker.pos === link!.from))) { redraw(f); return false; }
  let any = false;
  for (const e of every ? links(b, true) : [link!]) { attach(s, b, e.from, e.path, false, e.source); any = true; }
  if (!any) return signal('user-error', 'No image links in this buffer');
  redraw(f);
  return true;
});

if (host.grantLocalImageAccess) for (const kind of ['directory', 'file'] as const) {
  CMD('inline-image-grant-' + kind, '', '', 'Authorize the browser frame to read a local image ' + kind + '.', async () => {
    try {
      if (!await host.grantLocalImageAccess!(kind)) return false;
      for (const f of E.frames) {
        const s = states.get(f);
        if (s) for (const p of s.loads.keys()) forget(s, p);
        redraw(f);
      }
      return true;
    } catch (e) { return signal('user-error', String(e)); }
  });
}
})();
