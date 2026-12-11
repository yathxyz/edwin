/* A tree is independent of the text engine: local edges own deltas, replica edges name OT groups. */
interface UndoNode<T> {
  id: number;
  parent: UndoNode<T> | null;
  children: UndoNode<T>[];
  preferred: UndoNode<T> | null;
  at: number;
  data: T;
  units: number;
  edits: number;
}
interface UndoNodeInfo { id: number; parent: number | null; preferred: number | null; at: number }
interface UndoMetadataCursor {
  current: number;
  next(): UndoNodeInfo | null;
  valid(): boolean;
}
interface UndoTree<T> {
  root: UndoNode<T>;
  current: UndoNode<T>;
  get(id: number): UndoNode<T>;
  nodes(): UndoNodeInfo[];
  entries(attached: () => boolean): UndoMetadataCursor;
  append(data: T): UndoNode<T>;
  move(node: UndoNode<T>): void;
  path(to: UndoNode<T>): { up: UndoNode<T>[]; down: UndoNode<T>[] };
  addWeight(edits: number, units: number): void;
}
interface HistoryAccess {
  nodes(b: EdBuffer): UndoNodeInfo[];
  entries(b: EdBuffer): UndoMetadataCursor;
  current(b: EdBuffer): number;
  text(b: EdBuffer, id: number): Promise<string>;
  checkout(b: EdBuffer, id: number, abort?: { readonly aborted: boolean }): void | Promise<void>;
}
declare var EdHistory: HistoryAccess;
declare var EdSharedHistory: HistoryAccess | undefined;
type HistoryReplayOp = [pos: number, del: number, ins: string];
declare var replayHistory: (text: string, ops: HistoryReplayOp[]) => Promise<string>;
declare var EdUndoTree: new <T>(data: T, forgetEdge: (data: T) => void) => UndoTree<T>;
(function () {
'use strict';
let next = 0;
const STATES = 501, EDITS = 4096, UNITS = 4 * 1024 * 1024;
const info = (n: UndoNode<unknown>): UndoNodeInfo => ({ id: n.id, parent: n.parent?.id ?? null, preferred: n.preferred?.id ?? null, at: n.at });
class Tree<T> implements UndoTree<T> {
  root: UndoNode<T>;
  current: UndoNode<T>;
  private index = new Map<number, UndoNode<T>>();
  private edits = 0;
  private units = 0;
  private forgetEdge: (data: T) => void;
  constructor(data: T, forgetEdge: (data: T) => void) {
    this.forgetEdge = forgetEdge;
    this.current = this.root = this.make(null, data);
  }
  private make(parent: UndoNode<T> | null, data: T) {
    const n: UndoNode<T> = { id: ++next, parent, children: [], preferred: null, at: Date.now(), data, units: 0, edits: 0 };
    this.index.set(n.id, n);
    return n;
  }
  get(id: number) { return this.index.get(id) ?? L.signal('user-error', 'Undo state is no longer available') as never; }
  nodes() { return Array.from(this.index.values(), info); }
  entries(attached: () => boolean): UndoMetadataCursor {
    const it = this.index.values(), head = this.current;
    return {
      current: head.id,
      valid: () => this.current === head && attached(),
      next() { const n = it.next(); return n.done ? null : info(n.value); },
    };
  }
  append(data: T) {
    const n = this.make(this.current, data);
    this.current.children.push(n);
    this.move(n);
    return n;
  }
  /* Preferred edges above current always point towards it. Undo makes the departed child the default redo. */
  move(node: UndoNode<T>) {
    if (node.parent === this.current) this.current.preferred = node;
    else if (this.current.parent === node) node.preferred = this.current;
    this.current = node;
  }
  path(to: UndoNode<T>) {
    const ancestors = new Set<UndoNode<T>>();
    for (let p: UndoNode<T> | null = this.current; p; p = p.parent) ancestors.add(p);
    const up: UndoNode<T>[] = [], down: UndoNode<T>[] = [];
    let join = to;
    while (!ancestors.has(join)) { down.push(join); join = join.parent!; }
    for (let p = this.current; p !== join; p = p.parent!) up.push(p);
    down.reverse();
    return { up, down };
  }
  addWeight(edits: number, units: number) {
    this.current.edits += edits; this.edits += edits;
    this.current.units += units; this.units += units;
    this.limit();
  }
  private release(n: UndoNode<T>) {
    this.edits -= n.edits; this.units -= n.units;
    n.edits = n.units = 0;
    this.forgetEdge(n.data);
  }
  private drop(n: UndoNode<T>) {
    for (const child of n.children) this.drop(child);
    this.release(n);
    this.index.delete(n.id);
  }
  private limit() {
    while (this.index.size > STATES || this.edits > EDITS || this.units > UNITS) {
      const old = this.root, keep = old.preferred!;
      const other = old.children.find(child => child !== keep);
      if (other) {
        old.children.splice(old.children.indexOf(other), 1);
        this.drop(other);
        continue;
      }
      this.index.delete(old.id);
      this.release(keep); keep.parent = null; this.root = keep;
    }
  }
}
globalThis.EdUndoTree = Tree;

function historyReplay({ text, ops }: { text: string; ops: HistoryReplayOp[] }) {
  const rope = new globalThis.Rope(text);
  for (const [pos, del, ins] of ops) rope.splice(pos, del, ins);
  return rope.toString();
}
let jobDefined = false;
globalThis.replayHistory = async (text, ops) => {
  if (!ops.length) return text;
  if (globalThis.EdPool?.ok && (ops.length > 128 || text.length > 512 * 1024)) {
    if (!jobDefined) {
      globalThis.EdPool.define('history-replay', historyReplay as EdPoolJobFn);
      jobDefined = true;
    }
    return globalThis.EdPool.run<string>('history-replay', { text, ops });
  }
  const rope = new globalThis.Rope(text);
  let next = performance.now() + 4;
  for (const [pos, del, ins] of ops) {
    rope.splice(pos, del, ins);
    if (performance.now() >= next) {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 0);
      await promise;
      next = performance.now() + 4;
    }
  }
  return rope.toString();
};
})();
