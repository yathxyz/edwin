import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInThisContext } from 'node:vm';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';
import { coreSource, type Edwin } from './headless.mts';

// The standalone adapter and its Scheme commands in a real editor image. The fixture's checked
// filesystem covers byte/identity races; the native checked-disk test covers atomic link detachment.
const { Ed, E, L, ed, ev, command, files } = await excerptFixture({ checkedFiles: true });
Object.assign(globalThis, { EdNativeHost: { dirname, join: resolve } });
const writes: string[] = [];
Object.assign(files, { replaceCheckedEntry(file: string, text: string, format: EdFileFormat, rev: EdWritableDiskRevision) {
  const result = files.writeChecked(file, text, format, rev);
  writes.push(file); return result;
} });
runInThisContext(coreSource('babel', fileURLToPath(new URL('../native/js/', import.meta.url))).text);
ev(`(require 'babel)`);
// This fixture booted the core before installing the desktop adapter (native boot does the reverse).
L.call('%babel-localize', [L.S.intern('babel-tangle-arm-on-save')]);
const note = (target: string, body: string) => '```scheme {tangle=' + target + '}\n' + body + '\n```\n';
function open(name: string, text: string | Uint8Array) {
  const path = files.resolve(name);
  writeFileSync(path, text);
  return L.call('find-file', [path]);
}
function change(b: Edwin, text: string) { Ed.replaceText(b, 0, b.rope.length, text); }
const contents = (name: string) => readFileSync(files.resolve(name), 'utf8');
async function question(b: Edwin) {
  Ed.setWindowBuffer(b);
  await command('babel-tangle-arm-on-save');
  assert.match(E.mini?.prompt ?? E.echo, /Arm tangle on successful saves/);
  return (E.frame ?? E.implicit).preview.buffer.text as string;
}
async function arm(b: Edwin) {
  await question(b);
  await ed.keys('y e s RET');
  assert.match(E.echo, /Tangle on save armed/);
}
// Freeze only the cooperative scheduler, not prompts or writes. Run a second real save after
// its predecessor has produced a proposal but before the checked commit is allowed to proceed.
function controlled(fn: (step: () => void, drain: () => void) => void) {
  const idle = Ed.host.idle, queue: (() => void)[] = [];
  Ed.host.idle = (cb: () => void) => queue.push(cb);
  const step = () => { const task = queue.shift(); assert.ok(task, 'pending idle turn'); task(); };
  const drain = () => { while (queue.length) step(); };
  try { fn(step, drain); drain(); } finally { Ed.host.idle = idle; }
}
function save(b: Edwin, text: string) {
  Ed.setWindowBuffer(b); change(b, text);
  return L.call('save-buffer', []);
}
const conflictFor = (file: string): string => {
  const win = Ed.windowList().find((w: Edwin) => w.buffer.name.startsWith('*Babel Save Conflict*') &&
    w.buffer.text.includes('Target: ' + JSON.stringify(file)));
  assert.ok(win, `visible conflict for ${file}`); return win.buffer.text;
};

test('review alone and unsaved edits cannot publish; latest saved bytes win and retain the target coding', async () => {
  const f: EdFileFormat = { encoding: 'utf-16le', eol: 'crlf', bom: true, binary: false };
  const name = 'program.scm', body = (s: string) => note(name, s);
  const old = ';; old\n', bytes = (s: string) => Buffer.from(globalThis.EdFileCodec.encode(s, f));
  const target = open(name, bytes(old)), source = open('program.md', body('1'));
  const read = () => readFileSync(target.file);
  save(source, body('2'));
  const review = await question(source);
  assert.ok(review.includes(source.file) && review.includes(target.file));
  assert.match(review, /- ;; old\n\+ 2\n/);
  await ed.keys('n o RET');
  controlled((_step, drain) => { save(source, body('3')); drain(); assert.deepEqual(read(), bytes(old)); });
  await arm(source);
  assert.deepEqual(read(), bytes(old));
  controlled((step, drain) => {
    save(source, body('obsolete')); step();
    const wrote = Ed.hooks.wrote;
    Ed.hooks.wrote = (b: Edwin, path: string) => { wrote?.(b, path); if (b === source) change(b, body('later unsaved edit')); };
    try { save(source, body('é\n42')); } finally { Ed.hooks.wrote = wrote; }
    drain();
    assert.deepEqual(read(), bytes('é\n42\n')); assert.deepEqual(target.fileFormat, f);
    assert.equal(target.text, 'é\n42\n'); assert.equal(target.modified, false);
    assert.equal(source.text, body('later unsaved edit')); assert.equal(source.modified, true);
    assert.deepEqual(writes.filter(p => p === target.file), [target.file]);
    save(source, body('cancel this pending output')); step();
    assert.equal(L.call('%babel-disarm-target', ['program', name]), target.file);
    drain(); assert.deepEqual(read(), bytes('é\n42\n'));
  });
});

