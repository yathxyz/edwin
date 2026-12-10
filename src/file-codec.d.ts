type EdFileEncoding = 'utf-8' | 'utf-16le' | 'utf-16be' | 'latin-1';
type EdFileCoding = EdFileEncoding | 'utf-8-bom';
interface EdFileFormat { encoding: EdFileEncoding; bom: boolean; eol: 'lf' | 'crlf'; binary: boolean }
interface EdDecodedFile extends EdFileFormat { text: string }
/* A writable entry's revision describes its identity and exact bytes, not its decoded text or polling stamp. */
type EdDiskFileRevision = {
  kind: 'file'; parent: string; location: string; identity: string; stamp: string; content: string; permissions: string; readOnly?: true;
  mode?: number; links?: number;
};
type EdDiskMissingRevision = { kind: 'missing'; parent: string };
type EdMaterializationEntry = { kind: 'missing' | 'file' | 'other'; parent: string; parentIdentity: string };
type EdWritableDiskRevision = EdDiskFileRevision | EdDiskMissingRevision;
type EdDiskRevision = EdWritableDiskRevision | { kind: 'other' };
interface EdNativeFileDecoder {
  decodeUtf8(bytes: Uint8Array): string | null;
  decodeUtf8(bytes: Uint8Array, normalizeCRLF: true): string | [string] | null;
}
declare var EdFileCodec: {
  decode(bytes: Uint8Array, coding?: EdFileCoding): EdDecodedFile;
  encode(text: string, format: EdFileFormat): Uint8Array;
  encodingError(text: string, encoding: EdFileEncoding): string | null;
  preview(bytes: Uint8Array, capped: boolean): string | null;
  withCoding(format: EdFileFormat | undefined, coding: EdFileCoding): EdFileFormat;
  install(): void; // self-contained codec initializer, also used by native worker tasks
};
