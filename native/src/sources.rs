//! Every source the binary carries: the core (src), the native layer (native/js) and the shipped Scheme.

/// JavaScript, by the name main.ts loads it with (core files bare, the native layer under native/).
pub const JS: &[(&str, &str)] = &[
    ("scheme", include_str!("../../src/scheme.js")),
    ("runtime", include_str!("../../src/runtime.js")),
    ("text", include_str!("../../src/text.js")),
    ("file-codec", include_str!("../../src/file-codec.js")),
    ("fuzzy", include_str!("../../src/fuzzy.js")),
    ("undo-tree", include_str!("../../src/undo-tree.js")),
    ("editor-core", include_str!("../../src/editor-core.js")),
    ("excerpt-list", include_str!("../../src/excerpt-list.js")),
    ("multiple-cursors", include_str!("../../src/multiple-cursors.js")),
    ("buffer-lifecycle", include_str!("../../src/buffer-lifecycle.js")),
    ("editor-prims", include_str!("../../src/editor-prims.js")),
    ("evil-core", include_str!("../../src/evil-core.js")),
    ("pool", include_str!("../../src/pool.js")),
    ("jobs", include_str!("../../src/jobs.js")),
    ("job-activity", include_str!("../../src/job-activity.js")),
    ("motion", include_str!("../../src/motion.js")),
    ("complete", include_str!("../../src/complete.js")),
    ("extras", include_str!("../../src/extras.js")),
    ("project-grep", include_str!("../../src/project-grep.js")),
    ("stack", include_str!("../../src/stack.js")),
    ("ai", include_str!("../../src/ai.js")),
    ("evil-ex", include_str!("../../src/evil-ex.js")),
    ("search-matches", include_str!("../../src/search-matches.js")),
    ("markdown", include_str!("../../src/markdown.js")),
    ("markdown-outline", include_str!("../../src/markdown-outline.js")),
    ("notes", include_str!("../../src/notes.js")),
    ("babel-core", include_str!("../../src/babel-core.js")),
    ("inline-images", include_str!("../../src/inline-images.js")),
    ("widgets-parser", include_str!("../../src/widgets-parser.js")),
    ("widgets", include_str!("../../src/widgets.js")),
    ("drawing", include_str!("../../src/drawing.js")),
    ("file-tree", include_str!("../../src/file-tree.js")),
    ("buffer-table", include_str!("../../src/buffer-table.js")),
    ("brain", include_str!("../../src/brain.js")),
    ("brain-status", include_str!("../../src/brain-status.js")),
    ("palette", include_str!("../../src/palette.js")),
    ("start-screen", include_str!("../../src/start-screen.js")),
    ("agent-sessions", include_str!("../../src/agent-sessions.js")),
    (
        "agent-transcript",
        include_str!("../../src/agent-transcript.js"),
    ),
    ("agent-prompts", include_str!("../../src/agent-prompts.js")),
    ("agent-tree", include_str!("../../src/agent-tree.js")),
    ("proc", include_str!("../../src/proc.js")),
    ("vc", include_str!("../../src/vc.js")),
    ("vc-diff", include_str!("../../src/vc-diff.js")),
    ("worktree-repo", include_str!("../../src/worktree-repo.js")),
    ("worktree-history", include_str!("../../src/worktree-history.js")),
    ("vc-git", include_str!("../../src/vc-git.js")),
    ("vc-jj", include_str!("../../src/vc-jj.js")),
    ("grep-publication", include_str!("../../src/grep-publication.js")),
    ("compile", include_str!("../../src/compile.js")),
    ("lsp-rpc", include_str!("../../src/lsp-rpc.js")),
    ("syntax", include_str!("../../src/syntax.js")),
    ("editorconfig", include_str!("../../src/editorconfig.js")),
    ("format", include_str!("../../src/format.js")),
    ("lsp", include_str!("../../src/lsp.js")),
    ("language-documents", include_str!("../../src/language-documents.js")),
    ("ot", include_str!("../../src/ot.js")),
    ("sync", include_str!("../../src/sync.js")),
    ("scheme-dev", include_str!("../../src/scheme-dev.js")),
    ("scheme-repl", include_str!("../../src/scheme-repl.js")),
    ("history-view", include_str!("../../src/history-view.js")),
    ("window-tabs", include_str!("../../src/window-tabs.js")),
    ("frame-layout", include_str!("../../src/frame-layout.js")),
    ("view-stream", include_str!("../../src/view-stream.js")),
    ("worktree", include_str!("../../src/worktree.js")),
    ("worktree-apply", include_str!("../../src/worktree-apply.js")),
    ("vc-write", include_str!("../../src/vc-write.js")),
    ("window-layouts", include_str!("../../src/window-layouts.js")),
    ("display", include_str!("../../src/display.js")),
    ("side-diff-algorithm", include_str!("../../src/side-diff-algorithm.js")),
    ("side-diff-alignment", include_str!("../../src/side-diff-alignment.js")),
    ("side-diff", include_str!("../../src/side-diff.js")),
    ("side-diff-vc", include_str!("../../src/side-diff-vc.js")),
    ("shared-html", include_str!("../../src/shared-html.js")),
    ("embed-browser", include_str!("../../src/embed-browser.js")),
    ("strudel", include_str!("../../src/strudel.js")),
    ("native/prelude", include_str!("../js/prelude.js")),
    ("native/host-native", include_str!("../js/host-native.js")),
    ("native/babel", include_str!("../js/babel.js")),
    ("native/remote-helper", include_str!("../js/remote-helper.js")),
    ("native/remote-files", include_str!("../js/remote-files.js")),
    ("native/module-manager", include_str!("../js/module-manager.js")),
    ("native/recovery", include_str!("../js/recovery.js")),
    ("native/prompt-session", include_str!("../js/prompt-session.js")),
    ("native/boot", include_str!("../js/boot.js")),
    ("native/term", include_str!("../js/term.js")),
    ("native/gui", include_str!("../js/gui.js")),
    ("native/main", include_str!("../js/main.js")),
];

