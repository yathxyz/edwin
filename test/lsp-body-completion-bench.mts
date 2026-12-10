// Node 24: node --random-seed=1 --no-concurrent-recompilation test/lsp-body-completion-bench.mts direct|gen
import assert from 'node:assert/strict';
import { bodyProject } from './lsp-body-project.mts';

const [mode, ...rest] = process.argv.slice(2);
assert.ok((mode === 'direct' || mode === 'gen') && !rest.length, 'expected direct or gen');

const count = 4_096, active = count / 2, last = count - 2;
const lines = Array.from({ length: count }, (_, i) => `value_${i} = ${i}  # code ${i}`);
const typed = 'result = ppr';
lines[active] = typed + '()';
lines[last] = '# before completion';
const range = (line: number, start: number, end: number) => ({
  start: { line, character: start }, end: { line, character: end },
});
const mainEdit = { range: range(active, 'result = '.length, typed.length), newText: 'pprint' };
const importLine = 'from pprint import pprint', marker = '# completed';
const item = {
  label: 'pprint', textEdit: mainEdit, additionalTextEdits: [
    { range: range(last, 0, lines[last].length), newText: marker },
    { range: range(0, 0, 0), newText: importLine + '\n' },
  ],
};
// Supply a repeatable candidate over stdio; no LSP round trip is part of an acceptance sample.
const fake = String.raw`
let pending = Buffer.alloc(0);
process.stdin.on('data', chunk => {
  pending = Buffer.concat([pending, chunk]);
  for (;;) {
    const end = pending.indexOf('\r\n\r\n');
    if (end < 0) return;
    const length = Number(/^Content-Length: (\d+)/i.exec(pending.subarray(0, end).toString())[1]);
    if (pending.length < end + 4 + length) return;
    const message = JSON.parse(pending.subarray(end + 4, end + 4 + length));
    pending = pending.subarray(end + 4 + length);
    if (message.method === 'exit') process.exit(0);
    if (message.id === undefined) continue;
    const result = message.method === 'initialize' ? { capabilities: { textDocumentSync: 2, completionProvider: {} } }
      : message.method === 'textDocument/completion' ? [${JSON.stringify(item)}] : null;
    const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
    process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body);
  }
});`;

const f = await bodyProject(mode);
try {
  const { Ed, E, L, put, command, opened } = f;
  Ed.lsp.define('completion-bench', ['python-mode'], [process.execPath, '-e', fake]);
  const header = 'Prose above the quoted cell.\n\n> ```python\n', footer = '\n> ```\n\nMore prose.\n';
  const quote = (row: string, i: number) => (i % 2 ? '  > ' : '> ') + row;
  const source = header + lines.map(quote).join('\n') + footer;
  const edited = lines.slice();
  edited[active] = 'result = pprint()';
  edited[last] = marker;
  const expected = header + quote(importLine, 0) + '\n' + edited.map(quote).join('\n') + footer;
  const logical = lines.join('\n'), expectedLogical = [importLine, ...edited].join('\n');
  const note = L.call('find-file', [put('notebook.md', source)]), owner = E.sel;
  const caret = (text: string) => text.indexOf(typed) + typed.length;
  note.pt = caret(source);
  await command('eglot');
  assert.equal((await opened('python')).text, logical);
  const key = async (k: string) => { Ed.feedKey(k); await Ed.whenIdle(); };
  const warmup = 4, samples = 21;

  async function measure(name: string, buf: typeof note, win: typeof owner, point: number) {
    async function accept() {
      Ed.selectWindow(win);
      buf.pt = point;
      await command('completion-at-point');
      assert.equal(E.corfu?.cands[0].text, item.label, E.echo);
      const start = performance.now();
      await key('RET');
      const elapsed = performance.now() - start;
      assert.equal(note.text, expected, E.echo);
      if (buf !== note) assert.equal(buf.text, expectedLogical);
      Ed.selectWindow(owner);
      assert.equal(E.current, note);
      await command('undo');
      assert.equal(note.text, source, E.echo);
      if (buf !== note) assert.equal(buf.text, logical);
      return elapsed;
    }

    const first = await accept();
    for (let i = 0; i < warmup; i++) await accept();
    const times: number[] = [];
    for (let i = 0; i < samples; i++) times.push(await accept());
    times.sort((a, b) => a - b);
    const at = (p: number) => times[Math.ceil(p * times.length) - 1].toFixed(3);
    console.log(`${mode} ${name}: ${count} quoted rows, ${samples} samples; first=${first.toFixed(3)}, p50=${at(0.5)}, p95=${at(0.95)}, max=${at(1)} ms`);
  }

  await measure('inline acceptance', note, owner, caret(source));
  note.pt = caret(source);
  await command('markdown-edit-code-body');
  const view = E.current;
  assert.notEqual(view, note, E.echo);
  await measure('excerpt acceptance', view, E.sel, caret(logical));
} finally { await f.close(); }