test('same-length changes, replacement-with-identical-bytes, and consent-time changes stop without inheriting consent', async () => {
  for (const kind of ['in-place', 'replacement', 'during review']) {
    const id = kind.replace(/ /g, '-'), name = `${id}.scm`, file = files.resolve(name);
    writeFileSync(file, 'old\n');
    const source = open(`${id}.md`, note(name, 'proposed'));
    if (kind === 'during review') {
      await question(source); writeFileSync(file, 'new\n'); await ed.keys('y e s RET');
    } else await arm(source);
    controlled((step, drain) => {
      save(source, note(name, 'fresh'));
      if (kind !== 'during review') {
        step();
        if (kind === 'in-place') writeFileSync(file, 'new\n');
        else { writeFileSync(file + '.new', 'old\n'); renameSync(file + '.new', file); }
      }
      drain();
      const left = kind === 'replacement' ? 'old' : 'new';
      assert.equal(contents(name), left + '\n');
      const diff = conflictFor(file);
      assert.ok(diff.includes('- ' + left + '\n'), diff);
      assert.ok(diff.includes('+ ' + (kind === 'during review' ? 'proposed' : 'fresh') + '\n'), diff);
      save(source, note(name, 'subsequent save')); drain(); assert.equal(contents(name), left + '\n');
    });
  }
});

test('a dirty hard-link visitor vetoes the write even when a clean primary visitor exists', async () => {
  const name = 'alias-output.scm', target = files.resolve(name), alias = files.resolve('other-visitor.scm');
  writeFileSync(target, 'disk\n'); linkSync(target, alias);
  L.call('find-file', [target]); const other = L.call('find-file', [alias]);
  const source = open('alias-owner.md', note(name, 'proposal'));
  await arm(source);
  controlled((step, drain) => {
    save(source, note(name, 'new proposal')); step(); change(other, 'visitor edits\n'); drain();
    assert.equal(contents(name), 'disk\n'); assert.equal(other.text, 'visitor edits\n');
    assert.match(conflictFor(target), /Modified visitor[\s\S]*- visitor edits\n\+ new proposal\n/);
    Ed.setWindowBuffer(other); L.call('revert-buffer', []);
    save(source, note(name, 'not rearmed')); drain(); assert.equal(contents(name), 'disk\n');
  });
});

test('refuse duplicate owners through hard links, multi-note cycles, and out-of-root output; a materialized note does not save downstream', async () => {
  const aFile = files.resolve('a.md'), alt = files.resolve('hard-b.md');
  writeFileSync(files.resolve('b.md'), note('c.md', 'b output')); linkSync(files.resolve('b.md'), alt);
  const c = open('c.md', note('a.md', 'c output')), a = open('a.md', note('b.md', 'a output'));
  const b = L.call('find-file', [files.resolve('b.md')]);
  await arm(a); await arm(b);
  for (const [other, reason] of [[open('other.md', note('hard-b.md', 'other output')), /already owned/], [c, /cycle/]] as const) {
    Ed.setWindowBuffer(other); await command('babel-tangle-arm-on-save');
    assert.ok(!E.mini); assert.match(E.echo, reason);
  }
  mkdirSync(files.resolve('sub')); symlinkSync(files.cwd, files.resolve('sub/to-parent'));
  const outside = open('sub/source.md', note('to-parent/absent.scm', 'outside'));
  await command('babel-tangle-arm-on-save'); assert.ok(!E.mini); assert.match(E.echo, /outside the note directory/);
  assert.equal(existsSync(files.resolve('absent.scm')), false);
  // Use a single-link target for the fixture's checked writer. The native descriptor test covers
  // hard-link detachment. Removing the alias legitimately changes metadata; explicitly re-review.
  Ed.setWindowBuffer(a); L.call('%babel-disarm-target', ['a', 'b.md']); unlinkSync(alt);
  await arm(a);
  controlled((_step, drain) => {
    save(a, note('b.md', 'saved output')); drain();
    assert.equal(contents(aFile), note('b.md', 'saved output')); assert.equal(contents('b.md'), 'saved output\n');
    assert.equal(contents('c.md'), note('a.md', 'c output')); assert.ok(!outside.modified);
  });
});

