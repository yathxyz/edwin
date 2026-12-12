/** An issued request. No path, argv, buffer or backend object supplied to Scheme
 * is trusted back as a VCS operation. Providers see only validated requests. */
type EdWorktreeBackend = VcTool | 'auto';
type EdWorktreeKind = 'status' | 'log' | 'blame' | 'diff';
interface EdWorktreeContext {
  readonly repo: VcRepo;
  readonly origin: EdBuffer;
  readonly frame: EdFrameState;
  readonly win: EdWindow;
  /** Issued command receipt, not a cursor created from a literal root handle. */
  readonly request?: SchemeValue;
  check(): void;
  onClose(fn: () => void): void;
  cancel(): void;
}
interface EdWorktreeSource extends EdViewSource {
  /** Synchronously decode private bytes from an already verified reply. No I/O,
   * callbacks, or publication. Return undefined if the next page needs a source read. */
  readBuffered?(limit: number, ms: number): { rows: EdViewRow[]; done: boolean } | undefined;
  /** Even rows split off by the host byte cap must have reached Scheme. */
  requireExhausted?: boolean;
  publish?(...args: SchemeValue[]): EdBuffer;
  publishPanes?(roles: SchemeValue, revision: SchemeValue, focus: SchemeValue): Promise<false>;
}
type EdWorktreeProvider = (ctx: EdWorktreeContext, filter: SchemeValue) => EdWorktreeSource;
interface EdGitWriteBinding {
  readonly directories: readonly { readonly path: string; readonly real: string }[];
  readonly files: readonly { readonly path: string; readonly content: string | null }[];
  check(): void;
}
interface EdApi {
  openWorktreeRepo(dir: string, backend: EdWorktreeBackend, onClose: EdRegisterCancel, previous?: VcRepo): Promise<VcRepo>;
  forkWorktreeRepo(repo: VcRepo, onClose: EdRegisterCancel): VcRepo;
  checkWorktreeRepo(repo: VcRepo): void;
  worktreeGitDir(repo: VcRepo): string;
  worktreeWriteBinding(repo: VcRepo, gitDir: string, commonDir: string): EdGitWriteBinding;
  retainWorktreeRepo(buffer: EdBuffer, repo: VcRepo): void;
  holdWorktreeRepo(repo: VcRepo): (() => void) | undefined;
  takeWorktreeDisplay(origin: SchemeValue, repo: SchemeValue, kind: EdWorktreeKind, show: (repo: VcRepo) => EdBuffer): void;
  captureCompareOrigin(backend: EdWorktreeBackend): SchemeForeign;
  captureLocalCompareCheck(): () => void;
  compareWorktreeRepo(origin: SchemeValue, handle: SchemeValue): VcRepo;
  compareListedFile(value: SchemeValue): { path: string; listed: EdListedFile };
  worktreeDirectory(path: string, listed: EdListedFile, check: () => void): EdDirectoryArgs;
  worktreeFile(selection: SideDiffSelection, limit?: number, created?: (b: EdBuffer, snapshot: EdLocalFileSnapshot) => void): Promise<EdBuffer>;
  checkedWorktreeBuffer(buffer: EdBuffer, opened?: EdDiskFileRevision): EdBuffer;
  vcViewRepo?(b: EdBuffer): VcRepo | undefined;
  vcDisplayCheck(b: EdBuffer): Promise<void> | undefined;
  worktreeDisplay: {
    verify(b: EdBuffer, repo: VcRepo, check: (fork: VcRepo) => Promise<void>, frame: EdFrameState): void;
    require(b: EdBuffer): void;
    reset(b: EdBuffer): void;
  };
  worktreeProviders: Partial<Record<`${VcTool}:${EdWorktreeKind}`, EdWorktreeProvider>>;
  worktreeView: EdViewFactory;
  captureWorktreeApply(operation: SchemeValue): SchemeValue;
  applyWorktree(token: SchemeValue, operations: SchemeValue, consent: SchemeValue): Promise<SchemeValue>;
  isWorktreeApplyTarget(value: SchemeValue): boolean;
  cancelWorktreeApply(token: SchemeValue): boolean;
}
