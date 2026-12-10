import { bodyProject } from './lsp-body-project.mts';

// A real attached child process; these command tests only need document synchronization.
export async function syncProject() {
  const project = await bodyProject(process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct');
  const server = project.put('sync.cjs', String.raw`
let bytes = Buffer.alloc(0);
process.stdin.on('data', data => {
  bytes = Buffer.concat([bytes, data]);
  for (;;) {
    const split = bytes.indexOf('\r\n\r\n');
    if (split < 0) return;
    const size = Number(/Content-Length: (\d+)/i.exec(bytes.subarray(0, split).toString('ascii'))[1]);
    const end = split + 4 + size;
    if (bytes.length < end) return;
    const { method, id } = JSON.parse(bytes.subarray(split + 4, end).toString());
    bytes = bytes.subarray(end);
    if (method === 'exit') process.exit(0);
    if (id === undefined) continue;
    const result = method === 'initialize' ? { capabilities: { textDocumentSync: 1 } } : null;
    const reply = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, result }));
    process.stdout.write('Content-Length: ' + reply.length + '\r\n\r\n');
    process.stdout.write(reply);
  }
});`);
  return { ...project, server };
}
