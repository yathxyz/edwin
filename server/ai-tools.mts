// The tools a model may ask for: one registry by name on the editor owner, and one call from question to result.
import { byteLength, control } from './ai-owner.mts';
import type { AiOwner } from './ai-owner.mts';
import { compileToolSchema, copyJson, isFieldType, isJsonObject, newJsonObject, ToolDataError, toolJsonScheme, toolSchemeJson } from './ai-tool-schema.mts';
import type { Json, JsonObject } from './ai-tool-schema.mts';
import type { EdBuffer, SchemeValue } from './main.mts';
import type { Backend, ToolSpec } from './models.mts';
import type { SchemeGen } from './threads.mts';

type Gen<T> = Generator<SchemeValue, T, SchemeValue>;
export type Define = (name: string, args: string, doc: string, fn: (argv: SchemeValue[]) => SchemeValue) => void;
type Tier = 'read' | 'write' | 'execute';
export type Answer = 'yes' | 'no' | 'all';
/* What one request lets its tools do. TOOLS are the names it offered; ALLOWED once the person said yes to all its calls. */
export type ToolRequest = {
  backend: Backend; tools: readonly string[]; buffers: ReadonlyMap<string, EdBuffer>; confirm: boolean | 'auto'; allowed: boolean;
  ask(call: { id: string; name: string }, preview: string): Gen<Answer>;
  warn(text: string): void;
};
/* What a call would do: a preview, a look at whether that still holds once it was read, and the act itself. */
export type ToolPlan = { preview?: string; check?(): Gen<void>; run(): SchemeGen };
export type ToolDefinition = { name: string; description: string; args: SchemeValue; tier: Tier;
  plan(args: JsonObject, request: ToolRequest): Gen<ToolPlan> };
type Tool = ToolDefinition & ReturnType<typeof compileToolSchema>;
export type ToolResult = { outcome: 'ok' | 'denied' | 'error'; text: string };

const PRE = 'ai-chat-pre-tool-call-functions', POST = 'ai-chat-post-tool-call-functions';
const NAME = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_PREVIEW = 16 * 1024, MAX_RESULT = 128 * 1024;
const safeDisplay = (text: string) => text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu,
  c => `\\u{${c.codePointAt(0)!.toString(16)}}`);
class Denied extends Error {}

