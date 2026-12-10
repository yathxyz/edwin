# Search in Scheme

Scheme owns the prompts, search history, repeat/wrap rules, confirmation and
replacement choices. The host owns the regexp engine, rope snapshots,
projection checks, highlighting, and input scheduling. No command-shaped
search primitive takes a command name or calls back to run a command.

## Typed boundary

All points are one-based UTF-16 gaps; intervals are half-open. Handles are
opaque local Scheme values, not file names, JavaScript objects or server eval
strings. Tagged results distinguish exhaustion from cancellation and timeout.

| Value / operation | Contract |
|---|---|
| `search-compile SOURCE SYNTAX CASE` | Pattern handle; syntax `literal`, `emacs` or `vim`, case `sensitive`, `insensitive` or `smart`. Effective flags are immutable. Invalid syntax signals before scanning. Keep Vim conversion in the host. |
| `search-open PATTERN BEG END START DIRECTION [SOURCE]` | By default pin the current buffer, window, accessible bounds, revision and any projection. Explicit `SOURCE` must be a live physical buffer object (not a name or projection); pin its revision and restriction independent of window selection. `START` is inclusive. |
| `search-next ITERATOR LIMIT MILLISECONDS` | Yield if a worker is needed. Window scans return `#(STATUS ROWS)` in view coordinates. Explicit source scans return `#(STATUS ROWS SOURCE REVISION CONTINUATION)` with exact source UTF-16 gaps, a token accepted by `compose-excerpts`, and an iterator to resume (`#f` on `done`). `STATUS` is `more` or `done`; each row is `#(BEG END CAPTURES)`, with `#f` for unmatched captures. Empty matches advance by one Unicode code point. A hard deadline signals, rather than yielding a false miss. |
| `search-close! ITERATOR` | Idempotent cancellation. Holding a handle does not keep a killed buffer, frame or occurrence alive. |
| `search-highlights! SPANS [CURRENT [WINDOW [OPTION [PREVIEW?]]]]` | Install or clear a bounded set in that window. Base and preview sets are separate. Check the revision and restriction before painting; rebinding the window clears both. |
| Replacement plan | Scheme accumulates ascending disjoint `#(BEG END TEXT)` rows in original coordinates and passes the iterator to `apply-buffer-edits!`. The host validates the pinned target and revision after hooks and before the first splice. Fence batches use the checked mapped writer and preserve quote prefixes and local newline spelling. Refuse read-only text and over-budget plans before publication; capture undo as one group independent of the rolling edit log. |

Use the existing cooperative editor thread and input queue: a key is a key
value, not Scheme to evaluate. Preserve lookup of rebound search repeat keys
and return an unhandled key to the normal dispatcher. Scheme owns the state
stack used by incremental search's DEL and C-g, and the saved origin and
option-aware history. Reads stay bound to the starting buffer, window and
fence occurrence; cancel before taking the next key if the target changes.
Clear the prompt on its owning frame. Restore point and window start only
when the originating display is still live.

## Work and ownership

- Fast literal probes use the rope and a fixed span budget. Do not join a
  huge buffer on a keypress. Resume at the next unexamined candidate (carry
  enough overlap for a complete match), giving C-g a turn between quanta.
  Other incremental-search keys stay queued in order. Only report failure
  after exhaustion; never reuse results across revisions or restrictions.
- A source iterator also pins the source incarnation. An identical-byte
  disk refresh retires the continuation and its token just like a text edit.
  Count-only substitution streams totals without retaining a replacement plan.
- Arbitrary regexps use an interruptible worker with a hard deadline; a
  JavaScript `RegExp.exec` is not interruptible on the editor thread. Never
  retry a timed-out or worker-unavailable regexp synchronously. Reject work
  that exceeds the snapshot/answer budget, including a huge cross-line
  pattern that cannot be split without changing anchors or lookaround.
  Snapshots are capped at 2 Mi UTF-16 units. Fixed patterns still use the
  rope, and a conservatively classified regexp can run on a small range
  without a worker. Typed preview samples only those foreground-safe cases.
- Highlight only bounded batches/ranges; never rescan an untrusted regexp
  during redisplay. Superseded jobs, dead windows and revision mismatches
  cannot publish highlights. An incomplete iterator can show partial results,
  but an incomplete replacement plan cannot be applied.
- Search cannot inspect inaccessible text. In a fence use the logical rope
  and source-revision/occurrence pin; map highlights at display time. Inline
  commands pin that occurrence and originating window across reads. Explicit
  views use the same check. A changed pin gets the existing fence cancellation,
  not a note-wide search or write. The LSP virtual document is not a target.
- Ordered excerpt lists can be searched and highlighted in view coordinates;
  occur stays in the list. Replacement refuses before scanning or prompting.
  Compose new lists from explicit source scans, not from projection offsets.
- Search and confirmation run once from the primary cursor. Minibuffer
  prompts use the editor's existing single-caret policy. One edit batch
  reconciles other live markers; inline fences still require one caret.

## Delivery

1. Incremental search: existing literal behavior and key stack, bounded misses,
   viewport-only highlighting. Test stale input, wrap and cancel.
2. Query-replace, then Ex substitute: share the iterator and confirmation
   path, preserve Vim flags/repeats and replacement expansion. Use source
   edits to preserve untouched lines/folds. Ex address parsing, global
   command replay and regexp bytes stay host-side where required.
3. Evil `*`/`#`/`n`/`N` (and the search prompt they repeat), then occur and
   highlight-all. Occur rows hold checked source positions, not buffer names.
   Both are consumers of the same bounded match batches.

For each family: direct and generator evaluator tests, narrowed/read-only,
undo and two windows; test logical coordinates inline and in an explicit
excerpt with an attached mock LSP server. Compare key timing before and
after, including long misses and the first key. Keep a family native if a
previously sub-16 ms step cannot stay under the gate.
