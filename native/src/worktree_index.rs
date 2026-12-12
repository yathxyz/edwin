//! Git owns the index format. Hold its actual index.lock across semantic
//! verification and a byte-for-byte replay from the same locked input. Only
//! rename publishes; a failure drops the private copies and the owned lock.
use crate::sys::{digest_copy, digest_file};
use rustix::fs::{openat, mkdirat, renameat, statat, unlinkat, AtFlags, Mode, OFlags};
use std::{cell::RefCell, collections::HashMap, fs::{self, File, Metadata, Permissions}, io::{self, Error, Read, Write}, os::unix::fs::{MetadataExt, PermissionsExt}, path::{Component, Path, PathBuf}};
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
#[derive(serde::Deserialize)]
pub(super) struct Guard {
    root: PathBuf, common: PathBuf, paths: Vec<PathBuf>, files: Vec<BindingFile>, directories: Vec<BindingDir>,
}
#[derive(serde::Deserialize)]
struct BindingFile { path: PathBuf, content: Option<String> }
#[derive(serde::Deserialize)]
struct BindingDir { path: PathBuf, real: PathBuf }
#[derive(PartialEq, Eq)]
struct Stamp(u64, u64, u32, i64, i64, u64);
impl From<Metadata> for Stamp {
    fn from(m: Metadata) -> Self {
        // Creating index.lock or writing objects is not a change of directory identity.
        let (s, ns, len) = if m.is_dir() { (0, 0, 0) } else { (m.ctime(), m.ctime_nsec(), m.len()) };
        Self(m.dev(), m.ino(), m.mode(), s, ns, len)
    }
}
fn optional<T>(r: io::Result<T>) -> io::Result<Option<T>> {
    match r { Ok(v) => Ok(Some(v)), Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None), Err(e) => Err(e) }
}
#[derive(Default, PartialEq, Eq)]
struct Inventory { entries: Vec<(PathBuf, Option<Stamp>, Option<Stamp>)>, ref_values: Vec<String> }
fn observe(out: &mut Inventory, p: &Path) -> io::Result<()> {
    let m = optional(fs::symlink_metadata(p))?;
    let target = if m.as_ref().is_some_and(|s| s.is_symlink()) { optional(fs::metadata(p))?.map(Stamp::from) } else { None };
    out.entries.push((p.to_owned(), m.map(Stamp::from), target)); Ok(())
}
fn text(p: &Path) -> io::Result<Option<String>> {
    let Some(real) = optional(fs::canonicalize(p))? else { return Ok(None) };
    let f = regular(&directory(real.parent().ok_or_else(stale)?)?, real.file_name().and_then(|n| n.to_str()).ok_or_else(stale)?)?;
    let mut bytes = String::new(); f.take(65537).read_to_string(&mut bytes)?;
    if bytes.len() > 65536 { return Err(stale()) } Ok(Some(bytes))
}
fn refs(out: &mut Inventory, admin: &Path, common: &Path) -> io::Result<()> {
    // Both reftable stacks (common refs, per-worktree HEAD), including their
    // immutable table identities. Files-backend repos normally have no stack.
    for base in [common, admin] {
        let list = base.join("reftable/tables.list"); observe(out, &list)?;
        if let Some(tables) = text(&list)? {
            for name in tables.lines() {
                if name.len() > 255 || !name.ends_with(".ref") || name.contains('/') || out.entries.len() > 2048 { return Err(stale()) }
                observe(out, &list.with_file_name(name))?;
            }
        }
        if common == admin { break }
    }
    let mut at = admin.join("HEAD");
    for _ in 0..8 {
        observe(out, &at)?;
        let Some(value) = text(&at)? else {
            observe(out, &common.join("packed-refs"))?;
            if let Some(packed) = optional(regular(&directory(common)?, "packed-refs"))? {
                out.ref_values.push(digest_file(&packed, MAX)?);
            }
            return Ok(())
        };
        out.ref_values.push(value);
        let Some(name) = out.ref_values.last().unwrap().trim_end().strip_prefix("ref: ") else { return Ok(()) };
        if !name.starts_with("refs/") || !Path::new(name).components().all(|c| matches!(c, Component::Normal(_))) { return Err(stale()) }
        let local = ["refs/bisect/", "refs/worktree/", "refs/rewritten/"].iter().any(|s| name.starts_with(s));
        at = (if local { admin } else { common }).join(name);
    }
    Err(stale())
}
impl Guard {
    fn capture(&self, admin: &Path) -> io::Result<Inventory> {
        let mut out = Inventory::default();
        if !self.root.is_absolute() || !self.common.is_absolute() || !(1..=2).contains(&self.paths.len()) { return Err(stale()) }
        for dir in &self.directories {
            if fs::canonicalize(&dir.path)? != dir.real { return Err(stale()) }
            observe(&mut out, &dir.path)?; observe(&mut out, &dir.real)?;
        }
        for f in &self.files {
            observe(&mut out, &f.path)?;
            if text(&f.path)? != f.content { return Err(stale()) }
        }
        refs(&mut out, admin, &self.common)?;
        observe(&mut out, &self.root)?;
        for path in &self.paths {
            let mut at = self.root.clone();
            for c in path.components() {
                let Component::Normal(c) = c else { return Err(stale()) };
                if c == ".git" { return Err(stale()) } at.push(c); observe(&mut out, &at)?;
            }
            // A checked-out gitlink's contents are its checked-out revision.
            if fs::symlink_metadata(&at).is_ok_and(|m| m.is_dir()) {
                let marker = at.join(".git"); observe(&mut out, &marker)?;
                if let Some(m) = optional(fs::metadata(&marker))? {
                    let nested = if m.is_dir() { marker } else {
                        let pointer = text(&marker)?.ok_or_else(stale)?;
                        at.join(pointer.trim_end().strip_prefix("gitdir: ").ok_or_else(stale)?)
                    };
                    let commondir = nested.join("commondir"); observe(&mut out, &commondir)?;
                    let common = text(&commondir)?.map_or_else(|| nested.clone(), |v| nested.join(v.trim_end()));
                    observe(&mut out, &nested)?; observe(&mut out, &common)?; refs(&mut out, &nested, &common)?;
                }
            }
        }
        Ok(out)
    }
}
pub(super) struct Transaction {
    path: PathBuf, dir: File, lock: File, stage: Option<(String, File)>, expected: String, installed: bool,
    guard: Guard, witnesses: Inventory, proof: Option<(File, String, Stamp)>,
}
impl Drop for Transaction {
    fn drop(&mut self) {
        if let Some((name, stage)) = &self.stage {
            for f in ["index", LOCK, "proof"] { let _ = unlinkat(stage, f, AtFlags::empty()); }
            if named(&self.dir, stage, name) { let _ = unlinkat(&self.dir, name.as_str(), AtFlags::REMOVEDIR); }
        }
        if !self.installed && named(&self.dir, &self.lock, LOCK) { let _ = unlinkat(&self.dir, LOCK, AtFlags::empty()); }
    }
}
impl Transaction {
    fn begin(path: PathBuf, expected: String, guard: Guard) -> io::Result<Self> {
        let dir = directory(&path)?;
        let lock = fresh(&dir, LOCK)?; // Never wait or steal another writer's lock.
        let mut tx = Self { path, dir, lock, expected, stage: None, installed: false, guard, witnesses: Inventory::default(), proof: None };
        tx.witnesses = tx.guard.capture(&tx.path)?;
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
    fn seal(&mut self) -> io::Result<()> {
        let (_, stage) = self.stage.as_ref().unwrap();
        // Never chmod or truncate the child-provided inode: seal an exclusive
        // private copy even if the staged filename was replaced by a hardlink.
        let mut proof = fresh(stage, "proof")?;
        let hash = digest_copy(&regular(stage, "index")?, MAX, &mut proof)?;
        unlinkat(stage, "index", AtFlags::empty())?;
        let mut replay = fresh(stage, "index")?;
        if revision_copy(&self.dir, &regular(&self.dir, "index")?, self.expected.split('|').nth(1).unwrap_or(""), &mut replay)? != self.expected { return Err(stale()) }
        proof.set_permissions(Permissions::from_mode(0o400))?;
        let stamp = Stamp::from(proof.metadata()?);
        self.proof = Some((proof, hash, stamp)); Ok(())
    }
    fn install(mut self) -> io::Result<String> {
        let (name, stage) = self.stage.as_ref().unwrap();
        let (proof, expected_hash, stamp) = self.proof.as_ref().ok_or_else(stale)?;
        let src = regular(stage, "proof")?;
        if Stamp::from(src.metadata()?) != *stamp || !named(stage, proof, "proof") ||
            digest_file(&regular(stage, "index")?, MAX)? != *expected_hash { return Err(stale()) }
        let installed_hash = digest_copy(&src, MAX, &mut self.lock)?;
        if installed_hash != *expected_hash { return Err(stale()) }
        self.lock.sync_all()?;
        let lock_stamp = Stamp::from(self.lock.metadata()?);
        if digest_file(&regular(&self.dir, LOCK)?, MAX)? != *expected_hash { return Err(stale()) }
        let dir = directory(&self.path)?.metadata()?;
        let pinned = self.dir.metadata()?;
        if (dir.dev(), dir.ino()) != (pinned.dev(), pinned.ino()) || !named(&self.dir, stage, name) ||
            !named(stage, proof, "proof") || Stamp::from(proof.metadata()?) != *stamp ||
            revision(&self.dir, &regular(&self.dir, "index")?, self.expected.split('|').nth(1).unwrap_or(""))? != self.expected ||
            self.guard.capture(&self.path)? != self.witnesses ||
            Stamp::from(self.lock.metadata()?) != lock_stamp || !named(&self.dir, &self.lock, LOCK) { return Err(stale()) }
        // index.lock serializes cooperating index writers only. POSIX cannot
        // atomically compare unrelated refs, files and names with this rename.
        renameat(&self.dir, LOCK, &self.dir, "index")?;
        self.installed = true;
        Ok(file_revision(&pinned, &self.lock.metadata()?, &installed_hash))
    }
}
thread_local! { static HELD: RefCell<HashMap<PathBuf, Transaction>> = RefCell::new(HashMap::new()); }
pub(super) fn clear() { HELD.with_borrow_mut(|held| held.clear()); }
pub(super) enum Work { Probe(PathBuf, String), Begin(PathBuf, String, Guard), Seal(Transaction), Finish(Transaction, bool) }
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
            Self::Begin(path, expected, guard) => Transaction::begin(path, expected, guard).map(Reply::Begun),
            Self::Seal(mut tx) => { tx.seal()?; Ok(Reply::Begun(tx)) }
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
                let result = if tx.proof.is_some() { path.with_file_name("proof") } else { path.clone() };
                let value = super::os_string::to_js(scope, result.as_os_str()).unwrap().into();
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
        "revision" => Work::Probe(path, arg_str(scope, &args, 2)),
        "prepare" => {
            let Ok(guard) = serde_json::from_str(&arg_str(scope, &args, 3)) else { return throw(scope, "Invalid Git publication witnesses") };
            Work::Begin(path, arg_str(scope, &args, 2), guard)
        }
        "seal" | "install" | "abort" => {
            let Some(tx) = HELD.with_borrow_mut(|held| held.remove(&path)) else { return throw(scope, "Closed Git index transaction") };
            if action == "seal" { Work::Seal(tx) } else { Work::Finish(tx, action == "install") }
        }
        _ => return throw(scope, "Not a Git index operation"),
    };
    queue_file(scope, args.get(4), rv, FileWork::Index(work));
}

