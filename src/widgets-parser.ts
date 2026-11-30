// Source-only widget recognition. A token's `next` skips one complete datum/group; zero means
// an incomplete or mismatched group. All source positions are JavaScript (UTF-16) offsets.
const EdWidgetParser = (() => {
  type Syntax = 'scheme' | 'call';
  type Token = { kind: string; start: number; end: number; next: number };
  type Widget = Pick<EdWidgetView, 'text' | 'kind' | 'ratio' | 'update'> & { from: number; to: number };
  type Custom = { parse: SchemeValue; draw: SchemeValue; edit: SchemeValue };
  const S = Scheme, custom = new Map<string, Custom>();
  let version = 0;
  const number = /[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/iy;
  const identifier = /[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*/uy;
  const schemeDelimiter = /[\s()\[\]"';`,]/;
  const closeOf = (k: string) => k === '(' || k === '#(' ? ')' : k === '[' ? ']' : k === '{' ? '}' : '';
  const prefix = (k: string) => k === "'" || k === '`' || k === ',' || k === ',@' || k === '#;';
  const plain = (label: string) => label.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, ' ');
  const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
  const skipDiscarded = (tokens: Token[], i: number, end: number) => {
    while (i < end && tokens[i].kind === '#;') i = tokens[i].next || end;
    return i;
  };

  function lex(src: string, scheme: boolean): Token[] {
    const tokens: Token[] = [], opens: number[] = [];
    let i = 0;
    while (i < src.length) {
      const start = i, c = src[i++], d = src[i];
      if (/\s/.test(c)) continue;
      if (scheme ? c === ';' : (c === '/' && d === '/') || c === '#') {
        while (i < src.length && src[i] !== '\n' && src[i] !== '\r') i++;
        continue;
      }
      if (scheme ? c === '#' && d === '|' : c === '/' && d === '*') {
        i++;
        let depth = 1;
        while (i < src.length && depth) {
          if (scheme && src[i] === '#' && src[i + 1] === '|') { depth++; i += 2; }
          else if (scheme ? src[i] === '|' && src[i + 1] === '#' : src[i] === '*' && src[i + 1] === '/') { depth--; i += 2; }
          else i++;
        }
        continue;
      }
      let kind = c;
      if (c === '"' || (!scheme && (c === "'" || c === '`'))) {
        const mark = !scheme && c !== '`' && d === c && src[i + 1] === c ? c.repeat(3) : c;
        i = start + mark.length;
        while (i < src.length && !src.startsWith(mark, i)) i += src[i] === '\\' ? 2 : 1;
        if (i >= src.length) break;
        i += mark.length;
        kind = mark.length === 1 && c !== '`' ? 'string' : 'opaque';
      } else if (scheme) {
        if (c === '#' && (d === ';' || d === '(') || c === ',' && d === '@') { i++; kind = c + d; }
        else if (c === '|') {
          const end = src.indexOf('|', i);
          if (end < 0) break;
          i = end + 1;
          kind = 'bar-symbol';
        } else if (c === '#' && d === '\\') {
          i++;
          // A delimiter after #\ is itself the character, not syntax (e.g. #\) or #\").
          if (i < src.length && schemeDelimiter.test(src[i])) i++;
          else while (i < src.length && !schemeDelimiter.test(src[i])) i++;
          kind = 'opaque';
        } else if (!schemeDelimiter.test(c)) {
          while (i < src.length && !schemeDelimiter.test(src[i])) i++;
          kind = 'atom';
        }
      } else if (c === '/' && regexpStart(src, tokens.at(-1))) {
        // JS regex literals are opaque too; after an operand the slash is division instead.
        let j = i, inClass = false;
        while (j < src.length && src[j] !== '\n' && src[j] !== '\r') {
          const ch = src[j++];
          if (ch === '\\') j++;
          else if (ch === '[') inClass = true;
          else if (ch === ']') inClass = false;
          else if (ch === '/' && !inClass) {
            while (j < src.length && /[a-z]/i.test(src[j])) j++;
            i = j; kind = 'opaque'; break;
          }
        }
      } else if (c === '-' && d === '>' || c === ':' && d === ':' || c === '?' && d === '.') { i++; kind = c + d; }
      else if (/[$_\p{ID_Start}\uD800-\uDBFF]/u.test(c)) {
        identifier.lastIndex = start;
        if (identifier.test(src)) { i = identifier.lastIndex; kind = 'word'; }
      } else if (/[.\d+-]/.test(c)) {
        number.lastIndex = start;
        if (number.test(src)) { i = number.lastIndex; kind = 'atom'; }
      }
      const at = tokens.length, open = closeOf(kind), quote = scheme && prefix(kind);
      if (open) opens.push(at);
      else if (kind === ')' || kind === ']' || kind === '}') {
        const top = opens.pop();
        if (top !== undefined && closeOf(tokens[top].kind) === kind) tokens[top].next = at + 1;
        else opens.length = 0;
      }
      tokens.push({ kind, start, end: i, next: open || quote ? 0 : at + 1 });
    }
    if (scheme) for (let j = tokens.length - 1; j >= 0; j--) {
      if (!prefix(tokens[j].kind)) continue;
      const k = skipDiscarded(tokens, j + 1, tokens.length), target = tokens[k];
      if (target && target.kind !== ')' && target.kind !== ']') tokens[j].next = target.next;
    }
    return tokens;
  }

  function regexpStart(src: string, prev: Token | undefined) {
    if (!prev) return true;
    return /^(?:[=([{,;:!?~&|+*%^<>-]|return|case|throw|yield)$/.test(src.slice(prev.start, prev.end));
  }

  function decode(src: string, t: Token | undefined, scheme: boolean): string | undefined {
    if (!t || t.kind !== 'string') return;
    const end = t.end - 1;
    let s = '', start = t.start + 1;
    for (let i = start; i < end; i++) {
      if (src[i] !== '\\') continue;
      s += src.slice(start, i);
      const c = src[++i];
      if (c === 'x' || !scheme && c === 'u') {
        let stop = i + 1, digits;
        if (scheme) {
          while (stop < end && /[\da-f]/i.test(src[stop])) stop++;
          digits = src.slice(i + 1, stop);
          if (src[stop] === ';') stop++;
        } else if (c === 'u' && src[stop] === '{') {
          const brace = src.indexOf('}', stop + 1);
          if (brace < 0 || brace >= end) return;
          digits = src.slice(stop + 1, brace); stop = brace + 1;
        } else {
          const width = c === 'u' ? 4 : 2;
          digits = src.slice(stop, stop + width); stop += width;
          if (digits.length !== width || stop > end) return;
        }
        if (!/^[\da-f]+$/i.test(digits)) return;
        const code = parseInt(digits, 16);
        if (code > 0x10ffff) return;
        s += String.fromCodePoint(code); i = stop - 1;
      } else if (c === '\n' || !scheme && c === '\r') {
        if (scheme) while (i + 1 < end && /[ \t]/.test(src[i + 1])) i++;
        else if (c === '\r' && src[i + 1] === '\n') i++;
      } else {
        const escapes: Record<string, string> = scheme ? schemeEscapes : callEscapes;
        s += escapes[c] ?? c;
      }
      start = i + 1;
    }
    return s + src.slice(start, end);
  }
  const sharedEscapes = { n: '\n', r: '\r', t: '\t', '0': '\0' };
  const schemeEscapes = { ...sharedEscapes, e: '\x1b', a: '\x07' };
  const callEscapes = { ...sharedEscapes, b: '\b', f: '\f', v: '\v' };
  function quote(s: string, mark: string, scheme: boolean) {
    return mark + s.replace(/["'\\\x00-\x1f\x7f-\x9f\u2028\u2029]/g, c => {
      if (c === mark || c === '\\') return '\\' + c;
      if (c === '"' || c === "'") return c;
      if (c === '\n') return '\\n';
      if (c === '\r') return '\\r';
      if (c === '\t') return '\\t';
      const hex = c.charCodeAt(0).toString(16);
      return scheme ? `\\x${hex};` : `\\u${hex.padStart(4, '0')}`;
    }) + mark;
  }

  function scan(src: string, syntax: Syntax): EdWidgetView[] {
    if (!/slider|toggle|pick|button/.test(src)) {
      let candidate = false;
      for (const name of custom.keys()) if (src.includes(name)) { candidate = true; break; }
      if (!candidate) return [];
    }
    const scheme = syntax === 'scheme', tokens = lex(src, scheme), out: EdWidgetView[] = [];
    const raw = (t: Token) => src.slice(t.start, t.end);
    const symbol = (t: Token | undefined) => t?.kind === 'atom' || t?.kind === 'word' ? raw(t) : t?.kind === 'bar-symbol' ? src.slice(t.start + 1, t.end - 1) : '';
    const next = (i: number, end: number) => scheme ? skipDiscarded(tokens, i, end) : i;
    function items(open: number, first = open + 1): number[] | undefined {
      if (!tokens[open].next) return;
      const end = tokens[open].next - 1, out: number[] = [];
      for (let i = next(first, end); i < end; i = next(i, end)) {
        const t = tokens[i];
        if (t.next <= i || t.next > end || (scheme ? t.kind === 'atom' && raw(t) === '.' : t.kind === ',')) return;
        out.push(i); i = t.next;
        if (!scheme && i < end) {
          if (tokens[i].kind !== ',') return;
          i++;
        }
      }
      return out;
    }
    function valueNumber(t: Token | undefined) {
      if (!t || t.kind !== 'atom') return NaN;
      const s = raw(t);
      if (scheme && /^[+-]?\d+\/\d+$/.test(s)) {
        const slash = s.indexOf('/');
        return Number(s.slice(0, slash)) / Number(s.slice(slash + 1));
      }
      number.lastIndex = 0;
      return number.test(s) && number.lastIndex === s.length ? Number(s) : NaN;
    }
    function choices(i: number) {
      const t = tokens[i];
      if (!scheme) return t.kind === '[' ? items(i) : undefined;
      if (t.kind === '#(') return items(i);
      if (t.kind === "'") return quotedList(next(i + 1, t.next));
      if (t.kind !== '(' && t.kind !== '[') return;
      const head = next(i + 1, t.next - 1);
      if (symbol(tokens[head]) === 'list') return items(i, head + 1);
      if (symbol(tokens[head]) === 'quote') {
        const operands = items(i, head + 1);
        if (operands?.length === 1) return quotedList(operands[0]);
      }
    }
    function quotedList(i: number) {
      const kind = tokens[i]?.kind;
      return kind === '(' || kind === '[' ? items(i) : undefined;
    }
    function builtin(name: string, open: number, first: number): Widget | undefined {
      const args = items(open, first);
      if (!args?.length) return;
      const t = tokens[args[0]], span = { from: t.start, to: t.end };
      if (name === 'slider') {
        if (args.length !== 3 && args.length !== 4) return;
        const n = valueNumber(t), lo = valueNumber(tokens[args[1]]), hi = valueNumber(tokens[args[2]]);
        const range = hi - lo, step = args.length === 4 ? valueNumber(tokens[args[3]]) : range / 100 || range;
        if (![n, lo, hi, range, step].every(Number.isFinite) || range <= 0 || step <= 0) return;
        const places = args.length === 4 ? Math.max(decimals(lo), decimals(step)) : Math.max(decimals(lo), decimals(hi)) + 2;
        return { ...span, kind: 'slider', text: raw(t), ratio: (clamp(n, lo, hi) - lo) / range,
          update: action => slide(n, lo, hi, step, places, action) };
      }
      if (name === 'toggle') {
        if (args.length !== 1) return;
        const literal = raw(t), yes = scheme ? literal === '#t' || literal === '#true' : literal === 'true';
        if (t.kind !== (scheme ? 'atom' : 'word') || !yes && (scheme ? literal !== '#f' && literal !== '#false' : literal !== 'false')) return;
        const inverse = scheme && literal.length === 2 ? yes ? '#f' : '#t' : (scheme ? '#' : '') + (yes ? 'false' : 'true');
        return { ...span, kind: 'toggle', text: yes ? 'on' : 'off', update: () => inverse };
      }
      const label = decode(src, t, scheme);
      if (label === undefined) return;
      if (name === 'button') return args.length === 1 ? { ...span, kind: 'button', text: plain(label), update: () => null } : undefined;
      if (args.length !== 2) return;
      const options = choices(args[1])?.map(i => decode(src, tokens[i], scheme));
      if (!options?.length || !options.every(x => x !== undefined)) return;
      const index = options.indexOf(label), mark = src[t.start];
      return { ...span, kind: 'pick', text: plain(label), update: action => {
        let i = index;
        for (let seen = 0; seen < options.length; seen++) {
          i = action === 'prev' ? i <= 0 ? options.length - 1 : i - 1 : (i + 1) % options.length;
          if (options[i] !== label) return quote(options[i], mark, scheme);
        }
        return null;
      } };
    }
    function recognize(name: string, start: number, open: number, first: number) {
      const end = tokens[tokens[open].next - 1].end;
      const entry = custom.get(name);
      const widget = entry ? customWidget(entry, syntax, src, start, end, tokens[first]?.start ?? end, tokens[tokens[open].next - 1].start)
        : name === 'slider' || name === 'toggle' || name === 'pick' || name === 'button' ? builtin(name, open, first) : undefined;
      if (widget) out.push({ ...widget, start, end, name });
    }
    if (!scheme) {
      for (let i = 0; i + 1 < tokens.length; i++) {
        const head = tokens[i], open = tokens[i + 1], p = tokens[i - 1];
        if (head.kind !== 'word' || open.kind !== '(' || !open.next) continue;
        if (p && (p.kind === '.' || p.kind === '?.' || p.kind === '->' || p.kind === '::' ||
            p.end === head.start && (p.kind === 'atom' || p.kind === 'word') ||
            p.kind === 'word' && /^(?:function|class|def|new)$/.test(raw(p)) ||
            p.kind === '*' && tokens[i - 2] && raw(tokens[i - 2]) === 'function')) continue;
        recognize(raw(head), head.start, i + 1, i + 2);
      }
      return out;
    }

    // A list's role determines which positions are forms rather than syntax, e.g. the
    // variable in a let binding, or the datum list that heads a case clause.
    type Role = 'code' | 'data' | 'bindings' | 'head-data' | 'sequence' | 'guard';
    type Frame = { i: number; end: number; qq: number; role: Role; head: string; child: number; binding: number };
    function role(f: Frame, child: number): Role {
      if (f.qq) return 'code';
      if (f.role === 'bindings') return 'head-data';
      if (f.role === 'head-data') return child ? 'code' : 'data';
      if (f.role === 'guard') return child ? 'sequence' : 'data';
      if (f.role !== 'code' || !child) return 'code';
      switch (f.head) {
        case 'define': case 'define-values': case 'define*': case 'define-macro': case 'lambda': case 'lambda*':
        case 'named-lambda': case 'receive': case 'set!': case 'let-syntax': case 'letrec-syntax':
          return child === 1 ? 'data' : 'code';
        case 'let': case 'let*': case 'letrec': case 'letrec*': case 'let-values': case 'let*-values':
        case 'fluid-let': case 'parameterize': case 'do':
          return child === f.binding ? 'bindings' : f.head === 'do' && child === 2 ? 'sequence' : 'code';
        case 'cond': return 'sequence';
        case 'case': return child > 1 ? 'head-data' : 'code';
        case 'case-lambda': return 'head-data';
        case 'guard': return child === 1 ? 'guard' : 'code';
        default: return 'code';
      }
    }
    const stack: Frame[] = [{ i: 0, end: tokens.length, qq: 0, role: 'sequence', head: '', child: 0, binding: 0 }];
    while (stack.length) {
      const f = stack[stack.length - 1], i = next(f.i, f.end);
      if (i >= f.end) { stack.pop(); continue; }
      const t = tokens[i], k = t.kind, r = role(f, f.child++);
      const complete = t.next > i && t.next <= f.end;
      f.i = complete ? t.next : (closeOf(k) || prefix(k)) ? f.end : i + 1;
      if (r === 'data') continue;
      if (prefix(k)) {
        const depth = k === '`' ? f.qq + 1 : k === "'" ? f.qq : f.qq - 1;
        if (complete && (k === '`' || f.qq)) {
          stack.push({ i: i + 1, end: t.next, qq: depth, role: 'sequence', head: '', child: 0, binding: 0 });
        }
        continue;
      }
      if (k !== '(' && k !== '[' && (k !== '#(' || !f.qq)) continue;
      const limit = complete ? t.next - 1 : f.end, h = next(i + 1, limit), head = h < limit && k !== '#(' ? symbol(tokens[h]) : '';
      if (!f.qq && r === 'code' && (head === 'quote' || head === 'syntax' || head === 'syntax-rules')) continue;
      const first = h < limit ? next(h + 1, limit) : limit;
      if (r === 'code' && (head === 'quasiquote' || head === 'unquote' || head === 'unquote-splicing')) {
        if (head === 'quasiquote' || f.qq) stack.push({ i: first, end: limit, qq: f.qq + (head === 'quasiquote' ? 1 : -1), role: 'sequence', head: '', child: 0, binding: 0 });
        continue;
      }
      if (complete && !f.qq && r === 'code' && head) recognize(head, t.start, i, first);
      stack.push({ i: i + 1, end: limit, qq: f.qq, role: r, head, child: 0,
        binding: head === 'let' && first < limit && !!symbol(tokens[first]) ? 2 : 1 });
    }
    return out;
  }

  function decimals(n: number) {
    const s = String(n), e = s.indexOf('e'), dot = s.indexOf('.');
    const fractional = dot < 0 ? 0 : (e < 0 ? s.length : e) - dot - 1;
    return Math.max(0, fractional - (e < 0 ? 0 : Number(s.slice(e + 1))));
  }

  function slide(value: number, lo: number, hi: number, step: number, places: number, action: EdWidgetAction): string | null {
    if (action === 'activate' || typeof action === 'number' && !Number.isFinite(action)) return null;
    let target: number;
    if (typeof action === 'number') {
      if (action <= 0) return value === lo ? null : String(lo);
      if (action >= 1) return value === hi ? null : String(hi);
      const delta = action * (hi - lo), tick = Math.round(delta / step);
      target = lo + (Number.isSafeInteger(tick) ? tick * step : delta);
    } else {
      const n = clamp(value, lo, hi), at = (n - lo) / step;
      // Resolve decimal grid points that land a rounding error away from an integer step.
      const nearest = Math.round(at), grid = Math.abs(at - nearest) <= Math.min(.25, 4 * Number.EPSILON * Math.max(1, at)) ? nearest : at;
      const tick = action === 'next' ? Math.floor(grid) + 1 : Math.ceil(grid) - 1;
      target = Number.isSafeInteger(tick) ? lo + tick * step : n + (action === 'next' ? step : -step);
    }
    // Strip arithmetic noise without changing precise endpoints.
    if (target <= lo) target = lo;
    else if (target >= hi) target = hi;
    else if (places <= 100) {
      const rounded = Number(target.toFixed(places));
      if (Math.abs(rounded - target) < step * 1e-8) target = clamp(rounded, lo, hi);
    }
    return target === value ? null : String(target);
  }

  function call(proc: SchemeValue, args: SchemeValue[]) {
    return S.mode === 'gen' ? S.driveSync(S.applyG(proc, args)) : S.callProc(proc, args);
  }
  function customWidget(entry: Custom, syntax: Syntax, src: string, start: number, end: number, first: number, close: number): Widget | undefined {
    try {
      const state = call(entry.parse, [S.intern(syntax), src.slice(start, end)]);
      if (!Array.isArray(state) || state.length !== 3) return;
      const [a, b, value] = state;
      if (typeof a !== 'number' || typeof b !== 'number' || !Number.isSafeInteger(a) || !Number.isSafeInteger(b)) return;
      const from = start + a, to = start + b;
      const split = (i: number) => src.charCodeAt(i) >= 0xdc00 && src.charCodeAt(i) <= 0xdfff &&
        src.charCodeAt(i - 1) >= 0xd800 && src.charCodeAt(i - 1) <= 0xdbff;
      if (from < first || to > close || from >= to || split(from) || split(to)) return;
      const label = call(entry.draw, [value]);
      const ratio = Array.isArray(label) && label.length === 2 ? label[1] : undefined;
      const slider = typeof ratio === 'number' && ratio >= 0 && ratio <= 1;
      const text = slider && Array.isArray(label) ? label[0] : label;
      if (typeof text !== 'string') return;
      return { from, to, text: plain(text), kind: slider ? 'slider' : 'custom', ratio: slider ? ratio : undefined, update: action => {
        try {
          if (typeof action === 'number' && !Number.isFinite(action)) return null;
          const result = call(entry.edit, [value, typeof action === 'number' ? clamp(action, 0, 1) : S.intern(action)]);
          return typeof result === 'string' ? result : null;
        } catch { return null; }
      } };
    } catch { return; }
  }
  S.D('define-inline-widget', 'name parse draw edit', 'Register Scheme procedures for the inline source widget NAME.', ([name, parse, draw, edit]) => {
    const key = typeof name === 'string' ? name : S.sym(name, 'define-inline-widget').name;
    if (!key) throw S.err('define-inline-widget: name must not be empty');
    custom.set(key, { parse: S.proc(parse), draw: S.proc(draw), edit: S.proc(edit) });
    version++;
    if (globalThis.Ed) {
      for (const frame of Ed.E.frames) frame._rkey = null;
      Ed.scheduleRender();
    }
    return S.UNSPEC;
  });
  S.D('slider', 'value min max &optional step', 'Return VALUE. Edwin can present a slider for a literal call.', ([value]) => value);
  S.D('toggle', 'value', 'Return VALUE. Edwin can present a toggle for a literal call.', ([value]) => value);
  S.D('pick', 'value choices', 'Return VALUE. Edwin can present a chooser for a literal call.', ([value]) => value);
  S.D('button', 'label', 'Return LABEL. Edwin can run the block from a literal button call.', ([label]) => label);
  return { scan, get version() { return version; } };
})();
