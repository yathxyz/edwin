// Real edwind, a local edit-protocol socket and a headless client. No synthetic directory rows.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHost, loadEdwin } from './headless.mts';
import type { Edwin } from './headless.mts';
import { makeDir, startEdwind, stopEdwind, transport } from './edit-client.mts';

export async function directoryBench(mode: 'direct' | 'gen', names: string[]) {
  const fixture = makeDir(), dir = fixture.dirs.notes;
  for (const name of names) fs.writeFileSync(path.join(dir, name), 'x');
  const host = createHost({ workers: false }), Ed = loadEdwin(host, { mode });
  const { L } = globalThis as unknown as { L: Edwin }; // installed by loadEdwin
  const server = await startEdwind(fixture);
  const sync = await Ed.bootServed({ transport: transport(fixture.cfg.socket), device: 'directory-bench' });
  await Ed.whenIdle();
  let provider = 0;
  const factory = Ed.directoryView;
  Ed.directoryView = (...args: unknown[]) => {
    const source = factory(...args), read = source.read.bind(source);
    source.read = async (...a: unknown[]) => {
      const start = performance.now(); try { return await read(...a); } finally { provider += performance.now() - start; }
    };
    return source;
  };
  const samples = new Map<string, number[][]>();
  async function time(sample: number, label: string, run: () => Promise<unknown>) {
    const from = provider, start = performance.now(); let last = start, delay = 0;
    const tick = () => { const now = performance.now(); delay = Math.max(delay, now - last - 1); last = now; };
    const timer = setInterval(tick, 1);
    try { await run(); } finally { tick(); clearInterval(timer); }
    if (sample >= 0) {
      const a = samples.get(label) ?? []; a.push([last - start, provider - from, delay]); samples.set(label, a);
    }
  }
  async function close() {
    sync.shutdown(); await stopEdwind(server); fs.rmSync(fixture.root, { recursive: true, force: true });
    for (const [label, rows] of samples) {
      const p95 = (i: number) => rows.map(row => row[i]).sort((a, b) => a - b)[Math.ceil(.95 * rows.length) - 1];
      console.log(`${mode} ${label}: ${p95(0).toFixed(2)} wall / ${p95(1).toFixed(2)} source read / ${p95(2).toFixed(2)} max timer delay (p95 ms)`);
      assert.ok(p95(2) < 16, `${label} editor-loop delay >=16 ms (including provider work)`);
    }
  }
  const key = async (k: string) => { Ed.feedKey(k, true); await Ed.whenIdle(); };
  return { Ed, L, dir, key, time, close };
}
