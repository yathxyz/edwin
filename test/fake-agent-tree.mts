// Workbench's tree and message answers (crates/wb-web/src/tree and steer.rs) for made-up transcripts.
type Json = Record<string, any>; // any: test wire fixtures
const PAGE = 64, PAGE_MAX = 1024, BODY = 16 << 10, SUMMARY = 192, TEXT = 700, WORKERS = 1_000_000_000;
interface Row { id: number; key: string; parent: number | null; kind: string; label: string; full: string; says: string; error: boolean; edit: boolean; open: number; errors: number; children: number;
  at: number; step?: number; does?: string; branch?: number; took?: number; state?: string; doing?: Json; agent?: string; observed?: string; tick?: number;
  /** The words of its entry (Workbench's tree/entry.rs), and what else a row of today says. */
  entry?: Json; files?: string[]; lines?: [number, number]; note?: string; tokens?: [number, number]; size?: number }
type Answer = [status: number, body: unknown];
const bad: Answer = [400, { error: 'invalid tree query' }], stale: Answer = [409, { error: 'transcript changed; request the page again' }];
/** The harness's own record of a row, one line. */
const record = (r: Row) => JSON.stringify({ type: r.kind === 'result' || r.kind === 'turn' ? 'user' : 'assistant', uuid: r.key, message: { content: [{ type: r.kind, name: r.label, text: r.full }] } }) + '\n';
const FIELDS = ['agent', 'around', 'node', 'children', 'after', 'jump', 'from', 'direction', 'since', 'body', 'raw', 'revision', 'offset', 'limit', 'find', 'kind', 'context', 'entry', 'field', 'in'];
const DOES: Record<string, string> = { Read: 'read', Grep: 'search', Glob: 'search', Edit: 'edit', Write: 'edit', WebFetch: 'web', SendMessage: 'message', Agent: 'helper', Task: 'helper' };
const does = (tool: string, says: string) => (tool !== 'Bash' ? DOES[tool] ?? 'other' : /^(?:sed -n|cat|head) /.test(says) ? 'read' : /^(?:grep|rg|ls) /.test(says) ? 'search' : 'run');

