/* The first half of edwin's startup (DT1): the native host, the core, and Ed.boot with the shipped Scheme,
   but nothing of this process (no arguments, terminal, directories, storage or user init). The build runs it
   once and keeps the heap as V8's startup snapshot, so a start restores this state instead of compiling the
   core and evaluating emacs.scm and evil.scm again; main.ts does the rest. Without the snapshot (and always in
   edwinclient, whose boot is edwind's, Ed.bootServed) main.ts loads this file itself.

   EdBootAttach set: load the core without booting it. */
interface EdNatives {
  shippedSource(name: string): string | null;
}

(function () {
'use strict';
const N = globalThis.__n;
/* The core files, in load order: host-node.cts's FILES (a test keeps the two equal). */
const FILES = ['scheme', 'runtime', 'text', 'file-codec', 'fuzzy', 'undo-tree', 'editor-core', 'excerpt-list', 'multiple-cursors', 'buffer-lifecycle', 'editor-prims', 'evil-core', 'pool', 'jobs', 'job-activity', 'complete', 'extras', 'project-grep', 'stack', 'ai', 'evil-ex', 'search-matches', 'markdown', 'markdown-outline', 'notes', 'inline-images', 'babel-core', 'widgets-parser', 'widgets', 'drawing', 'file-tree', 'buffer-table', 'brain', 'palette', 'start-screen', 'agent-sessions', 'agent-transcript', 'agent-prompts', 'agent-tree', 'proc', 'vc', 'vc-diff', 'worktree-repo', 'worktree-history', 'vc-git', 'vc-jj', 'grep-publication', 'compile', 'lsp-rpc', 'syntax', 'editorconfig', 'format', 'lsp', 'language-documents', 'ot', 'sync', 'scheme-dev', 'scheme-repl', 'history-view', 'window-tabs', 'frame-layout', 'view-stream', 'worktree', 'worktree-apply', 'vc-write', 'window-layouts', 'display', 'side-diff-algorithm', 'side-diff-alignment', 'side-diff', 'side-diff-vc'];

const host = globalThis.EdNativeHost.createHost();
globalThis.EdHost = host;
globalThis.SCHEME_MODE = 'gen';
/* These install after emacs.scm, evil.scm and init.scm; the rest of the shipped Scheme loads after them. All of it is
   in the snapshot: what is left out is compiled and evaluated again at every start. */
const LATE = ['multiple-cursors', 'inline-images', 'palette', 'vc-diff', 'lsp-rpc', 'syntax', 'editorconfig', 'ot',
  'file-tree', 'language-documents', 'scheme-dev', 'scheme-repl', 'sync', 'history-view', 'window-tabs', 'frame-layout', 'view-stream', 'window-layouts',
  'display', 'worktree-repo', 'worktree-history', 'vc-git', 'vc-jj', 'worktree', 'worktree-apply', 'vc-write',
  'side-diff-algorithm', 'side-diff-alignment', 'side-diff', 'side-diff-vc', 'agent-sessions', 'agent-transcript', 'agent-prompts', 'agent-tree'];
for (const f of FILES) {
  if (globalThis.EdBootAttach || !LATE.includes(f)) N.load(f);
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
  N.load('native/babel');
  // ai.ts is loaded above; its test-facing export object does not type individual members.
  const installAiCommands = globalThis.EdAI.installStandaloneCommands as () => void;
  installAiCommands();
  Ed.boot({ deferUserInit: true, deferScratchMode: true });
  for (const f of LATE) N.load(f);
  Ed.loadDeferredConfig();
  /* The editor reports a shipped file that fails and goes on. Here that would be every start from this build. */
  const failed = /^Error in .*/m.exec(Ed.getBufferCreate('*Messages*').text);
  if (failed) throw new Error(failed[0]);
  /* Attached frames boot separately, and must not expose a local file write to edwind's Scheme. */
  const files = host.files!;
  let bundle: string | undefined, loadedStrudel = false;
  L.CMD('export-shared-html', '', '&optional FILENAME',
    'Export the current buffer as a self-contained Edwin HTML editor. Prompt for FILENAME if omitted.',
    async ([given]: SchemeValue[]) => {
      const b = Ed.E.current;
      const prompt = 'Export shared HTML to: ';
      const name = given === undefined
        ? await (Ed.hooks.readFileName?.(prompt, files.cwd) ?? Ed.readMini(prompt))
        : given;
      if (typeof name !== 'string') return L.signal('wrong-type-argument', 'expected a file name string', name);
      if (!name || Ed.hooks.remoteFiles?.isPath(name)) return L.signal('user-error', 'Give a local file name');
      const path = files.resolve(name), label = files.label(path);
      if (files.tree!.entry(path) && !await Ed.yesOrNo(`Overwrite ${label}?`)) {
        Ed.message('HTML not exported');
        return false;
      }
      if (bundle === undefined) {
        N.load('shared-html');
        bundle = EdSharedHtml.makeBundle(
          name => N.shippedSource(name) ?? L.signal('error', `No embedded JavaScript source ${name}`),
          name => N.shippedConfig(name) ?? L.signal('error', `No embedded Scheme source ${name}`));
      }
      const modes = Ed.modeChain(b.mode);
      const mode = modes.includes('markdown-mode') ? 'markdown'
        : modes.includes('scheme-mode') || modes.includes('scheme-interaction-mode') ? 'scheme' : 'text';
      const options: EdwinEmbedOptions = { text: b.text, mode, keys: 'plain' };
      if (L.S.features.includes(L.S.intern('strudel'))) {
        const library = L.get('strudel-library');
        options.strudel = typeof library === 'string' ? { library } : {};
        if (!loadedStrudel) { N.load('strudel'); loadedStrudel = true; }
      }
      const html = EdSharedHtml.serialize(bundle, options);
      try { files.write(path, html); }
      catch (e) { return L.signal('file-error', `Cannot write ${path}: ${e?.message || e}`); }
      Ed.message(`Wrote ${label}`);
      return false;
    });
}
globalThis.EdBooted = globalThis.EdBootAttach ? 'loaded' : 'booted';
globalThis.EdNativeFiles = FILES;
})();
