/// <reference path="../src/jobs.d.ts" />
/// <reference path="../src/babel-core.d.ts" />
/// <reference path="../src/drawing.d.ts" />
// edwind's Babel adapters: shared note buffers, file authority and tracked tangle jobs. src/babel-core.ts
// supplies the reader, result writer and tangle planner; scm/babel.scm runs the blocks.
import path from 'node:path';
import { ProtoError } from './proto.mts';
import { expandHome } from './paths.mts';
import { checkSaveRevision, FileError, sameFormat, tangleEntryKey } from './files.mts';
import type { Server, SchemeValue } from './main.mts';
import type { SBuf, Moved } from './buffers.mts';
import type { SchemeGen } from './threads.mts';
import { installMaterialization } from './babel-materialize.mts';
import type { By } from './proto.mts';

import '../src/babel-core.ts';

const { install: installReader } = globalThis.EdBabelCore;
export const { parse, resultText, expand, tangleFiles, delimited, markdownAttrs, babelTanglePlan } = globalThis.EdBabelCore;

export const name = 'babel';
export async function install(srv: Server): Promise<void> {
  const { L } = srv, S = L.S;
  const D = (nm: string, args: string, doc: string, fn: (args: SchemeValue[]) => SchemeValue, gen?: (args: SchemeValue[]) => SchemeGen) => { const f = L.D(nm, args, doc, fn); f.where = 'server'; if (gen) f.gen = gen; return f; };
  const jobs: EdJobs = srv.Ed.jobs;
  const targetWrites = new Map<string, Promise<void>>();
  const serialize = (file: string, write: () => Promise<void>) => {
    const work = (targetWrites.get(file) ?? Promise.resolve()).then(write);
    const tail = work.catch(() => {});
    targetWrites.set(file, tail);
    return work.finally(() => { if (targetWrites.get(file) === tail) targetWrites.delete(file); });
  };
  installMaterialization(srv, serialize);

  installReader(L, 'server');
  const drawing = globalThis.EdDrawing;
  drawing.daemon(() => srv.threads?.current?.frame ?? null);
  const drawFrame = L.CMD('%drawing-frame', '', 'line id', 'Read one visible drawing frame for this editor session.',
    ([line, id]: SchemeValue[]) => drawing.daemonFrame(S.int(line, '%drawing-frame'), S.str(id, '%drawing-frame')));
  drawFrame.where = 'server';
  D('%babel-expand-home', 'path', 'PATH with a leading ~/ (or a lone ~) made the home directory of the user edwind runs as.', ([p]) => expandHome(S.str(p, '%babel-expand-home')));
  /* The shared buffer of a note (an id as wb and the board name it: notes-relative, ~/… or absolute), for
     babel-run; the file is opened when no buffer has it. */
  D('%babel-note-buffer', 'file', 'The shared buffer of FILE (a notes-relative, ~/ or absolute path), opened when needed.', ([file]) => sbufOf(S.str(file, '%babel-note-buffer'), false).ed);
  D('%babel-tangle', 'text base directory note', 'Tangle Markdown TEXT relative to NOTE through the shared buffers, as one tracked job. Return the files written.', () => {
    throw new S.SchemeError('cannot-block', '%babel-tangle: cannot wait here', []);
  }, function* ([text, base, dir, note]) {
    const source = S.str(note, '%babel-tangle');
    const args = { text: S.str(text, '%babel-tangle'), base: S.str(base, '%babel-tangle'), sourceName: source };
    const directory = dir === false ? null : S.str(dir, '%babel-tangle');
    const cur = srv.threads?.current, by: By = cur ? cur.by : { kind: 'server', thread: 'babel-tangle' };
    const owner = srv.Ed.E.current;
    const job = jobs.start({ name: 'Babel tangle', owner, revision: owner?.ver, kind: 'tangle', foreground: true }, async ctx => {
      ctx.progress({ message: 'Reading source blocks' });
      const { EdPool } = globalThis as typeof globalThis & {
        EdPool: { run<T>(name: string, args: unknown, opts: { fallback: 'local' }): Promise<T> & { cancel(o: { hard: boolean }): void } };
      };
      const plan = EdPool.run<BabelTanglePlan>('babel-tangle-plan', args, { fallback: 'local' });
      let writing: Promise<void> | undefined;
      ctx.onCancel(() => { plan.cancel({ hard: true }); return writing; });
      const result = await plan;
      ctx.throwIfCancelled();
      if ('error' in result) throw new S.SchemeError('user-error', `babel-tangle: ${result.error}`, []);
      const { files } = result;
      if (!files.length) throw new S.SchemeError('user-error', 'No block of this note has tangle=', []);
      for (const [name] of files) if (!globalThis.EdBabelCore.literalTanglePath(name))
        throw new S.SchemeError('file-error', `${name}: tangle target must be a literal local file name`, []);
      const self = sbufOf(source, false), selfKey = self.file && tangleEntryKey(self.file);
      const seen = new Set<string>();
      const targets = files.map(([p, t]) => {
        ctx.throwIfCancelled();
        let f: string;
        if (path.isAbsolute(p)) f = p;
        else if (directory) f = `${directory}/${p}`;
        else throw new S.SchemeError('user-error', `${p} is relative, and this buffer visits no file`, []);
        if (!path.isAbsolute(f)) throw new S.SchemeError('error', `%babel-tangle: ${f} is not an absolute path`, []);
        const sb = sbufOf(f, true);
        if (sb === self) throw new S.SchemeError('file-error', `${f}: a note cannot tangle onto itself`, []);
        const file = sb.file;
        if (!file) throw new S.SchemeError('file-error', `${f}: not a file buffer`, []);
        const key = tangleEntryKey(file);
        if (!key) throw new S.SchemeError('file-error', `${f}: cannot prove tangle target identity`, []);
        if (key === selfKey) throw new S.SchemeError('file-error', `${f}: a note cannot tangle onto itself`, []);
        if (seen.has(key)) throw new S.SchemeError('file-error', `${f}: duplicate tangle destination`, []);
        seen.add(key);
        const format = sb.ed.fileFormat!;
        const error = globalThis.EdFileCodec.encodingError(t, format.encoding);
        if (error) throw new S.SchemeError('file-error', `${f}: ${error}`, []);
        return { sb, f, file, t, format };
      });
      const ids: string[] = [];
      for (const { sb, f, file, t, format } of targets) {
        // Resolve aliases before queuing, and serialize only this target. Ordinary edits can still run.
        writing = serialize(file, async () => {
          ctx.throwIfCancelled();
          if (sb.file !== file || srv.buffers.byJid.get(sb.jid) !== sb)
            throw new S.SchemeError('file-error', `${f}: tangle target moved or closed`, []);
          if (!sameFormat(format, sb.ed.fileFormat!)) throw new S.SchemeError('file-error', `${f}: tangle target coding changed`, []);
          ctx.setPlaceholder({ buffer: sb.ed, position: () => 0 });
          ctx.progress({ count: ids.length, total: files.length, message: `Writing ${sb.id}` });
          try {
            srv.buffers.checkSourceWrite(sb);
            if (sb.fileState?.disk.revision) checkSaveRevision(file, sb.fileState.disk.revision);
            if (sb.hold) srv.buffers.seq.flushHold?.(sb);
            const before = sb.ver;
            const pending = sb.history.entries.get(before)?.pending;
            // Once replaced, finish saving this version even if cancelled.
            const entry = await srv.buffers.replaceText(sb, t, by, { sourceWrite: true });
            // A no-op only owns the version it observed if that version survives its journal commit.
            if (!entry && pending) await pending;
            await srv.buffers.save(sb, { file, ver: entry?.ver ?? before, format });
          } catch (e) {
            if (e instanceof ProtoError || e instanceof FileError) throw new S.SchemeError('file-error', e.message, []);
            throw e;
          }
        });
        try { await writing; }
        finally {
          ctx.setPlaceholder();
          writing = undefined;
        }
        ids.push(sb.id);
        ctx.write(`${sb.id}\n`);
      }
      ctx.progress({ count: ids.length, total: files.length });
      return ids;
    });
    const ids: string[] = yield new S.Block(job.promise, 'tangling source blocks');
    return S.listOf(ids);
  });

  /* An id for FILE as the buffers know it; an absolute path inside notesDir becomes notes-relative, so a new
     file there gets its directories (Buffers.resolve). */
  function sbufOf(file: string, create: boolean): SBuf {
    let id = file;
    if (path.isAbsolute(file)) {
      const nd = srv.auth.realNotesDir(), norm = path.normalize(file);
      const rel = norm.startsWith(nd + '/') ? norm.slice(nd.length + 1) : null;
      // A notes-relative id names the same buffer the note's own links open, unless it would read as another kind
      // of id (name:BUFFER, ~/PATH).
      id = rel !== null && !/^(name:|~)/.test(rel) ? rel : norm;
    }
    let r: SBuf | Moved;
    try {
      r = srv.buffers.resolve(id, create);
      if ((r as Moved).moved) {
        if (create) throw new ProtoError('no_buffer', 'tangle target moved; choose its current name');
        r = srv.buffers.resolve((r as Moved).moved, false);
      }
    }
    catch (e) { if (e instanceof ProtoError) throw new S.SchemeError('file-error', `${file}: ${e.message}`, []); throw e; }
    const sb = r as SBuf;
    if (sb.readOnly) throw new S.SchemeError('file-error', `${file}: ${sb.readOnly}`, []);
    return sb;
  }
}
