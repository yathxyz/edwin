// Real stdio LSP stand-in: node SCRIPT LOG ANSWERS CAPS. Re-read per-method answers on each request.
export const FAKE = `
const fs = require('fs');
const [log, answers, capsArg] = process.argv.slice(2);
const note = s => fs.appendFileSync(log, s + '\\n');
const send = m => { const b = Buffer.from(JSON.stringify(m)); process.stdout.write('Content-Length: ' + b.length + '\\r\\n\\r\\n'); process.stdout.write(b); };
const docs = new Map();
let initialize = null;
const readAnswer = method => JSON.parse(fs.readFileSync(answers, 'utf8'))[method];
function rest(t, pos) {
  const lines = t.split(/\\r\\n|\\r|\\n/);
  const l = lines[pos.line];
  return l === undefined ? null : l.slice(pos.character);
}
let buf = Buffer.alloc(0);
process.stdin.on('data', d => {
  buf = Buffer.concat([buf, d]);
  for (;;) {
    const end = buf.indexOf('\\r\\n\\r\\n');
    if (end < 0) return;
    const n = Number(/Content-Length: (\\d+)/i.exec(buf.subarray(0, end).toString('latin1'))[1]);
    if (buf.length < end + 4 + n) return;
    const m = JSON.parse(buf.subarray(end + 4, end + 4 + n).toString('utf8'));
    buf = buf.subarray(end + 4 + n);
    note((m.method || 'answer') + ' ' + JSON.stringify(m.params === undefined ? null : m.params));
    const p = m.params || {};
    if (m.method === 'initialize') {
      const respond = () => send({ jsonrpc: '2.0', id: m.id, result: { capabilities: Object.assign({ textDocumentSync: 1 }, JSON.parse(capsArg)) } });
      if (readAnswer('initialize') === 'hold') initialize = respond; else respond();
    }
    else if (m.method === 'test/releaseInitialize') { initialize(); initialize = null; }
    else if (m.method === 'shutdown') send({ jsonrpc: '2.0', id: m.id, result: null });
    else if (m.method === 'exit') process.exit(0);
    else if (m.method === 'textDocument/didOpen') docs.set(p.textDocument.uri, p.textDocument.text);
    else if (m.method === 'textDocument/didChange') docs.set(p.textDocument.uri, p.contentChanges[p.contentChanges.length - 1].text);
    else if (m.id !== undefined && m.method) {
      const t = docs.get(p.textDocument && p.textDocument.uri);
      if (p.position) note('at ' + m.method + ' ' + JSON.stringify(t === undefined ? null : rest(t, p.position)));
      const answer = a => send(a && a.error ? { jsonrpc: '2.0', id: m.id, error: a.error } : { jsonrpc: '2.0', id: m.id, result: a ? a.result : null });
      const a = readAnswer(m.method);
      if (a === 'hang') continue;
      if (a === 'defer') {
        const timer = setInterval(() => {
          const next = readAnswer(m.method);
          if (next !== 'defer') { clearInterval(timer); answer(next); }
        }, 5);
      } else answer(a);
    }
  }
});
process.stdin.on('end', () => process.exit(1));
`;
