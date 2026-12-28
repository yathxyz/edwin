// The second brain's settings and the reviewed memory tools, for edwind and standalone Edwin. The tools share
// input bounds and return only titles (never documents).
import type { ModelSignal } from './ai-models.mts';

const SEARCH_LIMIT = 5;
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

/* What is a word for a tag, in Scheme lists and on a command line too. */
const TAG = /^[^\s"(),:+.\-][^\s"(),:]{0,63}$/u;
export interface BrainConfig { url: string; credential: string; noteTags: string[] }
/* The `brain` of edit.json. Scheme can name the credentials in MODELS, so the key may not be one of those. */
export function brainConfig(raw: unknown, models: unknown): BrainConfig {
  if (!record(raw)) throw new Error('brain must be an object');
  const { url, credential, noteTags = [], ...rest } = raw;
  const [other] = Object.keys(rest);
  if (other !== undefined) throw new Error(`brain: unknown field ${JSON.stringify(other)}`);
  if (typeof url !== 'string' || !/^https?:\/\/[^\s/?#@]+(?:\/[^\s?#]*)?$/i.test(url)) throw new Error('brain.url must be an http or https URL without a query');
  if (typeof credential !== 'string' || !/^[a-z0-9-]{1,32}$/.test(credential)) throw new Error('brain.credential must be a credential name');
  if (record(models) && (record(models.credentials) && Object.hasOwn(models.credentials, credential)
      || Object.values(models).some(m => record(m) && m.credential === credential)))
    throw new Error(`brain.credential ${JSON.stringify(credential)} is also a models credential`);
  if (!Array.isArray(noteTags) || !noteTags.every(t => typeof t === 'string' && TAG.test(t))) throw new Error('brain.noteTags must be a list of tags such as ["prv"]');
  return { url, credential, noteTags };
}

function memoryQuery(args: Readonly<Record<string, unknown>>): string {
  if (!text(args.query, TITLE_LIMIT) || !args.query.trim()) throw new Error('Use a nonempty search of up to 200 characters');
  return args.query;
}

function memoryNote(args: Readonly<Record<string, unknown>>): { title: string; text: string } {
  if (!text(args.title, TITLE_LIMIT) || !args.title.trim() || !text(args.body, BODY_LIMIT))
    throw new Error('Use a note title of up to 200 characters and a body of up to 4096');
  return { title: args.title, text: args.body };
}

function memoryTitles(value: unknown): string {
  if (!record(value) || !Array.isArray(value.found)) throw new Error('second-brain search returned no list');
  return value.found.slice(0, SEARCH_LIMIT).flatMap(r => record(r) && typeof r.title === 'string' ? [r.title.slice(0, TITLE_LIMIT)] : [])
    .join('\n') || 'No matches.';
}

/* Who the key is, as the person is shown it and as it is compared before the request. The service leaves `sees`
   out when it is empty. Never display raw whoami JSON. */
function brainIdentity(value: unknown): string {
  const words = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 64 && v.every(tag => text(tag, 200));
  if (!record(value) || !record(value.key) || !text(value.key.name, 200) || !value.key.name
      || !record(value.hiding) || !words(Object.keys(value.hiding)) || !words(value.does_not_see))
    throw new Error('second-brain did not identify this key and what it sees');
  const { name, sees = [] } = value.key;
  if (!words(sees)) throw new Error('second-brain did not identify this key and what it sees');
  return JSON.stringify({ name, sees: [...sees].sort(), hiding: Object.keys(value.hiding).sort(), does_not_see: [...value.does_not_see].sort() });
}

export interface BrainMemoryTarget { recipient: string; credential: string; tags: string[] }
/* TARGET is the configuration now, compared before anything is sent. ASK makes one request there, a POST when it
   has a body, without following a redirect, and gives the JSON of a 2xx answer. */
export function brainMemoryPlan<T extends BrainMemoryTarget>(target: () => T,
    ask: (target: T, path: string, body: Record<string, unknown> | undefined, signal: BrainMemorySignal) => Promise<unknown>): BrainMemoryAdapter['plan'] {
  return async (op, args, signal) => {
    const to = target(), approved = JSON.stringify(to);
    const unchanged = () => { if (JSON.stringify(target()) !== approved) throw new Error('The approved second-brain recipient or configuration changed'); };
    const tags = [...new Set(['note', ...to.tags])];
    const note = op === 'add' ? { id: crypto.randomUUID(), body: { ...memoryNote(args), tags } } : undefined;
    const route = note ? '/v1/save' : '/v1/find';
    const path = note ? route : `${route}?words=${encodeURIComponent(memoryQuery(args))}&limit=${SEARCH_LIMIT}`;
    const who = async (signal: BrainMemorySignal) => brainIdentity(await ask(to, '/v1/whoami', undefined, signal));
    const identity = await who(signal);
    unchanged();
    return {
      preview: `Separate second-brain recipient: ${to.recipient}${route}\nsecond-brain identity: ${identity}\n`
        + (note ? `Save a note (tags: ${JSON.stringify(tags)}).\n` : 'Search memory (up to five titles).\n'),
      async check(signal) {
        unchanged();
        const now = await who(signal);
        unchanged();
        if (now !== identity) throw new Error('The approved second-brain identity changed');
      },
      async run(signal) {
        unchanged();
        const reply = await ask(to, path, note, signal);
        if (!note) return memoryTitles(reply);
        if (!record(reply) || reply.id !== note.id) throw new Error('second-brain did not confirm the note');
        return 'Memory note created.';
      },
    };
  };
}
