/* A changed row has absolute, zero-based source line numbers (-1 for a gap). Word spans, when
   paired, are flat half-open UTF-16 offset pairs relative to line content, excluding its terminator. */
interface SideDiffRow { left: number; right: number; leftSpans?: number[]; rightSpans?: number[] }
interface SideDiffRange { leftFrom: number; leftTo: number; rightFrom: number; rightTo: number }
interface SideDiffHunk extends SideDiffRange { rows: SideDiffRow[] }
interface SideDiffSuccess { status: 'ok'; leftLines: number; rightLines: number; hunks: SideDiffHunk[] }
type SideDiffResult = SideDiffSuccess | { status: 'binary' } | { status: 'limit'; reason: 'size' | 'work' | 'line' };
type SideDiffSource = string | { id: string | number };
interface SideDiffArgs {
  left: SideDiffSource;
  right: SideDiffSource;
  ignoreWhitespace?: boolean;
  ignoreCase?: boolean;
}
interface SideDiffJobCtx {
  state: Map<string, unknown>;
  buffer(id: string | number): string;
  version(id: string | number): number;
  rope?(id: string | number): { readonly length: number } | null;
}
interface SideDiffLimits {
  chars: number;
  lines: number;
  /** UTF-16 units of physical line content, excluding LF or CRLF. */
  lineChars: number;
  rows: number;
  work: number;
  wordChars: number;
  wordTokens: number;
  wordWork: number;
}
declare var EdSideDiffAlgorithm: {
  job(args: SideDiffArgs, ctx?: SideDiffJobCtx): SideDiffResult;
  /** Starts of physical source lines, then the EOF offset (no phantom line after a final LF). */
  lineStarts(text: string): number[];
  limits: Readonly<SideDiffLimits>;
};
