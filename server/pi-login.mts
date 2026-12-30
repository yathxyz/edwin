// Only the native, interactive login command starts this flow. OAuth tokens and
// the loopback callback stay in the SDK worker, outside Scheme and the editor.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import type { ProviderAuthInteraction } from '@earendil-works/pi-ai';
import { piCatalog } from './pi-catalog.mts';
import { readPiFile } from './pi-provider.mts';
import { usablePiEntry } from './ai-models.mts';

function snapshot(file: string) {
  try {
    const source = readPiFile(file);
    const entries = JSON.parse(source);
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new Error();
    return { source, entries };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { source: null, entries: {} };
    throw new Error('Cannot read private Pi auth.json');
  }
}

export async function loginPi(file: string, choice: string, interaction: ProviderAuthInteraction) {
  const [id, method] = choice.split(' / ');
  const type = method === 'OAuth' ? 'oauth' : 'api_key';
  if (!Object.hasOwn(piCatalog, id) || !(type === 'oauth' ? piCatalog[id].oauth : piCatalog[id].key))
    throw new Error('Unsupported Pi login');
  const { signal } = interaction;
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o022) throw new Error('Unsafe Pi directory');
  const before = snapshot(file);
  const credential = await builtinModels().login(id, type, interaction, { getDeviceId: randomUUID });
  if (id === 'azure' && credential.type === 'api_key') {
    const name = await interaction.prompt({ type: 'text', message: 'Azure OpenAI resource name' });
    if (!/^[a-z0-9-]+$/i.test(name)) throw new Error('Invalid resource name');
    credential.env = { AZURE_OPENAI_RESOURCE_NAME: name };
  }
  signal.throwIfAborted();
  if (!usablePiEntry(id, credential, piCatalog)) throw new Error('No current credential');
  const next = JSON.stringify({ ...before.entries, [id]: credential }, null, 2) + '\n';
  if (Buffer.byteLength(next) > 1024 * 1024) throw new Error('Pi store too large');
  const temp = path.join(dir, '.edwin-' + randomUUID());
  try {
    fs.writeFileSync(temp, next, { flag: 'wx', mode: 0o600, flush: true });
    if (snapshot(file).source !== before.source) throw new Error('Pi credentials changed during sign-in');
    if (before.source === null) fs.linkSync(temp, file);
    else fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}
