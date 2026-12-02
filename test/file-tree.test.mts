// The public file-tree primitives, independent of any listing mode or layout.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { createHost, loadEdwin, memoryStorage, type Edwin } from './headless.mts';
import { makeDir, startEdwind, stopEdwind, transport, type EdwindChild } from './edit-client.mts';

const dir = makeDir(), root = path.join(dir.dirs.home, 'tree'), raw = 'a\nraw.txt';
let child: EdwindChild, Ed: Edwin, L: Edwin, server: Edwin;
const call = (name: string, ...args: unknown[]) => L.call(name, args);
const io = (name: string, ...args: unknown[]): Promise<Edwin> => Ed.callWithEditorIO(L.intern(name), args);
before(async () => {
  fs.mkdirSync(path.join(root, 'folder'), { recursive: true });
  fs.writeFileSync(path.join(root, raw), 'hello\n', { mode: 0o640 });
  fs.symlinkSync('folder', path.join(root, 'link'));
  child = await startEdwind(dir);
  Ed = loadEdwin(createHost({ storage: memoryStorage(), workers: false }), { mode: 'gen' });
  const image = globalThis as typeof globalThis & { L: Edwin }; // loadEdwin installs the image's globals
  L = image.L;
  await Ed.bootServed({ transport: transport(dir.cfg.socket), device: 'file-tree-test' });
  await Ed.whenIdle();
  server = call('file-backend', root);
});
after(async () => { Ed?.sync.shutdown(); if (child) await stopEdwind(child); fs.rmSync(dir.root, { recursive: true, force: true }); });

test('raw names and metadata cross the Scheme boundary without a display-mode dependency', async () => {
  const listing = await io('file-list-directory', server, root);
  const [directory, home, entries, identity, truncated, skipped, version] = listing;
  assert.equal(directory, root); assert.equal(home, dir.dirs.home);
  assert.equal((await io('file-list-directory', server, false))[0], dir.dirs.notes);
  assert.equal(truncated, false); assert.equal(skipped, 0); assert.equal(version, false);
  if (process.platform === 'linux') assert.equal(typeof identity, 'string');
  const row = entries.find((e: string[]) => e[0] === raw);
  const stat = fs.statSync(path.join(root, raw));
  assert.deepEqual(row, [raw, L.intern('file'), false, 6, stat.mode & 0o7777, Math.floor(stat.mtimeMs), false]);
  const link = entries.find((e: string[]) => e[0] === 'link');
  assert.deepEqual([link[1], link[2], link[6]], [L.intern('link'), true, 'folder']);
  assert.equal(entries.find((e: string[]) => e[0] === 'folder')[2], true);
  const b = call('get-buffer-create', 'file tree context');
  assert.equal(call('buffer-file-backend', b), false); assert.equal(call('buffer-directory', b), false);
  call('set-buffer-directory!', b, server, listing, L.evalText('(lambda (buf) #f)'));
  assert.equal(call('buffer-directory', b), root);
  assert.equal(call('buffer-file-backend', b), server);
  assert.equal(call('file-backend', root, server), server);
  assert.equal(call('buffer-file-store-label', b), ''); // no split local/server browser store on this host
  assert.notEqual(b.mode, 'dired-mode');
});

test('path and metadata helpers preserve volume roots and separate raw names from display text', () => {
  assert.equal(call('file-path-strip-slash', '//box/share///'), '//box/share/');
  assert.equal(call('file-path-parent', 'C:/dir'), 'C:/');
  assert.equal(call('file-backend-root?', server, '/'), true);
  const p = call('file-path-join', root + '/', raw);
  assert.equal(call('file-path-base', p), raw);
  assert.equal(call('file-path-abbreviate', p, dir.dirs.home), '~/tree/' + raw);
  assert.equal(call('file-path-beneath?', root + 'ish/x', root), false);
  assert.equal(call('file-path-beneath?', p, root), true);
  assert.equal(call('file-path-remote?', p), false);
  assert.equal(call('file-path-display', raw), String.raw`a\nraw.txt`);
  assert.equal(call('file-size-display', 1536), '1.5k');
  assert.equal(call('file-mtime-display', new Date(2023, 10, 4, 8, 3).getTime()), '2023-11-04 08:03');
  assert.equal(call('file-mode-permissions', 0o4754), 'rwxr-xr--');
});

