// Only the owner-side driver may attach authority to a call. Scheme tool specs
// are ordinary alists; merely reproducing one does not advertise a live tool.
import { byteLength } from './ai-owner.mts';
import type { AiOwner } from './ai-owner.mts';
import {
  canonicalJson, compileToolSchema, copyJson, isFieldType, isJsonObject, newJsonObject,
  ToolDataError, toolJsonScheme, toolSchemeJson,
} from './ai-tool-schema.mts';
import type { Json, JsonObject } from './ai-tool-schema.mts';
import type { SchemeValue } from './main.mts';
import type { ToolSpec } from './models.mts';
import { Aborted } from './scheme-values.mts';
import type { SchemeGen } from './threads.mts';

type Gen<T> = Generator<SchemeValue, T, SchemeValue>;
type Define = (name: string, args: string, doc: string, fn: (argv: SchemeValue[]) => SchemeValue,
  gen?: (argv: SchemeValue[]) => SchemeGen) => void;
export type ToolTier = 'read' | 'write' | 'execute';
export type ToolDispatchContext = {
  scope: SchemeValue;
  version: object | null;
  // The driver can supply captured wire values; the public call alist is mutable.
  id?: string;
  name?: string;
  args?: unknown;
  check(): void;
  approve(preview: string): Gen<boolean>;
  recordApproval?(data: SchemeValue): Gen<SchemeValue>;
};
type Host = {
  current(session: SchemeValue, call: SchemeValue, cancel: SchemeValue): ToolDispatchContext;
  log(session: SchemeValue, kind: string, data: SchemeValue): Gen<SchemeValue>;
};
export type ToolEffectPlan = { preview?: string; check(): void | boolean };
type BoundEffectPlan = { preview?: string; check(): Gen<void>; run?(): SchemeGen };
type Prepare = ((args: JsonObject, scope: SchemeValue, cancel: SchemeValue) => ToolEffectPlan | false | undefined)
  | { scheme: SchemeValue }
  | { bound(args: JsonObject, cancel: SchemeValue): Gen<BoundEffectPlan> };
type Tool = ReturnType<typeof compileToolSchema> & {
  handle: object; name: string; description: string; tier: ToolTier; run: SchemeValue;
  prepare?: Prepare; wire: ToolSpec; key: string;
};
type Payload = { value: Json; sources: SchemeValue };
type Result = Payload & { outcome: 'ok' | 'denied' | 'error'; reason: string | false };
type Policy = { decision: 'allow' | 'deny' | 'ask'; reason: string | false };

