/* AI interfaces shared by the classic editor scripts and module adapters. */
interface EdAIBackend<A extends string = string, C = unknown> {
  readonly name: string;
  readonly adapter: A;
  readonly endpoint: string;
  readonly model: string | false;
  readonly credential: C;
  readonly fileRules: unknown;
  readonly models: readonly string[];
  readonly tiers: Readonly<Record<string, string>>;
  __print(): string;
}

type EdAIHttpAdapter = 'openai-chat' | 'anthropic';
type EdAIDaemonAdapter = EdAIHttpAdapter | 'llama-infill';
interface EdAIBackendHost {
  credential(value: unknown): unknown;
  bind(backend: EdAIBackend): void;
}
interface EdAIBackendRegistry {
  readonly entries: ReadonlyMap<string, EdAIBackend>;
  readonly httpDefaults: Readonly<Record<EdAIHttpAdapter, { base: string; path: string }>>;
  endpointFor(adapter: EdAIHttpAdapter, base?: string): string;
  create<A extends string, C>(name: string, adapter: A, endpoint: string, model: string | false, credential: C,
    fileRules: unknown, models?: readonly string[], tiers?: Record<string, string>): EdAIBackend<A, C>;
  register<B extends EdAIBackend>(backend: B): B;
  is(value: unknown): value is EdAIBackend;
  useHost(host: EdAIBackendHost): void;
}

declare var EdAIBackends: EdAIBackendRegistry;
