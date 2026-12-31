// Pi's accounts, where Pi keeps them: auth.json as pi-ai's CredentialStore. Pi signs in, refreshes and decides what an
// account can do; this file only reads and writes the file, under the lock directory that the pi command also takes
// (proper-lockfile: mkdir auth.json.lock, kept alive by its mtime, abandoned after 30 s without one).
import fs from 'node:fs';
import path from 'node:path';
import { randomInt, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { defaultProviderAuthContext } from '@earendil-works/pi-ai';
import type { AuthContext, Credential, CredentialStore } from '@earendil-works/pi-ai';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';

const LOCK_STALE_MS = 30_000, LOCK_ALIVE_MS = 3000, LOCK_SETTLE_MS = 1000, MAX_BYTES = 1024 * 1024;
type Entries = Record<string, Credential>;

/** Its message is written here, names no secret, and may be shown. */
export class PiStoreError extends Error {}

function readEntries(file: string): Entries {
  let fd: number;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw new PiStoreError('Pi auth.json cannot be opened');
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.mode & 0o077 || stat.size > MAX_BYTES)
      throw new PiStoreError('Pi auth.json must be a regular file that only you can read (chmod 600)');
    const entries: unknown = JSON.parse(fs.readFileSync(fd, 'utf8').replace(/^\ufeff/, ''));
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new PiStoreError('Pi auth.json holds no accounts object');
    return entries as Entries;
  } finally { fs.closeSync(fd); }
}
function writeEntries(file: string, entries: Entries) {
  const text = JSON.stringify(entries, null, 2) + '\n', temp = path.join(path.dirname(file), '.edwin-' + randomUUID());
  if (Buffer.byteLength(text) > MAX_BYTES) throw new PiStoreError('Pi auth.json would become too large');
  try {
    fs.writeFileSync(temp, text, { flag: 'wx', mode: 0o600, flush: true });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}

/** Runs FN with the lock. It gets a test of whether this is still the holder: after 30 s asleep another program may be. */
async function locked<T>(file: string, signal: AbortSignal | undefined, fn: (owned: () => boolean) => Promise<T>): Promise<T> {
  const dir = path.dirname(file), lock = file + '.lock', deadline = Date.now() + LOCK_STALE_MS;
  const make = (name: string, options?: fs.MakeDirectoryOptions) => {
    try { fs.mkdirSync(name, options); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw e;
      throw new PiStoreError('The directory of Pi auth.json cannot be written');
    }
  };
  make(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o022) throw new PiStoreError('The directory of Pi auth.json must be yours alone to write');
  // The holder knows its lock by the time it gave it, which is a little in the past: a new directory never has it.
  let mine = 0;
  const mark = (set: (seconds: number) => void) => { mine = Date.now() - randomInt(1, 1000); set(mine / 1000); };
  const renew = () => mark(time => fs.utimesSync(lock, time, time));
  const owned = () => fs.statSync(lock, { throwIfNoEntry: false })?.mtime.getTime() === mine;
  /* Marks an abandoned lock through its descriptor, since another program's new lock may have the name by now. */
  const claim = () => {
    let fd: number;
    try { fd = fs.openSync(lock, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY); } catch { return false; }
    try {
      if (fs.fstatSync(fd).mtimeMs >= Date.now() - LOCK_STALE_MS) return false;
      mark(time => fs.futimesSync(fd, time, time));
      return true;
    } finally { fs.closeSync(fd); }
  };
  for (let wait = 10; ; wait = Math.min(wait * 2, 1000)) {
    signal?.throwIfAborted();
    try { make(lock); renew(); break; }
    catch (e) { if (e instanceof PiStoreError) throw e; }
    if (claim()) {
      // Another program that found it abandoned too may still mark it, or remove it as the pi command does.
      await sleep(LOCK_SETTLE_MS);
      if (owned()) break;
    } else if (Date.now() > deadline) throw new PiStoreError('Pi auth.json stays locked by another program');
    else await sleep(wait, undefined, { signal });
  }
  const alive = setInterval(() => { if (owned()) renew(); }, LOCK_ALIVE_MS);
  try { return await fn(owned); }
  finally {
    clearInterval(alive);
    if (owned()) fs.rmdirSync(lock);
  }
}

// His rule: a Claude subscription is never used here, wherever its token is kept.
const claudeToken = (value: string | undefined) => !!value?.includes('sk-ant-oat');
const claudePlan = (id: string, c: Credential) => id === 'anthropic'
  && (c.type === 'oauth' || claudeToken(c.key) || Object.values(c.env ?? {}).some(claudeToken));
const surroundings = defaultProviderAuthContext();
const authContext: AuthContext = {
  fileExists: file => surroundings.fileExists(file),
  async env(name) {
    const value = await surroundings.env(name);
    return name === 'ANTHROPIC_OAUTH_TOKEN' || claudeToken(value) ? undefined : value;
  },
};

/** A key as the pi command reads it: $NAME and ${NAME} are variables, $$ and $! are the characters. */
function keyValue(key: string, env: Record<string, string> = {}): string | undefined {
  if (key.trimStart().startsWith('!')) throw new PiStoreError('The key in Pi auth.json is a shell command, which Edwin does not run');
  let missing = false;
  const value = key.replace(/\$(?:([$!])|\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g, (_, char?: string, braced?: string, name?: string) => {
    if (char) return char;
    const found = env[(braced ?? name)!] || process.env[(braced ?? name)!];
    missing ||= !found;
    return found ?? '';
  });
  return missing ? undefined : value;
}

export function piStore(file: string): CredentialStore {
  // The pi command writes in place, so a reader without the lock can meet half a file.
  async function entries(signal?: AbortSignal): Promise<Entries> {
    for (let left = 5; ; left--) {
      try { return readEntries(file); }
      catch (e) {
        if (!(e instanceof SyntaxError)) throw e;
        if (!left) throw new PiStoreError('Pi auth.json is not valid JSON');
      }
      await sleep(50, undefined, { signal });
    }
  }
  /* Stores NEXT for the account ID, which was WAS before it was renewed. If the lock was lost meanwhile, another program
     may have changed the account; then that stays. A renewed token is not thrown away: the one before it is spent. */
  async function store(id: string, was: string | undefined, next: Credential, owned: () => boolean): Promise<Credential | undefined> {
    const latest = await entries();
    if (!owned()) return locked(file, undefined, again => store(id, was, next, again));
    if (JSON.stringify(latest[id]) !== was) return latest[id];
    writeEntries(file, { ...latest, [id]: next });
    return next;
  }
  return {
    async read(id, options) {
      const c = (await entries(options?.signal))[id];
      if (!c) return undefined;
      const known = c.type === 'api_key' && c.key !== undefined ? { ...c, key: keyValue(c.key, c.env) } : c;
      return claudePlan(id, known) ? undefined : known;
    },
    async list(options) {
      return Object.entries(await entries(options?.signal)).map(([providerId, { type }]) => ({ providerId, type }));
    },
    modify: (id, fn, options) => locked(file, options?.signal, async owned => {
      const current = (await entries())[id], was = JSON.stringify(current), next = await fn(current);
      if (!next) return current;
      if (claudePlan(id, next)) throw new PiStoreError('Edwin does not use a Claude subscription. Use an Anthropic API key');
      return store(id, was, next, owned);
    }),
    delete: (id, options) => locked(file, options?.signal, async owned => {
      const { [id]: _, ...rest } = await entries();
      if (!owned()) throw new PiStoreError('Another program took over Pi auth.json');
      writeEntries(file, rest);
    }),
  };
}

export const piModels = (credentials?: CredentialStore) => builtinModels({ credentials, authContext });

/** The providers that Pi can use with what is around this process (variables, cloud files) and no stored account. */
export async function ambientAccounts(): Promise<string[]> {
  const models = piModels(), found = await Promise.all(models.getProviders().map(({ id }) => models.checkAuth(id).then(a => a && id, () => undefined)));
  return found.filter(id => id !== undefined);
}
