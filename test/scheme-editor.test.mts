// The editor-level Scheme of E0: markers, change hooks, advice, minor and derived modes, buffer-locals,
// and the user's own init file (R4.11, R4.22–R4.26, R6.11, R6.12). `node --test test/`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startEdwin, type Edwin } from './headless.mts';
import type { SchemeValue } from './scheme-load.mts';

// A user config directory: init.scm runs after the shipped files (R4.11).
const configDir = mkdtempSync(join(tmpdir(), 'edwin-config-'));
mkdirSync(join(configDir, 'lisp'));
writeFileSync(join(configDir, 'init.scm'), `
(define user-init-saw-evil (procedure? evil-mode))
(define user-init-saw-shipped-settings (command? 'cycle-line-numbers))
(require 'markdown)
(define user-init-saw-markdown (command? 'markdown-todo-cycle))
(defvar user-init-loaded #t "Set by the user's init.scm.")
`);
writeFileSync(join(configDir, 'lisp', 'greet.scm'), `(define (greet who) (string-append "hello " who)) (provide 'greet)`);
const ed = await startEdwin({ configDir, mode: 'gen' });
const ev = (src: string) => ed.eval(src);
const sym = (v: SchemeValue) => (v && v.name !== undefined ? v.name : v);
let n = 0;
async function fresh(text = '') {
  await ed.type(`:e s${++n}.txt\n`);
  if (text) ev(`(insert ${JSON.stringify(text)})`);
  ev('(goto-char 1)');
}

test("the user's init.scm runs after the shipped settings and can require Markdown", () => {
  assert.equal(ev('user-init-loaded'), true);
  assert.equal(ev('user-init-saw-evil'), true);
  assert.equal(ev('user-init-saw-shipped-settings'), true);
  assert.equal(ev('user-init-saw-markdown'), true);
});

test('bounded literal search and replacement across a text chunk boundary', async () => {
  await fresh('a'.repeat(2046) + 'Cross' + 'a'.repeat(3000));
  const b = ed.E.current;
  ed.Ed.editText(b, 0, 1, 'z');
  assert.equal(b.rope.flat, null);
  assert.equal(ev('(search-forward "Cross" 2051 #t)'), false);
  assert.equal(ev('(search-forward "Cross" 2052)'), 2052);
  assert.equal(ev('(search-backward "Cross" 2047)'), 2047);
  assert.equal(b.rope.flat, null, 'short bounded searches do not join the buffer');
  ev('(replace-string "Cross" "X")');
  assert.equal(ev('(buffer-substring 2046 2049)'), 'aXa');
});

test('exact search finds a many-chunk literal in either direction on an edited rope', async () => {
  const needle = 'A' + 'q'.repeat(3000) + 'Z', start = 2046;
  await fresh('x'.repeat(start) + needle + 'y'.repeat(4200));
  const b = ed.E.current;
  for (const dir of ['forward', 'backward']) {
    ed.Ed.editText(b, b.rope.length, 0, '!');
    b.pt = dir === 'forward' ? 0 : b.rope.length;
    assert.equal(b.rope.flat, null);
    assert.ok(start < b.rope.ch[0].length && start + needle.length > b.rope.ch[0].length);
    assert.equal(ev(`(search-${dir} "${needle}")`), 1 + start + (dir === 'forward' ? needle.length : 0));
  }
});

test('exact search preserves string offsets beyond the int32 range', async t => {
  await fresh();
  const b = ed.E.current;
  for (const [dir, text, point, result] of [
    ['forward', 'A!', 2 ** 32, false], ['backward', 'xA', 2 ** 32 + 1, 2],
  ] as const) await t.test(dir, () => {
    b.text = text.slice(0, 1);
    ed.Ed.editText(b, 1, 0, text[1]);
    b.pt = point;
    assert.equal(b.rope.flat, null);
    assert.equal(ev(`(search-${dir} "A" #f #t)`), result);
    assert.equal(b.pt, result === false ? point : result - 1);
  });
});

test('text properties split and follow edits without copying Scheme values', async () => {
  await fresh('abcdef');
  const b = ed.E.current, ver = b.ver;
  ev(`(define target (vector 'commit (lambda () 42)))
      (put-text-property 2 6 'target target)
      (put-text-property 3 5 'face 'git-section)
      (put-text-property 4 5 'target 'other)`);
  assert.equal(ev(`(eq? (get-text-property 2 'target) target)`), true);
  assert.equal(sym(ev(`(get-text-property 4 'target)`)), 'other');
  assert.equal(ev(`((vector-ref (get-text-property 5 'target) 1))`), 42);
  assert.equal(ev(`(get-text-property 6 'target)`), false);
  assert.equal(b.ver, ver, 'display and data are not text edits');
  assert.equal(ev(`(remove-text-property 3 4 'target)`), true);
  assert.equal(ev(`(remove-text-property 3 4 'target)`), false);
  assert.equal(sym(ev(`(get-text-property 3 'face)`)), 'git-section');
  ev(`(goto-char 3) (insert "!") (goto-char 5) (insert "?") (goto-char 7) (insert ".")`);
  assert.equal(ed.text(), 'ab!c?d.ef');
  for (const p of [3, 7, 8]) assert.equal(ev(`(get-text-property ${p} 'face)`), false);
  for (const p of [4, 5, 6]) assert.equal(sym(ev(`(get-text-property ${p} 'face)`)), 'git-section');
  ev(`(delete-region 3 6)`);
  assert.equal(sym(ev(`(get-text-property 3 'face)`)), 'git-section');
  ev(`(delete-region 3 4) (goto-char 3) (insert "d")`);
  assert.equal(ev(`(get-text-property 3 'face)`), false, 'a completely deleted run stays gone');
  assert.throws(() => ev(`(put-text-property 0 2 'face 'git-added)`));
  assert.throws(() => ev(`(put-text-property 1 2 'face "git-section\\" onclick=\\"")`));
});

test('markers: before and after insertion types, point is an after marker (R6.11)', async () => {
  await fresh('abcdef');
  ev('(define m-before (copy-marker 3)) (define m-after (copy-marker 3 #t))');
  ev('(goto-char 3) (insert "XY")');
  assert.equal(ev('(marker-position m-before)'), 3);
  assert.equal(ev('(marker-position m-after)'), 5);
  assert.equal(ev('(point)'), 5);
  assert.equal(ev('(marker-insertion-type m-after)'), true);
  ev('(goto-char 1) (insert "Q")');
  assert.equal(ev('(marker-position m-before)'), 4);
  assert.equal(ev('(marker-position m-after)'), 6);
  ev('(set-marker-insertion-type m-before #t)');
  assert.equal(ev('(marker-insertion-type m-before)'), true);
  assert.equal(sym(ev('(marker-buffer m-before)').name), `s${n}.txt`);
});

test('markers: a deletion covering a marker moves it to the start; undo puts it back (R6.12)', async () => {
  await fresh('0123456789');
  ev('(define m (copy-marker 6)) (define m-end (copy-marker 8))');
  await ed.type('0lld4l');   // delete "2345" (positions 3..6), which covers m at 6
  assert.equal(ed.text(), '016789');
  assert.equal(ev('(marker-position m)'), 3);
  assert.equal(ev('(marker-position m-end)'), 4);
  await ed.type('u');
  assert.equal(ed.text(), '0123456789');
  assert.equal(ev('(marker-position m)'), 6);
  assert.equal(ev('(marker-position m-end)'), 8);
});

test('markers: a replacement keeps an after marker inside it at the end of the new text (R6.12)', async () => {
  await fresh('hello world');
  const b = ed.E.current;
  const after = b.marker(8, 'after'), before = b.marker(8);
  ed.Ed.shiftMarkers(b, 6, 5, 3, null);   // as one op: "world" (6..11) becomes 3 characters
  assert.equal(after.pos, 9);
  assert.equal(before.pos, 6);
  const atEnd = b.marker(11);
  ed.Ed.shiftMarkers(b, 6, 5, 2, null);
  assert.equal(atEnd.pos, 8);
});

test('markers: marks and jumps follow edits; positions accept markers', async () => {
  await fresh('one two three');
  ev('(goto-char 9) (evil-set-marker #\\a)');
  ev('(goto-char 1) (insert ">> ")');
  assert.equal(ev('(evil-get-marker #\\a)'), 12);
  ev('(goto-char (copy-marker 4))');
  assert.equal(ev('(point)'), 4);
  ev('(set-mark 5) (goto-char 1) (insert "__")');
  assert.equal(ev('(mark)'), 7);
  assert.equal(ev('(marker-position (mark-marker))'), 7);
});

test('change hooks get 1-based (beg end) and (beg end old-len), with the changed buffer current (R4.22)', async () => {
  await fresh('abc');
  ev(`(define changes '())
      (define (note-before b e) (set! changes (cons (list 'before b e (buffer-name (current-buffer))) changes)))
      (define (note-after b e len) (set! changes (cons (list 'after b e len (edit-origin)) changes)))
      (add-hook! 'before-change-functions note-before)
      (add-hook! 'after-change-functions note-after)`);
  ev('(goto-char 2) (insert "XY") (delete-region 1 2)');
  const got = ev('(reverse changes)');
  ev(`(remove-hook! 'before-change-functions note-before) (remove-hook! 'after-change-functions note-after)`);
  assert.equal(ed.L.write(got), `((before 2 2 "s${n}.txt") (after 2 4 0 local) (before 1 2 "s${n}.txt") (after 1 1 1 local))`);
});

test('a whole new text keeps the edit a before-change hook made first, as the log does', async () => {
  await fresh('abcdefgh');
  const b = ed.E.current, before = b.text, ver = b.ver;
  ev(`(define (mark-first b e)
        (remove-hook! 'before-change-functions mark-first)
        (goto-char 1) (delete-char 1) (insert "X"))
      (add-hook! 'before-change-functions mark-first)`);
  b.text = 'a1234567';
  let replayed = before;
  for (const { v, pos, del, ins } of b.log) if (v > ver) replayed = replayed.slice(0, pos) + ins + replayed.slice(pos + del.length);
  assert.equal(b.text, 'X1234567');
  assert.equal(replayed, b.text);
});

test('a change hook that kills the buffer ends the command, and the dead buffer is not current again', async () => {
  for (const [hook, text] of [['before-change-functions', ''], ['after-change-functions', 'X']]) {
    await fresh();
    ev('(switch-to-buffer (get-buffer-create "short-lived"))');
    const b = ed.E.current;
    assert.equal(b.name, 'short-lived');
    ev(`(define (kill-it . _)
          (remove-hook! '${hook} kill-it)
          (set-buffer-modified-p #f)
          (kill-buffer (current-buffer)))
        (add-hook! '${hook} kill-it)`);
    assert.throws(() => ev('(begin (insert "X") (insert "elsewhere"))'), /change hook killed/, hook);
    assert.ok(!ed.E.buffers.includes(b), hook);
    assert.equal(b.text, text);
    assert.ok(ed.E.buffers.includes(ed.E.current), hook);
    assert.equal(ed.E.current.text, '', hook);
  }
});