pub(crate) struct AiModule {
    pub(crate) path: &'static str,
    source: &'static str,
    imports: &'static [(&'static str, usize)],
}

include!("../js/ai-modules.rs");

struct AiLink([Option<(i32, v8::Global<v8::Module>)>; AI_MODULES.len()]);

fn resolve_ai<'s>(
    context: v8::Local<'s, v8::Context>,
    specifier: v8::Local<'s, v8::String>,
    attributes: v8::Local<'s, v8::FixedArray>,
    referrer: v8::Local<'s, v8::Module>,
) -> Option<v8::Local<'s, v8::Module>> {
    // SAFETY: V8 calls this directly while instantiating the graph in this context.
    let scope = &mut unsafe { v8::CallbackScope::new(context) };
    let target = (|| {
        let AiLink(modules) = context.get_slot::<AiLink>()?;
        let id = referrer.script_id()?;
        let index = modules.iter().position(|m| m.as_ref().is_some_and(|(key, _)| *key == id))?;
        if attributes.length() != 0 || specifier.length() > AI_IMPORT_MAX_LEN {
            return None;
        }
        // The stripper only accepts ASCII module paths.
        let mut name = [0; AI_IMPORT_MAX_LEN];
        let n = specifier.write_one_byte(scope, &mut name, 0, v8::WriteOptions::NO_NULL_TERMINATION);
        let (_, target) = AI_MODULES[index].imports.iter()
            .find(|(key, _)| key.as_bytes() == &name[..n])?;
        let (_, module) = modules[*target].as_ref()?;
        Some(v8::Local::new(scope, module))
    })();
    if target.is_none() {
        let name = specifier.to_rust_string_lossy(scope);
        crate::natives::throw(scope, &format!("cannot import {name:?} in standalone AI"));
    }
    target
}

/// Link and evaluate the build-time graph in the editor's current V8 context, without a filesystem loader.
pub(crate) fn load_ai(
    scope: &mut v8::HandleScope,
    _args: v8::FunctionCallbackArguments,
    _rv: v8::ReturnValue,
) {
    let mut modules = [const { None }; AI_MODULES.len()];
    for (source, slot) in AI_MODULES.iter().zip(&mut modules) {
        let code = v8::String::new(scope, source.source).unwrap();
        let path = v8::String::new(scope, source.path).unwrap();
        let origin = v8::ScriptOrigin::new(
            scope, path.into(), 0, 0, false, 0, None, false, false, true, None,
        );
        let mut source = v8::script_compiler::Source::new(code, Some(&origin));
        let Some(module) = v8::script_compiler::compile_module(scope, &mut source) else {
            return; // V8 propagates the syntax error.
        };
        *slot = Some((module.script_id().unwrap(), v8::Global::new(scope, module)));
    }
    let context = scope.get_current_context();
    let entry = v8::Local::new(scope, &modules[0].as_ref().unwrap().1);
    context.set_slot(AiLink(modules));
    let linked = entry.instantiate_module(scope, resolve_ai);
    drop(context.remove_slot::<AiLink>());
    if linked != Some(true) {
        return; // V8 propagates the linking error.
    }
    if entry.is_graph_async() {
        crate::natives::throw(scope, "standalone AI modules cannot use top-level await");
        return;
    }
    // Synchronous module evaluation still returns a Promise. Rethrow a module error synchronously.
    if entry.evaluate(scope).is_some() && entry.get_status() == v8::ModuleStatus::Errored {
        scope.throw_exception(entry.get_exception());
    }
}

