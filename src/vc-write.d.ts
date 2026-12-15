/* Version-control writes requested by Scheme (src/vc-write.ts, docs/design/vc-writes-in-scheme.md). */
type VcWriteKind = 'commit' | 'ref' | 'stash' | 'file' | 'change' | 'bookmark' | 'remote' | 'operation';
/* Plain runs at once; outward runs unasked only on the fresh device key that started the command; destructive
   (and destructive-outward) always asks a fresh question. */
type VcWriteClass = 'plain' | 'outward' | 'destructive' | 'destructive-outward';
type VcOutcomeKind = 'done' | 'declined' | 'refused' | 'stale' | 'untrusted' | 'stopped' | 'unreached' |
  'rejected' | 'failed' | 'cancelled' | 'unknown';
/* One issued row: the value an operation acts on (a full commit id, a stash's commit, a jj revset Edwin built),
   the stash's name for a stash, and how a question names it. */
interface VcWriteIssued { value: string; label: string; name?: string }
/* A Git or JJ view as the write interface sees it: its pinned repository, whether the listing it showed when
   this was taken is still shown, the issued values of KIND at point (SELECTION: in the Visual selection), and
   one chosen in the minibuffer. */
interface VcWriteView {
  repo: VcRepo;
  listing(): boolean;
  rows(kind: VcWriteKind, selection: boolean): VcWriteIssued[];
  /* A row of KIND read in the minibuffer at PROMPT, DEF offered first; null when nothing is chosen. A typed
     revision is resolved by a read. Absent, or refusing, for a kind the view has no listing of. */
  choose?(kind: VcWriteKind, prompt: string, def?: VcWriteIssued): Promise<VcWriteIssued | null>;
}
interface VcWriteOperand extends VcWriteIssued { kind: VcWriteKind }
type VcWriteChild = (args: string[], opts?: VcRunOptions & { input?: string }) => Promise<EdProcResult>;
interface VcWriteOutcome { kind: VcOutcomeKind; text: string }
/* What an operation's prepare read: its class, the question it asks when its class needs one, what its job is
   called, whether it contacts a remote (cancellable after spawn), the witness of the approved state (false: it
   changed) and the run. RUN starts children only through CHILD, which rechecks the witness right before each
   spawn; a proc result is turned into done, failed or unknown. */
interface VcWritePrepared {
  class: VcWriteClass;
  question?: string;
  name: string;
  remote?: boolean;
  witness(): Promise<boolean>;
  run(child: VcWriteChild): Promise<EdProcResult | VcWriteOutcome>;
}
/* An operation kind: its backend, the kinds of its operands in order, whether it may contact a remote (it then
   takes the starting key), and its read-only prepare. Registered by host code only. */
interface VcWriteOp {
  backend: VcTool;
  operands: readonly VcWriteKind[];
  outward?: boolean;
  prepare(repo: VcRepo, operands: VcWriteOperand[], options: SchemeValue[]): Promise<VcWritePrepared>;
}
interface EdApi {
  vcWriteOps: Record<string, VcWriteOp>;
  vcWriteViews: Partial<Record<VcTool, (b: EdBuffer) => VcWriteView | null>>;
}
