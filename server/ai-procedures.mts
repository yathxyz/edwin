import { byteLength } from './ai-owner.mts';
import type { AiOwner } from './ai-owner.mts';
import type { SchemeValue } from './main.mts';
import type { SchemeGen } from './threads.mts';

type Gen<T> = Generator<SchemeValue, T, SchemeValue>;
type Define = (name: string, args: string, doc: string, fn: (args: SchemeValue[]) => SchemeValue,
  gen?: (args: SchemeValue[]) => SchemeGen) => void;
type Host = {
  entries(session: SchemeValue): SchemeValue;
  assertOpen?(session: SchemeValue): void;
  onChange?(invalidate: (session: SchemeValue) => void): void;
  append(session: SchemeValue, kind: string, data: SchemeValue): Gen<SchemeValue>;
  author(session: SchemeValue): string | false;
  review(session: SchemeValue, cancel: SchemeValue, text: string): Gen<boolean>;
  check(session: SchemeValue, cancel: SchemeValue): void;
  toolName(tool: SchemeValue): string;
  toolTier(tool: SchemeValue): string;
  toolVersion(tool: SchemeValue): string;
  dispatch(session: SchemeValue, tools: SchemeValue, call: SchemeValue, resolver: SchemeValue, cancel: SchemeValue,
    beforeRun: () => void, sources?: SchemeValue): Gen<SchemeValue>;
};
type Ref = string | false;
const TIERS = ['read', 'write', 'execute'] as const;
type Tier = typeof TIERS[number];
type Binding = { field: string; kind: 'literal'; value: SchemeValue } | { field: string; kind: 'result'; index: number };
type ToolRef = { name: string; version: string };
type Step = ToolRef & { args: Binding[] };
type Definition = { name: string; version: number; author: string | false; steps: Step[]; tools: ToolRef[] };
type Proposal = { id: string; definition: Definition; sourceTurn: Ref };
type Capability = ToolRef & { tier: Tier };
type Approval = { proposal: Proposal; revision: Ref; capabilities: Capability[]; tier: Tier };
type Activation = Approval & { id: string };
type Lineage = { revision: Ref; active: Activation[]; versions: Set<number> };
type Projection = { sourceTurn: Ref; names: Map<string, Lineage>; proposals: Map<string, Proposal> };

const PROPOSE = 'procedure-proposal', APPROVE = 'procedure-approval';
const ACTIVATE = 'procedure-activation', REVOKE = 'procedure-revocation';
const MAX_STEPS = 16, MAX_ARGS = 32, MAX_TOOLS = 64;
const MAX_NODES = 512, MAX_BYTES = 4096, MAX_DEPTH = 32, MAX_REVIEW = 16 * 1024;
const NAME = /^[A-Za-z0-9_-]{1,64}$/;
const VERSION = /^[A-Za-z0-9_.:-]{1,128}$/;
const JOURNAL = 'AI procedure journal';

