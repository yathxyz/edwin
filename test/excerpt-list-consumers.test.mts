// Exercise the Scheme commands and their keys against live buffers and real ripgrep JSON.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { after, test } from 'node:test';
import { fakeProc } from './fake-proc.mts';
import { createHost, loadEdwin, type Edwin } from './headless.mts';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'edwin-excerpt-consumers-')));
const proc = fakeProc();
const host = Object.assign(createHost({ workers: false }), { proc, files: {
  cwd: root,
  resolve: (p: string) => resolve(root, p),
  truename: (p: string) => existsSync(p) ? realpathSync(p) : p,
  label: (p: string) => relative(root, p),
  exists: existsSync,
  list: () => [],
  read: (p: string) => existsSync(p) ? readFileSync(p, 'utf8') : null,
  readDisk: (p: string) => existsSync(p) ? globalThis.EdFileCodec.decode(readFileSync(p)) : null,
  stamp: (p: string) => {
    if (!existsSync(p)) return null;
    const s = statSync(p, { bigint: true });
    return s.isFile() ? `${s.dev}:${s.ino}:${s.mtimeNs}:${s.size}` : null;
  },
} });
const mode = process.env.EDWIN_TEST_MODE === 'gen' ? 'gen' : 'direct';
const Ed = loadEdwin(host, { mode }), E = Ed.E;
const { L, Rope } = globalThis as unknown as { L: Edwin; Rope: Edwin };
Ed.boot({ host });
await Ed.whenIdle();
assert.equal(L.S.mode, mode);
L.evalText('(set! auto-revert-interval 3600)');
after(() => {
  L.call('global-auto-revert-mode', [0]);
  for (const id of proc.running()) proc.kill(id, 'KILL');
  rmSync(root, { force: true, recursive: true });
});

const keys = async (s: string) => {
  for (const key of Ed.kbd(s).split(' ')) Ed.feedKey(key);
  await Ed.whenIdle();
};
const command = (name: string) => keys(`<cmd:${name}>`);
const visitor = (file: string) => E.buffers.find((b: Edwin) => b.file === file);
const visit = (file: string) => L.call('find-file', [file]);
const currentView = () => {
  assert.equal(E.current.mode, 'excerpt-list-mode', E.echo);
  assert.equal(E.current.file, null);
  return E.current;
};
const origin = (view: Edwin, offset: number) => L.call('projection-location', [view, offset + 1]);
const makeDir = (name: string) => { const dir = join(root, name); mkdirSync(dir); return dir; };
async function grep(dir: string, cmd: string) {
  Ed.deleteOtherWindows();
  Ed.setWindowBuffer(Ed.getBuffer('*scratch*'));
  const run = await Ed.compile.grep(cmd, dir);
  assert.equal((await run.exit).code, 0, run.buffer.text);
  Ed.selectWindow(Ed.windowList().find((w: Edwin) => w.buffer === run.buffer));
  return run.buffer;
}

// The offsets of the source gaps differ from both ripgrep's bytes and the escaped output buffer.
test('structured grep uses exact live visitors, all raw submatches and UTF-16 boundaries', async () => {
  const dir = makeDir('identity');
  mkdirSync(join(dir, 'west')); mkdirSync(join(dir, 'east'));
  const leftFile = join(dir, 'west', 'same.txt'), rightFile = join(dir, 'east', 'same.txt');
  const match = '🎯\\é', leftPrefix = 'é🙂 + ', rightPrefix = 'another ';
  writeFileSync(leftFile, `\ufeff${leftPrefix}${match} and ${match} after\r\ntail\r\n`);
  writeFileSync(rightFile, `${rightPrefix}${match} only\n`);
  const left = visit(leftFile);
  const output = await grep(dir, `rg --sort=path -F -e '${match}' east west`);
  assert.match(output.text, /🎯\\\\é/);
  await keys('C-c C-l');
  const view = currentView(), right = visitor(rightFile);
  assert.deepEqual(view.text.split('\n').slice(1, -1), [
    `${match}   — east/same.txt:1`, `${match}   — west/same.txt:1`, `${match}   — west/same.txt:1`,
  ]);
  const rightAt = view.text.indexOf(match), first = view.text.indexOf(match, rightAt + match.length);
  const second = view.text.indexOf(match, first + match.length), secondSource = leftPrefix.length + match.length + ' and '.length;
  const locations: [number, Edwin, number][] = [[rightAt, right, rightPrefix.length],
    [first, left, leftPrefix.length], [second, left, secondSource]];
  for (const [at, source, pos] of locations) {
    const got = origin(view, at);
    assert.equal(got.car, source); assert.equal(got.cdr, pos + 1);
  }
  view.pt = second + 2;  // just past the emoji, still inside the raw match
  await keys('RET');
  assert.equal(E.current, left); assert.equal(left.pt, secondSource + 2);
  Ed.editText(left, leftPrefix.length + 2, 0, 'X');
  assert.deepEqual(view.text.split('\n').slice(1, -1), [
    `${match}   — east/same.txt:1`, '🎯X\\é   — west/same.txt:1', `${match}   — west/same.txt:1`,
  ]);
  Ed.setWindowBuffer(view);
  view.pt = view.text.indexOf('west/same.txt');
  await keys('RET');
  assert.equal(E.current, view); assert.match(E.echo, /No live source at point.*refresh/);
});

