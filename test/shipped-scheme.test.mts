import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { test } from 'node:test';
import vm from 'node:vm';
import { FILES, coreSource, createHost } from './headless.mts';

const read = (file: string) => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const manifest = JSON.parse(read('console/manifest.json')) as { scm: string[] };
function pageFiles(path: string): string[] {
  const match = /const SCM = (\[[^\]]*\])/.exec(read(path));
  assert.ok(match, `${path}: Scheme source list`);
  return JSON.parse(match[1].replaceAll("'", '"'));
}
const scripts = FILES.map(name => { const { text, filename } = coreSource(name); return new vm.Script(text, { filename }); });
function editor(mode: string, host = createHost({ workers: false })) {
  const ctx = vm.createContext({ EdHost: host, SCHEME_MODE: mode, console, performance, queueMicrotask,
    setTimeout, clearTimeout, TextEncoder, TextDecoder, URL });
  for (const script of scripts) script.runInContext(ctx);
  return ctx;
}

// Observe the actual full boot, rather than maintaining a second copy of its requirements in this test.
test('all full distributions supply the Scheme files boot requests', () => {
  const host = createHost({ workers: false }), config = host.config, requested = new Set<string>();
  host.config = name => { requested.add(name); return config(name); };
  editor('direct', host).Ed.boot();
  const native = [...read('native/src/sources.rs').matchAll(/\(\s*"([^"]+\.scm)",\s*include_str!/g)].map(m => m[1]);
  const distributions = {
    'index.html': pageFiles('index.html').map(stem => stem + '.scm'),
    'console/index.html': pageFiles('console/index.html').map(path => basename(path)),
    'console/manifest.json': manifest.scm.map(path => basename(path)),
    'native': native,
  };
  const missing = Object.entries(distributions).flatMap(([name, files]) =>
    [...requested].filter(file => file.endsWith('.scm') && !files.includes(file)).map(file => `${name}: ${file}`));
  assert.deepEqual(missing, []);
});

for (const mode of ['direct', 'gen']) {
  test(`${mode}: missing eager, deferred and Markdown boot files are reported by name`, () => {
    const host = createHost({ workers: false }), config = host.config;
    const missing = ['init.scm', 'evil-edit.scm', 'markdown.scm'];
    host.config = name => missing.includes(name) ? null : config(name);
    const { Ed } = editor(mode, host);
    Ed.boot({ deferUserInit: true, deferScratchMode: true });
    Ed.loadUserInit();
    const messages = Ed.getBuffer('*Messages*').text;
    for (const file of missing) assert.ok(messages.includes(`Missing shipped Scheme file: ${file}`), messages);
    for (const file of missing) assert.ok(Ed.bootErrors.includes(`Missing shipped Scheme file: ${file}`), Ed.bootErrors.join('\n'));
  });

  test(`${mode}: the build of the startup snapshot hears of every shipped file that fails`, () => {
    const boot = (broken: string[]) => {
      const host = createHost({ workers: false }), { config, readFile } = host;
      host.config = name => broken.includes(name) ? '(car 1)' : config(name);
      host.readFile = name => broken.includes(basename(name)) ? '(car 2)' : readFile(name);
      const { Ed } = editor(mode, host);
      Ed.boot({ deferUserInit: true, deferScratchMode: true });
      Ed.loadDeferredConfig();
      return Ed.bootErrors;
    };
    assert.deepEqual([...boot([])], []);
    // Files that need a broken one may fail with it.
    const errors = boot(['evil.scm', 'search.scm', 'outline-edit.scm']).join('\n');
    for (const what of ['Error in evil.scm: ', 'Error in search.scm: ', 'Error loading Markdown libraries: ']) assert.ok(errors.includes(what), errors);
    const host = createHost({ workers: false }), { config, readFile } = host;
    const gptel = (name: string) => basename(name) === 'gptel.scm' ? '(car 3)' : null;
    host.config = name => gptel(name) ?? config(name);
    host.readFile = name => gptel(name) ?? readFile(name);
    const { Ed } = editor(mode, host);
    Ed.bootFrame();
    assert.match(Ed.bootErrors.join('\n'), /^Error in gptel\.scm: .*$/, 'an attached frame boots gptel.scm too');
  });

  test(`${mode}: the console can kill and yank using only its shipped files, before connecting`, async t => {
    const host = createHost({ workers: false });
    host.readFile = () => null; // No Node filesystem fallback for (require ...).
    const { Ed, L } = editor(mode, host);
    const sources = Object.fromEntries(manifest.scm.map(file => [basename(file), read(file)]));
    void Ed.bootServed({ sources, transport() { throw new Error('offline'); } });
    t.after(() => Ed.sync.shutdown());
    Ed.finishStartup();
    L.evalText('(evil-emacs-state) (insert "xyz") (goto-char 1) (set-mark 3)');
    Ed.feedKey('C-w'); await Ed.whenIdle();
    assert.equal(Ed.E.current.text, 'z', Ed.E.echo);
    Ed.feedKey('C-y'); await Ed.whenIdle();
    assert.equal(Ed.E.current.text, 'xyz', Ed.E.echo);
  });
}
