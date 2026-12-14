type EdJobKind = 'work' | 'network' | 'ai' | 'tangle';
type EdJobState = 'running' | 'done' | 'failed' | 'cancelled';
type EdJobOwner = EdBuffer | string | null;
interface EdJobPlaceholder { buffer: EdBuffer; position(): number }
interface EdJobProgress { fraction?: number; count?: number; total?: number; message?: string }
interface EdJobWire {
  id: number;
  name: string;
  state: EdJobState;
  kind: EdJobKind;
  owner: string | { buffer: string; name: string; incarnation?: string } | null;
  foreground: boolean;
  elapsed: number;
  progress: EdJobProgress | null;
  error?: string;
  placeholder?: { buffer: string; ver: number; pos: number };
}
interface EdJobPeer {
  buffer(id: string): EdBuffer | undefined;
  request(action: 'cancel' | 'output', id: number): Promise<unknown>;
}
interface EdJobOptions {
  name: string;
  owner?: EdJobOwner;
  kind?: EdJobKind;
  foreground?: boolean;
  quiet?: boolean;
  // Tracked for shutdown, but not published, enumerable or retained in job history.
  private?: boolean;
  placeholder?: EdJobPlaceholder;
  // Results tied to a snapshot may only be delivered at this buffer revision.
  revision?: number;
}
interface EdJobContext {
  readonly cancelled: boolean;
  throwIfCancelled(): void;
  onCancel(fn: () => void | PromiseLike<void>): void;
  /** Fence a dispatched irreversible operation until its outcome is known. Release only if not dispatched. */
  beginCommit(): () => void;
  progress(value: EdJobProgress): void;
  setPlaceholder(mark?: EdJobPlaceholder): void;
  write(text: string): void;
}
interface EdJob<T> {
  readonly id: number;
  readonly name: string;
  readonly owner: EdJobOwner;
  readonly kind: EdJobKind;
  readonly foreground: boolean;
  readonly placeholder?: EdJobPlaceholder;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly state: EdJobState;
  readonly committing?: boolean;
  readonly progress: EdJobProgress | null;
  readonly promise: Promise<T>;
  readonly output: string;
  readonly error: unknown;
  readonly result: T | undefined;
  cancel(): void;
}
interface EdJobs {
  start<T>(options: EdJobOptions, work: (ctx: EdJobContext) => T | PromiseLike<T>): EdJob<T>;
  // Local active jobs are in launch order; they precede the bounded local history.
  list(limit?: number): readonly EdJob<unknown>[];
  listed(id: number): EdJob<unknown> | undefined;
  subscribe(fn: () => void): () => void;
  wait<T>(job: EdJob<T>): Promise<T>;
  /** Interrupt a foreground wait on untracked I/O. Only that caller may opt in to aborting its request. */
  waitFor<T>(pending: Promise<T>, onQuit?: () => void): Promise<T>;
  reported(error: unknown): boolean;
  cancelOwner(owner: EdJobOwner): void;
  shutdown(timeout?: number): Promise<void>;
  /** Shutdown has begun: the jobs it cancels were not cancelled by anyone. */
  readonly closing: boolean;
  syncPeer(rows: readonly EdJobWire[], peer: EdJobPeer, retired?: readonly EdJobWire[]): void;
  disconnectPeer(peer: EdJobPeer): void;
}
interface EdApi {
  jobs: EdJobs;
  onForegroundQuit(quit: () => boolean, owner: EdFrameState): () => void;
  takeQueuedQuit(frame?: EdFrameState): boolean;
}
interface EdPoolApi {
  runSchemeJob(thunk: SchemeProcedure | SchemeParam, ctx: EdJobContext): Promise<SchemeValue>;
  shutdown(): void;
}
