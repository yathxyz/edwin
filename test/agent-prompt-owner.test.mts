import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { installAgentPrompts, type AgentPromptHost } from '../server/agent-prompt-owner.mts';
import type { AgentBackend } from '../server/agent-session-owner.mts';

const alpha = { sid: 'alpha', epoch: 5 }, beta = { sid: 'beta', epoch: 8 };
const token = 'a'.repeat(64);
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const clean = <T,>(v: T): T => v === undefined ? v : JSON.parse(JSON.stringify(v).replaceAll(token, '[redacted]'));
const status = (n: number) => Object.assign(new Error(`HTTP ${n}`), { status: n });
type Post = { route: string; body: { epoch: number; submissionId?: string; text?: string; blocks?: unknown[] } };
type Outcome = 'ok' | 'lost-before-accept' | 'lost-after-accept';

function fixture() {
  const files = new Map<string, string>(), accepted = new Map<string, string>(), posts: Post[] = [], receipts: string[] = [];
  const epochs = new Map([[alpha.sid, alpha.epoch], [beta.sid, beta.epoch]]);
  let id = 0;
  const hub = {
    delivery: true, outcome: 'ok' as Outcome, receiptError: undefined as Error | undefined,
    malformedReceipt: false, failWrite: (_file: string, _data: string) => false,
    beforePost: (_post: Post) => {}, beforeNegativeReceipt: () => {},
    relay(post: Post) {
      const { epoch, submissionId } = post.body;
      const key = `${post.route.replace(/\/prompt$/, '')}/epochs/${epoch}/prompt_receipts/${submissionId}`;
      const body = JSON.stringify(post.body), original = accepted.get(key);
      if (original !== undefined) assert.equal(original, body, 'a retried key must carry the exact original JSON');
      else accepted.set(key, body);
    }
  };
  const backend: AgentBackend = {
    requestBodyLimit: 1024 * 1024, clean, cleanDiagnostic: clean,
    async requireSession(sid, epoch) {
      if (epochs.get(sid) !== epoch) throw new Error('Stale incarnation');
      return { sid, createdAt: epoch };
    },
    async open(sid) { return sid; },
    async promptBlocks() { return [{ type: 'text', text: token }, { type: 'resource_link', name: token, uri: `https://agent.invalid/${token}` }]; },
    async request(method, route, body, beforeDispatch) {
      if (method === 'GET' && route === 'info') return hub.delivery ? { promptDelivery: 'idempotency-key-v1' } : {};
      if (method === 'GET' && route.includes('/prompt_receipts/')) {
        receipts.push(route);
        if (hub.receiptError) throw hub.receiptError;
        if (hub.malformedReceipt) return { accepted: 'false' };
        const found = accepted.has(route);
        if (!found) hub.beforeNegativeReceipt();
        return { accepted: found };
      }
      assert.equal(method, 'POST');
      assert.match(route, /^sessions\/[A-Za-z0-9_-]+\/prompt$/);
      beforeDispatch?.();
      const post = { route, body: JSON.parse(JSON.stringify(body)) } as Post;
      posts.push(post);
      hub.beforePost(post);
      if (hub.outcome === 'lost-before-accept') throw new Error('Lost reply');
      if (hub.delivery) hub.relay(post);
      if (hub.outcome === 'lost-after-accept') throw new Error('Lost reply');
      return { accepted: true };
    }
  };
  const mount = (scope = 'https://hub.invalid') => {
    const buffers = new Map<string, { text: string; save: (text: string, receipt?: boolean) => void }>();
    const commands = new Map<string, (args: unknown[], buf?: string) => Promise<unknown>>(), warnings: string[] = [];
    const host: AgentPromptHost = {
      store: {
        entries: () => [...files.keys()], read: file => files.get(file),
        write: (file, data) => { files.set(file, data); },
        writeReceipt: (file, data) => { if (hub.failWrite(file, data)) throw new Error('Receipt disk write failed'); files.set(file, data); }
      },
      define: (name, fn) => { commands.set(name, fn); }, remove: name => { commands.delete(name); },
      randomId: () => `generated-${++id}`, hash, warn: report => { warnings.push(report); },
      hasDraft: id => buffers.has(id),
      openDraft(id, _name, text, _metadata, save) { if (!buffers.has(id)) buffers.set(id, { text: text!, save }); },
      async snapshot(id, commit) { return commit(buffers.get(id)!.text); }, updateMeta() {},
      attachment(file, { mimeType }) { return { type: 'resource_link', name: file, uri: `file:///${file}`, mimeType }; },
      validateUri(uri) { new URL(uri); }
    };
    const engine = installAgentPrompts(host, backend, { steer: true, scope });
    // A send carries what the user confirmed; here, the draft's destinations and text as they are now.
    async function call(name: string, ...args: unknown[]) {
      if (name === 'agent-prompt-send' && args.length === 1 && typeof args[0] === 'string') {
        const id = args[0], text = buffers.get(id)?.text ?? files.get(`${draftKey(id)}.md`) ?? '';
        args = [id, await commands.get('agent-prompt-targets')!([id]), text];
      }
      return commands.get(name)!(args);
    }
    const raw = (name: string, ...args: unknown[]) => commands.get(name)!(args);
    function edit(id: string, text: string) { const b = buffers.get(id)!; b.text = text; b.save(text); }
    return { call, raw, edit, stop: engine.stop, warnings };
  };
  return { mount, hub, files, accepted, posts, receipts, epochs };
}
const draftKey = (id: string) => id.slice('name:*Agent Prompt: '.length, -1);

