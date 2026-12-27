interface EdJobActivityField { text: string; count: number; title: string }
interface EdJobActivityMark { pos: number; glyph: string }
interface EdJobCursorLook { kind: 'busy' | 'writing'; mix: number }
interface EdJobWindowActivity {
  owner: EdJobActivityField | null;
  global: EdJobActivityField | null;
  placeholders: EdJobActivityMark[];
  cursor: EdJobCursorLook | null;
}
interface EdRenderOpts { showJobEnd?: boolean }
interface EdApi {
  scheduleJobRender(): void;
  jobActivity: {
    forWindow(frame: EdFrame, window: EdWindow): EdJobWindowActivity;
    refresh(painting?: boolean, settings?: boolean): void;
    /** Whether anything may move in FRAME now; SETTINGS says that this may have changed. */
    moves(frame: EdFrame): boolean;
    settings(): void;
    setNativeReduced(value: boolean): void;
    readonly visible: boolean;
    readonly revision: number;
    readonly timerPending: boolean;
  };
}
