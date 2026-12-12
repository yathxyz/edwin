// Node 24: for m in direct gen; do node --random-seed=1 --no-concurrent-recompilation test/lsp-writes-bench.mts "$m"; done
import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { bodyProject } from './lsp-body-project.mts';
import type { FakeProc } from './fake-proc.mts';
import type { Edwin } from './headless.mts';
import { FAKE } from './lsp-xref-server.mts';

const [mode, ...rest] = process.argv.slice(2), pilot = rest.length === 1 && rest[0] === '--pilot';
assert.ok((mode === 'direct' || mode === 'gen') && (!rest.length || pilot), 'expected direct|gen [--pilot]');
const f = await bodyProject(mode), { Ed, E, L, put } = f;
const warmup = pilot ? 0 : 4, samples = pilot ? 1 : 21, size = { cols: 120, rows: 40 };
const now = () => performance.now();
const fresh = () => ({ wall: 0, draw: 0, model: 0, render: 0, fs: 0, delay: 0, keySend: 0,
  sent: 0, parsed: 0, method: '', params: undefined as Edwin, requests: 0, start: 0 });
type Sample = ReturnType<typeof fresh>;
let active: Sample | undefined;
const rows = new Map<string, number[][]>();

// Real verified files: include the cost of the local source/identity reads in wall time;
// observe it separately rather than folding stat/realpath into the server round trip.
const files = Ed.host.files;
files.stamp = (p: string) => {
  const s = statSync(p, { bigint: true, throwIfNoEntry: false });
  return s?.isFile() ? `${s.dev}:${s.ino}:${s.mtimeNs}:${s.size}` : null;
};
for (const name of ['read', 'readRegular', 'exists', 'truename', 'stamp']) {
  const read = files[name].bind(files);
  files[name] = (...args: unknown[]) => {
    const s = active;
    if (!s) return read(...args);
    const begin = now();
    try { return read(...args); } finally { s.fs += now() - begin; }
  };
}
// onSend runs immediately after the write to the real child pipe. The fake server emits
// only responses, and we assert exactly one request per sample. Include client framing
// and JSON parsing of the last stdout chunk in the RPC column (not just child CPU).
f.trace.onSend = m => {
  if (!active || !('id' in m) || !m.method) return;
  active.sent = now(); active.keySend = active.wall + active.sent - active.start;
  active.method = m.method; active.params = m.params; active.requests++;
};
const proc: FakeProc = Ed.host.proc, spawn = proc.spawn;
proc.spawn = (argv, opts, on) => spawn(argv, opts, (kind, data) => {
  on(kind, data);
  if (kind === 'out' && active?.sent) active.parsed = now();
});
const render = Ed.hooks.renderModel;
Ed.hooks.renderModel = (frame: Edwin) => {
  const s = active;
  if (!s) return render(frame);
  const begin = now();
  try { return render(frame); } finally { s.render += now() - begin; }
};
const frame = Ed.makeFrame(null, { backend: { size: () => size, draw() { if (active) active.draw = now(); } } });
frame.focused = true;
const keys = async (...ks: string[]) => { for (const k of ks) Ed.feedKey(k, true); await Ed.whenIdle(); };

