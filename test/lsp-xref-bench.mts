// Node 24: for m in direct gen; do node --random-seed=1 --no-concurrent-recompilation test/lsp-xref-bench.mts "$m"; done
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { bodyProject } from './lsp-body-project.mts';
import type { FakeProc } from './fake-proc.mts';
import { FAKE } from './lsp-xref-server.mts';

const [mode, ...rest] = process.argv.slice(2);
assert.ok((mode === 'direct' || mode === 'gen') && !rest.length, 'expected direct or gen');
const f = await bodyProject(mode);
const { Ed, E, L, put, trace } = f;
const warmup = 4, samples = 21, size = { cols: 120, rows: 40 };
const key = async (k: string) => { Ed.feedKey(k, true); await Ed.whenIdle(); };
const next = '<cmd:xref-next-page>';
const targets = [
  ['definition', 'xref-find-definitions', 'd', 8_781],
  ['implementation', 'eglot-find-implementation', '<cmd:eglot-find-implementation>', 7_213],
  ['declaration', 'eglot-find-declaration', '<cmd:eglot-find-declaration>', 4_317],
  ['typeDefinition', 'eglot-find-typeDefinition', '<cmd:eglot-find-typeDefinition>', 9_013],
] as const;

// Observe the real child pipe and the real model handed to the backend; neither is replaced by a simulated reply.
const clock = () => performance.now();
const fresh = () => ({ method: '', sent: 0, requests: 0, first: 0, last: 0, parsed: 0, page: 0, draw: 0 });
let active: ReturnType<typeof fresh> | undefined;
// Bracket the start of actual page conversion. Wall time from the final pipe chunk
// also includes JSON-RPC parsing and yielding to input before converting any rows.
const documentAt = Ed.lsp.documentAt;
Ed.lsp.documentAt = (buffer: unknown, offset: number) => {
  const pin = documentAt(buffer, offset);
  const request = pin.request;
  pin.request = async function (...args: unknown[]) {
    const stream = await request.apply(this, args);
    if (stream) {
      const pull = stream.pull;
      stream.pull = (budget: number) => { if (active) active.page = clock(); return pull.call(stream, budget); };
    }
    return stream;
  };
  return pin;
};
const hostProc: FakeProc = Ed.host.proc, spawn = hostProc.spawn;
hostProc.spawn = (argv, opts, on) => spawn(argv, opts, (kind, data) => {
  if (kind === 'out' && active?.sent) { active.last = clock(); active.first ||= active.last; }
  on(kind, data);
  if (kind === 'out' && active?.sent) active.parsed = clock();
});
trace.onSend = m => {
  if (active && 'id' in m && m.method) { active.sent = clock(); active.method = m.method; active.requests++; }
};
const frame = Ed.makeFrame(null, { backend: { size: () => size, draw() { if (active) active.draw = clock(); } } });
frame.focused = true;
const series = new Map<string, number[][]>();
async function sample(name: string, k: string, record: boolean, method?: string) {
  const s = active = fresh();
  const begin = clock();
  Ed.feedKey(k, true);
  // Called in a Promise continuation. Node drains the command's microtasks before this nextTick,
  // but cannot run a timer or deliver child stdout first. Timing feedKey's return alone only times enqueue.
  const turn = new Promise<number>(resolve => process.nextTick(() => resolve(clock())));
  await Ed.whenIdle();
  const end = clock(), dispatch = Math.min(end, await turn) - begin;
  active = undefined;
  assert.equal(E.running, 0, `${name}: command still running`);
  assert.ok(s.draw >= begin && s.draw <= end, `${name}: no model published before idle`);
  assert.equal(frame.lastModel.title, E.current.name, name);
  assert.equal(s.requests, method ? 1 : 0, `${name}: unexpected request count; ${E.echo}`);
  if (method) {
    assert.equal(s.method, `textDocument/${method}`, name);
    assert.ok(s.sent >= begin && s.last >= s.first && s.first >= s.sent && s.draw >= s.last, name);
  }
  if (record) {
    let rows = series.get(name);
    if (!rows) series.set(name, rows = []);
    rows.push([dispatch, ...(method ? [s.sent - begin, s.first - s.sent, s.last - s.first, s.parsed - s.last, s.page - s.parsed] : []),
      s.draw - (s.page || begin), s.draw - begin]);
  }
}
try {
  const script = put('server.cjs', FAKE), log = put('log', ''), answers = put('answers.json', '{}');
  L.evalText(`(define-language fake-mode "Fake" :files '("\\\\.fake$"))`);
  const caps = Object.fromEntries([...targets.map(([kind]) => kind), 'references'].map(k => [k + 'Provider', true]));
  Ed.lsp.define('xref-bench', ['fake-mode'], [process.execPath, script, log, answers, JSON.stringify(caps)]);
  const rows = Array.from({ length: 10_000 }, (_, i) => `row_${String(i).padStart(5, '0')} = ${i % 2 ? 'use' : 'ref'}`);
  const text = rows.join('\n'), file = put('source.fake', text), col = rows[0].indexOf('ref'), origin = 9_999;
  const at = (line: number) => line * (rows[0].length + 1) + col;
  const uri = Ed.lsp.uri(file);
  const loc = (line: number) => ({ uri, range: { start: { line, character: col }, end: { line, character: col + 3 } } });
  writeFileSync(answers, JSON.stringify(Object.fromEntries(targets.map(([kind, , , line]) => [`textDocument/${kind}`, { result: loc(line) }]))));
  const b = L.call('find-file', [file]), session = Ed.lsp.sessionOf(b);
  assert.ok(session, E.echo);
  await Ed.lsp.ready(session);
  assert.equal((await f.opened('fake')).text, text);
  await key('ESC');
  b.pt = at(origin);
  const landed = (line: number) => {
    assert.equal(E.current, b, E.echo); assert.equal(b.pt, at(line), E.echo);
  };
  landed(origin);
  for (let rep = -warmup; rep < samples; rep++) {
    for (const [kind, name, k, line] of targets) {
      if (kind === 'definition') await key('g'); // time the final key of the sequence
      await sample(name, k, rep >= 0, kind);
      landed(line);
      if (kind === 'definition') await sample('xref-go-back', 'C-t', rep >= 0);
      else await key('C-t');
      landed(origin);
    }
  }
  const count = 5_000, page = 16, refLine = (i: number) => 2 * i;
  writeFileSync(answers, JSON.stringify({ 'textDocument/references': { result: Array.from({ length: count }, (_, i) => loc(refLine(i))) } }));
  const verifyPage = (start: number) => {
    const x = E.current;
    assert.equal(x.name, '*xref*', E.echo);
    const lines = [...(x.text as string).matchAll(/^ *(\d+):/gm)].map(m => Number(m[1]));
    assert.deepEqual(lines, Array.from({ length: Math.min(page, count - start) }, (_, i) => refLine(start + i) + 1));
    assert.equal(Number(/^ *(\d+):/.exec(x.text.slice(x.pt))?.[1]), lines[0], 'first row selected');
  };
  for (let rep = -warmup; rep < samples; rep++) {
    await key('g');
    await sample('xref-find-references', 'r', rep >= 0, 'references');
    verifyPage(0);
    const list = E.sel;
    await sample('xref-next-page', next, rep >= 0);
    verifyPage(page);
    let shown = page;
    if (rep === samples - 1) {
      // Outside the timing series, verify all 5,000 locations exactly once, including the short last page.
      for (let first = 2 * page; first < count; first += page) {
        await sample('xref-next-page', next, false); verifyPage(first); shown = first;
      }
    }
    await sample('xref-show-location-at-point', 'o', rep >= 0);
    assert.equal(E.sel, list, E.echo); assert.equal(b.pt, at(refLine(shown)), E.echo);
    await key('j');
    await sample('xref-goto-xref', 'RET', rep >= 0);
    landed(refLine(shown + 1));
    await key('C-t'); landed(origin);
  }
  console.log(`${mode} p95 ms, ${samples} samples after ${warmup} warmups; 10,000 lines / 5,000 refs / ${page} per page`);
  console.log('command                         dispatch  key-write  write-first  first-last  last-parse  parse-page  page/local-draw  key-draw');
  for (const [name, values] of series) {
    assert.equal(values.length, samples);
    const p = values[0].map((_, j) => values.map(v => v[j]).sort((a, b) => a - b)[Math.ceil(.95 * samples) - 1].toFixed(3));
    if (p.length === 3) p.splice(1, 0, '-', '-', '-', '-', '-');
    console.log(`${name.padEnd(30)} ${p.map(v => v.padStart(9)).join(' ')}`);
    if (name === 'xref-find-references') {
      // Unlike independent percentile columns these phases add to the measured p95 wall time.
      const ranked = values.slice().sort((a, b) => a.at(-1)! - b.at(-1)!);
      const sample = ranked[Math.ceil(.95 * samples) - 1];
      console.log('  phases of p95 wall sample: ' + sample.slice(1).map(n => n.toFixed(3)).join(' '));
    }
  }
} finally { active = undefined; await f.close(); frame.destroy(); }