test('lost acknowledgement is recovered across restart by receipt even if that session incarnation is no longer live', async () => {
  const f = fixture(), old = f.mount(), id = await old.call('agent-prompt-create', { ...alpha, text: 'once' }) as string;
  f.hub.beforePost = post => {
    const ledger = JSON.parse(f.files.get(`${draftKey(id)}.json`)!);
    assert.deepEqual(ledger.intents, [{ sid: alpha.sid, body: post.body }]);
    assert.equal(ledger.scope, hash('https://hub.invalid'));
  };
  f.hub.outcome = 'lost-after-accept';
  await assert.rejects(old.call('agent-prompt-send', id), /Lost reply/);
  assert.equal(f.accepted.size, 1);
  f.epochs.set(alpha.sid, alpha.epoch + 1);
  const current = f.mount(); // Crash: the old owner did not get a chance to stop.
  assert.deepEqual(await current.call('agent-prompt-send', id), { sent: [alpha.sid], remaining: [], possiblySent: [], draft: id });
  assert.equal(f.posts.length, 1);
  assert.deepEqual(f.receipts, [`sessions/alpha/epochs/5/prompt_receipts/${f.posts[0].body.submissionId}`]);
  await assert.rejects(current.call('agent-prompt-targets', id, [alpha]), /already acknowledged/);
});

test('negative receipt replays the original body and ID even if the first POST races the retry', async () => {
  const f = fixture(), old = f.mount();
  const initial = [{ type: 'text', text: 'original' }, { type: 'resource_link', name: 'resource' }];
  const id = await old.call('agent-prompt-create', { targets: [alpha, beta], blocks: initial }) as string;
  f.hub.outcome = 'lost-before-accept';
  await assert.rejects(old.call('agent-prompt-send', id), /Lost reply/);
  assert.deepEqual(f.posts[0].body.blocks, initial);
  assert.equal(f.accepted.size, 0);
  const current = f.mount();
  current.edit(id, 'an edited draft');
  await assert.rejects(current.call('agent-prompt-targets', id, [beta]), /unresolved/);
  await current.call('agent-prompt-targets', id, [beta, alpha]);
  f.hub.beforeNegativeReceipt = () => f.hub.relay(f.posts[0]);
  f.hub.outcome = 'ok';
  assert.deepEqual(await current.call('agent-prompt-send', id), { sent: ['alpha', 'beta'], remaining: [], possiblySent: [], draft: id });
  assert.equal(f.posts.length, 3);
  assert.deepEqual(f.posts[1], f.posts[0]);
  assert.notEqual(f.posts[2].body.submissionId, f.posts[0].body.submissionId);
  assert.deepEqual(f.posts[2].body.blocks, [{ ...initial[0], text: 'an edited draft' }, initial[1]]);
  assert.equal(f.accepted.size, 2);
});