// For a prompt, time command key -> rendered prompt/idle and actual response keys ->
// rendered result/idle. All key processing is charged; there is no human think time,
// polling interval or test assertion in either measured phase.
async function phase(s: Sample, ...ks: string[]) {
  active = s;
  let last = s.start = now();
  const tick = () => { const t = now(); s.delay = Math.max(s.delay, t - last - 1); last = t; };
  const timer = setInterval(tick, 1);
  try { await keys(...ks); } finally { tick(); clearInterval(timer); active = undefined; }
  assert.ok(s.draw >= s.start && s.draw <= last, `${ks.at(-1)} did not draw`);
  s.model = s.wall + s.draw - s.start;
  s.wall += last - s.start;
}
async function run(command: string, method: string, prompt?: 'rename' | 'pick') {
  const s = fresh();
  await phase(s, `<cmd:${command}>`);
  if (prompt === 'rename') {
    assert.match(E.mini?.prompt ?? '', /^Rename/, E.echo);
    assert.equal(E.minibuf.text, 'tiny');
    await phase(s, 'DEL', 'DEL', 'DEL', 'DEL', ...'blue', 'RET');
  } else if (prompt === 'pick') {
    assert.equal(E.mini?.prompt, 'Code action: ', E.echo);
    await phase(s, 'RET');
  }
  assert.equal(E.running, 0, `${command}: command still running`);
  assert.equal(s.requests, 1, `${command}: ${E.echo}`);
  assert.equal(s.method, `textDocument/${method}`, command);
  assert.ok(s.parsed >= s.sent && s.draw >= s.parsed, `${command}: no final reply/draw`);
  return s;
}
function record(rep: number, name: string, s: Sample, visible: string) {
  // Check the actual model, not just E.echo or a draw which may have shown only a picker.
  const model = frame.lastModel, win = model.windows.find((w: Edwin) => w.selected);
  assert.equal(win?.buffer, E.current.name);
  assert.ok(model.lines.slice(win.y, win.y + win.h - 1).some((row: { text: string }[]) =>
    row.map(seg => seg.text).join('').includes(visible)), `${name}: result not rendered: ${visible}`);
  if (rep < 0) return;
  const r = rows.get(name) ?? [];
  r.push([s.wall, s.keySend, s.parsed - s.sent, s.fs, s.delay, s.render, s.model]); rows.set(name, r);
}
const range = (line: number, a: number, z: number) => ({ start: { line, character: a }, end: { line, character: z } });
const edit = (line: number, a: number, old: string, newText: string) => ({ range: range(line, a, a + old.length), newText });
const undo = () => keys('<cmd:undo>');

