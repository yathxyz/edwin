/// <reference path="./file-codec.d.ts" />
/* Disk bytes, never a transport string. Latin-1 here is ISO-8859-1, not Windows-1252. */
function installFileCodec() {
'use strict';
const UTF8 = [0xef, 0xbb, 0xbf], LE = [0xff, 0xfe], BE = [0xfe, 0xff];
const GIF8 = [0x47, 0x49, 0x46, 0x38], PDF = [0x25, 0x50, 0x44, 0x46, 0x2d];
const magic = [
  [0x89, 0x50, 0x4e, 0x47], [0xff, 0xd8, 0xff], // PNG, JPEG
  [0x7f, 0x45, 0x4c, 0x46], [0x4d, 0x5a, 0x90, 0],
  [0xfe, 0xed, 0xfa, 0xce], [0xfe, 0xed, 0xfa, 0xcf], [0xcf, 0xfa, 0xed, 0xfe],
  [0x50, 0x4b, 3, 4], [0x1f, 0x8b, 8], // zip, gzip
];
type Decoder = new (label: string, options: { fatal: boolean; ignoreBOM: boolean }) => { decode(bytes: Uint8Array): string };
const { TextDecoder: Decoder, __n: native } = globalThis as { TextDecoder?: Decoder; __n?: EdNativeFileDecoder };
const starts = (bytes: Uint8Array, prefix: number[]) => prefix.every((b, i) => bytes[i] === b);
function latin(bytes: Uint8Array) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 16384) text += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return text;
}
function binaryMagic(bytes: Uint8Array) {
  // The SSH helper mirrors this policy; both use test/fixtures/file-codec.json.
  if (magic.some(m => starts(bytes, m))) return true;
  // GIF's ASCII version string is only a hint. Check for a screen descriptor
  // and the first block after the optional global color table.
  if (starts(bytes, GIF8) && bytes.length >= 14
      && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61
      && (bytes[6] || bytes[7]) && (bytes[8] || bytes[9])) {
    const block = 13 + (bytes[10] & 0x80 ? 6 << (bytes[10] & 7) : 0);
    if (block > 13 && bytes[block] === 0x3b && block === bytes.length - 1) return true; // palette-only stream
    if (bytes[block] === 0x21 && [0x01, 0xf9, 0xfe, 0xff].includes(bytes[block + 1])) return true;
    if (bytes[block] === 0x2c && block + 10 < bytes.length) {
      const packed = bytes[block + 9];
      const lzw = bytes[block + 10 + (packed & 0x80 ? 6 << (packed & 7) : 0)];
      if (lzw >= 2 && lzw <= 8) return true;
    }
  }
  if (starts(bytes, PDF)) {
    const head = latin(bytes.subarray(0, 1024));
    return /^%PDF-[0-9]\.[0-9][\r\n]/.test(head) &&
      (/[\r\n][ \t]*[0-9]+[ \t]+[0-9]+[ \t]+obj\b/.test(head) ||
       /[\r\n]startxref[\r\n]+[0-9]+[\r\n]+%%EOF[ \t\r\n\f]*$/.test(latin(bytes.subarray(-1024))));
  }
  return false;
}
function utf16(bytes: Uint8Array, le: boolean) {
  if (bytes.length % 2) return null;
  // Most browser/Node runs have TextDecoder; embedded V8 has no Web APIs.
  if (Decoder) {
    try { return new Decoder(le ? 'utf-16le' : 'utf-16be', { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { return null; }
  }
  let text = '';
  const units = new Uint16Array(Math.min(bytes.length / 2, 16384));
  for (let i = 0; i < bytes.length;) {
    const n = Math.min((bytes.length - i) / 2, units.length);
    for (let j = 0; j < n; j++, i += 2) units[j] = le ? bytes[i] | bytes[i + 1] << 8 : bytes[i] << 8 | bytes[i + 1];
    text += String.fromCharCode(...units.subarray(0, n));
  }
  return text.isWellFormed() ? text : null;
}
let decoder: InstanceType<Decoder> | undefined;
function utf8(bytes: Uint8Array): string | null {
  if (!Decoder) return native!.decodeUtf8(bytes);
  decoder ??= new Decoder('utf-8', { fatal: true, ignoreBOM: true });
  try { return decoder.decode(bytes); } catch { return null; }
}
function decode(bytes: Uint8Array, coding?: EdFileCoding): EdDecodedFile {
  const detected = starts(bytes, UTF8) ? 'utf-8' : starts(bytes, LE) ? 'utf-16le' : starts(bytes, BE) ? 'utf-16be' : undefined;
  let encoding = coding === 'utf-8-bom' ? 'utf-8' : coding ?? detected ?? 'utf-8';
  let bom = encoding === detected;
  const binary = (): EdDecodedFile => ({ text: latin(bytes), encoding: 'latin-1', bom: false, eol: 'lf', binary: true });
  if (binaryMagic(bytes)) return binary();
  const body = bom ? bytes.subarray(encoding === 'utf-8' ? 3 : 2) : bytes;
  if ((encoding === 'utf-8' || encoding === 'latin-1') && body.includes(0)) return binary();
  // Native Edwin validates and normalizes UTF-8 before allocating its V8 string.
  const nativeUtf8 = encoding === 'utf-8' && !Decoder;
  const decoded = nativeUtf8 ? native!.decodeUtf8(body, true)
    : encoding === 'utf-8' ? utf8(body) : encoding === 'latin-1' ? latin(body) : utf16(body, encoding === 'utf-16le');
  if (Array.isArray(decoded)) return { text: decoded[0], encoding, bom, eol: 'crlf', binary: false };
  if (nativeUtf8 && decoded !== null) return { text: decoded, encoding, bom, eol: 'lf', binary: false };
  let text = decoded;
  if (text === null) {
    if (bytes.includes(0)) return binary();
    if (coding) throw new Error(`File is not valid ${coding}`);
    encoding = 'latin-1'; bom = false; text = latin(bytes);
  }
  if (text.includes('\0')) return binary();
  // Mixed endings stay literal: a global conversion would change untouched lines on save.
  const crlf = text.includes('\r\n') && !/(^|[^\r])\n/.test(text);
  return { text: crlf ? text.replace(/\r\n/g, '\n') : text, encoding, bom, eol: crlf ? 'crlf' : 'lf', binary: false };
}
function encodingError(text: string, encoding: EdFileEncoding): string | null {
  if (encoding === 'latin-1') return /[^\x00-\xff]/.test(text) ? 'Text contains a character that cannot be saved as Latin-1' : null;
  return text.isWellFormed() ? null : 'Text contains an unpaired surrogate';
}
function encode(text: string, { encoding, bom, eol }: EdFileFormat) {
  const error = encodingError(text, encoding);
  if (error) throw new Error(error);
  if (eol === 'crlf') text = text.replace(/\n/g, '\r\n');
  if (encoding === 'utf-8') {
    if (bom) text = '\ufeff' + text;
    return typeof TextEncoder === 'undefined' ? native!.encodeUtf8(text) : new TextEncoder().encode(text);
  }
  if (encoding === 'latin-1') {
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
    return bytes;
  }
  const bytes = new Uint8Array((text.length + Number(bom)) * 2), le = encoding === 'utf-16le';
  if (bom) bytes.set(le ? LE : BE);
  const view = new DataView(bytes.buffer);
  for (let i = 0, j = bom ? 2 : 0; i < text.length; i++, j += 2) view.setUint16(j, text.charCodeAt(i), le);
  return bytes;
}
function preview(bytes: Uint8Array, capped: boolean) {
  if (capped && bytes.length) {
    if (starts(bytes, LE) || starts(bytes, BE)) {
      const le = starts(bytes, LE), end = bytes.length & ~1;
      const hi = bytes[end - (le ? 1 : 2)];
      bytes = bytes.subarray(0, hi >= 0xd8 && hi <= 0xdb ? end - 2 : end);
    } else {
      let i = bytes.length - 1;
      while (i > 0 && i >= bytes.length - 3 && (bytes[i] & 0xc0) === 0x80) i--;
      const c = bytes[i], n = c >= 0xf0 && c <= 0xf4 ? 4 : c >= 0xe0 && c <= 0xef ? 3 : c >= 0xc2 && c <= 0xdf ? 2 : 0;
      if (n > bytes.length - i && utf8(bytes.subarray(0, i)) !== null) bytes = bytes.subarray(0, i);
    }
  }
  const file = decode(bytes);
  return file.binary ? null : file.text;
}
function withCoding(format: EdFileFormat | undefined, coding: EdFileCoding): EdFileFormat {
  return {
    encoding: coding === 'utf-8-bom' ? 'utf-8' : coding,
    bom: coding === 'utf-8-bom' || coding === 'utf-16le' || coding === 'utf-16be',
    eol: format?.eol ?? 'lf', binary: false,
  };
}
/* Can TEXT of a file read in the format FROM be written in the format TO, now that the file has that one? Not when TO
   turns the line breaks of a mixed text, which are literal CR LF, into CR CR LF. */
const canTake = (text: string, from: EdFileFormat | undefined, to: EdFileFormat) => !to.binary && (!from ||
  !from.binary && from.encoding === to.encoding && !(from.eol === 'lf' && to.eol === 'crlf' && text.includes('\r\n')));
globalThis.EdFileCodec = { decode, encode, encodingError, preview, withCoding, canTake, install: installFileCodec };
}
installFileCodec();
