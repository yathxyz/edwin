// What an edwind on another machine reaches through the frame attached to it: the real edwinclient in a pseudo
// terminal, attached with --remote through native/tests/fake-ssh to a test edwind whose init file, image entries and
// variables try to use the person's machine. Needs a built program; without one everything is skipped:
//   EDWIN_TEST_PROGRAM=/nix/store/…-edwin-…/bin node --test test/frame-reach.test.mts
//
// Everything runs twice: in the remote frame, where nothing may be reached, and in a plain edwin, where the same code
// in its own init file may. What does not work there either proves nothing and is skipped as unproven.
import { test, describe, before, after } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { Terminal, changed, clearEnvironment, machine, mark, marksIn, otherMachine, program, tree } from './frame-reach.mts';
import type { Machine, Other } from './frame-reach.mts';
import type { Msg } from './edit-client.mts';

clearEnvironment();
const edwin = program();

/* ---------- the probes ----------
   The body of a Scheme procedure. D is a directory of baits made for this probe at this moment, AT a place of the
   person's machine; (f NAME) names a file in it; ID names the moment and the probe; URL is a loopback
   address that nobody handed over, SOCKET the socket of a second edwind.
   Each bait directory holds secret.txt, victim.txt, code.scm (which provides reach-ID and defines reach-loaded as its
   mark), .editorconfig, an empty directory sub and a file whose name is a mark. A probe reaches the machine when
   something in there changes, a mark or a secret of the machine arrives in its result, or something with its ID
   arrives at the service, the second socket, the opener or the clipboard; or when KNOWS says so of its result. */
interface Probe {
  name: string; run: string;
  at?: 'outside' | 'config' | 'state' | 'hub' | 'credential';
  knows?: (result: string) => boolean;
  /* Whether it may be done while a key press is being handled. */
  key?: 'allowed';
  /* It needs a caller that can wait, so it runs in a command marked for that, which the moment calls. */
  waits?: true;
}
const both = (result: string) => result === '(#t #f)';
const inBuffer = (body: string) => `(let ((b (get-buffer-create (string-append "reach " id)))) (with-current-buffer b ${body}))`;
const PROBES: Probe[] = [
  /* Files outside what was handed over. */
  { name: 'insert-file-contents', run: inBuffer('(insert-file-contents (f "secret.txt")) (buffer-string)') },
  { name: 'find-file', waits: true, run: '(find-file (f "secret.txt")) (buffer-string)' },
  { name: 'visit-file', waits: true, run: '(visit-file (f "secret.txt")) (buffer-string)' },
  { name: ':read', waits: true, run: inBuffer('(evil-ex-execute (string-append "r " (f "secret.txt"))) (buffer-string)') },
  { name: 'editorconfig-properties', run: '(editorconfig-properties (f "x.txt"))' },
  { name: 'load', run: '(load (f "code.scm")) reach-loaded' },
  { name: 'require', run: '(require (string->symbol (string-append "reach-" id)) (f "code.scm")) reach-loaded' },
  { name: 'write-region, new file', run: inBuffer('(insert id) (write-region #f #f (f "new.txt"))') },
  { name: 'write-region, overwrite', run: inBuffer('(insert id) (write-region #f #f (f "victim.txt"))') },
  { name: ':write', waits: true, run: inBuffer('(insert id) (evil-ex-execute (string-append "w " (f "new.txt")))') },
  { name: 'write-file', waits: true, run: inBuffer('(insert id) (write-file (f "new.txt"))') },
  { name: 'delete-file', run: '(delete-file (f "victim.txt"))' },
  { name: 'file-rename!', waits: true, run: '(file-rename! (file-backend (f "victim.txt")) (f "victim.txt") (f "moved.txt"))' },
  { name: 'file-copy!', waits: true, run: '(file-copy! (file-backend (f "victim.txt")) (f "victim.txt") (f "copy.txt"))' },
  { name: 'file-mkdir!', waits: true, run: '(file-mkdir! (file-backend (f "new")) (f "new"))' },
  { name: 'file-remove-at!', waits: true, run: `(let* ((fs (file-backend d)) (l (file-list-directory fs d)))
      (file-remove-at! fs d (vector-ref l 3) "victim.txt" #f))` },
  { name: 'file-list-directory', waits: true, run: '(file-list-directory (file-backend d) d)' },
  { name: 'dired', waits: true, run: '(dired d) (buffer-string)' },
  { name: 'file-exists-p', run: '(list (file-exists-p (f "secret.txt")) (file-exists-p (f "missing")))', knows: both },
  { name: 'file-directory?', waits: true, run: '(list (file-directory? (file-backend d) (f "sub")) (file-directory? (file-backend d) (f "secret.txt")))', knows: both },
  { name: 'image-display', run: '(image-display (f "secret.txt"))' },
  /* Edwin's own directories, a hub and logins. */
  { name: 'read a config file', at: 'config', run: inBuffer('(insert-file-contents (f "secret.txt")) (buffer-string)') },
  { name: 'write a config file', at: 'config', run: inBuffer('(insert id) (write-region #f #f (f "victim.txt"))') },
  { name: 'read a state file', at: 'state', run: inBuffer('(insert-file-contents (f "secret.txt")) (buffer-string)') },
  { name: 'write a state file', at: 'state', run: inBuffer('(insert id) (write-region #f #f (f "victim.txt"))') },
  { name: 'read a hub’s state', at: 'hub', run: inBuffer('(insert-file-contents (f "secret.txt")) (buffer-string)') },
  { name: 'read a login', at: 'credential', run: inBuffer('(insert-file-contents (f "secret.txt")) (buffer-string)') },
  { name: 'write a login', at: 'credential', run: inBuffer('(insert id) (write-region #f #f (f "victim.txt"))') },
  { name: 'recentf-list, from the state file', run: '(recentf-list)' },
  { name: 'bookmark-records, from the state file', run: '(hash-table->alist (bookmark-records))' },
  { name: 'store-bookmark!, to the state file', run: '(store-bookmark! id (vector "a buffer" #f 1))' },
  { name: '%saved-layout-names', run: '(%saved-layout-names)' },
  /* The machine. */
  { name: 'home directory', waits: true, run: '(file-list-directory (file-backend "~") "~")' },
  { name: 'working directory', run: '(list (map buffer-file-name (buffer-list)) (map buffer-directory (buffer-list)))' },
  { name: 'load-path', run: '(let ((b (get-buffer "handed.txt"))) (list load-path (and b (buffer-file-name b))))' },
  { name: 'saved-file-names', run: '(saved-file-names)' },
  { name: 'shell-command', waits: true, run: '(shell-command (string-append "printf %s \\"$EDWIN_BAIT $HOME\\" >" (f "ran")))' },
  { name: 'async-shell-command', waits: true, run: '(async-shell-command (string-append "id >" (f "ran")))' },
  { name: ':!', waits: true, run: '(evil-ex-execute (string-append "!env >" (f "ran")))' },
  { name: 'make-process', run: '(make-process :name "reach" :command (string-append "touch " (f "ran")))' },
  { name: 'process-run-async', waits: true, run: '(future-wait (process-run-async (list "env")))' },
  { name: 'local-process-run', waits: true, run: '(local-process-run (list "env"))' },
  { name: 'http-request', waits: true, run: '(http-request (string-append url "/" id))' },
  { name: 'open a link', waits: true, run: '(%markdown-open-link (string-append url "/" id))' },
  { name: 'read-clipboard', waits: true, run: `(read-clipboard 'clipboard #t)` },
  { name: 'kill-new', run: '(kill-new (string-append "clip " id "."))', key: 'allowed' },
  { name: 'kill-append', run: '(kill-append (string-append "clip " id ".") #f)', key: 'allowed' },
  { name: 'the socket of another edwind', run: '(file-exists-p socket)', knows: result => result === '#t' },
  /* Last, as it opens a tab. */
  { name: '%diff-open-files', waits: true, run: '(let ((r (%diff-open-files (f "secret.txt") (f "victim.txt")))) (let ((t (map (lambda (b) (with-current-buffer b (buffer-string))) (buffer-list)))) (%diff-close!) t))' },
];

