type EdIndexAction = 'revision' | 'prepare' | 'seal' | 'install' | 'abort';
interface EdIndexGuard {
  root: string; common: string; paths: string[];
  files: readonly { path: string; content: string | null }[];
  directories: readonly { path: string; real: string }[];
}
interface EdNatives {
  gitIndex?(action: EdIndexAction, path: string, revision: string, guard: string, receive: (result: string | null, error: string | null) => void): number;
}
interface EdHostProc {
  gitIndex?(action: EdIndexAction, path: string, revision: string, guard?: EdIndexGuard): Promise<string | null>;
}
type EdIndexOperation = 'stage' | 'unstage';
interface EdIndexPick {
  operation: EdIndexOperation; repo: VcRepo; origin: EdBuffer; frame: EdFrameState; win: EdWindow;
  path: string; revision: string; diffRevision: string; file: VcDiffFile; hunk?: number;
  question: string; check(): void; verify(repo?: VcRepo): Promise<void>; patch(): string | null;
  pressed?: boolean; // the device key that ran the command was pressed on this row: its own consent
  installed?(fileRevision: string | null): Promise<void>;
  review?(): Promise<void>;
}
interface EdApi {
  worktreeIndexFileRevision(repo: VcRepo): Promise<string | null>;
  worktreeIndexRevision(repo: VcRepo, shared?: { before: string | null; path?: string }): Promise<string | null>;
  worktreeIndexMatches(repo: VcRepo, expected: string | null): Promise<boolean>;
  issueWorktreeApply(pick: EdIndexPick): SchemeValue;
  confirmWorktreeApply(token: SchemeValue, operation: SchemeValue): Promise<SchemeValue>;
}
