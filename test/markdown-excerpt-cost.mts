import assert from 'node:assert/strict';
import type { Edwin, HeadlessEdwin } from './headless.mts';

export const lines = 5_000, fences = 200;
const editedFence = 100, bodyRows = 96, changedRows = 8, comment = ';; ';
const siblingSizes = new Map([[1, 16], [47, 24], [142, 20], [199, 12]]);
const proseKey = 'x', mappedKey = 'M-;';
export const coldRows = bodyRows - changedRows;
export const workloads = ['prose', 'mapped'] as const;
export type Workload = typeof workloads[number];

function note() {
  const rows: string[] = [], commented: string[] = [];
  let offset = 0;
  function row(text: string, next = text) {
    rows.push(text); commented.push(next); offset += text.length + 1;
  }
  const siblings: { index: number; point: number; opener: number; text: string }[] = [];
  let mapped: { point: number; opener: number; close: number; end: number; text: string; edited: string; mark: number } | undefined;
  for (let i = 0; i < fences; i++) {
    row(`## Section ${i + 1}`);
    row('');
    const active = i === editedFence, prefix = active ? '> > ' : '> ';
    const opener = offset;
    row(prefix + '```scheme');
    const point = offset + prefix.length;
    const code: string[] = [], updated: string[] = [];
    for (let j = 0, size = active ? bodyRows : siblingSizes.get(i) ?? 4; j < size; j++) {
      const text = active ? j < changedRows ? `  (list ${j})` : `;cold row ${j}` : `(list ${i} ${j} "café")`;
      const next = active && j < changedRows ? '  ' + comment + text.slice(2) : text;
      // Compact quotes and optional leading space should survive, not be restyled.
      const physicalPrefix = !active && j % 3 === 1 ? '>' : !active && j % 3 === 2 ? ' > ' : prefix;
      row(physicalPrefix + text, physicalPrefix + next);
      code.push(text); updated.push(next);
    }
    const close = offset;
    row(prefix + '```');
    if (active) mapped = { point, opener, close, end: offset, text: code.join('\n'), edited: updated.join('\n'),
      mark: code.slice(0, changedRows).join('\n').length + 1 };
    else if (siblingSizes.has(i)) siblings.push({ index: i, point, opener, text: code.join('\n') });
    row('');
    for (let j = 0; j < 14; j++) row(`Ordinary prose about café notes, paragraph ${j + 1} of section ${i + 1}.`);
  }
  while (rows.length < lines - 1) row(`Ordinary prose after every fence, paragraph ${rows.length + 1}.`);
  const prosePoint = offset + 'The final '.length;
  row('The final paragraph is outside the quoted code.');
  assert.equal(rows.length, lines);
  assert.ok(mapped);
  const text = rows.join('\n');
  return { text, prosePoint, proseEdited: text.slice(0, prosePoint) + proseKey + text.slice(prosePoint),
    mapped, mappedEdited: commented.join('\n'), siblings };
}

export async function excerptCostFixture(ed: HeadlessEdwin) {
  const { Ed, E, L, keys, eval: ev } = ed, data = note();
  const source = Ed.getBufferCreate('excerpt-cost.md');
  Ed.setWindowBuffer(source); source.text = data.text;
  const main = E.sel;
  ev('(markdown-mode) (evil-emacs-state) (set! corfu-auto #f)');
  source.pt = data.mapped.point;
  await keys('<cmd:markdown-edit-code-body>');
  const view = E.current, pane = E.sel;
  assert.ok(pane !== main && main.buffer === source && view !== source, E.echo);
  assert.equal(view.text, data.mapped.text);
  ev('(evil-emacs-state)');
  const siblings = data.siblings.map(info => {
    const buffer = Ed.makeFenceExcerpt(source, info.point, `*Cost sibling ${info.index}*`);
    const window = Ed.splitWindow(main, 'right');
    Ed.setWindowBuffer(buffer, window);
    return { ...info, buffer, window };
  });
  assert.equal(source.rope.newlines(), lines - 1);
  await Ed.whenIdle();

  function check(state?: Workload) {
    const expected = state === 'prose' ? data.proseEdited : state === 'mapped' ? data.mappedEdited : data.text;
    // Compare the entire owner without flattening and warming its Rope for the next command.
    assert.ok(source.rope.slice() === expected, 'exact note bytes, including quote prefixes and both delimiters');
    assert.equal(view.text, state === 'mapped' ? data.mapped.edited : data.mapped.text, 'edited view bytes');
    for (const { index, point, opener, text, buffer, window } of siblings) {
      const wanted = point + (state === 'mapped' && opener > data.mapped.close ? changedRows * comment.length : 0);
      assert.equal(window.buffer, buffer, `sibling ${index} stays displayed`);
      assert.equal(buffer.text, text, `sibling ${index} logical bytes`);
      assert.equal(Ed.excerptSourcePoint(buffer, 0), wanted, `sibling ${index} source offset`);
    }
  }
  check();
  function prepare(workload: Workload) {
    Ed.selectWindow(workload === 'prose' ? main : pane);
    if (workload === 'prose') source.pt = data.prosePoint;
    else { view.pt = 0; L.call('set-mark', [data.mapped.mark + 1]); }
  }
  function run(workload: Workload) { return keys(workload === 'prose' ? proseKey : mappedKey); }
  function checkEdit(workload: Workload, before: number) {
    check(workload);
    const changes = source.log.filter((e: { v: number }) => e.v > before);
    assert.equal(changes.length, workload === 'mapped' ? changedRows : 1, 'source published distinct splices for this command');
    if (workload === 'mapped') {
      assert.ok(changes.every((e: { del: string; ins: string }) => e.del === '' && e.ins === comment), 'comment-line inserted one comment per selected logical row');
    }
  }
  async function undo() {
    Ed.selectWindow(main);
    await keys('<cmd:undo>');
    check();
  }
  return { source, view, siblings, prepare, run, checkEdit, undo, target: data.mapped };
}