test('unavailable, malformed, and 404 receipts never permit a resend', async () => {
  const f = fixture(), current = f.mount(), id = await current.call('agent-prompt-create', { ...alpha, text: 'retain' });
  f.hub.outcome = 'lost-before-accept';
  await assert.rejects(current.call('agent-prompt-send', id), /Lost reply/);
  f.hub.outcome = 'ok';
  for (const e of [new Error('Network failed'), status(404)]) {
    f.hub.receiptError = e;
    await assert.rejects(current.call('agent-prompt-send', id), { message: new RegExp(e.message) });
  }
  f.hub.receiptError = undefined; f.hub.malformedReceipt = true;
  await assert.rejects(current.call('agent-prompt-send', id), /explicit prompt receipt/);
  assert.equal(f.posts.length, 1);
  const preview = await current.call('agent-prompt-preview', id) as { targets: unknown[]; pending: unknown[]; possiblySent: unknown[] };
  assert.deepEqual(preview.targets, [alpha]);
  assert.deepEqual(preview.pending, [alpha]);
  assert.deepEqual(preview.possiblySent, []);
});

test('direct recovery retains the persisted body and client mapping rather than requiring it to be re-entered', async () => {
  const f = fixture(), old = f.mount(), input = { epoch: alpha.epoch, submissionId: 'external-id' };
  f.hub.outcome = 'lost-before-accept';
  await assert.rejects(old.call('agent-session-prompt', alpha.sid, { ...input, text: 'original' }), /Lost reply/);
  assert.notEqual(f.posts[0].body.submissionId, input.submissionId);
  const current = f.mount(); f.hub.outcome = 'ok';
  await assert.rejects(current.call('agent-session-prompt', alpha.sid, { ...input, text: 'change' }), /does not match/);
  assert.deepEqual(await current.call('agent-session-prompt', alpha.sid, input), { accepted: true });
  assert.deepEqual(f.posts, [f.posts[0], f.posts[0]]);
  await assert.rejects(current.call('agent-session-prompt', alpha.sid, input), /already acknowledged/);
});

test('intent persistence precedes dispatch; failed acknowledgement persistence can be recovered without a second POST', async () => {
  const f = fixture(), old = f.mount(), id = await old.call('agent-prompt-create', { ...alpha, text: 'retain' });
  f.hub.failWrite = () => true;
  await assert.rejects(old.call('agent-prompt-send', id), /Receipt disk write failed/);
  assert.equal(f.posts.length, 0);
  f.hub.failWrite = (_file, data) => JSON.parse(data).acknowledged.length > 0;
  await assert.rejects(old.call('agent-prompt-send', id), /acknowledged by alpha, but durable send receipt failed/);
  assert.equal(f.posts.length, 1);
  f.hub.failWrite = () => false;
  const current = f.mount();
  assert.deepEqual(await current.call('agent-prompt-send', id), { sent: ['alpha'], remaining: [], possiblySent: [], draft: id });
  assert.equal(f.posts.length, 1);
});

test('capability downgrade and hub scope changes cannot bypass pending intents', async () => {
  const f = fixture(), old = f.mount(), id = await old.call('agent-prompt-create', { ...alpha, text: 'retain' });
  f.hub.delivery = false;
  await assert.rejects(old.call('agent-prompt-send', id), /must support idempotency-key-v1/);
  assert.equal(f.posts.length, 0);
  f.hub.delivery = true; f.hub.outcome = 'lost-before-accept';
  await assert.rejects(old.call('agent-prompt-send', id), /Lost reply/);
  const direct = { epoch: alpha.epoch, submissionId: 'direct-retry' };
  await assert.rejects(old.call('agent-session-prompt', alpha.sid, { ...direct, text: 'retain' }), /Lost reply/);
  f.hub.delivery = false; f.hub.outcome = 'ok';
  await assert.rejects(old.call('agent-prompt-send', id), /must support idempotency-key-v1/);
  await assert.rejects(old.call('agent-session-prompt', alpha.sid, direct), /must support idempotency-key-v1/);
  const foreign = f.mount('https://other.invalid');
  assert.deepEqual(await foreign.call('agent-prompt-drafts'), []);
  assert.equal(foreign.warnings.length, 1);
  await assert.rejects(foreign.call('agent-session-prompt', alpha.sid, direct), /does not belong to this agent hub/);
  assert.equal(f.posts.length, 2);
});