#[cfg(test)]
fn guard(dir: &Path) -> Guard {
    Guard { root: dir.to_owned(), common: dir.to_owned(), paths: vec!["a".into()], files: Vec::new(), directories: Vec::new() }
}
#[cfg(test)]
#[test]
fn actual_lock_and_whole_index_guard_install() {
    let dir = std::env::temp_dir().join(format!("edwin-index-{:016x}", getrandom::u64().unwrap()));
    std::fs::create_dir(&dir).unwrap();
    let index = dir.join("index"); std::fs::write(&index, b"whole index").unwrap();
    let d = directory(&dir).unwrap(); let rev = revision(&d, &regular(&d, "index").unwrap(), "").unwrap();
    let mut tx = Transaction::begin(dir.clone(), rev.clone(), guard(&dir)).unwrap();
    assert!(Transaction::begin(dir.clone(), rev, guard(&dir)).is_err());
    std::fs::write(tx.candidate(), b"staged").unwrap();
    tx.seal().unwrap();
    fs::write(tx.candidate(), b"staged").unwrap();
    std::fs::write(&index, b"an unrelated entry").unwrap(); // even a non-cooperating writer
    assert!(tx.install().is_err()); assert_eq!(std::fs::read(&index).unwrap(), b"an unrelated entry");
    let mut tx = Transaction::begin(dir.clone(), revision(&d, &regular(&d, "index").unwrap(), "").unwrap(), guard(&dir)).unwrap();
    std::fs::write(tx.candidate(), b"approved").unwrap();
    tx.seal().unwrap();
    fs::write(tx.candidate(), b"approved").unwrap();
    assert_eq!(tx.install().unwrap(), revision(&d, &regular(&d, "index").unwrap(), "").unwrap());
    assert_eq!(std::fs::read(&index).unwrap(), b"approved"); assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);
    std::fs::remove_dir_all(dir).unwrap();
}