type Fixture = Awaited<ReturnType<typeof excerptCostFixture>>;
type Candidate = { pos: number };
type Rows = { end: number; read: (pos: number) => unknown; previous: (pos: number) => number };
type BabelProbe = {
  fenceCandidate(line: string, pos: number, next: number): Candidate | null;
  fenceDelimiters(candidates: Iterable<Candidate>, from: number, rows: Rows, ...args: unknown[]): unknown;
  fenceLinePrefix(line: string, prefix: string, ...args: unknown[]): unknown;
};
type RopeProbe = { fork(): RopeProbe; length: number; ch: string[] };

// Collect work separately from wall timings. These wrappers are scoped to one key; they
// observe the production paths without adding editor counters or replacing any behavior.
export async function measureExcerptWork(ed: HeadlessEdwin, fixture: Fixture, workload: Workload) {
  const { source, view, siblings, target, prepare, run, checkEdit } = fixture;
  prepare(workload);
  const ownerVersion = source.ver, untouched = siblings.map(({ buffer }) => buffer);
  if (workload === 'prose') untouched.push(view);
  const versions = untouched.map(buffer => buffer.ver);
  const activePrefix = ed.Ed.excerptBounds(view).prefix, siblingPrefix = ed.Ed.excerptBounds(siblings[0].buffer).prefix;
  assert.notEqual(activePrefix, siblingPrefix, 'distinct prefixes let the probes separate active and sibling projections');
  const stats = {
    fullFenceScans: 0, candidateRows: 0, candidateVisits: 0, unrelatedCandidateVisits: 0,
    containerRowReads: 0, unrelatedContainerReads: 0, sourceForks: 0, sourceForkChunks: 0,
    activePrefixReads: 0, coldPrefixReads: 0, siblingPrefixReads: 0, untouchedGenerationBumps: 0,
  };
  const isUnrelated = (pos: number) => workload === 'prose' || pos < target.opener || pos >= target.end + changedRows * comment.length;
  // The host installs this API in the headless image, outside the test program's types.
  const globals = globalThis as unknown as { EdBabelCore: BabelProbe };
  const babel = globals.EdBabelCore;
  const { fenceCandidate, fenceDelimiters, fenceLinePrefix } = babel;
  const rope: RopeProbe = source.rope, prototype: RopeProbe = Object.getPrototypeOf(rope), fork = prototype.fork;
  ed.eval('(markdown-reset-stats)');
  babel.fenceCandidate = (line, pos, next) => {
    stats.candidateRows++;
    return fenceCandidate(line, pos, next);
  };
  babel.fenceDelimiters = (candidates, from, rows, ...args) => {
    function* countedCandidates() {
      for (const c of candidates) {
        stats.candidateVisits++;
        if (isUnrelated(c.pos)) stats.unrelatedCandidateVisits++;
        yield c;
      }
    }
    return fenceDelimiters(countedCandidates(), from, {
      end: rows.end,
      read(pos) {
        stats.containerRowReads++;
        if (isUnrelated(pos)) stats.unrelatedContainerReads++;
        return rows.read(pos);
      },
      previous(pos) {
        const row = rows.previous(pos);
        stats.containerRowReads++;
        if (isUnrelated(row)) stats.unrelatedContainerReads++;
        return row;
      },
    }, ...args);
  };
  babel.fenceLinePrefix = (line, prefix, ...args) => {
    if (prefix === siblingPrefix) stats.siblingPrefixReads++;
    if (prefix === activePrefix) {
      stats.activePrefixReads++;
      if (line.startsWith(activePrefix + ';cold')) stats.coldPrefixReads++;
    }
    return fenceLinePrefix(line, prefix, ...args);
  };
  prototype.fork = function (this: RopeProbe) {
    const result = fork.call(this);
    if (this === rope || this.length >= rope.length) {
      stats.sourceForks++;
      if (result.ch !== this.ch) stats.sourceForkChunks += result.ch.length;
    }
    return result;
  };
  try { await run(workload); }
  finally {
    prototype.fork = fork;
    Object.assign(babel, { fenceCandidate, fenceDelimiters, fenceLinePrefix });
  }
  const scanCounter = ed.L.arr(ed.eval('(markdown-stats)')).find((p: Edwin) => p.car.name === 'fence-scans');
  stats.fullFenceScans = scanCounter.cdr;
  stats.untouchedGenerationBumps = untouched.filter((buffer, i) => buffer.ver !== versions[i]).length;
  checkEdit(workload, ownerVersion);
  return stats;
}