test('a change hook that kills the selected buffer from another one leaves a live buffer current', async () => {
  await fresh();
  ev('(switch-to-buffer (get-buffer-create "selected"))');
  const b = ed.E.current;
  ev(`(define other (get-buffer-create "changed elsewhere"))
      (define (kill-selected . _) (remove-hook! 'before-change-functions kill-selected) (kill-buffer "selected"))
      (add-hook! 'before-change-functions kill-selected)`);
  ed.Ed.applyOps(ev('other') as typeof b, [[0, 0, 'X']], 'remote');
  assert.equal((ev('other') as typeof b).text, 'X');
  assert.ok(!ed.E.buffers.includes(b));
  assert.ok(ed.E.buffers.includes(ed.E.current));
  assert.equal(ed.E.current, ed.E.win);
});

test('nothing goes on in another buffer, and no batch of edits, once a change hook killed the buffer', async () => {
  const kill = (hook: string, when = '#t') => ev(`(define (kill-it . _) (when ${when} (remove-hook! '${hook} kill-it) (set-buffer-modified-p #f) (kill-buffer (current-buffer)))) (add-hook! '${hook} kill-it)`);
  const doomed = async (text = '') => { await fresh(); ev('(switch-to-buffer (get-buffer-create "short-lived"))'); if (text) ev(`(insert "${text}")`); return ed.E.current; };
  const left = (b: object) => { assert.ok(!ed.E.buffers.includes(b)); assert.ok(ed.E.buffers.includes(ed.E.current)); assert.equal(ed.E.current.text, ''); };
  // A scope brings the dead buffer back, as for an evaluation that waited: what runs on writes into no other.
  for (const form of ['(save-excursion (insert "X"))', '(with-current-buffer (current-buffer) (insert "X"))']) {
    const b = await doomed(); kill('before-change-functions');
    assert.throws(() => ev(`(unwind-protect ${form} (insert "elsewhere"))`), /change hook killed/);
    assert.ok(!ed.E.buffers.includes(b)); assert.equal(ed.E.sel.buffer.text, ''); ed.E.current = ed.E.sel.buffer;
  }
  let b = await doomed('abc'); kill('after-change-functions');
  assert.throws(() => ev('(begin (apply-buffer-edits! (vector (vector 1 4 ""))) (insert "elsewhere"))'), /change hook killed/); left(b);
  b = await doomed('abc'); kill('before-change-functions', '(= (point-max) 1)');
  const seen: unknown[] = [], applied = ed.Ed.hooks.applied;
  ed.Ed.hooks.applied = (_b: unknown, ops: unknown) => { seen.push(ops); };
  try { assert.throws(() => ed.Ed.applyOps(b, [[0, 3, ''], [0, 0, 'Z']]), /change hook killed/); } finally { ed.Ed.hooks.applied = applied; }
  assert.deepEqual(seen, [[[0, 'abc', '']]], 'the edit made before the hook ended the batch is handed on'); left(b);
  b = await doomed('abc'); const quit: unknown[] = [];
  ev("(define (stop . _) (when (= (point-max) 2) (remove-hook! 'after-change-functions stop) (keyboard-quit))) (add-hook! 'after-change-functions stop)");
  ed.Ed.hooks.applied = (_b: unknown, ops: unknown) => { quit.push(ops); };
  try { assert.throws(() => ed.Ed.applyOps(b, [[0, 1, ''], [0, 1, '']])); } finally { ed.Ed.hooks.applied = applied; }
  assert.equal(b.text, 'c'); assert.deepEqual(quit, [[[0, 'a', ''], [0, 'b', '']]], 'so is the one after which C-g came');
  ev('(erase-buffer)');
});

test('the change hooks after the one that killed the buffer do not run in another buffer', async () => {
  await fresh();
  ev('(switch-to-buffer (get-buffer-create "short-lived"))');
  ev(`(define (write-more . _) (insert "from the later hook"))
      (define (kill-it . _) (remove-hook! 'before-change-functions kill-it) (kill-buffer (current-buffer)))
      (add-hook! 'before-change-functions write-more)
      (add-hook! 'before-change-functions kill-it)`);
  assert.throws(() => ev('(insert "X")'), /change hook killed/);
  ev("(remove-hook! 'before-change-functions write-more)");
  assert.ok(!ed.E.buffers.some((b: { text: string }) => b.text.includes('from the later hook')));
});

test('an edit whose place a before-change hook removed does not happen', async () => {
  await fresh('abc');
  const b = ed.E.current;
  ev(`(define (clear-first b e)
        (remove-hook! 'before-change-functions clear-first)
        (delete-region 1 4))
      (goto-char 4)
      (add-hook! 'before-change-functions clear-first)`);
  assert.throws(() => ev('(insert "X")'), /change hook removed/);
  assert.equal(b.text, '');
  assert.deepEqual([b.log.at(-1)!.del, b.log.at(-1)!.ins], ['abc', '']);
});

test('change hooks run for undo, see edit-origin, and a failing one is removed (R4.22, R4.23)', async () => {
  await fresh('abc');
  ev(`(define seen '())
      (define (note b e len) (set! seen (cons (edit-origin) seen)))
      (define (broken b e len) (car '()))
      (add-hook! 'after-change-functions note)
      (add-hook! 'after-change-functions broken)`);
  await ed.type('x');
  assert.equal(ed.text(), 'bc');
  assert.ok(!ed.L.arr(ev('after-change-functions')).some((f: SchemeValue) => f.procName === 'broken'), 'broken was removed');
  await ed.type('u');
  assert.equal(ed.text(), 'abc');
  ed.Ed.withOrigin('remote', () => ev('(goto-char 1) (insert "r")'));
  assert.equal(ed.L.write(ev('(reverse seen)')), '(local local remote)');
  ev(`(remove-hook! 'after-change-functions note)`);
});

test('a change hook does not run for the edits it makes itself', async () => {
  await fresh('abc');
  ev(`(define depth 0)
      (define (echo b e len) (set! depth (+ depth 1)) (save-excursion (goto-char (point-max)) (insert "!")))
      (add-hook! 'after-change-functions echo)`);
  ev('(goto-char 1) (insert "z")');
  ev(`(remove-hook! 'after-change-functions echo)`);
  assert.equal(ed.text(), 'zabc!');
  assert.equal(ev('depth'), 1);
});

test('buffer-local hooks: #t in the local value runs the global functions too', async () => {
  await fresh();
  ev(`(define hits '())
      (define-command (local-cmd) (interactive) #t)
      (add-hook! 'post-command-hook (lambda () (set! hits (cons 'global hits))))
      (make-local-variable 'post-command-hook)
      (setq-local post-command-hook (list (lambda () (set! hits (cons 'local hits))) #t))`);
  await ed.keys('M-x'); await ed.type('local-cmd\n');
  const h = ed.L.write(ev('hits'));
  assert.ok(h.includes('local') && h.includes('global'), h);
  ev('(kill-local-variable (quote post-command-hook)) (set! post-command-hook (quote ()))');
});

test('other hook variables run: pre-command, find-file, kill-buffer, buffer-list-update, window change', async () => {
  ev(`(define fired '())
      (define (mark-fired name) (lambda args (unless (memq name fired) (set! fired (cons name fired)))))
      (for-each (lambda (h) (add-hook! h (mark-fired h)))
        '(pre-command-hook find-file-hook kill-buffer-hook buffer-list-update-hook window-configuration-change-hook))`);
  await ed.type(':e hooks.txt\n');
  await ed.keys('C-x 2'); await ed.keys('C-x 1');
  ev('(kill-buffer (get-buffer-create "doomed"))');
  const fired = ed.L.arr(ev('fired')).map(sym);
  for (const h of ['pre-command-hook', 'find-file-hook', 'kill-buffer-hook', 'buffer-list-update-hook', 'window-configuration-change-hook']) assert.ok(fired.includes(h), h);
  for (const h of ['pre-command-hook', 'find-file-hook', 'kill-buffer-hook', 'buffer-list-update-hook', 'window-configuration-change-hook']) ev(`(set! ${h} '())`);
});

test('advice: all six kinds, in the order Emacs runs them, and advice-remove (R4.24)', () => {
  ev(`(define (twice x) (* 2 x))
      (define log '())
      (define (adv-before x) (set! log (cons (list 'before x) log)))
      (define (adv-after x) (set! log (cons (list 'after x) log)))
      (define (adv-around orig x) (+ 1 (orig x)))
      (define (adv-args args) (list (+ 10 (car args))))
      (define (adv-ret r) (* r 100))`);
  ev(`(advice-add 'twice :before adv-before)`);
  assert.equal(ev('(twice 3)'), 6);
  ev(`(advice-add 'twice :around adv-around)`);
  assert.equal(ev('(twice 3)'), 7);
  ev(`(advice-add 'twice :filter-args adv-args)`);
  assert.equal(ev('(twice 3)'), 27);
  ev(`(advice-add 'twice :filter-return adv-ret)`);
  assert.equal(ev('(twice 3)'), 2700);
  ev(`(advice-add 'twice :after adv-after)`);
  assert.equal(ev('(twice 3)'), 2700);
  assert.equal(ed.L.write(ev('(reverse log)')), '((before 3) (before 3) (before 13) (before 13) (before 13) (after 3))');
  for (const f of ['adv-before', 'adv-around', 'adv-args', 'adv-ret', 'adv-after']) ev(`(advice-remove 'twice ${f})`);
  assert.equal(ev('(twice 3)'), 6);
  ev(`(advice-add 'twice :override (lambda (x) 'over))`);
  assert.equal(sym(ev('(twice 3)')), 'over');
});

test('advice survives redefinition, keeps a command interactive, and shows in describe-function', async () => {
  await fresh('abc');
  ev(`(define-command (shout-here) "Insert a shout." (interactive) (insert "!"))
      (define (louder orig) (orig) (insert "!"))
      (advice-add 'shout-here :around louder '((name . louder)))`);
  assert.equal(ev('(command? (quote shout-here))'), true);
  await ed.keys('M-x'); await ed.type('shout-here\n');
  assert.equal(ed.text(), '!!abc');
  ev(`(define-command (shout-here) "Insert a shout." (interactive) (insert "?"))`);
  ev('(shout-here)');
  assert.equal(ed.text(), '!!?!abc');
  ev(`(describe-function 'shout-here)`);
  assert.match(ed.Ed.getBuffer('*Help*').text, /:around louder/);
  ev(`(advice-remove 'shout-here 'louder)`);
  assert.equal(ev(`(advice-member-p 'louder 'shout-here)`), false);
});