const BEFORE = 'ai-before-tool-hook', AFTER = 'ai-after-tool-hook';
const NAME = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_TOOLS = 64, MAX_HOOKS = 256, MAX_PREVIEW = 16 * 1024;
const DISPLAY_CONTROLS = /[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu;
const safeDisplay = (text: string) => text.replace(DISPLAY_CONTROLS, c => `\\u{${c.codePointAt(0)!.toString(16)}}`);
class Denied extends Error {}
class OwnershipLost {
  readonly cause: unknown;
  constructor(cause: unknown) { this.cause = cause; }
}

export function installAiTools(server: AiOwner, D: Define, host: Host) {
  const { L, threads } = server, { S } = L;
  const intern = (name: string): SchemeValue => S.intern(name);
  const apply = (proc: SchemeValue, args: SchemeValue[]): SchemeGen => S.applyG(proc, args);
  const alist = (rows: readonly (readonly [string, SchemeValue])[]): SchemeValue => S.listOf(rows.map(([key, value]) => S.cons(intern(key), value)));
  const error = (message: string) => new S.SchemeError('user-error', message, []);
  const tools = new WeakMap<object, Tool>();
  const specs = new WeakMap<object, Tool>();
  const results = new WeakMap<object, Payload>();
  const control = (e: unknown) => e instanceof OwnershipLost || e instanceof Aborted || e instanceof S.Interrupt
    || e instanceof S.Unwind || !!threads.current?.ts.unwinding;
  function text(value: SchemeValue) { return value instanceof S.Sym ? value.name : value; }
  function reason(value: SchemeValue, fallback: string) {
    return typeof value === 'string' && value ? safeDisplay(value.slice(0, 512)) : fallback;
  }
  function* list(value: SchemeValue, limit: number): Iterable<SchemeValue> {
    let count = 0;
    while (value instanceof S.Pair) {
      if (++count > limit) throw new ToolDataError('list exceeded its size limit');
      yield value.car;
      value = value.cdr;
    }
    if (value !== S.NIL) throw new ToolDataError('expected a proper list');
  }
  function fields(value: SchemeValue, limit: number) {
    const result = new Map<string, SchemeValue>();
    for (const field of list(value, limit)) {
      if (!(field instanceof S.Pair) || !(field.car instanceof S.Sym) || result.has(field.car.name))
        throw new ToolDataError('expected an alist with unique symbol keys');
      result.set(field.car.name, field.cdr);
    }
    return result;
  }
  function toolOf(value: SchemeValue) {
    const tool = tools.get(value);
    if (!tool) throw error('Expected an AI tool');
    return tool;
  }
  function readSchema(value: SchemeValue): Json {
    if (value instanceof S.Pair || value === S.NIL) {
      const items = [...list(value, 4096)];
      // Reserve an object-typed root marker for full JSON Schema.
      if (items.every(item => item instanceof S.Pair && typeof text(item.car) === 'string'
          && item.cdr instanceof S.Sym && isFieldType(item.cdr.name)
          && !(text(item.car) === 'type' && item.cdr.name === 'object'))) {
        const properties = newJsonObject(), required: string[] = [];
        for (const item of items) {
          const key = text(item.car) as string;
          if (Object.hasOwn(properties, key)) throw new ToolDataError('duplicate shorthand tool schema field');
          properties[key] = { type: item.cdr.name };
          required.push(key);
        }
        return copyJson({ type: 'object', properties, required, additionalProperties: false });
      }
    }
    if (value && typeof value === 'object') {
      const proto = Object.getPrototypeOf(value);
      if (proto === Object.prototype || proto === null) return copyJson(value);
    }
    return toolSchemeJson(S, value, 'schema');
  }
  function make(name: SchemeValue, description: SchemeValue, schema: SchemeValue, tier: SchemeValue, run: SchemeValue,
      prepare?: Prepare, implementationVersion?: string): object {
    name = text(name); tier = text(tier);
    if (typeof name !== 'string' || !NAME.test(name)) throw error('ai-tool: invalid tool name');
    if (typeof description !== 'string' || description.length > 4096 || byteLength(description) > 4096)
      throw error('ai-tool: expected a bounded description string');
    if (tier !== 'read' && tier !== 'write' && tier !== 'execute') throw error('ai-tool: expected read, write, or execute tier');
    try {
      const shape = compileToolSchema(readSchema(schema));
      const proc = S.proc(run, 'ai-tool run');
      if (prepare && typeof prepare !== 'function' && 'scheme' in prepare) prepare = { scheme: S.proc(prepare.scheme, 'ai-tool prepare') };
      const handle = Object.freeze({ __print: () => `#<ai-tool ${name}>` });
      const wire = Object.freeze({ name, description, inputSchema: shape.schema });
      // Only trusted builtins can claim a cross-process code version. A Scheme
      // closure may depend on mutable bindings that are not in its printed code.
      const key = implementationVersion === undefined ? `live:${server.randomUUID()}` : `sha256:${server.sha256(
        JSON.stringify([name, description, tier, implementationVersion, canonicalJson(shape.schema)]))}`;
      tools.set(handle, { ...shape, handle, name, description, tier, run: proc, prepare, wire, key });
      return handle;
    } catch (e) {
      if (e instanceof ToolDataError) throw error(`ai-tool: ${e.message}`);
      throw e;
    }
  }
  function spec(value: SchemeValue): SchemeValue {
    const tool = toolOf(value);
    const result = alist([['name', tool.name], ['description', tool.description], ['schema', toolJsonScheme(S, tool.schema)]]);
    specs.set(result, tool);
    return result;
  }
  function wrapResult(value: SchemeValue, source: SchemeValue): object {
    try {
      const payload = { value: toolSchemeJson(S, value), sources: source ?? false };
      const handle = Object.freeze({ __print: () => '#<ai-tool-result>' });
      results.set(handle, payload);
      return handle;
    } catch (e) {
      if (e instanceof ToolDataError) throw error('ai-tool-result: expected bounded JSON data');
      throw e;
    }
  }

  // The scope contains live owner handles; copy Scheme containers for policy
  // callbacks without cloning, evaluating or divulging the handles themselves.
  function detached(value: SchemeValue): SchemeValue {
    const seen = new Map<object, SchemeValue>(), pending: [SchemeValue, SchemeValue][] = [];
    let work = 0;
    function copy(item: SchemeValue): SchemeValue {
      if (++work > 4096) throw new ToolDataError('scope exceeded its size limit');
      const pair = item instanceof S.Pair;
      if (!pair && !Array.isArray(item) && !(item instanceof Map)) return item;
      if (seen.has(item)) return seen.get(item);
      const target = pair ? S.cons(false, false) : Array.isArray(item) ? [] : new Map();
      seen.set(item, target);
      pending.push([item, target]);
      return target;
    }
    const result = copy(value);
    while (pending.length) {
      const [source, target] = pending.pop()!;
      if (source instanceof S.Pair) { target.car = copy(source.car); target.cdr = copy(source.cdr); }
      else if (Array.isArray(source)) for (const item of source) target.push(copy(item));
      else for (const [key, item] of source) target.set(copy(key), copy(item));
    }
    return result;
  }
  function hookFns(name: string): SchemeValue[] {
    const value = L.get(name);
    if (value instanceof S.Pair) {
      let splice = false;
      for (const hook of list(value, MAX_HOOKS)) if (hook === true) splice = true;
      if (splice) {
        const defaults = L.hooking.defaultValue(name);
        if (value !== defaults && defaults instanceof S.Pair) for (const _ of list(defaults, MAX_HOOKS)) { /* validate */ }
      }
    }
    const hooks = L.hookFns(name);
    if (hooks.length > MAX_HOOKS) throw new ToolDataError('hook count exceeded its limit');
    return hooks;
  }
  function* checked<T>(body: Gen<T>, check: () => void): Gen<T> {
    let done = false;
    try {
      check();
      let step = body.next();
      while (!step.done) {
        check();
        let value: SchemeValue, thrown: unknown, failed = false;
        try { value = yield step.value; }
        catch (e) { thrown = e; failed = true; }
        check();
        step = failed ? body.throw(thrown) : body.next(value);
      }
      done = true;
      check();
      return step.value;
    } finally { if (!done) body.return(undefined!); }
  }
  function policy(value: SchemeValue): Policy {
    const parts = [...list(value, 2)];
    const decision = text(parts[0]);
    if (decision === 'allow' && parts.length === 1) return { decision, reason: false };
    if ((decision === 'deny' || decision === 'ask') && parts.length === 2 && typeof parts[1] === 'string')
      return { decision, reason: reason(parts[1], decision === 'deny' ? 'Tool call denied by policy' : 'Tool review requested') };
    throw new ToolDataError('invalid tool approval decision');
  }
  function validArgs(args: Json, tool: Tool): JsonObject {
    if (!isJsonObject(args) || !tool.valid(args)) throw new Denied('Tool arguments did not match the advertised schema');
    return args;
  }
  function* preparePlan(tool: Tool, args: JsonObject, scope: SchemeValue, cancel: SchemeValue, check: () => void): Gen<BoundEffectPlan | undefined> {
    if (!tool.prepare) return undefined;
    check();
    if (typeof tool.prepare === 'function') {
      const plan = tool.prepare(args, scope, cancel);
      check();
      if (!plan) return undefined;
      if (typeof plan.check !== 'function' || plan.preview !== undefined && typeof plan.preview !== 'string') throw new ToolDataError('invalid effect plan');
      const recheck = plan.check.bind(plan);
      return { preview: plan.preview, *check() {
        const valid = recheck();
        if (valid !== undefined && valid !== true) throw new Denied('Tool target changed before execution');
      } };
    }
    if ('bound' in tool.prepare) return yield* checked(tool.prepare.bound(args, cancel), check);
    const value = yield* checked(server.Ed.asAgentG(apply(tool.prepare.scheme, [toolJsonScheme(S, args, true), scope, cancel])), check);
    if (value === false) return undefined;
    let preview: string | undefined, recheck: SchemeValue = value;
    if (value instanceof S.Pair) {
      const plan = fields(value, 2);
      preview = plan.get('preview'); recheck = plan.get('check');
      if (!plan.has('check') || plan.size > (plan.has('preview') ? 2 : 1) || preview !== undefined && typeof preview !== 'string')
        throw new ToolDataError('invalid effect plan');
    }
    const proc = S.proc(recheck, 'ai-tool effect recheck');
    return { preview, *check() { if (L.apply(proc, []) !== true) throw new Denied('Tool target changed before execution'); } };
  }
  function preview(tool: Tool, args: JsonObject, note: string | false, plan?: BoundEffectPlan) {
    if (plan?.preview !== undefined && plan.preview.length > MAX_PREVIEW) throw new Denied('Tool review exceeded its size limit');
    const shown = safeDisplay(`Tool: ${tool.name} [${tool.tier}]\nDescription: ${JSON.stringify(tool.description)}\n`
      + (note ? `Policy: ${JSON.stringify(note)}\n` : '')
      + (plan?.preview ? `\nEffect:\n${plan.preview}\n` : '')
      + `\nFinal arguments:\n${JSON.stringify(args, null, 2)}\n`);
    if (byteLength(shown) > MAX_PREVIEW) throw new Denied('Tool review exceeded its size limit');
    return shown;
  }
  const failed = (outcome: 'denied' | 'error', reason: string): Result => ({ outcome, reason, value: false, sources: false });
  function resultValue(id: string, name: string, result: Result, observer = false) {
    return alist([['id', id], ['name', name], ['outcome', intern(result.outcome)], ['value', toolJsonScheme(S, result.value)],
      ['reason', result.reason], ['sources', observer ? detached(result.sources) : result.sources]]);
  }
  function observerFailed() {
    try {
      server.log.warn('ai', { event: 'tool observer hook failed', hook: AFTER });
      const client = threads.current?.client;
      if (client?.kind === 'frame' && !client.closed) client.send({ t: 'msg', level: 'warn', text: `${AFTER} failed; the tool result was not changed` });
    } catch { /* A failed warning cannot change the completed tool result. */ }
  }

  function* dispatch(session: SchemeValue, available: SchemeValue, call: SchemeValue, resolver: SchemeValue,
      cancel: SchemeValue, authorized?: ToolDispatchContext): Gen<SchemeValue> {
    // authorized is a server-only route for reviewed procedure leaves, never a
    // parameter to the Scheme primitive. Ordinary calls are consumed by host.current.
    const context = authorized ?? host.current(session, call, cancel);
    const check = () => { try { context.check(); } catch (e) { throw new OwnershipLost(e); } };
    try {
      check();
      const { scope, version } = context;
      let callFields: ReturnType<typeof fields> | undefined, malformed = false;
      if (context.id === undefined || context.name === undefined || !Object.hasOwn(context, 'args')) {
        try { callFields = fields(call, 16); }
        catch (e) { if (control(e)) throw e; malformed = true; }
      }
      const callId = context.id ?? callFields?.get('id'), callName = context.name ?? callFields?.get('name');
      const id = typeof callId === 'string' ? callId : '', name = typeof callName === 'string' ? callName : '';
      let tool: Tool | undefined, args: JsonObject | undefined, plan: BoundEffectPlan | undefined;
      let denial: string | undefined, mode: 'policy' | 'live' = 'policy';
      let problem = 'Tool was not advertised at this version';
      try {
        const found = version === null ? undefined : tools.get(version);
        let matched = false;
        for (const candidate of list(available, MAX_TOOLS)) if (candidate === version) matched = true;
        if (!found || !matched || found.name !== name) throw new Denied(problem);
        tool = found;
        problem = 'Tool arguments did not match the advertised schema';
        if (malformed) throw new Denied(problem);
        args = validArgs(Object.hasOwn(context, 'args') ? copyJson(context.args) : toolSchemeJson(S, callFields?.get('arguments'), 'arguments'), tool);
        problem = 'Tool before-hook failed';
        for (const hook of hookFns(BEFORE)) {
          const changed = yield* checked(apply(L.toFn(hook), [tool.handle, toolJsonScheme(S, args, true), detached(scope)]), check);
          if (changed === false) continue;
          if (changed instanceof S.Pair && changed.car === intern('deny')) {
            const vote = policy(changed);
            throw new Denied(vote.reason || 'Tool call denied by before-hook');
          }
          try { args = validArgs(toolSchemeJson(S, changed, 'arguments'), tool); }
          catch (e) { if (control(e)) throw e; throw new Denied('Tool before-hook returned invalid arguments'); }
        }
        problem = 'Tool approval resolver failed';
        const vote = policy(yield* checked(apply(L.toFn(resolver), [tool.handle, toolJsonScheme(S, args, true), detached(scope)]), check));
        if (vote.decision === 'deny') throw new Denied(vote.reason || 'Tool call denied by policy');
        mode = vote.decision === 'ask' || tool.tier !== 'read' ? 'live' : 'policy';
        problem = 'Tool effect could not be prepared';
        plan = yield* preparePlan(tool, args, scope, cancel, check);
        if (mode === 'live') {
          problem = 'Tool review was not approved in the calling frame';
          const shown = preview(tool, args, vote.reason, plan);
          if ((yield* checked(context.approve(shown), check)) !== true) throw new Denied(problem);
        }
      } catch (e) {
        if (control(e)) throw e;
        denial = e instanceof Denied ? e.message : problem;
      }

      let result: Result | undefined;
      try {
        // Approval persists metadata only, never arguments, preview, result or
        // a free-text reason supplied by a hook, a resolver, or an exception.
        const decision = alist([['id', id], ['name', tool?.name ?? false], ['tier', tool ? intern(tool.tier) : false],
          ['decision', intern(denial === undefined ? 'allow' : 'deny')], ['mode', intern(mode)]]);
        yield* checked(context.recordApproval ? context.recordApproval(decision) : host.log(session, 'approval', decision), check);
      } catch (e) {
        if (control(e)) throw e;
        result = failed('error', 'Tool approval could not be recorded');
      }
      if (!result && denial !== undefined) result = failed('denied', denial);
      if (!result) {
        try { if (plan) yield* checked(plan.check(), check); else check(); }
        catch (e) { if (control(e)) throw e; result = failed('denied', 'Tool target changed before execution'); }
      }
      if (!result) {
        try {
          const value: SchemeValue = yield* checked(server.Ed.asAgentG(plan?.run ? plan.run() : apply(tool!.run, [toolJsonScheme(S, args!, true), scope, cancel])), check);
          const payload = results.get(value) ?? { value: toolSchemeJson(S, value), sources: false };
          result = { ...payload, outcome: 'ok', reason: false };
        } catch (e) {
          if (control(e)) throw e;
          server.log.warn('ai', { event: 'tool execution failed', tool: tool!.name });
          result = failed('error', 'Tool execution failed');
        }
      }
      let observers: SchemeValue[] = [];
      try { observers = hookFns(AFTER); }
      catch (e) { if (control(e)) throw e; observerFailed(); }
      for (const hook of observers) {
        try {
          yield* checked(apply(L.toFn(hook), [tool?.handle ?? false, args === undefined ? false : toolJsonScheme(S, args, true),
            resultValue(id, name, result, true), detached(scope)]), check);
        } catch (e) { if (control(e)) throw e; observerFailed(); }
      }
      return resultValue(id, name, result);
    } catch (e) { if (e instanceof OwnershipLost) throw e.cause; throw e; }
  }

  L.defvar(BEFORE, S.NIL, 'Guard (tool args scope). Return #f, replacement JSON arguments, or (deny reason).');
  L.defvar(AFTER, S.NIL, 'Observe (tool args result scope), including denials. Return values are ignored.');
  D('ai-tool', 'name description schema tier run &optional prepare',
    'Make a versioned AI tool. RUN receives (args scope cancel). PREPARE can return #f, a synchronous recheck thunk returning #t, or an alist of preview and check.',
    ([name, description, schema, tier, run, prepare]) => make(name, description, schema, tier, run, L.absent(prepare) ? undefined : { scheme: prepare }));
  D('ai-tool-spec', 'tool', 'Make a wire schema tied to this exact live AI tool version.', ([tool]) => spec(tool));
  D('ai-tool-name', 'tool', 'Return the name of TOOL.', ([tool]) => toolOf(tool).name);
  D('ai-tool-tier', 'tool', 'Return the effect tier of TOOL.', ([tool]) => intern(toolOf(tool).tier));
  D('ai-tool-version', 'tool', 'Return the reviewed version key of TOOL.', ([tool]) => toolOf(tool).key);
  D('ai-tool-result', 'value &optional sources', 'Wrap bounded JSON VALUE with opaque SOURCES for tool dispatch.',
    ([value, sources]) => wrapResult(value, sources));
  D('ai-dispatch!', 'session tools call resolver cancel', 'Validate, approve and run one authentic AI tool call in its owning job.',
    () => { throw error('ai-dispatch!: cannot wait here'); }, ([session, available, call, resolver, cancel]) => dispatch(session, available, call, resolver, cancel));

  return { make, spec, dispatch, specVersion: (value: SchemeValue) => specs.get(value)?.handle ?? null,
    wireSpec: (value: SchemeValue) => specs.get(value)?.wire ?? null, name: (value: SchemeValue) => toolOf(value).name,
    tier: (value: SchemeValue) => toolOf(value).tier, versionKey: (value: SchemeValue) => toolOf(value).key };
}