export function installAiProcedures(server: AiOwner, D: Define, host: Host) {
  const { S } = server.L;
  const sym = (name: string): SchemeValue => S.intern(name);
  const alist = (rows: [string, SchemeValue][]): SchemeValue => S.listOf(rows.map(([key, value]) => S.cons(sym(key), value)));
  const error = (message: string) => new S.SchemeError('user-error', message, []);
  class Denied extends S.SchemeError {
    constructor(message: string) { super('user-error', message, []); }
  }
  const blocking = (name: string, args: string, doc: string, gen: (args: SchemeValue[]) => SchemeGen) =>
    D(name, args, doc, () => { throw error(`${name}: cannot wait here`); }, gen);
  const unavailable = sym('ai-unavailable-source');
  const projections = host.onChange && new WeakMap<object, Projection>();
  host.onChange?.(session => projections!.delete(session));
  function* items(value: SchemeValue, max: number, who: string): IterableIterator<SchemeValue> {
    while (value instanceof S.Pair && max-- > 0) { yield value.car; value = value.cdr; }
    if (value !== S.NIL) throw error(`${who}: expected a proper list within its size limit`);
  }
  function fields(value: SchemeValue, who: string, keys?: string): Map<string, SchemeValue> {
    const allowed = keys?.split(' '), f = new Map<string, SchemeValue>();
    for (const p of items(value, allowed?.length ?? 12, who)) {
      if (!(p instanceof S.Pair) || !(p.car instanceof S.Sym) || f.has(p.car.name) || allowed && !allowed.includes(p.car.name))
        throw error(`${who}: invalid or duplicate alist field`);
      f.set(p.car.name, p.cdr);
    }
    return f;
  }
  function nameOf(value: SchemeValue, who: string): string {
    const name = value instanceof S.Sym ? value.name : value;
    if (typeof name !== 'string' || !NAME.test(name)) throw error(`${who}: invalid procedure or tool name`);
    return name;
  }
  function versionOf(value: SchemeValue, who: string): string {
    if (typeof value !== 'string' || !VERSION.test(value)) throw error(`${who}: expected a tool version string`);
    return value;
  }
  function tierOf(value: SchemeValue, who: string): Tier {
    if (value !== 'read' && value !== 'write' && value !== 'execute') throw error(`${who}: unknown tool tier`);
    return value;
  }
  function idOf(value: SchemeValue, who: string): string {
    if (typeof value !== 'string' || !value || value.length > 128) throw error(`${who}: expected a journal entry ID`);
    return value;
  }
  const optionalId = (value: SchemeValue, who: string): Ref => value === false ? false : idOf(value, who);
  function authorOf(value: SchemeValue, who: string): string | false {
    if (value === false || value === sym('model')) return false;
    if (typeof value !== 'string' || !value || byteLength(value) > 512) throw error(`${who}: invalid initiating user identity`);
    return value;
  }

  // Copy only plain data. Bounds count occurrences, so shared data cannot inflate a later save or review.
  function literalCopy(who: string) {
    let nodes = 0, bytes = 0;
    const copy = (value: SchemeValue, depth = 0): SchemeValue => {
      if (depth > MAX_DEPTH || ++nodes > MAX_NODES) throw error(`${who}: literal data is too complex`);
      if (value === S.NIL || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return value;
      if (typeof value === 'string' || value instanceof S.Sym) {
        bytes += byteLength(typeof value === 'string' ? value : value.name);
        if (bytes > MAX_BYTES) throw error(`${who}: literal data exceeds its size limit`);
        return value;
      }
      if (value instanceof S.Pair) return S.cons(copy(value.car, depth + 1), copy(value.cdr, depth + 1));
      if (Array.isArray(value) && value.length <= MAX_NODES - nodes) return value.map(item => copy(item, depth + 1));
      throw error(`${who}: literals must be bounded, finite Scheme data`);
    };
    return copy;
  }
  function definitionOf(value: SchemeValue, who: string, author: string | false, saved: boolean): Definition {
    const f = fields(value, who, saved ? 'name version author steps' : 'name version origin steps');
    const name = nameOf(f.get('name'), who), version: unknown = f.get('version'), origin = f.get('origin');
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) throw error(`${who}: expected a positive procedure version number`);
    if (f.has('origin') && origin !== sym('model')) throw error(`${who}: the only explicit origin is model`);
    const steps: Step[] = [], tools = new Map<string, ToolRef>(), copy = literalCopy(who);
    for (const row of items(f.get('steps'), MAX_STEPS, who)) {
      const s = fields(row, who, 'tool version arguments'), toolName = nameOf(s.get('tool'), who);
      const toolVersion = versionOf(s.get('version'), who), old = tools.get(toolName);
      if (old && old.version !== toolVersion) throw error(`${who}: conflicting versions of tool ${toolName}`);
      if (!old) tools.set(toolName, { name: toolName, version: toolVersion });
      const args: Binding[] = [], names = new Set<string>();
      for (const arg of items(s.get('arguments'), MAX_ARGS, who)) {
        const spec = [...items(arg, 3, who)];
        const [key, kind, target] = spec;
        if (spec.length !== 3 || !(key instanceof S.Sym) || !key.name || byteLength(key.name) > 128 || names.has(key.name))
          throw error(`${who}: expected unique bindings (field literal datum) or (field result step-number)`);
        names.add(key.name);
        if (kind === sym('literal')) args.push({ field: key.name, kind: 'literal', value: copy(target) });
        else if (kind === sym('result') && typeof target === 'number' && Number.isInteger(target) && target >= 1 && target <= steps.length)
          args.push({ field: key.name, kind: 'result', index: target - 1 });
        else throw error(`${who}: result bindings must refer to an earlier step by its one-based number`);
      }
      steps.push({ name: toolName, version: toolVersion, args });
    }
    if (!steps.length) throw error(`${who}: expected at least one step`);
    if (!saved && origin !== sym('model') && !author) throw error(`${who}: a user proposal needs an initiating client identity`);
    return { name, version, author: saved ? authorOf(f.get('author'), who) : origin === sym('model') ? false : author,
      steps, tools: [...tools.values()] };
  }
  function stepDatum(step: Step): SchemeValue {
    return alist([['tool', sym(step.name)], ['version', step.version], ['arguments', S.listOf(step.args.map(arg =>
      S.listOf([sym(arg.field), sym(arg.kind), arg.kind === 'literal' ? arg.value : arg.index + 1])))]]);
  }
  function definitionDatum(d: Definition): SchemeValue {
    return alist([['name', sym(d.name)], ['version', d.version], ['author', d.author || sym('model')],
      ['steps', S.listOf(d.steps.map(stepDatum))]]);
  }
  function capabilityDatum(capabilities: Capability[]): SchemeValue {
    return S.listOf(capabilities.map(c => alist([['name', sym(c.name)], ['version', c.version], ['tier', sym(c.tier)]])));
  }
  function maxTier(caps: Capability[]): Tier {
    let max = 0;
    for (const cap of caps) max = Math.max(max, TIERS.indexOf(cap.tier));
    return TIERS[max];
  }
  function approvalOf(d: Map<string, SchemeValue>, proposals: Map<string, Proposal>): Approval {
    const proposal = proposals.get(idOf(d.get('proposal'), JOURNAL));
    if (!proposal) throw error(`${JOURNAL}: approval has no proposal`);
    const capabilities: Capability[] = [];
    for (const row of items(d.get('capabilities'), MAX_STEPS, JOURNAL)) {
      const c = fields(row, JOURNAL, 'name version tier'), name = nameOf(c.get('name'), JOURNAL);
      const version = versionOf(c.get('version'), JOURNAL), tierVal = c.get('tier');
      const tier = tierOf(tierVal instanceof S.Sym && tierVal.name, JOURNAL), ref = proposal.definition.tools[capabilities.length];
      if (!ref || ref.name !== name || ref.version !== version) throw error(`${JOURNAL}: approval does not match proposal tools`);
      capabilities.push({ name, version, tier });
    }
    const tier = maxTier(capabilities);
    if (capabilities.length !== proposal.definition.tools.length || d.get('tier') !== sym(tier))
      throw error(`${JOURNAL}: approval does not match proposal capabilities`);
    return { proposal, revision: optionalId(d.get('revision'), JOURNAL), capabilities, tier };
  }

  // Journal IDs pin a particular activation, not just a name and version. A revoke/restore changes
  // the lineage revision even when the version now active happens to have been active before.
  function project(session: SchemeValue): Projection {
    const cached = projections?.get(session);
    if (cached) return cached;
    const p: Projection = { sourceTurn: false, names: new Map(), proposals: new Map() };
    const approvals = new Map<string, Approval>();
    for (const row of items(host.entries(session), Infinity, JOURNAL)) {
      const e = fields(row, JOURNAL), kind = e.get('kind'), data = e.get('data');
      if (kind === sym('message') && fields(data, JOURNAL).get('role') === sym('user')) {
        p.sourceTurn = idOf(e.get('id'), JOURNAL);
      } else if (kind === sym(PROPOSE)) {
        const id = idOf(e.get('id'), JOURNAL), f = fields(data, JOURNAL, 'definition source-turn');
        const definition = definitionOf(f.get('definition'), JOURNAL, false, true), sourceTurn = optionalId(f.get('source-turn'), JOURNAL);
        let lineage = p.names.get(definition.name);
        if (!lineage) p.names.set(definition.name, lineage = { revision: false, active: [], versions: new Set() });
        if (sourceTurn !== p.sourceTurn || lineage.versions.has(definition.version)) throw error(`${JOURNAL}: invalid proposal turn or duplicate version`);
        lineage.versions.add(definition.version);
        p.proposals.set(id, { id, definition, sourceTurn });
      } else if (kind === sym(APPROVE)) {
        const f = fields(data, JOURNAL, 'proposal revision decision capabilities tier reviewer'), decision = f.get('decision');
        const approval = approvalOf(f, p.proposals);
        if (decision === sym('allow')) approvals.set(idOf(e.get('id'), JOURNAL), approval);
        else if (decision !== sym('deny')) throw error(`${JOURNAL}: unknown approval decision`);
      } else if (kind === sym(ACTIVATE)) {
        const id = idOf(e.get('id'), JOURNAL), f = fields(data, JOURNAL, 'proposal approval');
        const approvalId = idOf(f.get('approval'), JOURNAL), approval = approvals.get(approvalId);
        if (!approval || approval.proposal.id !== f.get('proposal')) throw error(`${JOURNAL}: activation has no matching approval`);
        const lineage = p.names.get(approval.proposal.definition.name)!;
        if (lineage.revision !== approval.revision || lineage.active.at(-1)?.proposal.id === approval.proposal.id)
          throw error(`${JOURNAL}: activation approval is stale`);
        approvals.delete(approvalId);
        const older = lineage.active.findIndex(a => a.proposal.id === approval.proposal.id);
        if (older !== -1) lineage.active.splice(older, 1);
        lineage.active.push({ ...approval, id });
        lineage.revision = id;
      } else if (kind === sym(REVOKE)) {
        const id = idOf(e.get('id'), JOURNAL), f = fields(data, JOURNAL, 'name revision activation restored author');
        const lineage = p.names.get(nameOf(f.get('name'), JOURNAL)), current = lineage?.active.at(-1);
        if (!lineage || !current || f.get('revision') !== lineage.revision || f.get('activation') !== current.id
          || f.get('restored') !== (lineage.active.at(-2)?.id ?? false)) throw error(`${JOURNAL}: invalid revocation`);
        lineage.active.pop();
        lineage.revision = id;
      }
    }
    projections?.set(session, p);
    return p;
  }

  function bindTools(tools: SchemeValue, definition: Definition, reviewed?: Capability[]) {
    const handles = new Map<string, SchemeValue>(), catalog: SchemeValue[] = [];
    for (const tool of items(tools, MAX_TOOLS, 'AI procedure tools')) {
      let name: string;
      try { name = host.toolName(tool); } catch { throw new Denied('AI procedure: unknown tool handle'); }
      if (handles.has(name)) throw new Denied(`AI procedure: duplicate tool ${name}`);
      if (name === definition.name) throw new Denied(`AI procedure cannot shadow tool ${name}`);
      catalog.push(tool);
      handles.set(name, tool);
    }
    const capabilities: Capability[] = [], leaves: SchemeValue[] = [];
    for (let i = 0; i < definition.tools.length; i++) {
      const ref = definition.tools[i], tool = handles.get(ref.name), tier = tool && host.toolTier(tool);
      if (!tool || host.toolVersion(tool) !== ref.version || tier !== 'read' && tier !== 'write' && tier !== 'execute'
        || reviewed && reviewed[i].tier !== tier) throw new Denied(`AI procedure: ${ref.name} no longer matches the required tool version and tier`);
      capabilities.push({ ...ref, tier });
      leaves.push(tool);
    }
    return { catalog, leaves, capabilities, tier: maxTier(capabilities) };
  }
  function checkTools(tools: SchemeValue, bound: ReturnType<typeof bindTools>) {
    // The Scheme list itself is mutable. Recheck exact handles and the metadata from the review,
    // not just the name, which can survive a tool being replaced.
    for (const tool of bound.catalog) {
      if (!(tools instanceof S.Pair) || tools.car !== tool) throw new Denied('AI procedure: the tool catalog changed');
      tools = tools.cdr;
    }
    if (tools !== S.NIL) throw new Denied('AI procedure: the tool catalog changed');
    for (let i = 0; i < bound.leaves.length; i++) {
      const tool = bound.leaves[i], cap = bound.capabilities[i];
      if (host.toolName(tool) !== cap.name || host.toolTier(tool) !== cap.tier || host.toolVersion(tool) !== cap.version)
        throw new Denied(`AI procedure: ${cap.name} no longer matches the required tool version and tier`);
    }
  }
  const visible = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, c => `\\u{${c.codePointAt(0)!.toString(16)}}`);
  const previewDatum = (value: SchemeValue) => visible(S.write(value));
  function reviewText(proposal: Proposal, prior: Activation | undefined, capabilities: Capability[], tier: Tier): string {
    const { definition: d, sourceTurn, id } = proposal;
    const full = (def: Definition, mark: string) => [
      `${mark} ((name . ${def.name}) (version . ${def.version}) (author . ${previewDatum(def.author || sym('model'))})`,
      `${mark}  (steps . (`, ...def.steps.map(step => `${mark}    ${previewDatum(stepDatum(step))}`), `${mark}  )))`,
    ];
    const text = [
      `Procedure ${d.name}: ${prior ? `version ${prior.proposal.definition.version}` : '(inactive)'} → version ${d.version}`,
      `Proposal: ${visible(id)}; source turn: ${sourceTurn ? visible(sourceTurn) : '(none)'}`,
      `Effective tier: ${tier}${prior ? ` (was ${prior.tier})` : ''}`,
      'Reachable capabilities:', ...capabilities.map(c => `  ${c.name} — ${c.tier}, ${c.version}`), '',
      '--- Previously active', ...(prior ? full(prior.proposal.definition, '-') : ['- (none)']),
      '+++ Proposed definition', ...full(d, '+'),
    ].join('\n');
    if (byteLength(text) > MAX_REVIEW) throw error('AI procedure: the full version diff exceeds the review size limit');
    return text;
  }
  function* propose(session: SchemeValue, value: SchemeValue): Gen<SchemeValue> {
    const who = 'ai-procedure-propose!';
    host.assertOpen?.(session);
    const d = definitionOf(value, who, authorOf(host.author(session), who), false), p = project(session);
    if (p.names.get(d.name)?.versions.has(d.version)) throw error(`${who}: that name and version already have a saved proposal`);
    return yield* host.append(session, PROPOSE, alist([['definition', definitionDatum(d)], ['source-turn', p.sourceTurn]]));
  }
  function* activate(session: SchemeValue, input: SchemeValue, tools: SchemeValue, cancel: SchemeValue): Gen<SchemeValue> {
    const who = 'ai-procedure-activate!';
    host.check(session, cancel);
    const id = idOf(typeof input === 'string' ? input : fields(input, who).get('id'), who);
    const p = project(session), proposal = p.proposals.get(id);
    if (!proposal) throw error(`${who}: no such proposal in the session journal`);
    const d = proposal.definition, lineage = p.names.get(d.name)!, revision = lineage.revision, prior = lineage.active.at(-1);
    if (prior?.proposal.id === id) throw error(`${who}: this version is already active`);
    const bound = bindTools(tools, d), { capabilities, tier } = bound;
    const reviewer = authorOf(host.author(session), who);
    const allowed = (yield* host.review(session, cancel, reviewText(proposal, prior, capabilities, tier))) === true;
    host.check(session, cancel);
    const approval = yield* host.append(session, APPROVE, alist([['proposal', id], ['revision', revision],
      ['decision', sym(allowed ? 'allow' : 'deny')], ['tier', sym(tier)], ['capabilities', capabilityDatum(capabilities)], ['reviewer', reviewer]]));
    if (!allowed) return false;
    host.check(session, cancel);
    if (project(session).names.get(d.name)?.revision !== revision) throw new Denied('AI procedure: active version changed during review');
    checkTools(tools, bound);
    return yield* host.append(session, ACTIVATE, alist([['proposal', id], ['approval', idOf(fields(approval, who).get('id'), who)]]));
  }
  function* revoke(session: SchemeValue, input: SchemeValue, cancel: SchemeValue): Gen<SchemeValue> {
    const who = 'ai-procedure-revoke!';
    host.check(session, cancel);
    const name = nameOf(input, who), lineage = project(session).names.get(name), active = lineage?.active.at(-1);
    if (!lineage || !active) return false;
    return yield* host.append(session, REVOKE, alist([['name', sym(name)], ['revision', lineage.revision],
      ['activation', active.id], ['restored', lineage.active.at(-2)?.id ?? false], ['author', authorOf(host.author(session), who)]]));
  }

  function* run(session: SchemeValue, input: SchemeValue, tools: SchemeValue, resolver: SchemeValue, cancel: SchemeValue): Gen<SchemeValue> {
    const who = 'ai-procedure-run!', name = nameOf(input, who), id = server.randomUUID();
    const result = (outcome: SchemeValue, value: SchemeValue, reason: SchemeValue, sources: SchemeValue) =>
      alist([['id', id], ['name', name], ['outcome', outcome], ['value', value], ['reason', reason], ['sources', sources]]);
    host.check(session, cancel);
    try {
      const lineage = project(session).names.get(name), active = lineage?.active.at(-1);
      if (!lineage || !active) throw new Denied(`AI procedure ${name} is not active`);
      const { revision } = lineage, d = active.proposal.definition;
      const bound = bindTools(tools, d, active.capabilities);
      if (bound.tier !== active.tier) throw new Denied('AI procedure: effective tier no longer matches the approved tier');
      const check = () => {
        host.check(session, cancel);
        if (project(session).names.get(name)?.revision !== revision) throw new Denied('AI procedure: the pinned activation was superseded or revoked');
        checkTools(tools, bound);
      };
      const outputs: { value: SchemeValue; sources: Set<SchemeValue> }[] = [];
      for (const step of d.steps) {
        check();
        const sources = new Set<SchemeValue>(), copy = literalCopy(who);
        const args = alist(step.args.map(arg => {
          if (arg.kind === 'literal') { sources.add(unavailable); return [arg.field, copy(arg.value)]; }
          const prior = outputs[arg.index];
          for (const source of prior.sources) sources.add(source);
          return [arg.field, prior.value];
        }));
        const call = alist([['kind', sym('tool-call')], ['id', server.randomUUID()], ['name', step.name], ['version', step.version], ['arguments', args]]);
        const leaf = fields(yield* host.dispatch(session, tools, call, resolver, cancel, check, S.listOf([...sources])), who);
        host.check(session, cancel);
        // The dispatcher's provenance is opaque, including pair-valued snapshot handles.
        const source = leaf.get('sources');
        sources.add(source && source !== S.NIL ? source : unavailable);
        const outcome = leaf.get('outcome');
        if (outcome !== sym('ok')) return result(outcome, false, leaf.get('reason') ?? false, S.listOf([...sources]));
        outputs.push({ value: leaf.get('value'), sources });
      }
      const last = outputs.at(-1)!;
      return result(sym('ok'), last.value, false, S.listOf([...last.sources]));
    } catch (e) {
      if (!(e instanceof Denied)) throw e;
      return result(sym('denied'), false, e.message, S.NIL);
    }
  }

  blocking('ai-procedure-propose!', 'session definition',
    'Save a bounded data-only procedure proposal and return its journal entry. An explicit (origin . model) records model authorship.',
    ([session, definition]) => propose(session, definition));
  blocking('ai-procedure-activate!', 'session proposal tools cancel',
    'Live-review a saved PROPOSAL (journal entry or ID) against TOOLS. Return its activation entry, or #f on rejection.',
    ([session, proposal, tools, cancel]) => activate(session, proposal, tools, cancel));
  blocking('ai-procedure-revoke!', 'session name cancel',
    'Revoke the active procedure NAME and restore its previous approved version, if any. Return the revocation entry or #f.',
    ([session, name, cancel]) => revoke(session, name, cancel));
  blocking('ai-procedure-run!', 'session name tools resolver cancel',
    'Run the pinned active procedure NAME through the ordinary tool dispatcher; return a result alist.',
    ([session, name, tools, resolver, cancel]) => run(session, name, tools, resolver, cancel));
}
