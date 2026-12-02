// Stock Brain's paginated task route; its `tasks` CLI does not expose --offset.
import http from 'node:http';
import { existsSync } from 'node:fs';

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method !== 'GET' || url.pathname !== '/v1/tasks' || url.searchParams.get('state') !== 'open'
      || req.headers.authorization !== 'Bearer fixture-brain-task-token') {
    res.writeHead(400).end();
    return;
  }
  const offset = Number(url.searchParams.get('offset'));
  const limit = Number(url.searchParams.get('limit'));
  const revised = existsSync('tasks-revised');
  const tasks = [];
  for (let i = offset; i < Math.min(offset + limit, 201); i++) {
    const last = i === 200;
    tasks.push({ id: `row-${i}`, number: last ? '20261201-151208' : i + 1, revision: last && revised ? 2 : 1,
      title: last ? (revised ? 'Revised page two task' : 'Original page two task') : `Page one task ${i + 1}`,
      tags: [], trust: 'owner', props: { state: last && revised ? 'next' : 'todo' } });
  }
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ tasks }));
});
server.listen(0, '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}`));