test('buffer-local variables: make-local-variable, setq-local, defvar-local, default-value (R4.26)', async () => {
  ev('(defvar my-width 80)');
  await fresh();
  const a = ed.E.current;
  ev('(setq-local my-width 100)');
  assert.equal(ev('my-width'), 100);
  assert.equal(ev('(default-value (quote my-width))'), 80);
  await fresh();
  assert.equal(ev('my-width'), 80);
  ev('(set! my-width 90)');
  assert.equal(ev('(default-value (quote my-width))'), 90);
  assert.equal(ev(`(buffer-local-value 'my-width (get-buffer "${a.name}"))`), 100);
  ev('(defvar-local my-tag (quote none))');
  ev(`(set! my-tag 'here)`);
  assert.equal(sym(ev('(default-value (quote my-tag))')), 'none');
  assert.equal(ev(`(local-variable-p 'my-tag)`), true);
  ev(`(kill-local-variable 'my-tag)`);
  assert.equal(sym(ev('my-tag')), 'none');
  ev(`(with-current-buffer (get-buffer "${a.name}") (kill-local-variable 'my-width))`);
  assert.equal(ev(`(buffer-local-value 'my-width (get-buffer "${a.name}"))`), 90);
  ev(`(put 'my-tag 'shared-local #t)`);
  assert.equal(ev(`(get 'my-tag 'shared-local)`), true);
});

test('an active mode dispatches redefined global key and hook procedures', async () => {
  await fresh();
  ev(`(define-derived-mode live-mode text-mode "Live")
      (defvar live-edits '())
      (define (live-hook) (set! live-edits (cons 'old-hook live-edits)))
      (define-command (live-key) (run-hooks 'live-mode-hook) (insert "old"))
      (live-mode)
      (add-hook! 'live-mode-hook live-hook)
      (define-key live-mode-map "C-c 7" live-key)`);
  await ed.keys('C-c 7');
  ev(`(set-car! (car (cddr (procedure-source live-key))) 'error)`);
  assert.equal(ev(`(equal? (procedure-source live-key) '(lambda () (run-hooks 'live-mode-hook) (insert "old")))`), true);
  assert.equal(ev(`(procedure-source command?)`), false, 'host primitives have no lambda source');
  ev(`(define (live-hook) (set! live-edits (cons 'new-hook live-edits)))
      (define-command (live-key) (run-hooks 'live-mode-hook) (goto-char (point-max)) (insert " new"))`);
  assert.equal(ev(`(equal? (procedure-source live-key) '(lambda () (run-hooks 'live-mode-hook) (goto-char (point-max)) (insert " new")))`), true);
  await ed.keys('C-c 7');
  assert.equal(ed.text(), 'old new');
  assert.equal(ev('(equal? live-edits (quote (new-hook old-hook)))'), true);
});

test('define-minor-mode: buffer-local by default, :global, :lighter, keymap between Evil and the major mode (R4.25)', async () => {
  await fresh('text');
  ev(`(define turned '())
      (define-minor-mode shout-mode "Shouting." :lighter " Shout"
        (set! turned (cons shout-enabled turned)))
      (define-command (shout-key) (interactive) (insert "SHOUT"))
      (define-command (major-key) (interactive) (insert "major"))
      (define-key shout-mode-map "C-c s" 'shout-key)
      (define-key text-mode-map "C-c s" 'major-key)
      (text-mode)`);
  await ed.keys('M-x'); await ed.type('shout-mode\n');
  assert.equal(ev('shout-enabled'), true);
  assert.equal(ev(`(minor-mode-active-p 'shout-mode)`), true);
  assert.equal(ed.Ed.lighters(ed.E.current), ' Shout');
  ev('(goto-char 1)');
  await ed.keys('C-c s');
  assert.equal(ed.text(), 'SHOUTtext');
  // An Evil state map binding comes before the minor mode's map.
  ev(`(define-command (evil-key) (interactive) (insert "evil")) (evil-define-key 'normal 'global "C-c s" 'evil-key)`);
  await ed.keys('C-c s');
  assert.match(ed.text(), /evil/);
  ev(`(evil-define-key 'normal 'global "C-c s" #f)`);
  await fresh();
  assert.equal(ev('shout-enabled'), false);
  ev('(shout-mode)');   // from Lisp with no argument: on
  ev('(shout-mode -1)');
  assert.equal(ev('shout-enabled'), false);
  assert.equal(ed.L.write(ev('(reverse turned)')), '(#t #t #f)');
  ev(`(define-minor-mode everywhere-mode "Global." :global #t :init-value #f)`);
  ev('(everywhere-mode 1)');
  await fresh();
  assert.equal(ev('everywhere-enabled'), true);
});

test('Evil keys per minor mode: a state key wins over the major mode and global ones while the mode is on', async t => {
  t.after(() => ev(`(evil-define-key 'normal 'global "g z" #f)`));
  await fresh('text');
  ev(`(define-minor-mode zap-mode "Zapping.")
      (define-command (global-z) (interactive) (insert "global"))
      (define-command (major-z) (interactive) (insert "major"))
      (define-command (minor-z) (interactive) (insert "minor"))
      (define-command (minor-v) (interactive) (insert "byvalue"))
      (evil-define-key 'normal 'global "g z" 'global-z)
      (evil-define-key 'normal 'text-mode "g z" 'major-z)
      (evil-define-key 'normal 'zap-mode-map "g z" 'minor-z)
      (evil-define-key 'normal zap-mode-map "g Z" 'minor-v)
      (fundamental-mode)`);
  const key = async (k: string) => { ev('(erase-buffer)'); await ed.type(k); return ed.text(); };
  assert.equal(await key('gz'), 'global');
  ev('(zap-mode 1)');
  assert.equal(await key('gz'), 'minor');
  assert.equal(await key('gZ'), 'byvalue', 'bound through the keymap value');
  ev('(text-mode) (zap-mode 1)');
  assert.equal(await key('gz'), 'minor', 'before the major mode');
  ev('(zap-mode -1)');
  assert.equal(await key('gz'), 'major');
  ev('(fundamental-mode)');
  assert.equal(await key('gz'), 'global');
  // Buffer-local: on in one buffer only.
  ev('(zap-mode 1)');
  await fresh();
  assert.equal(await key('gz'), 'global');
});

test('Evil keys per minor mode: an operator-state key applies after an operator only while the mode is on', async t => {
  t.after(() => ev(`(evil-define-key 'operator 'global "Q" #f)`));
  await fresh();
  ev(`(define-minor-mode reach-mode "Reaching.")
      (evil-define-key 'operator 'global "Q" 'evil-beginning-of-line)
      (evil-define-key 'operator 'reach-mode "Q" 'evil-end-of-line)`);
  const del = async () => { ev('(erase-buffer) (insert "abc def") (goto-char 5)'); await ed.type('dQ'); return ed.text(); };
  assert.equal(await del(), 'def');
  ev('(reach-mode 1)');
  assert.equal(await del(), 'abc ');
  ev('(reach-mode -1)');
  assert.equal(await del(), 'def');
});

test('the five ad hoc toggles are minor modes now', async () => {
  const modes = ed.L.arr(ev('(minor-mode-list)')).map(sym);
  for (const m of ['auto-fill-mode', 'visual-line-mode', 'electric-pair-mode', 'centered-view-mode', 'rainbow-delimiters-mode']) assert.ok(modes.includes(m), m);
  await fresh();
  ev('(auto-fill-mode 1)');
  assert.equal(ev('auto-fill-enabled'), true);
  await fresh();
  assert.equal(ev('auto-fill-enabled'), false);
  assert.equal(ev('electric-pair-enabled'), true);
  ev('(electric-pair-mode -1)');
  assert.equal(ev('electric-pair-enabled'), false);
  ev('(electric-pair-mode 1)');
});

test('define-derived-mode: parent keymap, hooks parent first, derived-mode-p', async () => {
  await fresh();
  ev(`(define order '())
      (add-hook! 'text-mode-hook (lambda () (set! order (cons 'text order))))
      (define-derived-mode notes-mode text-mode "Notes"
        "Notes are text."
        (set! order (cons 'body order)))
      (add-hook! 'notes-mode-hook (lambda () (set! order (cons 'notes order))))
      (define-command (text-key) (interactive) (insert "from-text"))
      (define-key text-mode-map "C-c t" 'text-key)
      (notes-mode)`);
  assert.equal(ed.E.current.mode, 'notes-mode');
  assert.equal(ed.L.write(ev('(reverse order)')), '(body text notes)');
  assert.equal(sym(ev(`(derived-mode-p 'markdown-mode 'text-mode)`)), 'text-mode');
  await ed.keys('C-c t');
  assert.equal(ed.text(), 'from-text');
  assert.equal(ed.Ed.MODE_NAMES['notes-mode'], 'Notes');
  // A motion bound in the parent's Evil map works alone and after an operator.
  ev(`(evil-define-key 'motion 'text-mode-map "Q" 'evil-end-of-line)`);
  ev('(insert " tail") (goto-char 1)');
  await ed.type('Q');
  assert.equal(ed.point(), ed.text().length - 1);
  await ed.type('0dQ');
  assert.equal(ed.text(), '');
});

test('frames: a headless runtime has none', () => {
  assert.equal(ev('(selected-frame)'), false);
  assert.equal(ev('(frame-list)'), ed.L.NIL);
});

test('process-run-async refuses browser execution, image replay and per-cursor replay before launch', async () => {
  const form = `(process-run-async '("unexpected-process"))`;
  const host = ed.Ed.host, kind = host.kind;
  await fresh('two');
  ev('(goto-char 1) (add-cursor 2)');
  try {
    host.kind = 'browser';
    assert.throws(() => ev(form), /web frame cannot start a process/);
    await assert.rejects(async () => ev(`(for-each-cursor (lambda () ${form}))`), /cannot start a process during replay/);
    assert.throws(() => ed.Ed.proc.replay(() => ev(form)), /cannot start a process during replay/);
  } finally { host.kind = kind; ev('(remove-cursor 2)'); }
});

test('require loads a feature from ~/.config/edwin/lisp; the shipped files are features (R4.10)', () => {
  assert.equal(ev(`(featurep 'markdown)`), true);
  assert.equal(ev(`(featurep 'greet)`), false);
  assert.equal(sym(ev(`(require 'greet)`)), 'greet');
  assert.equal(ev('(greet "edwin")'), 'hello edwin');
  assert.throws(() => ev(`(require 'no-such-feature)`), /Cannot open load file/);
});

