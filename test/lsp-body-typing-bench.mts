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
  const rows: string[] = [], fences = 200, active = 100;
  const prose = 'Plain prose above the active fence.';
  for (let i = 0; i < fences; i++) {
    rows.push(`## Section ${i}`, '', '  ```python', `  value = ${i}  # code ${i}`, '  ```', '');
    for (let j = 0; j < 19; j++) rows.push(i === active - 1 && j === 18 ? prose : `Ordinary prose ${i}/${j} with no fence delimiter.`);
  }
  assert.equal(rows.length, 5_000);
  const b = L.call('find-file', [put('notebook.md', rows.join('\n'))]);
  const bodyLine = `  value = ${active}  # code ${active}`;
  const bodyPoint = () => b.text.indexOf(bodyLine) + bodyLine.length;
  b.pt = bodyPoint();
  await command('eglot');
  const open = await opened('python');
  assert.equal(open.text, bodyLine.slice(2));
  async function beginInsert() {
    b.pt = 0;
    L.evalText('(evil-insert-state)');
    await Ed.whenIdle();
    assert.equal(b.evilState, 'insert');
  }
  console.log(`${mode}: ${rows.length} lines, ${fences} fences, one Python body attached`);

  const samples = 51, warmup = 4, inserted = 'x'.repeat(1 + warmup + samples);
  async function measure(name: string, point: number) {
    await beginInsert();
    b.pt = point;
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
    assert.equal(b.rope.slice(point, point + inserted.length), inserted, name);
    times.sort((a, b) => a - b);
    const at = (p: number) => times[Math.ceil(p * times.length) - 1].toFixed(3);
    console.log(`${name}: first=${first.toFixed(3)}, p50=${at(0.5)}, p95=${at(0.95)}, max=${at(1)} ms`);
    Ed.feedKey('ESC'); // End the insert session before moving the caret to the next workload.
    await Ed.whenIdle();
    assert.equal(b.evilState, 'normal');
  }

  await measure('self-insert in the attached fence', bodyPoint());
  b.pt = bodyPoint() - 3;
  await command('eldoc'); // Flush any outstanding edits outside the measurement.
  assert.equal(E.echo, 'Fake Python hover');
  const changes = () => sent('textDocument/didChange', open.uri).length;
  const afterBody = changes();
  assert.ok(afterBody > 0);

  await measure('self-insert in prose above the attached fence', b.text.indexOf(prose) + prose.length);
  b.pt = bodyPoint() - 3;
  await command('eldoc');
  assert.equal(E.echo, 'Fake Python hover');
  assert.equal(changes(), afterBody);
  assert.equal(sent('textDocument/didOpen').length, 1);
} finally { await f.close(); }
