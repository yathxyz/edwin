//! Local editor saves authorize a particular directory entry and its original bytes. The polling
//! stamp is only for change notification; it cannot tell whether bytes were changed in place.
use sha2::{Digest, Sha256};
use std::ffi::OsStr;
use std::fs::File;
use std::io::{self, Error, ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[path = "checked_unix.rs"]
mod platform;
use platform::{Dir, finish_write, metadata, prepare_stage};
pub(super) use platform::stage_name;
#[path = "checked_rename.rs"]
mod checked_rename;
pub(crate) use checked_rename::{rename_destination, rename_visited};

/// After a namespace commit, failures cannot be treated as permission to retry the write.
#[derive(Debug)]
pub(crate) struct PublishedError(&'static str, Error);

impl std::fmt::Display for PublishedError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "File was written; {}: {}. Reconcile with disk before retrying.", self.0, self.1)
    }
}
impl std::error::Error for PublishedError {}

/// A short in-place write may have changed a shared inode before the error arrived.
#[derive(Debug)]
pub(crate) struct IncompleteWrite(Error);
impl std::fmt::Display for IncompleteWrite {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "In-place save may be incomplete: {}; reconcile with disk before retrying", self.0)
    }
}
impl std::error::Error for IncompleteWrite {}

/// The file can only be written in place, where a crash leaves part of the text. Nothing was written: the caller
/// has the text in a safe place first, then allows it.
#[derive(Debug)]
pub(crate) struct InPlace;
impl std::fmt::Display for InPlace {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { f.write_str("the file can only be written in place") }
}
impl std::error::Error for InPlace {}

fn published(step: &'static str) -> impl FnOnce(Error) -> Error {
    move |e| Error::other(PublishedError(step, e))
}

#[derive(PartialEq, Eq)]
pub(crate) struct DiskFileRevision {
    pub(crate) parent: String,
    pub(crate) location: String,
    pub(crate) identity: String,
    pub(crate) links: u64,
    pub(crate) content: String,
    pub(crate) permissions: String,
    pub(crate) read_only: bool,
    pub(crate) stamp: String,
}

pub(crate) enum DiskRead<T> {
    Missing(String),
    Other(&'static str),
    File { data: T, revision: String, disk: DiskFileRevision },
}

pub(crate) enum ExpectedDisk<'a> {
    Missing { parent: &'a str },
    File { parent: &'a str, location: &'a str, identity: &'a str, content: &'a str, permissions: &'a str, links: u64 },
}

pub(crate) enum EditorExpected { Missing(String), File(DiskFileRevision) }

impl EditorExpected {
    fn borrowed(&self) -> ExpectedDisk<'_> {
        match self {
            Self::Missing(parent) => ExpectedDisk::Missing { parent },
            Self::File(f) => ExpectedDisk::File { parent: &f.parent, location: &f.location,
                identity: &f.identity, content: &f.content, permissions: &f.permissions, links: f.links },
        }
    }
}

#[derive(PartialEq, Eq)]
enum Entry {
    Missing,
    Link,
    File,
    Other(&'static str),
}

#[derive(Clone, Copy)]
enum Access {
    Metadata,
    Read,
    Write,
    Stage { mode: u32 },
}

struct Meta {
    identity: String,
    stamp: String,
    revision: String,
    links: u64,
    mode: u32,
    owner: (u32, u32),
    read_only: bool,
}

impl Meta {
    fn check_export(&self) -> io::Result<()> {
        if self.links != 1 { return Err(Error::other("export target has multiple links")) }
        if self.mode & 0o6002 != 0 { return Err(Error::other("unsafe export target permissions (set-id or world-writable)")) }
        Ok(())
    }

    fn same_version(&self, other: &Self) -> bool {
        if self.mode != other.mode || self.owner != other.owner { return false }
        self.links == other.links && self.revision == other.revision
    }

    fn permission_version(&self, writable: bool) -> String {
        format!("{}:{}:{}:{}:{writable}", self.revision, self.mode, self.owner.0, self.owner.1)
    }
}

fn changed() -> Error {
    Error::other("changed on disk since it was read; disk contents kept")
}

fn missing_or_switched(e: Error) -> Error {
    if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory | ErrorKind::AlreadyExists) {
        return changed();
    }
    e
}

pub(crate) fn disk_digest(bytes: &[u8]) -> String {
    hex_digest(&Sha256::digest(bytes))
}

fn hex_digest(digest: &[u8]) -> String {
    use std::fmt::Write as _;
    let mut hex = String::with_capacity(digest.len() * 2);
    for b in digest {
        write!(hex, "{b:02x}").unwrap();
    }
    hex
}

/// Stream comparisons so inspecting the current revision does not allocate another file-sized buffer.
pub(crate) fn digest_file(file: &File, max_bytes: u64) -> io::Result<String> {
    digest_copy(file, max_bytes, &mut io::sink())
}

/// When the caller also needs a private copy, authenticate exactly the bytes
/// written without a second file-sized read or a file-sized allocation.
pub(crate) fn digest_copy(file: &File, max_bytes: u64, copy: &mut impl Write) -> io::Result<String> {
    digest_checked(file, max_bytes, copy, || Ok(()))
}

fn digest_checked(file: &File, max_bytes: u64, copy: &mut impl Write, check: impl Fn() -> io::Result<()>) -> io::Result<String> {
    let mut hash = Sha256::new();
    scan_bytes(file, max_bytes, check, |block| {
        copy.write_all(block)?;
        hash.update(block);
        Ok(true)
    })?;
    Ok(hex_digest(&hash.finalize()))
}

fn scan_bytes(file: &File, max_bytes: u64, check: impl Fn() -> io::Result<()>,
    mut accept: impl FnMut(&[u8]) -> io::Result<bool>) -> io::Result<bool> {
    let too_large = || Error::new(ErrorKind::FileTooLarge, format!("file exceeds {max_bytes} bytes"));
    if file.metadata()?.len() > max_bytes {
        return Err(too_large());
    }
    let mut read = file.take(max_bytes + 1);
    let mut buf = [0; 64 * 1024];
    loop {
        check()?;
        let len = match read.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        if read.limit() == 0 {
            return Err(too_large());
        }
        if !accept(&buf[..len])? { return Ok(false) }
    }
    Ok(true)
}

/// Compare against exactly the immutable snapshot that supplied the prior receipt.
/// Buffer the disk reads independently of the shape or number of encoding chunks.
fn same_bytes<C: AsRef<[u8]>>(file: &File, max_bytes: u64, chunks: &[C]) -> io::Result<bool> {
    let mut chunks = chunks.iter().map(|c| c.as_ref()).filter(|c| !c.is_empty());
    let mut expected = &[][..];
    let matches = scan_bytes(file, max_bytes, || Ok(()), |mut block| {
        while !block.is_empty() {
            if expected.is_empty() {
                let Some(next) = chunks.next() else { return Ok(false) };
                expected = next;
            }
            let n = block.len().min(expected.len());
            if block[..n] != expected[..n] { return Ok(false) }
            block = &block[n..];
            expected = &expected[n..];
        }
        Ok(true)
    })?;
    Ok(matches && expected.is_empty() && chunks.next().is_none())
}

struct Target<'a> {
    path: &'a Path,
    dir: Dir,
    name: &'a OsStr,
    parent: String,
    for_export: bool,
}

/// Absolute labels are presentation only. Walk each relative component from the pinned
/// root, without following a substitution at any level.
pub(crate) struct ProjectRoot {
    pub(crate) path: std::path::PathBuf,
    dir: Dir,
}

impl ProjectRoot {
    pub(crate) fn open(path: &Path) -> io::Result<Self> {
        let dir = Dir::open(path)?;
        let path = std::fs::canonicalize(path)?;
        if Dir::open(&path)?.identity != dir.identity { return Err(changed()) }
        Ok(Self { path, dir })
    }

    pub(crate) fn identity(&self) -> &str { &self.dir.identity }

    fn parent(&self, path: &Path) -> io::Result<Dir> {
        let rel = path.strip_prefix(&self.path).map_err(|_| changed())?;
        let mut dir = self.dir.try_clone()?;
        for component in rel.parent().ok_or_else(changed)?.components() {
            let std::path::Component::Normal(name) = component else { return Err(changed()) };
            dir = dir.child(name)?;
        }
        Ok(dir)
    }

    pub(crate) fn open_file(&self, path: &Path) -> io::Result<File> {
        self.parent(path)?.open_file(path.file_name().ok_or_else(changed)?, Access::Read, false)
    }

    pub(crate) fn revision(&self, path: &Path) -> io::Result<String> {
        Ok(metadata(&self.open_file(path)?)?.revision)
    }

    pub(crate) fn read<T>(&self, path: &Path, expected: &str, read: impl FnOnce(&File) -> io::Result<(T, String)>) -> io::Result<DiskRead<T>> {
        read_checked_target(Target::in_dir(path, false, self.parent(path)?)?, false, Some(expected), None, read)
    }

