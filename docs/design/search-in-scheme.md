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
| `search-open PATTERN BEG END START DIRECTION` | An iterator tied to the current buffer, accessible bounds and text revision. `START` is inclusive; the caller handles repeat and wrap. The host retains projection identity if present. |
| `search-next ITERATOR LIMIT MILLISECONDS` | Return a tagged batch of ordered matches, exhausted, or pending. A match carries start/end and capture strings; capture data never changes the editor's ambient match data. An empty match advances by one Unicode code point. Reverse iteration preserves the corresponding search semantics. A hard deadline signals, rather than yielding a false miss. |
| `search-close! ITERATOR` | Idempotent cancellation. Holding a handle does not keep a killed buffer, frame or occurrence alive. |
| Window highlight handle | An owned, revision-bound overlay set of typed spans with an optional current span. Set/clear through the host; on a revision or owner change discard it. Painting consumes spans, not executable regexps. |
| Replacement plan | Scheme accumulates ascending disjoint `#(BEG END TEXT)` rows in original coordinates. Revalidate the iterator's owner, revision and accessible bounds just before `apply-buffer-edits!`. Publish once, with one undo group, or do not write. |

Use the existing cooperative editor thread and input queue: a key is a key
value, not Scheme to evaluate. Preserve lookup of rebound search repeat keys
and return an unhandled key to the normal dispatcher. Scheme owns the state
stack used by incremental search's DEL and C-g, and the saved origin and
history. Window start and point restoration must not select a different
window or write a stale point into a reused one.

## Work and ownership

- Fast literal probes use the rope and a fixed span budget. Do not join a
  huge buffer on a keypress. Resume at the next unexamined candidate (carry
  enough overlap for a complete match), and cancel obsolete work on new
  input. Only report failure after the range was exhausted. Never cache a
  result across a revision or a narrowing change.
- Arbitrary regexps use an interruptible worker with a hard deadline; a
  JavaScript `RegExp.exec` is not interruptible on the editor thread. Never
  retry a timed-out or worker-unavailable regexp synchronously. Reject work
  that exceeds the snapshot/answer budget, including a huge cross-line
  pattern that cannot be split without changing anchors or lookaround.
  A bounded linear literal can still run when workers are unavailable.
- Highlight only bounded batches/ranges; never rescan an untrusted regexp
  during redisplay. Superseded jobs, dead windows and revision mismatches
  cannot publish highlights. An incomplete iterate can show partial results,
  but an incomplete replacement plan cannot be applied.
- Search cannot inspect inaccessible text. In a fence use the logical rope
  and source-revision/occurrence pin; map highlights at display time. Inline
  commands pin that occurrence and originating window across reads. Explicit
  views use the same check. A changed pin gets the existing fence cancellation,
  not a note-wide search or write. The LSP virtual document is not a target.
- Interactive search and confirmation run once at the primary cursor, not
  once per replayed caret. A replacement plan is one buffer edit; cursor
  markers reconcile after it. Never grant a multi-caret write in a fence.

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
