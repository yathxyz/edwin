/* Shared between the classic-script desktop core and edwind's modules. Do not import the editor globals here. */
type BabelAttr = string | true;
interface BabelAttrs {
  id: string | null;
  classes: string[];
  attrs: Record<string, BabelAttr>;
  vars: [string, string][];
}
interface BabelFenceCandidate {
  pos: number;
  next: number; // Next row in the same position space (offsets for Markdown, line indices for Babel)
  line: string;
  continuation: boolean;
}
type BabelFenceContainer = number | '>'; // List continuation width, or a quote marker
interface BabelFenceDelimiter extends BabelFenceCandidate {
  prefix: string;
  quotePadding?: readonly number[];
  containers: BabelFenceContainer[];
  indent: number;
  ch: string;
  len: number;
  open: boolean;
  close: boolean;
}
interface BabelFenceRange {
  opener: BabelFenceDelimiter;
  closer: BabelFenceDelimiter | null;
  limit: number; // Closer, lost container line, or sentinel past the last line
}
interface BabelFenceRows {
  end: number;
  read(pos: number): { text: string; next: number };
  previous(pos: number): number;
}
interface BabelFenceResume {
  floor: number; // Start of prose after the last completed range
  seed: BabelFenceContainer[];
  afterRange?(floor: number, seed: BabelFenceContainer[]): boolean;
  beforeOpener?(opener: BabelFenceDelimiter): boolean;
  /* Skip rows already known to continue this exact open container. */
  validatedThrough?(open: BabelFenceDelimiter, check: number): number;
}
interface EdFenceBody {
  open: number;              // 0-based UTF-16 line starts in the source
  close: number;
  start: number;             // Half-open body span, excluding the final structural separator
  end: number;
  lang: string;
  terminator: string;        // Original separator, or '' if opener and closer are adjacent
  prefix: string;            // Canonical continuation before a logical body line
  minIndent: number;         // Required list spaces after the last quote; blank rows may omit them
  quotePadding?: readonly number[]; // Optional spaces before each quote marker in the canonical prefix
  openToken: number;         // Half-open spans of the original delimiter runs
  openTokenEnd: number;
  closeToken: number;
  closeTokenEnd: number;
}
interface BabelFenceText {
  readonly length: number;
  charCodeAt(pos: number): number;
  indexOf(needle: string, from?: number): number;
  slice(start: number, end?: number): string;
}
interface BabelResult {
  begin: number; end: number; text: string; error: boolean; of: string | null;
  image?: true;
  bodyStart?: number;        // UTF-16 offset of the image payload row
}
interface BabelSourceBlock {
  kind: 'src' | 'data';
  lang: string;
  id: string | null;
  attrs: Record<string, BabelAttr>;
  vars: [string, string][];
  begin: number;            // 0-based offset of the opening fence line
  headerStart: number;      // Includes physically affiliated Org headers, otherwise begin
  end: number;              // offset after the closing line and its newline
  line: number;             // 1-based line of the opening fence
  bodyStart: number;        // Half-open span of raw body text, before de-indenting or newline normalization
  bodyEnd: number;
  closed: boolean;
  fence: EdFenceBody | null;
  body: string;
  result: BabelResult | null;
}
interface BabelParsed { blocks: BabelSourceBlock[]; results: BabelResult[]; environment: string | null }
interface BabelTangleArgs { text: string; base: string; sourceName?: string }
type BabelTanglePlan = { files: [string, string][] } | { error: string };
interface BabelTangleRun {
  from: number; to: number; // Half-open UTF-16 output span
  origin: number; block: number; // Physical note gap and containing opener line start
  kind: 'literal' | 'expansion' | 'generated'; // Only literal advances origin with the output
}
interface BabelTangleOutput { name: string; text: string; runs: BabelTangleRun[] }
interface BabelTangleLimits {
  work?: number; outputUnits?: number;
  pieces?: number; occurrences?: number; literalUnits?: number;
}
interface BabelTangleIndex {
  readonly names: readonly string[];
  /** Selected physical headers in note order. [headerStart, bodyStart) is the verbatim header. */
  blocks(name: string): readonly BabelSourceBlock[];
  project(name: string, limits?: BabelTangleLimits): BabelTangleOutput | undefined;
}
interface BabelNoteSnapshot { readonly text: string; ver: number; rope: object; name: string; file?: string | null }

type BabelValue<V> = V | string | number | boolean;
interface BabelScheme<V> {
  Sym: new (name: string) => { name: string };
  SchemeError: new (kind: string, message: string, irritants: BabelValue<V>[]) => Error;
  intern(name: string): V;
  cons(car: BabelValue<V>, cdr: BabelValue<V>): V;
  listOf(values: BabelValue<V>[]): V;
  str(value: V, who: string): string;
  truthy(value: V): boolean;
}
interface BabelLisp<V> {
  S: BabelScheme<V>;
  D(name: string, args: string, doc: string, fn: (args: V[]) => BabelValue<V>): ((args: V[]) => BabelValue<V>) & { where?: string };
  readAll(text: string): V[];
  absent(value: V): boolean;
}
interface BabelCoreApi {
  literalTanglePath(name: string): boolean;
  missingTangleKey(canonical: string): string;
  fenceCandidate(line: string, pos: number, next: number): BabelFenceCandidate | null;
  fenceDelimiters(candidates: Iterable<BabelFenceCandidate>, from: number, rows: BabelFenceRows, markdown?: RegExp,
    initial?: BabelFenceDelimiter, resume?: BabelFenceResume): BabelFenceRange[];
  fenceInfo(line: string, fence: BabelFenceDelimiter): BabelAttrs & { lang: string };
  fenceLinePrefix(line: string, prefix: string, minIndent?: number, quotePadding?: readonly number[]): number | null;
  fenceContentEnd(text: BabelFenceText, start: number, close: number): number;
  fenceBodySpan(text: BabelFenceText, open: number, close: number, start: number, lang: string, opener: BabelFenceDelimiter, closer: BabelFenceDelimiter): EdFenceBody;
  frontMatterFrom(text: BabelFenceText): number;
  hasFrontMatterOpener(text: BabelFenceText): boolean;
  hasFrontMatterCloser(row: string): boolean;
  parse(text: string): BabelParsed;
  resultText(id: string | null, payload: string, error: boolean, image?: boolean): string;
  expand(parsed: BabelParsed, b: BabelSourceBlock): string;
  executionCode(parsed: BabelParsed, b: BabelSourceBlock): string;
  tangleFiles(parsed: BabelParsed, base: string): [string, string][];
  tangleTargetNames(parsed: BabelParsed, base: string): string[];
  tangleProjection(text: string, base: string, onParsed?: (parsed: BabelParsed) => void): BabelTangleOutput[];
  tangleIndex(text: string, base: string, sourceName?: string): BabelTangleIndex;
  /** A validated batch may reuse its private draft index on publication of those exact operations. */
  tangleSourceIndex(note: BabelNoteSnapshot, base: string, ops?: readonly unknown[], draft?: string): BabelTangleIndex;
  delimited(text: string, sep: string): string[][];
  markdownAttrs(s?: string): BabelAttrs;
  babelTanglePlan(args: BabelTangleArgs): BabelTanglePlan;
  install<V>(L: BabelLisp<V>, where?: 'server'): void;
}

declare var EdBabelCore: BabelCoreApi;