test('a buffer output port inserts at its marker as edits (R4.4)', async () => {
  await fresh('[]');
  ev('(define m (copy-marker 2)) (define p (open-buffer-output-port (current-buffer) m))');
  // (newline) is the editor command in emacs.scm, as in Emacs; write-string writes the line break.
  ev(`(display "one " p) (write 'two p) (write-string "\\n" p)`);
  assert.equal(ed.text(), '[one two\n]');
  assert.equal(ev('(marker-position m)'), 10);
});

const liveDev = (globalThis as typeof globalThis & { EdSchemeDev: Edwin }).EdSchemeDev;
function evaluateLive(text: string, buf?: Edwin) {
  const result = Promise.withResolvers<Edwin>();
  assert.equal(liveDev.evaluate({ text, buf, onResult: result.resolve }), true);
  return result.promise;
}
function liveBlock(name: string, pending: Promise<unknown>, entered?: () => void) {
  ed.L.D(name, '', '', () => false).gen = function* (): Generator<unknown, unknown, unknown> {
    entered?.();
    return yield new ed.L.S.Block(pending, name);
  };
}
function openRepl() {
  ed.L.call('scheme-repl');
  return ed.E.current;
}
function submitRepl(b: Edwin, text: string) {
  b.pt = b.rope.length;
  ed.Ed.insertText(b, text);
  ed.L.call('scheme-repl-submit');
}

test('live evaluation keeps its Lisp buffer across a block but restores the selected buffer', { timeout: 2000 }, async () => {
  await fresh();
  const source = ed.E.current, other = ed.Ed.getBufferCreate('*Lisp context*'), next = ed.Ed.getBufferCreate('*New selection*');
  const block = Promise.withResolvers<void>();
  liveBlock('test-buffer-block', block.promise);
  const result = evaluateLive(`
    (with-current-buffer (get-buffer "${other.name}")
      (test-buffer-block)
      (buffer-name (current-buffer)))`, source);
  assert.equal(ed.E.current, source, 'the Lisp buffer did not become the UI current buffer');
  ed.Ed.setWindowBuffer(next);
  block.resolve();
  assert.equal((await result).value, other.name);
  assert.equal(ed.E.current, next, 'a selection made while blocked remains current');
  assert.equal(ed.E.sel.buffer, next);

  await evaluateLive(`(switch-to-buffer (get-buffer "${other.name}"))`, source);
  assert.equal(ed.E.current, other, 'a deliberate window change from Scheme remains current');
  assert.equal(ed.E.sel.buffer, other);
});

test('continuing a paused evaluation keeps the Lisp buffer without stealing the selected window', { timeout: 2000 }, async () => {
  await fresh();
  const source = ed.E.current, other = ed.Ed.getBufferCreate('*Paused Lisp context*'), next = ed.Ed.getBufferCreate('*Selected while paused*');
  const result = evaluateLive(`
    (with-current-buffer (get-buffer "${other.name}")
      (break)
      (insert "x")
      (buffer-name (current-buffer)))`, source);
  assert.equal(ed.E.current.name, '*Backtrace*');
  const trace = ed.E.current;
  ed.L.call('quit-window');
  ed.Ed.setWindowBuffer(next);
  ed.Ed.popToBuffer(trace, true);
  await ed.keys('c');
  assert.equal((await result).value, other.name);
  assert.equal(other.text, 'x');
  assert.equal(source.text, '');
  assert.equal(ed.E.current, next);
});

test('local cancellation is injected once and cleanup can yield, block, and skip a breakpoint', { timeout: 2000 }, async () => {
  await fresh();
  const original = ed.E.current;
  const body = Promise.withResolvers<void>(), first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>();
  const bodyStarted = Promise.withResolvers<void>(), firstStarted = Promise.withResolvers<void>(), secondStarted = Promise.withResolvers<void>();
  liveBlock('test-unwind-body', body.promise, bodyStarted.resolve);
  liveBlock('test-unwind-first', first.promise, firstStarted.resolve);
  liveBlock('test-unwind-second', second.promise, secondStarted.resolve);
  ed.L.D('test-unwind-slice', '', '', () => false).gen = function* () { yield ed.L.S.PREEMPT; return false; };
  const result = evaluateLive(`
    (define test-unwind-count 0)
    (unwind-protect (test-unwind-body)
      (set! test-unwind-count (+ test-unwind-count 1))
      (test-unwind-first)
      (test-unwind-slice)
      (break)
      (test-unwind-second)
      (set! test-unwind-count (+ test-unwind-count 1)))`);
  await bodyStarted.promise;
  assert.equal(liveDev.interrupt(), true);
  await firstStarted.promise;
  assert.equal(ev('test-unwind-count'), 1);
  body.resolve();
  assert.equal(liveDev.interrupt(), true);
  await Promise.resolve();
  assert.equal(ev('test-unwind-count'), 1);
  first.resolve();
  await secondStarted.promise;
  assert.equal(ed.E.current, original, 'break did not make unwinding pause');
  second.resolve();
  assert.deepEqual(await result, { quit: true });
  assert.equal(ev('test-unwind-count'), 2);
});

