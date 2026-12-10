// Node 24: node --random-seed=1 --no-concurrent-recompilation test/lsp-body-typing-bench.mts direct|gen
import assert from 'node:assert/strict';
import { bodyProject } from './lsp-body-project.mts';

const [mode, ...rest] = process.argv.slice(2);
assert.ok((mode === 'direct' || mode === 'gen') && !rest.length, 'expected direct or gen');

// A real stdio child with predictable LSP responses; never include server startup in the typing samples.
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
    const result = message.method === 'initialize' ? { capabilities: { textDocumentSync: 2, hoverProvider: true } }
      : message.method === 'textDocument/hover' ? { contents: 'Fake Python hover' } : null;
    const body = JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
    process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\r\n\r\n' + body);
  }
});`;

const f = await bodyProject(mode);
try {
  const { Ed, E, L, put, command, sent, opened } = f;
  Ed.lsp.define('typing-bench', ['python-mode'], [process.execPath, '-e', fake]);
  const count = 4_096, active = count / 2;
  const prose = 'Plain prose above the active fence.';
  const lines = Array.from({ length: count }, (_, i) => `value_${i} = ${i}  # code ${i}`);
  const quote = (i: number) => i % 2 ? '  > ' : '> ';
  const header = `${prose}\n\n> \`\`\`python\n`, footer = '\n> ```\n';
  const source = () => header + lines.map((row, i) => quote(i) + row).join('\n') + footer;
  const b = L.call('find-file', [put('notebook.md', source())]);
  const eolAtCaret = (buf: typeof b) => Ed.eol(buf.rope, buf.pt);
  b.pt = b.text.indexOf(lines[active]) + lines[active].length;
  const attachedAt = performance.now();
  await command('eglot');
  const open = await opened('python');
  const attached = performance.now() - attachedAt;
  const logical = () => lines.join('\n');
  assert.equal(open.text, logical());
  async function beginInsert(buf: typeof b) {
    buf.pt = 0;
    L.evalText('(evil-insert-state)');
    await Ed.whenIdle();
    assert.equal(buf.evilState, 'insert');
  }
  console.log(`${mode}: ${count} quoted rows in one Python fence, attach=${attached.toFixed(3)} ms (includes child startup)`);

  const samples = 51, warmup = 4, inserted = 'x'.repeat(1 + warmup + samples);
  async function measure(name: string, buf: typeof b, point: number) {
    await beginInsert(buf);
    buf.pt = point;
    async function key() {
      const start = performance.now();
      Ed.feedKey('x');
      await Ed.whenIdle();
      return performance.now() - start;
    }
    const first = await key();
    for (let i = 0; i < warmup; i++) await key();
    const times: number[] = [];
    for (let i = 0; i < samples; i++) times.push(await key());
    assert.equal(buf.rope.slice(point, point + inserted.length), inserted, name);
    times.sort((a, b) => a - b);
    const at = (p: number) => times[Math.ceil(p * times.length) - 1].toFixed(3);
    console.log(`${name}: first=${first.toFixed(3)}, p50=${at(0.5)}, p95=${at(0.95)}, max=${at(1)} ms`);
    Ed.feedKey('ESC'); // End the insert session before moving the caret to the next workload.
    await Ed.whenIdle();
    assert.equal(buf.evilState, 'normal');
  }

  const changes = () => sent('textDocument/didChange', open.uri) as unknown as {
    contentChanges: { text: string; range: { start: Point; end: Point } }[];
  }[];
  type Point = { line: number; character: number };
  let document = open.text!, applied = 0;
  const offset = (p: Point) => {
    let at = 0;
    for (let n = 0; n < p.line; n++) at = document.indexOf('\n', at) + 1;
    return at + p.character;
  };
  async function sync() {
    const start = performance.now();
    await command('eldoc');
    console.log(`LSP flush + hover: ${(performance.now() - start).toFixed(3)} ms`);
    assert.equal(E.echo, 'Fake Python hover');
    const pending = changes();
    for (; applied < pending.length; applied++) for (const { text, range } of pending[applied].contentChanges) {
      document = document.slice(0, offset(range.start)) + text + document.slice(offset(range.end));
    }
    assert.equal(document, logical(), 'server receives every logical body byte, excluding structural prefixes');
    assert.equal(sent('textDocument/didOpen').length, 1);
  }
  await measure('self-insert in the attached fence', b, eolAtCaret(b));
  lines[active] += inserted;
  assert.equal(b.text, source());
  await sync();
  assert.ok(applied > 0);

  const main = E.sel;
  await command('markdown-edit-code-body');
  const view = E.current;
  assert.notEqual(view, b);
  const next = active + 1;
  await measure('self-insert in its editable excerpt', view, view.text.indexOf(lines[next]) + lines[next].length);
  lines[next] += inserted;
  assert.equal(b.text, source());
  assert.equal(view.text, logical());
  await sync();

  const afterBody = applied;
  Ed.selectWindow(main);
  await measure('self-insert in prose above the attached fence', b, prose.length);
  assert.equal(b.text, source().replace(prose, prose + inserted));
  b.pt = b.text.indexOf(lines[active]) + lines[active].length;
  await sync();
  assert.equal(applied, afterBody);
} finally { await f.close(); }
