type EdIndexAction = 'revision' | 'prepare' | 'install' | 'abort';
interface EdNatives {
  gitIndex?(action: EdIndexAction, path: string, revision: string, receive: (result: string | null, error: string | null) => void): number;
}
interface EdHostProc {
  gitIndex?(action: EdIndexAction, path: string, revision: string): Promise<string | null>;
}
type EdIndexOperation = 'stage' | 'unstage';
interface EdIndexPick {
  operation: EdIndexOperation; repo: VcRepo; origin: EdBuffer; frame: EdFrameState; win: EdWindow;
  path: string; revision: string; diffRevision: string; file: VcDiffFile; hunk?: number;
  check(): void; verify(repo?: VcRepo): Promise<void>; patch(): string | null;
}
interface EdApi {
  worktreeIndexRevision(repo: VcRepo): Promise<string | null>;
  issueWorktreeApply(pick: EdIndexPick): SchemeValue;
}