    /// Worktree rows carry Dired revisions, not inventory identities. Check the listing
    /// on the directories reached from the root descriptor, not by reopening the absolute leaf.
    pub(crate) fn read_listed<T>(&self, path: &Path, root: &str, parent: &str, entry: &str, referent: &str,
        read: impl FnOnce(&File) -> io::Result<(T, String)>) -> io::Result<DiskRead<T>> {
        let name = path.file_name().ok_or_else(changed)?;
        let checked_parent = || {
            if self.dir.dired_stamp()? != root { return Err(changed()) }
            let dir = self.parent(path)?;
            if dir.dired_stamp()? != parent || dir.dired_row(name)?.revision != entry { return Err(changed()) }
            Ok(dir)
        };
        let target = Target::in_dir(path, false, checked_parent()?)?;
        let disk = read_checked_target(target, false, Some(referent), None, read)?;
        checked_parent()?;
        Ok(disk)
    }
}

impl<'a> Target<'a> {
    fn pin(path: &'a Path, for_export: bool) -> io::Result<Self> {
        Self::in_dir(path, for_export, Dir::open(path.parent().ok_or_else(changed)?)?)
    }

    fn in_dir(path: &'a Path, for_export: bool, dir: Dir) -> io::Result<Self> {
        let name = path.file_name().filter(|name| path.as_os_str().as_encoded_bytes().ends_with(name.as_encoded_bytes()))
            .ok_or_else(|| Error::new(ErrorKind::InvalidInput, "missing file name"))?;
        let parent = format!("{}:{}", dir.identity, disk_digest(name.as_encoded_bytes()));
        Ok(Self { path, dir, name, parent, for_export })
    }

    // A missing credential has no inode to compare. Its slot still belongs to the
    // credential store when the parent was reached through a different directory alias.
    fn check_private_slot(&self, excluded: Option<&Path>) -> io::Result<()> {
        let Some(secret) = excluded else { return Ok(()) };
        let Some(name) = secret.file_name() else { return Ok(()) };
        if self.name == name {
            match Dir::open(secret.parent().ok_or_else(changed)?) {
                Ok(dir) if dir.identity == self.dir.identity => return Err(Error::other("Private file: access refused")),
                Ok(_) => {}
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }

    fn check_spelling(&self) -> io::Result<()> {
        if !self.for_export { return Ok(()) }
        let wanted = self.name.to_str().ok_or_else(|| Error::other("non-Unicode export target"))?.to_uppercase();
        let mut exact = false;
        self.dir.each_name(|entry, _| {
            if entry == self.name {
                exact = true;
            } else if entry.to_str().is_some_and(|s| s.chars().flat_map(char::to_uppercase).eq(wanted.chars())) {
                return Err(Error::other("case variant of the export target exists"));
            }
            Ok(true)
        })?;
        if !exact && self.dir.entry(self.name, false)? != Entry::Missing {
            return Err(Error::other("export target does not have the exact directory spelling"));
        }
        Ok(())
    }

    fn location(&self, link: bool, meta: &Meta) -> io::Result<String> {
        if !link {
            return Ok(self.parent.clone());
        }
        // Bind both the canonical spelling and its physical parent. Replacing the
        // referent's directory with another containing a hard link to the same inode
        // leaves both the canonical spelling and the leaf identity unchanged.
        let resolved = std::fs::canonicalize(self.path)?;
        let dir = Dir::open(resolved.parent().ok_or_else(changed)?)?;
        let resolved_file = dir.open_file(resolved.file_name().ok_or_else(changed)?, Access::Metadata, false)?;
        if metadata(&resolved_file)?.identity != meta.identity {
            return Err(changed());
        }
        Ok(format!("{}:{}:{}", self.parent, dir.identity, disk_digest(resolved.as_os_str().as_encoded_bytes())))
    }

    fn verify_parent(&self) -> io::Result<()> {
        if Dir::open(self.path.parent().unwrap()).map_err(missing_or_switched)?.identity != self.dir.identity {
            return Err(changed());
        }
        Ok(())
    }

    fn writable(&self, link: bool, meta: &Meta) -> io::Result<Option<File>> {
        match self.dir.open_file(self.name, Access::Write, link) {
            Ok(file) => {
                if !metadata(&file)?.same_version(meta) {
                    return Err(changed());
                }
                Ok(Some(file))
            }
            Err(e) if matches!(e.kind(), ErrorKind::PermissionDenied | ErrorKind::ReadOnlyFilesystem) => Ok(None),
            Err(e) => Err(missing_or_switched(e)),
        }
    }

    fn open_bound(&self, link: bool, expected: &Meta) -> io::Result<File> {
        let file = self.dir.open_file(self.name, Access::Metadata, link).map_err(missing_or_switched)?;
        if !metadata(&file)?.same_version(expected) { return Err(changed()) }
        Ok(file)
    }

    fn bound_writable(&self, link: bool, meta: &Meta, location: &str) -> io::Result<bool> {
        // A successful writable probe proves the leaf version. A denied probe proves nothing
        // about which file occupies the name, so verify it separately without writing access.
        let writable = self.writable(link, meta)?.is_some();
        if !writable { self.open_bound(link, meta)?; }
        if link && (self.dir.entry(self.name, false)? != Entry::Link || self.location(true, meta)? != location) {
            return Err(changed());
        }
        self.verify_parent()?;
        Ok(writable)
    }

    fn stage_candidate<T>(&self, mut random: impl FnMut() -> io::Result<u64>,
        mut create: impl FnMut(&OsStr) -> io::Result<T>) -> io::Result<T> {
        loop {
            let name = stage_name(random()?);
            if self.name.eq_ignore_ascii_case(OsStr::new(&name)) { continue }
            match create(OsStr::new(&name)) {
                Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
                result => return result,
            }
        }
    }

    fn create_stage(&self, mode: u32, random: impl FnMut() -> io::Result<u64>) -> io::Result<(platform::Stage, File)> {
        self.stage_candidate(random, |name| self.dir.create_stage(name, mode))
    }

    fn check_export_metadata(&self, meta: &Meta) -> io::Result<()> {
        meta.check_export()?;
        if self.dir.ordinary_stage_owner(meta.owner)? { return Ok(()) }
        // The group can depend on the directory, mount policy, or synthesized metadata.
        // Probe the same private path as the writer, but never write any output.
        let (stage, file) = self.create_stage(0o600, random_stage_name)?;
        let result = platform::check_stage_owner(&file, meta);
        stage.discard(&self.dir, file)?;
        result
    }

    /// Whether a new file here can have the owner and group of the one it would replace.
    fn owner_can_stay(&self, meta: &Meta) -> io::Result<bool> {
        if self.dir.ordinary_stage_owner(meta.owner)? { return Ok(true) }
        let (stage, file) = self.create_stage(0o600, random_stage_name)?;
        let kept = platform::keep_owner(&file, meta).is_ok();
        stage.discard(&self.dir, file)?;
        Ok(kept)
    }

    fn stage<'b>(&self, chunks: impl Iterator<Item = &'b [u8]>, original: Option<&Meta>, recheck: impl FnOnce() -> io::Result<()>) -> io::Result<(File, String)> {
        let replacing = original.is_some();
        let mode = if replacing { 0o600 } else if self.for_export { 0o644 } else { 0o666 };
        let sync_dir = self.dir.prepare_sync()?;
        let (stage, mut file) = self.create_stage(mode, random_stage_name)?;
        let result = (|| {
            // The inode is created inside a pinned private directory, allowing the kernel to
            // apply the creation mode, ACL and umask without changing the process-wide mask.
            let intended_mode = match original { Some(m) => m.mode, None => metadata(&file)?.mode };
            let mut hash = Sha256::new();
            for bytes in chunks {
                file.write_all(bytes)?;
                hash.update(bytes);
            }
            let content = hex_digest(&hash.finalize());
            if let Some(original) = original {
                let old = self.dir.open_file(self.name, Access::Read, false).map_err(missing_or_switched)?;
                prepare_stage(&file, &old, original, self.for_export)?;
            }
            file.sync_all()?;
            let staged = metadata(&file)?;
            recheck()?;
            self.check_spelling()?;
            let final_stage = metadata(&file)?;
            if final_stage.mode != intended_mode || (!replacing && final_stage.mode & !mode != 0) {
                return Err(Error::other("staged file permissions changed"));
            }
            if final_stage.links != 1 || !staged.same_version(&final_stage) { return Err(changed()) }
            // Keep the last destination check next to publication, after spelling enumeration
            // and staging work. Creation is exclusive; replacement is not conditional.
            self.verify_parent()?;
            let approved = original.map(|meta| self.open_bound(false, meta)).transpose()?;
            stage.publish(&self.dir, &file, self.name, original).map_err(missing_or_switched)?;
            Ok((content, approved))
        })();
        #[cfg(test)]
        if result.is_ok() {
            tests::AFTER_COMMIT.with_borrow_mut(|hook| { if let Some(hook) = hook.take() { hook() } });
        }
        let (content, approved) = match result {
            Ok(committed) => committed,
            Err(e) => {
                let discarded = stage.discard(&self.dir, file);
                // After publication the staging directory can hold another program's file, which stays.
                if !e.get_ref().is_some_and(|e| e.is::<PublishedError>()) { discarded?; }
                return Err(e)
            }
        };
        stage.cleanup(&self.dir, &file).map_err(published("staging cleanup failed"))?;
        let written = finish_write(file).map_err(published("could not finish the written file"))?;
        sync_dir.sync_all().map_err(published("directory durability unconfirmed"))?;
        if let Some(approved) = approved {
            // Replacement consumes the approved inode's sole link. This detects some races where
            // the file system cannot swap the two files.
            let prior = metadata(&approved).map_err(published("replaced entry could not be verified"))?;
            if prior.links != 0 {
                return Err(published("destination displacement detected")(Error::other("the approved file still has a name")));
            }
        }
        Ok((written, content))
    }

    fn revision(&self, location: String, meta: Meta, content: String, writable: bool) -> DiskFileRevision {
        DiskFileRevision {
            parent: self.parent.clone(), location, content, read_only: meta.read_only || !writable,
            permissions: meta.permission_version(writable), links: meta.links, identity: meta.identity, stamp: meta.stamp,
        }
    }

    fn written_revision(&self, file: &File, location: String, content: String, link: bool, links: u64) -> io::Result<DiskFileRevision> {
        // The receipt describes our handle, never a later occupant of the destination.
        let meta = committed_meta(file, links)?;
        let writable = self.bound_writable(link, &meta, &location).map_err(|_| {
            published("destination could not be verified")(Error::other("file access or binding changed"))
        })?;
        Ok(self.revision(location, meta, content, writable))
    }
}

pub(crate) struct DiredDirectory {
    dir: Dir,
    pub(crate) identity: String,
}

pub(crate) struct DiredRow {
    pub(crate) kind: &'static str,
    pub(crate) revision: String,
    pub(crate) size: u64,
    pub(crate) mtime: f64,
    pub(crate) mode: i32,
    pub(crate) target: Option<std::ffi::OsString>,
    pub(crate) referent: Option<String>,
    pub(crate) dir: bool,
}

impl DiredDirectory {
    pub(crate) fn open(path: &Path, expected: Option<&str>) -> io::Result<Self> {
        let dir = Dir::open(path)?;
        let identity = dir.dired_stamp()?;
        if expected.is_some_and(|id| id != identity) { return Err(Error::other("Listed directory changed; refresh Dired")) }
        Ok(Self { dir, identity })
    }

