// Bounded strings for asynchronous disk encoding. A rope chunk can be arbitrarily
// large, and a chunk boundary is not necessarily a Unicode scalar boundary.
const UNITS = 256 * 1024;
export function* textBlocks(chunks: Iterable<string>): Generator<string> {
  let block = '';
  for (const chunk of chunks) {
    for (let at = 0; at < chunk.length;) {
      const end = Math.min(chunk.length, at + UNITS - block.length);
      block += chunk.slice(at, end); at = end;
      if (block.length !== UNITS) continue;
      const last = block.charCodeAt(UNITS - 1);
      if (last >= 0xd800 && last <= 0xdbff) { yield block.slice(0, -1); block = block.slice(-1); }
      else { yield block; block = ''; }
    }
  }
  if (block) yield block;
}
