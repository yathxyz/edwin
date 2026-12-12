/** An issued request. No path, argv, buffer or backend object supplied to Scheme
 * is trusted back as a VCS operation. Providers see only validated requests. */
type EdWorktreeBackend = VcTool | 'auto';
type EdWorktreeKind = 'status' | 'log' | 'blame' | 'diff';
interface EdWorktreeContext {
  readonly repo: VcRepo;
  readonly origin: EdBuffer;
  readonly frame: EdFrameState;
  readonly win: EdWindow;
  check(): void;
  onClose(fn: () => void): void;
  cancel(): void;
}
interface EdWorktreeSource extends EdViewSource {
  /** Even rows split off by the host byte cap must have reached Scheme. */
  requireExhausted?: boolean;
  publish?(...args: SchemeValue[]): EdBuffer;
}
type EdWorktreeProvider = (ctx: EdWorktreeContext, filter: SchemeValue) => EdWorktreeSource;
interface EdApi {
  openWorktreeRepo(dir: string, backend: EdWorktreeBackend, onClose: EdRegisterCancel): Promise<VcRepo>;
  forkWorktreeRepo(repo: VcRepo, onClose: EdRegisterCancel): VcRepo;
  checkWorktreeRepo(repo: VcRepo): void;
  worktreeGitDir(repo: VcRepo): string;
  retainWorktreeRepo(buffer: EdBuffer, repo: VcRepo): void;
  holdWorktreeRepo(repo: VcRepo): (() => void) | undefined;
  takeWorktreeDisplay(origin: SchemeValue, repo: SchemeValue, kind: EdWorktreeKind, show: (repo: VcRepo) => EdBuffer): void;
  worktreeDirectory(path: string, listed: EdListedFile, check: () => void): EdDirectoryArgs;
  worktreeFile(path: string, listed: EdListedFile, check: () => void, limit?: number): Promise<EdBuffer>;
  vcViewRepo?(b: EdBuffer): VcRepo | undefined;
  worktreeProviders: Partial<Record<`${VcTool}:${EdWorktreeKind}`, EdWorktreeProvider>>;
  worktreeView: EdViewFactory;
  captureWorktreeApply(operation: SchemeValue): SchemeValue;
  applyWorktree(token: SchemeValue, operations: SchemeValue, consent: SchemeValue): Promise<SchemeValue>;
  isWorktreeApplyTarget(value: SchemeValue): boolean;
  cancelWorktreeApply(token: SchemeValue): boolean;
}
