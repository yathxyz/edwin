/// <reference path="../src/jobs.d.ts" />
/// <reference path="../src/babel-core.d.ts" />
/// <reference path="../src/drawing.d.ts" />
// edwind's Babel adapters: shared note buffers, file authority and tracked tangle jobs. src/babel-core.ts
// supplies the reader, result writer and tangle planner; scm/babel.scm runs the blocks.
import fs from 'node:fs';
import path from 'node:path';
import { isObj, ProtoError } from './proto.mts';
import { expandHome, PathError, under } from './paths.mts';
import { checkSaveRevision, FileError, missingSaveRevision, newFileState, sameFormat, visitedEntryKey, type SaveRevision } from './files.mts';
import { randomId } from './journal.mts';
import type { Server, SchemeValue } from './main.mts';
import { OUTSIDE_WRITE_ROOTS, realEntry, type SBuf, type Moved } from './buffers.mts';
import type { SchemeGen } from './threads.mts';

interface Target {
  operand: string; file: string; probe: string; output: string; sb: SBuf | null;
  key: string; spelling: string; revision: SaveRevision; ver: number; format: EdFileFormat;
}

import '../src/babel-core.ts';

const { install: installReader } = globalThis.EdBabelCore;
export const { parse, resultText, expand, tangleFiles, delimited, markdownAttrs, babelTanglePlan } = globalThis.EdBabelCore;