test('an explicitly searched alias uses its existing visitor, without duplicating --vimgrep submatches', async () => {
  const dir = makeDir('alias'), file = join(dir, 'origin.txt');
  writeFileSync(file, 'é 🙂 hit and hit\n');
  symlinkSync('origin.txt', join(dir, 'alias.txt'));
  const source = visit(file);
  await grep(dir, 'rg --vimgrep -F hit alias.txt');
  await command('grep-open-live-excerpts');
  const view = currentView(), text: string = view.text;
  assert.deepEqual(text.split('\n').slice(1, -1), ['hit   — alias.txt:1', 'hit   — alias.txt:1']);
  assert.equal(visitor(join(dir, 'alias.txt')), undefined);
  const location = origin(view, text.lastIndexOf('hit   —'));
  assert.equal(location.car, source);
  assert.equal(location.cdr, 'é 🙂 hit and '.length + 1);
});

test('reject changed stamps and stale visitors, and refresh without reverting user buffers', async () => {
  const dir = makeDir('stale'), dirtyFile = join(dir, 'dirty.txt'), staleFile = join(dir, 'line.txt');
  const swapped = join(dir, 'swapped.txt'), replace = join(dir, 'replacement');
  for (const file of [dirtyFile, staleFile, swapped]) writeFileSync(file, 'old needle\n');
  const dirty = visit(dirtyFile), stale = visit(staleFile);
  const output = await grep(dir, 'rg -F --sort=path needle');
  stale.text = 'not the recorded needle\n'; stale.modified = false;
  Ed.editText(dirty, dirty.rope.length, 0, 'unsaved\n'); dirty.modified = true;
  writeFileSync(replace, 'old needle\n'); renameSync(replace, swapped);
  await keys('C-c C-l');
  const view = currentView();
  assert.match(view.text, /\[Unavailable: source has unsaved changes\].*dirty.txt/);
  assert.match(view.text, /\[Unavailable: source line differs from grep\].*line.txt/);
  assert.match(view.text, /\[Unavailable: file changed.*\].*swapped.txt/);
  const swappedAt = view.text.indexOf('[Unavailable: file changed');
  assert.equal(origin(view, swappedAt), false);
  assert.equal(visitor(swapped), undefined);
  L.call('kill-buffer', [output]); // refresh takes the original recipe, not current *grep* or its shown text
  writeFileSync(swapped, 'new\nfresh needle\n');
  await keys('g r');
  const refreshed = currentView();
  assert.notEqual(refreshed, view);
  assert.match(refreshed.text, /\nneedle   — swapped.txt:2\n/);
  assert.equal(origin(refreshed, refreshed.text.indexOf('\nneedle   —') + 1).car, visitor(swapped));
  assert.equal(stale.text, 'not the recorded needle\n');
  assert.equal(dirty.text, 'old needle\nunsaved\n');
  assert.equal(readFileSync(dirtyFile, 'utf8'), 'old needle\n');
});