/// The shipped Scheme and release highlights, by file name (host.config).
pub const SCM: &[(&str, &str)] = &[
    ("address.scm", include_str!("../../scm/address.scm")),
    ("agent-transcript.scm", include_str!("../../scm/agent-transcript.scm")),
    ("agent-signs.scm", include_str!("../../scm/agent-signs.scm")),
    ("agent-sessions.scm", include_str!("../../scm/agent-sessions.scm")),
    ("agent-prompts.scm", include_str!("../../scm/agent-prompts.scm")),
    ("agent-tree.scm", include_str!("../../scm/agent-tree.scm")),
    ("session-model.scm", include_str!("../../scm/session-model.scm")),
    ("session-view.scm", include_str!("../../scm/session-view.scm")),
    ("session-search.scm", include_str!("../../scm/session-search.scm")),
    ("session-panes.scm", include_str!("../../scm/session-panes.scm")),
    ("session-combined.scm", include_str!("../../scm/session-combined.scm")),
    ("session-sections.scm", include_str!("../../scm/session-sections.scm")),
    ("session-timeline.scm", include_str!("../../scm/session-timeline.scm")),
    ("session-context.scm", include_str!("../../scm/session-context.scm")),
    ("prompt-window.scm", include_str!("../../scm/prompt-window.scm")),
    ("appearance.scm", include_str!("../../scm/appearance.scm")),
    ("babel.scm", include_str!("../../scm/babel.scm")),
    ("brain.scm", include_str!("../../scm/brain.scm")),
    ("calc.scm", include_str!("../../scm/calc.scm")),
    ("changes.md", include_str!("../../docs/changes.md")),
    ("debug.scm", include_str!("../../scm/debug.scm")),
    ("dired-view.scm", include_str!("../../scm/dired-view.scm")),
    ("dired.scm", include_str!("../../scm/dired.scm")),
    ("emacs.scm", include_str!("../../scm/emacs.scm")),
    ("kill-ring.scm", include_str!("../../scm/kill-ring.scm")),
    ("search.scm", include_str!("../../scm/search.scm")),
    ("ex-editing.scm", include_str!("../../scm/ex-editing.scm")),
    ("evil-ex-local.scm", include_str!("../../scm/evil-ex-local.scm")),
    ("evil-registers.scm", include_str!("../../scm/evil-registers.scm")),
    ("evil.scm", include_str!("../../scm/evil.scm")),
    ("ai-chat-settings.scm", include_str!("../../scm/ai-chat-settings.scm")),
    ("ai-chat-conversation.scm", include_str!("../../scm/ai-chat-conversation.scm")),
    ("ai-chat-screen.scm", include_str!("../../scm/ai-chat-screen.scm")),
    ("ai-chat-menu.scm", include_str!("../../scm/ai-chat-menu.scm")),
    ("ai-chat.scm", include_str!("../../scm/ai-chat.scm")),
    ("microagent.scm", include_str!("../../scm/microagent.scm")),
    ("help.scm", include_str!("../../scm/help.scm")),
    ("init.scm", include_str!("../../scm/init.scm")),
    ("lsp.scm", include_str!("../../scm/lsp.scm")),
    ("language-symbols.scm", include_str!("../../scm/language-symbols.scm")),
    ("language-eldoc.scm", include_str!("../../scm/language-eldoc.scm")),
    ("language-flymake.scm", include_str!("../../scm/language-flymake.scm")),
    ("language-format.scm", include_str!("../../scm/language-format.scm")),
    ("language-workspace.scm", include_str!("../../scm/language-workspace.scm")),
    ("compilation.scm", include_str!("../../scm/compilation.scm")),
    ("history-report.scm", include_str!("../../scm/history-report.scm")),
    ("jobs-report.scm", include_str!("../../scm/jobs-report.scm")),
    ("worktree-status.scm", include_str!("../../scm/worktree-status.scm")),
    ("worktree-jj.scm", include_str!("../../scm/worktree-jj.scm")),
    ("worktree-history.scm", include_str!("../../scm/worktree-history.scm")),
    ("vc-write.scm", include_str!("../../scm/vc-write.scm")),
    ("worktree-git.scm", include_str!("../../scm/worktree-git.scm")),
    ("writing.scm", include_str!("../../scm/writing.scm")),
    ("vc-conflict.scm", include_str!("../../scm/vc-conflict.scm")),
    ("save-place.scm", include_str!("../../scm/save-place.scm")),
    ("lispy.scm", include_str!("../../scm/lispy.scm")),
    ("markdown-edit.scm", include_str!("../../scm/markdown-edit.scm")),
    ("markdown-html.scm", include_str!("../../scm/markdown-html.scm")),
    ("markdown.scm", include_str!("../../scm/markdown.scm")),
    ("models.scm", include_str!("../../scm/models.scm")),
    ("next-error.scm", include_str!("../../scm/next-error.scm")),
    (
        "notes-syntax.scm",
        include_str!("../../scm/notes-syntax.scm"),
    ),
    ("outline-edit.scm", include_str!("../../scm/outline-edit.scm")),
    ("outline-folds.scm", include_str!("../../scm/outline-folds.scm")),
    ("outline-headings.scm", include_str!("../../scm/outline-headings.scm")),
    ("picker-position.scm", include_str!("../../scm/picker-position.scm")),
    ("picker-project.scm", include_str!("../../scm/picker-project.scm")),
    ("pickers.scm", include_str!("../../scm/pickers.scm")),
    ("process.scm", include_str!("../../scm/process.scm")),
    ("prog.scm", include_str!("../../scm/prog.scm")),
    ("snippets.scm", include_str!("../../scm/snippets.scm")),
    ("strudel.scm", include_str!("../../scm/strudel.scm")),
    ("syntax-motion.scm", include_str!("../../scm/syntax-motion.scm")),
    ("threads.scm", include_str!("../../scm/threads.scm")),
    ("window-commands.scm", include_str!("../../scm/window-commands.scm")),
    ("buffer-lifecycle.scm", include_str!("../../scm/buffer-lifecycle.scm")),
    ("lifecycle-buffers.scm", include_str!("../../scm/lifecycle-buffers.scm")),
    ("lifecycle-save.scm", include_str!("../../scm/lifecycle-save.scm")),
    ("lifecycle-revert.scm", include_str!("../../scm/lifecycle-revert.scm")),
    ("saved-layouts.scm", include_str!("../../scm/saved-layouts.scm")),
    ("notes-civil.scm", include_str!("../../scm/notes-civil.scm")),
    ("notes-date.scm", include_str!("../../scm/notes-date.scm")),
    ("notes-capture.scm", include_str!("../../scm/notes-capture.scm")),
    ("notes-id.scm", include_str!("../../scm/notes-id.scm")),
    ("brain-nodes.scm", include_str!("../../scm/brain-nodes.scm")),
    ("brain-notes.scm", include_str!("../../scm/brain-notes.scm")),
    ("brain-agenda.scm", include_str!("../../scm/brain-agenda.scm")),
    ("scheme-repl.scm", include_str!("../../scm/scheme-repl.scm")),
    ("scheme-source.scm", include_str!("../../scm/scheme-source.scm")),
    ("cursor-commands.scm", include_str!("../../scm/cursor-commands.scm")),
    ("evil-edit.scm", include_str!("../../scm/evil-edit.scm")),
];