try {
  const answers = put('answers.json', '{}');
  const answer = (method: string, result: unknown) => writeFileSync(answers, JSON.stringify({ [`textDocument/${method}`]: { result } }));
  L.evalText(`(define-language fake-mode "Fake" :files '("\\\\.fake$"))`);
  Ed.lsp.define('write-bench', ['fake-mode', 'python-mode'], [process.execPath, put('server.cjs', FAKE), put('rpc.log', ''), answers,
    JSON.stringify({ renameProvider: true, codeActionProvider: true, documentFormattingProvider: true, documentRangeFormattingProvider: true })]);

  // Ordinary workspace writes: every command must change BOTH already-open, synced
  // local sources. The edits address different columns in the two files. No fake plans.
  const touched = [1, 299, 701, 999];
  const ordinary = (index: number) => {
    const prefix = index ? 'consume(' : 'let ', suffix = index ? ', item);' : ' = item;';
    const lines = Array.from({ length: 1_000 }, (_, i) => !i ? "import {z, a} from 'tools';" :
      touched.includes(i) ? prefix + 'tiny' + suffix : `// source ${index}, row ${i}`);
    const text = lines.join('\n'), file = put(`source${index}.fake`, text);
    const b = L.call('find-file', [file]);
    return { b, file, text, uri: Ed.lsp.uri(file), prefix, suffix };
  };
  const other = ordinary(1), origin = ordinary(0), session = Ed.lsp.sessionOf(origin.b);
  assert.ok(session, E.echo); await Ed.lsp.ready(session);
  for (const doc of [origin, other]) {
    assert.equal(Ed.lsp.sessionOf(doc.b), session);
    await f.until(() => f.sent('textDocument/didOpen', doc.uri).length, doc.file);
    assert.equal(f.sent('textDocument/didOpen', doc.uri)[0].textDocument?.text, doc.text);
  }
  await keys('ESC');
  for (const [command, method, kind] of [
    ['eglot-rename', 'rename', ''], ['eglot-code-actions', 'codeAction', 'refactor.rewrite'],
    ['eglot-code-action-quickfix', 'codeAction', 'quickfix'], ['eglot-code-action-organize-imports', 'codeAction', 'source.organizeImports'],
  ] as const) {
    const organize = kind === 'source.organizeImports', pick = kind === 'refactor.rewrite';
    const workspace = { changes: Object.fromEntries([origin, other].map(d => [d.uri, organize ? [edit(0, 8, 'z, a', 'a, z')] :
      touched.map(line => edit(line, d.prefix.length, 'tiny', 'blue'))])) };
    const action = { title: 'Apply checked edit', kind, edit: workspace, isPreferred: true };
    answer(method, !kind ? workspace : pick ? [{ title: 'Skip', kind, edit: { changes: {} } }, action] : [action]);
    for (let rep = -warmup; rep < samples; rep++) {
      Ed.lsp.flush(other.b); Ed.lsp.flush(origin.b);
      origin.b.pt = origin.text.indexOf('tiny') + 1;
      const s = await run(command, method, !kind ? 'rename' : pick ? 'pick' : undefined);
      assert.equal(s.params.textDocument.uri, origin.uri);
      if (!kind) assert.equal(s.params.newName, 'blue');
      else assert.deepEqual(s.params.context.only, pick ? undefined : [kind]);
      for (const d of [origin, other]) assert.equal(d.b.text,
        organize ? d.text.replace('z, a', 'a, z') : d.text.replaceAll('tiny', 'blue'), `${command}: ${d.b.name}: ${E.echo}`);
      record(rep, command, s, organize ? "import {a, z} from 'tools';" : origin.prefix + 'blue' + origin.suffix);
      // Reset through the real undo history, outside the timer; one undo per changed source.
      await undo(); Ed.setWindowBuffer(other.b); await undo(); Ed.setWindowBuffer(origin.b);
      for (const d of [origin, other]) assert.equal(d.b.text, d.text, 'one undo restores each source');
    }
  }
  for (const d of [origin, other]) assert.equal(readFileSync(d.file, 'utf8'), d.text);

  // Formatting's editable surface is the focused code body, not the Markdown file. The
  // owner includes prose and physical quote prefixes which the server does not receive.
  const body = Array.from({ length: 128 }, (_, i) => `value_${i}=${i}`);
  const noteText = (lines: string[]) => ['Before', '> ~~~python', ...lines.map(l => '> ' + l), '> ~~~', 'After', ''].join('\n');
  const original = noteText(body), noteFile = put('note.md', original), note = L.call('find-file', [noteFile]);
  note.pt = original.indexOf('value_0');
  await keys('<cmd:markdown-edit-code-body>');
  const view = E.current;
  assert.notEqual(view, note, E.echo); assert.equal(view.text, body.join('\n'));
  await keys('<cmd:eglot>');
  const doc = await f.opened('python');
  assert.equal(doc.text, view.text);
  for (const region of [false, true]) {
    const command = region ? 'eglot-format-region' : 'eglot-format-buffer', method = region ? 'rangeFormatting' : 'formatting';
    const changed = region ? [0] : [0, 63, 127], formatted = body.slice();
    answer(method, changed.map(i => edit(i, body[i].indexOf('='), '=', ' = ')));
    for (const i of changed) formatted[i] = body[i].replace('=', ' = ');
    for (let rep = -warmup; rep < samples; rep++) {
      view.pt = body[0].indexOf('=');
      view.markActive = region; view.mark = region ? view.pt + 1 : null;
      const s = await run(command, method);
      assert.equal(s.params.textDocument.uri, doc.uri);
      assert.deepEqual(s.params.range, region ? range(0, body[0].indexOf('='), body[0].indexOf('=') + 1) : undefined);
      assert.equal(view.text, formatted.join('\n'), E.echo); assert.equal(note.text, noteText(formatted), E.echo);
      record(rep, command, s, formatted[0]);
      await undo(); assert.equal(note.text, original, 'one undo restores owner'); assert.equal(view.text, body.join('\n'));
    }
  }
  assert.equal(readFileSync(noteFile, 'utf8'), original);
  console.log(`${mode} ${process.version} ${pilot ? 'pilot' : 'p95'} ms, ${samples} samples after ${warmup} warmups, 120x40 model; two 1,000-line synced files / 128-line quoted fence`);
  console.log('command                                wall  key-send      rpc  file-io    delay   render key-model');
  for (const [command, values] of rows) {
    assert.equal(values.length, samples);
    const p = values[0].map((_, j) => values.map(v => v[j]).sort((a, b) => a - b)[Math.ceil(.95 * samples) - 1]);
    console.log(`${command.padEnd(35)} ${p.map(n => n.toFixed(3).padStart(8)).join(' ')}`);
  }
} finally {
  active = undefined;
  L.evalText('(global-auto-revert-mode 0)'); // visiting stamped files arms a recurring poll
  await f.close(); frame.destroy();
}
