// Real servers, run through fake-proc's desktop process bridge. The Nix checks set the executable paths.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, test } from 'node:test';
import { bodyProject } from './lsp-body-project.mts';

const languages = [
  {
    name: 'python', mode: 'python-mode', server: 'pyright', executable: process.env.EDWIN_LSP_BODY_PYRIGHT,
    extension: '.py', config: 'pyrightconfig.json', settings: { include: ['src'], typeCheckingMode: 'basic' },
    body: ['from .sibling import exported', 'local = exported()', 'body_only_missing_name'],
    declaration: 'def exported() -> int:\n    return 17\n', hover: /exported[^\n]*\bint\b/,
    comment: '# a new line in the Python body',
  },
  {
    name: 'typescript', mode: 'typescript-mode', server: 'typescript-language-server', executable: process.env.EDWIN_LSP_BODY_TYPESCRIPT,
    extension: '.ts', config: 'tsconfig.json', settings: { include: ['src/**/*'], compilerOptions: { strict: true } },
    body: ["import { exported } from './sibling';", 'const local = exported();', 'body_only_missing_name;'],
    declaration: 'export function exported(): number { return 17; }\n', hover: /exported[^\n]*\bnumber\b/,
    comment: '// a new line in the TypeScript body',
  },
];
const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const fixture = languages.some(lang => lang.executable) ? await bodyProject(mode) : null;
after(() => fixture?.close());

for (const lang of languages) test(`${lang.server}: nonexistent fence document resolves a real sibling import`, {
  skip: !lang.executable && `set the ${lang.server} executable path to run this acceptance test`,
  timeout: 30_000,
}, async t => {
  const { Ed, E, L, dir, proc, trace, sent, until, opened, command, put } = fixture!;
  const root = join(dir, lang.name), sourceDir = join(root, 'src');
  mkdirSync(join(root, '.git'), { recursive: true });
  put(`${lang.name}/${lang.config}`, JSON.stringify(lang.settings));
  if (lang.name === 'python') put('python/src/__init__.py', '');
  const sibling = put(`${lang.name}/src/sibling${lang.extension}`, lang.declaration);
  const fence = [`  \`\`\`${lang.name}`, ...lang.body.map(line => '  ' + line), '  ```', ''].join('\n');
  const original = '# Notebook\n\n' + fence + '\nTail.\n';
  const file = put(`${lang.name}/src/notes.md`, original);
  const diskBefore = readdirSync(sourceDir).sort();
  // Use the shipped mode policy, replacing only the executable with the pinned test input.
  const server = Ed.lsp.servers().find((s: { name: string }) => s.name === lang.server);
  assert.ok(server);
  Ed.lsp.define(lang.server, server.modes, [lang.executable, ...server.argv.slice(1)], server.settings);
  t.after(() => Ed.lsp.shutdownAll());

  const note = L.call('find-file', [file]);
  note.pt = note.text.indexOf('exported()');
  await command('eglot');
  const open = await opened(lang.name);
  const { uri } = open, virtual = fileURLToPath(uri);
  assert.notEqual(virtual, sibling);
  assert.equal(dirname(virtual), sourceDir);
  assert.equal(extname(virtual), lang.extension);
  assert.equal(existsSync(virtual), false);
  assert.equal(open.text, lang.body.join('\n'));
  assert.equal(sent('initialize').at(-1)?.rootUri, pathToFileURL(root).href);
  assert.equal(proc.calls.at(-1)?.opts.cwd, root);
  assert.equal(note.mode, 'markdown-mode');
  assert.equal(note.file, file);
  await until(() => Ed.lsp.diagnostics(note).some((d: { message: string }) => d.message.includes('body_only_missing_name')),
    `${lang.server} body diagnostics`, 12_000);
  const errors = Ed.lsp.diagnostics(note).filter((d: { severity: number }) => d.severity === 1);
  assert.deepEqual(errors.map((d: { start: number; end: number }) => note.text.slice(d.start, d.end)), ['body_only_missing_name']);

  // An edit to the note above the body does not send an edit to the virtual document.
  Ed.applyOps(note, [[0, 0, 'More prose above the fence.\n']]);
  note.pt = note.text.indexOf('exported()');
  await command('eldoc');
  assert.match(E.echo, lang.hover);
  assert.deepEqual(sent('textDocument/hover', uri).at(-1)?.position, { line: 1, character: lang.body[1].indexOf('exported') });
  assert.equal(sent('textDocument/didChange', uri).length, 0);

  // Change the logical body and immediately ask again: the request must see its new line number.
  const extra = '  ' + lang.comment + '\n';
  Ed.applyOps(note, [[note.text.indexOf('  ' + lang.body[1]), 0, extra]]);
  note.pt = note.text.indexOf('exported()');
  await command('eldoc');
  assert.match(E.echo, lang.hover);
  assert.deepEqual(sent('textDocument/hover', uri).at(-1)?.position, { line: 2, character: lang.body[1].indexOf('exported') });
  assert.deepEqual(sent('textDocument/didChange', uri).map(m => m.textDocument?.version), [open.version! + 1]);

  // The explicitly opened pane still has no file. The same document's definition reaches an ordinary file visit.
  await command('markdown-edit-code-body');
  const view = E.current;
  assert.notEqual(view, note, E.echo);
  assert.ok(!view.file);
  assert.equal(view.mode, lang.mode);
  view.pt = view.text.indexOf('exported()');
  await command('xref-find-definitions');
  assert.equal(E.current.file, sibling, E.echo);
  assert.equal(E.current.pt, lang.declaration.indexOf('exported'));
  assert.equal(sent('textDocument/didOpen', uri).length, 1);

  // Remove delimiters after the request was actually written but before the real child can answer it.
  Ed.setWindowBuffer(note);
  note.pt = note.text.indexOf('exported()');
  Ed.message('');
  let retired = false;
  trace.onSend = message => {
    if (message.method !== 'textDocument/hover' || message.params?.textDocument?.uri !== uri) return;
    delete trace.onSend;
    queueMicrotask(() => {
      Ed.applyOps(note, [[note.text.indexOf(`  \`\`\`${lang.name}`), fence.length + extra.length, '']]);
      retired = true;
    });
  };
  try { await command('eldoc'); } finally { delete trace.onSend; }
  assert.equal(retired, true);
  await until(() => sent('textDocument/didClose', uri).length === 1, `${lang.server} didClose`);
  assert.doesNotMatch(E.echo, lang.hover);
  assert.ok(!E.buffers.some((b: { file?: string }) => b.file === virtual));
  assert.deepEqual(readdirSync(sourceDir).sort(), diskBefore);
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.equal(readFileSync(sibling, 'utf8'), lang.declaration);
});