test('directory-path reader starts in its base, completes on that backend and returns the raw path', async () => {
  L.set('test-path-base', root);
  L.evalText(`(define test-read-path-result #f)
    (define-command (test-read-path)
      (set! test-read-path-result
            (read-directory-path "Test path: " test-path-base (file-backend test-path-base) #f)))
    (set-command-cooperative! 'test-read-path)
    (global-set-key "<f16>" 'test-read-path)`);
  Ed.feedKey('<f16>'); await Ed.whenIdle();
  assert.ok(Ed.E.mini); assert.equal(Ed.E.minibuf.text, '~/tree/');
  assert.ok(Ed.miniCandidates().includes('folder/'));
  for (const k of ['f', 'o', 'l', 'TAB', 'RET']) { Ed.feedKey(k); await Ed.whenIdle(); }
  assert.equal(L.get('test-read-path-result'), path.join(root, 'folder') + '/');
});

test('backend operations use directory destinations and return the next deletion identity', async () => {
  const to = path.join(root, 'folder'), moved = path.join(to, 'moved');
  assert.equal(await io('file-directory?', server, path.join(root, 'link')), true);
  await io('file-copy!', server, path.join(root, raw), to);
  await io('file-rename!', server, path.join(to, raw), moved);
  assert.equal(fs.readFileSync(moved, 'utf8'), 'hello\n');
  // find-file resolves the path to edwind's canonical buffer id before opening.
  const b = await call('find-file', moved);
  assert.equal(await io('file-visit', server, moved), b);
  assert.equal(call('buffer-file-backend', b), server); assert.equal(call('buffer-directory', b), to);
  await io('file-mkdir!', server, path.join(to, 'sub', 'deep'));
  const listing = await io('file-list-directory', server, to);
  if (listing[3] === false) { // this platform has no anchored directory deletion
    await assert.rejects(io('file-remove-at!', server, to, 'unanchored', 'sub', true));
    return;
  }
  const [deleted, identity] = await io('file-remove-at!', server, to, listing[3], 'sub', false);
  assert.equal(deleted, false); assert.equal(identity, listing[3]);
  const result = await io('file-remove-at!', server, to, identity, 'sub', true);
  assert.equal(result[0], true);
  assert.equal((await io('file-remove-at!', server, to, result[1], 'moved', false))[0], true);
  assert.deepEqual(fs.readdirSync(to), []);
});

test('directory following compares backend snapshots, not the rows Scheme chooses to display', async () => {
  const old = Ed.host.files, oldChanged = Ed.hooks.filesChanged;
  const b = call('get-buffer-create', 'file tree watch');
  const changes: { path: string; type: number }[] = [];
  Ed.host.files = { cwd: root, resolve: path.resolve, truename: fs.realpathSync, stamp: () => null,
    tree: { names: fs.readdirSync, list: (p: string) => ({ names: fs.readdirSync(p), identity: null }),
      entry: (p: string) => { const s = fs.lstatSync(p); return { kind: s.isDirectory() ? 'dir' : 'file', mtime: s.mtimeMs, mode: s.mode, size: s.size }; } } };
  try {
    const local = call('file-backend', false), listing = await io('file-list-directory', local, root);
    assert.notEqual(local, server);
    const refresh = L.evalText('(begin (define file-tree-refreshed #f) (lambda (buf) (set! file-tree-refreshed buf)))');
    assert.throws(() => call('set-buffer-directory!', b, server, listing, refresh), /listing from this file backend/);
    call('set-buffer-directory!', b, local, listing, refresh);
    Ed.hooks.filesChanged = (batch: typeof changes) => changes.push(...batch);
    listing[2].length = 0;
    const added = path.join(root, 'new name'); fs.writeFileSync(added, 'new');
    call('global-auto-revert-mode', 1);
    assert.equal(call('auto-revert-buffers'), 1);
    await Ed.whenIdle();
    assert.equal(L.get('file-tree-refreshed'), b);
    call('set-buffer-directory!', b, local, await io('file-list-directory', local, root), refresh);
    assert.deepEqual(changes, [{ path: added, type: 1 }]);
  } finally {
    call('global-auto-revert-mode', 0); call('kill-buffer', b);
    Ed.host.files = old; Ed.hooks.filesChanged = oldChanged;
  }
});

