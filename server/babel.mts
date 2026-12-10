/// <reference path="../src/jobs.d.ts" />
/// <reference path="../src/babel-core.d.ts" />
/// <reference path="../src/drawing.d.ts" />
// edwind's Babel adapters: shared note buffers, file authority and tracked tangle jobs. src/babel-core.ts
// supplies the reader, result writer and tangle planner; scm/babel.scm runs the blocks.
import path from 'node:path';
import { ProtoError } from './proto.mts';
import { expandHome } from './paths.mts';
import { checkSaveRevision, FileError, sameFormat, visitedEntryKey } from './files.mts';
import type { Server, SchemeValue } from './main.mts';
import { realEntry, type SBuf, type Moved } from './buffers.mts';
import type { SchemeGen } from './threads.mts';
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
    const self = srv.buffers.ofEd(owner), version = owner.ver;
    if (!self || !self.file || self.file !== source) throw new S.SchemeError('file-error', 'Tangle the note from its own file buffer', []);
    if (owner.restriction) throw new S.SchemeError('user-error', 'Widen the note before tangling all outputs', []);
    const checkNote = () => {
      if (self.readOnly) throw new S.SchemeError('file-error', `${source}: ${self.readOnly}`, []);
      if (self.file !== source || owner.ver !== version || srv.buffers.byJid.get(self.jid) !== self)
        throw new S.SchemeError('file-error', 'The tangle source changed; run export again', []);
    };
    const job = jobs.start({ name: 'Babel tangle', owner, revision: version, kind: 'tangle', foreground: true }, async ctx => {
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
      checkNote();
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
        const key = sb.fileState?.disk.fileIdentity;
        if (!key) throw new S.SchemeError('file-error', `${f}: cannot prove tangle target identity`, []);
        if (key === self.fileState?.disk.fileIdentity) throw new S.SchemeError('file-error', `${f}: a note cannot tangle onto itself`, []);
        const spelling = globalThis.EdBabelCore.missingTangleKey(file);
        if (seen.has(key) || seen.has(spelling)) throw new S.SchemeError('file-error', `${f}: duplicate tangle destination`, []);
        seen.add(key); seen.add(spelling);
        const format = sb.ed.fileFormat!;
        const error = globalThis.EdFileCodec.encodingError(t, format.encoding);
        if (error) throw new S.SchemeError('file-error', `${f}: ${error}`, []);
        return { sb, f: path.normalize(f), file, t, format, key, spelling, revision: sb.fileState!.disk.revision, ver: sb.ver };
      });
      const checkClean = ({ sb, f, file, revision, ver, format, t }: typeof targets[number]) => {
        if (sb.modified || sb.hold?.ops.length || sb.diskChanged)
          throw new S.SchemeError('file-error', `${f}: save or revert the modified target before tangling`, []);
        if (sb.ver !== ver || sb.fileState?.disk.revision !== revision || sb.file !== file ||
            srv.buffers.byJid.get(sb.jid) !== sb || !sameFormat(sb.ed.fileFormat!, format))
          throw new S.SchemeError('file-error', `${f}: tangle target changed before replacement`, []);
        if (f !== file && realEntry(f) !== file) throw new S.SchemeError('file-error', `${f}: tangle target directory changed`, []);
        srv.buffers.checkSourceWrite(sb, undefined, sb.ed.textProperties?.has('read-only') && sb.text !== t ? [[0, sb.text, t]] : undefined);
      };
      // Check every destination before the first replacement, then recheck on
      // each target's queue. Refuse an uncertain dirty spelling without opening
      // its leaf or disclosing the path or contents of another client's buffer.
      const checkOtherWriters = (chosen: Map<string, SBuf>) => {
        checkNote();
        const input = visitedEntryKey(source);
        if (!input || chosen.has(input)) throw new S.SchemeError('file-error', 'The source is linked or aliases a tangle target', []);
        for (const b of srv.buffers.byJid.values()) {
          if (!b.file) continue;
          const known = chosen.get(globalThis.EdBabelCore.missingTangleKey(b.file));
          if (known && known !== b) throw new S.SchemeError('file-error', 'Ambiguous visited spelling of a tangle target', []);
          if ((b.ver === b.savedVer && !b.hold?.ops.length && !b.fileState?.writeCoding) || !b.modified) continue;
          let current: string | null;
          try { srv.auth.checkRead(b.file); current = visitedEntryKey(b.file); } catch { current = null; }
          if (!current || chosen.has(current) && chosen.get(current) !== b)
            throw new S.SchemeError('file-error', 'A modified file visitor may alias a tangle target; save or revert it first', []);
        }
      };
      try {
        for (const t of targets) checkClean(t);
        const all = new Map<string, SBuf>();
        for (const t of targets) { all.set(t.key, t.sb); all.set(t.spelling, t.sb); }
        checkOtherWriters(all);
      } catch (e) {
        if (e instanceof ProtoError || e instanceof FileError) throw new S.SchemeError('file-error', e.message, []);
        throw e;
      }
      const ids: string[] = [];
      for (const target of targets) {
        const { sb, f, file, t, format, key, spelling, revision, ver } = target;
        const chosen = new Map([[key, sb], [spelling, sb]]);
        const checkTarget = () => {
          checkOtherWriters(chosen);
          if (sb.fileState?.disk.revision !== revision || f !== file && realEntry(f) !== file)
            throw new S.SchemeError('file-error', `${file}: accepted target revision changed before saving`, []);
        };
        // Resolve aliases before queuing, and serialize only this target. Ordinary edits can still run.
        writing = (targetWrites.get(file) ?? Promise.resolve()).then(async () => {
          ctx.throwIfCancelled();
          ctx.setPlaceholder({ buffer: sb.ed, position: () => 0 });
          ctx.progress({ count: ids.length, total: files.length, message: `Writing ${sb.id}` });
          try {
            checkClean(target);
            checkSaveRevision(file, revision, true);
            checkTarget();
            const pending = sb.history.entries.get(ver)?.pending;
            // Once replaced, finish saving this version even if cancelled.
            const entry = await srv.buffers.replaceText(sb, t, by, { sourceWrite: true });
            // A no-op only owns the version it observed if that version survives its journal commit.
            if (!entry && pending) await pending;
            await srv.buffers.save(sb, { file, ver: entry?.ver ?? ver, format, checkTarget });
          } catch (e) {
            if (e instanceof ProtoError || e instanceof FileError) throw new S.SchemeError('file-error', e.message, []);
            throw e;
          }
        });
        const tail = writing.catch(() => {});
        targetWrites.set(file, tail);
        try { await writing; }
        finally {
          if (targetWrites.get(file) === tail) targetWrites.delete(file);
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
      r = srv.buffers.resolve(id, create, undefined, create);
      if ((r as Moved).moved) {
        if (create) throw new ProtoError('no_buffer', 'tangle target moved; choose its current name');
        r = srv.buffers.resolve((r as Moved).moved, false);
      }
    }
    catch (e) { if (e instanceof ProtoError || e instanceof FileError) throw new S.SchemeError('file-error', `${file}: ${e.message}`, []); throw e; }
    const sb = r as SBuf;
    if (sb.readOnly) throw new S.SchemeError('file-error', `${file}: ${sb.readOnly}`, []);
    return sb;
  }
}
