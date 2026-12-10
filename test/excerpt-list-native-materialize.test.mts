import assert from 'node:assert/strict';
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInThisContext } from 'node:vm';
import { test } from 'node:test';
import { excerptFixture } from './excerpt-fixture.mts';
import { coreSource, type Edwin } from './headless.mts';

// Exercise the real key reader, Scheme commands and editor. Only the native filesystem syscall
// boundary and the idle scheduler are fixtures; no network or external paths are used.
const { Ed, E, L, ed, ev, command, files } = await excerptFixture({ checkedFiles: true });
Object.assign(globalThis, { EdNativeHost: { dirname, join: resolve } });
const writes: string[] = [];
const replace = files.replaceCheckedEntry;
files.replaceCheckedEntry = (...args) => {
  const result = replace(...args);
  writes.push(args[0]); return result;
};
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
function change(b: Edwin, text: string) {
  // Splice only the changed bytes: deleting and retyping a reviewed header revokes it.
  const old = b.text as string; let i = 0, j = 0;
  while (i < old.length && i < text.length && old[i] === text[i]) i++;
  while (j < Math.min(old.length, text.length) - i && old[old.length - 1 - j] === text[text.length - 1 - j]) j++;
  Ed.replaceText(b, i, old.length - j, text.slice(i, text.length - j));
}
const contents = (name: string) => readFileSync(files.resolve(name), 'utf8');
async function choose(b: Edwin, name?: string) {
  Ed.setWindowBuffer(b);
  await command('babel-tangle-arm-on-save');
  if (name && E.mini?.prompt?.startsWith('Tangle target:')) { await ed.type(name); await ed.keys('RET'); }
}
async function question(b: Edwin, name?: string) {
  await choose(b, name);
  assert.match(E.mini?.prompt ?? E.echo, /Arm tangle on successful saves/);
  return (E.frame ?? E.implicit).preview.buffer.text as string;
}
async function arm(b: Edwin, name?: string) {
  await question(b, name);
  await ed.keys('y e s RET');
  assert.match(E.echo, /Tangle on save armed/);
}
// Freeze only the cooperative scheduler, not prompts or writes. Run a second real save after
// its predecessor has produced a proposal but before the checked commit is allowed to proceed.
async function controlled(fn: (step: () => void, drain: () => void) => Promise<void>) {
  const idle = Ed.host.idle, queue: (() => void)[] = [];
  Ed.host.idle = (cb: () => void) => queue.push(cb);
  const step = () => { const task = queue.shift(); assert.ok(task, 'pending idle turn'); task(); };
  const drain = () => { while (queue.length) step(); };
  try { await fn(step, drain); drain(); } finally { Ed.host.idle = idle; }
}
async function save(b: Edwin, text: string) {
  Ed.setWindowBuffer(b); change(b, text);
  await ed.keys('C-x C-s');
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
  await save(source, body('2'));
  const review = await question(source);
  assert.ok(review.includes(source.file) && review.includes(target.file));
  assert.ok(review.includes('```scheme {tangle=program.scm}\n'), review);
  assert.match(review, /- ;; old\n\+ 2\n/);
  await ed.keys('n o RET');
  await controlled(async (_step, drain) => { await save(source, body('3')); drain(); assert.deepEqual(read(), bytes(old)); });
  await arm(source);
  assert.deepEqual(read(), bytes(old));
  await controlled(async (step, drain) => {
    await save(source, body('obsolete')); step();
    const wrote = Ed.hooks.wrote;
    Ed.hooks.wrote = (b: Edwin, path: string) => { wrote?.(b, path); if (b === source) change(b, body('later unsaved edit')); };
    try { await save(source, body('é\n42')); } finally { Ed.hooks.wrote = wrote; }
    drain();
    assert.deepEqual(read(), bytes('é\n42\n')); assert.deepEqual(target.fileFormat, f);
    assert.equal(target.text, 'é\n42\n'); assert.equal(target.modified, false);
    assert.equal(source.text, body('later unsaved edit')); assert.equal(source.modified, true);
    assert.deepEqual(writes.filter(p => p === target.file), [target.file]);
    await save(source, body('cancel this pending output')); step();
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
    await controlled(async (step, drain) => {
      await save(source, note(name, 'fresh'));
      if (kind !== 'during review') {
        step();
        if (kind === 'in-place') writeFileSync(file, 'new\n');
        else { writeFileSync(file + '.new', 'old\n'); renameSync(file + '.new', file); }
      }
      drain();
      const left = kind === 'replacement' ? 'old' : 'new';
      assert.equal(contents(name), left + '\n');
      const diff = conflictFor(file);
      assert.ok(diff.includes('- old\n'), diff);
      assert.ok(diff.includes('+ ' + (kind === 'during review' ? 'proposed' : 'fresh') + '\n'), diff);
      await save(source, note(name, 'subsequent save')); drain(); assert.equal(contents(name), left + '\n');
    });
  }
});

