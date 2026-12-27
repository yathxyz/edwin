interface EdMotionPicture { text: string[]; face: string[] }
interface EdApi {
  motion: {
    /** Frame F is about to be painted, and END: it has been. */
    begin(f: EdFrame): void;
    end(): void;
    /** What FIELD shows in F now, by the character of its text; null once it failed. Only while F is painted. */
    picture(f: EdFrame, field: SchemeValue): EdMotionPicture | null;
    /** Paint the signs in the drawn lines of W, a window of the page frame F. */
    paint(f: EdFrame, w: EdWindow): void;
    /** Something happened: ask the fields that stand still again now, those that move when they are due; ALL of them now. */
    refresh(all?: boolean): void;
    /** Changes when a sign in F has another picture. */
    revision(f: EdFrame): number;
    readonly timerPending: boolean;
  };
}
