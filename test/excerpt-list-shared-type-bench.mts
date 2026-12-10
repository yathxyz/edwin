// Node 24+: for mode in direct gen; do EDWIN_TEST_MODE=$mode node --random-seed=1 --no-concurrent-recompilation test/excerpt-list-shared-type-bench.mts; done
// SSH_FIXTURE=1 uses the simulated OpenSSH route, or actual OpenSSH with EDWIN_TEST_SSH_CONFIG naming a config for `fixture`.
// Time one actual key with two served frames attached, not boot, source open, point movement or painting.
import assert from 'node:assert/strict';
import { body, bravo, bravos, mode, pair, prefix, sharedFrames, sshRoute, suffix } from './excerpt-list-shared-fixture.mts';

const warmup = Number(process.env.WARMUP ?? 8), samples = Number(process.env.SAMPLES ?? 32);
assert.ok(Number.isSafeInteger(warmup) && warmup >= 0, 'invalid WARMUP');
assert.ok(Number.isSafeInteger(samples) && samples > 0, 'invalid SAMPLES');
const ssh = process.env.SSH_FIXTURE === '1';
const { author, peer, note, oracle, stop } = await sharedFrames({ ssh });
const original = prefix + body + suffix;

function stats(ms: number[]) {
  const sorted = ms.sort((a, b) => a - b);
  const p = (fraction: number) => +sorted[Math.ceil(fraction * sorted.length) - 1].toFixed(3);
  return { p50: p(.5), p95: p(.95), max: p(1) };
}

try {
  note(bravo, bravos('bravo'));
  const b = await author.sync.open(bravo), bPeer = await peer.sync.open(bravo);
  for (const projected of [false, true]) {
    // Keep the baseline out of Markdown's inline fence editor, which is itself guarded.
    const id = projected ? 'typing-list.txt' : 'typing-source.txt';
    note(id, original);
    const source = await author.sync.open(id), replica = await peer.sync.open(id);
    const list = pair(author, source, b), mirror = pair(peer, replica, bPeer, true);
    if (!projected) author.show(source);
    const shown = projected ? list : source;
    const gap = shown.text.indexOf(body) + 2;
    const command: number[] = [], both: number[] = [];
    let received: ((t: number) => void) | undefined, acknowledged: ((t: number) => void) | undefined, target = 0;
    author.wire.incoming = (msg, deliver) => {
      deliver();
      if (msg.t === (projected ? 'edits' : 'ack') && msg.buf === id && msg.ver === target) acknowledged?.(performance.now());
    };
    peer.wire.incoming = (msg, deliver) => {
      deliver();
      if (msg.t === 'edits' && msg.buf === id && msg.ver === target) received?.(performance.now());
    };
    await author.Ed.whenIdle(); await peer.Ed.whenIdle();
    for (let i = 0; i < warmup + samples; i++) {
      shown.pt = gap;
      const applied = Promise.withResolvers<number>(), accepted = Promise.withResolvers<number>();
      received = applied.resolve; acknowledged = accepted.resolve; target = replica.sver + 1;
      const deadline = Promise.withResolvers<never>();
      const limit = setTimeout(() => deadline.reject(new Error(`${id}: ${author.Ed.E.echo || `no acknowledgment for v${target}`}`)), 3000).unref();
      const start = performance.now();
      const idle = author.key('x').then(() => performance.now());
      const completion = Promise.all([idle, applied.promise, accepted.promise]);
      const [authorDone, peerDone, authorApplied] = await Promise.race([completion, deadline.promise]).finally(() => clearTimeout(limit));
      assert.equal(source.sver, target, 'author and peer each acknowledged one key');
      assert.equal(replica.sver, target);
      if (i >= warmup) { command.push(authorDone - start); both.push(Math.max(authorDone, peerDone, authorApplied) - start); }
    }
    const typed = 'ab' + 'x'.repeat(warmup + samples) + 'cdef', expected = prefix + typed + suffix;
    assert.equal(source.text, expected);
    assert.equal(replica.text, expected);
    assert.equal((await oracle.open(id)).text, expected);
    assert.equal(list.text, `A: ${typed} / bravo / duplicate ${typed}`);
    assert.equal(mirror.text, `B: bravo then ${typed}`);
    console.log(JSON.stringify({ mode, route: ssh ? sshRoute : 'local', buffer: projected ? 'excerpt list' : 'ordinary source',
      warmup, samples, ms: { command: stats(command), both: stats(both) } }));
  }
} finally { await stop(); }
