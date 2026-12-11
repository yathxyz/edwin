type EdProjectGrepItem = { name: string; src: string; flags: string; max: number; offset?: number; line?: number } & (
  | { id: string | number; text?: never }
  | { text: string; id?: never }
);
type EdProjectGrepHit = { name: string; line: number; col: number; text: string };
type EdProjectGrepBatch = { hits: EdProjectGrepHit[]; version?: number; next?: number };
type EdProjectGrepCtx = { buffer(id: string | number): string; version(id: string | number): number };
declare var EdProjectGrep: {
  projectGrepJob(args: EdProjectGrepItem, ctx: EdProjectGrepCtx): EdProjectGrepBatch;
};