#[cfg(test)]
#[test]
fn publication_requires_prior_candidate_approval() {
    let dir = std::env::temp_dir().join(format!("edwin-proof-{:016x}", getrandom::u64().unwrap()));
    std::fs::create_dir(&dir).unwrap();
    let index = dir.join("index"); std::fs::write(&index, b"original").unwrap();
    let d = directory(&dir).unwrap(); let rev = revision(&d, &regular(&d, "index").unwrap(), "").unwrap();
    let tx = Transaction::begin(dir.clone(), rev, guard(&dir)).unwrap();
    std::fs::write(tx.candidate(), b"not approved").unwrap();
    let result = tx.install();
    let bytes = std::fs::read(index).unwrap();
    std::fs::remove_dir_all(dir).unwrap();
    assert!(result.is_err()); assert_eq!(bytes, b"original");
}

#[cfg(test)]
#[test]
fn selected_path_at_publication() {
    let dir = std::env::temp_dir().join(format!("edwin-publish-{:016x}", getrandom::u64().unwrap()));
    fs::create_dir(&dir).unwrap();
    let index = dir.join("index"); fs::write(&index, b"old").unwrap();
    let path = dir.join("a"); fs::write(&path, b"selected").unwrap();
    let d = directory(&dir).unwrap(); let rev = revision(&d, &regular(&d, "index").unwrap(), "").unwrap();
    let mut tx = Transaction::begin(dir.clone(), rev, guard(&dir)).unwrap();
    fs::write(tx.candidate(), b"approved").unwrap(); tx.seal().unwrap();
    fs::write(tx.candidate(), b"approved").unwrap();
    fs::write(path, b"changed after verification").unwrap();
    let result = tx.install(); let bytes = fs::read(index).unwrap();
    fs::remove_dir_all(dir).unwrap();
    assert!(result.is_err()); assert_eq!(bytes, b"old");
}

#[cfg(test)]
#[test]
fn install_compares_sealed_proof_identity_and_bytes() {
    let dir = std::env::temp_dir().join(format!("edwin-seal-{:016x}", getrandom::u64().unwrap()));
    fs::create_dir(&dir).unwrap();
    let index = dir.join("index"); fs::write(&index, b"old").unwrap();
    let d = directory(&dir).unwrap(); let rev = revision(&d, &regular(&d, "index").unwrap(), "").unwrap();
    let mut tx = Transaction::begin(dir.clone(), rev, guard(&dir)).unwrap();
    fs::write(tx.candidate(), b"approved").unwrap(); tx.seal().unwrap();
    fs::write(tx.candidate(), b"approved").unwrap();
    let sealed = tx.candidate().with_file_name("proof"); fs::remove_file(&sealed).unwrap(); fs::write(sealed, b"different").unwrap();
    let result = tx.install(); let bytes = fs::read(index).unwrap();
    fs::remove_dir_all(dir).unwrap();
    assert!(result.is_err()); assert_eq!(bytes, b"old");
}
