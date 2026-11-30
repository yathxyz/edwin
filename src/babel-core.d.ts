/* Shared between the classic-script desktop core and edwind's modules. Do not import the editor globals here. */
type BabelSyntax = 'markdown' | 'org';
type BabelAttr = string | true;
interface BabelResult { begin: number; end: number; text: string; error: boolean; form: 'fence' | 'lines' | 'block' | 'table' | 'empty'; of: string | null }
interface BabelSourceBlock {
  kind: 'src' | 'data' | 'table';
  lang: string;
  id: string | null;
  attrs: Record<string, BabelAttr>;
  vars: [string, string][];
  begin: number;            // 0-based offset of the block's first line (including an Org #+name: line)
  end: number;              // offset after the closing line and its newline
  line: number;             // 1-based line of the opening fence or #+begin_src
  body: string;
  result: BabelResult | null;
}
interface BabelParsed { syntax: BabelSyntax; blocks: BabelSourceBlock[]; results: BabelResult[] }
interface BabelTangleArgs { text: string; syntax: BabelSyntax; base: string }
type BabelTanglePlan = { files: [string, string][] } | { error: string };

type BabelValue<V> = V | string | number | boolean;
interface BabelScheme<V> {
  Sym: new (name: string) => { name: string };
  SchemeError: new (kind: string, message: string, irritants: BabelValue<V>[]) => Error;
  intern(name: string): V;
  cons(car: BabelValue<V>, cdr: BabelValue<V>): V;
  listOf(values: BabelValue<V>[]): V;
  arr(value: V): V[];
  display(value: V): string;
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
  parse(text: string, syntax: BabelSyntax): BabelParsed;
  resultText(syntax: BabelSyntax, id: string | null, payload: string | string[][], error: boolean): string;
  expand(parsed: BabelParsed, b: BabelSourceBlock): string;
  tangleFiles(parsed: BabelParsed, base: string): [string, string][];
  delimited(text: string, sep: string): string[][];
  orgTable(text: string): string[][];
  markdownAttrs(s?: string): { id: string | null; classes: string[]; attrs: Record<string, BabelAttr>; vars: [string, string][] };
  orgArgs(s: string): { attrs: Record<string, BabelAttr>; vars: [string, string][] };
  babelTanglePlan(args: BabelTangleArgs): BabelTanglePlan;
  install<V>(L: BabelLisp<V>, where?: 'server'): void;
  syntaxArg<V>(S: BabelScheme<V>, x: V, who: string): BabelSyntax;
}

declare var EdBabelCore: BabelCoreApi;
