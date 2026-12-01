import fs from 'node:fs';
import path from 'node:path';
import { FakeAgentHub } from '../../../test/fake-agent-hub.mts';

const [dir, scenario] = process.argv.slice(2);
const hub = new FakeAgentHub();
hub.promptDelivery = true;
if (scenario === 'accepted' || scenario === 'absent') hub.dropPromptReply.set('Restart marker', scenario);
const alpha = hub.add('alpha');
alpha.acp.title = 'Working ' + hub.token;
function text(text: string) {
  hub.append('alpha', { e: 'update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });
}
text('Initial transcript ' + hub.token.slice(0, 32));
text(hub.token.slice(32));
hub.append('alpha', { e: 'permission', toolCall: { title: 'Review fixture' },
  options: [{ optionId: 'once', name: 'Allow once', kind: 'allow_once' }] });
const handle = hub.handle.bind(hub);
hub.handle = async (req, res) => {
  if (!req.url?.startsWith('/configured/')) { res.writeHead(404).end(); return; }
  req.url = req.url.slice('/configured'.length);
  if (req.url === '/v1/sessions/diagnostic' && req.headers.authorization === `Bearer ${hub.token}`) {
    res.writeHead(403, { 'content-type': 'application/json' }).end(JSON.stringify({ error: `Diagnostic ${hub.token}` }));
    return;
  }
  const pending = alpha.acp.pending.length;
  await handle(req, res);
  if (req.url.endsWith('/permission') && pending && !alpha.acp.pending.length) text('Followed transcript');
  const promptPosts = hub.calls.filter(c => c.method === 'POST' && c.path === '/v1/sessions/alpha/prompt');
  const ids = promptPosts.map(c => c.body?.submissionId), receiptChecks = hub.calls.filter(c => c.path.includes('/prompt_receipts/'));
  const state = {
    posts: promptPosts.length,
    sameId: typeof ids[0] === 'string' && ids.every(id => id === ids[0]),
    accepted: hub.receipts.size,
    lookups: receiptChecks.length,
    checkedSameId: receiptChecks.length > 0 && receiptChecks.every(c => c.path.endsWith('/' + ids[0])),
    permission: hub.calls.some(c => c.path.endsWith('/permission') && c.body?.outcome?.optionId === 'once'),
    cancelled: hub.forwarded.some(c => c.action === 'cancel'),
    removed: !hub.sessions.has('alpha'),
  };
  const file = path.join(dir, 'hub-stats.json');
  fs.writeFileSync(file + '.new', JSON.stringify(state)); fs.renameSync(file + '.new', file);
};
await hub.start();
const tokenFile = path.join(dir, 'hub-token');
fs.writeFileSync(tokenFile, hub.token + '\n', { mode: 0o600 });
const config = path.join(dir, 'config', 'edwin');
fs.mkdirSync(config, { recursive: true });
fs.writeFileSync(path.join(config, 'edit.json'), JSON.stringify({ agentHub: { url: hub.url + '/configured', tokenFile, steer: true } }));
console.log('ready');
