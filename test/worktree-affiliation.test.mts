import assert from 'node:assert/strict';
import path from 'node:path/posix';
import { test } from 'node:test';
import { startEdwin, type Edwin } from './headless.mts';

// Model only metadata and the ordinary discovery receipt. No OS files, repository, index,
// or children exist; the observable boundary is whether Vc would dispatch a write.
const { Ed } = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct', workers: false });
const { Vc } = globalThis as unknown as { Vc: Edwin };
for (const layout of ['gitfile', 'symlink', 'common', 'wrong backlink'] as const) {
  for (const opened of [true, false]) test(`${opened ? 'issued' : 'legacy'} write needs independent Git affiliation (${layout})`, async () => {
    const root = '/checked', marker = root + '/.git', common = '/storage';
    const admin = layout === 'common' ? marker : layout === 'wrong backlink' ? common + '/worktrees/id' : common;
    const dirs = new Set([root, common, admin, '/storage/worktrees', '/other']);
    const texts = new Map<string, string>();
    if (layout === 'gitfile' || layout === 'wrong backlink') texts.set(marker, `gitdir: ${admin}\n`);
    if (layout === 'common' || layout === 'wrong backlink') texts.set(admin + '/commondir', common + '\n');
    if (layout === 'wrong backlink') texts.set(admin + '/gitdir', '/other/.git\n');
    const real = (p: string) => layout === 'symlink' && p === marker ? common : path.normalize(p);
    const entry = (p: string) => p === marker && layout === 'symlink' ? { kind: 'link', dir: true, target: common } :
      texts.has(p) ? { kind: 'file', size: texts.get(p)!.length } : dirs.has(p) ? { kind: 'dir' } : null;
    const files = Ed.host.files, proc = Ed.host.proc;
    Ed.host.files = { tree: { entry }, cwd: root, exists: (p: string) => !!entry(p), resolve: real, truename: real,
      readRegular: (p: string) => texts.get(p) ?? null };
    Ed.host.proc = { vcProgram: () => '/installed/git', openCwd: (p: string) => ({ path: real(p), id: 1, valid: () => true, close() {} }) };
    Ed.host.storage.set('project-trust:' + root, 'yes');
    const commands: string[][] = [], spawn = Ed.proc.spawn;
    Ed.proc.spawn = (argv: string[], opts: Edwin) => {
      commands.push(argv);
      if (argv.includes('rev-parse')) {
        const fields = ['true', root, admin, common, admin + '/hooks'];
        if (argv.includes('--show-object-format')) fields.push('sha1');
        if (argv.includes('--show-ref-format')) fields.push('files');
        opts.onOut(fields.join('\n') + '\n');
      }
      return { argv, id: -1, write: () => false, closeStdin() {}, kill: () => false,
        exit: Promise.resolve({ code: 0, signal: null, timedOut: false, truncated: false, stdoutComplete: true }) };
    };
    let close = () => {};
    try {
      const repo = opened ? await Ed.openWorktreeRepo(root, 'git', (f: () => void) => { close = f; }) : Vc.repo(root, 'git');
      await assert.rejects(Vc.run(repo, ['add', '--', 'item']), (e: unknown) => /affiliation/.test(Ed.errorText(e)));
      assert.ok(!commands.some(argv => argv.includes('add')), 'no write dispatch for an uncorroborated forward pointer');
    } finally { close(); Ed.proc.spawn = spawn; Ed.host.files = files; Ed.host.proc = proc; Ed.host.storage.remove('project-trust:' + root); }
  });
}
