# Edwin Scheme

Edwin Scheme targets [R7RS-small](https://standards.scheme.org/corrected-r7rs/), with the differences below and the Edwin libraries listed at the end. This is the editor-independent core, before the editor binds commands such as `newline`. Both evaluators have the same contract.

List, string and vector maps and `for-each` stop at the shortest input. Copy, conversion and fill ranges include `start` and exclude `end`; omitted bounds mean the beginning and end. `vector-copy!` handles overlap. `equal?` terminates on cycles, and `make-equal-hash-table` finds keys by `equal?`, including after a table is copied.

| Difference | Why | What to use instead |
| --- | --- | --- |
| `call/cc` and `call-with-current-continuation` escape only while the call is active. | Edwin unwinds the stack; it does not save it for re-entry. | Use them for an early return. Represent resumable work explicitly. |
| Exact integers, including large ones; inexact binary reals, but no exact fractions or non-real complex numbers. A safe whole-valued real is exact even if entered as `2.0`; `write` prints `100.0` as `100`. | Exactness is not a separate tag on a small whole number. Division need not preserve exactness. | Keep an integer numerator and denominator when exact ratios matter. Do not infer input notation from output. |
| Strings are immutable and have value identity. Length, indexing and slice bounds count UTF-16 code units; iteration and character ports consume code points. | Editor positions are code-unit offsets. A supplementary character occupies two offsets. | Iterate over characters; do not use an iteration count as a slice offset. Mutate a vector of characters, then convert it to a string. |
| Some Unicode character predicates approximate the standard properties. `digit-value` recognizes ASCII digits; `char-upcase` can take the first character of an expansion. | Character operations and whole-string operations do not all use the same Unicode tables. | Use ASCII for syntax; use string operations when case mappings can change length. |
| No R7RS library declarations, import sets or `cond-expand`. `features` lists features provided by loaded Edwin files. | Files share an initial environment. | Use `load` or `provide`/`require`; prefix exported names. |
| `syntax-rules` renames introduced temporaries and protects global free references. A *local* free reference can use the wrong lexical frame; literal identifiers match by spelling, not binding. | Binding identity is not fully preserved by expansion. | Pass local dependencies as pattern arguments; avoid shadowing literal keywords. |
| Textual ports only; no bytevectors, binary ports or byte I/O. | The core port interface transports text. | Use vectors of integers in memory; use a host library for binary I/O. |
| `write` labels cycles, `write-shared` also labels acyclic sharing, and `write-simple` never labels (it signals an error on a cycle). `read` does **not** recognize datum labels. | The printer can describe graphs that the reader cannot reconstruct. | For interchange with Edwin, write an acyclic tree or encode references explicitly. |
| `guard` tests clauses where the condition was raised, before unwinding; the chosen body runs after unwinding. | Outer handlers and the debugger can inspect the live stack. | Make clause tests depend on the condition, not dynamically bound state. |
| No space-safe `delay-force`. | Promises memoize a value but do not forward chains of promises in tail position. | Use `delay`/`force` for individual values; use an explicit loop for a long chain. |

## Names not provided

Compared with [the library export lists](https://standards.scheme.org/corrected-r7rs/r7rs-Z-H-10.html), not an inventory of everything in the editor:

- **`(scheme base)`**: `cond-expand`, `rationalize`; `string-set!`, `string-copy!`, `string-fill!`; `bytevector`, `bytevector?`, `make-bytevector`, `bytevector-length`, `bytevector-u8-ref`, `bytevector-u8-set!`, `bytevector-copy`, `bytevector-copy!`, `bytevector-append`, `utf8->string`, `string->utf8`; `open-input-bytevector`, `open-output-bytevector`, `get-output-bytevector`, `read-bytevector`, `read-bytevector!`, `write-bytevector`, `read-u8`, `peek-u8`, `u8-ready?`. `write-u8` is bound but always signals an error. `binary-port?` is always false.
- **`(scheme lazy)`**: `delay-force`.
- **`(scheme char)`, `(scheme cxr)`, `(scheme inexact)`, `(scheme case-lambda)`, `(scheme write)`, `(scheme read)`**: no absent names. These names are available directly, not via `import`.
- `define-library` and `import` are program/library syntax, not missing `(scheme base)` procedures. The other standard libraries are not promised as libraries. In particular `eval` and `interaction-environment` exist, but there is no R7RS `environment` built from import sets.

## Edwin additions

A replacement core must also support the editor's extension groups: feature loading and host hooks; first-class environments and global bindings; procedural macros, keywords, optional arguments and convenience forms; list, string, vector, bitwise, regexp, formatting and hash-table operations (identity, structural and weak keys); record printers and custom textual ports; conditions, restarts and non-local exits; and procedure metadata, source locations, stack inspection and debugging. Buffer, window, command and native-module services are host facilities, not R7RS procedures.

`(error "message" irritant ...)` keeps the message and the original irritants. The existing Edwin extensions also accept a condition to re-raise, or a non-string to print as the message. There is no separate “who” argument to remove.

## Running the contract

`node --test test/scheme-conformance.test.mts` runs the [numbered Scheme files](../test/scheme-conformance/) in both modes. A wrong value or exception fails a normal `check`. A marked difference that starts returning the R7RS result fails as **unexpectedly conforms**: update the test and this contract together. Nonstandard procedure names are tested separately in `test/scheme.test.mts` and `test/pool.test.mts`.

On another Scheme, put `test/scheme-conformance/` on the library search path and use it as the working directory. Load the numbered files in order in one interaction environment with `(scheme base)`, `case-lambda`, `char`, `cxr`, `inexact`, `lazy`, `read`, `write`, `load`, `repl` and `eval` imported. Allow `load` and `include-ci` to resolve `fixtures/` there. Inspect `conformance-passed`, `conformance-differed` and `conformance-failures`. On a fuller Scheme, “unexpectedly conforms” is useful evidence, not an implementation bug. This suite checks the profile; it is not an R7RS certification.
