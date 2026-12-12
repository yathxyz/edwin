//! Git owns the index format. Hold its actual index.lock while it applies a bounded
//! patch to a private copy. Only the final rename publishes; cancellation or
//! a failed comparison drops the private index and the lock, not the live index.
use crate::sys::{digest_copy, digest_file};
use rustix::fs::{openat, mkdirat, renameat, statat, unlinkat, AtFlags, Mode, OFlags};
use std::{cell::RefCell, collections::HashMap, fs::{File, Permissions}, io::{self, Error, Write}, os::unix::fs::{MetadataExt, PermissionsExt}, path::{Path, PathBuf}};
use super::{arg_os, arg_str, queue_file, throw, FileWork};

const MAX: u64 = 64 << 20;
const LOCK: &str = "index.lock";
fn stale() -> Error { Error::other("Git status changed or could not be verified; nothing was written to the live index. Review the refreshed status and try again") }
fn directory(path: &Path) -> io::Result<File> {
    Ok(openat(rustix::fs::CWD, path, OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::DIRECTORY | OFlags::CLOEXEC, Mode::empty())?.into())
}
fn regular(dir: &File, name: &str) -> io::Result<File> {
    let file: File = openat(dir, name, OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC, Mode::empty())?.into();
    if !file.metadata()?.is_file() { return Err(stale()) }
    Ok(file)
}
fn fresh(dir: &File, name: &str) -> io::Result<File> {
    Ok(openat(dir, name, OFlags::RDWR | OFlags::CREATE | OFlags::EXCL | OFlags::CLOEXEC, Mode::RUSR | Mode::WUSR)?.into())
}
fn named(dir: &File, file: &File, name: &str) -> bool {
    file.metadata().is_ok_and(|m| statat(dir, name, AtFlags::SYMLINK_NOFOLLOW).is_ok_and(|s| s.st_dev as u64 == m.dev() && s.st_ino as u64 == m.ino()))
}
fn file_revision(root: &std::fs::Metadata, file: &std::fs::Metadata, hash: &str) -> String {
    format!("{}:{}:{}:{}:{}:{}:{hash}", root.dev(), root.ino(), file.dev(), file.ino(), file.ctime(), file.ctime_nsec())
}
fn revision(dir: &File, file: &File, base: &str) -> io::Result<String> {
    revision_copy(dir, file, base, &mut io::sink())
}
fn revision_copy(dir: &File, file: &File, base: &str, copy: &mut impl Write) -> io::Result<String> {
    let before = file.metadata()?;
    let hash = digest_copy(file, MAX, copy)?;
    let after = file.metadata()?;
    let root = dir.metadata()?;
    if !named(dir, file, "index") || (before.ctime(), before.ctime_nsec(), before.len()) != (after.ctime(), after.ctime_nsec(), after.len()) { return Err(stale()) }
    let version = file_revision(&root, &after, &hash);
    if base.is_empty() { return Ok(version) }
    if !base.strip_prefix("sharedindex.").is_some_and(|id| matches!(id.len(), 40 | 64) && id.bytes().all(|c| c.is_ascii_hexdigit())) { return Err(stale()) }
    let shared = regular(dir, base)?;
    let digest = digest_file(&shared, MAX)?;
    if !named(dir, &shared, base) { return Err(stale()) }
    Ok(format!("{version}|{base}|{digest}"))
}
pub(super) struct Transaction {
    path: PathBuf, dir: File, lock: File, stage: Option<(String, File)>, expected: String, installed: bool,
}
impl Drop for Transaction {
    fn drop(&mut self) {
        if let Some((name, stage)) = &self.stage {
            for f in ["index", LOCK] { let _ = unlinkat(stage, f, AtFlags::empty()); }
            if named(&self.dir, stage, name) { let _ = unlinkat(&self.dir, name.as_str(), AtFlags::REMOVEDIR); }
        }
        if !self.installed && named(&self.dir, &self.lock, LOCK) { let _ = unlinkat(&self.dir, LOCK, AtFlags::empty()); }
    }
}
impl Transaction {
    fn begin(path: PathBuf, expected: String) -> io::Result<Self> {
        let dir = directory(&path)?;
        let lock = fresh(&dir, LOCK)?; // Never wait or steal another writer's lock.
        let mut tx = Self { path, dir, lock, expected, stage: None, installed: false };
        let src = regular(&tx.dir, "index")?;
        let name = format!(".edwin-index-{:016x}", getrandom::u64().map_err(|_| Error::other("cannot name private index"))?);
        mkdirat(&tx.dir, name.as_str(), Mode::RWXU)?;
        let stage: File = openat(&tx.dir, name.as_str(), OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::DIRECTORY | OFlags::CLOEXEC, Mode::empty())?.into();
        tx.stage = Some((name, stage));
        let mut candidate = fresh(&tx.stage.as_ref().unwrap().1, "index")?;
        if revision_copy(&tx.dir, &src, tx.expected.split('|').nth(1).unwrap_or(""), &mut candidate)? != tx.expected { return Err(stale()) }
        tx.lock.set_permissions(Permissions::from_mode(src.metadata()?.mode() & 0o777))?;
        Ok(tx)
    }
    fn candidate(&self) -> PathBuf { self.path.join(&self.stage.as_ref().unwrap().0).join("index") }
    fn install(mut self) -> io::Result<String> {
        let (name, stage) = self.stage.as_ref().unwrap();
        let src = regular(stage, "index")?;
        // Certify the bytes we're installing, not whatever a subsequent writer
        // might have already put at `index` by the time the editor sees success.
        let installed_hash = digest_copy(&src, MAX, &mut self.lock)?;
        self.lock.sync_all()?;
        let dir = directory(&self.path)?.metadata()?;
        let pinned = self.dir.metadata()?;
        if (dir.dev(), dir.ino()) != (pinned.dev(), pinned.ino()) || !named(&self.dir, stage, name) ||
            !named(stage, &src, "index") || revision(&self.dir, &regular(&self.dir, "index")?, self.expected.split('|').nth(1).unwrap_or(""))? != self.expected ||
            !named(&self.dir, &self.lock, LOCK) { return Err(stale()) }
        renameat(&self.dir, LOCK, &self.dir, "index")?;
        self.installed = true;
        Ok(file_revision(&pinned, &self.lock.metadata()?, &installed_hash))
    }
}
thread_local! { static HELD: RefCell<HashMap<PathBuf, Transaction>> = RefCell::new(HashMap::new()); }
pub(super) fn clear() { HELD.with_borrow_mut(|held| held.clear()); }
pub(super) enum Work { Probe(PathBuf, String), Begin(PathBuf, String), Finish(Transaction, bool) }
pub(super) enum Reply { Revision(String), Begun(Transaction), Done }
impl Work {
    pub(super) fn run(self) -> io::Result<Reply> {
        match self {
            Self::Probe(path, base) => {
                let dir = directory(&path)?;
                match regular(&dir, "index") {
                    Ok(file) => Ok(Reply::Revision(revision(&dir, &file, &base)?)),
                    Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(Reply::Revision("absent".into())),
                    Err(e) => Err(e),
                }
            }
            Self::Begin(path, expected) => Transaction::begin(path, expected).map(Reply::Begun),
            Self::Finish(tx, true) => tx.install().map(Reply::Revision),
            Self::Finish(_, false) => Ok(Reply::Done),
        }
    }
}
impl Reply {
    pub(super) fn into_js<'s>(self, scope: &mut v8::HandleScope<'s>) -> v8::Local<'s, v8::Value> {
        match self {
            Self::Revision(s) => v8::String::new(scope, &s).unwrap().into(),
            Self::Begun(tx) => {
                let path = tx.candidate();
                let value = super::os_string::to_js(scope, path.as_os_str()).unwrap().into();
                let _ = HELD.with_borrow_mut(|held| held.insert(path, tx));
                value
            }
            Self::Done => v8::null(scope).into(),
        }
    }
}
pub(super) fn git_index(scope: &mut v8::HandleScope, args: v8::FunctionCallbackArguments, rv: v8::ReturnValue) {
    let Some(path) = arg_os(scope, &args, 1).map(PathBuf::from) else { return };
    let action = arg_str(scope, &args, 0);
    let work = match action.as_str() {
        "revision" => Work::Probe(path, arg_str(scope, &args, 2)), "prepare" => Work::Begin(path, arg_str(scope, &args, 2)),
        "install" | "abort" => {
            let Some(tx) = HELD.with_borrow_mut(|held| held.remove(&path)) else { return throw(scope, "Closed Git index transaction") };
            Work::Finish(tx, action == "install")
        }
        _ => return throw(scope, "Not a Git index operation"),
    };
    queue_file(scope, args.get(3), rv, FileWork::Index(work));
}

