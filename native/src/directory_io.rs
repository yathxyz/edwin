//! Dired's unordered local directory index. The editor needs the capped names and
//! directory flags for global ordering, but only requested page rows need metadata.
use super::{arg_os, arg_str, check_read_cancelled, os_string, queue_file, set, set_text, throw, FileWork};
use crate::sys::{self, DiredDirectory, DiredRow};
use std::ffi::OsString;
use std::io::{self, Error};
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;

const RAW_LIMIT: usize = 10_000;
const PAGE: usize = 64;
struct Listed { spelling: PathBuf, parent: String, entry: String, referent: String }
impl Listed {
    fn check(&self) -> io::Result<()> {
        sys::check_listed(&self.spelling, &self.parent, &self.entry).map_err(|_| stale())
    }
}
fn stale() -> Error { Error::other("Listed directory changed; refresh Dired") }

pub(super) struct Work { path: PathBuf, listed: Option<Listed>, query: Query }
enum Query { Index { names_only: bool }, Rows(String, Vec<OsString>), Probe(OsString), Mtime }
pub(super) struct Key { name: Vec<u16>, kind: Option<(&'static str, bool)> }
pub(super) enum Batch { Index(Vec<Key>, bool), Rows(Vec<(OsString, DiredRow)>) }
pub(super) enum Status { Index(PathBuf, String, bool), Rows, Probe(PathBuf, String, Option<DiredRow>), Mtime(Option<f64>) }

impl Work {
    pub(super) fn run(self, cancel: &AtomicBool, mut send: impl FnMut(Batch) -> bool) -> io::Result<Status> {
        if matches!(self.query, Query::Mtime) {
            return Ok(Status::Mtime(std::fs::metadata(&self.path).ok().map(|m| sys::mtime_ms(&m))));
        }
        if let Some(guard) = &self.listed { guard.check()?; }
        // Pin the original spelling (using the checked platform opener) before
        // canonicalization. Page and probe metadata never reopen a child by absolute path.
        let expected = match &self.query { Query::Rows(id, _) => Some(id.as_str()),
            _ => self.listed.as_ref().map(|g| g.referent.as_str()) };
        let dir = DiredDirectory::open(&self.path, expected)?;
        if self.listed.as_ref().is_some_and(|g| g.referent != dir.identity) { return Err(stale()) }
        let verify = || -> io::Result<()> {
            dir.verify()?;
            DiredDirectory::open(&self.path, Some(&dir.identity))?;
            if let Some(guard) = &self.listed { guard.check()?; }
            check_read_cancelled(cancel)
        };
        let canonical = || -> io::Result<PathBuf> {
            let path = std::fs::canonicalize(&self.path)?;
            DiredDirectory::open(&path, Some(&dir.identity))?;
            Ok(path)
        };
        match self.query {
            Query::Probe(name) => {
                let path = canonical()?;
                let row = match dir.row(&name) {
                    Ok(row) => Some(row),
                    Err(e) if matches!(e.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory) => None,
                    Err(e) => return Err(e),
                };
                verify()?;
                Ok(Status::Probe(path, dir.identity, row))
            }
            Query::Rows(_, names) => {
                let mut rows = Vec::with_capacity(names.len());
                for name in names {
                    check_read_cancelled(cancel)?;
                    let row = dir.row(&name)?;
                    rows.push((name, row));
                }
                verify()?;
                send(Batch::Rows(rows));
                Ok(Status::Rows)
            }
            Query::Index { names_only } => {
                let label = if names_only { None } else { Some(canonical()?) };
                let mut keys = Vec::new();
                let truncated = dir.scan(RAW_LIMIT, |name, hint| {
                    check_read_cancelled(cancel)?;
                    keys.push(Key { name: os_string::to_utf16(name),
                        kind: if names_only { None } else { Some(dir.key(name, hint)?) } });
                    Ok(())
                })?;
                verify()?;
                if !(names_only && truncated) {
                    // JS's raw UTF-16 order (including surrogateescaped Unix names) for
                    // the NUL-separated version. No version is issued for a partial index.
                    if !truncated { keys.sort_unstable_by(|a, b| a.name.cmp(&b.name)); }
                    let mut keys = keys.into_iter();
                    while keys.len() != 0 {
                        check_read_cancelled(cancel)?;
                        if !send(Batch::Index(keys.by_ref().take(PAGE).collect(), truncated)) { break }
                    }
                }
                Ok(Status::Index(label.unwrap_or(self.path), dir.identity, truncated))
            }
            Query::Mtime => unreachable!(),
        }
    }
}

fn guard(scope: &mut v8::HandleScope, args: &v8::FunctionCallbackArguments, start: i32) -> Option<Listed> {
    Some(Listed { spelling: arg_os(scope, args, start)?.into(), parent: arg_str(scope, args, start + 1),
        entry: arg_str(scope, args, start + 2), referent: arg_str(scope, args, start + 3) })
}
fn queue(scope: &mut v8::HandleScope, args: &v8::FunctionCallbackArguments, rv: v8::ReturnValue, query: Query, callback: i32) {
    let Some(path) = arg_os(scope, args, 0) else { return };
    let listed = if args.get(callback + 1).is_string() {
        let Some(g) = guard(scope, args, callback + 1) else { return }; Some(g)
    } else { None };
    queue_file(scope, args.get(callback), rv, FileWork::Directory(Work { path: path.into(), listed, query }));
}
pub(super) fn tree_scan(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, rv: v8::ReturnValue) {
    queue(scope, &args, rv, Query::Index { names_only: args.get(1).is_true() }, 2);
}
pub(super) fn tree_rows(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, rv: v8::ReturnValue) {
    let Ok(a) = v8::Local::<v8::Array>::try_from(args.get(2)) else { return throw(scope, "Expected directory page") };
    if a.length() > PAGE as u32 { return throw(scope, "Directory page exceeds its row limit") }
    let mut names = Vec::with_capacity(a.length() as usize);
    for i in 0..a.length() {
        let Some(value) = a.get_index(scope, i) else { return };
        let Ok(text) = v8::Local::<v8::String>::try_from(value) else { return throw(scope, "Invalid directory entry name") };
        let Some(name) = os_string::from_js(scope, text) else { return throw(scope, "Invalid directory entry encoding") };
        names.push(name);
    }
    let id = arg_str(scope, &args, 1);
    queue(scope, &args, rv, Query::Rows(id, names), 3);
}
pub(super) fn tree_probe(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, rv: v8::ReturnValue) {
    let Some(name) = arg_os(scope, &args, 1) else { return };
    queue(scope, &args, rv, Query::Probe(name), 2);
}
pub(super) fn tree_mtime(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, rv: v8::ReturnValue) {
    queue(scope, &args, rv, Query::Mtime, 1);
}

pub(super) fn row_object<'s>(scope: &mut v8::HandleScope<'s>, row: DiredRow) -> v8::Local<'s, v8::Object> {
    let o = v8::Object::new(scope);
    set_text(scope, o, "kind", row.kind);
    set_text(scope, o, "revision", &row.revision);
    let size = v8::Number::new(scope, row.size as f64).into(); set(scope, o, "size", size);
    let mode = v8::Integer::new(scope, row.mode).into(); set(scope, o, "mode", mode);
    let mtime = v8::Number::new(scope, row.mtime).into(); set(scope, o, "mtime", mtime);
    if row.dir { let yes = v8::Boolean::new(scope, true).into(); set(scope, o, "dir", yes); }
    if let Some(target) = row.target { let target = os_string::to_js(scope, &target).unwrap(); set(scope, o, "target", target.into()); }
    if let Some(referent) = row.referent { set_text(scope, o, "referent", &referent); }
    o
}
impl Batch {
    pub(super) fn to_js<'s>(self, scope: &mut v8::HandleScope<'s>) -> v8::Local<'s, v8::Array> {
        match self {
            Self::Index(keys, _) => {
                let array = v8::Array::new(scope, keys.len() as i32);
                for (i, key) in keys.into_iter().enumerate() {
                    let name = v8::String::new_from_two_byte(scope, &key.name, v8::NewStringType::Normal).unwrap();
                    let value = if let Some((kind, dir)) = key.kind {
                        let o = v8::Object::new(scope);
                        set(scope, o, "name", name.into()); set_text(scope, o, "kind", kind);
                        if dir { let yes = v8::Boolean::new(scope, true).into(); set(scope, o, "dir", yes); }
                        o.into()
                    } else { name.into() };
                    array.set_index(scope, i as u32, value);
                }
                array
            }
            Self::Rows(rows) => {
                let array = v8::Array::new(scope, rows.len() as i32);
                for (i, (name, row)) in rows.into_iter().enumerate() {
                    let o = row_object(scope, row);
                    let name = os_string::to_js(scope, &name).unwrap(); set(scope, o, "name", name.into());
                    array.set_index(scope, i as u32, o.into());
                }
                array
            }
        }
    }
}
impl Status {
    pub(super) fn to_js<'s>(self, scope: &mut v8::HandleScope<'s>) -> v8::Local<'s, v8::Value> {
        match self {
            Self::Index(dir, id, truncated) => {
                let o = v8::Object::new(scope);
                let dir = os_string::to_js(scope, dir.as_os_str()).unwrap(); set(scope, o, "dir", dir.into());
                set_text(scope, o, "identity", &id);
                let truncated = v8::Boolean::new(scope, truncated).into(); set(scope, o, "truncated", truncated);
                o.into()
            }
            Self::Probe(dir, id, row) => {
                let o = v8::Object::new(scope);
                let dir = os_string::to_js(scope, dir.as_os_str()).unwrap(); set(scope, o, "dir", dir.into());
                set_text(scope, o, "identity", &id);
                let entry = if let Some(row) = row { row_object(scope, row).into() } else { v8::null(scope).into() };
                set(scope, o, "entry", entry);
                o.into()
            }
            Self::Mtime(Some(m)) => v8::Number::new(scope, m).into(),
            Self::Rows | Self::Mtime(None) => v8::null(scope).into(),
        }
    }
}

#[cfg(all(test, unix))]
#[test]
fn dired_page_rechecks_a_listed_link_even_when_the_original_directory_is_still_there() {
    use std::{fs, os::unix::fs::symlink};
    let root = std::env::temp_dir().join(format!("edwin-directory-link-page-{}", std::process::id()));
    let old = root.join("old");
    let link = root.join("link");
    fs::create_dir_all(&old).unwrap();
    fs::create_dir(root.join("new")).unwrap();
    fs::write(old.join("note"), b"before").unwrap();
    symlink("old", &link).unwrap();
    let entry = sys::dired_entry(&link).unwrap();
    let referent = entry.referent.unwrap();
    let listed = Listed { spelling: link.clone(), parent: DiredDirectory::open(&root, None).unwrap().identity,
        entry: entry.revision, referent: referent.clone() };
    let live = AtomicBool::new(false);
    let page = |listed| Work { path: old.clone(), listed: Some(listed), query: Query::Rows(referent.clone(), vec!["note".into()]) };
    fs::remove_file(&link).unwrap();
    symlink("new", &link).unwrap();
    assert!(page(listed).run(&live, |_| panic!("published metadata from a stale route")).is_err());
    fs::remove_dir_all(&root).unwrap();
}
