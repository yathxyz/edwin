/** Providers capture the authorized request at open. read consumes at most LIMIT
 * records; close synchronously revokes any in-flight read/child. Mutable Scheme
 * vectors are presentation, never a provider's private revision or route. */
type EdViewOwner = EdFrameState | EdBuffer;
type EdViewRow = [SchemeValue, SchemeValue, SchemeValue];
interface EdViewSource {
  read(limit: number, ms: number): Promise<{ rows: EdViewRow[]; done: boolean }>;
  valid?(): boolean;
  close(): void;
}
type EdViewFactory = (spec: SchemeValue[], owner: EdViewOwner) => EdViewSource;
interface EdApi {
  directoryView?: EdViewFactory;
  grepView?: EdViewFactory;
  compileView?: EdViewFactory;
  historyView?: EdViewFactory;
  jobsView?: EdViewFactory;
  viewStreams: {
    owner(value: SchemeValue): EdViewOwner;
    open(owner: SchemeValue, spec: SchemeValue): SchemeForeign;
    check(stream: SchemeValue): EdViewSource;
    tie(stream: SchemeValue, buffer: EdBuffer): void;
    next(stream: SchemeValue, limit: SchemeValue, ms: SchemeValue): Promise<[EdViewRow[], SchemeForeign | false]>;
    release(stream: SchemeValue): void;
    retire(buffer: EdBuffer): void;
    close(stream: SchemeValue): false;
    shutdown(): void;
  };
}