test('local REPL settles a cyclic raised value and accepts the next form', () => {
  const b = openRepl();
  try {
    submitRepl(b, `(let ((cycle (list 'test))) (set-car! cycle cycle) (raise cycle))`);
    assert.match(b.text, /\nError: Uncaught exception: .*#<cycle>.*\nscheme> $/);
    submitRepl(b, '(+ 31900 14)');
    assert.match(b.text, /\n31914\nscheme> $/);
  } finally { ed.L.call('kill-buffer', [b]); }
});

test('local REPL settles a failed value preview and accepts the next form', () => {
  const b = openRepl();
  const value = Object.defineProperty(new Error(), 'message', { get() { throw new Error('broken preview'); } });
  ed.L.D('test-broken-preview', '', '', () => value);
  try {
    submitRepl(b, '(test-broken-preview)');
    assert.match(b.text, /\nError: Unable to report the Scheme condition\nscheme> $/);
    submitRepl(b, '(+ 31900 27)');
    assert.match(b.text, /\n31927\nscheme> $/);
  } finally { ed.L.call('kill-buffer', [b]); }
});

test('a Scheme command sequences two minibuffer waits and receives live input changes', async () => {
  await fresh();
  ev(`(define input-changes '())
      (define input-result #f)
      (define io-context (make-parameter "outside"))
      (define-command (test-editor-io)
        (parameterize ((io-context "inside:"))
          (set! input-result
            (call-with-editor-io
              (lambda ()
                (let ((text (read-minibuffer-string "New text: " "a"
                              (lambda (s) (set! input-changes (cons s input-changes))))))
                  (and (y-or-n-p "Apply?") (string-append (io-context) text))))))))
      (set-command-cooperative! 'test-editor-io)
      (global-set-key "<f13>" 'test-editor-io)`);
  await ed.keys('<f13>');
  await ed.keys('b RET y');
  assert.equal(ev('input-result'), 'inside:ab');
  assert.equal(ev(`(equal? input-changes '("ab" "a"))`), true);
});

test('ordinary interactive Scheme type errors print the full irritant', async () => {
  const text = 'long irritant '.repeat(40);
  ev(`(define-command (test-command-type-error) (car ${JSON.stringify(text)}))`);
  await assert.rejects(ed.Ed.callInteractively(ed.L.intern('test-command-type-error')),
    (e: Error) => e.message.includes(text));
});

test('resuming a command operand preserves its operator and evaluates each argument once', async () => {
  const entered = Promise.withResolvers<void>();
  let release = false;
  ed.L.D('test-slice-ready?', '', '', () => { entered.resolve(); return release; });
  ev(`(define (test-slice-value) 0)
      (define test-arg-log '())
      (define (test-arg x) (set! test-arg-log (cons x test-arg-log)) x)
      (define test-combine list)
      (define-command (test-sliced-operands)
        (test-combine (test-arg 1) (test-slice-value) (test-arg 3)))
      (define (test-slice-value)
        (do () ((test-slice-ready?)))
        (set! test-combine +)
        (test-arg 2))`);
  const result = ed.Ed.callInteractively(ed.L.intern('test-sliced-operands'));
  await entered.promise;
  release = true;
  assert.equal(ed.L.S.write(await result), '(1 2 3)');
  assert.equal(ed.L.S.write(ev('test-arg-log')), '(3 2 1)');
});

test('a real C-g interrupts a generator-compiled interactive body and runs Scheme cleanup', { timeout: 2000 }, async () => {
  await fresh();
  const entered = Promise.withResolvers<void>();
  ed.L.D('test-enter-command-loop', '', '', () => { entered.resolve(); return false; });
  ev(`(define test-spin-cleanups 0)
      (define test-spin-condition #f)
      (define-command (test-spin-inner)
        (dynamic-wind (lambda () #f)
          (lambda () (test-enter-command-loop) (let loop () (loop)))
          (lambda () (set! test-spin-cleanups (+ 1 test-spin-cleanups)))))
      (define-command (test-spin-outer)
        (guard (e ((error? e) (set! test-spin-condition 'error))
                  ((command-interrupted? e) (set! test-spin-condition (quit? e))))
          (call-interactively 'test-spin-inner)))
      (global-set-key "<f13>" 'test-spin-outer)`);
  assert.equal(ed.L.S.mode, 'gen');
  ed.Ed.feedKey('<f13>');
  await entered.promise;
  // The body has started; this key was not already in the queue when it was called.
  ed.Ed.feedKey('C-g');
  await ed.Ed.whenIdle();
  assert.equal(ev('test-spin-condition'), true, 'C-g bypasses error? but is a catchable quit');
  assert.equal(ev('test-spin-cleanups'), 1);
  assert.equal(ed.E.lastCommand.name, 'test-spin-outer', 'the quit key did not run a second command');
});

// Yield one real host input turn at a known program point. Even a swallowed key lets the
// command finish, so these regressions fail an assertion rather than leaving a spinning editor.
function commandCheckpoints(name: string, count: number) {
  const entered = Array.from({ length: count }, () => Promise.withResolvers<void>());
  const proc = ed.L.D(name, 'INDEX', '', () => assert.fail('command checkpoint ran synchronously'));
  proc.slicesCalls = true;
  proc.gen = function* ([index]: [number]) { entered[index].resolve(); yield ed.L.S.PREEMPT; return false; };
  return entered.map(x => x.promise);
}

test('a command catches three separately delivered C-g keys', { timeout: 2000 }, async () => {
  const turns = commandCheckpoints('test-repeat-quit-turn', 3);
  ev(`(define test-caught-keys '())
      (define-command (test-repeat-quit)
        (do ((i 0 (+ i 1))) ((= i 3))
          (guard (e ((command-interrupted? e) (set! test-caught-keys (cons i test-caught-keys))))
            (test-repeat-quit-turn i))))
      (global-set-key "<f15>" 'test-repeat-quit)`);
  ed.Ed.feedKey('<f15>');
  for (const entered of turns) { await entered; ed.Ed.feedKey('C-g'); }
  await ed.Ed.whenIdle();
  assert.equal(ed.L.S.write(ev('test-caught-keys')), '(2 1 0)');
  assert.equal(ed.E.lastCommand.name, 'test-repeat-quit');
});

for (const target of ['guard', 'escape', 'uncaught'] as const) {
  test(`C-g queued during ${target} interrupt cleanup is delivered after unwind`, { timeout: 2000 }, async () => {
    const [body, cleanup] = commandCheckpoints('test-wind-turn', 3);
    const wind = `(unwind-protect (test-wind-turn 0)
                    (guard (e (else #f)) (error "caught inside cleanup"))
                    (test-wind-turn 1)
                    (set! test-quit-cleaned #t))`;
    const protectedBody = target === 'guard' ? `(guard (e ((command-interrupted? e) #f)) ${wind})`
      : target === 'escape' ? `(call/ec (lambda (k) (with-exception-handler k (lambda () ${wind}))))` : wind;
    ev(`(define test-quit-cleaned #f)
        (define test-quit-after #f)
        (define-command (test-wind-command)
          ${protectedBody}
          (guard (e ((command-interrupted? e) (set! test-quit-after #t))) (test-wind-turn 2)))
        (global-set-key "<f15>" 'test-wind-command)`);
    ed.Ed.feedKey('<f15>');
    await body;
    ed.Ed.feedKey('C-g');
    await cleanup;
    if (target === 'uncaught') ed.Ed.feedKey('C-x');
    ed.Ed.feedKey('C-g');
    await ed.Ed.whenIdle();
    assert.equal(ev('test-quit-cleaned'), true);
    if (target === 'uncaught') {
      assert.equal(ev('test-quit-after'), false);
      assert.equal(ed.E.pendingKeys, '', 'the command loop received C-x followed by its queued C-g');
      assert.equal(ed.E.echo, 'Quit');
    } else assert.equal(ev('test-quit-after'), true, 'the resumed command received the queued key');
  });
}

test('a normal dynamic-wind after-thunk is still interruptible', { timeout: 2000 }, async () => {
  const [after] = commandCheckpoints('test-normal-after-turn', 1);
  ev(`(define test-normal-after #f)
      (define-command (test-normal-wind)
        (guard (e ((command-interrupted? e) (set! test-normal-after 'interrupted)))
          (unwind-protect #t (test-normal-after-turn 0) (set! test-normal-after 'finished))))
      (global-set-key "<f15>" 'test-normal-wind)`);
  ed.Ed.feedKey('<f15>');
  await after;
  ed.Ed.feedKey('C-g');
  await ed.Ed.whenIdle();
  assert.equal(sym(ev('test-normal-after')), 'interrupted');
});

test('C-g throws into an endless cooperative I/O wait and runs cleanup', { timeout: 2000 }, async () => {
  const entered = Promise.withResolvers<void>(), pending = Promise.withResolvers<void>();
  ed.L.D('test-endless-io', '', '', () => { entered.resolve(); return pending.promise; });
  ev(`(define test-wait-cleaned #f)
      (define test-wait-quit #f)
      (define-command (test-endless-command)
        (guard (e ((command-interrupted? e) (set! test-wait-quit #t)))
          (unwind-protect (call-with-editor-io test-endless-io)
            (set! test-wait-cleaned #t))))
      (set-command-cooperative! 'test-endless-command)
      (global-set-key "<f14>" 'test-endless-command)`);
  ed.Ed.feedKey('<f14>');
  await entered.promise;
  ed.Ed.feedKey('C-g');
  // Never finish the I/O on the success path; release a broken runner after a bounded wait.
  const timeout = setTimeout(pending.resolve, 200);
  try {
    await ed.Ed.whenIdle();
    assert.equal(ev('test-wait-quit'), true);
    assert.equal(ev('test-wait-cleaned'), true);
    assert.equal(ed.E.lastCommand.name, 'test-endless-command');
  } finally { clearTimeout(timeout); }
});

test('a Scheme command returning a foreground wait gets quit before an unrelated live evaluation', { timeout: 2000 }, async () => {
  await fresh();
  const live = Promise.withResolvers<void>(), work = Promise.withResolvers<void>(), waiting = Promise.withResolvers<void>();
  liveBlock('test-other-live-evaluation', live.promise);
  const evaluation = evaluateLive('(begin (test-other-live-evaluation) 42)');
  const wait = ed.L.D('test-foreground-wait', '', '', () => {
    const result = ed.Ed.jobs.waitFor(work.promise);
    waiting.resolve();
    return result;
  });
  // Like native job-wait, this primitive has a different entry in suspending evaluators.
  wait.gen = function* (): Generator<unknown, unknown, unknown> { return yield new ed.L.S.Block(work.promise, 'the cooperative job'); };
  ev(`(define-command (test-wait-on-owner) (test-foreground-wait))
      (global-set-key "<f14>" 'test-wait-on-owner)`);
  ed.Ed.feedKey('<f14>');
  await waiting.promise;
  ed.Ed.feedKey('C-g');
  await ed.Ed.whenIdle();
  assert.equal(ed.E.echo, 'Quit');
  work.resolve();
  live.resolve();
  assert.equal((await evaluation).value, 42);
});

test('C-g interrupts live Scheme without swallowing a pending prefix', { timeout: 2000 }, async () => {
  await fresh();
  const block = Promise.withResolvers<void>();
  liveBlock('test-quit-prefix', block.promise);
  const result = evaluateLive('(test-quit-prefix)');
  await ed.keys('C-x');
  assert.equal(ed.E.pendingKeys, 'C-x');
  await ed.keys('C-g');
  assert.equal(ed.E.pendingKeys, '');
  assert.deepEqual(await result, { quit: true });
  block.resolve();
});

test('C-g interrupts live Scheme and still aborts an unrelated minibuffer', { timeout: 2000 }, async () => {
  await fresh();
  const b = ed.E.current, block = Promise.withResolvers<void>();
  liveBlock('test-quit-minibuffer', block.promise);
  const result = evaluateLive('(test-quit-minibuffer)');
  await ed.keys('M-x');
  assert.ok(ed.E.mini);
  await ed.keys('C-g');
  assert.equal(ed.E.mini, null);
  assert.equal(ed.E.current, b);
  block.resolve();
  assert.deepEqual(await result, { quit: true });
});

for (const mode of ['direct', 'gen']) test(`quitting a local debugger window preserves the stop; interactive kill-buffer aborts it (${mode})`, { timeout: 2000 }, async t => {
  ed.L.S.setMode(mode); t.after(() => ed.L.S.setMode('gen'));
  await fresh();
  const saved = await evaluateLive('(error "saved local failure")');
  const result = evaluateLive('(begin (break) 6043)');
  const b = ed.E.current;
  try {
    assert.equal(b.name, '*Backtrace*');
    assert.throws(() => saved.debug(), /A Scheme evaluation is paused/);
    assert.match(b.text, /^Stopped: break/);
    ed.L.call('quit-window');
    assert.notEqual(ed.E.current, b);
    ed.L.call('kill-buffer', [ed.Ed.getBufferCreate('*Unrelated to the pause*')]);
    assert.equal(liveDev.evaluate({ text: '42', onResult: () => assert.fail('pause vanished') }), false);
    ed.Ed.setWindowBuffer(b);
    ed.Ed.feedKey('<cmd:execute-extended-command>');
    await ed.type('kill-buffer\n');
    assert.match(ed.E.mini?.prompt ?? '', /^Kill buffer/);
    assert.ok(ed.Ed.bufferLive(b));
    await ed.keys('RET');
    assert.equal(ed.Ed.bufferLive(b), false);
    assert.deepEqual(await result, { quit: true });
    assert.equal((await evaluateLive('6045')).value, 6045);
  } finally {
    if (ed.E.mini) await ed.keys('C-g');
    liveDev.interrupt();
    await result;
  }
});

for (const mode of ['direct', 'gen']) test(`a local redefined frame motion closes the backtrace without aborting (${mode})`, { timeout: 2000 }, async t => {
  ed.L.S.setMode(mode); t.after(() => ed.L.S.setMode('gen'));
  await fresh();
  const saved = await evaluateLive('(error "prior saved error")');
  const result = evaluateLive('(begin (break) 6043)'), trace = ed.E.current;
  const original = ed.L.get('next-line');
  try {
    ev(`(define-key backtrace-mode-map (kbd "C-c 9") 'next-line)
        (define-command (next-line) (interactive) (kill-buffer (current-buffer)))`);
    await ed.keys('C-c 9');
    assert.equal(ed.Ed.bufferLive(trace), false);
    assert.throws(() => saved.debug(), /A Scheme evaluation is paused/, 'closing the view did not consume the stop');
    await ed.keys('C-g');
    assert.deepEqual(await result, { quit: true });
  } finally {
    ed.L.set('next-line', original);
    ev(`(define-key backtrace-mode-map (kbd "C-c 9") #f)`);
    liveDev.interrupt();
    await result;
  }
});

for (const mode of ['direct', 'gen']) test(`a local kill-buffer prompt cannot close a successor stop (${mode})`, { timeout: 2000 }, async t => {
  ed.L.S.setMode(mode); t.after(() => ed.L.S.setMode('gen'));
  await fresh();
  const first = evaluateLive('(begin (break) 50)'), trace = ed.E.current;
  let second: ReturnType<typeof evaluateLive> | undefined;
  try {
    await ed.keys('C-x k');
    assert.match(ed.E.mini?.prompt ?? '', /^Kill buffer/);
    assert.equal(liveDev.interrupt(), true);
    assert.deepEqual(await first, { quit: true });

    second = evaluateLive('(begin (break) 61)');
    assert.equal(ed.E.sel.buffer, trace, 'the successor reused the same buffer');
    await ed.keys('RET');
    assert.match(ed.E.echo, /pause changed/i);
    assert.ok(ed.Ed.bufferLive(trace));
    await ed.keys('c');
    assert.equal((await second).value, 61);
  } finally {
    if (ed.E.mini) await ed.keys('C-g');
    liveDev.interrupt();
    await (second ?? first);
  }
});

test('local debugger uses the displayed lexical frame, not redefined commands or prompt helpers', { timeout: 2000 }, async () => {
  await fresh();
  const result = evaluateLive(`
    (define test-debug-param (make-parameter 4))
    (define (test-debug-leaf x) (break) x)
    (define (test-debug-caller x)
      (let ((lexical 17))
        (list (test-debug-leaf x) lexical)))
    (parameterize ((test-debug-param 23)) (test-debug-caller 5))`);
  const b = ed.E.current;
  const frame = /^ *(\d+):\s+\(test-debug-caller\b/m.exec(b.text);
  const names = ['%backtrace-frame', 'debugger-show-locals', 'debugger-eval-in-frame'];
  const original = names.map(name => ed.L.get(name));
  const pre = ed.Ed.hooks.preCommand;
  try {
    assert.ok(frame);
    b.pt = frame.index;
    ev(`(define (%backtrace-frame) 0)
        (define-command (debugger-show-locals) (interactive) (debugger-abort))
        (define-command (debugger-eval-in-frame form)
          (interactive (begin (debugger-abort) "sReplacement: ")) (error "Replacement ran"))`);
    await ed.keys('RET');
    assert.match(ed.E.echo, /lexical = 17/);
    ed.Ed.feedKey('<cmd:execute-extended-command>');
    await ed.type('debugger-show-loc\n');
    assert.match(ed.E.echo, /lexical = 17/, 'M-x selects the same host action');
    ed.Ed.hooks.preCommand = (def: Edwin, b: Edwin) => {
      pre?.(def, b);
      if (ed.L.cmdName(def) === 'debugger-eval-in-frame') b.pt = 0;
    };
    for (const mode of ['direct', 'gen']) {
      ed.L.S.setMode(mode);
      b.pt = frame.index;
      await ed.keys('e');
      assert.equal(ed.E.mini.prompt, 'Eval in frame: ');
      await ed.type('(+ lexical x (test-debug-param))\n');
      assert.equal(ed.E.echo, '45', `uses the frame at ingress in ${mode} mode`);
      assert.equal(ev('(test-debug-param)'), 4, 'debugger dynamic bindings did not leak');
    }
  } finally {
    ed.L.S.setMode('gen');
    ed.Ed.hooks.preCommand = pre;
    for (const [i, name] of names.entries()) ed.L.set(name, original[i]);
    if (ed.E.mini) await ed.keys('C-g');
    if (ed.E.current === b) await ed.keys('c');
    else liveDev.interrupt();
  }
  assert.equal((await result).printed, '(5 17)');
});

for (const mode of ['direct', 'gen']) test(`mutable debugger layout and motion cannot choose the frame or consume its stop (${mode})`, { timeout: 2000 }, async t => {
  ed.L.S.setMode(mode); t.after(() => ed.L.S.setMode('gen'));
  const inspected = ev('(inspector-object)');
  ev("(inspect '(previously-inspected))");
  await fresh();
  const source = ed.E.current;
  const layout = ed.L.get('%debug-frame-lines'), motion = ed.L.get('evil-next-line');
  const header = ed.L.get('%debug-local-header'), prompt = ed.L.get('%debug-prompt');
  ev(`(define test-local-layout-original %debug-frame-lines)
      (define test-local-layout-handle #f)
      (define test-local-layout-refusal #f)
      (define test-local-motion-refusal #f)
      (define test-local-layout-inspected #t)
      (define test-local-layout-interrupted #t)
      (define test-local-header-original %debug-local-header)
      (define test-local-header-interrupted #t)
      (define (%debug-local-header error reason)
        (set! test-local-header-interrupted (%repl-interrupt!))
        (string-append "999: fabricated header" (string (integer->char 8)) " "
                       (test-local-header-original error reason)))
      (define test-local-prompt-interrupted #t)
      (define (%debug-prompt action)
        (set! test-local-prompt-interrupted (%repl-interrupt!))
        (if (string=? action "eval") "Local policy eval: " "Unexpected prompt: "))
      (define (%debug-frame-lines style page)
        (set! test-local-layout-handle page)
        (set! test-local-layout-inspected (inspector-object))
        (set! test-local-layout-interrupted (%repl-interrupt!))
        (guard (e (else (set! test-local-layout-refusal (error-object-message e))))
          (debugger-abort))
        (let* ((lines (test-local-layout-original style page)) (leaf (vector-ref lines 1)))
          (vector-set! lines 1 (vector-ref lines 2))
          (vector-set! lines 2 leaf)
          lines))
      (define-command (evil-next-line)
        (interactive)
        (guard (e (else (set! test-local-motion-refusal (error-object-message e))))
          (debugger-continue))
        (forward-line 1))`);
  source.text = `
    (define (test-layout-leaf x) (break) x)
    (define (test-layout-caller y) (list (test-layout-leaf 5) y))
    (test-layout-caller 213)`;
  const result = evaluateLive(source.text, source);
  const trace = ed.E.current;
  try {
    const leaf = /^  1:  \(test-layout-leaf\b[^\n]* at [^\n]+:3$/m.exec(trace.text);
    const caller = /^  2:  \(test-layout-caller\b[^\n]* at [^\n]+:4$/m.exec(trace.text);
    assert.ok(leaf && caller && leaf.index < caller.index, `the visible frame identities must stay in stack order:\n${trace.text}`);
    assert.doesNotMatch(trace.text, /^ *999:|[\x08\u202e]/m);
    assert.throws(() => ev('(debugger-page test-local-layout-handle)'), /page/i, 'the captured handle expired');
    assert.match(ev('test-local-layout-refusal'), /debugger-abort: use a command/);
    assert.equal(ev('test-local-header-interrupted'), false);
    assert.equal(ev('test-local-layout-interrupted'), false);
    assert.equal(ev('test-local-layout-inspected'), false);
    assert.equal(ed.L.S.write(ev('(inspector-object)')), '(previously-inspected)');
    trace.pt = leaf.index;
    await ed.keys('RET');
    assert.match(ed.E.echo, /x = 5/, 'the visible leaf row acts on the leaf');
    await ed.keys('j');
    assert.match(ev('test-local-motion-refusal'), /debugger-continue: use a command/);
    await ed.keys('RET');
    assert.match(ed.E.echo, /y = 213/, 'the visible caller row acts on the caller');
    await ed.keys('e');
    assert.equal(ed.E.mini?.prompt, 'Local policy eval: ');
    assert.equal(ev('test-local-prompt-interrupted'), false);
    await ed.type('y\n');
    assert.equal(ed.E.echo, '213');
    await ed.keys('c');
    assert.notEqual(ed.E.current, trace, 'continuing dismisses the backtrace');
    assert.equal((await result).printed, '(5 213)');
  } finally {
    ed.L.set('%debug-frame-lines', layout);
    ed.L.set('%debug-local-header', header);
    ed.L.set('%debug-prompt', prompt);
    ed.L.set('evil-next-line', motion);
    if (ed.E.mini) await ed.keys('C-g');
    liveDev.interrupt();
    await result;
    ed.L.call('inspect', [inspected]);
  }
});

for (const mode of ['direct', 'gen']) test(`reading locals cannot kill the displayed buffer or run its kill hooks (${mode})`, { timeout: 2000 }, async t => {
  ed.L.S.setMode(mode); t.after(() => ed.L.S.setMode('gen'));
  await fresh();
  const result = evaluateLive('(let ((x 73)) (break) x)'), trace = ed.E.current;
  const policy = ed.L.get('%debug-local-lines');
  ev(`(define layout-close-target (current-buffer))
      (define layout-close-hook-count 0)
      (define (layout-count-close) (when (eq? (current-buffer) layout-close-target)
                                     (set! layout-close-hook-count (+ layout-close-hook-count 1))))
      (add-hook! 'kill-buffer-hook 'layout-count-close)
      (define (%debug-local-lines . args) (kill-buffer layout-close-target) "")`);
  try {
    await ed.keys('RET');
    assert.equal(ev('layout-close-hook-count'), 0, 'the refusal precedes the first kill hook');
    assert.equal(ed.E.current, trace);
    assert.ok(ed.Ed.bufferLive(trace));
    assert.match(ed.E.echo, /layout cannot close/i);
    await ed.keys('c');
    assert.equal((await result).value, 73, 'the original pause and its controls still work');
  } finally {
    ed.L.set('%debug-local-lines', policy);
    ev(`(remove-hook! 'kill-buffer-hook 'layout-count-close)`);
    liveDev.interrupt();
    await result;
  }
});

for (const mode of ['direct', 'gen']) test(`local layout sees the evaluator's allocation refusal and keeps its stop (${mode})`, async t => {
  ed.L.S.setMode(mode); t.after(() => ed.L.S.setMode('gen'));
  await fresh();
  ev(`(define (local-vector-probe n) (guard (e (else -1)) (vector-length (make-vector n #f))))`);
  const form = '(list (local-vector-probe 4096) (local-vector-probe -1))';
  const ordinary = (await evaluateLive(form)).printed;
  assert.equal(ordinary, '(4096 -1)');
  const result = evaluateLive('(begin (break) 17)'), policy = ed.L.get('%debug-local-lines');
  try {
    ev(`(define (%debug-local-lines . args) (format "~a" ${form}))`);
    await ed.keys('RET');
    assert.equal(ed.E.echo, ordinary);
    await ed.keys('c');
    assert.equal((await result).value, 17);
  } finally { ed.L.set('%debug-local-lines', policy); liveDev.interrupt(); await result; }
});

for (const mode of ['direct', 'gen']) test(`malformed debugger layout leaves a resumable local stop (${mode})`, { timeout: 2000 }, async t => {
  ed.L.S.setMode(mode); t.after(() => ed.L.S.setMode('gen'));
  await fresh();
  const layout = ed.L.get('%debug-frame-lines');
  ev(`(define (%debug-frame-lines style page)
        (make-vector (vector-length (vector-ref (debugger-page page) 0)) "0: forged\\n1: forged"))`);
  const result = evaluateLive('(begin (break) 216)');
  try {
    assert.equal(ed.E.current.name, '*Backtrace*');
    assert.match(ed.E.current.text, /Debugger layout failed/);
    assert.doesNotMatch(ed.E.current.text, /forged/);
    await ed.keys('RET');
    assert.match(ed.E.echo, /not on a stack frame/);
    await ed.keys('c');
    assert.notEqual(ed.E.current.name, '*Backtrace*', 'continuing dismisses the fallback view');
    assert.equal((await result).value, 216);
  } finally {
    ed.L.set('%debug-frame-lines', layout);
    liveDev.interrupt();
    await result;
  }
});

for (const mode of ['direct', 'gen']) test(`paged local backtrace keeps outer frames selectable by motion (${mode})`, { timeout: 2000 }, async t => {
  ed.L.S.setMode(mode); t.after(() => ed.L.S.setMode('gen'));
  await fresh();
  const result = evaluateLive(`
    (define (test-paged-frame depth)
      (if (= depth 0) (begin (break) 0) (+ 1 (test-paged-frame (- depth 1)))))
    (test-paged-frame 48)`);
  const trace = ed.E.current;
  const rows = () => [...trace.text.matchAll(/^ +(\d+):.*$/gm)].map(row => row[0]);
  try {
    const first = rows();
    assert.equal(first.length, 32);
    const proc = ed.L.get('test-paged-frame'), name = Object.getOwnPropertyDescriptor(proc, 'procName')!;
    let getterCalls = 0;
    Object.defineProperty(proc, 'procName', { get() { getterCalls++; return 'eager-getter'; } });
    try { await ed.keys(']'); } finally { Object.defineProperty(proc, 'procName', name); }
    assert.equal(getterCalls, 0, 'rendering does not consult the frame procedure’s accessor');
    const outer = rows();
    assert.match(outer[0], /^ +32:/);
    const depth = outer[1]?.match(/\bdepth=(\d+)/)?.[1];
    assert.ok(depth, 'the next outer frame displays its local');
    await ed.keys('j');
    await ed.keys('RET');
    assert.match(ed.E.echo, new RegExp(`\\bdepth = ${depth}\\b`));
    await ed.keys('k');
    const nearer = outer[0].match(/\bdepth=(\d+)/)?.[1];
    assert.ok(nearer);
    assert.notEqual(nearer, depth);
    await ed.keys('RET');
    assert.match(ed.E.echo, new RegExp(`\\bdepth = ${nearer}\\b`));
    await ed.keys('[');
    assert.deepEqual(rows(), first);
    const layout = ed.L.get('%debug-frame-lines');
    ev('(define (%debug-frame-lines style page) (kill-buffer (current-buffer)) #f)');
    try { await ed.keys(']'); } finally { ed.L.set('%debug-frame-lines', layout); }
    assert.ok(ed.Ed.bufferLive(trace));
    assert.equal(ed.E.current, trace);
    assert.deepEqual(rows(), first, 'a faulty page layout cannot retire or replace the displayed rows');
    await ed.keys('c');
    assert.notEqual(ed.E.current.name, '*Backtrace*', 'continuing dismisses the original backtrace');
    assert.equal((await result).value, 48);
  } finally {
    liveDev.interrupt();
    await result;
  }
});

for (const mode of ['direct', 'gen']) test(`a local debugger prompt cannot evaluate in a newer pause reusing its buffer (${mode})`, { timeout: 2000 }, async t => {
  ed.L.S.setMode(mode); t.after(() => ed.L.S.setMode('gen'));
  await fresh();
  ev('(define test-stale-debug-ran #f)');
  const first = evaluateLive('(begin (break) 50)');
  const view = ed.E.current;
  try {
    await ed.keys('e');
    assert.equal(ed.E.mini.prompt, 'Eval in frame: ');
    assert.equal(liveDev.interrupt(), true);
    assert.deepEqual(await first, { quit: true });
    const second = evaluateLive('(begin (break) 61)');
    assert.equal(ed.E.sel.buffer, view);
    await ed.type('(set! test-stale-debug-ran #t)\n');
    assert.match(ed.E.echo, /displayed debugger pause changed/i);
    assert.equal(ev('test-stale-debug-ran'), false);
    await ed.keys('c');
    assert.equal((await second).value, 61);
  } finally {
    if (ed.E.mini) await ed.keys('C-g');
    liveDev.interrupt();
  }
});

for (const mode of ['direct', 'gen']) test(`local debugger rejects the wrong ingress buffer and Scheme-generated actions in hooks (${mode})`, { timeout: 2000 }, async t => {
  ed.L.S.setMode(mode); t.after(() => ed.L.S.setMode('gen'));
  await fresh();
  const source = ed.E.current, result = evaluateLive('(begin (break) 79)');
  const trace = ed.E.current, hooks = ed.Ed.hooks;
  const pre = hooks.preCommand, schemePre = ed.L.get('pre-command-hook');
  try {
    ed.Ed.setWindowBuffer(source);
    hooks.preCommand = (def: Edwin, b: Edwin) => {
      pre?.(def, b);
      if (ed.L.cmdName(def) === 'debugger-abort-command') ed.Ed.setWindowBuffer(trace);
    };
    ed.Ed.feedKey('<cmd:debugger-abort-command>');
    await ed.Ed.whenIdle();
    assert.match(ed.E.echo, /displayed debugger pause changed/i);
    hooks.preCommand = pre;
    ev(`(define test-debug-hook-refusal #f)
        (add-hook! 'pre-command-hook
          (lambda ()
            (when (eq? this-command 'debugger-show-locals)
              (guard (e (else (set! test-debug-hook-refusal (error-object-message e))))
                (call-interactively 'debugger-abort-command))
              (unread-editor-key! "q" #t))))`);
    await ed.keys('RET');
    assert.match(ev('test-debug-hook-refusal'), /debugger-abort: use a command on the displayed backtrace/);
    assert.match(ed.E.echo, /displayed debugger pause changed/i, 'injected q has no ingress authority');
    ed.Ed.feedKey('<cmd:execute-extended-command>');
    await ed.Ed.whenIdle();
    ed.Ed.unreadKeys([...'debugger-abort-command', 'RET'], true);
    await ed.Ed.whenIdle();
    assert.match(ed.E.echo, /displayed debugger pause changed/i, 'injected completion has no ingress authority');
    assert.throws(() => ev('(debugger-eval 0 (quote (error "not run")))'), /debugger-eval: use a command/);
    await ed.keys('c');
    assert.equal((await result).value, 79);
  } finally {
    hooks.preCommand = pre;
    ed.L.set('pre-command-hook', schemePre);
    liveDev.interrupt();
    await result;
  }
});

for (const mode of ['direct', 'gen']) test(`a saved local error is not resumable but can be dismissed (${mode})`, { timeout: 2000 }, async t => {
  ed.L.S.setMode(mode); t.after(() => ed.L.S.setMode('gen'));
  await fresh();
  const error = await evaluateLive('(error "local snapshot")');
  error.debug();
  const trace = ed.E.current;
  try {
    for (const key of ['c', 's', 'r']) {
      await ed.keys(key);
      assert.match(ed.E.echo, /saved backtrace cannot be resumed/);
      assert.equal(ed.E.current, trace);
    }
  } finally { await ed.keys('q'); }
  assert.notEqual(ed.E.current, trace);
});

for (const mode of ['direct', 'gen']) test(`a saved local permits warned inspection and its value can be kept in Scheme (${mode})`, async t => {
  ed.L.S.setMode(mode); t.after(() => ed.L.S.setMode('gen'));
  await fresh();
  const vector = ev('(define test-saved-slot (vector 0)) test-saved-slot');
  let reads = 0;
  Object.defineProperty(vector, '0', { get() { ++reads; return 73; } });
  const failure = await evaluateLive(`(define (saved-slot-holder held) (list (error "saved") held))
    (saved-slot-holder test-saved-slot)`);
  failure.debug();
  const trace = ed.E.current;
  try {
    await ed.keys('c');
    assert.match(ed.E.echo, /saved backtrace cannot be resumed/);
    const row = /^ *\d+: +\(saved-slot-holder\b/m.exec(trace.text); assert.ok(row);
    trace.pt = row.index;
    await ed.keys('v'); await ed.type('held\n');
    const view = ed.E.current;
    assert.equal(view.mode, 'inspector-mode');
    view.pt = view.text.indexOf('  0:');
    await ed.keys('RET');
    assert.match(view.text, /x: .*user code/);
    assert.equal(reads, 0);
    view.pt = view.text.indexOf('x:');
    await ed.keys('x');
    assert.equal(reads, 1);
    assert.equal(ev('(inspector-object)'), 73);
    ev('(inspect (inspector-object))');
  } finally {
    ed.Ed.setWindowBuffer(trace);
    await ed.keys('q');
  }
  assert.equal(ev('(inspector-object)'), 73, 'the explicitly retrieved value is not a debugger action');
});

for (const mode of ['direct', 'gen']) test(`killing a saved local backtrace releases its displayed snapshot (${mode})`, { timeout: 2000 }, async t => {
  ed.L.S.setMode(mode); t.after(() => ed.L.S.setMode('gen'));
  await fresh();
  const error = await evaluateLive('(let ((captured 17)) (error "saved for close"))');
  error.debug();
  const trace = ed.E.current;
  assert.ok(ed.Ed.hooks.captureCommandInput(trace), 'the displayed snapshot can be addressed');
  ed.L.call('kill-buffer', [trace]);
  assert.equal(ed.Ed.bufferLive(trace), false);
  assert.equal(ed.Ed.hooks.captureCommandInput(trace), undefined, 'the dead buffer no longer addresses its saved snapshot');

  error.debug();
  const reopened = ed.E.current;
  assert.notEqual(reopened, trace);
  assert.match(reopened.text, /saved for close/);
  await ed.keys('q');
  assert.notEqual(ed.E.current, reopened, 'the retained error can be reopened and dismissed');
});

test('source overlays rebase their display anchor and invalidate on edits anywhere in a multiline form', async () => {
  await fresh('; header\n\n(+ 41\n   1) ; suffix\n');
  const b = ed.E.current;
  b.pt = b.text.indexOf('(+');
  ev('(eval-defun)');
  let anchor = b.text.indexOf('1)');
  assert.match(ed.Ed.hooks.lineAdornments(b).get(ed.Ed.eol(b.rope, anchor)).text, /⇒ 42/);
  ed.Ed.editText(b, 0, 0, '; inserted\n');
  anchor = b.text.indexOf('1)');
  assert.match(ed.Ed.hooks.lineAdornments(b).get(ed.Ed.eol(b.rope, anchor)).text, /⇒ 42/);
  ed.Ed.editText(b, b.text.indexOf('41'), 2, '58');
  assert.equal(ed.Ed.hooks.lineAdornments(b), undefined);
  ev('(eval-defun)');
  assert.match(ed.Ed.hooks.lineAdornments(b).get(ed.Ed.eol(b.rope, anchor)).text, /⇒ 59/);
  ed.Ed.editText(b, b.text.indexOf('; suffix'), 0, '! ');
  assert.equal(ed.Ed.hooks.lineAdornments(b), undefined, 'editing the display line also removes the result');
});

test('last-sexp and reversed region evaluation insert in their respective layouts', async () => {
  await fresh('(+ 1 2)\n(+ 7 8)\n');
  ev('(goto-char 7) (eval-print-last-sexp)');
  assert.equal(ed.text(), '(+ 1 2)\n3\n\n(+ 7 8)\n');
  const start = ed.text().indexOf('(+ 7 8)') + 1;
  ev(`(set-mark ${start}) (eval-region ${start + 7} ${start} #t)`);
  assert.equal(ed.text(), '(+ 1 2)\n3\n\n(+ 7 8)15\n');
  assert.equal(ev('(region-active-p)'), false);
});

test('a malformed source form annotates its line and leaves a debugger report', async () => {
  await fresh('; comment\n(+ 41\n');
  const b = ed.E.current;
  b.pt = b.text.indexOf('(+');
  assert.equal(ev('(eval-defun)'), false);
  assert.equal(ed.E.echo, 'Unexpected end of input');
  const result = ed.Ed.hooks.lineAdornments(b).get(ed.Ed.eol(b.rope, b.pt));
  assert.equal(result.text, '  ⇒ Unexpected end of input');
  assert.equal(result.error, true);
  ev('(scheme-debug-last-error)');
  try { assert.match(ed.text(), /^Debugger entered: Unexpected end of input/); }
  finally { await ed.keys('q'); }
});

test('a source edit during evaluation prevents late insertion without hiding the result', async () => {
  await fresh('(+ 41 1)');
  const b = ed.E.current;
  const original = liveDev.remoteEvaluate;
  let settle: ((r: Edwin) => void) | undefined;
  liveDev.remoteEvaluate = (req: Edwin) => { settle = req.onResult; return true; };
  try {
    assert.equal(ev('(eval-defun #t)'), false);
    ed.Ed.editText(b, 0, 0, '; revised\n');
    settle!({ printed: '42' });
    assert.equal(b.text, '; revised\n(+ 41 1)');
    assert.equal(ed.E.echo, '42');
    assert.equal(ed.Ed.hooks.lineAdornments(b), undefined);
  } finally { liveDev.remoteEvaluate = original; }
});

test('source sends retain the REPL result but inline source evaluation does not', async () => {
  await fresh('(+ 1 2)\n');
  const original = liveDev.remoteEvaluate, accepted: Edwin[] = [], released: string[] = [];
  liveDev.remoteEvaluate = (req: Edwin) => { accepted.push(req); return true; };
  let b: Edwin = null;
  try {
    ev('(eval-defun)');
    assert.notEqual(accepted[0].retainResult, true);
    accepted[0].onResult({ printed: '3' });
    ev('(scheme-send-form)');
    assert.equal(accepted[1].retainResult, true);
    accepted[1].onResult({ printed: '3', release: () => released.push('sent') });
    b = openRepl();
    submitRepl(b, '(/ 1 0)');
    accepted[2].onResult({ error: 'division by zero' });
    assert.equal(released.length, 0);
    submitRepl(b, '(+ 4 5)');
    assert.equal(accepted[3].retainResult, true);
    accepted[3].onResult({ printed: '9', release: () => released.push('last') });
    assert.deepEqual(released, ['sent']);
  } finally {
    liveDev.remoteEvaluate = original;
    if (b) ed.L.call('kill-buffer', [b]);
  }
  assert.deepEqual(released, ['sent', 'last']);
});

test('REPL history atomically merges against the latest storage value, not the local cache', () => {
  const key = 'edwin:scheme-repl-history', store = ed.Ed.host.storage;
  const saved = store.get(key), update = store.update;
  const writes: string[] = [];
  store.update = (k: string, fn: (current: string | null) => string) => {
    writes.push(k);
    store.set(k, fn(store.get(k)));
  };
  const b = openRepl();
  try {
    submitRepl(b, '(+ 133 19)');
    const previous = JSON.parse(store.get(key));
    store.set(key, JSON.stringify(['from another session', ...previous]));
    submitRepl(b, '(+ 733 29)');
    assert.deepEqual(writes, [key, key]);
    assert.deepEqual(JSON.parse(store.get(key)).slice(0, 3), ['(+ 733 29)', 'from another session', '(+ 133 19)']);
  } finally {
    if (update) store.update = update; else delete store.update;
    if (saved === null) store.remove(key); else store.set(key, saved);
    ed.L.call('kill-buffer', [b]);
  }
});

test('jump to definition visits a source-defined macro at its original offset', async () => {
  const source = ed.Ed.getBufferCreate('review-macro-definition.scm');
  source.text = ';; definition\n  (define-syntax review-macro (syntax-rules () ((_ x) (+ x 1))))\n';
  await evaluateLive(source.text, source);
  const caller = ed.Ed.getBufferCreate('review-macro-call.scm');
  caller.text = '(review-macro 9)\n'; caller.pt = 1;
  ed.Ed.setWindowBuffer(caller);
  await ed.L.call('scheme-find-definition-at-point');
  assert.equal(ed.E.current, source);
  assert.equal(ed.point(), source.text.indexOf('('));
});

const messagesSince = async (what: () => Promise<unknown>) => {
  const log = ed.Ed.getBuffer('*Messages*'), at = log.text.length;
  await what();
  return log.text.slice(at);
};
test('help at point names the call around point, shows its documentation and visits its definition', async () => {
  const source = ed.Ed.getBufferCreate('review-helped-definition.scm');
  source.text = ';; helped\n(define (review-helped x y) "Doc of review-helped." x)\n';
  await evaluateLive(source.text, source);
  const caller = ed.Ed.getBufferCreate('review-helped-call.scm');
  caller.text = '(review-helped 1 some-local)\n'; caller.pt = caller.text.indexOf('some-local') + 2;
  ed.Ed.deleteOtherWindows(ed.E.sel); ed.Ed.setWindowBuffer(caller);
  await ed.L.call('scheme-help-at-point');
  const help = ed.Ed.getBuffer('*Help*');
  assert.match(help.text, /^\(review-helped x y\)\n\nDoc of review-helped\.\n\n.+:2\n$/);
  assert.equal(help.mode, 'special-mode');
  assert.ok(ed.Ed.windowFor(help), '*Help* is shown');
  assert.equal(ed.E.current, source, 'the definition is visited in the selected window');
  assert.equal(ed.point(), source.text.indexOf('(define'));
  // On the opening parenthesis the call is the one that parenthesis opens.
  ed.Ed.deleteOtherWindows(ed.E.sel); ed.Ed.setWindowBuffer(caller); caller.pt = 0;
  await ed.L.call('scheme-find-definition-at-point');
  assert.equal(ed.E.current, source);
  assert.equal(ed.point(), source.text.indexOf('(define'));
});

test('help at point refuses no name, and says when a name has no source location', async () => {
  const b = ed.Ed.getBufferCreate('review-help-none.scm');
  b.text = '   \nreview-no-such-name-anywhere\n'; b.pt = 1;
  ed.Ed.deleteOtherWindows(ed.E.sel); ed.Ed.setWindowBuffer(b);
  await assert.rejects(async () => ed.L.call('scheme-help-at-point'), /No Scheme name at point/);
  b.pt = b.text.indexOf('no-such');
  assert.match(await messagesSince(() => ed.L.call('scheme-find-definition-at-point')), /No source location for review-no-such-name-anywhere/);
  assert.equal(ed.E.current, b);
  await ed.L.call('scheme-help-at-point');
  assert.equal(ed.Ed.getBuffer('*Help*').text, 'review-no-such-name-anywhere\n\nNot documented.\n');
  assert.equal(ed.E.current, b, 'help does not select *Help*');
});

test('help at point visits first: a definition shown in another window is selected there, *Help* goes beside it', async () => {
  const source = ed.Ed.getBufferCreate('review-order-definition.scm');
  source.text = '(define (review-ordered x) "Ordered." x)\n';
  await evaluateLive(source.text, source);
  const caller = ed.Ed.getBufferCreate('review-order-call.scm');
  caller.text = '(review-ordered 1)\n'; caller.pt = 3;
  ed.Ed.deleteOtherWindows(ed.E.sel); ed.Ed.setWindowBuffer(caller);
  const callerWindow = ed.E.sel, sourceWindow = ed.Ed.splitWindow(callerWindow, 'right');
  ed.Ed.setWindowBuffer(source, sourceWindow); ed.Ed.selectWindow(callerWindow);
  assert.equal(await ed.L.call('scheme-help-at-point'), false, 'the command answers #f, as before');
  assert.equal(ed.E.sel, sourceWindow, 'the window showing the definition is selected');
  assert.equal(sourceWindow.buffer, source);
  assert.ok(ed.Ed.windowFor(ed.Ed.getBuffer('*Help*')), '*Help* is shown');
  assert.equal(await ed.L.call('scheme-find-definition-at-point'), false);
  ed.Ed.deleteOtherWindows(ed.E.sel);
});

test('help at point takes an empty file, line 0 and empty text from the attached server as missing', async () => {
  const sync = ed.Ed.sync, remote = liveDev.remoteEvaluate;
  ed.Ed.sync = { ...(sync ?? {}), call: async () => ({ value: { args: '', doc: '', file: '', line: 0, col: 0 } }) };
  liveDev.remoteEvaluate = () => true;
  try {
    const b = ed.Ed.getBufferCreate('review-remote.scm');
    b.text = 'review-remote-only-name\n'; b.pt = 3;
    ed.Ed.deleteOtherWindows(ed.E.sel); ed.Ed.setWindowBuffer(b);
    assert.match(await messagesSince(() => ed.Ed.callInteractively(ed.L.intern('scheme-help-at-point'))), /No source location for review-remote-only-name/);
    assert.equal(ed.Ed.getBuffer('*Help*').text, 'review-remote-only-name\n\nNot documented.\n');
  } finally { ed.Ed.sync = sync; liveDev.remoteEvaluate = remote; }
});

test('replace-region can leave point before the text in every window, and text-property-ranges tells the parts', async () => {
  await fresh('One three');
  ev('(begin (delete-other-windows) (split-window-below) (goto-char 5) (other-window 1) (goto-char 5))');
  ev('(replace-region 5 5 "two " #t)');
  assert.equal(ed.text(), 'One two three');
  assert.equal(ev('(point)'), 5);
  ev('(other-window 1)');
  assert.equal(ev('(point)'), 5);
  ev('(begin (replace-region 5 5 "and ") (delete-other-windows))');
  assert.equal(ev('(point)'), 9);
  ev("(begin (put-text-property 1 4 'kind 'a) (put-text-property 5 8 'kind 'b))");
  assert.equal(ed.L.S.write(ev("(text-property-ranges 'kind 2 7)")), '((2 4 a) (5 7 b))');
  assert.equal(ed.L.S.write(ev("(text-property-ranges 'other 1 (point-max))")), '()');
  assert.equal(ev('(string-prefix-length "one two" "one too")'), 5);
  assert.equal(ev('(string-prefix-length "a\u{1f600}" "a\u{1f601}")'), 1, 'never half a character');
});