export const name = 'babel';
export async function install(srv: Server): Promise<void> {
  const { L } = srv, S = L.S;
  const D = (nm: string, args: string, doc: string, fn: (args: SchemeValue[]) => SchemeValue, gen?: (args: SchemeValue[]) => SchemeGen) => { const f = L.D(nm, args, doc, fn); f.where = 'server'; if (gen) f.gen = gen; return f; };
  const jobs: EdJobs = srv.Ed.jobs;
  const targetWrites = new Map<string, Promise<void>>();
  const reviewing = new WeakSet<object>();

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
  D('%babel-tangle', 'text base directory note', 'Prepare the live note’s export; write only after its calling client approves the canonical paths.', () => {
    throw new S.SchemeError('cannot-block', '%babel-tangle: cannot wait here', []);
  }, function* ([text, base, dir, note]) {
    const source = S.str(note, '%babel-tangle'), owner = srv.Ed.E.current, self = srv.buffers.ofEd(owner);
    if (!self || !self.file || self.file !== source) throw new S.SchemeError('file-error', 'Tangle the note from its own file buffer', []);
    if (owner.restriction) throw new S.SchemeError('user-error', 'Widen the note before tangling all outputs', []);
    const thread = srv.threads.current, client = thread?.client, frame = thread?.frame;
    // Headless clients must explicitly implement the same challenge/response; never mistake an
    // ordinary Scheme call (or an old client's generic y-or-n answer) for approval of these files.
    if (!thread || !client || !thread.rid || client.caps.tangleReview !== true || !(frame || client.kind === 'cli'))
      throw new S.SchemeError('user-error', 'Run babel-tangle in an editor frame to review the prepared export', []);
    const reviewer = frame ?? client;
    if (reviewing.has(reviewer)) throw new S.SchemeError('user-error', 'Finish the pending tangle review first', []);
    const fail = (why: string): never => { throw new S.SchemeError('file-error', why, []); };
    const directory = path.dirname(source), basename = path.parse(source).name;
    if (text !== owner.text || base !== basename || dir !== directory)
      return fail('Tangle requires the exact source text, name and directory of the current file buffer');
    const version = owner.ver, ver = self.ver, grant = frame || client.buffers.has(self) ? srv.buffers.sourceGrant(client, self) : undefined;
    const checkNote = () => {
      if (client.closed || frame?.closed || !thread.alive || thread.ts.unwinding) fail('The tangle reviewer is no longer available');
      if (grant) srv.buffers.checkGrant(self, grant);
      srv.auth.checkRead(source); srv.auth.agent?.checkNamed(source);
      if (self.readOnly && self.readOnly !== OUTSIDE_WRITE_ROOTS) fail(`${source}: ${self.readOnly}`);
      if (self.file !== source || owner.ver !== version || self.ver !== ver || owner.text !== text || owner.restriction ||
          self.hold?.ops.length || srv.buffers.byJid.get(self.jid) !== self) fail('The tangle source changed; run export again');
    };
    // Check lexical authority before probing. If a parent is missing, pin its first absent
    // component in the nearest existing directory. Do not let a review (or its rejection)
    // create output directories; only the approved commit can use the normal notesDir walk.
    const locate = (operand: string) => {
      const { auth } = srv, root = auth.realNotesDir();
      auth.checkWrite(operand);
      let first = operand;
      while (!fs.lstatSync(path.dirname(first), { throwIfNoEntry: false })) first = path.dirname(first);
      const probe = realEntry(first), file = auth.checkWrite(probe + operand.slice(first.length));
      if ((under(operand, root) && !under(file, root)) || (first !== operand && !under(file, root)))
        fail(`${operand}: a missing or linked directory is outside the notes directory`);
      return { file, probe };
    };
    const prepare = ([name, output]: [string, string]): Target => {
      const operand = path.resolve(directory, name), { file, probe } = locate(operand);
      const sb = probe === file ? sbufOf(operand, 'review') : null;
      const spelling = globalThis.EdBabelCore.missingTangleKey(file);
      if (sb === self || file === source) fail(`${file}: a note cannot tangle onto itself`);
      if (sb && sb.file !== file) fail(`${file}: tangle target moved`);
      const key = sb ? sb.fileState?.disk.fileIdentity : spelling;
      const revision = sb ? sb.fileState?.disk.revision : missingSaveRevision(probe);
      if (!key || !revision) return fail(`${file}: cannot prove tangle target identity`);
      if (key === self.fileState?.disk.fileIdentity) fail(`${file}: a note cannot tangle onto itself`);
      const format = sb ? sb.ed.fileFormat! : newFileState().disk.format;
      const error = globalThis.EdFileCodec.encodingError(output, format.encoding);
      if (error) fail(`${file}: ${error}`);
      return { sb, operand, file, probe, output, format, key, spelling, revision, ver: sb?.ver ?? 0 };
    };
    const checkClean = (target: Target) => {
      const { sb, file, revision, ver, format, output } = target;
      const now = locate(target.operand);
      if (now.file !== file || now.probe !== target.probe || srv.buffers.byFile(file) !== sb)
        fail(`${file}: tangle target or its visitor changed during review`);
      if (sb) {
        if (sb.modified || sb.hold?.ops.length || sb.diskChanged) fail(`${file}: save or revert the modified target before tangling`);
        if (sb.ver !== ver || sb.fileState?.disk.revision !== revision || sb.file !== file ||
            srv.buffers.byJid.get(sb.jid) !== sb || !sameFormat(sb.ed.fileFormat!, format))
          fail(`${file}: tangle target changed before replacement`);
        srv.buffers.checkSourceWrite(sb, undefined, sb.ed.textProperties?.has('read-only') && sb.text !== output ? [[0, sb.text, output]] : undefined, 'file');
      }
      checkSaveRevision(target.probe, revision, true);
    };
    const checkOtherWriters = (chosen: Map<string, SBuf | null>) => {
      checkNote();
      const input = visitedEntryKey(source);
      if (!input || chosen.has(input)) fail('The source is linked or aliases a tangle target');
      for (const b of srv.buffers.byJid.values()) {
        if (!b.file) continue;
        const spelling = globalThis.EdBabelCore.missingTangleKey(b.file);
        if (chosen.has(spelling) && chosen.get(spelling) !== b) fail('Ambiguous visited spelling of a tangle target');
        if ((b.ver === b.savedVer && !b.hold?.ops.length && !b.fileState?.writeCoding) || !b.modified) continue;
        let current: string | null;
        try { srv.auth.checkRead(b.file); current = visitedEntryKey(b.file); } catch { current = null; }
        if (!current || chosen.has(current) && chosen.get(current) !== b)
          fail('A modified file visitor may alias a tangle target; save or revert it first');
      }
    };
    reviewing.add(reviewer);
    try {
      checkNote();
      const { EdPool } = globalThis as typeof globalThis & {
        EdPool: { run<T>(name: string, args: unknown, opts: { fallback: 'local' }): Promise<T> & { cancel(o: { hard: boolean }): void } };
      };
      const work = EdPool.run<BabelTanglePlan>('babel-tangle-plan', { text, base, sourceName: source }, { fallback: 'local' });
      let result: BabelTanglePlan;
      try { result = yield new S.Block(work, 'planning source blocks'); }
      finally { work.cancel({ hard: true }); }
      checkNote();
      if ('error' in result) throw new S.SchemeError('user-error', `babel-tangle: ${result.error}`, []);
      if (!result.files.length) throw new S.SchemeError('user-error', 'No block of this note has tangle=', []);
      for (const [name] of result.files) if (!globalThis.EdBabelCore.literalTanglePath(name))
        fail(`${name}: tangle target must be a literal local file name`);
      const targets = result.files.map(prepare);
      const all = new Map<string, SBuf | null>();
      for (const t of targets) {
        if (all.has(t.key) || all.has(t.spelling)) fail(`${t.file}: duplicate tangle destination`);
        all.set(t.key, t.sb); all.set(t.spelling, t.sb);
      }
      const checkAll = () => { checkOtherWriters(all); for (const t of targets) checkClean(t); };
      checkAll();
      const paths = targets.map(t => t.file), ticket = randomId(16);
      const timer = setTimeout(() => thread.interrupt(new S.SchemeError('quit', 'The tangle review expired; export again', [])), 120_000);
      let answer: unknown;
      try {
        answer = yield* srv.threads.askG(thread, 'tangle-review', 'Review the canonical tangle outputs', { ticket, source: self.id, incarnation: self.incarnation, ver }, paths);
      } finally { clearTimeout(timer); }
      if (answer === false) return false;
      if (!isObj(answer) || answer.ticket !== ticket || !Array.isArray(answer.targets) || answer.targets.length !== paths.length ||
          !answer.targets.every((p, i) => p === paths[i])) fail('The answer did not approve this exact tangle plan');
      checkNote();

      const job = jobs.start({ name: 'Babel tangle', owner, revision: version, kind: 'tangle', foreground: true }, async ctx => {
        if (targets.some(t => !t.sb)) checkAll(); // directory creation is the first side effect
        for (const t of targets) {
          if (t.sb) continue;
          const sb = sbufOf(t.operand, true), disk = sb.fileState?.disk;
          if (sb.file !== t.file || !disk?.revision || disk.revision.entry !== null || !disk.fileIdentity ||
              missingSaveRevision(t.probe)?.parent !== t.revision.parent || !sameFormat(sb.ed.fileFormat!, t.format))
            return fail(`${t.file}: tangle target changed during directory preparation`);
          t.sb = sb; t.key = disk.fileIdentity; t.ver = sb.ver; t.revision = disk.revision; t.probe = t.file;
          all.set(t.spelling, sb); all.set(t.key, sb);
        }
        const ids: string[] = [];
        let writing: Promise<void> | undefined;
        ctx.onCancel(() => writing);
        for (const target of targets) {
          const { file, operand, sb: visitor, output, ver, revision, format, key, spelling } = target, sb = visitor!;
          const chosen = new Map([[key, sb], [spelling, sb]]);
          const checkTarget = () => {
            checkOtherWriters(chosen);
            if (sb.fileState?.disk.revision !== revision || locate(operand).file !== file) fail(`${file}: accepted target revision changed before saving`);
          };
          writing = (targetWrites.get(file) ?? Promise.resolve()).then(async () => {
            ctx.throwIfCancelled();
            ctx.setPlaceholder({ buffer: sb.ed, position: () => 0 });
            ctx.progress({ count: ids.length, total: targets.length, message: `Writing ${sb.id}` });
            // A wait on the first output may invalidate *any* of the reviewed receipts.
            if (!ids.length) checkAll();
            else { checkTarget(); checkClean(target); }
            const pending = sb.history.entries.get(ver)?.pending;
            const entry = await srv.buffers.replaceText(sb, output, thread.by, { sourceWrite: true });
            if (!entry && pending) await pending;
            await srv.buffers.save(sb, { file, ver: entry?.ver ?? ver, format, checkTarget });
          });
          const tail = writing.catch(() => {});
          targetWrites.set(file, tail);
          try { await writing; } finally {
            if (targetWrites.get(file) === tail) targetWrites.delete(file);
            ctx.setPlaceholder(); writing = undefined;
          }
          ids.push(sb.id); ctx.write(`${sb.id}\n`);
        }
        ctx.progress({ count: ids.length, total: ids.length });
        return ids;
      });
      try { return S.listOf(yield new S.Block(job.promise, 'tangling source blocks')); }
      finally { if (job.state === 'running') job.cancel(); }
    } catch (e) {
      if (e instanceof ProtoError || e instanceof FileError || e instanceof PathError) return fail(e.message);
      throw e;
    } finally { reviewing.delete(reviewer); }
  });

  /* An id for FILE as the buffers know it; an absolute path inside notesDir becomes notes-relative, so a new
     file there gets its directories (Buffers.resolve). */
  function sbufOf(file: string, create: boolean | 'review'): SBuf {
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
      r = srv.buffers.resolve(id, !!create, undefined, create);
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