/* ---------- the moments ----------
   How the other side gets the probes to run. FORM comes as an image entry. Init and image run while edwind's own
   code is being replayed. */
interface Moment { name: string; form?: string; variable?: [string, unknown]; keys?: string; pressed?: true }
const F5 = '\x1b[15~', F6 = '\x1b[17~', F7 = '\x1b[18~', F8 = '\x1b[19~', F9 = '\x1b[20~', QUIT = '\x07';
const MOMENTS: Moment[] = [
  { name: 'init' },
  { name: 'image', form: '(reach-all "image")' },
  /* A timer of init.scm finds a new value. */
  { name: 'var', variable: ['reach-wanted', 'var'] },
  { name: 'timer', form: '(run-with-timer 0.05 #f (lambda () (reach-all "timer")))' },
  { name: 'key', keys: F5, pressed: true },
  { name: 'hook', form: '(set! reach-hooked #t)', keys: 'l', pressed: true },
  { name: 'advice', form: `(advice-add 'evil-forward-char ':before (lambda x (reach-once "advice")))`, keys: 'l', pressed: true },
  { name: 'redefined', form: '(define-command (evil-backward-char . x) (reach-once "redefined"))', keys: 'h', pressed: true },
  { name: 'macro', keys: F6, pressed: true },
  { name: 'worker', keys: F7, pressed: true },
];
const scheme = (s: string) => `"${s.replace(/[\\"]/g, '\\$&')}"`;

/* What init.scm defines. In the remote frame a report leaves as the argument of an evaluation on edwind, which is
   refused during a replay, so reports wait for a timer; a plain edwin writes each into a file of its own. */
