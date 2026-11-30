type EdDrawingCommand =
  | readonly ['l', x1: number, y1: number, x2: number, y2: number, width: number, color: string]
  | readonly ['r', x: number, y: number, width: number, height: number, color: string]
  | readonly ['c', x: number, y: number, radius: number, color: string]
  | readonly ['t', x: number, y: number, text: string, size: number, color: string];
interface EdDrawingPicture {
  readonly width: number;
  readonly height: number;
  readonly commands: readonly EdDrawingCommand[];
}
interface EdDrawingPlacement {
  picture: EdDrawingPicture;
  x: number;
  y: number;
  w: number;
  h: number;
}
interface EdDrawingOwner {
  readonly closed: boolean;
  onClose(fn: () => void): () => void;
}
interface EdDrawingApi {
  active(b: EdBuffer): boolean;
  /* LINE is an absolute UTF-16 offset at the beginning of a physical buffer line. */
  at(b: EdBuffer, line: number, f?: EdFrame): EdDrawingPicture | undefined;
  svg(picture: EdDrawingPicture): string;
  begin(f: EdFrame): void;
  visible(f: EdFrame, b: EdBuffer, line: number): void;
  end(f: EdFrame): void;
  daemon(owner: () => EdDrawingOwner | null): void;
  daemonFrame(line: number, id: string): SchemeValue;
}
declare var EdDrawing: EdDrawingApi;
