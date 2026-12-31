// Only the interactive login command starts this flow. Pi asks, signs in and stores the account; the tokens and the
// loopback callback stay in the SDK worker, outside Scheme and the editor.
import { randomUUID } from 'node:crypto';
import type { ProviderAuthInteraction } from '@earendil-works/pi-ai';
import { piCatalog } from './pi-catalog.mts';
import { piLoginChoices } from './ai-models.mts';
import { piModels, piStore } from './pi-store.mts';

export async function loginPi(file: string, choice: string, interaction: ProviderAuthInteraction) {
  if (!piLoginChoices(piCatalog).includes(choice)) throw new Error('Unsupported Pi login');
  const [id, name] = choice.split(' / '), store = piStore(file);
  await store.list(); // An unusable file is known before the sign-in, not after it.
  let resource = '';
  if (id === 'azure') { // Pi asks only for the key, and reads the address from the account's variables.
    resource = await interaction.prompt({ type: 'text', message: 'Azure OpenAI resource name' });
    if (!/^[a-z0-9-]+$/i.test(resource)) throw new Error('Invalid resource name');
  }
  await piModels(store).login(id, name === piCatalog[id].oauth ? 'oauth' : 'api_key', interaction, { getDeviceId: randomUUID });
  if (resource) await store.modify(id, async c => c?.type === 'api_key' ? { ...c, env: { ...c.env, AZURE_OPENAI_RESOURCE_NAME: resource } } : c);
}
