interface FuzzyList {
  labels: string[];
  /** If supplied, highlights refer to these strings rather than to the search labels. */
  display?: string[];
  keys?: string[];
  groups?: Int32Array;
}
interface FuzzyQuery {
  query: string;
  usage?: Record<string, number>;
  def?: string;
  sourceOrder?: boolean;
  exact?: string;
  /** Include highlight runs for a nonempty query. */
  highlight?: boolean;
}
type FuzzySpan = [number, number];
interface FuzzyRanks {
  indices: Int32Array;
  /** Offsets by rank row into the flat [start, end] UTF-16 pairs, including the terminal offset. */
  offsets?: Int32Array;
  spans?: Int32Array;
}
interface FuzzyJobCtx { state: Map<string, unknown> }
declare var EdFuzzy: {
  rank(list: FuzzyList, opts: FuzzyQuery): Int32Array;
  rankWithMarks(list: FuzzyList, opts: FuzzyQuery): FuzzyRanks;
  rankIncremental(list: FuzzyList, opts: FuzzyQuery, current: () => boolean): Promise<FuzzyRanks | null>;
  sortedSteps<T>(rows: T[], compare: (a: T, b: T) => number): Generator<void, T[]>;
  listJob(args: { key: number; list: FuzzyList }, ctx: FuzzyJobCtx): boolean;
  unlistJob(args: { key: number }, ctx: FuzzyJobCtx): boolean;
  rankJob(args: FuzzyQuery & { key: number }, ctx: FuzzyJobCtx): FuzzyRanks;
  deps: Function[];
};
