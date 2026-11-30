// A bounded, offline JSON Schema vocabulary for tool inputs. Unsupported keywords
// fail at registration; in particular there is no reference, format or regex evaluator.
import type { Lisp, SchemeValue } from './main.mts';
import { byteLength } from './ai-owner.mts';

export type Json = null | boolean | number | string | JsonObject | readonly Json[];
export type JsonObject = { readonly [key: string]: Json };

const MAX_DEPTH = 24, MAX_NODES = 4096, MAX_BYTES = 128 * 1024, MAX_STEPS = 32 * 1024;
const types = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);
const has = (value: JsonObject, key: string) => Object.hasOwn(value, key);
export const isJsonArray = (value: Json): value is readonly Json[] => Array.isArray(value);
export const isJsonObject = (value: Json): value is JsonObject => value !== null && typeof value === 'object' && !isJsonArray(value);
export const isFieldType = (value: string): boolean => types.has(value);

export class ToolDataError extends Error {}
const invalidJson = () => new ToolDataError('expected bounded JSON data');
const tooLarge = () => new ToolDataError('JSON data exceeded its size or complexity limit');

export class JsonBudget {
  private nodes = 0;
  private bytes = 0;
  visit(depth: number) {
    if (depth > MAX_DEPTH || ++this.nodes > MAX_NODES) throw tooLarge();
    this.add(4); // array/object syntax and separators
  }
  width(size: number) {
    if (size > MAX_NODES - this.nodes) throw tooLarge();
  }
  private add(bytes: number) {
    if ((this.bytes += bytes) > MAX_BYTES) throw tooLarge();
  }
  text(value: string) {
    if (value.length > MAX_BYTES - this.bytes) throw tooLarge();
    this.add(byteLength(JSON.stringify(value)));
    return value;
  }
  atom(value: unknown) {
    if (value === null || typeof value === 'boolean') return value;
    if (typeof value === 'string') return this.text(value);
    if (typeof value === 'number' && Number.isFinite(value)) {
      this.add(String(value).length);
      return value;
    }
    throw invalidJson();
  }
}

export const newJsonObject = (): Record<string, Json> => Object.create(null);

// Copy before passing immutable values between approval and an effect. Accessors,
// sparse arrays and host objects are not wire JSON, and must not be evaluated.
export function copyJson(raw: unknown): Json {
  const budget = new JsonBudget();
  function visit(value: unknown, depth: number): Json {
    budget.visit(depth);
    if (!value || typeof value !== 'object') return budget.atom(value);
    if (Array.isArray(value)) {
      budget.width(value.length);
      const out: Json[] = [];
      for (let i = 0; i < value.length; i++) {
        const item = Object.getOwnPropertyDescriptor(value, i);
        if (!item || !('value' in item)) throw invalidJson();
        out.push(visit(item.value, depth + 1));
      }
      return Object.freeze(out);
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) throw invalidJson();
    const keys = Object.keys(value);
    budget.width(keys.length);
    const out = newJsonObject();
    for (const key of keys) {
      const item = Object.getOwnPropertyDescriptor(value, key);
      if (!item || !('value' in item)) throw invalidJson();
      out[budget.text(key)] = visit(item.value, depth + 1);
    }
    return Object.freeze(out);
  }
  return visit(raw, 0);
}

