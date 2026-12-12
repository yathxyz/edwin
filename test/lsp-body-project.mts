import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fakeProc } from './fake-proc.mts';
import { directFileIdentity } from './checked-local-files.mts';
import { createHost, loadEdwin, type Edwin } from './headless.mts';

interface Message {
  method?: string;
  params?: {
    rootUri?: string;
    textDocument?: { uri: string; languageId?: string; text?: string; version?: number };
    contentChanges?: { text: string }[];
    position?: { line: number; character: number };
    range?: { start: { line: number; character: number }; end: { line: number; character: number } };
  };
}

// One headless editor, with real project files and the desktop proc interface backed by Node children.
export async function bodyProject(mode: 'direct' | 'gen') {
  const proc = fakeProc();
  const traffic: Message[] = [];
  const trace: { onSend?: (message: Message) => void } = {};
  const host = Object.assign(createHost({ configDir: null, workers: false }), {
    proc: { ...proc, write(id: number, frame: string) {
      if (!frame.startsWith('Content-Length:')) return proc.write(id, frame); // external formatter stdin
      const message: Message = JSON.parse(frame.slice(frame.indexOf('\r\n\r\n') + 4));
      traffic.push(message);
      const wrote = proc.write(id, frame);
      trace.onSend?.(message);
      return wrote;
    } },
  });
  const Ed = loadEdwin(host, { mode });
  const runtime = globalThis as typeof globalThis & { L: Edwin };
  const { L } = runtime, E = Ed.E;
  assert.equal(L.S.mode, mode);
  Ed.boot({ host });
  await Ed.whenIdle();
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'edwin-lsp-body-')));
  mkdirSync(join(dir, '.git'));
  const read = (p: string) => existsSync(p) ? readFileSync(p, 'utf8') : null;
  Ed.host.files = {
    cwd: dir, exists: existsSync, resolve: (p: string) => resolve(dir, p), read,
    entryIdentity: directFileIdentity,
    stamp: (p: string, directory = false) => {
      const st = statSync(p, { bigint: true, throwIfNoEntry: false });
      return st && (directory ? st.isDirectory() : st.isFile()) ? `${st.dev}:${st.ino}:${st.mtimeNs}:${st.size}` : null;
    },
    readRegular: (p: string, max: number) => {
      if (!existsSync(p)) return null;
      const st = lstatSync(p);
      if (!st.isFile() || st.size > max) throw new Error('not a bounded regular file');
      return read(p);
    },
    write: writeFileSync, remove: (p: string) => rmSync(p, { force: true }), list: () => [],
    truename: (p: string) => existsSync(p) ? realpathSync(p) : p, label: basename,
  };
  L.evalText('(set! corfu-auto #f) (global-auto-revert-mode 0)');
  const sent = (method: string, uri?: string) => traffic.filter(m => m.method === method &&
    (uri === undefined || m.params?.textDocument?.uri === uri)).map(m => m.params!);
  const put = (name: string, text: string) => {
    const p = join(dir, name);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
    return p;
  };
  const until = async (condition: () => unknown, what: string, timeout = 8_000) => {
    const end = performance.now() + timeout;
    while (!condition()) {
      if (performance.now() > end) throw new Error(`waiting for ${what}; ${E.echo}`);
      await sleep(10);
    }
  };
  const opened = async (languageId: string) => {
    const doc = () => sent('textDocument/didOpen').findLast(m => m.textDocument?.languageId === languageId)?.textDocument;
    await until(doc, `${languageId} didOpen`);
    return doc()!;
  };
  const command = async (name: string) => {
    Ed.feedKey(`<cmd:${name}>`);
    await until(() => E.running === 0, name);
    await Ed.whenIdle();
  };
  const close = async () => {
    try { await Ed.lsp.shutdownAll(); }
    finally {
      for (const id of proc.running()) proc.kill(id, 'KILL');
      rmSync(dir, { recursive: true, force: true });
    }
  };
  return { Ed, E, L, dir, proc, trace, sent, until, opened, command, put, close };
}