    pub(crate) fn verify(&self) -> io::Result<()> {
        if self.dir.dired_stamp()? != self.identity { return Err(Error::other("Listed directory changed; refresh Dired")) }
        Ok(())
    }

    /// Read one overflow name to distinguish exactly-full from truncated, but never
    /// inspect it. Count directory entries, not just entries with readable metadata.
    pub(crate) fn scan(&self, limit: usize, mut visit: impl FnMut(&OsStr, Option<&'static str>) -> io::Result<()>) -> io::Result<bool> {
        let mut count = 0;
        let mut truncated = false;
        self.dir.each_name(|name, kind| {
            if name == "." || name == ".." { return Ok(true) }
            if count == limit { truncated = true; return Ok(false) }
            count += 1;
            visit(name, kind)?;
            Ok(true)
        })?;
        Ok(truncated)
    }

    pub(crate) fn key(&self, name: &OsStr, hint: Option<&'static str>) -> io::Result<(&'static str, bool)> {
        let kind = match hint { Some(kind) => kind, None => self.dir.kind_at(name, false)? };
        Ok((kind, kind == "link" && self.dir.kind_at(name, true).ok() == Some("dir")))
    }

    pub(crate) fn row(&self, name: &OsStr) -> io::Result<DiredRow> {
        if Path::new(name).file_name() != Some(name) {
            return Err(Error::new(ErrorKind::InvalidInput, "expected one directory entry name"));
        }
        self.dir.dired_row(name)
    }
}

pub(crate) use platform::dired_entry;

#[cfg(not(target_os = "linux"))]
pub(crate) fn check_listed(path: &Path, parent: &str, entry: &str) -> io::Result<()> {
    let dir = Dir::open(path.parent().ok_or_else(changed)?)?;
    if dir.dired_stamp()? != parent || dir.listed_stamp(path.file_name().ok_or_else(changed)?)? != entry { return Err(changed()) }
    Ok(())
}

#[cfg(not(target_os = "linux"))]
pub(crate) fn transfer_listed(path: &Path, dst: &Path, parent: &str, entry: &str, copy: bool) -> io::Result<()> {
    let dir = Dir::open(path.parent().ok_or_else(changed)?)?;
    let name = path.file_name().ok_or_else(changed)?;
    if dir.dired_stamp()? != parent || dir.listed_stamp(name)? != entry { return Err(changed()) }
    if !copy { return dir.rename_listed(name, entry, dst) }
    let mut fd = dir.open_file(name, Access::Read, false)?;
    let m = fd.metadata()?;
    if !m.is_file() || m.file_type().is_symlink() || super::file_revision(&fd)? != entry {
        return Err(Error::other("This host can copy only checked regular files"))
    }
    use std::os::unix::fs::MetadataExt;
    super::unix::copy_bytes(&mut fd, dst, m.mode() & 0o777)
}
pub(crate) use platform::entry_identity;
#[cfg(test)]
pub(crate) use tests::at_next_commit;

fn random_stage_name() -> io::Result<u64> {
    getrandom::u64().map_err(|e| Error::other(e.to_string()))
}

pub(crate) fn preflight_export_metadata(path: &Path, parent: &str, identity: &str) -> io::Result<()> {
    let target = Target::pin(path, true)?;
    if target.parent != parent { return Err(changed()) }
    let file = target.dir.open_file(target.name, Access::Metadata, false)?;
    let meta = metadata(&file)?;
    if meta.identity != identity { return Err(changed()) }
    target.check_export_metadata(&meta)
}

pub(crate) fn read_checked_disk<T>(
    path: &Path,
    follow_links: bool,
    for_export: bool,
    read: impl FnOnce(&File) -> io::Result<(T, String)>,
) -> io::Result<DiskRead<T>> {
    read_checked_target(Target::pin(path, for_export)?, follow_links, None, None, read)
}

fn check_private_identity(excluded: Option<&Path>, identity: &str) -> io::Result<()> {
    if let Some(excluded) = excluded {
        match std::fs::canonicalize(excluded) {
            Ok(p) if entry_identity(&p)?.as_deref() == Some(identity) => return Err(Error::other("Private file: access refused")),
            Ok(_) => {}
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => return Err(e),
        }
    }
    Ok(())
}

/// A matching metadata observation can reuse the visitor's digest as a *hint*. The
/// checked writer still compares actual on-disk bytes immediately before publication.
pub(crate) fn editor_disk_state(path: &Path, excluded: Option<&Path>, baseline: Option<&DiskFileRevision>,
    max_bytes: u64, for_export: bool, check: impl Fn() -> io::Result<()>) -> io::Result<DiskRead<()>> {
    let inspect = |state: DiskRead<()>| {
        if for_export {
            if let DiskRead::File { disk, .. } = &state {
                preflight_export_metadata(path, &disk.parent, &disk.identity)?;
            }
        }
        Ok(state)
    };
    if let Some(known) = baseline {
        check()?;
        let state = read_checked_target(Target::pin(path, for_export)?, !for_export, None, excluded, |file| {
            if file.metadata()?.len() > max_bytes {
                return Err(Error::new(ErrorKind::FileTooLarge, format!("file exceeds {max_bytes} bytes")));
            }
            Ok(((), known.content.clone()))
        })?;
        if !matches!(&state, DiskRead::File { disk, .. } if disk != known) { return inspect(state) }
        if for_export { return Err(changed()) }
    }
    check()?;
    inspect(read_checked_target(Target::pin(path, for_export)?, !for_export, None, excluded,
        |file| Ok(((), digest_checked(file, max_bytes, &mut io::sink(), check)?)))?)
}

pub(crate) struct DiagnosticIdentity {
    pub(crate) real: PathBuf,
    pub(crate) stamp: String,
    pub(crate) entry: String,
    pub(crate) referent: String,
}

/// Keep both the leaf (possibly a link) and its regular referent alive across canonicalization.
/// A textual realpath by itself cannot establish which opened file supplied the metadata.
pub(crate) fn diagnostic_identity(path: &Path, excluded: Option<&Path>, check: impl Fn() -> io::Result<()>) -> io::Result<DiagnosticIdentity> {
    let parent_path = path.parent().ok_or_else(changed)?;
    let parent = Dir::open(parent_path)?;
    let name = path.file_name().ok_or_else(changed)?;
    let leaf = parent.pin_entry(name)?;
    let link = leaf.metadata()?.file_type().is_symlink();
    let followed = if link { Some(parent.open_file(name, Access::Metadata, true)?) } else { None };
    let meta = metadata(followed.as_ref().unwrap_or(&leaf))?;
    let entry = if link { super::file_revision(&leaf)? } else { meta.revision.clone() };
    check()?;
    check_private_identity(excluded, &meta.identity)?;
    let real = std::fs::canonicalize(path)?;
    check()?;
    let canonical_parent = Dir::open(real.parent().ok_or_else(changed)?)?;
    let canonical = canonical_parent.open_file(real.file_name().ok_or_else(changed)?, Access::Metadata, false)?;
    if !metadata(&canonical)?.same_version(&meta) || std::fs::canonicalize(path)? != real ||
        Dir::open(parent_path)?.identity != parent.identity || super::file_revision(&parent.pin_entry(name)?)? != entry ||
        (link && !metadata(&parent.open_file(name, Access::Metadata, true)?)?.same_version(&meta)) {
        return Err(changed());
    }
    Ok(DiagnosticIdentity { real, stamp: meta.stamp, entry, referent: meta.revision })
}

pub(crate) fn check_visit_access(file: &File, excluded: &Path) -> io::Result<()> {
    check_private_identity(Some(excluded), &metadata(file)?.identity)
}

/// Read-only metadata needs no save receipt, hash or writable-handle probe. Check the
/// no-follow leaf on the pinned parent and the version that actually supplied the bytes.
pub(crate) fn read_regular_snapshot<T>(path: &Path, excluded: Option<&Path>,
    read: impl FnOnce(&File) -> io::Result<T>) -> io::Result<Option<T>> {
    let target = match Target::pin(path, false) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        result => result?,
    };
    match target.dir.entry(target.name, false)? {
        Entry::Missing => return Ok(None),
        Entry::File => {}
        _ => return Err(Error::other("not a regular file")),
    }
    let file = target.dir.open_file(target.name, Access::Read, false)?;
    let before = metadata(&file)?;
    check_private_identity(excluded, &before.identity)?;
    let data = read(&file)?;
    if !metadata(&file)?.same_version(&before) ||
        !metadata(&target.dir.open_file(target.name, Access::Metadata, false)?)?.same_version(&before) {
        return Err(changed());
    }
    target.verify_parent()?;
    Ok(Some(data))
}

/// One part of a regular file that its owner may be appending to: as `read_regular_snapshot`, but growth is no
/// change. The size and the identity are of the opened file, so a caller sees a replacement between two parts.
pub(crate) fn read_regular_part(path: &Path, excluded: Option<&Path>,
    read: impl FnOnce(&File) -> io::Result<Vec<u8>>) -> io::Result<Option<FilePart>> {
    let target = match Target::pin(path, false) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        result => result?,
    };
    match target.dir.entry(target.name, false)? {
        Entry::Missing => return Ok(None),
        Entry::File => {}
        _ => return Err(Error::other("not a regular file")),
    }
    let file = target.dir.open_file(target.name, Access::Read, false)?;
    let identity = metadata(&file)?.identity;
    check_private_identity(excluded, &identity)?;
    let size = file.metadata()?.len();
    let bytes = read(&file)?;
    target.verify_parent()?;
    Ok(Some(FilePart { bytes, size, identity }))
}