pub fn js(name: &str) -> Option<&'static str> {
    JS.iter()
        .find(|(n, _)| *n == name)
        .map(|(_, s)| *s)
        .or_else(|| {
            AI_MODULES.iter().find(|module| module.path == name).map(|module| module.source)
        })
}

#[cfg(test)]
#[test]
fn embedded_ai_loads_in_the_restored_context() {
    crate::snapshot::on_v8(|| {
        let params = v8::CreateParams::default()
            .external_references(&**crate::natives::external_refs())
            .snapshot_blob(&crate::SNAPSHOT.0[..]);
        let isolate = &mut v8::Isolate::new(params);
        let scope = &mut v8::HandleScope::new(isolate);
        let context = v8::Context::new(scope, Default::default());
        let scope = &mut v8::ContextScope::new(scope, context);
        let tc = &mut v8::TryCatch::new(scope);
        let script = v8::String::new(tc, "__n.loadAi(); typeof EdNativeAi !== 'undefined'").unwrap();
        let result = v8::Script::compile(tc, script, None).and_then(|script| script.run(tc));
        if let Some(result) = result {
            assert!(result.is_true(), "the AI entry did not install EdNativeAi");
        } else {
            let error = tc.stack_trace().or_else(|| tc.exception()).unwrap();
            panic!("cannot load standalone AI: {}", error.to_rust_string_lossy(tc));
        }
    });
}
