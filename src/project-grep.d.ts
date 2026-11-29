type EdProjectGrepItem = { name: string; src: string; flags: string; max: number } & (
  | { id: string | number; text?: never }
  | { text: string; id?: never }
);
type EdProjectGrepHit = { name: string; line: number; col: number; text: string };
type EdProjectGrepBatch = { hits: EdProjectGrepHit[]; version?: number };
type EdProjectGrepCtx = { buffer(id: string | number): string; version(id: string | number): number };
declare var EdProjectGrep: {
  grepLines(name: string, text: string, src: string, flags: string, max: number): EdProjectGrepHit[];
  projectGrepJob(args: EdProjectGrepItem, ctx: EdProjectGrepCtx): EdProjectGrepBatch;
};
