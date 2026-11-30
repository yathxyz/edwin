import type { Lisp, SchemeValue } from './main.mts';

export class Aborted extends Error { constructor() { super('Aborted'); } }

/* Objects become alists with symbol keys, arrays become lists. */
export function jsonToScheme(S: Lisp['S'], v: unknown): SchemeValue {
  if (v === null || v === undefined) return false;
  if (Array.isArray(v)) return S.listOf(v.map(x => jsonToScheme(S, x)));
  if (typeof v === 'object') return S.listOf(Object.entries(v).map(([k, x]) => S.cons(S.intern(k), jsonToScheme(S, x))));
  return v;
}
