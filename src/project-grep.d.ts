type EdProjectGrepItem = { name: string; id?: string | number; text?: string; src: string; flags: string; max: number };
type EdProjectGrepHit = { name: string; line: number; col: number; text: string };
declare var EdProjectGrep: {
  grepLines(name: string, text: string, src: string, flags: string, max: number): EdProjectGrepHit[];
  projectGrepJob(args: EdProjectGrepItem, ctx: { buffer(id: string | number): unknown; progress(n: number): void }): EdProjectGrepHit[];
};
