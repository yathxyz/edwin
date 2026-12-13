interface EdTab {
  wroot: EdWindowNode | null;
  sel: EdWindow | null;
  winHistory: EdWinConfig[];
  winFuture: EdWinConfig[];
  buffers: EdBuffer[];
  name?: string;
  project?: string | null;
}
interface EdFrameState {
  tabs: EdTab[];
  tabIndex: number;
  closedTabs: { tab: EdTab; index: number }[];
  readonly tab: EdTab;
}
interface EdLayoutTarget { frame: EdFrameState; limit: number; available: number; windows: ReadonlyMap<EdWindow, EdTab> }
type EdSavedRefCheck = (slots: SchemeValue[], index: number, b: SchemeValue, live: boolean) => void;
interface EdTabItem { tab: EdTab; label: string; selected: boolean; modified: boolean }
interface EdHooks {
  servedFileId?: (path: string) => string | null;
  /** Shared file paths are in this frame's local filesystem, not behind an SSH or browser transport. */
  localDaemonFiles?: boolean;
  startScreenBuffer?: (name: string) => EdBuffer | undefined;
}
interface EdApi {
  frameLayouts: {
    target(token: SchemeValue, allowMini?: boolean): EdLayoutTarget;
    checked(token: SchemeValue, allowMini?: boolean): EdLayoutTarget;
    allFit(token: SchemeValue, tabs: SchemeValue[][]): boolean;
  };
  notifyLayoutChange(): void;
  /** Publish the selected buffer after a layout or tab change has been installed. */
  notifySelectedBufferChange(frame: EdFrameState): void;
  requireWindow(w: EdWindow): void;
  openLocalFile(name: string, display: boolean, read: (file: string) => EdDecodedFile | string | null): EdBuffer | null;
  openLocalFile(name: string, display: boolean, read?: undefined, background?: boolean, coding?: EdFileCoding): EdBuffer | Promise<EdBuffer> | null;
  findLocalFile(name: string, listed?: boolean): EdBuffer | null;
  tabs: {
    items(f: EdFrameState): EdTabItem[];
    dom(f: EdFrame): boolean;
    click(tab: EdTab, button: number): void;
    switchProject(root: string | null): boolean;
    frameSelected(old: EdFrameState, next: EdFrameState): void;
    finishRemoval(f: EdFrameState, removed: EdTab[], closeIndex: number | null, replacing: boolean): void;
    requireIdle(f: EdFrameState): void;
    historyCommit(receipt: SchemeValue, token: SchemeValue, frame: EdFrameState, activeTabPlan: SchemeValue): () => void;
    newGenerated(name: string, text?: string, snapshot?: boolean): { buffer: EdBuffer; release(failed?: boolean): void };
    snapshotIntact(b: EdBuffer): boolean;
    updateGenerated(b: EdBuffer, text: string): void;
    collectGenerated(): void;
    openTransient(windows: EdWindow[], selected: number, name: string, dispose: () => void): EdTab;
    isTransient(tab: EdTab): boolean;
    close(index: number): void;
  };
  layouts: {
    start(source?: string, restore?: boolean): Promise<boolean>;
    changed(): void;
    verifier(receipt: SchemeValue, token: SchemeValue): EdSavedRefCheck | undefined;
  };
}
