/* Version-control writes requested by Scheme (src/vc-write.ts, docs/design/vc-writes-in-scheme.md). */
type VcWriteKind = 'commit' | 'ref' | 'stash' | 'file' | 'change' | 'bookmark' | 'remote' | 'operation';
/* Plain runs at once; outward runs unasked only on the fresh device key that started the command; destructive
   (and destructive-outward) always asks a fresh question. */
type VcWriteClass = 'plain' | 'outward' | 'destructive' | 'destructive-outward';
type VcOutcomeKind = 'done' | 'declined' | 'refused' | 'stale' | 'untrusted' | 'stopped' | 'unreached' |
  'rejected' | 'failed' | 'cancelled' | 'unknown' | 'pending';
/* One issued row: the value an operation acts on (a full commit id, a stash's commit, a jj revset Edwin built),
   the stash's name for a stash, the object a ref was at in the listing it was chosen from, how a question
   names it, for a commit read in the minibuffer, the revision typed there, and PICKED for a commit c f's reader
   took from the line at point, the one target a fixup runs with unasked. A commit row's line in its listing is AT
   (commits picked together go in the order shown); RANGE marks the range `OID..OID` the reader of that command
   resolved from what was typed at its prompt, the one value it takes that is not a commit's hash. READ names the
   command %git-ref-read read it for (merge, cherry-pick, revert, rebase, ...), which alone takes it; SEL is the
   Visual selection it was issued from, the same object for each row issued together. */
interface VcWriteIssued { value: string; label: string; name?: string; oid?: string; typed?: string; picked?: true; at?: number; range?: 'cherry-pick' | 'revert'; read?: string; sel?: object }
/* A Git or JJ view as the write interface sees it: its pinned repository, whether the listing it showed when
   this was taken is still shown, the issued values of KIND at point (SELECTION: in the Visual selection), and
   one chosen in the minibuffer. A JJ view also names the operation its listing was read at. */
interface VcWriteView {
  repo: VcRepo;
  op?: string;
  listing(): boolean;
  rows(kind: VcWriteKind, selection: boolean): VcWriteIssued[];
  /* A row of KIND read in the minibuffer at PROMPT, DEF offered first; null when nothing is chosen. A typed
     revision is resolved by a read. Absent, or refusing, for a kind the view has no listing of. */
  choose?(kind: VcWriteKind, prompt: string, def?: VcWriteIssued): Promise<VcWriteIssued | null>;
}
interface VcWriteOperand extends VcWriteIssued { kind: VcWriteKind }
/* RECOVER: a local child run after a remote one that ended by itself, run even when cancelled since, never killed;
   KEPT: at most so many characters kept, the head of its output and the tail of its error output (an output with no
   bound of its own, such as a commit's hooks print) */
type VcWriteChild = (args: string[], opts?: VcRunOptions & { input?: string; recover?: boolean; kept?: number }) => Promise<EdProcResult>;
interface VcWriteOutcome { kind: VcOutcomeKind; text: string }
/* The message an operation runs with, written by the user in the host's buffer NAME (vc-message-mode), from TEXT,
   its comment lines those starting with COMMENT. KEEP is told null once the buffer is open (what it kept is in
   the buffer now), and the message when a run with it ends other than done, for the next plan to start from. */
/* The message buffer's name, text and comment prefix; KEEP keeps a message not taken for the next plan (null lets it
   go); CHECK refuses a message the run could not give (it is kept and the buffer stays open); ROWLESS: the run needs
   no row of the view (its witness checks what it depends on), so it still runs when the view was read again while
   the message was written. */
/* fresh: only a fresh C-c C-c pressed in the buffer finishes it, wherever the buffer was shown meanwhile; a
   non-fresh finish is refused, not asked (a y/n question cannot show the whole message) */
interface VcWriteMessage { name: string; text: string; comment: string; keep(msg: string | null): void; check?(msg: string): void; rowless?: boolean; fresh?: true }
/* What an operation's prepare read: its class, the question it asks when its class needs one, what its job is
   called, whether it contacts a remote (cancellable after spawn), what it offers to save first (the phrase of the
   save question: `jj new`; vc-write-commit! asks it fresh about the repository's changed buffers as they were at
   prepare), the witness of the approved state (false: it changed), the message it needs first, and the run. RUN
   starts children only through CHILD, which rechecks the witness right before each spawn, and gets the message
   finished in the host's buffer; a proc result is turned into done, failed or unknown. */
interface VcWritePrepared {
  class: VcWriteClass;
  question?: string;
  name: string;
  remote?: boolean;
  /* the common git directory a remote command shares with linked work trees: one such command at a time there */
  shared?: string;
  /* runs after its command has ended, as a remote write does (a commit whose hooks may take long): commit! returns
     pending, and the host says the outcome */
  background?: boolean;
  save?: string;
  /* read the views again after a write the host says itself (its command was quit while it ran, or it waited
     for a message) */
  refresh?(): Promise<void>;
  /* told the files the host saved at the save question, before the witness is checked: the kind may take that save
     into the approved state, after reading it is no more than that save */
  saved?(files: string[]): Promise<void>;
  message?: VcWriteMessage;
  witness(): Promise<boolean>;
  run(child: VcWriteChild, message?: string): Promise<EdProcResult | VcWriteOutcome>;
}
/* An operation kind: its backend, the kinds of its operands in order (a slot that takes either of several kinds
   lists them), then (REST) the kind of 1 to 256 more,
   whether it may contact a remote (it then takes the starting key), and its read-only prepare, given the view the
   plan is made in. Registered by host code only. */
interface VcWriteOp {
  backend: VcTool;
  operands: readonly (VcWriteKind | readonly VcWriteKind[])[];
  rest?: VcWriteKind;
  outward?: boolean;
  /* the command an outward kind runs unasked for: only the device key the host dispatched to it counts */
  command?: string;
  prepare(repo: VcRepo, operands: VcWriteOperand[], options: SchemeValue[], view: VcWriteView): Promise<VcWritePrepared>;
}
/* Host code that reads in the minibuffer what a write acts on (a ref, a stash): the selected view B as the write
   interface admits it, and ISSUE, which gives a row the host read as a target of that view, refused once the view
   has left the listing it showed when this was taken. */
interface VcWriteIssuer { view: VcWriteView; issue(kind: VcWriteKind, row: VcWriteIssued): SchemeValue }
interface EdApi {
  vcWriteOps: Record<string, VcWriteOp>;
  vcWriteViews: Partial<Record<VcTool, (b: EdBuffer) => VcWriteView | null>>;
  vcWriteIssuer(b: SchemeValue): VcWriteIssuer;
}