pub(crate) struct FilePart {
    pub(crate) bytes: Vec<u8>,
    pub(crate) size: u64,
    pub(crate) identity: String,
}

fn read_checked_target<T>(target: Target<'_>, follow_links: bool, expected: Option<&str>, excluded: Option<&Path>,
    read: impl FnOnce(&File) -> io::Result<(T, String)>) -> io::Result<DiskRead<T>> {
    let for_export = target.for_export;
    target.check_private_slot(excluded)?;
    target.check_spelling()?;
    let link = match target.dir.entry(target.name, false)? {
        Entry::Missing => {
            target.verify_parent()?;
            return Ok(DiskRead::Missing(target.parent));
        }
        Entry::Other(reason) => return Ok(DiskRead::Other(reason)),
        Entry::Link if for_export => return Err(Error::other("export target is a symbolic link")),
        Entry::Link if !follow_links => return Ok(DiskRead::Other("not a regular file")),
        Entry::Link => {
            match target.dir.entry(target.name, true)? {
                Entry::File => {}
                Entry::Missing => return Ok(DiskRead::Other("dangling symbolic link")),
                Entry::Other(reason) => return Ok(DiskRead::Other(reason)),
                Entry::Link => return Ok(DiskRead::Other("not a regular file")),
            }
            true
        }
        Entry::File => false,
    };
    let file = target.dir.open_file(target.name, Access::Read, link)?;
    let before = metadata(&file)?;
    check_private_identity(excluded, &before.identity)?;
    if expected.is_some_and(|r| r != before.revision) { return Err(changed()) }
    if for_export { before.check_export()?; }
    let location = target.location(link, &before)?;
    let (data, content) = read(&file)?;
    let after = metadata(&file)?;
    if !before.same_version(&after) {
        return Err(Error::other("file changed while reading"));
    }
    let writable = target.bound_writable(link, &after, &location)?;
    let revision = after.revision.clone();
    let disk = target.revision(location, after, content, writable);
    Ok(DiskRead::File { data, revision, disk })
}

pub(crate) fn write_checked_disk(
    path: &Path,
    bytes: &[u8],
    expected: ExpectedDisk<'_>,
    max_read: u64,
    for_export: bool,
    allow_read_only: bool,
) -> io::Result<DiskFileRevision> {
    write_checked_chunks(path, std::iter::once(bytes), expected, for_export, allow_read_only, true, None,
        |file, content| Ok(digest_file(file, max_read)? == content))
}

/// Only this writer can pair a receipt with its original, immutable output bytes.
/// A matching receipt changes *how* we check the disk bytes, never whether we read them.
pub(crate) struct PublishedImage<C> { last: Option<(Arc<DiskFileRevision>, Vec<C>)> }

impl<C> Default for PublishedImage<C> {
    fn default() -> Self { Self { last: None } }
}

impl<C: AsRef<[u8]>> PublishedImage<C> {
    pub(crate) fn write(&mut self, path: &Path, chunks: Vec<C>, expected: &EditorExpected,
        max_read: u64, allow_read_only: bool, allow_in_place: bool, excluded: Option<&Path>, retain: bool) -> io::Result<Arc<DiskFileRevision>> {
        let prior = self.last.take();
        let image = match (&prior, expected) {
            (Some((disk, old)), EditorExpected::File(f)) if disk.as_ref() == f => Some(old),
            _ => None,
        };
        let disk = write_checked_chunks(path, chunks.iter().map(|c| c.as_ref()), expected.borrowed(),
            false, allow_read_only, allow_in_place, excluded, |file, content| match image {
                Some(parts) => same_bytes(file, max_read, parts),
                None => Ok(digest_file(file, max_read)? == content),
            })?;
        let disk = Arc::new(disk);
        if retain { self.last = Some((Arc::clone(&disk), chunks)); }
        Ok(disk)
    }
}

fn write_checked_chunks<'a>(path: &Path, chunks: impl Iterator<Item = &'a [u8]> + Clone,
    expected: ExpectedDisk<'_>, for_export: bool, allow_read_only: bool, allow_in_place: bool, excluded: Option<&Path>,
    bytes_match: impl FnOnce(&File, &str) -> io::Result<bool>,
) -> io::Result<DiskFileRevision> {
    let target = Target::pin(path, for_export).map_err(missing_or_switched)?;
    target.check_private_slot(excluded)?;
    target.check_spelling()?;
    match expected {
        ExpectedDisk::Missing { parent } => {
            if parent != target.parent {
                return Err(changed());
            }
            let (written, content) = target.stage(chunks, None, || { target.verify_parent()?; target.check_private_slot(excluded) })?;
            target.written_revision(&written, target.parent.clone(), content, false, 1)
        }
        ExpectedDisk::File { parent, location, identity, content, permissions, links } => {
            if parent != target.parent {
                return Err(changed());
            }
            let link = match target.dir.entry(target.name, false)? {
                Entry::File => false,
                Entry::Link if for_export => return Err(Error::other("export target is a symbolic link")),
                Entry::Link if target.dir.entry(target.name, true)? == Entry::File => true,
                _ => return Err(changed()),
            };
            let open_read = || target.dir.open_file(target.name, Access::Read, link).map_err(missing_or_switched);
            let read = open_read()?;
            let accepted = metadata(&read)?;
            check_private_identity(excluded, &accepted.identity)?;
            if for_export { accepted.check_export()?; }
            if accepted.links != links || accepted.identity != identity || target.location(link, &accepted)? != location {
                return Err(changed());
            }
            // Directory permission to rename over an existing file is not authority to write it.
            // Open without truncating, and bind every write to the observed permission.
            let writable = target.writable(link, &accepted)?;
            let can_write = writable.is_some();
            let read_only = accepted.read_only || !can_write;
            let denied = || Error::new(ErrorKind::PermissionDenied, "Permission denied: existing file is read-only");
            if accepted.permission_version(can_write) != permissions {
                return Err(if read_only && !allow_read_only && !for_export { denied() } else { changed() });
            }
            if read_only && (!allow_read_only || for_export) {
                return Err(denied());
            }
            let recheck = || {
                // Compare exact bytes late on the actual original handle, even on filesystems
                // where timestamps are coarse or writes defer their metadata updates.
                let observed = open_read()?;
                let meta = metadata(&observed)?;
                if !accepted.same_version(&meta) || !bytes_match(&observed, content)?
                    || !meta.same_version(&metadata(&observed)?)
                {
                    return Err(changed());
                }
                drop(observed);
                target.verify_parent()?;
                if target.dir.entry(target.name, false)? != if link { Entry::Link } else { Entry::File } {
                    return Err(changed());
                }
                let current = metadata(&open_read()?)?;
                if !accepted.same_version(&current) || target.location(link, &current)? != location {
                    return Err(changed());
                }
                if target.writable(link, &current)?.is_some() != can_write {
                    return Err(changed());
                }
                check_private_identity(excluded, &current.identity)
            };
            // A file whose owner or group a new one could not have is written in place, as Vim and Emacs do.
            let in_place = link || accepted.links > 1 || !for_export && !target.owner_can_stay(&accepted)?;
            let (written, written_content) = if in_place {
                let mut file = writable.ok_or_else(|| if link || accepted.links > 1 { denied() } else {
                    Error::new(ErrorKind::PermissionDenied,
                        "Permission denied: existing file is read-only, and a new one could not keep its owner or group")
                })?;
                if !allow_in_place { return Err(Error::other(InPlace)) }
                // Finish hashing before the final check; keep the in-place mutation window short.
                let mut hash = Sha256::new();
                for bytes in chunks.clone() { hash.update(bytes); }
                let content = hex_digest(&hash.finalize());
                recheck()?;
                file.seek(SeekFrom::Start(0))?;
                let incomplete = |e| Error::other(IncompleteWrite(e));
                let mut len = 0;
                for bytes in chunks {
                    file.write_all(bytes).map_err(incomplete)?;
                    len += bytes.len() as u64;
                }
                file.set_len(len).map_err(incomplete)?;
                file.sync_all().map_err(published("file durability unconfirmed"))?;
                (finish_write(file).map_err(published("could not finish the written file"))?, content)
            } else {
                // Retain the identity, not an open handle to the old file.
                drop(read);
                drop(writable);
                target.stage(chunks, Some(&accepted), recheck)?
            };
            target.written_revision(&written, location.to_owned(), written_content, link, links)
        }
    }
}

