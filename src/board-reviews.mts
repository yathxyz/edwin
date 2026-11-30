// Board review rules shared by the server and standalone editors; only the hosts touch files or buffers.
import { parseFile } from './notes-parse.mts';
import type { Grammar } from './notes-parse.mts';

type Review = Record<string, unknown>;
type ReviewLogFields = { anchor: string; was?: string; error?: unknown };

export interface ReviewHost<B, W> {
  grammar(): Grammar;
  open(raw: unknown, create: boolean): B | Promise<B>;
  text(b: B): string;
  edit(b: B, ops: [number, string, string][], by: W): void | Promise<unknown>;
  bad(message: string): Error;
  log(fields: ReviewLogFields): void;
}

export interface ReviewStorage<T> {
  dir: string;
  list(): string[];
  read(name: string): string | null;
  prepareAppend(name: string): T;
  append(target: T, text: string): void;
}

type ReviewReader = Pick<ReviewStorage<unknown>, 'dir' | 'list' | 'read'>;

/* A card id without a block anchor: path#LINE, then #fwd, #rev or #cN for the cards of one block. */
const UNANCHORED_CARD = /^(.+)#(\d+)((?:#(?:fwd|rev|c\d+))?)$/;
const isReview = (r: unknown): r is Review => !!r && typeof r === 'object';

/* A new block anchor label: five base-36 characters. */
const mintAnchor = () => {
  let label = '';
  for (const byte of globalThis.crypto.getRandomValues(new Uint8Array(5))) label += (byte % 36).toString(36);
  return label;
};

/* A label from MINT that TAKEN (the file's anchors) does not hold, retried on a collision. */
export function freeAnchor(taken: Set<string>, mint: () => string = mintAnchor, tries = 100): string {
  for (let i = 0; i < tries; i++) { const label = mint(); if (!taken.has(label)) return label; }
  throw new Error('no free anchor label');
}

/* The review log is <notesDir>/.reviews/*.jsonl, one JSON object per line. Each file is read in name order. */
export function readReviews(storage: ReviewReader): { dir: string; reviews: unknown[] } {
  const reviews: unknown[] = [];
  let names: string[];
  try { names = storage.list().filter(name => name.endsWith('.jsonl')).sort(); }
  catch { return { dir: storage.dir, reviews }; }
  for (const name of names) {
    let text: string | null;
    try { text = storage.read(name); } catch { continue; }
    if (text === null) continue;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try { reviews.push(JSON.parse(line)); } catch { /* a torn line */ }
    }
  }
  return { dir: storage.dir, reviews };
}

export async function appendReviews<B, W, T>(host: ReviewHost<B, W>, storage: ReviewStorage<T>, hostLabel: string,
  reviews: unknown, writer: () => W): Promise<{ dir: string; appended: number; anchored?: Record<string, string> }> {
  if (!Array.isArray(reviews) || !reviews.every(isReview)) throw host.bad('reviews must be a list of objects');
  const target = storage.prepareAppend(`${hostLabel}.jsonl`);
  const { lines, anchored } = await anchorReviews(host, storage, reviews, writer());
  if (lines.length) storage.append(target, lines.map(r => JSON.stringify(r) + '\n').join(''));
  return Object.keys(anchored).length ? { dir: storage.dir, appended: lines.length, anchored } : { dir: storage.dir, appended: lines.length };
}

/* A review of path#LINE mints an anchor on the card's head and is logged under path#^LABEL instead. Prior reviews
   are copied to the stable id once; the old records remain in their logs. Unresolved cards are logged as given. */
async function anchorReviews<B, W>(host: ReviewHost<B, W>, storage: ReviewReader, reviews: Review[], by: W) {
  const out = reviews.map(r => ({ ...r })), copies: Review[] = [], anchored: Record<string, string> = {};
  const bases = new Map<string, string | null>();
  for (const r of out) {
    const m = typeof r.card === 'string' ? UNANCHORED_CARD.exec(r.card) : null;
    if (!m) continue;
    const old = `${m[1]}#${m[2]}`;
    if (!bases.has(old)) {
      let base: string | null = null;
      try { base = await anchorCard(host, m[1], Number(m[2]), by); }
      catch (e) {
        const cause = e as { code?: unknown; message?: unknown } | null;
        host.log({ anchor: old, error: cause?.code || cause?.message || String(e) });
      }
      bases.set(old, base);
      if (base) {
        anchored[old] = base;
        copyReviews(storage, old, base, copies);
      }
    }
    const base = bases.get(old);
    if (base) r.card = base + m[3];
  }
  return { lines: [...copies, ...out], anchored };
}

/* Return the anchored id of the card at LINE, minting an anchor if needed. */
async function anchorCard<B, W>(host: ReviewHost<B, W>, id: string, line: number, by: W): Promise<string | null> {
  const opened = host.open(id, false), b = opened instanceof Promise ? await opened : opened;
  const text = host.text(b), G = host.grammar();
  if (!parseFile(id, text, G).cards.some(c => c.line === line)) return null;
  const lines = text.split('\n'), head = lines[line - 1];
  const have = G.anchor.exec(head);
  if (have) return `${id}#^${have[1]}`;
  const taken = new Set<string>();
  for (const l of lines) { const m = G.anchor.exec(l); if (m) taken.add(m[1]); }
  const label = freeAnchor(taken), keep = head.trimEnd(), added = ` ^${label}`;
  const match = G.anchor.exec(keep + added);
  if (!match || match[1] !== label) return null;  // This grammar will not carry an anchor on this line.
  let pos = 0;
  for (let i = 0; i < line - 1; i++) pos += lines[i].length + 1;
  await host.edit(b, [[pos + keep.length, head.slice(keep.length), added]], by);
  const anchor = `${id}#^${label}`;
  host.log({ anchor, was: `${id}#${line}` });
  return anchor;
}

/* Copy uncopied reviews of OLD and its #fwd/#rev/#cN siblings to BASE. */
function copyReviews(storage: ReviewReader, old: string, base: string, out: Review[]) {
  const all = readReviews(storage).reviews, prefix = `${base}#`, done = new Set<string>();
  const key = (r: Review, card: string) => JSON.stringify([card, r.t, r.g]);
  for (const r of all) {
    if (isReview(r) && typeof r.from === 'string' && typeof r.card === 'string' && (r.card === base || r.card.startsWith(prefix))) {
      done.add(key(r, r.from));
    }
  }
  for (const r of all) {
    if (!isReview(r) || typeof r.card !== 'string' || typeof r.from === 'string') continue;
    const m = UNANCHORED_CARD.exec(r.card);
    if (!m || `${m[1]}#${m[2]}` !== old || done.has(key(r, r.card))) continue;
    out.push({ ...r, card: base + m[3], from: r.card });
  }
}
