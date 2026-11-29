/* The first half of edwin's startup (DT1): the native host, the core, and Ed.boot with the shipped Scheme,
   but nothing of this process (no arguments, terminal, directories, storage or user init). The build runs it
   once and keeps the heap as V8's startup snapshot, so a start restores this state instead of compiling the
   core and evaluating emacs.scm and evil.scm again; main.ts does the rest. Without the snapshot (and always in
   edwinclient, whose boot is edwind's, Ed.bootServed) main.ts loads this file itself.

   EdBootAttach set: load the core without booting it. */
(function () {
'use strict';
const N = globalThis.__n;
/* The core files, in load order: host-node.cts's FILES (a test keeps the two equal). */
const FILES = ['scheme', 'runtime', 'text', 'file-codec', 'fuzzy', 'undo-tree', 'editor-core', 'multiple-cursors', 'editor-prims', 'evil-core', 'pool', 'complete', 'extras', 'stack', 'ai', 'evil-ex', 'org', 'markdown', 'inline-images', 'dired', 'brain', 'palette', 'start-screen', 'agent-sessions', 'agent-transcript', 'agent-prompts', 'ot', 'sync', 'scheme-dev', 'scheme-repl', 'history-view', 'window-tabs', 'window-layouts', 'display', 'side-diff-algorithm', 'side-diff-alignment', 'side-diff', 'side-diff-vc'];

const host = globalThis.EdNativeHost.createHost();
globalThis.EdHost = host;
globalThis.SCHEME_MODE = 'gen';
for (const f of FILES) N.load(f);
N.load('brain-status');
N.load('native/module-manager');
const Ed = globalThis.Ed, L = globalThis.L;
/* A remote edwind supplies Scheme code: don't let it initiate SSH from this machine. */
if (!N.edwind()?.[0].startsWith('ssh://')) {
  N.load('native/remote-helper');
  N.load('native/remote-files');
}

/* A terminal's settings, after the shipped Scheme and before the user's init.scm, which may change them:
   C-z suspends in Vim's states, as in Vim, and C-x C-z in every state, as in Emacs; a saved file ends in a
   newline, as Vim writes it. */
Ed.hooks.beforeUserInit = () => L.evalText(`(begin
  (for-each (lambda (m) (define-key m "C-z" 'suspend-frame)) (list evil-normal-state-map evil-motion-state-map evil-visual-state-map evil-insert-state-map))
  (global-set-key "C-x C-z" 'suspend-frame)
  (set! require-final-newline #t))`);
if (!globalThis.EdBootAttach) Ed.boot({ deferUserInit: true });
globalThis.EdBooted = globalThis.EdBootAttach ? 'loaded' : 'booted';
globalThis.EdNativeFiles = FILES;
})();
