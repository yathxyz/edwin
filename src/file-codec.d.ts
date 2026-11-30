type EdFileEncoding = 'utf-8' | 'utf-16le' | 'utf-16be' | 'latin-1';
type EdFileCoding = EdFileEncoding | 'utf-8-bom';
interface EdFileFormat { encoding: EdFileEncoding; bom: boolean; eol: 'lf' | 'crlf'; binary: boolean }
interface EdDecodedFile extends EdFileFormat { text: string }
interface EdNativeFileDecoder {
  decodeUtf8(bytes: Uint8Array): string | null;
  decodeUtf8(bytes: Uint8Array, normalizeCRLF: true): string | [string] | null;
}
declare var EdFileCodec: {
  decode(bytes: Uint8Array, coding?: EdFileCoding): EdDecodedFile;
  encode(text: string, format: EdFileFormat): Uint8Array;
  preview(bytes: Uint8Array, capped: boolean): string | null;
  withCoding(format: EdFileFormat | undefined, coding: EdFileCoding): EdFileFormat;
  install(): void; // self-contained codec initializer, also used by native worker tasks
};
