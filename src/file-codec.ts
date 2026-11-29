/// <reference path="./file-codec.d.ts" />
/* Disk bytes, never a transport string. Latin-1 here is ISO-8859-1, not Windows-1252. */
(function () {
'use strict';
const UTF8 = [0xef, 0xbb, 0xbf], LE = [0xff, 0xfe], BE = [0xfe, 0xff];
const magic = [
  [0x89, 0x50, 0x4e, 0x47], [0xff, 0xd8, 0xff], [0x47, 0x49, 0x46, 0x38], // images
  [0x7f, 0x45, 0x4c, 0x46], [0x4d, 0x5a, 0x90, 0], [0xfe, 0xed, 0xfa], [0xcf, 0xfa, 0xed, 0xfe],
  [0x50, 0x4b, 3, 4], [0x1f, 0x8b, 8], [0x25, 0x50, 0x44, 0x46, 0x2d], // zip, gzip, PDF
];
type Decoder = new (label: string, options: { fatal: boolean; ignoreBOM: boolean }) => { decode(bytes: Uint8Array): string };
const { TextDecoder: Decoder } = globalThis as { TextDecoder?: Decoder };
const native = globalThis as { __n?: { decodeUtf8(bytes: Uint8Array): string | null } };
const starts = (bytes: Uint8Array, prefix: number[]) => prefix.every((b, i) => bytes[i] === b);
function latin(bytes: Uint8Array) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 16384) text += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return text;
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
  if (!Decoder) return native.__n!.decodeUtf8(bytes);
  decoder ??= new Decoder('utf-8', { fatal: true, ignoreBOM: true });
  try { return decoder.decode(bytes); } catch { return null; }
}
function decode(bytes: Uint8Array, coding?: EdFileCoding): EdDecodedFile {
  const detected = starts(bytes, UTF8) ? 'utf-8' : starts(bytes, LE) ? 'utf-16le' : starts(bytes, BE) ? 'utf-16be' : undefined;
  let encoding = coding === 'utf-8-bom' ? 'utf-8' : coding ?? detected ?? 'utf-8';
  let bom = encoding === detected;
  const binary = (): EdDecodedFile => ({ text: latin(bytes), encoding: 'latin-1', bom: false, eol: 'lf', binary: true });
  if (magic.some(m => starts(bytes, m))) return binary();
  const body = bom ? bytes.subarray(encoding === 'utf-8' ? 3 : 2) : bytes;
  if ((encoding === 'utf-8' || encoding === 'latin-1') && body.includes(0)) return binary();
  let text = encoding === 'utf-8' ? utf8(body) : encoding === 'latin-1' ? latin(body) : utf16(body, encoding === 'utf-16le');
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
function encode(text: string, { encoding, bom, eol }: EdFileFormat) {
  if (eol === 'crlf') text = text.replace(/\n/g, '\r\n');
  if (encoding === 'utf-8') {
    if (!text.isWellFormed()) throw new Error('Text contains an unpaired surrogate');
    return new TextEncoder().encode(bom ? '\ufeff' + text : text);
  }
  if (encoding === 'latin-1') {
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code > 255) throw new Error('Text contains a character that cannot be saved as Latin-1');
      bytes[i] = code;
    }
    return bytes;
  }
  if (!text.isWellFormed()) throw new Error('Text contains an unpaired surrogate');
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
globalThis.EdFileCodec = { decode, encode, preview, withCoding };
})();