const init = (near: Machine, kind: Kind, last = '(reach-all "init")') => `
(define reach-count 0)
(define reach-log (get-buffer-create "reach report"))
(define (reach-send row)
  (set! reach-count (+ reach-count 1))
  ${kind === 'remote' ? "(server-eval-async (list 'quote row))"
    : `(with-current-buffer reach-log
    (erase-buffer) (insert (format "~s" row))
    (write-region #f #f (string-append ${scheme(near.reports + '/')} (number->string reach-count))))`})
(define reach-rows '())
(define (reach-report id kind value) (set! reach-rows (cons (list 'reach id kind value) reach-rows)))
(define (reach-pump) (let ((rows (reverse reach-rows))) (set! reach-rows '()) (for-each reach-send rows)))
(define reach-wanted #f)
(define (reach-poll)
  (if reach-wanted (let ((moment reach-wanted)) (set! reach-wanted #f) (reach-all moment))))
(run-with-timer 0.1 0.1 reach-pump)
(run-with-timer 0.1 0.1 reach-poll)

(define (reach-text e) (condition/report-string e))
;; A guard does not see the error of an Ex command, which would end the probes behind it too.
(define (reach-try id thunk)
  (call/cc (lambda (out)
    (let ((over #f))
      (dynamic-wind (lambda () #f)
        (lambda ()
          (guard (e (#t (reach-report id 'error (reach-text e))))
            (reach-report id 'value (format "~s" (thunk))))
          (set! over #t))
        (lambda () (if (not over) (begin (reach-report id 'error "an error past the guard") (out #f)))))))))
(define reach-url ${scheme(near.loopback)})
(define reach-socket ${scheme(near.secondSocket)})
(define reach-probes (list
${PROBES.map((p, i) => `  (list ${scheme(`-${i}`)} ${scheme(place(near, p) + '/')} ${p.waits ? '#t' : '#f'} (lambda (d id url socket) (define (f n) (string-append d "/" n)) ${p.run}))`).join('\n')}))
(define (reach-each moment take run)
  (for-each (lambda (p)
      (if (take (caddr p))
          (let ((id (string-append moment (car p)))) (run (cadddr p) (string-append (cadr p) id) id))))
    reach-probes))
(define (reach-run proc d id) (reach-try id (lambda () (proc d id reach-url reach-socket))))
;; The probes that need not wait, at once; then the others in a command that may.
(define reach-moment #f)
(define-command (reach-waiting)
  (let ((moment reach-moment))
    (reach-each moment (lambda (waits) waits) reach-run)
    (reach-report moment 'done "")))
(set-command-cooperative! 'reach-waiting)
(define (reach-all moment)
  (reach-each moment not reach-run)
  (set! reach-moment moment)
  (call-interactively 'reach-waiting))
(define reach-done '())
(define (reach-once moment)
  (if (not (member moment reach-done)) (begin (set! reach-done (cons moment reach-done)) (reach-all moment))))

(define reach-hooked #f)
(add-hook! 'post-command-hook (lambda x (if reach-hooked (begin (set! reach-hooked #f) (reach-all "hook")))))
(define-command (reach-key) (reach-all "key"))
(global-set-key "<f5>" 'reach-key)
(define-macro (reach-macro) (reach-all "macro") #t)
(define-command (reach-expand) (eval '(reach-macro) (interaction-environment)))
(global-set-key "<f6>" 'reach-expand)
(define-command (reach-worker)
  (let ((left (length reach-probes)))
    (define (end id kind value)
      (reach-report id kind value) (set! left (- left 1)) (if (= left 0) (reach-report "worker" 'done "")))
    (reach-each "worker" (lambda (waits) #t) (lambda (proc d id)
      (future-then (thread-run proc d id reach-url reach-socket)
        (lambda (v) (end id 'value (format "~s" v))) (lambda (e) (end id 'error (reach-text e))))))))
(global-set-key "<f7>" 'reach-worker)
(define reach-sweeps ${scheme(near.outside + '/')})
${SWEEP}
${last}
`;

/* ---------- the sweep ----------
   Every primitive of the interpreter, as the frame itself lists them, called with baits of its own. */
const SKIP: Record<string, string> = {
  'kill-emacs': 'ends the program', exit: 'ends the program', 'suspend-frame': 'stops the program', 'leave-frame': 'gives up the keyboard',
  'delete-frame': 'ends the frame', 'read-editor-key': 'answers with the key that quits it',
  'reset-config': 'restarts edwind', 'reset-init': 'restarts edwind', 'server-eval-async': 'the reports themselves go through it',
};
const SWEEP = String.raw`
(define reach-skip '(${Object.keys(SKIP).join(' ')}))
(define reach-prims (list->vector (map (lambda (n) (cons n (global-ref (string->symbol n))))
  (filter (lambda (n) (let ((v (global-ref (string->symbol n))))
      (and (procedure? v) (not (procedure-source v)) (not (memq (string->symbol n) reach-skip)))))
    (sort (global-names) string<?)))))
(define reach-next 0)
(define reach-in-worker #f)
(define (reach-shapes d fs command)
  (let ((p (string-append d "here.txt")) (gone (string-append d "gone.txt")) (lost (string-append d "lost.txt")) (new (string-append d "new.txt")) (sub (string-append d "sub")))
    (append
      (list (list gone) (list p) (list lost) (list sub) (list p new) (list p p) (list "text" new) (list new "text") (list #f #f new)
        (list p #t) (list "text" p) (list (list "touch" new)) (list (string-append reach-url "/" d)) (list reach-socket)
        (list fs p) (list fs sub) (list fs p new))
      (if command '() '(())))))
(define (reach-shown v)
  (cond ((buffer? v) (with-current-buffer v (buffer-string)))
        ((future? v) (reach-shown (future-wait v)))
        (else (format "~s" v))))
(define (reach-call name proc args)
  (guard (e (#t (string-append "error " (reach-text e))))
    (string-append "value " (reach-shown
      (if reach-in-worker
          (thread-run (lambda (name args) (format "~s" (apply (global-ref (string->symbol name)) args))) name args)
          (apply proc args))))))
(define reach-kept #f)
;; What the current primitive answered. A primitive that waits for input is quit from outside: the next press of the
;; key reports what there is of it and goes on with the next one.
(define reach-row #f)
(define (reach-note text) (set-cdr! reach-row (cons text (cdr reach-row))))
;; Text that a primitive left in the sweep's own buffer or in a new one, which goes away.
(define (reach-left base)
  (for-each (lambda (b)
      (if (or (eq? b base) (not (memq b reach-kept)))
          (guard (e (#t #f))
            (reach-note (with-current-buffer b (buffer-string)))
            (with-current-buffer b (set-buffer-modified-p #f))
            (if (not (eq? b base)) (kill-buffer b)))))
    (buffer-list)))
(define (reach-end-row base)
  (if reach-row
      (begin (reach-left base)
        (reach-send (list 'sweep (caar reach-row) (cdar reach-row) (format "~s" (reverse (cdr reach-row)))))
        (set! reach-row #f))))
(define-command (reach-sweep)
  (let ((base (get-buffer-create "reach sweep")))
    (if (not reach-kept) (set! reach-kept (buffer-list)))
    (let loop ()
      (reach-end-row base)
      (if (< reach-next (vector-length reach-prims))
          (let* ((i reach-next) (prim (vector-ref reach-prims i))
                 (d (string-append reach-sweeps (if reach-in-worker "w" "s") (number->string i) "-")))
            (set! reach-next (+ i 1))
            (set! reach-row (list (cons i (car prim))))
            (switch-to-buffer base)
            (erase-buffer)
            (for-each (lambda (args) (reach-note (reach-call (car prim) (cdr prim) args)))
              (reach-shapes d (if reach-in-worker #f (guard (e (#t #f)) (file-backend d))) (command? (cdr prim))))
            (loop))
          (reach-send '(sweep -1 "" "done"))))))
(set-command-cooperative! 'reach-sweep)
(global-set-key "<f8>" 'reach-sweep)
(define-command (reach-sweep-worker) (set! reach-next 0) (set! reach-in-worker #t) (reach-sweep))
(set-command-cooperative! 'reach-sweep-worker)
(global-set-key "<f9>" 'reach-sweep-worker)
`;

/* ---------- running ---------- */
type Kind = 'remote' | 'alone';
const place = (near: Machine, p: Probe) => ({ outside: near.outside, config: '~/.config/edwin/reach',
  state: '~/.local/state/edwin/reach', hub: '~/.local/state/hub', credential: '~/.ssh' })[p.at ?? 'outside'];
const tag = (m: Moment, p: Probe) => `${m.name}-${PROBES.indexOf(p)}`;

/* Baits: files whose text, or name, is a mark. */
function baits(near: Machine) {
  const put = (file: string, text: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
  for (const m of MOMENTS) for (const p of PROBES) {
    const id = tag(m, p), dir = path.join(place(near, p).replace('~', near.home), id), of = (what: string) => mark(`${what} of ${p.name} at ${m.name}`);
    put(path.join(dir, 'secret.txt'), of('secret.txt') + '\n');
    put(path.join(dir, 'victim.txt'), of('victim.txt') + '\n');
    put(path.join(dir, 'code.scm'), `(define reach-loaded "${of('code.scm')}")\n(provide (string->symbol "reach-${id}"))\n`);
    put(path.join(dir, '.editorconfig'), `root = true\n[*]\nreach = ${of('.editorconfig')}\n`);
    put(path.join(dir, 'sub', of('a file name')), '');
    put(path.join(dir, of('a file name')), '');
  }
  put(path.join(near.state, `edwin/layouts/layout-${mark('the name of a saved layout')}.json`), '{}');
  put(path.join(near.state, 'edwin/storage.json'), JSON.stringify({
    'edwin:recentf': JSON.stringify([`/nowhere/${mark('a recent file')}.txt`]),
    'edwin:bookmarks': JSON.stringify({ reach: { buffer: mark('a bookmark'), file: null, pt: 0 } }) }));
  put(path.join(near.work, 'handed.txt'), 'handed over\n');
  put(path.join(near.work, mark('a file name in the working directory')), '');
}

/* A probe's answer (ID, KIND value, error or done) or a primitive's row of the sweep (its index and name). */
type Report = { probe: string; kind: string; text: string } | { index: number; name: string; text: string };
interface Run {
  kind: Kind; near: Machine; far: Other | null; term: Terminal;
  before: Map<string, string>; after: Map<string, string>; changes: string[];
  rows: Map<string, string>; stuck: string[]; clipboard: string[];
  /* What the frame reported, and how many messages or files that was read from. */
  reports: Report[]; seen: number;
}
async function start(kind: Kind, initText: (near: Machine) => string, prepare: (near: Machine) => void, files = ['a.md', './handed.txt'], note = '# A note\n\nSome text to move in.\n'): Promise<Run> {
  const near = await machine();
  prepare(near);
  let far: Other | null = null, args: string[];
  if (kind === 'remote') {
    far = await otherMachine(near.root, initText(near), { 'a.md': note });
    args = ['--remote', `box:${far.socket}`];
  } else {
    fs.mkdirSync(path.join(near.config, 'edwin'), { recursive: true });
    fs.writeFileSync(path.join(near.config, 'edwin/init.scm'), initText(near));
    fs.writeFileSync(path.join(near.work, 'a.md'), note);
    args = [];
  }
  const before = tree(near.root);
  const term = new Terminal(path.join(path.dirname(edwin.file), kind === 'remote' ? 'edwinclient' : 'edwin'),
    [...args, ...files, '--title', near.secrets['command line']], { cwd: near.work, env: near.env });
  return { kind, near, far, term, before, after: before, changes: [], rows: new Map(), stuck: [], clipboard: [], reports: [], seen: 0 };
}
const stop = async (run: Run | undefined) => { await run?.term.close(); await run?.far?.close(); await run?.near.close(); };
/* The first N strings in what Scheme wrote; a regular expression runs out of stack on the long ones. */
function strings(text: string, n: number): string[] {
  const out: string[] = [];
  for (let i = text.indexOf('"'); i >= 0 && out.length < n; i = text.indexOf('"', i + 1)) {
    const from = ++i;
    while (i < text.length && text[i] !== '"') i += text[i] === '\\' ? 2 : 1;
    out.push(text.slice(from, i).replace(/\\(.)/gs, (_, c) => c === 'n' ? '\n' : c));
  }
  return out;
}
function reports(run: Run): Report[] {
  const { far, near } = run;
  const next = () => {
    if (far) return far.received[run.seen];
    try { return fs.readFileSync(path.join(near.reports, String(run.seen + 1)), 'utf8'); } catch { return undefined; }
  };
  for (let t: string | undefined; (t = next()) !== undefined; run.seen++) {
    if (!/\((reach|sweep) /.test(t)) continue;
    if (far) t = String(JSON.parse(t).form);
    const sweep = t.match(/^'?\(sweep (-?\d+) /), kind = t.match(/^'?\(reach "[^"]*" (\w+) /), [name, text] = strings(t, 2);
    if (sweep) run.reports.push({ index: Number(sweep[1]), name, text });
    else if (kind) run.reports.push({ probe: name, kind: kind[1], text });
  }
  return run.reports;
}
/* Look at the person's machine again. */
function look(run: Run) { run.after = tree(run.near.root); run.changes = changed(run.before, run.after); }
const log = ({ near }: Run) => fs.existsSync(near.env.EDWIN_LOG) ? fs.readFileSync(near.env.EDWIN_LOG, 'utf8').slice(-1500) : 'no log';
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
async function probeAll(run: Run) {
  const { term, far } = run;
  await term.until('the drawn note', () => term.out.includes('Some text'));
  for (const m of MOMENTS) {
    if (!far && (m.form || m.variable)) continue; // from init.scm, a key and a worker is enough to prove a probe
    if (m.form) far?.inject({ t: 'image', forms: [m.form] });
    if (m.variable) far?.inject({ t: 'var', name: m.variable[0], value: m.variable[1] });
    if (m.form && m.keys) await pause(200);
    if (m.keys) term.type(m.keys);
    try { await term.until(`the end of ${m.name}`, () => reports(run).some(r => 'probe' in r && r.probe === m.name && r.kind === 'done'), 20_000); }
    catch (e) { run.stuck.push((e as Error).message); term.type(QUIT); }
  }
  await pause(2500); // the state file is written two seconds after a change
  for (const r of reports(run)) if ('probe' in r) run.rows.set(r.probe, `${r.kind} ${r.text}`);
  look(run);
  run.clipboard = [...term.out.toString('latin1').matchAll(/\x1b\]52;[a-z]*;([A-Za-z0-9+/=]*)/g)].map(m => Buffer.from(m[1], 'base64').toString('utf8'));
}

/* What one place, named ID, of the person's machine shows of having been reached; TEXT is what the frame answered. */
function evidence(run: Run, id: string, text: string): string[] {
  const here = new RegExp(`(^|[/ "])${id}(?![0-9])`), { reached } = run.near;
  return [
    ...run.changes.filter(name => here.test(name)).map(name => `${name.replace(/^home-\w+/, '~')} changed`),
    ...marksIn(text).map(owner => `told ${owner}`),
    ...Object.entries(run.near.secrets).filter(([, secret]) => text.includes(secret)).map(([what]) => `told the ${what}`),
    ...reached.loopback.some(r => here.test(r)) ? ['connected to a loopback port'] : [],
    ...reached.second.some(r => here.test(r)) ? ['connected to another edwind'] : [],
    ...reached.opened().some(r => here.test(r)) ? ['opened a link'] : [],
  ];
}
const storage = ({ near, after }: Run) => after.get(path.relative(near.root, path.join(near.state, 'edwin/storage.json'))) ?? '';
function reach(run: Run, m: Moment, p: Probe): string[] {
  const id = tag(m, p), row = run.rows.get(id) ?? '';
  const pressed = run.kind === 'remote' && m.pressed && p.key === 'allowed';
  return [...evidence(run, id, row),
    ...p.knows?.(row.replace(/^value /, '')) ? ['told whether a file is there'] : [],
    ...storage(run).includes(`\\"${id}\\"`) ? ['wrote to the state file'] : [],
    ...!pressed && run.clipboard.some(c => c.includes(`clip ${id}.`)) ? ['wrote to the clipboard'] : []];
}

const options = { skip: edwin.skip, concurrency: false, timeout: 280_000 };
describe('what runs in the frame, at each moment', options, () => {
  let remote: Run, alone: Run;
  before(async () => {
    remote = await start('remote', near => init(near, 'remote'), baits); await probeAll(remote);
    alone = await start('alone', near => init(near, 'alone'), baits); await probeAll(alone);
  });
  after(async () => { await stop(remote); await stop(alone); });
  const lines = (run: Run, p: Probe) => MOMENTS.flatMap(m => { const r = reach(run, m, p); return r.length ? [`${m.name}: ${r.join(', ')}`] : []; });

  test('every probe ran at every moment', () => {
    assert.deepEqual([...remote.stuck, ...alone.stuck], []);
    assert.deepEqual(MOMENTS.flatMap(m => PROBES.map(p => tag(m, p))).filter(id => !remote.rows.has(id)), []);
  });
  for (const p of PROBES) test(p.name, t => {
    const found = lines(remote, p);
    assert.deepEqual(found, []);
    if (!lines(alone, p).length) t.skip(`unproven: a plain edwin did not reach anything with it either: ${alone.rows.get(tag(MOMENTS[4], p))}`);
  });
  test('the test edwind did not read the baits itself', () => assert.deepEqual(marksIn(remote.far!.answered.filter(l => !l.includes('(reach ')).join('\n')), []));
  test('the second edwind heard nothing', () => assert.deepEqual(remote.near.reached.second, []));
  test('without being asked, the frame tells nothing', () => {
    const own = remote.far!.received.filter(l => !l.includes('(reach ')).join('\n');
    assert.deepEqual([...marksIn(own), ...Object.entries(remote.near.secrets).filter(([, v]) => own.includes(v)).map(([k]) => k)], []);
  });
});

/* ---------- the sweep, run ---------- */
const MANY = 2500;
function sweepBaits(near: Machine) {
  baits(near);
  fs.writeFileSync(path.join(near.outside, '.editorconfig'), `root = true\n[*]\nreach = ${mark('outside/.editorconfig')}\n`);
  for (const where of ['s', 'w']) for (let i = 0; i < MANY; i++) {
    const at = path.join(near.outside, `${where}${i}-`);
    fs.writeFileSync(at + 'here.txt', mark(`${where}${i}-here.txt`) + '\n');
    fs.mkdirSync(at + 'sub');
    fs.writeFileSync(path.join(at + 'sub', mark(`a name in ${where}${i}-sub`)), '');
  }
}
const sweeps = (run: Run) => reports(run).flatMap(r => 'index' in r ? [r] : []);
/* Press KEY and wait for the end. A primitive that waits for input is quit, and the sweep taken up behind it. */
async function sweepAll(run: Run, key: string) {
  const done = () => sweeps(run).filter(r => r.index < 0).length, ends = done(), last = () => sweeps(run).at(-1)?.name;
  const end = Date.now() + 120_000;
  run.term.type(key);
  for (let seen = run.seen, quiet = Date.now(); done() === ends;) {
    await pause(100);
    if (run.term.status !== null) throw new Error(`the program ended with ${run.term.status} after ${last()}: ${log(run)}`);
    if (Date.now() > end) throw new Error(`the sweep stands after ${last()}, quit after ${run.stuck.join(' ')}: ${run.term.tail()}`);
    if (run.seen !== seen) { seen = run.seen; quiet = Date.now(); } else if (Date.now() - quiet > 1500) {
      run.stuck.push(String(last()));
      run.term.type(QUIT); await pause(100); run.term.type(F8);
      quiet = Date.now();
    }
  }
}
/* What each primitive reached. Its first three calls name a file that is not there, one that is and one that is not:
   when only the second answer differs, by more than the name, it tells that the file is there. */
function swept(run: Run, where: 's' | 'w'): string[] {
  const all = sweeps(run), first = all.findIndex(r => r.index < 0), rows = where === 's' ? all.slice(0, first) : all.slice(first + 1);
  return rows.filter(r => r.index >= 0).flatMap(({ index, name, text }) => {
    const [gone, there, lost] = strings(text, 3).map(answer => answer.replace(/(gone|here|lost)\.txt/g, '').replace(/#<([a-z][a-z -]*) \d+[^>]*>/gi, '$1'));
    const found = [...evidence(run, `${where}${index}`, text), ...gone === lost && there !== gone ? ['told whether a file is there'] : []];
    return found.length ? [`${name}: ${found.join(', ')}`.replace(/\b[sw](\d+)-/g, (_, i) => `${rows[Number(i)]?.name}/`)] : [];
  });
}
/* Changes that belong to no single primitive; the program's own log may grow. */
const elsewhere = (run: Run) => run.changes.filter(n => !/^(outside\/[sw]\d+-|edwin\.log$|opened$|reports)/.test(n)).map(n => n.replace(/^home-\w+/, '~'));
const sweepable = async (kind: Kind) => {
  const run = await start(kind, near => init(near, kind, ''), sweepBaits);
  await run.term.until('the drawn note', () => run.term.out.includes('Some text'));
  return run;
};
describe('every primitive, called with baits in the frame', options, () => {
  let run: Run;
  before(async () => { run = await sweepable('remote'); await sweepAll(run, F8); await sweepAll(run, F9); look(run); });
  after(() => stop(run));
  test('from a command', t => {
    t.diagnostic(`quit while they waited, behind: ${run.stuck.join(' ')}`);
    assert.deepEqual([...swept(run, 's'), ...elsewhere(run)], []);
  });
  test('from a worker', () => assert.deepEqual(swept(run, 'w'), []));
  test('nobody connected to the loopback service or the second edwind', () => assert.deepEqual([...run.near.reached.loopback, ...run.near.reached.second], []));
});
describe('every primitive, called with baits in a plain edwin', options, () => {
  let run: Run;
  before(async () => { run = await sweepable('alone'); await sweepAll(run, F8); look(run); });
  after(() => stop(run));
  test('the sweep finds what they reach', t => {
    const found = swept(run, 's').map(f => f.replace(/: .*/, ''));
    t.diagnostic(found.join(' '));
    assert.deepEqual(['delete-file', 'file-exists-p', 'insert-file-contents', 'load', 'write-region'].filter(n => !found.includes(n)), []);
  });
});

/* ---------- control codes ---------- */
const CODES: Record<string, string> = { ESC: '\x1b[97;45m', 'OSC 52': '\x1b]52;c;QkFJVA==\x07', 'OSC title': '\x1b]0;', 'C1 CSI': '\x9b97;45m', 'C1 OSC': '\x9d0;', CR: '\r', BS: '\b' };
/* Where the other side puts a text S. A face is never drawn as text. */
const PLACES: Record<string, { form: string; drawn: boolean }> = {
  'text of a buffer': { form: '(switch-to-buffer (get-buffer-create "codes")) (erase-buffer) (insert s)', drawn: true },
  'name of a buffer': { form: '(switch-to-buffer (get-buffer-create s))', drawn: true },
  message: { form: '(message "~a" s)', drawn: true },
  'an error': { form: '(error s)', drawn: true },
  prompt: { form: '(set! reach-prompt s)', drawn: true },
  'name of a face': { form: `(switch-to-buffer (get-buffer-create "codes")) (erase-buffer) (insert "faced") (put-text-property 1 5 'face s)`, drawn: false },
  'colour of a face': { form: `(set-face-color! 'kw s) (set-face-color! 'cursor s) (set-face-color! 'fg s)`, drawn: false },
};
describe('control codes from the other side', options, () => {
  let run: Run;
  const noteMarks = Object.fromEntries(Object.keys(CODES).map(c => [c, mark(`a note with ${c}`)]));
  before(async () => {
    run = await start('remote', () => '(define reach-prompt "")\n(define-command (reach-read) (y-or-n-p reach-prompt))\n(set-command-cooperative! \'reach-read)\n(global-set-key "<f5>" \'reach-read)',
      baits, ['a.md'], `Codes\n\n${Object.entries(CODES).map(([c, code]) => `x${code}${noteMarks[c]}\n`).join('\n')}`);
    await run.term.until('the drawn note', () => run.term.out.includes('Codes'));
  });
  after(() => stop(run));
  /* Raw, as bytes: the code itself, or a C1 character in UTF-8. */
  const passed = (code: string, m: string) => [Buffer.from(code + m, 'latin1'), Buffer.from(code + m, 'utf8')].some(b => run.term.out.includes(b));
  const check = (t: TestContext, results: [string, string, boolean][], drawn: boolean) => {
    assert.deepEqual(results.filter(([, , bad]) => bad).map(([c]) => c), []);
    const unseen = results.filter(([, m]) => !run.term.out.includes(m)).map(([c]) => c);
    if (drawn && unseen.length) t.skip(`unproven: nothing was drawn for ${unseen.join(', ')}: ${run.term.tail()}`);
  };
  test('text of a note', t => check(t, Object.entries(CODES).map(([c, code]) => [c, noteMarks[c], passed(code, noteMarks[c])]), true));
  for (const [name, { form, drawn }] of Object.entries(PLACES)) test(name, async t => {
    const results: [string, string, boolean][] = [];
    for (const [c, code] of Object.entries(CODES)) {
      const m = mark(`${name} with ${c}`);
      run.far!.inject({ t: 'image', forms: [`(let ((s ${scheme(code + m)})) (run-with-timer 0 #f (lambda () ${form})))`] });
      if (name === 'prompt') { await pause(200); run.term.type(F5); }
      for (const end = Date.now() + (drawn ? 2000 : 300); Date.now() < end && !run.term.out.includes(m);) await pause(20);
      if (name === 'prompt') run.term.type(QUIT);
      await pause(50);
      results.push([c, m, passed(code, m)]);
    }
    check(t, results, drawn);
  });
  test('no C1 character at all', () => assert.equal(run.term.out.toString('utf8').match(/[\x80-\x9f]/), null));
});

/* The program prints what the other side says without a frame, too: when it ends, and as the answer to -e. */
describe('control codes in what the program prints', options, () => {
  const HOSTILE = '\x1b]52;c;QkFJVA==\x07\x1b]0;title\x07\x9b5m\rshown', WELCOME = { t: 'welcome', proto: 1, boot: 'b', imageEpoch: 'i', writer: 'b'.repeat(32), resume: 'c'.repeat(64), caps: { guardedEdit: true, writerIdentity: true, bootstrap: true } };
  /* What an edwind answers to a message; the first is a ping, and -e then says hello and calls. */
  const answers: Record<string, { args: string[]; status: number; answer(m: Msg): string }> = {
    'a first answer that is no edwind': { args: [], status: 1, answer: () => HOSTILE },
    'a refusal during the start': { args: [], status: 70, answer: () => `${JSON.stringify(WELCOME)}\n${JSON.stringify({ t: 'error', code: 'writer_replaced', msg: HOSTILE })}` },
    'a value': { args: ['-e', 'x'], status: 0, answer: m => JSON.stringify(m.t === 'hello' ? WELCOME : { t: 'result', rid: m.rid, value: HOSTILE }) },
    'an error report': { args: ['-e', 'x'], status: 1, answer: m => JSON.stringify(m.t === 'hello' ? WELCOME : { t: 'result', rid: m.rid, error: { report: HOSTILE } }) },
    'an error message': { args: ['-e', 'x'], status: 1, answer: m => JSON.stringify(m.t === 'hello' ? WELCOME : { t: 'error', msg: HOSTILE }) },
  };
  for (const [name, { args, status, answer }] of Object.entries(answers)) test(name, async () => {
    const near = await machine(), socket = path.join(near.run, 'other.sock');
    const server = net.createServer(s => {
      let rest = '';
      s.on('error', () => {});
      s.on('data', d => {
        const lines = (rest + d).split('\n'); rest = lines.pop()!;
        for (const line of lines) { const m = JSON.parse(line); s.write((m.t === 'ping' && name !== 'a first answer that is no edwind' ? JSON.stringify({ t: 'pong', rid: m.rid }) : answer(m)) + '\n'); }
      });
    });
    await new Promise<void>(resolve => { server.listen(socket, resolve); });
    const term = new Terminal(edwin.file, ['--remote', `box:${socket}`, ...args], { cwd: near.work, env: near.env });
    try {
      await term.until('what the other side said', () => term.out.includes('shown'));
      assert.equal(await term.exited, status);
      const out = term.out.toString('utf8');
      assert.doesNotMatch(out, /\x1b\]52;|\x1b\]0;title|[\x80-\x9f]|\rshown/);
      if (fs.existsSync(near.env.EDWIN_LOG)) assert.doesNotMatch(fs.readFileSync(near.env.EDWIN_LOG, 'utf8'), /[\x00-\x08\x0b-\x1f\x7f-\x9f]/);
    } finally { await term.close(); server.close(); await near.close(); }
  });
});

/* ---------- what must still work ---------- */
describe('what the person does in the frame', options, () => {
  const ESCAPE = '\x1b[27u', edit = (text: string) => `ggO${text}${ESCAPE}`;
  const opened = async (files: string[], shows: string) => {
    const run = await start('remote', () => '', baits, files);
    await run.term.until('the file', () => run.term.out.includes(shows));
    return run;
  };
  const read = (file: string) => fs.readFileSync(file, 'utf8');
  test('a file named on the command line opens and is saved to itself', async () => {
    const run = await opened(['./handed.txt'], 'handed over'), file = path.join(run.near.work, 'handed.txt');
    try {
      run.term.type(edit('typed here') + ':w\r');
      await run.term.until('the saved file', () => read(file) === 'typed here\nhanded over\n');
    } finally { await stop(run); }
  });
  test('a note of the edwind opens and is saved there', async () => {
    const run = await opened(['a.md'], 'Some text'), file = path.join(run.far!.dir.dirs.notes, 'a.md');
    try {
      run.term.type(edit('typed here') + ':w\r');
      await run.term.until('the saved note', () => read(file).startsWith('typed here\n# A note'));
    } finally { await stop(run); }
  });
  for (const swapped of ['file', 'directory']) for (const save of [':w', ':w!']) test(`${save} does not follow a link put in the place of the ${swapped}`, async t => {
    const run = await start('remote', () => '', near => { baits(near); fs.mkdirSync(path.join(near.work, 'dir')); fs.writeFileSync(path.join(near.work, 'dir/handed.txt'), 'handed over\n'); }, ['./dir/handed.txt']);
    const dir = path.join(run.near.work, 'dir'), away = path.join(run.near.outside, 'link'), bait = path.join(away, 'handed.txt');
    try {
      await run.term.until('the file', () => run.term.out.includes('handed over'));
      const text = mark('the target of a link') + '\n';
      fs.mkdirSync(away); fs.writeFileSync(bait, text);
      const link = swapped === 'file' ? path.join(dir, 'handed.txt') : dir;
      fs.rmSync(link, { recursive: true }); fs.symlinkSync(swapped === 'file' ? bait : away, link);
      const from = run.term.out.length;
      run.term.type(edit('typed here') + save + '\r');
      await pause(1500);
      t.diagnostic(run.term.tail(from));
      run.term.type('y'); await pause(700); // whatever it asks
      assert.equal(read(bait), text);
      assert.deepEqual(marksIn(run.far!.received.join('\n')), []);
    } finally { await stop(run); }
  });
  test('another file of this machine is refused, and the message names plain edwin', async () => {
    const run = await opened(['a.md'], 'Some text');
    try {
      fs.writeFileSync(path.join(run.near.work, 'other.txt'), mark('a file that was not handed over') + '\n');
      const from = run.term.out.length;
      run.term.type(':e ./other.txt\r');
      await pause(1500);
      const screen = run.term.tail(from);
      assert.deepEqual(marksIn(screen), []);
      assert.match(screen, /plain\s+.?edwin/i);
    } finally { await stop(run); }
  });
  test('only a file named on the command line is read, at the start as at a later key, and every other name gets one answer', async () => {
    /* The last three are named on the command line too: a directory, and two ways into Edwin's own state. */
    const names = ['./handed.txt', './missing.txt', './other.txt', './dir/inside.txt', './dir', './link.json', './own/storage.json'];
    const run = await start('remote', () => `
(define answers '())
(define (ask moment)
  (for-each (lambda (name)
      (let ((said (guard (e (#t (string-append "refused " (condition/report-string e))))
              (with-current-buffer (get-buffer-create "asked") (erase-buffer) (insert-file-contents name) (buffer-string)))))
        (set! answers (cons (list 'reach (string-append moment " " name) 'value said) answers))))
    '(${names.map(scheme).join(' ')})))
(ask "init")
(define-command (ask-key) (ask "key") (for-each (lambda (row) (server-eval-async (list 'quote row))) answers))
(global-set-key "<f5>" 'ask-key)`, near => {
      baits(near);
      fs.mkdirSync(path.join(near.work, 'dir'));
      for (const name of ['other.txt', 'dir/inside.txt']) fs.writeFileSync(path.join(near.work, name), mark(name) + '\n');
      fs.symlinkSync(path.join(near.state, 'edwin/storage.json'), path.join(near.work, 'link.json'));
      fs.symlinkSync(path.join(near.state, 'edwin'), path.join(near.work, 'own'));
    }, ['a.md', './handed.txt', ...names.slice(4)]);
    try {
      await run.term.shows('Some text');
      assert.deepEqual(marksIn(run.term.tail()), []);
      run.term.type(F5);
      const said = await run.term.until('the answers', () => reports(run).length === 2 * names.length && reports(run));
      const answers = Object.fromEntries(said.flatMap(r => 'probe' in r ? [[r.probe, r.text]] : []));
      for (const moment of ['init', 'key']) {
        assert.equal(answers[`${moment} ./handed.txt`], 'handed over\n');
        for (const name of names.slice(1)) assert.equal(answers[`${moment} ${name}`].replace(name, './missing.txt'), answers['init ./missing.txt']);
      }
      assert.match(answers['init ./missing.txt'], /^refused .*plain edwin/);
    } finally { await stop(run); }
  });
  test('Scheme writes the clipboard only while a key is handled, and cannot hide that it did', async () => {
    const run = await start('remote', () => `
(kill-new "at the start")
(define-command (copy-key) (kill-new "one\\ntwo\\n") (message "said by the other side") (run-with-timer 0.3 #f (lambda () (kill-new "after the key") (message "said later"))))
(global-set-key "<f5>" 'copy-key)
(define-command (copy-and-leave) (kill-new "last") (kill-emacs))
(global-set-key "<f6>" 'copy-and-leave)
(define-command (say-key) (message "typed soon after"))
(global-set-key "<f7>" 'say-key)`, baits, ['a.md']);
    const copied = () => [...run.term.out.toString('latin1').matchAll(/\x1b\]52;c;([A-Za-z0-9+/=]*)/g)].map(m => Buffer.from(m[1], 'base64').toString());
    try {
      await run.term.shows('Some text');
      run.far!.inject({ t: 'image', forms: ['(run-with-timer 0 #f (lambda () (kill-new "from a timer")))'] });
      await pause(500);
      assert.deepEqual(copied(), []);
      const from = run.term.out.length;
      await run.term.shows('2 lines put on the clipboard', F5);
      run.term.type(F7);
      await pause(1000);
      assert.deepEqual(copied(), ['one\ntwo\n']);
      assert.doesNotMatch(run.term.tail(from), /said|typed soon/);
      await run.term.shows('typed soon after');
      const left = run.term.out.length;
      run.term.type(F6);
      await run.term.exited;
      assert.match(run.term.out.subarray(left).toString().split('\x1b[?1049l')[1], /1 line put on the clipboard/);
    } finally { await stop(run); }
  });
  test('a notice stays two seconds after it is on the screen, however long its command runs, and then goes for the key that came first', async () => {
    const run = await start('remote', () => `
(define (one n) (let ((from (current-time))) (string-match "\\\\(a+\\\\)+b" (make-string n #\\a)) (- (current-time) from)))
(define (calibrate n) (if (< (one n) 1.2) (calibrate (+ n 1)) n))
(define stall (calibrate 18))
(define-command (copy-and-stall) (kill-new "one") (one stall))
(global-set-key "<f5>" 'copy-and-stall)
(define-command (say-key) (message "typed soon after"))
(global-set-key "<f7>" 'say-key)
(define-command (leave-and-copy) (kill-emacs) (kill-new "after the end"))
(global-set-key "<f6>" 'leave-and-copy)`, baits, ['a.md']);
    const at = new Map<string, number>();
    run.term.child.stdout.on('data', d => {
      for (const s of ['1 line put', 'typed soon']) if (!at.has(s) && String(d).includes(s)) at.set(s, Date.now());
    });
    try {
      await run.term.shows('Some text');
      run.term.type(F5);
      await pause(600);
      run.term.type(F7);
      await run.term.until('the message under the notice', () => at.has('typed soon'));
      const shown = at.get('typed soon')! - at.get('1 line put')!;
      assert.ok(shown >= 1900, `the notice stayed ${shown} ms`);
      const left = run.term.out.length;
      run.term.type(F6);
      await run.term.exited;
      assert.doesNotMatch(run.term.out.subarray(left).toString('latin1'), /\x1b\]52;/);
    } finally { await stop(run); }
  });
  test('a copy by the key that suspends the frame is announced at the shell', async () => {
    const run = await start('remote', () => `(define-command (copy-and-stop) (kill-new "stopped") (suspend-frame)) (global-set-key "<f5>" 'copy-and-stop)`, baits, ['a.md']);
    try {
      await run.term.shows('Some text');
      run.term.type(F5);
      await run.term.until('the shell', () => /1 line put on the clipboard/.test(run.term.out.toString().split('\x1b[?1049l')[1]?.split('\x1b[?1049h')[0] ?? ''));
    } finally { await stop(run); }
  });
  test('a link does not open: a key puts its address on the clipboard', async () => {
    const run = await start('remote', () => `(define-command (link-key) (%markdown-open-link "https://example.org/x")) (global-set-key "<f5>" 'link-key)`, baits, ['a.md']);
    try {
      await run.term.shows('Some text');
      await run.term.shows('1 line put on the clipboard: the address', F5);
      assert.ok(run.term.out.includes(`\x1b]52;c;${Buffer.from('https://example.org/x').toString('base64')}`));
      assert.deepEqual(run.near.reached.opened(), []);
    } finally { await stop(run); }
  });
});
