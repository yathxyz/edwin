import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createHost, loadEdwin } from './headless.mts';
import { makeDir, startEdwind, stopEdwind, transport } from './edit-client.mts';

async function until(ok: () => boolean, failure: () => string) {
  const deadline = performance.now() + 5000;
  while (!ok()) {
    if (performance.now() >= deadline) throw new Error(failure());
    await delay(10);
  }
}

test('a shared live block sees both widget edits and runs once; its button can run it again', async t => {
  const dir = makeDir();
  t.after(() => fs.rmSync(dir.root, { recursive: true, force: true }));
  const id = 'widgets.md';
  const source = [
    '# Widget demo', '', '```scheme name=gain live',
    "(unless (environment-bound? (the-environment) 'live-runs) (eval '(define live-runs 0) (the-environment)))",
    '(set! live-runs (+ live-runs 1))',
    '(button "Rerun")', '(list live-runs (slider -0.5 -1 1 0.25))', '```', '',
  ].join('\n');
  fs.writeFileSync(path.join(dir.dirs.notes, id), source);
  const daemon = await startEdwind(dir);
  const host = createHost({ workers: false }), Ed = loadEdwin(host);
  const sync = await Ed.bootServed({ transport: transport(dir.cfg.socket), device: 'widget-live-test' });
  t.after(async () => { sync.shutdown(); await stopEdwind(daemon); });
  const b = await sync.open(id);
  assert.ok(b);
  const frame = Ed.makeFrame(null, { buffer: b, backend: { size: () => ({ cols: 100, rows: 30 }), draw() {} } });
  frame.focus();
  Ed.render();
  assert.equal(b.text, source);
  for (const key of ['<f6>', '<f6>', '<right>', '<right>']) Ed.feedKey(key);
  await Ed.whenIdle();
  assert.match(b.text, /\(slider 0 -1 1 0\.25\)/);
  assert.doesNotMatch(b.text, /```result/);
  await until(() => /```result \{of=gain\}\n\(1 0\)/.test(b.text), () => Ed.getBuffer('*Messages*').text);
  assert.equal(frame.point(), 0);

  Ed.feedKey('<f6>'); Ed.feedKey('RET');
  await until(() => /```result \{of=gain\}\n\(2 0\)/.test(b.text), () => Ed.getBuffer('*Messages*').text);
  assert.equal(frame.point(), 0);

  const begin = source.indexOf('```scheme') + 1;
  const stale = await sync.call({ cmd: '%babel-execute-widget-block', args: [begin, source.slice(begin - 1)], buf: id, ctx: { point: begin } });
  assert.equal(stale.value, '#f');
  assert.match(stale.msg, /changed before it could run/);
  assert.match(b.text, /```result \{of=gain\}\n\(2 0\)/);
});