test('a hard-linked output is refused even when both visitors are clean', async () => {
  const name = 'alias-output.scm', target = files.resolve(name), alias = files.resolve('other-visitor.scm');
  writeFileSync(target, 'disk\n'); linkSync(target, alias);
  L.call('find-file', [target]); L.call('find-file', [alias]);
  const b = open('alias-owner.md', note(name, 'proposal'));
  await refused(b, /link/);
  assert.equal(contents(alias), 'disk\n');
});

async function refused(b: Edwin, why: RegExp, name?: string) {
  await choose(b, name);
  const ask = E.mini?.prompt, echo = E.echo;
  if (ask) await ed.keys('C-g');
  assert.ok(!ask, `unexpected prompt: ${ask}`);
  assert.match(echo, why);
}
test('duplicate owners and cycles are refused; adoption of another source never publishes downstream', async () => {
  const c = open('c.md', note('a.md', 'c output')), a = open('a.md', note('b.md', 'a output'));
  const b = open('b.md', note('c.md', 'b output'));
  await arm(a); await arm(b);
  await refused(open('other.md', note('b.md', 'other output')), /already owned/);
  await refused(c, /cycle/);
  await controlled(async (_step, drain) => {
    await save(a, note('b.md', 'saved output')); drain();
    assert.equal(contents(a.file), note('b.md', 'saved output')); assert.equal(contents('b.md'), 'saved output\n');
    assert.equal(contents('c.md'), note('a.md', 'c output'));
  });
});

test('a stable final symlink is refused at review', async () => {
  const real = files.resolve('real-output.scm'), link = files.resolve('point-at-me.scm');
  writeFileSync(real, 'safe\n'); symlinkSync(real, link);
  await refused(open('do-not-write.md', note('point-at-me.scm', 'proposal')), /link/);
  assert.equal(contents(real), 'safe\n');
});

