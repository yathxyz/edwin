// The board's wire-shaped query results do not depend on the editor owner or transport.
import type { NotesIndex } from './notes-index.mts';

export const BOARD_READS = ['notes-nodes', 'notes-file-by-id', 'notes-links', 'notes-cards', 'notes-tasks', 'notes-ambiguous-links'] as const;
export type BoardRead = typeof BOARD_READS[number];

export function boardParams(args: readonly unknown[]): Record<string, unknown> {
  const p = args[0];
  return p && typeof p === 'object' && !Array.isArray(p) ? p as Record<string, unknown> : {};
}

export function boardRead(index: NotesIndex, root: string, host: string, exists: () => boolean, cmd: BoardRead, args: readonly unknown[]) {
  const d = index.derived();
  switch (cmd) {
    case 'notes-nodes': {
      const limit = boardParams(args).limit;
      const count = typeof limit === 'number' && Number.isInteger(limit) ? limit
        : typeof limit === 'string' && /^\d+$/.test(limit) ? Number(limit) : Infinity;
      return { root, nodes: d.nodes.slice(0, count) };
    }
    case 'notes-file-by-id': return typeof args[0] === 'string' ? d.byNoteId.get(args[0]) ?? null : null;
    case 'notes-links': return { files: d.files, links: d.links, backlinks: d.backlinks, outlinks: d.outlinks };
    case 'notes-cards': return { root, exists: exists(), cards: d.cards };
    case 'notes-tasks': return { host, tasks: d.tasks };
    case 'notes-ambiguous-links': return d.ambiguous;
  }
}
