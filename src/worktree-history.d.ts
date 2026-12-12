/** Safe shared layout for an issued page. No template can replace a field. */
interface EdHistoryLayout {
  hash: number; ref: number; dim: number; gap: string; tail: string; open: string; close: string; width: number;
}
interface EdHistoryListing<T> {
  /** One local display page; direct consumers can request fewer records. */
  batch: number;
  count: number;
  fetch(at: number, n: number): Promise<{ items: T[]; more: boolean }>;
  row(item: T, at: number): EdViewRow;
  /** Build a private drawing before publication, yielding without exposing partial rows. */
  prepare?(items: T[], more: boolean, style: EdHistoryLayout): Promise<void>;
  install?(items: T[], more: boolean, style: EdHistoryLayout): EdBuffer;
}
interface EdBlameInput {
  path: string; src: EdBuffer | null; stamp: string; version: number | false; check(): void;
  read(onClose: EdRegisterCancel): Promise<string>;
}
interface EdApi {
  gitHistoryPage<T>(ctx: EdWorktreeContext, listing: EdHistoryListing<T>): EdWorktreeSource;
  gitBlameInput(repo: VcRepo, file: string, src: EdBuffer | null): EdBlameInput;
}