test('failed save and write-as do not publish', async () => {
  const name = 'failed-out.scm', b = open('fail-source.md', note(name, 'old'));
  writeFileSync(files.resolve(name), 'safe\n');
  await arm(b);
  await controlled(async (_step, drain) => {
    ev(`(define (fail-babel-source-save) (user-error "refused-source-save")) (add-hook! 'before-save-hook fail-babel-source-save)`);
    try { await save(b, note(name, 'failed')); assert.match(E.echo, /refused-source-save/); }
    finally { ev(`(remove-hook! 'before-save-hook fail-babel-source-save)`); }
    drain(); assert.equal(contents(name), 'safe\n');
    L.call('write-file', [files.resolve('other-place.md')]);
    await save(b, note(name, 'unrelated save')); drain(); assert.equal(contents(name), 'safe\n');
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
  await controlled(async (_step, drain) => { await save(source, output(1)); drain(); });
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
  await controlled(async (step, drain) => {
    await save(source, note(name, 'would replace protected text')); step();
    L.call('put-text-property', [2, 4, L.intern('read-only'), true, target]); drain();
    assert.equal(contents(name), original); assert.equal(target.text, original);
    assert.match(conflictFor(target.file), /read-only text[\s\S]*- protected\n\+ would replace protected text/);
    L.call('put-text-property', [2, 4, L.intern('read-only'), false, target]);
    await save(source, note(name, 'no second attempt')); drain(); assert.equal(contents(name), original);
  });
});

test('a target visitor edited while publication is queued retains its unsaved text', async () => {
  const name = 'dirty-program.scm', original = 'old\n';
  const target = open(name, original), b = open('dirty-program.md', note(name, 'reviewed'));
  await arm(b);
  await controlled(async (step, drain) => {
    await save(b, note(name, 'proposed')); step(); change(target, 'visitor edits\n'); drain();
    assert.equal(contents(name), original); assert.equal(target.text, 'visitor edits\n');
    assert.match(conflictFor(target.file), /modified target visitor/);
  });
});

test('absent targets remain absent on consent or revert; creation uses the saved revision and never takes over a new entry', async () => {
  const name = 'not-yet-created.scm', path = files.resolve(name), b = open('create-output.md', note(name, 'initial'));
  await arm(b);
  await controlled(async (_step, drain) => {
    change(b, note(name, 'discard me')); L.call('revert-buffer', []); drain(); assert.ok(!existsSync(path));
    await save(b, note(name, 'not authorized')); drain(); assert.ok(!existsSync(path));
    await arm(b);
    await save(b, note(name, 'created')); drain(); assert.equal(contents(name), 'created\n');
    await save(b, note(name, 'updated')); drain(); assert.equal(contents(name), 'updated\n');
  });
  const next = 'appeared-after-review.scm', file = files.resolve(next), owner = open('raced-create.md', note(next, 'initial'));
  await arm(owner);
  await controlled(async (step, drain) => {
    await save(owner, note(next, 'would clobber')); step(); writeFileSync(file, 'external\n'); drain();
    assert.equal(contents(next), 'external\n'); assert.match(conflictFor(file), /\+ would clobber/);
  });
});

test('a Scheme save does not publish; nor can it cancel a queued interactive save', async () => {
  const name = 'provenance.scm', b = open('provenance.md', note(name, 'initial'));
  await arm(b);
  await controlled(async (_step, drain) => {
    change(b, note(name, 'programmatic')); L.call('save-buffer', []); drain();
    assert.ok(!existsSync(files.resolve(name)));
    await save(b, note(name, 'eligible'));
    change(b, note(name, 'programmatic again')); L.call('save-buffer', []); drain();
    assert.equal(contents(name), 'eligible\n'); assert.match(contents(b.file), /programmatic again/);
  });
});

test('a suspended shift cannot take the next window’s key, and a nested interactive save cannot publish', async () => {
  const name = 'shift-output.scm', body = (s: string) => note(name, s);
  const b = open('shift-source.md', body('old'));
  await arm(b); change(b, body('nested'));
  const sourceWindow = E.sel;
  ev('(split-window-right)');
  const sibling = Ed.windowList().find((w: Edwin) => w !== sourceWindow);
  const other = Ed.getBufferCreate('shift-origin');
  other.text = 'first\nsecond\n'; Ed.setWindowBuffer(other, sibling); Ed.selectWindow(sibling);
  try {
    ev('(evil-normal-state)');
    await ed.keys('> f');
    Ed.selectWindow(sourceWindow);
    ev(`(define-command (tangle-test-nested-save) (interactive) (call-interactively 'save-buffer))
        (put 'tangle-test-nested-save 'input-at-origin #t)`);
    await controlled(async (_step, drain) => {
      await command('tangle-test-nested-save'); drain();
      assert.equal(other.text, 'first\nsecond\n');
      assert.equal(contents(b.file), body('nested'), E.echo);
      assert.equal(existsSync(files.resolve(name)), false);
      await save(b, body('explicit')); drain(); assert.equal(contents(name), 'explicit\n');
    });
  } finally { Ed.deleteOtherWindows(sourceWindow); }
});

test('a typing handler cannot flush the real note from inside its draft, even if it catches the refusal', async () => {
  const name = 'handler-output.scm', body = (s: string) => note(name, s);
  const b = open('handler-source.md', body('old')); await arm(b); change(b, body('nested'));
  // The pending handler edits only its draft. Changing current-buffer must not let it save the real source.
  b.pt = b.text.length; ev('(evil-emacs-state)');
  const table = L.get('self-insert-handlers'), key = 'λ', previous = table.get(key);
  try {
    ev(`(define handler-save-error #f)
        (define handler-save-hooks 0)
        (setq-local before-save-hook (list (lambda () (set! handler-save-hooks (+ handler-save-hooks 1)))))
        (hash-table-set! self-insert-handlers "${key}" (lambda (s)
           (insert "!")
           (with-current-buffer (get-buffer ${JSON.stringify(b.name)})
             (guard (e (else (set! handler-save-error (error-message e)))) (save-buffer)))
           #t))`);
    await controlled(async (_step, drain) => {
      await ed.type(key); drain();
      assert.equal(contents(b.file), body('old'), 'refusing the handler must leave the note on disk unchanged');
      assert.equal(b.text, body('nested'), 'the speculative insertion did not commit');
      assert.match(ev('handler-save-error'), /save.*draft/i);
      assert.equal(ev('handler-save-hooks'), 0);
      assert.equal(existsSync(files.resolve(name)), false);
      await ed.keys('C-x C-s'); drain(); assert.equal(contents(name), 'nested\n');
    });
  } finally { if (previous === undefined) table.delete(key); else table.set(key, previous); }
});

test('a save from the Scheme auto-fill edit does not supersede a queued keyboard publication', async () => {
  const name = 'fill-output.scm', body = (s: string) => note(name, s) + 'alpha beta';
  const b = open('fill-source.md', body('old')); await arm(b);
  await controlled(async (_step, drain) => {
    await save(b, body('approved'));
    change(b, body('later')); b.pt = b.text.length;
    ev(`(evil-emacs-state) (auto-fill-mode 1) (setq-local fill-column 8)
        (setq-local after-change-functions (list (lambda args (save-buffer))))`);
    try { await ed.type(' '); } finally { ev("(setq-local after-change-functions '())"); }
    drain();
    assert.equal(b.text, note(name, 'later') + 'alpha\nbeta ', E.echo);
    assert.equal(contents(b.file), b.text, 'the auto-fill hook saved the wrapped note');
    assert.equal(contents(name), 'approved\n', 'only the direct save published');
  });
});

test('a later noninteractive disk checkpoint cannot consume a prepared publication', async () => {
  const name = 'pending-explicit.scm', b = open('pending-explicit.md', note(name, 'initial'));
  await arm(b);
  await controlled(async (step, drain) => {
    await save(b, note(name, 'eligible')); step();
    change(b, note(name, 'later checkpoint')); Ed.saveLocalFile(b, false); drain();
    assert.equal(contents(name), 'eligible\n');
  });
});

test('only the arming frame can spend approval; destroying it retires queued work', async () => {
  const name = 'frame.scm', b = open('frames.md', note(name, 'initial'));
  const model = () => Ed.makeFrame(null, { buffer: b, backend: { size: () => ({ cols: 100, rows: 30 }), draw() {} } });
  const owner = model(), other = model();
  try {
    owner.focus(); await arm(b);
    await controlled(async (_step, drain) => {
      other.focus(); await save(b, note(name, 'wrong frame')); drain(); assert.ok(!existsSync(files.resolve(name)));
      owner.focus(); await save(b, note(name, 'withdrawn')); owner.destroy(); drain(); assert.ok(!existsSync(files.resolve(name)));
      assert.match(Ed.getBuffer('*Messages*').text, /disarmed[^\n]*frame|frame[^\n]*disarmed/i);
    });
  } finally { owner.destroy(); other.destroy(); }
});

test('rename away and back without saving invalidates the source lifetime', async () => {
  const name = 'rename.scm', b = open('renamed-back.md', note(name, 'initial'));
  await arm(b);
  const before = b.file, after = files.resolve('renamed-temp.md');
  renameSync(before, after); Ed.retargetLocalFile(b, after);
  renameSync(after, before); Ed.retargetLocalFile(b, before);
  await controlled(async (_step, drain) => {
    await save(b, note(name, 'not authorized')); drain(); assert.ok(!existsSync(files.resolve(name)));
  });
});

test('changing header spelling, language, or attributes, even temporarily, revokes approval', async () => {
  const name = 'headers.scm', source = note(name, 'code'), b = open('headers.md', source);
  for (const [from, to] of [[name, './' + name], ['scheme', 'python'], ['}', ' noweb=no}']]) {
    await arm(b);
    change(b, source.replace(from!, to!)); change(b, source);
    await controlled(async (_step, drain) => {
      await save(b, source.replace('code', 'new code')); drain(); assert.ok(!existsSync(files.resolve(name)));
    });
    change(b, source);
  }
});

test('one source cannot arm two outputs', async () => {
  const a = 'single-a.scm', b = 'single-b.scm', source = open('single.md', note(a, 'A') + note(b, 'B'));
  await arm(source, a); await refused(source, /already armed|one output/, b);
  await controlled(async (_step, drain) => {
    await save(source, note(a, 'a') + note(b, 'B')); drain(); assert.equal(contents(a), 'a\n');
    assert.ok(!existsSync(files.resolve(b)));
  });
});

test('conservatively refuse case aliases of a missing entry in the plan', async () => {
  const name = 'case-out.scm', b = open('case.md', note(name, 'one') + note(name.toUpperCase(), 'two'));
  await refused(b, /alias|ambiguous|same file/, name);
});

test('an unselected dangling link may not alias a missing destination', async () => {
  const name = 'absent-primary.scm', other = 'unused-alias.scm';
  symlinkSync(name, files.resolve(other));
  const b = open('dangling-plan.md', note(name, 'primary') + note(other, 'alias'));
  await refused(b, /alias|ambiguous|link/, name);
  assert.ok(!existsSync(files.resolve(name)));
});

test('a broken noweb reference for an unrelated literal target does not veto the chosen output', async () => {
  const name = 'selective.scm', b = open('selective.md', note(name, 'initial'));
  await arm(b);
  await controlled(async (_step, drain) => {
    await save(b, note(name, 'approved') + '```scheme {tangle=unselected.scm noweb=yes}\n<<no-such-block>>\n```\n');
    drain(); assert.equal(contents(name), 'approved\n'); assert.ok(!existsSync(files.resolve('unselected.scm')));
  });
});

test('reject unsafe unselected literal names before any filesystem lookup', async () => {
  const name = 'literal.scm', b = open('literal.md', note(name, 'initial'));
  // Trap the first lookup of any untrusted spelling; never ask the OS to resolve it.
  for (const other of ['//unsafe-probe/share', '~/unsafe-probe', '/ssh:unsafe-probe:/out', '$HOME/unsafe-probe', 'unsafe-probe*']) {
    const probes: string[] = [], hooks = files as unknown as Record<string, (...args: string[]) => unknown>;
    const original = new Map<string, (...args: string[]) => unknown>();
    for (const key of ['exists', 'truename', 'sameFile', 'diskState', 'readWithRevision', 'readMaterialization', 'materializationEntry']) {
      const read = hooks[key]!; original.set(key, read);
      hooks[key] = (...args) => {
        if (args.some(s => typeof s === 'string' && (s.includes('unsafe-probe') || s.endsWith('/' + name)))) {
          probes.push(key); throw Error('forbidden lookup');
        }
        return read(...args);
      };
    }
    try {
      change(b, note(name, 'initial') + note(other, 'not selected'));
      await choose(b, name); const ask = E.mini?.prompt;
      if (ask) await ed.keys('C-g');
      assert.deepEqual(probes, [], other); assert.ok(!ask, other);
    } finally { for (const [key, fn] of original) hooks[key] = fn; }
  }
});

test('absolute and parent-relative local targets need not be beneath the source', async () => {
  mkdirSync(files.resolve('notes'));
  for (const [file, name] of [['relative.md', '../outside-relative.scm'], ['abs.md', files.resolve('outside-absolute.scm')]]) {
    const b = open(`notes/${file}`, note(name!, 'initial'));
    await arm(b);
    await controlled(async (_step, drain) => {
      await save(b, note(name!, 'approved')); drain(); assert.equal(contents(resolve(dirname(b.file), name!)), 'approved\n');
    });
  }
});

test('show existing mode, refuse unsafe modes and show missing-file creation policy', async () => {
  const name = 'executable.scm', path = files.resolve(name), b = open('mode.md', note(name, 'code'));
  writeFileSync(path, 'old'); chmodSync(path, 0o750);
  try { assert.match(await question(b), /0750/); } finally { if (E.mini) await ed.keys('n o RET'); }
  // The host rejects set-ID bits before returning a snapshot (covered by checked I/O
  // tests). Exercise the same refusal at the prompt with a mode sandbox users can set.
  chmodSync(path, 0o666); await refused(b, /unsafe|permissions|mode/);
  unlinkSync(path);
  try { assert.match(await question(b), /0644.*umask/); } finally { if (E.mini) await ed.keys('n o RET'); }
});

test('conflict diagnostics never use an ordinary, following read of the target', async () => {
  const name = 'safe-diagnostic.scm', path = files.resolve(name), b = open('safe-diagnostic.md', note(name, 'reviewed'));
  writeFileSync(path, 'original\n'); await arm(b);
  await controlled(async (step, drain) => {
    await save(b, note(name, 'proposed')); step(); writeFileSync(path, 'external\n');
    const read = files.readWithRevision; let reads = 0;
    const sentinel = 'not-the-reviewed-target';
    const benign = files.resolve('diagnostic-referent.scm'); writeFileSync(benign, sentinel);
    files.readWithRevision = (file, coding) => {
      if (file === path && !reads++) { unlinkSync(path); symlinkSync(benign, path); }
      return read(file, coding);
    };
    try { drain(); } finally { files.readWithRevision = read; }
    const report = conflictFor(path);
    assert.ok(!report.includes(sentinel), report); assert.equal(reads, 0);
    assert.match(report, /original/); assert.equal(contents(path), 'external\n');
  });
});

test('report a visitor adoption error after successful publication as already written', async () => {
  const name = 'adoption.scm', target = open(name, 'old\n'), b = open('adoption.md', note(name, 'initial'));
  await arm(b);
  await controlled(async (step, drain) => {
    await save(b, note(name, 'on disk')); step();
    const diff = Ed.applyLineDiff;
    Ed.applyLineDiff = (buf: Edwin, ...args: unknown[]) => { if (buf === target) throw Error('visitor failure'); return diff(buf, ...args); };
    try { drain(); } finally { Ed.applyLineDiff = diff; }
    assert.equal(contents(name), 'on disk\n'); assert.equal(target.text, 'old\n');
    assert.match(E.echo, /written|published/i); assert.match(E.echo, /visitor failure/);
    assert.notEqual(target.disk?.revision?.content, (files.diskState(target.file) as EdDiskFileRevision).content);
  });
});

test('a committed replacement without a receipt reports success on disk and requires review again', async () => {
  const name = 'lost-receipt.scm', b = open('lost-receipt.md', note(name, 'initial'));
  await arm(b);
  await controlled(async (step, drain) => {
    await save(b, note(name, 'committed')); step();
    const write = files.replaceCheckedEntry;
    files.replaceCheckedEntry = (...args) => { write(...args); throw Object.assign(Error('no final receipt'), { published: true }); };
    try { drain(); } finally { files.replaceCheckedEntry = write; }
    assert.equal(contents(name), 'committed\n'); assert.match(E.echo, /published|written/i); assert.match(E.echo, /no final receipt/);
    await save(b, note(name, 'not authorized')); drain(); assert.equal(contents(name), 'committed\n');
  });
});

test('an Org note can arm its literal tangle target without running a block', async () => {
  const name = 'org.scm', text = `#+begin_src scheme :tangle ${name}\n(error "not evaluated")\n#+end_src\n`;
  const b = open('non-evaluating.org', text);
  await arm(b);
  await controlled(async (_step, drain) => {
    await save(b, text.replace('not evaluated', 'still not evaluated')); drain();
    assert.equal(contents(name), '(error "still not evaluated")\n');
  });
});
