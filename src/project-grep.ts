/// <reference path="./project-grep.d.ts" />
/* Project search runs the same per-file scan on the editor and its workers. */
(function () {
'use strict';
/* One match per line (zero-based columns). Keep this pure for EdPool's source-based workers. */
function grepLines(name: string, text: string, src: string, flags: string, max: number) {
  const re = new RegExp(src, flags.includes('g') ? flags : flags + 'g'), out: EdProjectGrepHit[] = [];
  let m: RegExpExecArray | null, ln = 1, ls = 0;
  while (out.length < max && (m = re.exec(text))) {
    for (let k = text.indexOf('\n', ls); k >= 0 && k < m.index; k = text.indexOf('\n', k + 1)) { ln++; ls = k + 1; }
    const le = text.indexOf('\n', m.index), end = le < 0 ? text.length : le;
    out.push({ name, line: ln, col: m.index - ls, text: text.slice(ls, Math.min(end, ls + 200)) });
    if (end >= text.length) break;
    re.lastIndex = end + 1; ls = end + 1; ln++;
  }
  return out;
}
function projectGrepJob(args: EdProjectGrepItem, ctx: EdProjectGrepCtx): EdProjectGrepBatch {
  const id = args.id;
  const text = id === undefined ? args.text! : ctx.buffer(id);
  const hits = grepLines(args.name, text, args.src, args.flags, args.max);
  return { hits, version: id === undefined ? undefined : ctx.version(id) };
}
globalThis.EdProjectGrep = { grepLines, projectGrepJob };
})();
