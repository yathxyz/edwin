type EdLifecycleOp = 'save' | 'revert' | 'rename' | 'close' | 'visit';
interface EdLifecycleContext {
  readonly interactive: boolean;
  readonly command?: string;
  readonly origin: EdBuffer;
  readonly selectedPath?: string;
  readonly prefix: boolean;
  forBuffer(buffer: EdBuffer): EdLifecycleContext;
  /** Validate the issued buffer, origin, backend, permission and dirty generation. */
  check(): void;
  /** For the owning adapter after a sanctioned hook/final newline or its own publication. */
  checkBinding(): void;
  onCancel(cleanup: () => void): void;
}
interface EdLifecycleAction {
  question?: string;
  commit(): SchemeValue | void | Promise<unknown>;
}
type EdLifecyclePrepare = (b: EdBuffer, options: SchemeValue, ctx: EdLifecycleContext) => EdLifecycleAction | Promise<EdLifecycleAction>;
interface EdApi {
  bufferAtFile(path: string, shared: boolean, except?: EdBuffer, diskLocation?: string): EdBuffer | null;
  afterIssuedSaves(frame: EdFrameState, exit: () => SchemeValue): SchemeValue | Promise<SchemeValue>;
  beginLifecycleCommand(def: SchemeValue, nested: boolean, detached?: boolean): EdLifecycleIssue | undefined;
  lifecycleOps: Record<EdLifecycleOp, EdLifecyclePrepare>;
  rememberLifecyclePath(prompt: string, value: string): string;
  cancelLifecycleTask(state: SchemeThreadState): void;
  finishLifecycleTask(state: SchemeThreadState): void;
  callDirectCommand(proc: SchemeProcedure, args: SchemeValue[]): SchemeValue;
}
interface EdLifecycleIssue {
  readonly savingProjection: boolean;
  doneReading(): void;
  check(): void; formatting?: EdFormatSaveApproval; end?(): void;
  bind(state: SchemeThreadState): () => void;
}
interface EdBuffer { dirtyGeneration: number }
