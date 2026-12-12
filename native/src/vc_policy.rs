//! A Git command may choose arbitrary program names from local config, including files included
//! between discovery and exec. Git has no "do not load local config" switch. Keep its actual
//! per-checkout directory (HEAD, index etc.) but select a private common dir with only data links.
//! No link to config, config.worktree, hooks, grafts, or a discoverable repository's parent.
use super::{arg_os, ret_os, throw};
use std::{cell::RefCell, collections::HashMap, ffi::OsStr, fs, io, os::unix::{ffi::OsStrExt, fs::symlink}, path::{Path, PathBuf}};

struct View(PathBuf);
impl Drop for View {
    fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
}
thread_local! { static VIEWS: RefCell<HashMap<PathBuf, View>> = RefCell::new(HashMap::new()); }

fn private_dir() -> io::Result<View> {
    let mut name = *b"/tmp/edwin-vc.XXXXXXXX\0";
    // mkdtemp creates the directory exclusively with mode 0700. Do not honor TMPDIR: it can be
    // inside the checkout. The caller can release only a directory this host actually created.
    if unsafe { libc::mkdtemp(name.as_mut_ptr().cast()) }.is_null() { return Err(io::Error::last_os_error()); }
    Ok(View(OsStr::from_bytes(&name[..name.len()-1]).into()))
}

fn make(common: &Path, object: &str, refs: &str, data: &str) -> io::Result<View> {
    if !common.is_absolute() || !matches!(object, "sha1" | "sha256") || !matches!(refs, "files" | "reftable") {
        return Err(io::Error::other("unsupported Git repository format"));
    }
    let view = private_dir()?;
    let dir = &view.0;
    let format = format!("[core]\nrepositoryformatversion=1\nbare=false\n[extensions]\nobjectFormat={object}\nrefStorage={refs}\n{data}");
    fs::write(dir.join("config"), format)?;
    fs::create_dir(dir.join("info"))?;
    for key in ["objects", "refs", "reftable", "packed-refs", "logs", "shallow", "info/attributes", "info/exclude", "info/sparse-checkout"] {
        symlink(common.join(key), dir.join(key))?;
    }
    Ok(view)
}

pub(super) fn open(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let Some(common) = arg_os(scope, &args, 0) else { return throw(scope, "missing Git common directory"); };
    let object = args.get(1).to_rust_string_lossy(scope);
    let refs = args.get(2).to_rust_string_lossy(scope);
    let data = args.get(3).to_rust_string_lossy(scope);
    match make(Path::new(&common), &object, &refs, &data) {
        Ok(view) => {
            ret_os(scope, &mut rv, view.0.as_os_str());
            VIEWS.with_borrow_mut(|views| views.insert(view.0.clone(), view));
        }
        Err(e) => throw(scope, &format!("cannot isolate Git configuration: {e}")),
    }
}

// Parse only a bounded copy of user policy, not a path jj could reopen after a check.
pub(super) fn toml_copy(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let text = args.get(0).to_rust_string_lossy(scope);
    if text.len() > 262144 { return throw(scope, "jj configuration is too large"); }
    match private_dir().and_then(|view| { fs::write(view.0.join("config.toml"), text)?; Ok(view) }) {
        Ok(view) => {
            ret_os(scope, &mut rv, view.0.as_os_str());
            VIEWS.with_borrow_mut(|views| views.insert(view.0.clone(), view));
        }
        Err(e) => throw(scope, &format!("cannot copy jj configuration: {e}")),
    }
}

pub(super) fn close(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, _: v8::ReturnValue) {
    if let Some(path) = arg_os(scope, &args, 0) {
        VIEWS.with_borrow_mut(|v| v.remove(Path::new(&path)));
    }
}

thread_local! { static JJ_VIEWS: RefCell<HashMap<PathBuf, super::jj_registry::Registry>> = RefCell::new(HashMap::new()); }
pub(super) fn clear() {
    JJ_VIEWS.with_borrow_mut(|views| views.clear());
    VIEWS.with_borrow_mut(|views| views.clear());
}

pub(super) fn jj_open(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    for (i, id) in [(0, true), (1, false), (2, true), (3, false)] {
        let arg = args.get(i);
        if id && arg.is_null() { continue; }
        if !arg.try_cast::<v8::String>().is_ok_and(|s| if id { s.length() == 20 } else { s.length() <= 4096 }) {
            return throw(scope, "invalid jj registry identity");
        }
    }
    let Some(repo_dir) = arg_os(scope, &args, 1) else { return };
    let Some(workspace_dir) = arg_os(scope, &args, 3) else { return };
    let repo = (!args.get(0).is_null()).then(|| args.get(0).to_rust_string_lossy(scope));
    let workspace = (!args.get(2).is_null()).then(|| args.get(2).to_rust_string_lossy(scope));
    match super::jj_registry::Registry::new(repo.as_deref(), Path::new(&repo_dir), workspace.as_deref(), Path::new(&workspace_dir)) {
        Ok(view) => {
            ret_os(scope, &mut rv, view.path.as_os_str());
            JJ_VIEWS.with_borrow_mut(|views| views.insert(view.path.clone(), view));
        }
        Err(e) => throw(scope, &format!("cannot isolate jj configuration: {e}")),
    }
}

pub(super) fn jj_close(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, _: v8::ReturnValue) {
    if let Some(path) = arg_os(scope, &args, 0) { JJ_VIEWS.with_borrow_mut(|v| v.remove(Path::new(&path))); }
}

pub(super) fn program(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, mut rv: v8::ReturnValue) {
    let name = args.get(0).to_rust_string_lossy(scope);
    let program = match name.as_str() {
        "git" => option_env!("EDWIN_GIT_BINARY").unwrap_or("/usr/bin/git"),
        "jj" => option_env!("EDWIN_JJ_BINARY").unwrap_or("/usr/local/bin/jj"),
        _ => return throw(scope, "not a version control program"),
    };
    ret_os(scope, &mut rv, OsStr::new(program));
}
