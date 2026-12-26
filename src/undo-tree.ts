/* A tree is independent of the text engine: local edges own deltas, replica edges name OT groups. */
interface UndoNode<T> {
  id: number;
  parent: UndoNode<T> | null;
  children: UndoNode<T>[];
  preferred: UndoNode<T> | null;
  at: number;
  data: T;
  units: number;
  /** The run of a macro (@) that made the step. Its steps are one for u and C-r. */
  run?: number;
  /** Position in retained preorder, depth and number of branching ancestors. */
  ordinal: number;
  depth: number;
  lane: number;
}
interface UndoNodeInfo { id: number; parent: number | null; preferred: number | null; at: number }
interface UndoMetadataCursor {
  current: number;
  size: number;
  rank(id: number): number;
  follow(rank: number, parent: boolean, count: number): number;
  at(rank: number): UndoNodeInfo & { lane: number };
  next(): UndoNodeInfo | null;
  valid(): boolean;
}
interface UndoTree<T> {
  root: UndoNode<T>;
  current: UndoNode<T>;
  /** The limit took steps that were before the current state. */
  readonly trimmed: boolean;
  get(id: number): UndoNode<T>;
  find(id: number): UndoNode<T> | undefined;
  nodes(): UndoNodeInfo[];
  entries(attached: () => boolean): UndoMetadataCursor;
  append(data: T, run?: number): UndoNode<T>;
  /** Where u, or C-r, goes if its next step is one of a macro: past all the steps of that run which are left. */
  macro(undo: boolean): { to: UndoNode<T>; run: number } | null;
  /** Put a step with DATA between NODE, the current state or one before it, and its parent. */
  insert(node: UndoNode<T>, data: T): void;
  move(node: UndoNode<T>): void;
  path(to: UndoNode<T>): { up: UndoNode<T>[]; down: UndoNode<T>[] };
  /** Count UNITS characters to the current step. Over the limit the oldest steps go, never the current one. */
  addWeight(units: number): void;
}
interface HistoryAccess {
  nodes(b: EdBuffer): UndoNodeInfo[];
  entries(b: EdBuffer): UndoMetadataCursor;
  current(b: EdBuffer): number;
  text(b: EdBuffer, id: number): Promise<string>;
  /** MACRO: the steps on the way are those of one macro, and point goes where the last of them alone puts it. */
  checkout(b: EdBuffer, id: number, abort?: { readonly aborted: boolean }, macro?: boolean): void | Promise<void>;
  macro(b: EdBuffer, undo: boolean): { to: UndoNode<unknown>; run: number } | null;
}
declare var EdHistory: HistoryAccess;
declare var EdSharedHistory: HistoryAccess & {
  /** To TO, a step of the tree at a time: other writers can go on. Whether that changed the text. */
  walk(b: EdBuffer, to: UndoNode<unknown>, undo: boolean, abort: { readonly aborted: boolean }): Promise<boolean>;
} | undefined;
type HistoryReplayOp = [pos: number, del: number, ins: string];
declare var replayHistory: (text: string, ops: HistoryReplayOp[]) => Promise<string>;
declare var EdUndoTree: new <T>(data: T, forgetEdge: (data: T) => void, steps?: number) => UndoTree<T>;
(function () {
'use strict';
let next = 0;
const STATES = 501, UNITS = 32 * 1024 * 1024;
const info = (n: UndoNode<unknown>): UndoNodeInfo => ({ id: n.id, parent: n.parent?.id ?? null, preferred: n.preferred?.id ?? null, at: n.at });
const starts = (n: UndoNode<unknown>) => Number(n.run === undefined || n.parent?.run !== n.run);
class Tree<T> implements UndoTree<T> {
  root: UndoNode<T>;
  current: UndoNode<T>;
  trimmed = false;
  private index = new Map<number, UndoNode<T>>();
  private order: UndoNode<T>[] = [];
  private base = 0;
  private generation = 0;
  private units = 0;
  private states = 1; // the steps of a macro are one
  private forgetEdge: (data: T) => void;
  private steps: number;
  constructor(data: T, forgetEdge: (data: T) => void, steps = Infinity) {
    this.forgetEdge = forgetEdge;
    this.steps = steps;
    this.current = this.root = this.make(null, data);
    this.order.push(this.root);
  }
  private make(parent: UndoNode<T> | null, data: T) {
    const n: UndoNode<T> = { id: ++next, parent, children: [], preferred: null, at: Date.now(), data, units: 0,
      ordinal: this.base + this.order.length, depth: parent ? parent.depth + 1 : 0, lane: parent?.lane ?? 0 };
    this.index.set(n.id, n);
    return n;
  }
  get(id: number) { return this.index.get(id) ?? L.signal('user-error', 'Undo state is no longer available') as never; }
  find(id: number) { return this.index.get(id); }
  nodes() { return Array.from(this.index.values(), info); }
  entries(attached: () => boolean): UndoMetadataCursor {
    const it = this.index.values(), generation = this.generation;
    return {
      current: this.current.id, size: this.order.length,
      rank: id => this.get(id).ordinal - this.base,
      follow: (rank, parent, count) => {
        let n = this.order[rank];
        for (let k = Math.min(count, this.order.length); k > 0; k--) {
          const next = parent ? n.parent : n.preferred;
          if (!next) break;
          n = next;
        }
        return n.ordinal - this.base;
      },
      at: rank => { const n = this.order[rank]; return { ...info(n), lane: n.lane }; },
      valid: () => this.generation === generation && attached(),
      next() { const n = it.next(); return n.done ? null : info(n.value); },
    };
  }
  // Only for a fork or a pruned sibling. Extending a linear history takes
  // constant work, and page reads never have to traverse any preceding nodes.
  private reindex(start: number) {
    for (let i = start; i < this.order.length; i++) {
      const n = this.order[i];
      n.ordinal = this.base + i;
      n.lane = n.parent ? n.parent.lane + Number(n.parent.children.length > 1) : 0;
    }
  }
  append(data: T, run?: number) {
    const n = this.make(this.current, data);
    n.run = run;
    this.states += starts(n);
    this.current.children.push(n);
    if (this.order.at(-1) === this.current) this.order.push(n);
    else {
      const start = this.current.ordinal - this.base + 1;
      let end = start;
      while (end < this.order.length && this.order[end].depth > this.current.depth) end++;
      this.order.splice(end, 0, n);
      this.reindex(this.current.children.length === 2 ? start : end);
    }
    this.move(n);
    return n;
  }
  insert(node: UndoNode<T>, data: T) {
    const parent = node.parent!, n = this.make(parent, data);
    n.at = node.at;
    parent.children[parent.children.indexOf(node)] = n;
    parent.preferred = n;
    this.states += 1 - starts(node);
    n.children.push(node); n.preferred = node; node.parent = n;
    this.states += starts(node);
    const start = node.ordinal - this.base;
    this.order.splice(start, 0, n);
    let i = start + 1;
    do this.order[i].depth++; while (++i < this.order.length && this.order[i].depth > n.depth);
    this.reindex(start);
    this.generation++;
  }
  /* Preferred edges above current always point towards it. Undo makes the departed child the default redo. */
  move(node: UndoNode<T>) {
    this.generation++;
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
  macro(undo: boolean) {
    let n = undo ? this.current : this.current.preferred;
    const run = n?.run;
    if (!n || run === undefined || undo && !n.parent) return null;
    if (undo) while (n.run === run && n.parent) n = n.parent;
    else while (n.preferred?.run === run) n = n.preferred;
    return { to: n, run };
  }
  addWeight(units: number) {
    this.current.units += units; this.units += units;
    this.limit();
  }
  private release(n: UndoNode<T>) {
    this.units -= n.units;
    n.units = 0;
    this.forgetEdge(n.data);
  }
  private drop(n: UndoNode<T>) {
    const nodes = [n];
    for (const { children } of nodes) for (const child of children) nodes.push(child);
    for (const node of nodes.reverse()) {
      this.states -= starts(node);
      this.release(node);
      this.index.delete(node.id);
    }
  }
  private limit() {
    while (this.states > STATES || this.index.size > this.steps || this.units > UNITS) {
      const old = this.root, keep = old.preferred;
      if (!keep || keep === this.current && old.children.length === 1) return;
      const other = old.children.find(child => child !== keep);
      if (other) {
        old.children.splice(old.children.indexOf(other), 1);
        const i = other.ordinal - this.base;
        this.drop(other);
        this.order.splice(i, this.order.length - this.index.size);
        this.reindex(1); this.generation++;
        continue;
      }
      this.index.delete(old.id);
      this.states -= 1 + starts(keep);
      this.release(keep); keep.parent = null; this.root = keep; this.trimmed = true;
      this.states++;
      this.order.shift(); this.base++; this.generation++;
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
