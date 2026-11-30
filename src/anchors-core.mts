// Anchor coordinates and context relocation, shared by local files and shared buffers.
export const QUOTE = 24, PREFIX = 16;
const ID_MAX = 64, LABEL_MAX = 256;

export interface Anchor { id: string; pos: number; label?: string; quote: string; prefix: string; stale?: boolean }
interface AnchorText { length: number; slice(start: number, end: number): string; toString(): string }
interface AnchorOps {
  shiftMarker(pos: number, side: 'after', at: number, del: number, ins: number): number;
  splitsPair(text: AnchorText, pos: number): boolean;
}
type Op = [number, string, string];

export function shiftAnchors(anchors: Anchor[], ops: Op[], ot: Pick<AnchorOps, 'shiftMarker'>): void {
  for (const [pos, del, ins] of ops) {
    const span = Math.max(del.length, ins.length);
    for (const a of anchors) {
      a.pos = ot.shiftMarker(a.pos, 'after', pos, del.length, ins.length);
      if (pos <= a.pos + QUOTE && pos + span >= a.pos - PREFIX) a.stale = true;
    }
  }
}

export function captureAnchor(text: AnchorText, a: Anchor): void {
  a.quote = text.slice(a.pos, a.pos + QUOTE);
  a.prefix = text.slice(Math.max(0, a.pos - PREFIX), a.pos);
  delete a.stale;
}

// Prefer prefix+quote, then quote alone; in either case take the nearest occurrence.
function relocate(text: string, a: Anchor): number {
  if (a.quote) {
    for (const [needle, offset] of [[a.prefix + a.quote, a.prefix.length], [a.quote, 0]] as const) {
      let best = -1, distance = Infinity;
      for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) {
        const p = i + offset, d = Math.abs(p - a.pos);
        if (d < distance) { distance = d; best = p; }
      }
      if (best >= 0) return best;
    }
  }
  return Math.max(0, Math.min(a.pos, text.length));
}

export function refreshAnchors(anchors: Anchor[], text: AnchorText, disk: boolean): void {
  if (disk) {
    const flat = text.toString();
    for (const a of anchors) { a.pos = relocate(flat, a); captureAnchor(text, a); }
  } else {
    for (const a of anchors) if (a.stale) captureAnchor(text, a);
  }
}

export class AnchorInputError extends Error {}

export function validateAnchorInput(pos: number, label: unknown, id: unknown, byteLength: (text: string) => number): void {
  if (!Number.isInteger(pos) || pos < 0) throw new AnchorInputError('pos must be a non-negative integer');
  if (label != null && (typeof label !== 'string' || byteLength(label) > LABEL_MAX))
    throw new AnchorInputError(`label must be a string of at most ${LABEL_MAX} bytes`);
  if (id != null && (typeof id !== 'string' || !id || byteLength(id) > ID_MAX))
    throw new AnchorInputError(`id must be a string of at most ${ID_MAX} bytes`);
}

export function placeAnchor(anchors: Anchor[], rope: AnchorText, pos: number, label: unknown, id: unknown,
    split: AnchorOps['splitsPair'], random: () => string): Anchor {
  pos = Math.min(pos, rope.length);
  if (split(rope, pos)) pos--;
  let key = typeof id === 'string' ? id : '';
  if (!key || anchors.some(a => a.id === key)) {
    do { key = random(); } while (anchors.some(a => a.id === key));
  }
  const a: Anchor = { id: key, pos, quote: '', prefix: '' };
  if (typeof label === 'string' && label) a.label = label;
  captureAnchor(rope, a);
  return a;
}

export function visibleAnchors(anchors: readonly Anchor[]): { id: string; pos: number; label?: string }[] {
  return anchors.map(a => a.label ? { id: a.id, pos: a.pos, label: a.label } : { id: a.id, pos: a.pos });
}