test('TypeScript: scope of script-mode fence documents in the same project', {
  skip: !process.env.EDWIN_LSP_BODY_TYPESCRIPT, timeout: 30_000,
}, async t => {
  const { Ed, L, dir, put, until, command, sent } = fixture!;
  const root = join(dir, 'scripts');
  mkdirSync(join(root, '.git'), { recursive: true });
  put('scripts/tsconfig.json', '{"compilerOptions":{"moduleDetection":"legacy"},"include":["*.ts"]}');
  put('scripts/project.ts', '// A real project member\n');
  const file = put('scripts/script.md', ['~~~ts', 'const local = 1;', 'absentOne;', '~~~', '',
    '~~~ts', 'const local = 2;', 'absentTwo;', '~~~'].join('\n'));
  const server = Ed.lsp.servers().find((s: { name: string }) => s.name === 'typescript-language-server');
  Ed.lsp.define(server.name, server.modes, [process.env.EDWIN_LSP_BODY_TYPESCRIPT, ...server.argv.slice(1)], server.settings);
  t.after(() => Ed.lsp.shutdownAll());
  const b = L.call('find-file', [file]);
  const before = sent('textDocument/didOpen').length;
  for (const marker of ['absentOne', 'absentTwo']) {
    b.pt = b.text.indexOf(marker);
    await command('eglot');
  }
  const ds = () => Ed.lsp.diagnostics(b) as { start: number; end: number; message: string }[];
  await until(() => ['absentOne', 'absentTwo'].every(name => ds().some(d => d.message.includes(name))),
    'semantic diagnostics from both scripts', 12_000);
  const opens = sent('textDocument/didOpen').slice(before).filter(m => m.textDocument?.languageId === 'typescript');
  assert.equal(new Set(opens.map(m => m.textDocument!.uri)).size, 2);
  await until(() => ds().filter(d => /redeclar/i.test(d.message) && b.text.slice(d.start, d.end) === 'local').length === 2,
    'both const declarations share TypeScript script scope');
});

