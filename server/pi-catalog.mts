// The same SDK supplies this table to edwind at startup and to V8 at build time.
// The table contains public metadata only. Never resolve an account to build it.
import { builtinProviders } from '@earendil-works/pi-ai/providers/all';
import type { ProviderAuth } from '@earendil-works/pi-ai';
import type { PiCatalog } from './ai-models.mts';

export const piCatalog: PiCatalog = {};
/** The variables that Pi looks at first when a provider has no stored account. */
async function variables(auth: ProviderAuth): Promise<string[]> {
  const names: string[] = [];
  const ctx = { fileExists: async () => false, async env(name: string) { names.push(name); return undefined; } };
  await auth.apiKey?.resolve({ ctx, signal: new AbortController().signal }).catch(() => {});
  return [...new Set(names)];
}
for (const provider of builtinProviders()) {
  const { id, auth } = provider;
  const models = provider.getModels();
  if (!models.length) continue; // Classifier-only providers cannot answer a chat.
  const groups = new Map<string, string[]>();
  for (const model of models) {
    const endpoint = model.baseUrl ? new URL(model.baseUrl).origin : '';
    if (!groups.has(endpoint)) groups.set(endpoint, []);
    groups.get(endpoint)!.push(model.id);
  }
  piCatalog[id] = {
    name: id === 'openai-codex' ? 'ChatGPT' : provider.name,
    oauth: id !== 'anthropic' && auth.oauth?.name || null, key: auth.apiKey?.name || null, env: await variables(auth),
    groups: Array.from(groups, ([endpoint, names]) => {
      // Preserve familiar defaults when present, without limiting the picker.
      const preferred = id === 'anthropic' ? 'claude-sonnet-5-5' : 'gpt-6.1-sol';
      if (names.includes(preferred)) names.unshift(...names.splice(names.indexOf(preferred), 1));
      return { endpoint, models: names };
    }),
  };
}