test('ordinary commands, synchronous hooks and frame timers reject Dired before starting I/O', { timeout: 5000 }, async () => {
  const result = Promise.withResolvers<Edwin>();
  L.D('test-report-io-timer', 'result', '', ([value]: Edwin[]) => { result.resolve(value); return false; });
  L.set('test-io-path', root);
  L.evalText(`(define (test-catch-io thunk)
                (guard (e (else (vector (error-kind e) (error-message e)))) (thunk) 'returned))
              (define-command (test-ordinary-open) (test-catch-io (lambda () (dired test-io-path))))
              (define-command (test-ordinary-prompt) (test-catch-io (lambda () (call-interactively 'dired))))
              (define test-io-hook '())
              (define test-hook-result #f)
              (add-hook! 'test-io-hook (lambda () (set! test-hook-result (test-ordinary-open))))
              (define-command (test-outer-cooperative) (run-hooks 'test-io-hook))
              (set-command-cooperative! 'test-outer-cooperative)`);
  const rpc = Ed.sync.call;
  let requests = 0;
  Ed.sync.call = (m: { cmd: string }) => { if (m.cmd === 'fs-list') requests++; return rpc(m); };
  const refused = (value: Edwin) => {
    assert.equal(value[0], L.intern('cannot-block')); assert.match(value[1], /set-command-cooperative!/);
  };
  try {
    refused(await Ed.callInteractively(L.intern('test-ordinary-open')));
    refused(await Ed.callInteractively(L.intern('test-ordinary-prompt')));
    await Ed.callInteractively(L.intern('test-outer-cooperative'));
    refused(L.get('test-hook-result'));
    L.evalText('(run-with-timer 0 #f (lambda () (test-report-io-timer (test-ordinary-open))))');
    refused(await result.promise);
    L.evalText('(define test-started #f)');
    refused(L.evalText('(test-catch-io (lambda () (call-with-editor-io (lambda () (set! test-started #t)))))'));
    assert.equal(L.get('test-started'), false);
    assert.equal(requests, 0); assert.equal(Ed.E.mini, null);
  } finally { Ed.sync.call = rpc; }
});

test('nested Dired operations finish before the next form and the post-command hook', async () => {
  const file = 'nested-visit.txt';
  fs.writeFileSync(path.join(root, file), 'actual file\n');
  L.set('test-nested-path', root);
  L.evalText(`(define test-dired-steps #f)
              (define test-post-dir #f)
              (define-command (test-wait-open)
                (let* ((opened (dired test-nested-path))
                       (listing (current-buffer))
                       (pointed (dired-show dired-backend test-nested-path "${file}"))
                       (visited (dired-find-file))
                       (jumped (dired-jump))
                       (refreshed (dired-refresh-buffer (current-buffer)))
                       (reverted (dired-revert)))
                  (set! test-dired-steps
                        (vector opened (eq? listing pointed) (and (bufferp visited) (buffer-name visited)) jumped
                                refreshed reverted (eq? listing (current-buffer))))))
              (set-command-cooperative! 'test-wait-open)
              (define (test-observe-dir)
                (when (eq? this-command 'test-wait-open) (set! test-post-dir (buffer-directory (current-buffer)))))
              (add-hook! 'post-command-hook test-observe-dir)`);
  try {
    await Ed.runCommand(L.intern('test-wait-open'));
    const steps = L.get('test-dired-steps');
    assert.match(steps[2], /nested-visit\.txt$/);
    assert.deepEqual(steps, [false, true, steps[2], false, false, false, true]);
    assert.equal(L.get('test-post-dir'), root);
  } finally { L.evalText("(remove-hook! 'post-command-hook test-observe-dir)"); }
});

test('foreground Evil Ex evaluates the form after Dired on the finished listing', { timeout: 5000 }, async () => {
  L.set('test-ex-directory', path.join(root, 'folder'));
  await call('evil-ex-execute', '(define test-ex-result (begin (dired test-ex-directory) (buffer-directory (current-buffer))))');
  assert.equal(L.get('test-ex-result'), path.join(root, 'folder'));
});

test('a cooperative Scheme guard catches a failed directory read at the calling form', async () => {
  L.set('test-missing-directory', path.join(root, 'does-not-exist'));
  L.evalText(`(define-command (test-failed-directory)
                (guard (e (else (error-kind e))) (dired test-missing-directory) 'returned))
              (set-command-cooperative! 'test-failed-directory)`);
  assert.equal(await Ed.callInteractively(L.intern('test-failed-directory')), L.intern('user-error'));
});

test('call-with-editor-io waits for a host procedure returning a promise', async () => {
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<number>();
  L.D('test-pending-host-value', '', '', () => { started.resolve(); return finish.promise; });
  L.evalText(`(define test-wait-value #f)
              (define-command (test-wait-host)
                (set! test-wait-value (+ (call-with-editor-io test-pending-host-value) 1)))
              (set-command-cooperative! 'test-wait-host)`);
  const command = Ed.callInteractively(L.intern('test-wait-host'));
  try { await started.promise; assert.equal(L.get('test-wait-value'), false); }
  finally { finish.resolve(41); }
  await command;
  assert.equal(L.get('test-wait-value'), 42);
});
