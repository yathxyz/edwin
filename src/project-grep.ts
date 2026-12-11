/// <reference path="./project-grep.d.ts" />
/* Project search runs the same per-file scan on the editor and its workers. */
(function () {
'use strict';
/* The cursor always starts at a line boundary. Never ship all a file's matches
   across the worker boundary just to display the first page. */
function projectGrepJob(args: EdProjectGrepItem, ctx: EdProjectGrepCtx): EdProjectGrepBatch {
  const { id, name, src, flags, max } = args, text = id === undefined ? args.text! : ctx.buffer(id);
  const re = new RegExp(src, flags + 'g'), hits: EdProjectGrepHit[] = [];
  let m: RegExpExecArray | null, ln = args.line ?? 1, ls = args.offset ?? 0, next: number | undefined;
  re.lastIndex = ls;
  while (hits.length < max && (m = re.exec(text))) {
    for (let k = text.indexOf('\n', ls); k >= 0 && k < m.index; k = text.indexOf('\n', k + 1)) { ln++; ls = k + 1; }
    const le = text.indexOf('\n', m.index), end = le < 0 ? text.length : le;
    hits.push({ name, line: ln, col: m.index - ls, text: text.slice(ls, Math.min(end, ls + 200)) });
    if (end >= text.length) break;
    re.lastIndex = end + 1; ls = end + 1; ln++;
    if (hits.length === max) next = ls;
  }
  return { hits, next, version: id === undefined ? undefined : ctx.version(id) };
}
globalThis.EdProjectGrep = { projectGrepJob };
})();
