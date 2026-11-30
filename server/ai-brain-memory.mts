// The reviewed tools share input bounds and return only titles (never snippets or node bodies).
import type { ModelSignal, ModelsPlatform } from './ai-models.mts';

export const MEMORY_SEARCH_LIMIT = 5;
export const MEMORY_CREATED = 'Memory note created.';
const TITLE_LIMIT = 200, BODY_LIMIT = 4096;

export type BrainMemoryOperation = 'search' | 'add';
export type BrainMemorySignal = ModelSignal;
export interface BrainMemoryPlan {
  preview: string;
  check(signal: BrainMemorySignal): void | Promise<void>;
  run(signal: BrainMemorySignal): Promise<string>;
}
export interface BrainMemoryAdapter {
  plan(operation: BrainMemoryOperation, args: Readonly<Record<string, unknown>>, signal: BrainMemorySignal): BrainMemoryPlan | Promise<BrainMemoryPlan>;
  cancellation(): { signal: BrainMemorySignal; abort(): void };
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, limit: number): value is string => typeof value === 'string' && value.length <= limit;

export function memoryQuery(args: Readonly<Record<string, unknown>>): string {
  if (!text(args.query, TITLE_LIMIT) || !args.query.trim()) throw new Error('Use a nonempty search of up to 200 characters');
  return args.query;
}

export function memoryNote(args: Readonly<Record<string, unknown>>): { title: string; body: string } {
  if (!text(args.title, TITLE_LIMIT) || !args.title.trim() || !text(args.body, BODY_LIMIT))
    throw new Error('Use a note title of up to 200 characters and a body of up to 4096');
  return { title: args.title, body: args.body };
}

export function memoryTitles(value: unknown): string {
  if (!record(value) || !Array.isArray(value.results)) throw new Error('Brain search returned no results list');
  return value.results.slice(0, MEMORY_SEARCH_LIMIT).flatMap(r => record(r) && typeof r.title === 'string' ? [r.title.slice(0, TITLE_LIMIT)] : [])
    .join('\n') || 'No matches.';
}

export interface BrainHttpTarget {
  recipient: string;
  credential: string;
  token: string;
  tags: string[];
  timeout: number;
  fixedLoopback: boolean;
}

function brainIdentity(value: unknown) {
  if (!record(value) || !text(value.actor, 200) || !value.actor || !text(value.trust, 80) || !value.trust
      || !text(value.token, 200) || !value.token || !(value.actor_name === null || text(value.actor_name, 200))
      || !Array.isArray(value.clearance) || value.clearance.length > 64 || !value.clearance.every(tag => text(tag, 200)))
    throw new Error('Brain did not identify its actor and clearance');
  // `token` here is Brain's public label, not a credential. Never display or return raw whoami JSON.
  return { actor: value.actor, name: value.actor_name, trust: value.trust, label: value.token, clearance: [...value.clearance].sort() };
}

// The open adapter makes one bounded hop and never follows a redirect.
export function installBrainHttpMemory(config: (op: BrainMemoryOperation) => BrainHttpTarget,
    open: ModelsPlatform['open']): BrainMemoryAdapter['plan'] {
  return async (op, args, signal) => {
    const target = config(op), tags = JSON.stringify(target.tags);
    const unchanged = () => {
      const current = config(op);
      if (current.recipient !== target.recipient || current.fixedLoopback !== target.fixedLoopback
          || current.credential !== target.credential || current.token !== target.token
          || current.timeout !== target.timeout || JSON.stringify(current.tags) !== tags)
        throw new Error('The approved Brain recipient or configuration changed');
    };
    const note = op === 'add' ? { kind: 'note', tags: target.tags, ...memoryNote(args) } : null;
    const route = note ? '/v1/nodes' : '/v1/search';
    const search = note ? '' : `?q=${encodeURIComponent(memoryQuery(args))}&limit=${MEMORY_SEARCH_LIMIT}`;
    const auth = { authorization: `Bearer ${target.token}` };
    const write = { ...auth, 'content-type': 'application/json', 'x-brain-session': 'edwin' };
    async function request(path: string, signal: BrainMemorySignal, maxBytes: number, body?: string): Promise<unknown> {
      const response = await open({ url: target.recipient + path, method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? auth : write, body: body ?? '', deadline: Date.now() + target.timeout,
        maxBytes, fixedLoopback: target.fixedLoopback, signal });
      try {
        if (response.status < 200 || response.status >= 300) throw new Error('Brain did not complete the request');
        let json = '', chunk: string | null;
        while ((chunk = await response.next()) !== null) json += chunk;
        return JSON.parse(json);
      } finally { response.cancel(); }
    }
    const who = async (signal: BrainMemorySignal) => JSON.stringify(brainIdentity(await request('/v1/whoami', signal, 16 * 1024)));
    const identity = await who(signal);
    unchanged();
    return {
      preview: `Separate Brain recipient: ${target.recipient}${route}\nBrain identity: ${identity}\n`
        + (note ? `Create a held memory note (tags: ${tags}).\n` : 'Search memory (up to five titles).\n'),
      async check(signal) {
        unchanged();
        const now = await who(signal);
        unchanged();
        if (now !== identity) throw new Error('The approved Brain identity changed');
      },
      async run(signal) {
        unchanged();
        const reply = await request(route + search, signal, 128 * 1024, note ? JSON.stringify(note) : undefined);
        if (!note) return memoryTitles(reply);
        if (!record(reply)) throw new Error('Brain did not return a created note');
        return MEMORY_CREATED;
      },
    };
  };
}