fn committed_meta(written: &File, links: u64) -> io::Result<Meta> {
    let meta = metadata(written).map_err(published("could not verify the written file"))?;
    if meta.links != links {
        return Err(published("unexpected final link count")(Error::other(format!("expected {links}, found {}", meta.links))));
    }
    Ok(meta)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn test_directory(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("edwin-checked-save-{}-{name}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        dir
    }

    #[test]
    fn diagnostic_receipt_distinguishes_replaced_links_to_the_same_inode() {
        use std::os::unix::fs::symlink;
        let dir = test_directory("diagnostic-replaced-link");
        let path = dir.join("link");
        fs::write(dir.join("a"), b"a").unwrap();
        fs::hard_link(dir.join("a"), dir.join("b")).unwrap();
        symlink("a", &path).unwrap();
        let before = diagnostic_identity(&path, None, || Ok(())).unwrap();
        symlink("b", dir.join("replacement")).unwrap();
        // Retarget after the worker pins the original entry. Both paths lead to exactly the
        // same regular-file revision, but neither a mixed nor the old receipt is valid.
        let swap = std::cell::Cell::new(true);
        assert!(diagnostic_identity(&path, None, || {
            if swap.replace(false) { fs::rename(dir.join("replacement"), &path)?; }
            Ok(())
        }).is_err());
        let after = diagnostic_identity(&path, None, || Ok(())).unwrap();
        assert_eq!(before.stamp, after.stamp);
        assert_eq!(before.referent, after.referent);
        assert_ne!(before.entry, after.entry);
        assert_eq!(before.real, dir.join("a").canonicalize().unwrap());
        assert_eq!(after.real, dir.join("b").canonicalize().unwrap());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn dired_compares_the_open_directory_before_exposing_names() {
        let dir = test_directory("listed-directory");
        fs::write(dir.join("note"), "").unwrap();
        assert!(DiredDirectory::open(&dir, Some("another directory")).is_err());
        let source = DiredDirectory::open(&dir, None).unwrap();
        let mut names = Vec::new();
        source.scan(10, |n, _| { names.push(n.to_owned()); Ok(()) }).unwrap();
        assert_eq!(names, [std::ffi::OsString::from("note")]);
        assert!(DiredDirectory::open(&dir, Some(&source.identity)).is_ok());
        drop(source);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn dired_limits_raw_names_before_inspecting_an_overflow_entry() {
        let dir = test_directory("listed-cap");
        for n in 0..4 { fs::write(dir.join(n.to_string()), "").unwrap(); }
        let source = DiredDirectory::open(&dir, None).unwrap();
        let mut count = 0;
        assert!(source.scan(2, |_, _| { count += 1; Ok(()) }).unwrap());
        assert_eq!(count, 2);
        assert!(!source.scan(4, |_, _| Ok(())).unwrap());
        drop(source);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn dired_page_metadata_comes_from_the_checked_parent_not_its_replacement() {
        let root = test_directory("listed-parent-swap");
        let path = root.join("tree");
        fs::create_dir(&path).unwrap();
        fs::write(path.join("note"), b"old").unwrap();
        let source = DiredDirectory::open(&path, None).unwrap();
        fs::rename(&path, root.join("old")).unwrap();
        fs::create_dir(&path).unwrap();
        fs::write(path.join("note"), b"replacement").unwrap();
        assert_eq!(source.row(OsStr::new("note")).unwrap().size, 3);
        assert!(DiredDirectory::open(&path, Some(&source.identity)).is_err());
        drop(source);
        fs::remove_dir_all(root).unwrap();
    }

    fn observe(path: &Path) -> DiskRead<()> {
        read_checked_disk(path, true, false, |file| Ok(((), digest_file(file, 1024)?))).unwrap()
    }

    fn revision(path: &Path) -> DiskFileRevision {
        let DiskRead::File { disk, .. } = observe(path) else { panic!("expected a file") };
        disk
    }

    fn expected(disk: &DiskFileRevision) -> ExpectedDisk<'_> {
        ExpectedDisk::File {
            parent: &disk.parent, location: &disk.location, identity: &disk.identity,
            content: &disk.content, permissions: &disk.permissions, links: disk.links,
        }
    }

    #[test]
    fn visited_rename_reports_an_intervening_same_length_write() {
        let root = test_directory("rename-edited");
        let (src, dst) = (root.join("source"), root.join("destination"));
        fs::write(&src, b"visited").unwrap();
        let parent = rename_destination(&dst, None).unwrap();
        let observed = revision(&src);
        fs::write(&src, b"changed").unwrap();
        // Distinct write times even on filesystems with coarse timestamps.
        fs::OpenOptions::new().write(true).open(&src).unwrap().set_modified(
            std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_600_000_000)).unwrap();
        assert!(rename_visited(&src, &dst, &parent, observed, None).is_err());
        assert_eq!(fs::read(&src).unwrap(), b"changed");
        assert!(!dst.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn visited_rename_moves_the_observed_file_only_and_returns_its_new_save_receipt() {
        let root = test_directory("visited-rename");
        let (src, dst) = (root.join("source"), root.join("destination"));
        fs::write(&src, b"visited").unwrap();
        let parent = rename_destination(&dst, None).unwrap();
        fs::write(&dst, b"other").unwrap();
        assert!(rename_destination(&dst, None).is_err());
        assert!(rename_visited(&src, &dst, &parent, revision(&src), None).is_err());
        assert_eq!(fs::read(&dst).unwrap(), b"other");
        fs::remove_file(&dst).unwrap();
        let stale = revision(&src);
        fs::rename(&src, root.join("original")).unwrap();
        fs::write(&src, b"visited").unwrap();
        assert!(rename_visited(&src, &dst, &parent, stale, None).is_err());
        assert!(!dst.exists());
        let outcome = rename_visited(&src, &dst, &parent, revision(&src), None).unwrap();
        assert!(outcome.durability_warning.is_none());
        assert!(!src.exists());
        assert_eq!(fs::read(&dst).unwrap(), b"visited");
        write_checked_disk(&dst, b"next save", expected(&outcome.revision), 1024, false, false).unwrap();
        assert_eq!(fs::read(&dst).unwrap(), b"next save");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn visited_rename_reports_a_late_source_parent_switch_without_rollback() {
        let root = test_directory("rename-late-parent");
        let (source_dir, displaced) = (root.join("from"), root.join("old-from"));
        fs::create_dir(&source_dir).unwrap();
        let (src, dst) = (source_dir.join("note"), root.join("destination"));
        fs::write(&src, b"visited").unwrap();
        let parent = rename_destination(&dst, None).unwrap();
        let old = src.clone();
        BEFORE_RENAME.set(Some(Box::new(move || {
            fs::rename(&source_dir, &displaced).unwrap();
            fs::create_dir(&source_dir).unwrap();
            fs::write(old, b"external").unwrap();
        })));
        let moved = rename_visited(&src, &dst, &parent, revision(&src), None);
        assert_eq!(fs::read(&dst).unwrap(), b"visited");
        assert_eq!(fs::read(&src).unwrap(), b"external");
        assert!(matches!(moved, Err(e) if e.to_string().contains("File moved")));
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn visited_rename_flushes_each_parent_even_if_one_sync_fails() {
        use std::{cell::RefCell, rc::Rc};
        for cross_directory in [false, true] {
            let root = test_directory(if cross_directory { "rename-two-syncs" } else { "rename-one-sync" });
            let to_dir = if cross_directory { root.join("to") } else { root.clone() };
            if cross_directory { fs::create_dir(&to_dir).unwrap(); }
            let (src, dst) = (root.join("source"), to_dir.join("destination"));
            fs::write(&src, b"visited").unwrap();
            let parent = rename_destination(&dst, None).unwrap();
            let from_id = Dir::open(&root).unwrap().identity;
            let to_id = Dir::open(&to_dir).unwrap().identity;
            let synced = Rc::new(RefCell::new(Vec::new()));
            let calls = Rc::clone(&synced);
            RENAME_SYNC.set(Some(Box::new(move |id| {
                let mut calls = calls.borrow_mut();
                calls.push(id.to_owned());
                if calls.len() == 1 { Err(Error::other("test directory flush failed")) } else { Ok(()) }
            })));
            let moved = rename_visited(&src, &dst, &parent, revision(&src), None);
            RENAME_SYNC.set(None);
            assert!(!src.exists());
            assert_eq!(fs::read(&dst).unwrap(), b"visited");
            assert_eq!(*synced.borrow(), if cross_directory { vec![to_id, from_id] } else { vec![to_id] });
            let moved = moved.unwrap();
            assert!(moved.durability_warning.as_deref().is_some_and(|s| s.contains("File moved, durability unconfirmed")));
            assert!(moved.revision == revision(&dst));
            fs::remove_dir_all(root).unwrap();
        }
    }

    #[test]
    fn visited_rename_refuses_links_and_a_vacant_name_in_a_redirected_parent() {
        use std::os::unix::fs::symlink;
        let root = test_directory("rename-alias");
        let (src, dir) = (root.join("file"), root.join("dir"));
        fs::write(&src, b"original").unwrap();
        fs::create_dir(&dir).unwrap();
        symlink(&dir, root.join("alias")).unwrap();
        let dst = root.join("alias/out");
        let parent = rename_destination(&dst, None).unwrap();
        let secret = dir.join("out");
        assert!(rename_destination(&dst, Some(&secret)).is_err());
        assert!(rename_visited(&src, &dst, &parent, revision(&src), Some(&secret)).is_err());
        let source_alias = root.join("source-alias");
        fs::hard_link(&src, &source_alias).unwrap();
        assert!(rename_visited(&src, &dst, &parent, revision(&src), Some(&source_alias)).is_err());
        symlink(&src, &dst).unwrap();
        assert!(rename_destination(&dst, None).is_err());
        assert!(rename_visited(&src, &dst, &parent, revision(&src), None).is_err());
        fs::remove_file(&dst).unwrap();
        symlink("does-not-exist", &dst).unwrap();
        assert!(rename_destination(&dst, None).is_err());
        fs::rename(&dir, root.join("old")).unwrap();
        fs::create_dir(&dir).unwrap();
        assert!(rename_visited(&src, &dst, &parent, revision(&src), None).is_err());
        assert_eq!(fs::read(src).unwrap(), b"original"); assert!(!dst.exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn project_reader_requires_the_listed_revision_before_invoking_the_byte_reader() {
        let dir = test_directory("project");
        let project = ProjectRoot::open(&dir).unwrap();
        let (first, second) = (project.path.join("first"), project.path.join("second"));
        fs::write(&first, "same").unwrap();
        fs::write(&second, "same").unwrap();
        let receipt = project.revision(&first).unwrap();
        assert!(project.read::<()>(&second, &receipt, |_| panic!("unexpected byte access")).is_err());
        assert!(matches!(project.read(&first, &receipt, |f| Ok(((), digest_file(f, 4)?))).unwrap(), DiskRead::File { .. }));
        drop(project);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn checked_receipt_never_authorizes_a_later_pathname_replacement() {
        let dir = test_directory("receipt");
        let path = dir.join("note.txt");
        fs::write(&path, "original").unwrap();
        let original = revision(&path);
        let receipt = write_checked_disk(&path, b"saved bytes", expected(&original), 1024, false, false).unwrap();
        assert_ne!(receipt.identity, original.identity, "a single-link write stages with atomic replacement");
        assert_eq!(receipt.stamp, revision(&path).stamp, "the receipt is for the bytes at commit");
        let later = dir.join("later");
        fs::write(&later, "external").unwrap();
        fs::rename(&later, &path).unwrap();
        let failed = write_checked_disk(&path, b"new edit", expected(&receipt), 1024, false, false);
        assert!(matches!(failed, Err(e) if e.to_string().contains("changed on disk")));
        assert_eq!(fs::read(&path).unwrap(), b"external");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn checked_replacing_save_reports_a_displaced_destination_after_commit() {
        let root = test_directory("replace-late-entry");
        let (path, old) = (root.join("note"), root.join("moved"));
        fs::write(&path, b"visited").unwrap();
        let visit = revision(&path);
        let (target, keep) = (path.clone(), old.clone());
        LINK_FALLBACK.set(true);
        BEFORE_REPLACE.set(Some(Box::new(move || {
            fs::rename(&target, keep).unwrap();
            fs::write(target, b"external").unwrap();
        })));
        let saved = write_checked_disk(&path, b"draft", expected(&visit), 1024, false, false);
        assert_eq!(fs::read(&path).unwrap(), b"draft");
        assert_eq!(fs::read(&old).unwrap(), b"visited");
        assert!(matches!(saved, Err(e) if e.get_ref().is_some_and(|e| e.is::<PublishedError>())));
        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn checked_replacing_save_gives_a_later_file_its_name_back() {
        let root = test_directory("replace-swap");
        let path = root.join("note");
        fs::write(&path, b"visited").unwrap();
        let visit = Arc::new(revision(&path));
        let (target, same) = (path.clone(), Arc::clone(&visit));
        // Another editor saves the same visited version after this one's last look at it.
        BEFORE_REPLACE.set(Some(Box::new(move || std::thread::spawn(move || {
            write_checked_disk(&target, b"the first save", expected(&same), 1024, false, false).unwrap();
        }).join().unwrap())));
        let error = write_checked_disk(&path, b"the second", expected(&visit), 1024, false, false).err().unwrap();
        assert!(!error.get_ref().is_some_and(|e| e.is::<PublishedError>()), "{error}");
        assert_eq!(fs::read(&path).unwrap(), b"the first save");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
        write_checked_disk(&path, b"again", expected(&revision(&path)), 1024, false, false).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"again");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn checked_read_refuses_an_old_pinned_parent_after_reading_its_bytes() {
        let root = test_directory("read-late-parent");
        let (parent, old) = (root.join("sub"), root.join("old"));
        fs::create_dir(&parent).unwrap();
        let path = parent.join("note");
        fs::write(&path, b"visited").unwrap();
        let read = read_checked_disk(&path, true, false, |file| {
            let digest = digest_file(file, 1024)?;
            fs::rename(&parent, &old)?;
            fs::create_dir(&parent)?;
            fs::write(&path, b"replacement")?;
            Ok(((), digest))
        });
        assert!(read.is_err(), "bytes from the old parent are no longer the visited file");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn checked_read_refuses_a_late_symlink_retarget_to_the_same_inode() {
        use std::os::unix::fs::symlink;
        let root = test_directory("read-retarget-link");
        let (path, original, alternate) = (root.join("alias"), root.join("first"), root.join("second"));
        fs::write(&original, b"visited").unwrap();
        fs::hard_link(&original, &alternate).unwrap();
        symlink(&original, &path).unwrap();
        let read = read_checked_disk(&path, true, false, |file| {
            let digest = digest_file(file, 1024)?;
            fs::remove_file(&path)?;
            symlink(&alternate, &path)?;
            Ok(((), digest))
        });
        assert!(read.is_err(), "a matching inode does not validate the retargeted alias");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn checked_create_never_follows_a_new_parent_or_replaces_a_new_entry() {
        let dir = test_directory("exclusive");
        let parent = dir.join("sub");
        fs::create_dir(&parent).unwrap();
        let path = parent.join("note.txt");
        let DiskRead::Missing(missing) = observe(&path) else { panic!("expected an absent entry") };
        fs::write(&path, "external").unwrap();
        let write = || write_checked_disk(&path, b"local", ExpectedDisk::Missing { parent: &missing }, 1024, false, false);
        assert!(write().is_err());
        assert_eq!(fs::read(&path).unwrap(), b"external");
        fs::rename(&parent, dir.join("old")).unwrap();
        fs::create_dir(&parent).unwrap();
        assert!(write().is_err());
        assert!(!path.exists());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn checked_links_preserve_the_visited_inode_and_refuse_a_dangling_entry() {
        use std::os::unix::fs::symlink;
        let dir = test_directory("links");
        let path = dir.join("note.txt");
        let alias = dir.join("alias");
        let DiskRead::Missing(missing) = observe(&alias) else { panic!("expected an absent entry") };
        symlink(&path, &alias).unwrap();
        assert!(matches!(observe(&alias), DiskRead::Other("dangling symbolic link")));
        assert!(write_checked_disk(&alias, b"wrong", ExpectedDisk::Missing { parent: &missing }, 1024, false, false).is_err());
        assert!(!path.exists());
        fs::write(&path, "old").unwrap();
        assert!(matches!(read_checked_disk(&alias, false, false, |file| Ok(((), digest_file(file, 1024)?))).unwrap(),
            DiskRead::Other("not a regular file")));
        let hard = dir.join("hard");
        fs::hard_link(&path, &hard).unwrap();
        let visit = revision(&alias);
        let wrote = write_checked_disk(&alias, b"alias write", expected(&visit), 1024, false, false).unwrap();
        assert_eq!(wrote.identity, visit.identity);
        assert_eq!(fs::read(&hard).unwrap(), b"alias write");
        fs::remove_file(&alias).unwrap();
        symlink(&hard, &alias).unwrap();
        assert!(write_checked_disk(&alias, b"retargeted", expected(&wrote), 1024, false, false).is_err());
        assert_eq!(fs::read(&hard).unwrap(), b"alias write");
        let visit = revision(&hard);
        let wrote = write_checked_disk(&hard, b"hard link write", expected(&visit), 1024, false, false).unwrap();
        assert_eq!(wrote.identity, visit.identity);
        assert_eq!(fs::read(&path).unwrap(), b"hard link write");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_save_keeps_the_group_and_what_cannot_be_kept_is_written_in_place() {
        use std::os::unix::fs::{fchown, MetadataExt, PermissionsExt};
        let dir = test_directory("owner");
        let path = dir.join("note.txt");
        fs::write(&path, "old").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o640)).unwrap();
        let mut groups = [0; 256];
        let n = unsafe { libc::getgroups(groups.len() as _, groups.as_mut_ptr()) };
        let own = fs::metadata(&path).unwrap().gid();
        // A build's user may be in one group only: then there is nothing to tell apart.
        if let Some(&group) = groups[..n.max(0) as usize].iter().find(|&&g| g != own && fchown(File::open(&path).unwrap(), None, Some(g)).is_ok()) {
            write_checked_disk(&path, b"new", expected(&revision(&path)), 1024, false, false).unwrap();
            let m = fs::metadata(&path).unwrap();
            assert_eq!((m.gid(), m.mode() & 0o777), (group, 0o640));
        }
        let target = Target::pin(&path, false).unwrap();
        let mut meta = metadata(&File::open(&path).unwrap()).unwrap();
        assert!(target.owner_can_stay(&meta).unwrap());
        if unsafe { libc::geteuid() } != 0 {
            meta.owner.0 += 1;
            assert!(!target.owner_can_stay(&meta).unwrap());
        }
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1, "the trial file is gone");
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_save_keeps_the_access_list_and_takes_none_from_the_directory() {
        use rustix::{fs::{getxattr, setxattr, XattrFlags}, io::Errno};
        use std::os::unix::fs::PermissionsExt;
        let dir = test_directory("access-list");
        let path = dir.join("note.txt");
        // Version 2; user::rw- user:NAMED:rw- group::--- mask::rw- other::---
        let list = |named: u32| {
            let mut v = 2u32.to_le_bytes().to_vec();
            for (tag, perm, id) in [(1u16, 6u16, u32::MAX), (2, 6, named), (4, 0, u32::MAX), (16, 6, u32::MAX), (32, 0, u32::MAX)] {
                v.extend(tag.to_le_bytes()); v.extend(perm.to_le_bytes()); v.extend(id.to_le_bytes());
            }
            v
        };
        let read = || { let mut v = vec![0; 1024]; getxattr(&path, "system.posix_acl_access", &mut v[..]).map(|n| v[..n].to_vec()) };
        let me = unsafe { libc::geteuid() };
        fs::write(&path, "old").unwrap();
        match setxattr(&path, "system.posix_acl_access", &list(me), XattrFlags::empty()) {
            Err(Errno::OPNOTSUPP) => return fs::remove_dir_all(dir).unwrap(),
            set => set.unwrap(),
        }
        write_checked_disk(&path, b"new", expected(&revision(&path)), 1024, false, false).unwrap();
        assert_eq!((fs::read(&path).unwrap(), read().unwrap()), (b"new".to_vec(), list(me)));
        fs::remove_file(&path).unwrap();
        fs::write(&path, "old").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o660)).unwrap();
        setxattr(&dir, "system.posix_acl_default", &list(me), XattrFlags::empty()).unwrap();
        write_checked_disk(&path, b"new", expected(&revision(&path)), 1024, false, false).unwrap();
        assert_eq!(read(), Err(Errno::NODATA));
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o660);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn checked_new_alias_since_visit_does_not_change_either_name() {
        let dir = test_directory("new-alias");
        let path = dir.join("source");
        let alias = dir.join("second-name");
        fs::write(&path, "visited").unwrap();
        let visit = revision(&path);
        fs::hard_link(&path, &alias).unwrap();
        let saved = write_checked_disk(&path, b"edited", expected(&visit), 1024, false, false);
        assert!(saved.is_err(), "a visit before the alias appeared did not authorize an in-place save");
        assert_eq!(fs::read(&alias).unwrap(), b"visited");
        assert_eq!(fs::read(&path).unwrap(), b"visited");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn checked_staging_is_private_through_final_validation() {
        use std::os::unix::fs::PermissionsExt;
        // Isolate process-global umask from all other tests.
        let Ok(mask) = std::env::var("EDWIN_TEST_STAGE_UMASK") else {
            for mask in ["000", "027", "777"] {
                assert!(std::process::Command::new(std::env::current_exe().unwrap())
                    .arg("checked_staging_is_private_through_final_validation").arg("--nocapture")
                    .env("EDWIN_TEST_STAGE_UMASK", mask).status().unwrap().success());
            }
            return;
        };
        let mask = u32::from_str_radix(&mask, 8).unwrap();
        let dir = test_directory("private-stage");
        unsafe { libc::umask(mask as _) };
        let path = dir.join("note");
        for (for_export, replacing) in [(false, false), (false, true), (true, false), (true, true)] {
            if replacing { fs::set_permissions(&path, fs::Permissions::from_mode(0o754)).unwrap(); }
            let target = Target::pin(&path, for_export).unwrap();
            let original = replacing.then(|| metadata(&File::open(&path).unwrap()).unwrap());
            target.stage(std::iter::once(b"draft".as_slice()), original.as_ref(), || {
                assert_eq!(path.exists(), replacing);
                for entry in fs::read_dir(&dir)? {
                    let entry = entry?;
                    if entry.path() == path { continue }
                    let m = entry.metadata()?;
                    assert!(m.is_dir() && m.permissions().mode() & 0o077 == 0,
                        "uncommitted data must not have a publicly traversable path");
                }
                Ok(())
            }).unwrap();
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                if replacing { 0o754 } else if for_export { 0o644 & !mask } else { 0o666 & !mask });
            assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
            if replacing { fs::remove_file(&path).unwrap(); }
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn checked_candidate_collision_and_destination_are_both_skipped() {
        let dir = test_directory("stage-names");
        let path = dir.join(platform::stage_name(1));
        let occupied = dir.join(platform::stage_name(2));
        fs::write(&occupied, "keep").unwrap();
        let target = Target::pin(&path, false).unwrap();
        let mut candidates = [1, 2, 3].into_iter();
        let (stage, file) = target.create_stage(0o600, || Ok(candidates.next().unwrap())).unwrap();
        assert!(!path.exists(), "staging must never reserve the target itself");
        stage.discard(&target.dir, file).unwrap();
        assert_eq!(fs::read(&occupied).unwrap(), b"keep");
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn checked_export_scans_both_absent_and_exact_names_through_final_validation() {
        let dir = test_directory("case-variants");
        let path = dir.join("out");
        let variant = dir.join("OUT");
        for present in [false, true] {
            if present { fs::write(&path, "original").unwrap(); }
            fs::write(&variant, "sibling").unwrap();
            let read = read_checked_disk(&path, false, true, |f| Ok(((), digest_file(f, 1024)?)));
            assert!(matches!(read, Err(e) if e.to_string().contains("case variant")));
            fs::remove_file(&variant).unwrap();
            let target = Target::pin(&path, true).unwrap();
            let original = present.then(|| metadata(&File::open(&path).unwrap()).unwrap());
            let written = target.stage(std::iter::once(b"new".as_slice()), original.as_ref(), || fs::write(&variant, "late"));
            assert!(matches!(written, Err(e) if e.to_string().contains("case variant")));
            assert_eq!(fs::read(&variant).unwrap(), b"late");
            if present { assert_eq!(fs::read(&path).unwrap(), b"original"); } else { assert!(!path.exists()); }
            fs::remove_file(&variant).unwrap();
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn checked_export_validates_leaf_and_permissions_before_read_or_write() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = test_directory("export-leaf");
        let path = dir.join("out");
        let link = dir.join("link");
        fs::write(&path, "original").unwrap();
        symlink(&path, &link).unwrap();
        let refuse = |path: &Path, reason: &str| {
            let read = read_checked_disk::<()>(path, true, true, |_| panic!("unexpected content read"));
            assert!(matches!(read, Err(e) if e.to_string().contains(reason)));
            let ordinary = revision(path);
            let write = write_checked_disk(path, b"wrong", expected(&ordinary), 1024, true, false);
            assert!(matches!(write, Err(e) if e.to_string().contains(reason)));
        };
        refuse(&link, "symbolic link");
        fs::remove_file(&link).unwrap();
        fs::hard_link(&path, &link).unwrap();
        refuse(&path, "multiple links");
        fs::remove_file(&link).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o666)).unwrap();
        refuse(&path, "unsafe export target permissions");
        assert_eq!(fs::read(&path).unwrap(), b"original");
        // Build sandboxes need not permit chmod +s. Exercise both set-id bits in the same
        // opened-metadata policy used before the content callback or stage creation.
        let mut sample = metadata(&File::open(&path).unwrap()).unwrap();
        for mode in [0o4644, 0o2644] {
            sample.mode = mode;
            assert!(matches!(sample.check_export(), Err(e) if e.to_string().contains("unsafe export target permissions")));
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn checked_final_permissions_checked_before_create_and_replace() {
        use std::os::unix::fs::PermissionsExt;
        let dir = test_directory("stage-mode-change");
        let path = dir.join("out");
        for replacing in [false, true] {
            if replacing { fs::write(&path, "original").unwrap(); }
            let target = Target::pin(&path, true).unwrap();
            let original = replacing.then(|| metadata(&File::open(&path).unwrap()).unwrap());
            let write = target.stage(std::iter::once(b"new".as_slice()), original.as_ref(), || {
                let stage = fs::read_dir(&dir)?.filter_map(Result::ok).map(|e| e.path()).find(|p| p.is_dir()).unwrap();
                fs::set_permissions(stage.join("data"), fs::Permissions::from_mode(0o601))
            });
            assert!(matches!(write, Err(e) if e.to_string().contains("staged file permissions changed")));
            if replacing { assert_eq!(fs::read(&path).unwrap(), b"original"); } else { assert!(!path.exists()); }
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn checked_inspecting_a_visitor_never_needs_to_open_its_contents_or_referent() {
        use std::os::unix::fs::{symlink, PermissionsExt};
        let dir = test_directory("inspect-visitor");
        let path = dir.join("visitor");
        let referent = dir.join("other");
        assert_eq!(entry_identity(&path).unwrap(), None);
        fs::write(&path, "visited").unwrap();
        let visit = revision(&path);
        fs::set_permissions(&path, fs::Permissions::from_mode(0)).unwrap();
        assert_eq!(entry_identity(&path).unwrap().as_ref(), Some(&visit.identity));
        fs::rename(&path, &referent).unwrap();
        symlink(&referent, &path).unwrap();
        assert!(matches!(entry_identity(&path), Err(e) if e.to_string().contains("symbolic link")));
        fs::remove_dir_all(dir).unwrap();
    }

    pub(crate) fn at_next_commit(force_link: bool, hook: impl FnOnce() + 'static) {
        LINK_FALLBACK.set(force_link);
        AFTER_COMMIT.set(Some(Box::new(hook)));
    }

    thread_local! {
        pub(super) static AFTER_COMMIT: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
        pub(super) static LINK_FALLBACK: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
        pub(super) static BEFORE_RENAME: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
        pub(super) static BEFORE_REPLACE: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
        pub(super) static RENAME_SYNC: std::cell::RefCell<Option<Box<dyn FnMut(&str) -> io::Result<()>>>> = const { std::cell::RefCell::new(None) };
    }

    #[test]
    fn checked_post_commit_link_cleanup_and_extra_links_require_reconciliation() {
        use std::os::unix::fs::MetadataExt;
        for fail_cleanup in [true, false] {
            let dir = test_directory(if fail_cleanup { "fallback-cleanup" } else { "final-links" });
            let path = dir.join("output");
            let DiskRead::Missing(missing) = observe(&path) else { panic!("expected missing") };
            let (root, output) = (dir.clone(), path.clone());
            at_next_commit(fail_cleanup, move || {
                if fail_cleanup {
                    // The fallback really linked the stage to the completed destination. Change
                    // the private cleanup entry; it must not delete an unrecognized object.
                    let stage = fs::read_dir(&root).unwrap().map(|e| e.unwrap().path()).find(|p| p.is_dir()).unwrap();
                    fs::rename(stage.join("data"), stage.join("retained")).unwrap();
                    fs::write(stage.join("data"), "other").unwrap();
                } else {
                    fs::hard_link(&output, root.join("extra")).unwrap();
                }
            });
            let written = write_checked_disk(&path, b"complete", ExpectedDisk::Missing { parent: &missing }, 1024, true, false);
            assert!(matches!(written, Err(e) if e.get_ref().is_some_and(|e| e.is::<PublishedError>())));
            assert_eq!(fs::read(&path).unwrap(), b"complete");
            assert_eq!(fs::metadata(&path).unwrap().nlink(), 2);
            fs::remove_dir_all(dir).unwrap();
        }
    }

    #[test]
    fn checked_directory_sync_unavailable_leaves_destination_untouched() {
        use std::os::unix::fs::PermissionsExt;
        if unsafe { libc::geteuid() } == 0 { return }
        let dir = test_directory("dir-sync");
        let path = dir.join("note");
        let DiskRead::Missing(missing) = observe(&path) else { panic!("expected missing") };
        // Search and write permit the rename; opening the directory for fsync fails.
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o300)).unwrap();
        let saved = write_checked_disk(&path, b"complete", ExpectedDisk::Missing { parent: &missing }, 1024, false, false);
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(!path.exists(), "an unavailable sync handle must refuse before publication");
        assert!(matches!(saved, Err(e) if e.kind() == ErrorKind::PermissionDenied));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn checked_directory_sync_uses_its_precommit_handle() {
        use std::os::unix::fs::PermissionsExt;
        if unsafe { libc::geteuid() } == 0 { return }
        let dir = test_directory("held-sync");
        let path = dir.join("note");
        let DiskRead::Missing(missing) = observe(&path) else { panic!("expected missing") };
        let parent = dir.clone();
        at_next_commit(false, move || fs::set_permissions(parent, fs::Permissions::from_mode(0o300)).unwrap());
        let saved = write_checked_disk(&path, b"complete", ExpectedDisk::Missing { parent: &missing }, 1024, false, false);
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        saved.unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"complete");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn checked_metadata_preflight_refuses_unpreservable_export_owner_and_group() {
        let dir = test_directory("owner-preflight");
        let path = dir.join("later");
        fs::write(&path, "original").unwrap();
        let target = Target::pin(&path, true).unwrap();
        let file = File::open(&path).unwrap();
        let mut original = metadata(&file).unwrap();
        let (uid, gid) = original.owner;
        // Most CI workers cannot chown a fixture. Vary the observed original owner, leaving
        // the staging filesystem and its actual uid/gid untouched.
        for owner in [(uid.wrapping_add(1), gid), (uid, gid.wrapping_add(1))] {
            original.owner = owner;
            let result = target.check_export_metadata(&original);
            assert!(matches!(result, Err(e) if e.to_string().contains("ownership")));
            assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        }
        assert_eq!(fs::read(&path).unwrap(), b"original");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn checked_existing_writable_save_requires_the_observed_permission_receipt() {
        use std::os::unix::fs::PermissionsExt;
        let root = test_directory("widened-permission");
        let path = root.join("note");
        fs::write(&path, b"visited").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        let visit = revision(&path);
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        let save = write_checked_disk(&path, b"draft", expected(&visit), 1024, false, false);
        assert!(save.is_err(), "widened permissions must not publish the text");
        assert_eq!(fs::read(&path).unwrap(), b"visited");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn checked_permission_requires_matching_consent_and_preserves_mode() {
        use std::os::unix::fs::PermissionsExt;
        let dir = test_directory("read-only");
        let path = dir.join("note.txt");
        fs::write(&path, "original").unwrap();
        let initial = revision(&path);
        fs::set_permissions(&path, fs::Permissions::from_mode(0o444)).unwrap();
        let denied = write_checked_disk(&path, b"unapproved", expected(&initial), 1024, false, false);
        assert!(matches!(denied, Err(e) if e.kind() == ErrorKind::PermissionDenied));
        assert!(write_checked_disk(&path, b"stale permission", expected(&initial), 1024, false, true).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"original");
        let observed = revision(&path);
        assert!(observed.read_only);
        let saved = write_checked_disk(&path, b"approved edit", expected(&observed), 1024, false, true).unwrap();
        assert!(saved == revision(&path), "the next save must see the actual writable state");
        assert_eq!(fs::read(&path).unwrap(), b"approved edit");
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o444);
        fs::remove_dir_all(dir).unwrap();
    }
}
