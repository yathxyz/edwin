/* Resolve search-owned rows into the same local transaction as document-edits-apply!.
   A missing visitor is opened only after the person reviews the count. Neither
   the results buffer nor Scheme supplies a file, disk revision or splice. */
(function () {
'use strict';
const Ed = globalThis.Ed, L = globalThis.L;
const refuse = (s: string): never => L.signal('user-error', s);
const MAX_ROWS = 10000, MAX_EDITS = 2048, MAX_UNITS = 2 * 1024 * 1024;
const MAX_NEW_BUFFER_UNITS = 64 * 1024 * 1024;
const ASK_BEFORE_READS = 100;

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
  // Keep the search identity and checked visit operation, not a second file image.
  const pending: { file: string; identity: string; visit: NonNullable<EdGrepEditSource['visit']>; ops: EdAppliedOp[] }[] = [];
  let newUnits = 0;
  const identities = new Set<string>(), participants = new Set<EdBuffer>();
  let deadline = performance.now() + 4;
  const yieldTurn = async () => { await new Promise<void>(r => setTimeout(r, 0)); ctx.check(); deadline = performance.now() + 4; };
  function bind(source: EdGrepEditSource, ops: EdAppliedOp[]) {
    const b = source.visitor;
    if (!b || source.rope !== b.rope || participants.has(b))
      return refuse(`${Stack.displayPath(source.file)}: wrong or duplicate visiting buffer`);
    participants.add(b); batches.push({ source, b, ops });
  }
  // Count by indexed path for the question only. Authority still comes from
  // each search proof; a different visitor cannot inherit this decision.
  const listed = files.length > ASK_BEFORE_READS ? files.map(f => Ed.bufferAtFile(f.file, false)) : [];
  const missing = listed.reduce((n, b) => n + Number(!b), 0);
  const askFirst = missing > ASK_BEFORE_READS;
  async function prepareOne(f: EdGrepEditFile, i: number) {
    ctx.check();
    const source = await f.proof.prepare(sourceCtx);
    ctx.check(); source.check();
    if (askFirst && source.visitor !== listed[i])
      return refuse(`${Stack.displayPath(f.file)}: visiting buffer changed since the question`);
    if (source.file !== f.file || !source.identity || identities.has(source.identity))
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
    if (!ops.length) return;
    if (source.visitor) bind(source, ops);
    else {
      if (!source.visit) return refuse(`${Stack.displayPath(f.file)}: no checked background visit on this backend`);
      if ((newUnits += source.rope.length) > MAX_NEW_BUFFER_UNITS)
        return refuse('New grep buffers exceed the text budget (64 Mi UTF-16 units); narrow the search');
      pending.push({ file: f.file, identity: source.identity, visit: source.visit, ops });
    }
    if (performance.now() >= deadline) await yieldTurn();
  }
  const ver = result.ver;
  const validate = (applied = false) => {
    sourceCtx.check();
    for (const batch of batches) batch.source.check(applied ? batch.ops.length : 0);
  };
  const validateTransaction = (applied = false) => {
    validatingTransaction = true;
    try { validate(applied); } finally { validatingTransaction = false; }
  };
  async function preflight() {
    for (let i = 0; i < files.length; i++) await prepareOne(files[i], i);
    validate();
  }
  if (!askFirst) await preflight();
  const n = askFirst ? files.length : batches.length + pending.length;
  const describe = n === 1 ? `1 buffer (${Stack.displayPath(files[0].file)})` : `${n} buffers`;
  const visits = askFirst ? missing : pending.length;
  const prefix = visits ? `Visit ${visits} unopened file${visits === 1 ? '' : 's'} in the background${askFirst ? ' (large batch)' : ''}. ` : '';
  const question = !n ? undefined : `${prefix}Apply ${edits} edited grep line${edits === 1 ? '' : 's'} to ${describe} in one undo step, leaving disk unchanged?`;
  return { question, async commit() {
    ctx.check();
    if (askFirst) await preflight();
    const cleanups: (() => void)[] = [];
    let active = true;
    const discard = () => {
      active = false;
      while (cleanups.length) try { cleanups.pop()!(); } catch (e) { Ed.reportError(e); }
    };
    const created = (retire: () => void) => {
      cleanups.push(retire);
      if (!active) void Promise.resolve().then(discard);
    };
    if (visits) ctx.onCancel(() => {
      active = false;
      // A synchronous visit hook can cancel its caller. Release the checked
      // installation guard before attempting to unregister its private buffer.
      void Promise.resolve().then(discard);
    });
    try {
      for (const { file, identity, visit, ops } of pending) {
        ctx.check();
        const source = await visit(created);
        ctx.check(); source.check();
        if (source.file !== file || source.identity !== identity)
          return refuse(`${Stack.displayPath(file)}: checked visit is not the searched file`);
        bind(source, ops);
        if (performance.now() >= deadline) await yieldTurn();
      }
      // Later visits run normal file hooks. Recheck every participant after
      // the last such hook and before admitting the first text splice.
      for (const { source } of batches) {
        await source.recheck(); ctx.check();
        if (performance.now() >= deadline) await yieldTurn();
      }
      Ed.applyWorkspaceOps(batches, result, validateTransaction, touched => {
        // A hook must not enlist another source or redirect the reviewed edit.
        for (const b of touched) if (!participants.has(b)) return refuse(`${Stack.displayPath(b.file ?? b.name)}: hook edited an unapproved grep target`);
        validateTransaction(true);
      });
      cleanups.length = 0; // Publication transferred the visitors to the person.
    } finally { discard(); }
    if (Ed.bufferLive(result) && result.ver === ver) done();
    return [edits, n];
  } };
};
})();
