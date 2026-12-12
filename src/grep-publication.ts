/* Translate search-owned line receipts into the same local transaction as
   document-edits-apply!, or one conditional save by the owning file backend.
   No Scheme value can supply a file, disk revision or splice here. */
(function () {
'use strict';
const Ed = globalThis.Ed, L = globalThis.L;
const refuse = (s: string): never => L.signal('user-error', s);
const MAX_FILES = 1000, MAX_ROWS = 10000, MAX_EDITS = 2048, MAX_UNITS = 2 * 1024 * 1024;

function planLine(file: EdGrepEditSource, row: EdGrepLineChange, ops: EdAppliedOp[]) {
  const { rope, format } = file, { n, raw, text, replacement } = row;
  const bad = (why: string) => refuse(`${Stack.displayPath(file.file)}:${n}: ${why}`);
  if (format?.binary || raw && format?.encoding.startsWith('utf-16')) bad('encoding does not match the search');
  const count = rope.newlines();
  if (!Number.isSafeInteger(n) || n < 1 || n > count + 1) bad('line no longer exists');
  const start = rope.lineStart(n), nl = n <= count;
  let end = nl ? rope.lineStart(n + 1) - 1 : rope.length;
  const keepCR = nl && end > start && rope.charCodeAt(end - 1) === 13;
  if (keepCR) end--;
  const bom = raw && n === 1 && format?.bom, skip = bom ? 1 : 0;
  // rg reports wire endings; project search returns decoded LF-indexed lines.
  const shownCR = !raw && keepCR, eol = !nl ? '' : raw && (format?.eol === 'crlf' || keepCR) ? '\r\n' : '\n';
  if (end - start !== text.length - skip - Number(shownCR) || shownCR && !text.endsWith('\r') ||
      bom && text[0] !== '\ufeff' || row.eol !== undefined && row.eol !== eol)
    bad('line or line ending is not what the search read');
  const original = rope.slice(start, end);
  if (original !== text.slice(skip, shownCR ? -1 : undefined)) bad('line is not what the search read');
  if (replacement === undefined || replacement === text) return;
  if (replacement.includes('\n') || replacement.includes('\0') || !replacement.isWellFormed()) bad('replacement must map to one text line');
  if (bom && replacement[0] !== '\ufeff') bad('the byte order mark cannot be edited');
  if (shownCR && !replacement.endsWith('\r')) bad('the original line ending cannot be changed');
  const put = replacement.slice(skip, shownCR ? -1 : undefined);
  if (nl && !keepCR && put.endsWith('\r')) bad('the original line ending cannot be changed');
  if (format?.encoding === 'latin-1' && /[^\u0000-\u00ff]/.test(put)) bad('replacement is not encodable in Latin-1');
  ops.push([start, original, put]);
}

Ed.prepareGrepPublication = async (result, files, ctx, done) => {
  if (result !== ctx.origin || result !== Ed.E.current || result !== Ed.E.sel?.buffer) return refuse('Edit the displayed grep result');
  if (files.length > MAX_FILES) return refuse(`Grep edit exceeds ${MAX_FILES} files`);
  let count = 0, edits = 0, units = 0;
  for (const { lines } of files) {
    if ((count += lines.length) > MAX_ROWS) return refuse('Too many grep result lines');
    for (const { text, replacement } of lines) if (replacement !== undefined && replacement !== text &&
        (++edits > MAX_EDITS || (units += text.length + replacement.length) > MAX_UNITS)) return refuse('Grep edit exceeds the undo budget');
  }
  let validatingTransaction = false;
  const sourceCtx: EdLifecycleContext = { ...ctx,
    check() { if (validatingTransaction && ctx.checkTransaction) ctx.checkTransaction(); else ctx.check(); },
  };
  const batches: { source: EdGrepEditSource; b: EdBuffer; ops: EdAppliedOp[] }[] = [];
  let disk: { source: EdGrepEditSource; ops: EdAppliedOp[] } | undefined, unopened: string | undefined;
  const identities = new Set<string>(), participants = new Set<EdBuffer>();
  let deadline = performance.now() + 4;
  const yieldTurn = async () => { await new Promise<void>(r => setTimeout(r, 0)); ctx.check(); deadline = performance.now() + 4; };
  for (const f of files) {
    ctx.check();
    const source = await f.proof.prepare(sourceCtx);
    ctx.check(); source.check();
    if (source.file !== f.file || !source.identity || identities.has(source.identity) || source.visitor && participants.has(source.visitor))
      return refuse(`${Stack.displayPath(f.file)}: wrong or duplicate grep target`);
    identities.add(source.identity);
    let last = 0;
    const ops: EdAppliedOp[] = [];
    for (const line of f.lines) {
      if (line.n <= last) return refuse(`${Stack.displayPath(f.file)}: ambiguous grep line`);
      last = line.n; planLine(source, line, ops);
      if (performance.now() >= deadline) { await yieldTurn(); source.check(); }
    }
    // Right to left: every offset belongs to the reviewed original text.
    ops.reverse();
    if (!ops.length) continue;
    if (source.visitor) {
      if (source.visitor.rope !== source.rope) return refuse(`${Stack.displayPath(f.file)}: source buffer changed`);
      participants.add(source.visitor); batches.push({ source, b: source.visitor, ops });
    } else if (files.length > 1) unopened ??= f.file;
    else if (source.commitUnopened) disk = { source, ops };
    else return refuse(`${Stack.displayPath(f.file)}: no checked save on this backend`);
    if (performance.now() >= deadline) await yieldTurn();
  }
  if (unopened) return refuse(`${Stack.displayPath(unopened)} is not open: no multi-file disk transaction. Visit the files and repeat the search to edit their buffers, or edit one file at a time. Nothing applied.`);
  const n = disk ? 1 : batches.length, ver = result.ver;
  const validate = (applied = false) => {
    sourceCtx.check();
    for (const batch of batches) batch.source.check(applied ? batch.ops.length : 0);
  };
  const validateTransaction = (applied = false) => {
    validatingTransaction = true;
    try { validate(applied); } finally { validatingTransaction = false; }
  };
  validate(); disk?.source.check();
  const describe = n === 1 ? Stack.displayPath((disk ?? batches[0]).source.file) : `${n} open files`;
  const question = !n ? undefined : disk ? `Save ${edits} edited grep line${edits === 1 ? '' : 's'} to ${describe}?` :
    `Apply ${edits} edited grep line${edits === 1 ? '' : 's'} to ${describe} in one undo step, leaving disk unchanged?`;
  return { question, async commit() {
    ctx.check();
    if (disk) {
      const { source, ops } = disk;
      source.check(); // The checked writer revalidates the file at dispatch.
      const image = source.rope.fork();
      for (const [pos, old, put] of ops) image.splice(pos, old.length, put);
      await source.commitUnopened!(image);
    } else if (n) {
      for (const { source } of batches) {
        await source.recheck(); ctx.check();
        if (performance.now() >= deadline) await yieldTurn();
      }
      Ed.applyWorkspaceOps(batches, result, validateTransaction, touched => {
        // A hook must not enlist another source or redirect the reviewed edit.
        for (const b of touched) if (!participants.has(b)) return refuse(`${Stack.displayPath(b.file ?? b.name)}: hook edited an unapproved grep target`);
        validateTransaction(true);
      });
    }
    if (Ed.bufferLive(result) && result.ver === ver) done();
    return [edits, n, L.intern(disk ? 'disk' : 'buffer')];
  } };
};
})();
