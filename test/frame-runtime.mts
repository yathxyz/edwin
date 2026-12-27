// An isolated editor image; all frame state (including Scheme globals) stays in its VM.
import vm from 'node:vm';
import { createRequire } from 'node:module';

const { createHost, coreSource, FILES } = createRequire(import.meta.url)('../src/host-node.cts');

export function freshFrame(mode: 'direct' | 'gen' = 'direct') {
  const ctx = vm.createContext({ console, performance, queueMicrotask, setTimeout, clearTimeout, TextEncoder, TextDecoder, crypto,
    SCHEME_MODE: mode, EdHost: createHost({ workers: false }) });
  for (const name of FILES) {
    const { text, filename } = coreSource(name);
    vm.runInContext(text, ctx, { filename });
  }
  return ctx;
}
