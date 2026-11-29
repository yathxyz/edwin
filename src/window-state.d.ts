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
interface EdTabItem { tab: EdTab; label: string; selected: boolean; modified: boolean }
interface EdApi {
  openLocalFile(name: string): EdBuffer | null;
  tabs: {
    items(f: EdFrameState): EdTabItem[];
    dom(f: EdFrame): boolean;
    click(tab: EdTab, button: number): void;
    switchProject(root: string | null): boolean;
    frameSelected(old: EdFrameState, next: EdFrameState): void;
    replace(f: EdFrameState, tabs: EdTab[], selected: number): void;
  };
  layouts: { start(source?: string, restore?: boolean): Promise<void> };
}
