// A report can describe every thread but must not run with the authority of any of them.
// This bare Scheme has no installed editor, scheduler, file reader or user image.
import vm from 'node:vm';
import { readFileSync } from 'node:fs';

let evaluator: vm.Script | undefined, shipped: vm.Context | undefined;
let policy: string | undefined;
const call = new vm.Script('Scheme.callProc(layout, args)'), limits = { timeout: 500 };
function image(source: string | false) {
  const ctx = vm.createContext({ performance }, { codeGeneration: { strings: false, wasm: false } });
  evaluator ??= new vm.Script('const self = globalThis;' + (globalThis as typeof globalThis & { schemeSource: string }).schemeSource);
  evaluator.runInContext(ctx);
  ctx.shipped = policy ??= readFileSync(new URL('../scm/thread-layout.scm', import.meta.url), 'utf8');
  ctx.source = source;
  vm.runInContext('Scheme.evalString(shipped); const layout = source === false ? Scheme.gref("%threads-layout") : Scheme.evalString(source)', ctx, limits);
  return ctx;
}
export function threadLayout(source: unknown, total: number, start: number, rows: (string | number | boolean)[][]): unknown {
  if (source !== false && source !== undefined && (typeof source !== 'string' || source.length > 8192))
    throw new Error('Invalid thread layout source');
  // Only immutable shipped code can reuse an image. No retained rows or bindings cross custom calls.
  const ctx = typeof source === 'string' ? image(source) : (shipped ??= image(false));
  ctx.args = [total, start, rows];
  try { return call.runInContext(ctx, limits); } finally { delete ctx.args; }
}