/** One transcript's index. Rows are added in source order, as the reader appends them. */
export class FakeTree {
  generation = 'g1';
  /** This Workbench can start a session from an entry, or says why not. */
  forks: boolean | string = false;
  /** What the records say of every context (tokens, attached, compacted), and of a draft. */
  facts: Json = {};
  draft: Json = {};
  rows: Row[] = [];
  workers: Row[] = [];
  tick = 0;
  head: Json = { name: 'Made up', trail: [] };
  /** The answer comes from the reported tail: no file, no bodies. */
  notice: string | null = null;
  /** The time the next row carries. */
  at = Date.UTC(2026, 0, 5, 9, 0);
  /** Rows and entries as Workbench's reader gave them (test/told), by row. */
  private told = new Map<number, { row: Json; entry?: Json }>();
  tell({ page, entries }: Json) {
    this.head = page.agent; this.generation = 'told';
    const hold = (n: Json): Row => { this.told.set(n.id, { row: n, entry: entries[n.id] }); return { ...n, full: n.text ?? n.summary, says: n.text ?? n.summary } as Row; };
    this.rows = page.nodes.map(hold); this.workers = page.ancestors.filter((n: Json) => n.id >= WORKERS).map(hold); return this;
  }
  private turn: number | null = null;
  private step: number | null = null;
  /** What follows is the agent's next response; so is what it says after a prompt. */
  round() { this.step = null; return this; }
  /** The transcript is written anew: other rows, counted from the first again. */
  /** A Workbench from before the common form says less of a row. */
  old = false;
  everyWord = true;                              // whether `in=all` is known
  replace() { this.generation += "'"; this.rows = []; this.workers = []; this.turn = this.step = null; return this; }
  push(kind: string, label: string, says: string, more: Partial<Row> = {}): number {
    const id = this.rows.length + 1, heading = kind === 'turn' || label === 'Task from the parent agent';
    const row: Row = { id, key: `r${id}.0`, parent: heading ? null : this.turn, kind, label, full: says, says, error: kind === 'error', edit: false, open: 0, errors: 0, children: 0, at: this.at, ...more };
    this.at += 1000;
    row.errors = row.error ? 1 : 0;
    if (heading) { this.turn = id; this.step = null; }
    if (/^(?:message|tool|error)$/.test(kind)) row.step = this.step ??= id;
    if (row.parent !== null) {
      const answered = kind === 'result' && this.node(row.parent).open > 0 ? 1 : 0;
      this.node(row.parent).children++;
      for (let up: number | null = row.parent; up !== null; up = this.node(up).parent) { this.node(up).errors += row.errors; this.node(up).open += row.open - answered; }
    }
    this.rows.push(row); return id;
  }
  you(text: string) { return this.push('turn', 'You', text); }
  /** Words begin a response of the agent; the calls after them belong to it. */
  says(text: string) { return this.round().push('message', 'Assistant', text); }
  /** A tool call that SAYS what it does and, unless it is still running, its result. */
  tool(label: string, says: string, result?: string, failed = false): number {
    const id = this.push('tool', label, says, { full: `${label} input: ${says}`, does: does(label, says), edit: /^(?:Write|Edit)$/.test(label), open: label === 'AskUserQuestion' ? 1 : 0 });
    if (result !== undefined) this.result(id, result, failed);
    return id;
  }
  result(call: number, text: string, failed = false) {
    const row = this.node(call); row.state = failed ? 'failed' : 'done'; row.took = this.at - row.at;
    return this.push('result', failed ? 'Failed' : 'Result', text, { parent: call, error: failed });
  }
  helper(call: number, agent: string, more: Partial<Row> = {}) {
    const id = WORKERS + this.workers.length;
    this.workers.push({ ...this.node(call), step: undefined, does: undefined, id, parent: call, kind: 'agent', label: 'Explore', full: agent, says: agent, agent, key: `r${call}.0/${agent}`, children: 0, errors: 0, open: 0, edit: false, error: false, state: 'running', tick: ++this.tick, ...more });
    this.node(call).children++; return id;
  }
  note(note: string, label: string, says: string, more: Partial<Row> = {}) { return this.push('note', label, says, { note, ...more }); }
  /** What came of a prompt: Workbench's count over all below it. */
  private did(top: Row): Json {
    const in_ = this.rows.filter(r => r.parent === top.id || r.parent !== null && this.node(r.parent).parent === top.id), calls = in_.filter(r => r.kind === 'tool'), of = (d: string) => calls.filter(c => c.does === d).length;
    const last = in_.filter(r => r.kind !== 'note').at(-1), ended = this.rows.some(r => r.parent === null && r.id > top.id) || last?.kind === 'message' ? (in_.at(-1) ?? top).at : undefined;
    return { calls: calls.length, runs: of('run'), reads: of('read'), edits: of('edit'), searches: of('search'), webs: of('web'), messages: of('message'), helpers: of('helper'), others: of('other'),
      files: new Set(calls.filter(c => c.does === 'edit').flatMap(c => c.files ?? [])).size, failed: calls.filter(c => c.state === 'failed').length + in_.filter(r => r.kind === 'error').length,
      ...(ended === undefined ? {} : { ended }), ...(last?.kind === 'message' ? { answer: { id: last.id, text: last.says.slice(0, 300) } } : {}) };
  }
  private entryOf(r: Row): Json {
    const row = r.kind === 'result' ? this.node(r.parent!) : r;
    const held = this.told.get(row.id)?.entry;
    if (held) return structuredClone(held);
    if (row.kind !== 'tool') return { text: row.full };
    const back = this.rows.filter(x => x.kind === 'result' && x.parent === row.id), field: Record<string, string> = { run: 'command', read: 'path', search: 'query', web: 'url', helper: 'task', message: 'text' };
    return { does: row.does, tool: row.label, ...(row.entry ?? (field[row.does!] ? { [field[row.does!]]: row.says } : { args: [['input', row.says]] })), ...(back.length ? { output: { text: back.map(b => b.full).join('\n') } } : {}),
      ...(this.workers.some(w => w.parent === row.id) ? { workers: this.workers.filter(w => w.parent === row.id).map(w => this.wire(w)) } : {}) };
  }
  node(id: number): Row { return id >= WORKERS ? this.workers[id - WORKERS] : this.rows[id - 1]; }
  private wire(r: Row): Json {
    const held = this.told.get(r.id);
    if (held) return held.row;
    const cut = (most: number) => (r.says.length > most ? r.says.slice(0, most - 1) + '…' : r.says), summary = cut(SUMMARY).replace(/\s+/g, ' '), text = cut(TEXT), { full, says, tick: _, entry: _entry, ...rest } = r;
    const row: Json = this.old ? rest : { ...rest, size: full.length + (r.kind === 'tool' ? this.rows.reduce((sum, x) => sum + (x.kind === 'result' && x.parent === r.id ? x.full.length : 0), 0) : 0), ...(r.kind === 'turn' || r.note === 'task' ? { did: this.did(r) } : {}) };
    return { ...row, summary, body: !this.notice && (summary !== says || says !== full), question: r.kind === 'turn',
      ...(text !== summary && (r.kind === 'turn' || r.kind === 'message' || r.parent === null) ? { text } : {}) };
  }
  private top(r: Row): Row { while (r.parent !== null) r = this.node(r.parent); return r; }
  answer(query: URLSearchParams): Answer {
    const number = (k: string) => (query.has(k) ? Number(query.get(k)) : undefined), limit = number('limit') ?? PAGE;
    if ([...query.keys()].some(k => !FIELDS.includes(k)) || ['around', 'node', 'children', 'jump', 'since', 'body', 'raw', 'find', 'context', 'entry'].filter(k => query.has(k)).length > 1) return bad;
    if (query.has('in') && (!this.everyWord || !query.has('find')) || query.has('after') && !query.has('children') && !query.has('context') && !query.has('in') || (query.has('from') || query.has('direction')) && !query.has('jump') || query.has('kind') && !query.has('find') ||
      (query.has('body') || query.has('raw') || query.has('context') || query.has('entry')) && !query.has('revision') || query.has('offset') && !query.has('body') && !query.has('raw') && !query.has('field') || this.old && query.has('entry') || !(limit >= 1 && limit <= PAGE_MAX)) return bad;
    const total = this.rows.length, revision = `${this.generation}:${total}.${this.tick}`;
    const cursor = (r: string | null) => { const m = /^(.*):(\d+)\.(\d+)$/.exec(r ?? ''); return m?.[1] === this.generation && +m[2] <= total && +m[3] <= this.tick ? [+m[2], +m[3]] : undefined; };
    if (query.has('revision') && !cursor(query.get('revision'))) return stale;
    if (query.has('entry')) {
      const r = this.node(number('entry')!);
      if (!r) return bad;
      const e = this.entryOf(r), field = query.get('field'), cut = 64 << 10;
      if (field) { const all: string = field === 'text' ? e.text : e.output.text, from = number('offset') ?? 0; return [200, { text: all.slice(from, from + cut), next: from + cut < all.length ? from + cut : null }]; }
      for (const held of [e, e.output]) if (typeof held?.text === 'string' && held.text.length > cut) { held.text = held.text.slice(0, cut); held.next = cut; }
      return [200, e];
    }
    if (query.has('context')) {
      const at = this.node(number('context')!), own = at?.kind === 'turn', reason = typeof this.forks === 'string' ? this.forks : undefined;
      if (!this.forks || !at) return bad;
      // The round's other calls and their results count too.
      const end = own ? at.id - 1 : this.rows.findLast(r => r.id === at.id || at.step !== undefined && (r.step === at.step || r.parent !== null && this.node(r.parent).step === at.step))!.id;
      const held = this.rows.slice(0, end), after = number('after') ?? 0, nodes = held.filter(r => r.id > after).slice(0, limit), last = held.at(-1);
      return [200, { revision, last: last ? this.wire(last) : null, total: held.length, nodes: nodes.map(r => this.wire(r)), next: nodes.length && nodes.at(-1) !== last ? nodes.at(-1)!.id : null, attached: { total: 0, items: [] },
        ...this.facts, ...(own ? { draft: { text: at.full, cut: false, files: 0, ...this.draft } } : {}), fork: { possible: !reason, ...(reason ? { reason } : {}) } }];
    }
    if (query.has('in')) {
      const words = query.get('find')!.toLowerCase().split(/\s+/).filter(Boolean), kind = query.get('kind'), after = number('after') ?? 0;
      const said = (r: Row) => [r, ...(r.kind === 'tool' ? this.rows.filter(x => x.kind === 'result' && x.parent === r.id) : [])].map(x => `${x.label} ${x.says}\n${x.full}`).join('\n');
      const found = this.rows.filter(r => r.id > after && r.kind !== 'result' && (kind !== 'error' || r.error || this.rows.some(x => x.parent === r.id && x.error)) && (kind !== 'edit' || r.edit) &&
        words.every(w => (w[0] === '-' ? !said(r).toLowerCase().includes(w.slice(1)) : said(r).toLowerCase().includes(w))));
      const page = found.slice(0, limit), more = found.length > page.length, last = page.at(-1);
      return [200, { revision, total, more, ...(more ? { next: last!.id } : {}), hits: page.map(r => {
        const has = (l: string) => words.filter(w => l.toLowerCase().includes(w)).length;
        return { node: this.wire(r), line: said(r).split('\n').reduce((best, l) => (has(l) > has(best) ? l : best), ''), marks: [] };
      }) }];
    }
    if (query.has('find')) {
      const words = query.get('find')!.toLowerCase().split(/\s+/).filter(Boolean);
      const hits = [...this.rows, ...this.workers].filter(r => (words.length ? words.every(w => `${r.label} ${r.says}`.toLowerCase().includes(w)) : r.kind === 'turn')).reverse();
      return [200, { revision, total, more: hits.length > limit, hits: hits.slice(0, Math.min(limit, PAGE)).map(r => {
        const top = this.top(r), node = this.wire(r);
        return { node, line: /tool|agent/.test(r.kind) ? `${r.label} ${node.summary}` : node.summary, marks: [], ...(top === r ? {} : { turn: { id: top.id, key: top.key, summary: this.wire(top).summary } }) };
      }) }];
    }
    const body = number('body') ?? number('raw');
    if (body !== undefined) {
      if (body < 1 || body > total && !query.has('raw')) return bad;
      const row = this.node(body >= WORKERS ? this.node(body).parent! : body), records = () => [row, ...this.rows.filter(r => r.kind === 'result' && r.parent === row.id)].map(record).join('');
      const bytes = Buffer.from(query.has('body') ? row.full : records()), from = number('offset') ?? 0, end = Math.min(bytes.length, from + BODY);
      return [200, { text: bytes.subarray(from, end).toString(), next: end < bytes.length ? end : null }];
    }
    let target: number | null = null, picked: Row[], reset = false;
    const since = query.has('since') ? cursor(query.get('since')) : undefined, children = number('children'), delta = since && total - since[0] <= limit;
    if (delta) picked = this.rows.slice(since[0]);
    else if (children !== undefined) {
      const after = number('after') ?? 0;
      picked = [...this.rows.slice(after), ...this.workers.filter(w => w.id > after)].filter(r => (r.parent ?? 0) === children).slice(0, limit); target = picked[0]?.id ?? null;
    } else {
      reset = query.has('since');
      const jump = query.get('jump'), prev = query.get('direction') === 'prev';
      if (jump) {
        const from = number('from'), rows = prev ? this.rows.slice(0, from === undefined ? total : from - 1).reverse() : this.rows.slice(from ?? 0);
        const found = jump === 'first' ? this.rows[0] : jump === 'last' ? this.rows.at(-1) : jump === 'message' ? this.rows.findLast(r => r.kind === 'turn' || r.kind === 'message')
          : rows.find(r => (jump === 'question' ? r.kind === 'turn' : jump === 'edit' ? r.edit : r.error));
        target = found?.id ?? null;
      } else if (query.has('node')) target = [...this.rows, ...this.workers].find(r => r.key === query.get('node'))?.id ?? null;
      else { const around = number('around') ?? total; target = this.node(around) ? around : null; }
      const place = target === null ? total : target >= WORKERS ? this.node(target).parent! : target;
      const start = Math.max(0, Math.min(place - Math.floor(limit / 2) - 1, total - limit));
      picked = this.rows.slice(start, start + limit);
    }
    const shown = new Set(picked.map(r => r.id)), above = new Set<number>(), near = new Set(picked.flatMap(r => [r.id, r.parent, r.parent && this.node(r.parent).parent]));
    const crew = this.workers.filter(w => !shown.has(w.id) && (delta ? w.tick! > since[1] : w.id === target || near.has(w.parent)));
    for (const w of crew) above.add(w.id);
    for (const r of [...picked, ...crew]) for (let up = r.parent; up !== null; up = this.node(up).parent) if (!shown.has(up)) above.add(up);
    return [200, { revision, total, target, nodes: picked.map(r => this.wire(r)), ancestors: [...above].sort((a, b) => a - b).map(id => this.wire(this.node(id))), agent: this.head, reset, ...(this.notice ? { notice: this.notice } : {}) }];
  }
}

/** One agent's messages. The test moves each receipt as Claude Code's mod would. */
export class FakeMessages {
  steerable = true;
  reason: string | null = null;
  messages: Json[] = [];
  /** Take the next message and lose the answer. */
  lose = false;
  receive(body: Json | undefined): Answer | 'lost' {
    if (!body || Object.keys(body).sort().join() !== 'key,text' || typeof body.text !== 'string' || typeof body.key !== 'string' || !body.text.trim()) return [400, { error: 'invalid message' }];
    let m = this.messages.find(m => m.key === body.key);
    if (m && m.text !== body.text) return [409, { error: 'this key was used for another text' }];
    if (!m) {
      if (!this.steerable) return [409, { error: `cannot be steered: ${this.reason}` }];
      const at = Date.now();
      this.messages.push(m = { id: 'm' + (this.messages.length + 1), key: body.key, text: body.text, at, takenAt: null, agent: { state: 'queued', at }, parent: null });
    }
    if (this.lose) { this.lose = false; return 'lost'; }
    return [200, m];
  }
}
