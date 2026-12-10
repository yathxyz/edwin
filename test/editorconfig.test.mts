// EditorConfig (src/editorconfig.ts) in the headless runtime: the core library's own test cases, read from
// editorconfig-core-c's source (EDITORCONFIG_CORE_TESTS, its tests directory; the edwin-prog check sets it), run
// against EditorConfig.properties; and what a visited file's .editorconfig sets in its buffer: the indent, the
// fill column, the final newline and the trimming on save, over the modes' own indent, again after a mode switch.
// One Edwin per process, so the cases run in order on fresh buffers.
// Run: EDITORCONFIG_CORE_TESTS=$(nix build --print-out-paths nixpkgs#editorconfig-core-c.src)/tests node --test test/editorconfig.test.mts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startEdwin } from './headless.mts';

const ed = await startEdwin({ mode: process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct' });
const ev = (src: string) => ed.eval(src);
ev('(set! corfu-auto #f)');
type Api = { properties(file: string, read: (p: string) => string | null, name?: string): Map<string, string>; matches(glob: string, rel: string): boolean; MAX_FILE: number; MAX_GLOBS: number; SECTION_COST: number };
const EC = (globalThis as typeof globalThis & { EditorConfig: Api }).EditorConfig;

/* ---------- the core library's test cases (editorconfig-core-c, tests/) ----------
   Each new_ec_test* call of a CMakeLists.txt there runs `editorconfig -f NAME FILE` and matches its output
   (NAME=VALUE lines) against a regular expression; the _multiline ones sort the lines first. Left out: the cli
   and meta directories (the program's switches) and new_ec_test_version (the output of version 0.8). */
const CORE = process.env.EDITORCONFIG_CORE_TESTS;

/* A CMake argument as CMake reads it: quoted with \t \n \r and \X for X, or bare; ${VAR} substituted from VARS
and CMAKE_CURRENT_SOURCE_DIR. */
function cmakeArgs(text: string, dir: string, vars: Map<string, string> = new Map()): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|([^\s"]+)/g;
  let m;
  while ((m = re.exec(text))) {
    const raw = m[1] ?? m[2];
    const s = raw.replace(/\\(.)/g, (_, c) => (c === 't' ? '\t' : c === 'n' ? '\n' : c === 'r' ? '\r' : c));
    out.push(s.replace(/\$\{(\w+)\}/g, (all, v) => (v === 'CMAKE_CURRENT_SOURCE_DIR' ? dir : vars.get(v) ?? all)));
  }
  return out;
}
interface CoreCase { name: string; kind: string; conf: string; file: string; regex: RegExp }
function coreCases(sub: string): CoreCase[] {
  const dir = path.join(CORE!, sub);
  const text = fs.readFileSync(path.join(dir, 'CMakeLists.txt'), 'utf8').split('\n').filter(l => !/^\s*#/.test(l)).join('\n');
  const out: CoreCase[] = [];
  // set(VAR VALUE): the last one stands, which in an if(WIN32) ... else block is the branch for this system.
  const vars = new Map<string, string>();
  for (const m of text.matchAll(/^\s*set\((\w+)\s+("(?:[^"\\]|\\.)*")\)/gm)) vars.set(m[1], cmakeArgs(m[2], dir)[0]);
  for (const m of text.matchAll(/^\s*new_ec_test(|_multiline|_full_ec_file_path)\(([^)]*)\)/gm)) {
    const [name, conf, file, regex] = cmakeArgs(m[2], dir, vars);
    const kind = m[1] || '_plain';
    // CMake's [\] is a bracket holding a backslash; JavaScript reads \] as an escaped bracket.
    const src = regex.replaceAll('[\\]', '[\\\\]');
    out.push({ name, kind, conf, file: kind === '_full_ec_file_path' ? file : path.join(dir, file), regex: new RegExp(kind === '_multiline' ? `^[\r\n]*${src}$` : src) });
  }
  return out;
}
const readFile = (p: string) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } };
function runCore(sub: string, expected: number) {
  const cases = coreCases(sub), failed: string[] = [];
  for (const c of cases) {
    const lines = [...EC.properties(c.file, readFile, c.conf)].map(([k, v]) => `${k}=${v}`);
    const output = c.kind === '_multiline' ? lines.sort().join('\n') + '\n' : lines.map(l => l + '\n').join('');
    if (!c.regex.test(output)) failed.push(`${c.name}: ${JSON.stringify(output)} against ${c.regex}`);
  }
  assert.deepEqual(failed, []);
  assert.equal(cases.length, expected, `the number of ${sub} cases`);
}
for (const [sub, n] of [['glob', 130], ['parser', 33], ['properties', 9], ['filetree', 24]] as const)
  test(`editorconfig-core-test ${sub}: all ${n} cases`, () => {
    assert.ok(CORE, 'EDITORCONFIG_CORE_TESTS names the tests directory of editorconfig-core-c\'s source');
    runCore(sub, n);
  });

/* ---------- globs: what the core cases leave out ---------- */

test('globs: a negated class and ? never match /; numbers signed, in either order of the bounds; a glob with / is anchored', () => {
  const m = EC.matches;
  assert.equal(m('a[!b]c', 'a/c'), false);
  assert.equal(m('a[!b]c', 'axc'), true);
  assert.equal(m('{-3..3}', '-2'), true);
  assert.equal(m('{3..-3}', '+3'), true);
  assert.equal(m('{-3..3}', '4'), false);
  assert.equal(m('x{1..9}y', 'x10y'), false);
  assert.equal(m('src/*.ts', 'src/a.ts'), true);
  assert.equal(m('src/*.ts', 'lib/src/a.ts'), false);
  assert.equal(m('*.ts', 'lib/src/a.ts'), true);
  assert.equal(m('/a.ts', 'a.ts'), true);
  assert.equal(m('/a.ts', 'b/a.ts'), false);
  assert.equal(m('**', 'any/depth/at/all'), true);
  assert.equal(m('a\\', 'a\\'), true);
});

test('globs: a leading **/ or /**/ matches in the directory itself too, as the core library\'s does', () => {
  const conf = 'root=true\n[**/Makefile]\na=1\n[/**/*.md]\nb=1\n[**/*.js]\nc=1\n[x/**/y]\nd=1\n';
  const props = (f: string) => [...EC.properties(f, p => (p === '/d/.editorconfig' ? conf : null))];
  assert.deepEqual(props('/d/Makefile'), [['a', '1']]);
  assert.deepEqual(props('/d/README.md'), [['b', '1']]);
  assert.deepEqual(props('/d/a.js'), [['c', '1']]);
  assert.deepEqual(props('/d/x/Makefile'), [['a', '1']]);
  assert.deepEqual(props('/d/doc/sub/README.md'), [['b', '1']]);
  assert.deepEqual(props('/d/x/y'), [['d', '1']]);
  assert.deepEqual(props('/d/x/p/q/y'), [['d', '1']]);
  assert.deepEqual(props('/d/xy'), []);
  assert.equal(EC.matches('**/a', 'ba'), false);
  assert.equal(EC.matches('/**/a', 'b/a'), true);
});

// Meter the real DP table rather than estimating work from its dimensions or timing the host's allocator.
// Only the synchronous matcher call sees the proxy; there is no instrumentation in the production hot loop.
function withTableBudget<T>(budget: number, run: () => T) {
  let work = 0, allocated = 0;
  const charge = (n: number) => {
    work += n;
    if (work > budget) assert.fail(`glob table work ${work} exceeds ${budget} cells allocated/read/written`);
  };
  const Table = Uint8Array;
  globalThis.Uint8Array = new Proxy(Table, {
    construct(_, [size]: [number]) {
      assert.equal(typeof size, 'number', 'the meter expects a cell count');
      charge(size);
      allocated += size;
      return new Proxy(new Table(size), {
        get(t, k) { charge(1); return Reflect.get(t, k, t); },
        set(t, k, v) { charge(1); return Reflect.set(t, k, v, t); },
      });
    },
  });
  try { const result = run(); return { result, probes: work - allocated }; }
  finally { globalThis.Uint8Array = Table; }
}

// For these literal/star/binary-alternative fixtures: at most one node per pattern character plus the
// implicit directory prefix (four nodes) and accept node. Each (node, position) needs one zeroed cell,
// at most two successor reads and one write; one final read yields the answer. Count code points (ASCII here).
const tableBudget = (globLength: number, pathLength: number, sections = 1) =>
  sections * (4 * (globLength + 5) * (pathLength + 2) + 1);

test('globs: wildcard dependencies cost at most constant work per pattern and path position', () => {
  const match = (stars: number, length: number, end: string) => {
    const glob = '*a'.repeat(stars) + end, rel = 'a'.repeat(length);
    return withTableBudget(tableBudget(glob.length, rel.length), () => EC.matches(glob, rel));
  };
  // Fail closed on an unmetered matcher before running larger ambiguous patterns.
  const control = match(6, 12, 'a');
  assert.equal(control.result, true);
  assert.ok(control.probes > 0, 'the work meter must observe matcher table accesses');
  for (const [stars, length] of [[12, 24], [32, 64], [128, 64], [32, 256]])
    assert.equal(match(stars, length, 'b').result, false, `${stars} stars, ${length} characters`);
});

test('globs: only sections within the cumulative section budget incur matching work', () => {
  const dirs = Array.from({ length: 20 }, (_, k) => '/h' + '/d'.repeat(k));
  const rel = 'a'.repeat(64), file = dirs[19] + '/' + rel;
  const read: string[] = [];
  const props = (conf: string) => EC.properties(file, p => { read.push(p); return conf; });
  // Just over the bound: not even one matcher table may be allocated for any discarded section.
  for (const glob of ['', 'a']) {
    const one = `[${glob}]\nk=v\n`, fits = Math.floor(EC.MAX_GLOBS / (glob.length + EC.SECTION_COST));
    read.length = 0;
    assert.equal(withTableBudget(0, () => props(one.repeat(fits + 1))).result.size, 0);
    assert.deepEqual(read, [dirs[19] + '/.editorconfig']);
  }
  const fits = Math.floor(EC.MAX_GLOBS / (1 + EC.SECTION_COST));
  read.length = 0;
  const short = withTableBudget(tableBudget(1, rel.length, fits), () => props('[*]\nk=v\n'.repeat(fits)));
  assert.deepEqual([...short.result], [['k', 'v']]);
  assert.ok(short.probes > 0, 'the work meter must also observe table accesses through properties()');
  assert.deepEqual(read, [dirs[19] + '/.editorconfig', dirs[18] + '/.editorconfig']);
  const glob = '{a,*a}'.repeat(8) + 'b', section = `[${glob}]\nk=v\n`;
  const count = Math.floor(EC.MAX_GLOBS / (glob.length + EC.SECTION_COST));
  const text = section.repeat(count);
  read.length = 0;
  assert.equal(withTableBudget(tableBudget(glob.length, rel.length, count), () => props(text)).result.size, 0);
  assert.deepEqual(read, [dirs[19] + '/.editorconfig', dirs[18] + '/.editorconfig']);

  // Within the bound the search goes on up; past the size bound a file is skipped, as if absent.
  assert.deepEqual([...EC.properties('/h/d/x', p => (p === '/h/d/.editorconfig' ? `[${'x'.repeat(EC.MAX_GLOBS - 2 * EC.SECTION_COST - 1)}]\nk=1\n` : p === '/h/.editorconfig' ? '[*]\nk=2\nj=2\n' : null))], [['k', '2'], ['j', '2']]);
  assert.deepEqual([...EC.properties('/h/d/x', p => (p === '/h/d/.editorconfig' ? `[${'x'.repeat(EC.MAX_GLOBS - 2 * EC.SECTION_COST)}]\nk=1\n` : p === '/h/.editorconfig' ? '[*]\nk=2\nj=2\n' : null))], []);
  assert.equal(EC.properties('/h/x', p => (p === '/h/.editorconfig' ? '[*]\nk=v\n' + ' '.repeat(EC.MAX_FILE) : null)).size, 0);
});

test('the cumulative input bound keeps the nearest files, even when their section names are short', () => {
  const conf = (key: string, c: string) => {
    const prefix = `[*]\n${key}=`;
    return prefix + c.repeat(EC.MAX_FILE / 2 - prefix.length - 1) + '\n';
  };
  const configs = new Map([
    ['/a/b/c/d/.editorconfig', conf('local', 'l')],
    ['/a/b/c/.editorconfig', conf('parent', 'p')],
    ['/a/b/.editorconfig', conf('over_budget', 'b')],
    ['/a/.editorconfig', '[*]\nnot_read=yes\n'],
  ]);
  const read: string[] = [];
  const props = EC.properties('/a/b/c/d/x', p => { read.push(p); return configs.get(p) ?? null; });
  assert.deepEqual(read, [...configs.keys()].slice(0, 3));
  assert.deepEqual([...props].map(([k, v]) => [k, v[0]]), [['parent', 'p'], ['local', 'l']]);
});

/* ---------- in the editor ---------- */

/* Store FILES (path to text), then visit NAME in Normal state with point at its start. */
async function visit(name: string, files: Record<string, string> = {}) {
  if ((globalThis as typeof globalThis & { EvilCore: { stateOf(b: unknown): string } }).EvilCore.stateOf(ed.E.current) !== 'normal') await ed.keys('ESC');
  for (const [p, t] of Object.entries(files)) ed.Ed.Store.set(p, t);
  await ed.type(`:e ${name}\n`);
  ev('(goto-char 1)');
  return ed.E.current;
}
const saved = (name: string) => ed.Ed.Store.get(name);
const vars = () => ({ tabs: ev('indent-tabs-mode'), tab: ev('tab-width'), shift: ev('evil-shift-width'), fill: ev('fill-column') });

test('the nearest .editorconfig wins over the outer one, both over the mode\'s indent; other buffers keep theirs', async () => {
  await visit('/e1/sub/a.nix', {
    '/e1/.editorconfig': 'root = true\n[*]\nindent_style = space\nindent_size = 8\nmax_line_length = 100\n',
    '/e1/sub/.editorconfig': '[*.nix]\nindent_size = 3\n',
  });
  assert.deepEqual(vars(), { tabs: false, tab: 3, shift: 3, fill: 100 });
  await visit('/e1/b.nix');
  assert.deepEqual(vars(), { tabs: false, tab: 8, shift: 8, fill: 100 });
  // Outside the tree: the mode's indent (Nix 2) and the defaults.
  await visit('/elsewhere/c.nix');
  assert.deepEqual(vars(), { tabs: false, tab: 2, shift: 2, fill: 70 });
  assert.deepEqual(ed.L.arr(ev('(editorconfig-properties "/e1/sub/a.nix")')).map((p: { car: string; cdr: string }) => [p.car, p.cdr]),
    [['indent_style', 'space'], ['indent_size', '3'], ['max_line_length', '100'], ['tab_width', '3']]);
});

test('indent_style = tab: TAB inserts a tab; the indent width is tab_width', async () => {
  await visit('/e2/a.txt', { '/e2/.editorconfig': 'root=true\n[*.txt]\nindent_style=tab\ntab_width=4\n' });
  assert.deepEqual(vars(), { tabs: true, tab: 4, shift: 4, fill: 70 });
  await ed.type('i');
  await ed.keys('TAB');
  await ed.keys('ESC');
  assert.equal(ed.text(), '\t');
});

test('root = true stops the search: the outer file is not read', async () => {
  await visit('/e3/in/a.py', { '/e3/.editorconfig': '[*]\nindent_size=7\n', '/e3/in/.editorconfig': 'root = true\n' });
  assert.deepEqual(vars(), { tabs: false, tab: 4, shift: 4, fill: 70 });
  assert.equal(ed.L.arr(ev('(editorconfig-properties "/e3/in/a.py")')).length, 0);
  await visit('/e3/b.py');
  assert.deepEqual([ev('tab-width'), ev('evil-shift-width')], [7, 7]);
});

test('unset takes a value back: the mode\'s own indent applies', async () => {
  await visit('/e4/a.py', { '/e4/.editorconfig': 'root=true\n[*]\nindent_size=2\n[*.py]\nindent_size=unset\n' });
  assert.deepEqual([ev('tab-width'), ev('evil-shift-width')], [4, 4]);
});

test('a major mode switch keeps the file\'s values; a buffer with no file or a relative name gets none', async () => {
  await visit('/e5/a.nix', { '/e5/.editorconfig': 'root=true\n[*]\nindent_size=5\nmax_line_length=90\n' });
  ev('(python-mode)');
  assert.equal(ed.E.current.mode, 'python-mode');
  assert.deepEqual(vars(), { tabs: false, tab: 5, shift: 5, fill: 90 });
  ev('(switch-to-buffer "*e5 no file*") (python-mode)');
  assert.deepEqual([ev('tab-width'), ev('fill-column')], [4, 70]);
  assert.equal(ed.E.current.editorconfig, undefined);
  ed.Ed.Store.set('.editorconfig', 'root=true\n[*]\nindent_size=5\n');
  await visit('e5.py');
  assert.equal(ev('tab-width'), 4);
  ed.Ed.Store.del('.editorconfig');
});

test('insert_final_newline: true adds the newline on save, false keeps a file without one', async () => {
  const conf = { '/e6/.editorconfig': 'root=true\n[yes.*]\ninsert_final_newline=true\n[no.*]\ninsert_final_newline = FALSE\n' };
  await visit('/e6/yes.txt', conf);
  ev('(insert "x")');
  await ed.type(':w\n');
  assert.equal(saved('/e6/yes.txt'), 'x\n');
  try {
    ev("(set-default 'require-final-newline #t)");
    await visit('/e6/no.txt');
    ev('(insert "x")');
    await ed.type(':w\n');
    assert.equal(saved('/e6/no.txt'), 'x');
    await visit('/e6/other.txt');
    ev('(insert "x")');
    await ed.type(':w\n');
    assert.equal(saved('/e6/other.txt'), 'x\n', 'a file no section matches keeps the global value');
  } finally { ev("(set-default 'require-final-newline #f)"); }
});

test('trim_trailing_whitespace = true trims every line on save, in any mode; an unmodified buffer is not touched', async () => {
  const dirty = 'a  \nb\t\nc \n';
  await visit('/e7/a.md', { '/e7/.editorconfig': 'root=true\n[*]\ntrim_trailing_whitespace=true\n', '/e7/a.md': dirty, '/e7/b.nix': dirty });
  await ed.type(':w\n');
  assert.equal(saved('/e7/a.md'), dirty);
  ev('(goto-char (point-max)) (insert "d  \\n")');
  await ed.type(':w\n');
  assert.equal(saved('/e7/a.md'), 'a\nb\nc\nd\n');
  // In a programming buffer the untouched lines go too, not only ws-butler's changed ones.
  await visit('/e7/b.nix');
  ev('(insert "# top  \\n")');
  await ed.type(':w\n');
  assert.equal(saved('/e7/b.nix'), '# top\na\nb\nc\n');
});

test('trim_trailing_whitespace = false keeps ws-butler from trimming that buffer only', async () => {
  await visit('/e8/a.nix', { '/e8/.editorconfig': 'root=true\n[a.nix]\ntrim_trailing_whitespace = false\n', '/e8/a.nix': 'x  \n' });
  ev('(insert "y  \\n")');
  await ed.type(':w\n');
  assert.equal(saved('/e8/a.nix'), 'y  \nx  \n');
  assert.equal(ev('ws-butler-mode'), false);
  await visit('/e8/b.nix', { '/e8/b.nix': 'x  \n' });
  assert.equal(ev('ws-butler-mode'), true);
  ev('(insert "y  \\n")');
  await ed.type(':w\n');
  assert.equal(saved('/e8/b.nix'), 'y\nx  \n');
});

test('values out of range set nothing: a width of 0, a word, more than 9999', async () => {
  await visit('/e9/a.py', { '/e9/.editorconfig': 'root=true\n[*]\nindent_size=0\nmax_line_length=off\nindent_style=both\n[a.py]\ntab_width=10000\n' });
  assert.deepEqual(vars(), { tabs: false, tab: 4, shift: 4, fill: 70 });
  assert.equal(ed.E.current.editorconfig.get('max_line_length'), 'off');
});

test('an SSH file does not read or apply the local EditorConfig', async () => {
  const file = '/ssh:config:/project/a.py', origRemote = ed.Ed.hooks.remoteFiles;
  const b = await visit('/e10/a.py', { '/.editorconfig': 'root=true\n[*]\nindent_size=7\ntrim_trailing_whitespace=true\n' });
  assert.equal(ev('tab-width'), 7);
  ed.Ed.hooks.remoteFiles = { isPath: (p: string | null) => p?.startsWith('/ssh:') ?? false };
  try {
    b.file = file;
    ev('(insert "x  \\n") (editorconfig--before-save)');
    assert.equal(ed.text(), 'x  \n', 'a previous local visit does not trim an SSH buffer');
    ev('(python-mode) (editorconfig--apply)');
    assert.equal(ev('tab-width'), 4);
    assert.equal(b.editorconfig, undefined);
    assert.equal(ed.L.arr(ed.L.call('editorconfig-properties', [file])).length, 0);
  } finally {
    b.file = '/e10/a.py';
    ed.Ed.hooks.remoteFiles = origRemote;
    ed.Ed.Store.del('/.editorconfig');
  }
});