#[cfg(test)]
#[test]
fn actual_lock_and_whole_index_guard_install() {
    let dir = std::env::temp_dir().join(format!("edwin-index-{:016x}", getrandom::u64().unwrap()));
    std::fs::create_dir(&dir).unwrap();
    let index = dir.join("index"); std::fs::write(&index, b"whole index").unwrap();
    let d = directory(&dir).unwrap(); let rev = revision(&d, &regular(&d, "index").unwrap(), "").unwrap();
    let tx = Transaction::begin(dir.clone(), rev.clone()).unwrap();
    assert!(Transaction::begin(dir.clone(), rev).is_err());
    std::fs::write(tx.candidate(), b"staged").unwrap();
    std::fs::write(&index, b"an unrelated entry").unwrap(); // even a non-cooperating writer
    assert!(tx.install().is_err()); assert_eq!(std::fs::read(&index).unwrap(), b"an unrelated entry");
    let tx = Transaction::begin(dir.clone(), revision(&d, &regular(&d, "index").unwrap(), "").unwrap()).unwrap();
    std::fs::write(tx.candidate(), b"approved").unwrap();
    assert_eq!(tx.install().unwrap(), revision(&d, &regular(&d, "index").unwrap(), "").unwrap());
    assert_eq!(std::fs::read(&index).unwrap(), b"approved"); assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
    std::fs::remove_dir_all(dir).unwrap();
}
