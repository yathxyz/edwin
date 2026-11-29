interface FuzzyList {
  labels: string[];
  keys?: string[];
  groups?: Int32Array;
}
interface FuzzyQuery {
  query: string;
  usage?: Record<string, number>;
  def?: string;
  sourceOrder?: boolean;
  exact?: string;
}
type FuzzySpan = [number, number];
interface FuzzyJobCtx { state: Map<string, unknown> }
declare var EdFuzzy: {
  rank(list: FuzzyList, opts: FuzzyQuery): Int32Array;
  marks(text: string, query: string): FuzzySpan[];
  listJob(args: { key: number; list: FuzzyList }, ctx: FuzzyJobCtx): boolean;
  unlistJob(args: { key: number }, ctx: FuzzyJobCtx): boolean;
  rankJob(args: FuzzyQuery & { key: number }, ctx: FuzzyJobCtx): Int32Array;
  deps: Function[];
};