test('a destination an older edwind marked possibly sent is never retried, and the user is told how to send again knowingly', async () => {
  const f = fixture(), old = f.mount(), id = await old.call('agent-prompt-create', { ...alpha, text: 'legacy' }) as string;
  const file = `${draftKey(id)}.json`, ledger = JSON.parse(f.files.get(file)!);
  f.files.set(file, JSON.stringify({ ...ledger, targets: [], possiblySent: [alpha] }) + '\n');
  const current = f.mount();
  // There is no submission ID, so no hub receipt exists: the message must not promise recovery by one.
  for (const refusal of [() => current.call('agent-prompt-send', id), () => current.call('agent-prompt-targets', id, [alpha])])
    await assert.rejects(refusal(), (e: Error) =>
    /possibly sent to:? alpha/i.test(e.message) && /agent-prompt-save.*new draft/.test(e.message) && !/receipt/i.test(e.message));
  assert.equal(f.posts.length, 0);
  // Another incarnation or session is an explicit retarget; the same text again is an explicit copy.
  assert.deepEqual(await current.call('agent-prompt-targets', id, [beta]), [beta]);
  assert.deepEqual((await current.call('agent-prompt-send', id) as { sent: string[] }).sent, ['beta']);
  await current.call('agent-prompt-save', id, 'send again');
  const copy = await current.call('agent-prompt-load', 'send again', [alpha]);
  assert.deepEqual((await current.call('agent-prompt-send', copy) as { sent: string[] }).sent, ['alpha']);
  assert.deepEqual(f.posts.map(p => [p.route, p.body.blocks]), [['sessions/beta/prompt', [{ type: 'text', text: 'legacy' }]], ['sessions/alpha/prompt', [{ type: 'text', text: 'legacy' }]]]);
});

test('a stale refusal stays the reported error when releasing its pending delivery cannot be written', async () => {
  const f = fixture(), current = f.mount(), id = await current.call('agent-prompt-create', { ...alpha, text: 'replaced' }) as string;
  const set = f.files.set.bind(f.files);
  f.hub.beforePost = () => {
    f.files.set = () => { throw new Error('Disk full'); };
    throw Object.assign(new Error('Agent session was replaced (stale incarnation)'), { status: 409, stale: true });
  };
  await assert.rejects(current.call('agent-prompt-send', id), /session was replaced.*Could not release its pending delivery: Disk full/);
  f.files.set = set;
  // Memory still matches the durable record, which keeps the intent.
  assert.deepEqual((await current.call('agent-prompt-preview', id) as { pending: unknown[] }).pending, [alpha]);
  assert.equal(JSON.parse(f.files.get(`${draftKey(id)}.json`)!).intents.length, 1);
});

test('recall redacts broker-provided blocks before opening, naming, and capturing an intent', async () => {
  const f = fixture(), current = f.mount(), draft = await current.call('agent-session-recall', alpha.sid, 1, alpha.epoch);
  const preview = await current.call('agent-prompt-preview', draft) as { blocks: unknown[] };
  assert.deepEqual(preview.blocks, [{ type: 'text', text: '[redacted]' }, { type: 'resource_link', name: '[redacted]', uri: 'https://agent.invalid/[redacted]' }]);
  await current.call('agent-prompt-save', draft, 'saved');
  f.hub.outcome = 'lost-before-accept';
  await assert.rejects(current.call('agent-prompt-send', draft), /Lost reply/);
  assert.ok([...f.files.values()].every(s => !s.includes(token)));
  assert.ok(!JSON.stringify(f.posts).includes(token));
});

test('a send without the confirmed destinations and text is refused and sends nothing', async () => {
  const f = fixture(), m = f.mount(), id = await m.call('agent-prompt-create', { ...alpha, text: 'confirm me' }) as string;
  for (const args of [[id], [id, [alpha]], [id, undefined, 'confirm me'], [id, [alpha], 7]])
    await assert.rejects(m.raw('agent-prompt-send', ...args), /needs the destinations and text you confirmed; nothing was sent/, JSON.stringify(args));
  assert.equal(f.posts.length, 0);
  await assert.rejects(m.raw('agent-prompt-send', id, [alpha], 'other text'), /prompt text changed since you confirmed/);
  assert.equal(f.posts.length, 0);
  assert.deepEqual((await m.raw('agent-prompt-send', id, [alpha], 'confirm me') as { sent: string[] }).sent, [alpha.sid]);
});