test('load more replaces the active page and does not visit unshown files', async () => {
  const dir = makeDir('pages'), first = join(dir, 'a.txt'), last = join(dir, 'b.txt');
  writeFileSync(first, 'x needle y\n'.repeat(80));
  writeFileSync(last, 'x needle and needle z\n');
  await grep(dir, 'rg -F --sort=path needle');
  await keys('C-c C-l');
  const page = currentView();
  assert.match(page.text, /^Hits 1-80 of 82\./);
  assert.equal(page.text.match(/^needle   — a.txt:/gm)?.length, 80);
  assert.equal(visitor(last), undefined);
  await keys('C-c C-l');
  const next = currentView(), source = visitor(last);
  assert.match(next.text, /^Hits 81-82 of 82\./);
  assert.deepEqual(next.text.split('\n').slice(1, -1), ['needle   — b.txt:1', 'needle   — b.txt:1']);
  assert.ok(!E.buffers.includes(page), 'the old page no longer holds live anchors');
  next.pt = next.text.lastIndexOf('needle   —');
  await keys('RET');
  assert.equal(E.current, source); assert.equal(source.pt, 'x needle and '.length);
});

test('reading lists preserve recorded order and repeats, stay live, and reject stale queued ranges', async () => {
  const a = Ed.getBufferCreate('reading A'), b = Ed.getBufferCreate('reading B');
  a.text = 'zero αβγ tail'; b.text = 'before second after';
  async function queue(src: Edwin, start: number, end: number) {
    Ed.setWindowBuffer(src); src.pt = end;
    L.call('set-mark', [start + 1]);
    await command('excerpt-list-add-region');
    assert.match(E.echo, /Region queued/);
  }
  await queue(a, 5, 8); await queue(b, 7, 13); await queue(a, 5, 8);
  await command('excerpt-list-open');
  const view = currentView();
  const sep = '\n\n---\n\n';
  assert.equal(view.text, ['αβγ', 'second', 'αβγ'].join(sep));
  Ed.editText(a, 6, 1, 'λ');
  assert.equal(view.text, ['αλγ', 'second', 'αλγ'].join(sep));
  view.pt = view.text.lastIndexOf('αλγ') + 1;
  await keys('RET');
  assert.equal(E.current, a); assert.equal(a.pt, 6);

  await queue(a, 5, 8);
  Ed.resetLocalText(a, new Rope(a.text)); // even with the same bytes, an explicit reload retires the captured proof
  await command('excerpt-list-open');
  assert.equal(E.current, a); assert.match(E.echo, /Queued regions are stale/);
  await command('excerpt-list-clear');
  await queue(b, 7, 13);
  const name: string = b.name, text: string = b.text;
  L.call('kill-buffer', [b]);
  const replacement = Ed.getBufferCreate(name); replacement.text = text;
  Ed.setWindowBuffer(replacement);
  await command('excerpt-list-open');
  assert.equal(E.current, replacement); assert.match(E.echo, /Queued regions are stale/);
  await command('excerpt-list-clear');
  Ed.setWindowBuffer(view);
  assert.equal(view.text.includes('second'), false, 'the open list must not retarget the killed source');
  assert.equal(view.text.includes('αλγ'), false, 'a source reset retires its live slots');
  assert.equal(origin(view, 0), false);
});