test('TypeScript: rename and organize imports write only the quoted Markdown body', {
  skip: !process.env.EDWIN_LSP_BODY_TYPESCRIPT, timeout: 30_000,
}, async t => {
  const { Ed, E, L, dir, put, until, command, opened, sent } = fixture!;
  const root = join(dir, 'writes');
  mkdirSync(join(root, '.git'), { recursive: true });
  put('writes/tsconfig.json', '{"compilerOptions":{"strict":true},"include":["*.ts"]}');
  const declarations = 'export const zebra = 1, apple = 2;\n';
  const sibling = put('writes/constants.ts', declarations);
  const original = [
    '# Project notes', '', '> ```ts',
    "> import { zebra as stripes, apple } from './constants';",
    '> const ordinaryName = stripes + apple;',
    '  > console.log(ordinaryName);',
    '> const checkImport: "ready" = stripes;',
    '> ```', '', 'Keep this prose and ordinaryName unchanged.', '',
  ].join('\n');
  const file = put('writes/notes.md', original);
  const diskBefore = readdirSync(root, { recursive: true }).sort();
  const server = Ed.lsp.servers().find((s: { name: string }) => s.name === 'typescript-language-server');
  Ed.lsp.define(server.name, server.modes, [process.env.EDWIN_LSP_BODY_TYPESCRIPT, ...server.argv.slice(1)], server.settings);
  t.after(() => Ed.lsp.shutdownAll());

  const note = L.call('find-file', [file]), owner = E.sel;
  note.pt = note.text.indexOf('ordinaryName');
  await command('markdown-edit-code-body');
  const view = E.current, excerpt = E.sel;
  assert.notEqual(view, note);
  assert.ok(!view.file);
  const before = sent('textDocument/didOpen').length;
  await command('eglot');
  await until(() => sent('textDocument/didOpen').length > before, 'new TypeScript didOpen');
  const { uri } = await opened('typescript');
  const virtual = fileURLToPath(uri);
  assert.equal(dirname(virtual), root);
  assert.equal(existsSync(virtual), false);
  // didOpen and a local rename can both precede semantic project loading.
  // This diagnostic requires resolving the alias to the real export: `any`
  // would be assignable and would not produce it.
  await until(() => Ed.lsp.diagnostics(view).some((d: { message: string }) =>
    d.message.includes('not assignable') && d.message.includes('"ready"')), 'semantic analysis of the real import', 12_000);

  const type = (text: string) => { for (const ch of text) Ed.feedKey(ch === ' ' ? 'SPC' : ch); };
  const done = async () => { await until(() => E.running === 0, 'body edit to finish'); await Ed.whenIdle(); };
  async function rename(from: string, to: string) {
    view.pt = view.text.indexOf(from) + 1;
    Ed.feedKey('<cmd:eglot-rename>');
    await until(() => E.mini?.prompt.startsWith('Rename'), 'rename prompt');
    for (let i = E.minibuf.text.length; i > 0; i--) Ed.feedKey('DEL');
    type(to);
    Ed.feedKey('RET');
    await done();
  }
  async function undoFromOwner() {
    Ed.selectWindow(owner);
    assert.equal(E.current, note);
    await command('undo');
    assert.equal(note.text, original, E.echo);
    Ed.selectWindow(excerpt);
  }

  await rename('ordinaryName', 'renamedValue');
  assert.match(E.echo, /Renamed/);
  assert.equal(note.text, original.replace('const ordinaryName', 'const renamedValue')
    .replace('log(ordinaryName)', 'log(renamedValue)'));
  await undoFromOwner();

  view.pt = view.text.indexOf('zebra') + 1;
  await command('eldoc');
  assert.match(E.echo, /\bzebra: 1\b/, 'the import resolves to the real declaration');

  // Renaming the original side of the aliased import would also change the real declaration.
  await rename('zebra as stripes', 'lion');
  assert.match(E.echo, /another document.*constants\.ts/);
  assert.equal(sent('textDocument/rename', uri).length, 2);
  assert.equal(note.text, original);
  assert.ok(!E.buffers.some((b: { file?: string }) => b.file === sibling), 'no automatic file visit');

  view.pt = 0;
  Ed.feedKey('<cmd:eglot-code-actions>');
  await until(() => E.mini?.prompt === 'Code action: ', 'TypeScript code action picker');
  assert.ok(Ed.miniCandidates(true).includes('Organize Imports'));
  type('Organize Imports');
  Ed.feedKey('RET');
  await done();
  assert.equal(sent('textDocument/codeAction', uri).length, 1);
  assert.equal(note.text, original.replace('zebra as stripes, apple', 'apple, zebra as stripes'), E.echo);
  await undoFromOwner();

  assert.equal(sent('workspace/executeCommand').length, 0);
  assert.equal(sent('textDocument/didOpen', uri).length, 1);
  assert.ok(!E.buffers.some((b: { file?: string }) => b.file === virtual));
  assert.deepEqual(readdirSync(root, { recursive: true }).sort(), diskBefore);
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.equal(readFileSync(sibling, 'utf8'), declarations);
});
