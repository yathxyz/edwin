import assert from 'node:assert/strict';
import { after } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startEdwin, type Edwin } from './headless.mts';
import { checkedLocalFiles } from './checked-local-files.mts';

// A fresh editor image per test file and a real file per note. The generator check uses the same keys and bytes.
export async function excerptFixture({ checkedFiles = false } = {}) {
  const ed = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct', workers: false });
  const { Ed, E, L } = ed, ev = ed.eval;
  const dir = mkdtempSync(join(tmpdir(), 'edwin-excerpt-'));
  // Projection fixtures exercise literal CR/LF code units (including mixed
  // endings), not the file codec's normalized view. Keep real checked disk
  // receipts and writes for both kinds of visit.
  const codec = globalThis.EdFileCodec;
  const literalUTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const files = checkedLocalFiles(dir, checkedFiles ? codec : {
    ...codec, decode: bytes => ({ text: literalUTF8.decode(bytes), encoding: 'utf-8', bom: false, eol: 'lf', binary: false }),
  }), path = files.resolve;
  Ed.host.files = checkedFiles ? files : { ...files, stamp: undefined };
  after(() => { ev('(global-auto-revert-mode 0)'); rmSync(dir, { recursive: true, force: true }); });
  ev('(set! corfu-auto #f) (set! require-final-newline #f)');
  const command = (name: string) => ed.keys(`<cmd:${name}>`);
  const paste = (s: string) => { E.pasteText = s; return command('clipboard-yank'); };
  const groups = (b: Edwin) => (globalThis as typeof globalThis & { EdHistory: Edwin }).EdHistory.nodes(b).length;
  let id = 0;
  async function openNote(text: string, point: number) {
    Ed.deleteOtherWindows(E.sel);
    const file = path(`note-${++id}.md`); writeFileSync(file, text);
    const source = L.call('find-file', [file]), main = E.sel;
    ev('(evil-emacs-state)'); source.pt = point;
    await command('markdown-edit-code-body');
    assert.ok(E.current !== source && E.sel !== main, E.echo);
    assert.ok(main.buffer === source);
    const view = E.current, pane = E.sel;
    ev('(evil-emacs-state)');
    return { file, source, main, view, pane };
  }
  return { ed, Ed, E, L, ev, command, paste, openNote, groups, files };
}