test('literal search pages preserve exact repeated Unicode ranges in a narrowed source', async () => {
  Ed.deleteOtherWindows();
  const source = Ed.getBufferCreate('narrowed live search'), hit = '🎯é.';
  const hidden = `${hit} hidden\n`, lead = 'é🙂 ';
  const first = `${lead}${hit} ${hit}!\n`.repeat(40) + `${lead}🎯é? not a literal match\n`;
  const rest = `${'x'.repeat(280_000)}\n${lead}${hit} ${hit}`;
  const accessible = first + rest;
  source.text = hidden + accessible + '\n' + hidden;
  Ed.setWindowBuffer(source);
  L.call('narrow-to-region', [hidden.length + 1, hidden.length + accessible.length + 1]);
  // Neither current point nor the eventual display window determines which range is scanned.
  source.pt = hidden.length + accessible.length;
  const owner = E.sel, other = Ed.splitWindow(owner, 'below');
  await keys(`<cmd:search-open-live-excerpts> 🎯 é . RET`);
  const page = currentView();
  assert.match(page.text, /^Matches 1-80\./);
  const starts = Array.from(accessible.matchAll(/🎯é\./g), m => hidden.length + m.index);
  const checkMatches = (view: Edwin, expect: number[]) => {
    const matches = Array.from((view.text as string).matchAll(/🎯é\./g));
    assert.equal(matches.length, expect.length);
    for (const [i, match] of matches.entries()) {
      const location = origin(view, match.index + 2); // first UTF-16 gap after the emoji
      assert.equal(location.car, source);
      assert.equal(location.cdr, expect[i] + 3);
    }
  };
  checkMatches(page, starts.slice(0, 80));
  Ed.selectWindow(other); Ed.setWindowBuffer(page);
  await keys('C-c C-l');
  const next = currentView();
  assert.equal(E.sel, other);
  assert.match(next.text, /^Matches 81-82\./);
  checkMatches(next, starts.slice(80));
  assert.ok(!E.buffers.includes(page));
  await keys('C-c C-l');
  assert.equal(E.current, next); assert.match(E.echo, /No more matches/);
  next.pt = next.text.lastIndexOf(hit) + 2;
  await keys('RET');
  assert.equal(E.current, source);
  assert.equal(source.pt, starts.at(-1)! + 2);
});

test('exhausting a full page continuation keeps the displayed matches', async () => {
  const source = Ed.getBufferCreate('exact literal search page');
  source.text = 'hit '.repeat(80) + 'trailing text';
  Ed.setWindowBuffer(source);
  await keys('<cmd:search-open-live-excerpts> h i t RET');
  const page = currentView();
  const shown = page.text;
  assert.match(shown, /^Matches 1-80\./);
  for (let i = 0; i < 2; i++) {
    await keys('C-c C-l');
    assert.equal(E.current, page); assert.equal(page.text, shown);
    assert.match(E.echo, /No more matches/);
  }
});

for (const change of ['edit', 'widen', 'kill'] as const) {
  test(`literal search will not resume after source ${change}`, async () => {
    Ed.deleteOtherWindows();
    const source = Ed.getBufferCreate(`stale search (${change})`);
    const text = 'hit '.repeat(82);
    source.text = text;
    Ed.setWindowBuffer(source);
    if (change === 'widen') L.call('narrow-to-region', [1, text.length]);
    await keys('<cmd:search-open-live-excerpts> h i t RET');
    const page = currentView();
    assert.match(page.text, /^Matches 1-80\./);
    if (change === 'edit') {
      Ed.editText(source, text.length - 4, 3, 'new');
    } else if (change === 'widen') {
      Ed.setWindowBuffer(source);
      L.call('widen', []);
      Ed.setWindowBuffer(page);
    } else {
      const name = source.name;
      L.call('kill-buffer', [source]);
      Ed.getBufferCreate(name).text = text;
      assert.ok(!page.text.includes('hit'), 'the old page must not retarget a replacement buffer');
    }
    await keys('C-c C-l');
    assert.equal(E.current, page);
    assert.match(E.echo, /search is stale; rerun search-open-live-excerpts/);
    assert.match(page.text, /^Matches 1-80\./);
  });
}

test('literal search discards a continuation that loses focus before publication', async () => {
  Ed.deleteOtherWindows();
  const source = Ed.getBufferCreate('sparse live search'), unrelated = Ed.getBufferCreate('other focus');
  source.text = 'hit '.repeat(80) + 'x'.repeat(280_000) + 'hit';
  Ed.setWindowBuffer(source);
  const owner = E.sel, other = Ed.splitWindow(owner, 'below');
  Ed.setWindowBuffer(unrelated, other);
  await keys('<cmd:search-open-live-excerpts> h i t RET');
  const page = currentView();
  const yieldCommand = Ed.yieldCommand;
  Ed.yieldCommand = () => {
    Ed.selectWindow(other);
    return yieldCommand();
  };
  try { await keys('C-c C-l'); }
  finally { Ed.yieldCommand = yieldCommand; }
  assert.equal(E.current, unrelated);
  assert.equal(owner.buffer, page);
  Ed.selectWindow(owner);
  await keys('C-c C-l');
  assert.equal(E.current, page);
  assert.match(E.echo, /search is stale; rerun search-open-live-excerpts/);
});
