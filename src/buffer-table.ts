/* Bulk operations for Scheme tabular views. Columns are ordinary vectors; constant cells need no vector.
   No row callbacks in the renderer or sort comparator, and just one buffer edit and face publication. */
(function () {
'use strict';
const { Ed, L } = globalThis;
const { D, signal } = L;
const vector = (v: SchemeValue): SchemeValue[] => Array.isArray(v) ? v : signal('wrong-type-argument', 'Expected a vector', v);
function columnsOfLength(n: number, columns: SchemeValue[][]) {
  for (const c of columns) if (c.length !== n) signal('args-out-of-range', 'Table columns have different lengths');
}
// For repeated enum values, modes, sizes and timestamps a formatted field is often a constant.
// Build its array only once the first differing result occurs. Raw projections always stay vectors.
D('table-column', 'ROWS INDEX [FORMAT]', 'Project field INDEX of each row. Omit FORMAT for a vector; #t compacts a uniform non-vector value into a broadcast constant. A format string formats each value. A pure synchronous FORMAT procedure first maps distinct field values.', ([rows, k, format]: SchemeValue[]) => {
  if (typeof k !== 'number' || !Number.isSafeInteger(k) || k < 0) return signal('args-out-of-range', 'Expected a non-negative column number', k);
  const xs = vector(rows), n = xs.length, compact = !L.absent(format);
  const pattern = typeof format === 'string' ? format : null;
  const fn = compact && format !== true && pattern === null ? L.toFn(format) : null;
  const cache = fn ? new Map<SchemeValue, SchemeValue>() : null;
  let out = compact && n ? null : new Array<SchemeValue>(n), first: SchemeValue;
  for (let i = 0; i < n; i++) {
    const r = xs[i];
    if (!Array.isArray(r) || k >= r.length) return signal('args-out-of-range', 'No such column in row', k);
    let x = r[k];
    if (pattern !== null) x = L.S.fmt(pattern, [x]);
    if (fn && cache) {
      let v = cache.get(x);
      if (v === undefined) { v = L.callProc(fn, [x]); if (v instanceof Promise) return signal('wrong-type-argument', 'Expected a synchronous table formatter'); cache.set(x, v); }
      x = v;
    }
    if (!i) first = x;
    if (!out && (x !== first || Array.isArray(x))) out = new Array<SchemeValue>(n).fill(first, 0, i);
    if (out) out[i] = x;
  }
  return out ?? first;
});
D('map-columns', 'PROC . INPUTS', 'A column computed by pure PROC from vector INPUTS of equal length. Non-vectors broadcast; all constants give one constant result. Adjacent equal input tuples reuse their result; PROC must not suspend.', ([proc, ...inputs]: SchemeValue[]) => {
  const fn = L.toFn(proc), varying: number[] = [];
  for (let k = 0; k < inputs.length; k++) if (Array.isArray(inputs[k])) varying.push(k);
  if (!varying.length) {
    const v = L.callProc(fn, inputs);
    return v instanceof Promise ? signal('wrong-type-argument', 'map-columns expects a synchronous procedure') : v;
  }
  const n = (inputs[varying[0]] as SchemeValue[]).length;
  columnsOfLength(n, varying.map(k => inputs[k] as SchemeValue[]));
  const out = new Array<SchemeValue>(n), args = inputs.slice();
  if (varying.length === 1) {
    const k = varying[0], col = inputs[k] as SchemeValue[];
    for (let i = 0; i < n; i++) {
      const x = col[i];
      if (i && x === col[i - 1]) out[i] = out[i - 1];
      else {
        args[k] = x;
        const v = L.callProc(fn, args.length === 1 ? [x] : args.slice());
        if (v instanceof Promise) return signal('wrong-type-argument', 'map-columns expects a synchronous procedure');
        out[i] = v;
      }
    }
    return out;
  }
  for (let i = 0; i < n; i++) {
    let changed = i === 0;
    for (const k of varying) { const x = (inputs[k] as SchemeValue[])[i]; if (args[k] !== x) { args[k] = x; changed = true; } }
    if (changed) {
      // A Scheme procedure may capture its argument frame. Never recycle it underneath the result.
      const value = L.callProc(fn, args.slice());
      if (value instanceof Promise) return signal('wrong-type-argument', 'map-columns expects a synchronous procedure');
      out[i] = value;
    } else out[i] = out[i - 1];
  }
  return out;
});
D('order-by-columns', 'VALUES . KEYS', 'Stably sort VALUES by successive ascending key columns (strings, non-NaN numbers or booleans; one type per column). Constant keys broadcast. Neither VALUES nor KEYS is changed.', ([values, ...keys]: SchemeValue[]) => {
  const rows = vector(values);
  type Key = string | number | boolean;
  const active: Key[][] = [];
  for (const c of keys) {
    if (!Array.isArray(c)) continue;
    if (c.length !== rows.length) return signal('args-out-of-range', 'Table columns have different lengths');
    const type = typeof c[0], prev = active[active.length - 1];
    let constant = true, redundant = !!prev;
    for (let i = 0; i < c.length; i++) {
      const x = c[i];
      if (typeof x !== type || !(typeof x === 'string' || typeof x === 'boolean' || typeof x === 'number' && !Number.isNaN(x)))
        return signal('wrong-type-argument', 'Expected a column of like sortable keys', x);
      if (x !== c[0]) constant = false;
      if (redundant && x !== prev[i]) redundant = false;
    }
    if (!constant && !redundant) active.push(c as Key[]);
  }
  if (!active.length) return rows.slice();
  const first = active[0];
  const cmp = active.length === 1 ? (i: number, j: number) => first[i] < first[j] ? -1 : first[i] === first[j] ? 0 : 1
    : (i: number, j: number) => {
      for (let k = 0; k < active.length; k++) { const c = active[k], a = c[i], b = c[j]; if (a !== b) return a < b ? -1 : 1; }
      return 0;
    };
  for (let i = 1; i < rows.length; i++) if (cmp(i - 1, i) > 0) {
    const order = rows.map((_, j) => j).sort(cmp);
    return order.map(j => rows[j]);
  }
  return rows.slice();
});
D('select-by-columns', 'VALUES MASK . OTHER-MASKS', 'Keep VALUES whose position has a non-#f entry in any mask column, preserving order.', ([values, mask, ...other]: SchemeValue[]) => {
  const rows = vector(values), masks = [vector(mask), ...other.map(vector)];
  columnsOfLength(rows.length, masks);
  return rows.filter((_, i) => { for (const m of masks) if (m[i] !== false) return true; return false; });
});
D('column-index', 'VALUES', 'Index a column by value: a hash table from each value to its first zero-based position.', ([v]: SchemeValue[]) => {
  const out = new Map<SchemeValue, number>(), xs = vector(v);
  for (let i = 0; i < xs.length; i++) if (!out.has(xs[i])) out.set(xs[i], i);
  return out;
});
D('hash-table-fill-keys!', 'TABLE KEYS [VALUE]', 'Set each key in the KEYS vector to VALUE in TABLE. Without VALUE, remove those keys.', ([table, keys, value]: SchemeValue[]) => {
  if (!(table instanceof Map)) return signal('wrong-type-argument', 'Expected a hash table', table);
  const ks = vector(keys);
  if (value === undefined) { for (const k of ks) table.delete(k); }
  else { for (const k of ks) table.set(k, value); }
  return L.UNSPEC;
});

D('buffer-set-table!', '. GROUPS', 'Rebuild the current fileless, unshared, unnarrowed display buffer. A group is a vector of #(TEXT FACE) fields; each is a column or a broadcast constant. Vector lengths must agree. An all-constant group produces one row; an empty group none. A face is a built-in name, or #f. Cells do not include newlines. Every row ends with a newline. Return a vector of one-based row starts. Clears modified and undo state; respects inhibit-read-only.', (groups: SchemeValue[]) => {
  const b = Ed.E.current;
  Ed.checkRO(b);
  if (b.file || b.shared || b.restriction) return signal('user-error', 'buffer-set-table! needs an unnarrowed private display buffer');
  const lines: string[] = [], starts: number[] = [], faces: EdTextSpan[] = [], checked = new Set<SchemeValue>();
  const text = (x: SchemeValue) => typeof x === 'string' && !x.includes('\n') ? x : signal('wrong-type-argument', 'Expected single-line table text', x);
  const face = (f: SchemeValue) => {
    if (f !== false && !checked.has(f)) {
      if (!(typeof f === 'string' || f instanceof L.Sym) || !Ed.validTextFace(String(f))) return signal('wrong-type-argument', 'Expected a built-in face or #f', f);
      checked.add(f);
    }
    return f;
  };
  let pos = 0, last: EdTextSpan | undefined;
  for (const g of groups) {
    let rows: number | undefined;
    const fields = vector(g), cols: { texts?: SchemeValue[]; text: string; faces?: SchemeValue[]; face: SchemeValue }[] = [];
    for (const f of fields) {
      const c = vector(f);
      if (c.length !== 2) return signal('wrong-type-argument', 'Expected #(TEXT FACE)');
      for (const x of c) if (Array.isArray(x)) {
        rows ??= x.length;
        if (x.length !== rows) return signal('args-out-of-range', 'Table columns have different lengths');
      }
      const ts = c[0], fs = c[1], fixed = Array.isArray(ts) ? '' : text(ts), ff = Array.isArray(fs) ? false : face(fs);
      // Check and resolve broadcast cells once for the whole column, not once per row.
      if (fixed || Array.isArray(ts) || Array.isArray(fs))
        cols.push({ texts: Array.isArray(ts) ? ts : undefined, text: fixed, faces: Array.isArray(fs) ? fs : undefined, face: ff });
    }
    const n = rows ?? (fields.length ? 1 : 0);
    for (let i = 0; i < n; i++) {
      starts.push(pos + 1);
      let line = '';
      for (let k = 0; k < cols.length; k++) {
        const c = cols[k], s = c.texts ? text(c.texts[i]) : c.text, f = c.faces ? face(c.faces[i]) : c.face;
        if (s.length && f !== false) {
          if (last && last.e === pos && last.value === f) last.e += s.length;
          else faces.push(last = { s: pos, e: pos + s.length, value: f });
        }
        line += s; pos += s.length;
      }
      lines.push(line); pos++;
    }
  }
  // Only a daemon publishes faces in bounded protocol metadata. A frame's private rows never travel.
  if (Ed.hooks.textFacesChanged && faces.length > 32768) return signal('args-out-of-range', 'Too many published text face ranges (32768 per buffer)');
  b.text = lines.length ? lines.join('\n') + '\n' : '';
  if (faces.length) (b.textProperties ??= new Map()).set('face', faces);
  else b.textProperties?.delete('face');
  b.textFaceTick = (b.textFaceTick ?? 0) + 1;
  b.modified = false; Ed.clearUndo(b);
  Ed.hooks.textFacesChanged?.(b); Ed.scheduleRender();
  return starts;
});
})();
