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
const FILES = ['scheme', 'runtime', 'text', 'file-codec', 'fuzzy', 'undo-tree', 'editor-core', 'multiple-cursors', 'editor-prims', 'evil-core', 'pool', 'jobs', 'job-activity', 'complete', 'extras', 'project-grep', 'stack', 'ai', 'evil-ex', 'org', 'markdown', 'inline-images', 'dired', 'brain', 'palette', 'start-screen', 'agent-sessions', 'agent-transcript', 'agent-prompts', 'proc', 'vc', 'vc-diff', 'vc-git', 'vc-jj', 'compile', 'lsp-rpc', 'syntax', 'editorconfig', 'format', 'lsp', 'ot', 'sync', 'scheme-dev', 'scheme-repl', 'history-view', 'window-tabs', 'window-layouts', 'display', 'side-diff-algorithm', 'side-diff-alignment', 'side-diff', 'side-diff-vc'];

const host = globalThis.EdNativeHost.createHost();
globalThis.EdHost = host;
globalThis.SCHEME_MODE = 'gen';
/* Install these after shipped Scheme, as before user init on a live host. Their declarations
   belong in the snapshot; the buffers and parsers they create still start on demand. */
const LATE = ['multiple-cursors', 'inline-images', 'palette', 'vc-diff', 'vc-jj', 'lsp-rpc', 'syntax', 'editorconfig', 'ot', 'sync', 'history-view', 'window-tabs', 'window-layouts', 'display', 'side-diff-algorithm', 'side-diff-alignment', 'side-diff', 'side-diff-vc'];
for (const f of FILES) {
  if (globalThis.EdBootAttach || (!f.startsWith('agent-') && !LATE.includes(f))) N.load(f);
}
const Ed = globalThis.Ed, L = globalThis.L;

/* A terminal's settings, after the shipped Scheme and before the user's init.scm, which may change them:
   C-z suspends in Vim's states, as in Vim, and C-x C-z in every state, as in Emacs; a saved file ends in a
   newline, as Vim writes it. */
Ed.hooks.beforeUserInit = () => L.evalText(`(begin
  (for-each (lambda (m) (define-key m "C-z" 'suspend-frame)) (list evil-normal-state-map evil-motion-state-map evil-visual-state-map evil-insert-state-map))
  (global-set-key "C-x C-z" 'suspend-frame)
  (set! require-final-newline #t))`);
if (!globalThis.EdBootAttach) {
  N.load('babel-core');
  N.load('native/babel');
  // ai.ts is loaded above; its test-facing export object does not type individual members.
  const installAiCommands = globalThis.EdAI.installStandaloneCommands as () => void;
  installAiCommands();
  Ed.boot({ deferUserInit: true });
  for (const f of LATE) N.load(f);
}
globalThis.EdBooted = globalThis.EdBootAttach ? 'loaded' : 'booted';
globalThis.EdNativeFiles = FILES;
})();