test('a reviewed symlink retargeted to the note, source write-as, and failed saves do not authorize a write', async () => {
  const real = files.resolve('real-output.scm'), link = files.resolve('point-at-me.scm');
  writeFileSync(real, 'safe\n'); symlinkSync(real, link);
  const source = open('do-not-write.md', note('point-at-me.scm', 'old'));
  await arm(source);
  controlled((step, drain) => {
    save(source, note('point-at-me.scm', 'next')); step(); unlinkSync(link); symlinkSync(source.file, link); drain();
    assert.equal(contents(source.file), note('point-at-me.scm', 'next'));
    assert.equal(contents(real), 'safe\n'); assert.match(conflictFor(real), /note cannot tangle onto itself/);
  });
  unlinkSync(link); symlinkSync(real, link); await arm(source);
  controlled((_step, drain) => {
    ev(`(define (fail-babel-source-save) (user-error "refused-source-save")) (add-hook! 'before-save-hook fail-babel-source-save)`);
    try { assert.throws(() => save(source, note('point-at-me.scm', 'failed')), /refused-source-save/); }
    finally { ev(`(remove-hook! 'before-save-hook fail-babel-source-save)`); }
    drain(); assert.equal(contents(real), 'safe\n');
    L.call('write-file', [files.resolve('other-place.md')]);
    save(source, note('point-at-me.scm', 'unrelated save')); drain(); assert.equal(contents(real), 'safe\n');
  });
});

test('adopting a materialized Markdown target retires the old occurrence of an identical surviving fence', async () => {
  const name = 'derived-note.md', fence = '```js\nsame body\n```\n';
  const output = (count: number) => `~~~~markdown {tangle=${name}}\n${fence.repeat(count)}~~~~\n`;
  const target = open(name, fence + fence);
  target.pt = fence.indexOf('same');
  await command('markdown-edit-code-body');
  const stale = E.current;
  assert.equal(stale.text, 'same body');
  const source = open('markdown-generator.md', output(2));
  await arm(source);
  controlled((_step, drain) => { save(source, output(1)); drain(); });
  assert.equal(contents(name), fence);
  Ed.setWindowBuffer(stale);
  ev('(evil-emacs-state)'); await ed.keys('x');
  assert.equal(stale.text, ''); assert.equal(ev('(excerpt-source-position)'), false);
  assert.equal(target.text, fence); assert.equal(target.modified, false);
});

test('a protected target range added between planning and commit keeps both disk and visitor intact', async () => {
  const name = 'protected-program.scm', original = 'protected\n';
  const target = open(name, original), source = open('protected-program.md', note(name, 'initial proposal'));
  await arm(source);
  controlled((step, drain) => {
    save(source, note(name, 'would replace protected text')); step();
    L.call('put-text-property', [2, 4, L.intern('read-only'), true, target]); drain();
    assert.equal(contents(name), original); assert.equal(target.text, original);
    assert.match(conflictFor(target.file), /read-only text[\s\S]*- protected\n\+ would replace protected text/);
    L.call('put-text-property', [2, 4, L.intern('read-only'), false, target]);
    save(source, note(name, 'no second attempt')); drain(); assert.equal(contents(name), original);
  });
});

test('absent targets remain absent on consent or revert; creation uses the saved revision and never takes over a new entry', async () => {
  const name = 'not-yet-created.scm', path = files.resolve(name), b = open('create-output.md', note(name, 'initial'));
  await arm(b);
  controlled((_step, drain) => {
    change(b, note(name, 'discard me')); L.call('revert-buffer', []); drain(); assert.ok(!existsSync(path));
    save(b, note(name, 'created')); drain(); assert.equal(contents(name), 'created\n');
    save(b, note(name, 'updated')); drain(); assert.equal(contents(name), 'updated\n');
  });
  const next = 'appeared-after-review.scm', file = files.resolve(next), owner = open('raced-create.md', note(next, 'initial'));
  await arm(owner);
  controlled((step, drain) => {
    save(owner, note(next, 'would clobber')); step(); writeFileSync(file, 'external\n'); drain();
    assert.equal(contents(next), 'external\n'); assert.match(conflictFor(file), /- external\n\+ would clobber/);
  });
});
