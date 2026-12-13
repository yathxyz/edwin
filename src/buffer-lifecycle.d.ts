type EdLifecycleOp = 'save' | 'revert' | 'rename' | 'close' | 'visit' | 'grep-edit';
type EdLifecycleReview = (prompt: string, check: () => void, cancel: EdPromptCancel) => Promise<boolean>;
interface EdDebuggerClose { check(): void; closed?: () => void }
interface EdHooks {
  /** Pin the calling frame once, including for follow-up questions after I/O. */
  captureLifecycleReview?(): EdLifecycleReview;
}
interface EdLifecycleContext {
  readonly interactive: boolean;
  readonly command?: string;
  readonly origin: EdBuffer;
  readonly selectedPath?: string;
  readonly prefix: boolean;
  readonly review?: EdLifecycleReview;
  /** Present only for an explicitly dispatched close of this debugger target. */
  readonly debuggerClosed?: () => void;
  /** Present only for an issued Save or Write file with the private browser opt-in. */
  readonly checkPrivateBrowserSave?: () => void;
  forBuffer(buffer: EdBuffer): EdLifecycleContext;
  /** Validate the issued buffer, origin, backend, permission and dirty generation. */
  check(): void;
  /** Revalidate a grep origin inside its already-admitted synchronous text transaction. Not a save permission. */
  checkTransaction?(): void;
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
  beginLifecycleCommand(def: SchemeValue, nested: boolean, detached?: boolean, guard?: () => void,
    debuggerClosed?: () => void): EdLifecycleIssue | undefined;
  lifecycleOps: Record<EdLifecycleOp, EdLifecyclePrepare>;
  rememberLifecyclePath(prompt: string, value: string): string;
  cancelLifecycleTask(state: SchemeThreadState): void;
  finishLifecycleTask(state: SchemeThreadState): void;
  callDirectCommand(proc: SchemeProcedure, args: SchemeValue[]): SchemeValue;
}
interface EdLifecycleIssue {
  readonly savingProjection: boolean;
  doneReading(args: SchemeValue[]): void;
  check(): void; formatting?: EdFormatSaveApproval; end?(): void;
  bind(state: SchemeThreadState): () => void;
}
interface EdBuffer { dirtyGeneration: number }

/** Search-owned authority, never reconstructed from a displayed or Scheme-supplied path. */
interface EdGrepEditProof {
  prepare(ctx: EdLifecycleContext): EdGrepEditSource | Promise<EdGrepEditSource>;
}
interface EdGrepEditSource {
  file: string;
  identity: string;
  visitor: EdBuffer | null;
  rope: Rope;
  format?: EdFileFormat;
  check(applied?: number): void;
  recheck(): void | Promise<void>;
  /** After consent only. Return a checked normal visit; register private cleanup before running visit hooks. */
  visit?(created: (retire: () => void) => void): EdGrepEditSource | Promise<EdGrepEditSource>;
}
interface EdGrepLineChange { n: number; text: string; replacement?: string; eol?: string; raw?: boolean }
interface EdGrepEditFile { file: string; proof: EdGrepEditProof; lines: EdGrepLineChange[] }
interface EdApi {
  /** Synchronous install only. protectHooks is entered after binding the normal file image and before notifying observers. */
  checkedVisitInstallation<T extends EdBuffer | null>(install: (protectHooks: () => void) => T): T;
  prepareGrepPublication(result: EdBuffer, files: EdGrepEditFile[], ctx: EdLifecycleContext, done: () => void): Promise<EdLifecycleAction>;
}
