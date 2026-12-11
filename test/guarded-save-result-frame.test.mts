import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sharedFrames, until } from './excerpt-list-shared-fixture.mts';

test('a delayed server command error is delivered to its requesting frame, not the selected frame', async t => {
  const { author, stop } = await sharedFrames({}); t.after(stop);
  const { Ed } = author;
  const frame = () => Ed.makeFrame(null, { backend: { size: () => ({ cols: 60, rows: 14 }), draw() {} } });
  const a = frame(), b = frame();
  try {
    Ed.selectFrame(a);
    const reply = Promise.withResolvers<() => void>();
    author.wire.incoming = (msg, deliver) => { if (msg.rid && (msg.t === 'result' || msg.t === 'error')) reply.resolve(deliver); else deliver(); };
    await Ed.hooks.serverCommand('unknown-save-result-test');
    const deliver = await reply.promise;
    Ed.selectFrame(b); b.echo = 'second frame'; deliver();
    await until(() => /unknown-save-result-test/.test(a.echo + b.echo), 'command result');
    assert.match(a.echo, /unknown-save-result-test/); assert.equal(b.echo, 'second frame');
  } finally { b.destroy(); a.destroy(); }
});
