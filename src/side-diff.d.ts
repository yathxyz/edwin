interface SideDiffConflict { start: number; end: number; ours: string; theirs: string }
type SideDiffInput = { buffer: EdBuffer } | { name: string; text: string };
type SideDiffTone = '' | 'diff-add' | 'diff-remove' | 'diff-change' | 'diff-gap';
interface SideDiffRowView { pos: number; gap: boolean; tone: SideDiffTone; message?: string }
interface SideDiffViewport {
  entries: SideDiffRowView[];
  from: number;
  count: number;
  words?: Map<number, readonly number[]>;
}
type SideDiffDiskRead = 'visit' | 'visit-no-follow' | 'snapshot';
interface SideDiffOpenOptions {
  focus?: number;
  validate?: () => void;
  /** Recheck mutable VC metadata after alignment, without reading the pane text again. */
  verifySource?: () => Promise<void>;
  /** Checked VC publications stay in the issuing frame even if it loses focus. */
  owner?: EdFrameState;
}
interface SideDiffApi {
  open(inputs: SideDiffInput[], options?: SideDiffOpenOptions): Promise<EdBuffer[]>;
  openConflict(buffer: EdBuffer, label: string, options?: Omit<SideDiffOpenOptions, 'focus'>): Promise<EdBuffer[]>;
  openFiles(left: string, right: string, readOnly?: boolean): Promise<EdBuffer[]>;
  readLocal(path: string, maxBytes: number, mode?: SideDiffDiskRead): (EdDecodedFile & { diskRevision?: EdDiskFileRevision }) | string | null;
  prepare(selected: EdWindow, point: number, rows: number): void;
  viewport(window: EdWindow, rows: number): SideDiffViewport | null;
  windowRebound(window: EdWindow): void;
  active(window: EdWindow): boolean;
  scroll(window: EdWindow, by: number, movePoint?: boolean): boolean;
  keys(buffer: EdBuffer): EdKeymap | null;
}
declare var EdSideDiff: SideDiffApi;

type SideDiffRevisionSource = { kind: 'index'; entry?: string } | { kind: 'revision'; rev: string; label?: string } | { kind: 'missing'; label: string };
interface SideDiffSelection {
  spelling: string;
  resolved: string;
  root: { path: string; revision: string };
  listed: EdListedFile;
  check(): void;
}
declare var EdSideDiffVc: {
  issue(repo: VcRepo, path: string, source: SideDiffRevisionSource | {kind: 'conflict'}, selection: SideDiffSelection,
    originalPath?: string, verify?: (repo: VcRepo) => Promise<void>): SchemeForeign;
  panes: EdWorktreeProvider;
};