export function installAiTools(server: AiOwner, D: Define) {
  const { L } = server, { S } = L;
  const intern = (name: string): SchemeValue => S.intern(name);
  const error = (message: string) => new S.SchemeError('user-error', message, []);
  const textName = (value: SchemeValue) => value instanceof S.Sym ? value.name : value;
  const tools = new Map<string, Tool>();

  /* '((path . string) (lines . integer)), each of them required, or a whole JSON Schema as an alist. */
  function readSchema(value: SchemeValue): Json {
    const rows: SchemeValue[] = S.isList(value) ? S.arr(value) : [];
    if (value !== S.NIL && !rows.every(row => row instanceof S.Pair && row.cdr instanceof S.Sym && isFieldType(row.cdr.name)
        && !(textName(row.car) === 'type' && row.cdr.name === 'object'))) return toolSchemeJson(S, value, 'schema');
    const properties = newJsonObject();
    for (const row of rows) properties[String(textName(row.car))] = { type: row.cdr.name };
    return copyJson({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
  }
  function make(tool: ToolDefinition) {
    if (!NAME.test(tool.name)) throw error('ai-make-tool: a tool name has 1 to 64 letters, digits, _ or -');
    try { tools.set(tool.name, { ...tool, ...compileToolSchema(readSchema(tool.args)) }); }
    catch (e) { throw e instanceof ToolDataError ? error(`ai-make-tool: ${e.message}`) : e; }
  }
  /* The tools called NAMES as the model is told of them. */
  function specs(names: string[]): ToolSpec[] {
    return [...new Set(names)].map(name => {
      const tool = tools.get(name);
      if (!tool) throw error(`There is no AI tool named ${name}; ai-make-tool makes one on the editor owner`);
      return { name, description: tool.description, inputSchema: tool.schema };
    });
  }

  function preview(tool: Tool, args: JsonObject, effect: string | undefined) {
    const shown = safeDisplay(`Tool: ${tool.name} [${tool.tier}]\n${tool.description}\n${effect ? `\n${effect}\n` : ''}`
      + `\nArguments:\n${JSON.stringify(args, null, 2)}\n`);
    if (byteLength(shown) > MAX_PREVIEW) throw new Denied('The call is too large to be read before it runs');
    return shown;
  }
  function* attempt(tool: Tool | undefined, call: { id: string; name: string; args: JsonObject }, request: ToolRequest): Gen<string> {
    if (!tool) throw new Denied(`There is no tool named ${call.name}`);
    const { name } = tool;
    const valid = (args: Json): JsonObject => {
      if (!isJsonObject(args) || !tool.valid(args)) throw new Denied('The arguments do not match the schema of the tool');
      return args;
    };
    call.args = valid(call.args);
    for (const hook of L.hookFns(PRE)) {
      const answer = yield* S.applyG(L.toFn(hook), [intern(name), toolJsonScheme(S, call.args, true), intern(tool.tier)]);
      if (answer === false || answer === S.UNSPEC) continue;
      if (answer instanceof S.Pair && answer.car === intern('deny'))
        throw new Denied(answer.cdr instanceof S.Pair && typeof answer.cdr.car === 'string' ? answer.cdr.car : `Denied by ${PRE}`);
      call.args = valid(toolSchemeJson(S, answer, 'arguments'));
    }
    const plan = yield* tool.plan(call.args, request);
    if (!request.allowed && (request.confirm === 'auto' ? tool.tier !== 'read' : request.confirm)) {
      const answer = yield* request.ask(call, preview(tool, call.args, plan.preview));
      if (answer === 'no') throw new Denied('The person declined this call');
      if (answer === 'all') request.allowed = true;
      if (plan.check) yield* plan.check();
    }
    const value = yield* server.Ed.asAgentG(plan.run());
    return typeof value === 'string' ? value : S.write(value);
  }
  /* Run CALL for REQUEST. Whatever goes wrong is a result the model reads; only the end of the request is thrown. */
  function* run(call: { id: string; name: string; args: JsonObject }, request: ToolRequest): Gen<ToolResult> {
    const tool = request.tools.includes(call.name) ? tools.get(call.name) : undefined;
    let outcome: ToolResult['outcome'] = 'ok', text: string;
    try { text = yield* attempt(tool, call, request); }
    catch (e) {
      if (control(S, e)) throw e;
      outcome = e instanceof Denied ? 'denied' : 'error';
      text = e instanceof Error && e.message || 'The tool failed';
    }
    for (const hook of L.hookFns(POST)) {
      try {
        const answer = yield* S.applyG(L.toFn(hook), [intern(call.name), toolJsonScheme(S, call.args, true), intern(outcome), text]);
        if (typeof answer === 'string') text = answer;
      } catch (e) {
        if (control(S, e)) throw e;
        request.warn(`${POST} failed: ${e instanceof Error ? e.message : e}`);
      }
    }
    return { outcome, text: text.length > MAX_RESULT ? text.slice(0, MAX_RESULT) + '\n[cut]' : text };
  }

  L.defvar(PRE, S.NIL, 'Procedures (name arguments tier), run on the editor owner before a tool. #f lets the call be, an alist replaces its arguments and (deny "reason") refuses it.');
  L.defvar(POST, S.NIL, 'Procedures (name arguments outcome text), run on the editor owner after a tool, also a denied one. A string replaces what the model reads.');
  D('ai-make-tool', 'name :description text :args args :tier tier :run procedure',
    'Make the AI tool NAME, or replace it. ARGS is an alist of argument and type, as ((path . string)), or a JSON Schema as an alist. TIER is read, write or execute. RUN gets the arguments in that order, #f for one the model left out, and gives a string or other data. It runs on the editor owner; requests name the tools they offer.',
    ([symbol, ...rest]) => {
      const given = new Map<string, SchemeValue>();
      for (let i = 0; i < rest.length; i += 2) {
        const key = S.isKeyword(rest[i]) ? rest[i].name : '';
        if (![':description', ':args', ':tier', ':run'].includes(key) || i + 1 >= rest.length) throw error('ai-make-tool takes :description, :args, :tier and :run, each with a value');
        given.set(key, rest[i + 1]);
      }
      const tier = textName(given.get(':tier') ?? 'execute');
      if (tier !== 'read' && tier !== 'write' && tier !== 'execute') throw error('ai-make-tool: :tier is read, write or execute');
      const proc = S.proc(given.get(':run'), 'ai-make-tool :run'), name = String(textName(symbol));
      make({ name, description: S.str(given.get(':description') ?? '', 'ai-make-tool :description'), args: given.get(':args') ?? S.NIL, tier,
        *plan(args) {
          const wanted = Object.keys(tools.get(name)!.schema.properties ?? {});
          return { run: () => S.applyG(proc, wanted.map(key => Object.hasOwn(args, key) ? toolJsonScheme(S, args[key]) : false)) };
        } });
      return intern(name);
    });
  return { make, specs, run };
}