export function canonicalJson(value: Json): string {
  if (isJsonArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isJsonObject(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}

type Run = { steps: number; texts: Map<Json, string> };
type Test = (value: Json, run: Run) => boolean;
const accept: Test = () => true, reject: Test = () => false;
const cost = (run: Run, count = 1) => {
  if ((run.steps += count) > MAX_STEPS) throw tooLarge();
};
function comparable(value: Json, run: Run) {
  let text = run.texts.get(value);
  if (text === undefined) { text = canonicalJson(value); run.texts.set(value, text); }
  return text;
}
const isType = (value: Json, type: string) => {
  switch (type) {
    case 'object': return isJsonObject(value);
    case 'array': return isJsonArray(value);
    case 'null': return value === null;
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    default: return typeof value === type;
  }
};

const invalid = (key: string) => new ToolDataError(`invalid JSON Schema ${key}`);
const object = (value: Json, key: string): JsonObject => {
  if (!isJsonObject(value)) throw invalid(key);
  return value;
};
const number = (value: Json, key: string): number => {
  if (typeof value !== 'number') throw invalid(key);
  return value;
};
const count = (value: Json, key: string): number => {
  const n = number(value, key);
  if (!Number.isSafeInteger(n) || n < 0) throw invalid(key);
  return n;
};
function stringList(value: Json, key: string, allowEmpty: boolean): Set<string> {
  if (!isJsonArray(value) || !allowEmpty && !value.length) throw invalid(key);
  const out = new Set<string>();
  for (const item of value) {
    if (typeof item !== 'string' || out.has(item)) throw invalid(key);
    out.add(item);
  }
  return out;
}

const branchKeys = new Set(['allOf', 'anyOf', 'oneOf', 'prefixItems']);
const lowerKeys = new Set(['minLength', 'minItems', 'minProperties']);
const upperKeys = new Set(['maxLength', 'maxItems', 'maxProperties']);
function lengthTest(key: string, value: Json): Test {
  const limit = count(value, key);
  const compare = lowerKeys.has(key) ? (n: number) => n >= limit : (n: number) => n <= limit;
  if (key.endsWith('Length')) return (value, run) => {
    if (typeof value !== 'string') return true;
    let chars = 0;
    for (const _ of value) chars++;
    cost(run, 1 + (chars >> 7));
    return compare(chars);
  };
  if (key.endsWith('Items')) return value => !isJsonArray(value) || compare(value.length);
  return (value, run) => {
    if (!isJsonObject(value)) return true;
    const n = Object.keys(value).length;
    cost(run, n);
    return compare(n);
  };
}

function compile(raw: Json): Test {
  if (raw === true) return accept;
  if (raw === false) return reject;
  const src = object(raw, 'definition');
  const checks: Test[] = [];
  let properties: Map<string, Test> | undefined, additional: Test | undefined;
  let prefix: Test[] | undefined, items: Test | undefined;
  for (const [key, value] of Object.entries(src)) {
    if (lowerKeys.has(key) || upperKeys.has(key)) { checks.push(lengthTest(key, value)); continue; }
    if (branchKeys.has(key)) {
      if (!isJsonArray(value) || !value.length) throw invalid(key);
      const tests = value.map(compile);
      if (key === 'prefixItems') prefix = tests;
      else if (key === 'allOf') checks.push((v, r) => tests.every(test => test(v, r)));
      else if (key === 'anyOf') checks.push((v, r) => tests.some(test => test(v, r)));
      else checks.push((v, r) => {
        let matched = false;
        for (const test of tests) if (test(v, r)) { if (matched) return false; matched = true; }
        return matched;
      });
      continue;
    }
    switch (key) {
      case '$schema':
        if (value !== 'https://json-schema.org/draft/2020-12/schema') throw invalid(key);
        break;
      case 'title': case 'description': case '$comment':
        if (typeof value !== 'string') throw invalid(key);
        break;
      case 'deprecated': case 'readOnly': case 'writeOnly':
        if (typeof value !== 'boolean') throw invalid(key);
        break;
      case 'default': break;
      case 'examples': if (!isJsonArray(value)) throw invalid(key); break;
      case 'type': {
        const allowed = typeof value === 'string' ? [value] : [...stringList(value, key, false)];
        for (const t of allowed) if (!isFieldType(t)) throw invalid(key);
        checks.push(v => allowed.some(t => isType(v, t)));
        break;
      }
      case 'enum': {
        if (!isJsonArray(value) || !value.length) throw invalid(key);
        const allowed = new Set(value.map(canonicalJson));
        if (allowed.size !== value.length) throw invalid(key);
        checks.push((v, r) => allowed.has(comparable(v, r)));
        break;
      }
      case 'const': {
        const text = canonicalJson(value);
        checks.push((v, r) => comparable(v, r) === text);
        break;
      }
      case 'not': {
        const test = compile(value);
        checks.push((v, r) => !test(v, r));
        break;
      }
      case 'properties': properties = new Map(Object.entries(object(value, key)).map(([k, v]) => [k, compile(v)])); break;
      case 'additionalProperties': additional = compile(value); break;
      case 'required': {
        const keys = stringList(value, key, true);
        checks.push((v, r) => {
          if (!isJsonObject(v)) return true;
          cost(r, keys.size);
          for (const k of keys) if (!has(v, k)) return false;
          return true;
        });
        break;
      }
      case 'items': items = compile(value); break;
      case 'uniqueItems': {
        if (typeof value !== 'boolean') throw invalid(key);
        if (value) checks.push((v, r) => {
          if (!isJsonArray(v)) return true;
          cost(r, v.length);
          const seen = new Set<string>();
          for (const item of v) {
            const text = comparable(item, r);
            if (seen.has(text)) return false;
            seen.add(text);
          }
          return true;
        });
        break;
      }
      case 'minimum': case 'maximum': case 'exclusiveMinimum': case 'exclusiveMaximum': {
        const n = number(value, key);
        const cmp = key === 'minimum' ? (v: number) => v >= n : key === 'maximum' ? (v: number) => v <= n
          : key === 'exclusiveMinimum' ? (v: number) => v > n : (v: number) => v < n;
        checks.push(v => typeof v !== 'number' || cmp(v));
        break;
      }
      default: throw new ToolDataError(`unsupported JSON Schema keyword: ${key.slice(0, 64)}`);
    }
  }
  if (properties || additional) checks.push((v, r) => {
    if (!isJsonObject(v)) return true;
    for (const key of Object.keys(v)) {
      cost(r);
      const check = properties?.get(key) ?? additional;
      if (check && !check(v[key], r)) return false;
    }
    return true;
  });
  if (prefix || items) checks.push((v, r) => {
    if (!isJsonArray(v)) return true;
    for (let index = 0, length = items ? v.length : Math.min(prefix!.length, v.length); index < length; index++) {
      cost(r);
      if (!(prefix?.[index] ?? items!)(v[index], r)) return false;
    }
    return true;
  });
  return (v, run) => { cost(run, 1 + checks.length); return checks.every(check => check(v, run)); };
}

export function compileToolSchema(schema: Json): { schema: JsonObject; valid(args: JsonObject): boolean } {
  const root = object(schema, 'tool schema');
  if (root.type !== 'object') throw invalid('tool schema: root type must be object');
  const test = compile(root);
  return { schema: root, valid: args => test(args, { steps: 0, texts: new Map() }) };
}

// Ordinary Scheme alists and lists are JSON objects and arrays. The two
// sentinels keep the otherwise ambiguous JSON atoms readable in a session log.
export function toolSchemeJson(S: Lisp['S'], raw: SchemeValue, mode: 'value' | 'arguments' | 'schema' = 'value'): Json {
  const budget = new JsonBudget();
  const schema = mode === 'schema';
  const nullValue = S.intern('ai-json-null'), emptyObject = S.intern('ai-json-empty-object');
  function key(value: SchemeValue): string {
    if (value instanceof S.Sym) return budget.text(value.name);
    if (typeof value === 'string') return budget.text(value);
    throw invalidJson();
  }
  type Meaning = 'schema' | 'properties' | 'branches' | 'data';
  function child(v: SchemeValue, field: string, depth: number, meaning: Meaning): Json {
    if (meaning === 'properties') return visit(v, depth, 'schema');
    if (meaning !== 'schema') return visit(v, depth);
    if (field === 'properties') return visit(v, depth, 'properties');
    if (field === 'items' || field === 'not' || field === 'additionalProperties') return visit(v, depth, 'schema');
    if (branchKeys.has(field)) return visit(v, depth, 'branches');
    return visit(v, depth);
  }
  function visit(value: SchemeValue, depth: number, meaning: Meaning = 'data'): Json {
    budget.visit(depth);
    if (value === nullValue) return null;
    if (value === emptyObject) return Object.freeze(newJsonObject());
    if (Array.isArray(value)) {
      budget.width(value.length);
      const items: Json[] = [];
      for (let i = 0; i < value.length; i++) {
        const entry = Object.getOwnPropertyDescriptor(value, i);
        if (!entry || !('value' in entry)) throw invalidJson();
        items.push(visit(entry.value, depth + 1, meaning === 'branches' ? 'schema' : 'data'));
      }
      return Object.freeze(items);
    }
    if (value instanceof Map) {
      budget.width(value.size);
      const out = newJsonObject();
      for (const [k, v] of value) {
        const field = key(k);
        if (has(out, field)) throw invalidJson();
        out[field] = child(v, field, depth + 1, meaning);
      }
      return Object.freeze(out);
    }
    if (value instanceof S.Pair || value === S.NIL) {
      const items: SchemeValue[] = [];
      let alist = value !== S.NIL;
      for (let p = value; p !== S.NIL; p = p.cdr) {
        budget.width(items.length + 1);
        if (!(p instanceof S.Pair)) throw invalidJson();
        items.push(p.car);
        if (alist && (!(p.car instanceof S.Pair) || !(p.car.car instanceof S.Sym || typeof p.car.car === 'string'))) alist = false;
      }
      if (!alist) {
        if (!items.length && (depth === 0 && mode === 'arguments' || meaning === 'properties'))
          return Object.freeze(newJsonObject());
        return Object.freeze(items.map(item => visit(item, depth + 1, meaning === 'branches' ? 'schema' : 'data')));
      }
      const out = newJsonObject();
      for (const item of items) {
        const field = key(item.car);
        if (has(out, field)) throw invalidJson();
        out[field] = child(item.cdr, field, depth + 1, meaning);
      }
      return Object.freeze(out);
    }
    if (schema && value instanceof S.Sym) return budget.text(value.name);
    if (typeof value === 'bigint' && Number.isSafeInteger(Number(value))) return budget.atom(Number(value));
    return budget.atom(value);
  }
  const result = visit(raw, 0, schema ? 'schema' : 'data');
  if (mode === 'arguments' && !isJsonObject(result)) throw invalidJson();
  return result;
}

export function toolJsonScheme(S: Lisp['S'], value: Json, argumentsRoot = false): SchemeValue {
  function visit(item: Json, root = false): SchemeValue {
    if (item === null) return S.intern('ai-json-null');
    if (isJsonArray(item)) {
      const items = item.map(value => visit(value));
      // A list of rows beginning with strings or the JSON sentinels would
      // otherwise be decoded as an alist. Use a vector only in that case.
      return items.length && items.every(v => v instanceof S.Pair && (v.car instanceof S.Sym || typeof v.car === 'string'))
        ? items : S.listOf(items);
    }
    if (isJsonObject(item)) {
      const entries = Object.entries(item);
      if (!entries.length && !root) return S.intern('ai-json-empty-object');
      return S.listOf(entries.map(([key, value]) => S.cons(S.intern(key), visit(value))));
    }
    return item;
  }
  return visit(value, argumentsRoot);
}
