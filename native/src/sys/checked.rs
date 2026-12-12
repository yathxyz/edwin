//! Local editor saves authorize a particular directory entry and its original bytes. The polling
//! stamp is only for change notification; it cannot tell whether bytes were changed in place.
use sha2::{Digest, Sha256};
use std::ffi::OsStr;
use std::fs::File;
use std::io::{self, Error, ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

#[cfg_attr(unix, path = "checked_unix.rs")]
#[cfg_attr(windows, path = "checked_windows.rs")]
mod platform;
use platform::{Dir, finish_write, metadata, prepare_stage};

/// After a namespace commit, failures cannot be treated as permission to retry the write.
#[derive(Debug)]
pub(crate) struct PublishedError(&'static str, Error);

impl std::fmt::Display for PublishedError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "File was written; {}: {}. Reconcile with disk before retrying.", self.0, self.1)
    }
}
impl std::error::Error for PublishedError {}

fn published(step: &'static str) -> impl FnOnce(Error) -> Error {
    move |e| Error::other(PublishedError(step, e))
}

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
    #[cfg(unix)]
    Stage { mode: u32 },
}

struct Meta {
    identity: String,
    stamp: String,
    revision: String,
    #[cfg(windows)]
    change_time: i64,
    links: u64,
    #[cfg(unix)]
    mode: u32,
    #[cfg(unix)]
    owner: (u32, u32),
    read_only: bool,
}

impl Meta {
    fn check_export(&self) -> io::Result<()> {
        if self.links != 1 { return Err(Error::other("export target has multiple links")) }
        #[cfg(unix)]
        if self.mode & 0o6002 != 0 { return Err(Error::other("unsafe export target permissions (set-id or world-writable)")) }
        Ok(())
    }

    fn same_version(&self, other: &Self) -> bool {
        #[cfg(unix)]
        if self.mode != other.mode || self.owner != other.owner { return false }
        #[cfg(windows)]
        if self.change_time != other.change_time {
            return false;
        }
        self.links == other.links && self.revision == other.revision
    }

    fn permission_version(&self, writable: bool) -> String {
        #[cfg(unix)]
        { format!("{}:{}:{}:{}:{writable}", self.revision, self.mode, self.owner.0, self.owner.1) }
        #[cfg(windows)]
        { format!("{}:{}:{writable}", self.change_time, self.read_only) }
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
    let too_large = || Error::new(ErrorKind::FileTooLarge, format!("file exceeds {max_bytes} bytes"));
    if file.metadata()?.len() > max_bytes {
        return Err(too_large());
    }
    let mut read = file.take(max_bytes + 1);
    let mut hash = Sha256::new();
    let mut buf = [0; 64 * 1024];
    loop {
        let len = match read.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        if read.limit() == 0 {
            return Err(too_large());
        }
        copy.write_all(&buf[..len])?;
        hash.update(&buf[..len]);
    }
    Ok(hex_digest(&hash.finalize()))
}

struct Target<'a> {
    path: &'a Path,
    dir: Dir,
    name: &'a OsStr,
    parent: String,
    for_export: bool,
}

/// Absolute labels are presentation only. Walk each relative component from the pinned
/// root, without following a substitution at any level (including Windows reparse points).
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
        read_checked_target(Target::in_dir(path, false, self.parent(path)?)?, false, Some(expected), read)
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
        let disk = read_checked_target(target, false, Some(referent), read)?;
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
        // Bind a genuinely visited alias to its referent, even when both referents have a hard link
        // to the same inode. The canonical name is not trusted to supply the opened file's identity.
        let resolved = std::fs::canonicalize(self.path)?;
        let resolved_file = super::open_for_read(&resolved, false)?;
        if metadata(&resolved_file)?.identity != meta.identity {
            return Err(changed());
        }
        Ok(format!("{}:{}", self.parent, disk_digest(resolved.as_os_str().as_encoded_bytes())))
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
            #[cfg(windows)]
            Err(e) if matches!(e.raw_os_error(), Some(32 | 33)) => Ok(None), // sharing or lock violation
            Err(e) => Err(missing_or_switched(e)),
        }
    }

    fn stage_candidate<T>(&self, mut random: impl FnMut() -> io::Result<u64>,
        mut create: impl FnMut(&OsStr) -> io::Result<T>) -> io::Result<T> {
        loop {
            let name = platform::stage_name(random()?);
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

    fn check_export_metadata(&self, _original: &File, meta: &Meta) -> io::Result<()> {
        meta.check_export()?;
        #[cfg(unix)]
        {
            if self.dir.ordinary_stage_owner(meta.owner)? { return Ok(()) }
            // The group can depend on the directory, mount policy, or synthesized metadata.
            // Probe the same private path as the writer, but never write any output.
            let (stage, file) = self.create_stage(0o600, random_stage_name)?;
            let result = platform::check_stage_owner(&file, meta);
            stage.discard(&self.dir, file)?;
            result
        }
        #[cfg(windows)]
        self.stage_candidate(random_stage_name, |name| self.dir.check_export_owner(name, _original))
    }

    fn stage(&self, bytes: &[u8], original: Option<&Meta>, recheck: impl FnOnce() -> io::Result<()>) -> io::Result<File> {
        let replacing = original.is_some();
        let mode = if replacing { 0o600 } else if self.for_export { 0o644 } else { 0o666 };
        #[cfg(unix)]
        let sync_dir = self.dir.prepare_sync()?;
        let (stage, mut file) = self.create_stage(mode, random_stage_name)?;
        #[cfg(windows)]
        let mut stage = stage;
        let result = (|| {
            #[cfg(windows)]
            if self.for_export && replacing {
                stage.preserve_dacl(&self.dir.open_file(self.name, Access::Read, false)?)?;
            }
            // Unix creates the inode inside a pinned private directory, allowing the kernel to
            // apply the creation mode, ACL and umask without changing the process-wide mask.
            #[cfg(unix)]
            let intended_mode = match original { Some(m) => m.mode, None => metadata(&file)?.mode };
            file.write_all(bytes)?;
            if let Some(original) = original { prepare_stage(&file, original, self.for_export)?; }
            file.sync_all()?;
            let staged = metadata(&file)?;
            recheck()?;
            self.check_spelling()?;
            if self.for_export {
                // Enumeration can take time. Revalidate the actual parent and leaf after it.
                self.verify_parent()?;
                if let Some(original) = original {
                    if !original.same_version(&metadata(&self.dir.open_file(self.name, Access::Read, false)?)?) {
                        return Err(changed());
                    }
                }
            }
            let final_stage = metadata(&file)?;
            #[cfg(unix)]
            if final_stage.mode != intended_mode || (!replacing && final_stage.mode & !mode != 0) {
                return Err(Error::other("staged file permissions changed"));
            }
            if final_stage.links != 1 || !staged.same_version(&final_stage) { return Err(changed()) }
            // No portable replace-if-same-inode rename; the last existing-entry check is
            // optimistic. Creation never replaces another entry.
            stage.publish(&self.dir, &file, self.name, replacing).map_err(missing_or_switched)
        })();
        #[cfg(all(test, unix))]
        if result.is_ok() {
            tests::AFTER_COMMIT.with_borrow_mut(|hook| { if let Some(hook) = hook.take() { hook() } });
        }
        if let Err(e) = result { stage.discard(&self.dir, file)?; return Err(e) }
        stage.cleanup(&self.dir, &file).map_err(published("staging cleanup failed"))?;
        let written = finish_write(file).map_err(published("could not finish the written file"))?;
        #[cfg(unix)]
        sync_dir.sync_all().map_err(published("directory durability unconfirmed"))?;
        Ok(written)
    }

    fn revision(&self, location: String, meta: Meta, content: String, writable: bool) -> DiskFileRevision {
        DiskFileRevision {
            parent: self.parent.clone(), location, content, read_only: meta.read_only || !writable,
            permissions: meta.permission_version(writable), links: meta.links, identity: meta.identity, stamp: meta.stamp,
        }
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
    let mut opts = std::fs::OpenOptions::new();
    #[cfg(unix)]
    { use std::os::unix::fs::{MetadataExt, OpenOptionsExt}; opts.mode(m.mode() & 0o777); }
    std::io::copy(&mut fd, &mut opts.create_new(true).write(true).open(dst)?).map(|_| ())
}
pub(crate) use platform::entry_identity;
#[cfg(all(test, unix))]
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
    target.check_export_metadata(&file, &meta)
}

pub(crate) fn read_checked_disk<T>(
    path: &Path,
    follow_links: bool,
    for_export: bool,
    read: impl FnOnce(&File) -> io::Result<(T, String)>,
) -> io::Result<DiskRead<T>> {
    read_checked_target(Target::pin(path, for_export)?, follow_links, None, read)
}

pub(crate) struct DiagnosticIdentity {
    pub(crate) real: PathBuf,
    pub(crate) stamp: String,
    pub(crate) entry: String,
    pub(crate) referent: String,
}

fn diagnostic_real(path: &Path) -> io::Result<PathBuf> {
    let real = std::fs::canonicalize(path)?;
    #[cfg(windows)]
    let real = {
        // Check and return the spelling the editor actually uses, not just its \\?\ equivalent.
        use std::{ffi::OsString, path::{Component, Prefix}};
        let mut parts = real.components();
        let Some(Component::Prefix(prefix)) = parts.next() else { return Err(changed()) };
        let mut label = match prefix.kind() {
            Prefix::VerbatimDisk(drive) => OsString::from(format!("{}:", char::from(drive))),
            Prefix::VerbatimUNC(server, share) => {
                let mut unc = OsString::from("//"); unc.push(server); unc.push("/"); unc.push(share); unc
            }
            _ => return Err(changed()),
        };
        for part in parts {
            match part {
                Component::RootDir => {}
                Component::Normal(name) => { label.push("/"); label.push(name); }
                _ => return Err(changed()),
            }
        }
        PathBuf::from(label)
    };
    Ok(real)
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
    if let Some(excluded) = excluded { check_excluded(&meta.identity, excluded)?; }
    let real = diagnostic_real(path)?;
    check()?;
    let canonical_parent = Dir::open(real.parent().ok_or_else(changed)?)?;
    let canonical = canonical_parent.open_file(real.file_name().ok_or_else(changed)?, Access::Metadata, false)?;
    if !metadata(&canonical)?.same_version(&meta) || diagnostic_real(path)? != real ||
        Dir::open(parent_path)?.identity != parent.identity || super::file_revision(&parent.pin_entry(name)?)? != entry ||
        (link && !metadata(&parent.open_file(name, Access::Metadata, true)?)?.same_version(&meta)) {
        return Err(changed());
    }
    Ok(DiagnosticIdentity { real, stamp: meta.stamp, entry, referent: meta.revision })
}

fn check_excluded(identity: &str, excluded: &Path) -> io::Result<()> {
    match std::fs::canonicalize(excluded) {
        Ok(p) if entry_identity(&p)?.as_deref() == Some(identity) => Err(Error::other("Private file: access refused")),
        Ok(_) => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

pub(crate) fn check_visit_access(file: &File, excluded: &Path) -> io::Result<()> {
    check_excluded(&metadata(file)?.identity, excluded)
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
    if let Some(excluded) = excluded { check_excluded(&before.identity, excluded)?; }
    let data = read(&file)?;
    if !metadata(&file)?.same_version(&before) ||
        !metadata(&target.dir.open_file(target.name, Access::Metadata, false)?)?.same_version(&before) {
        return Err(changed());
    }
    target.verify_parent()?;
    Ok(Some(data))
}

fn read_checked_target<T>(target: Target<'_>, follow_links: bool, expected: Option<&str>,
    read: impl FnOnce(&File) -> io::Result<(T, String)>) -> io::Result<DiskRead<T>> {
    let for_export = target.for_export;
    target.check_spelling()?;
    let link = match target.dir.entry(target.name, false)? {
        Entry::Missing => return Ok(DiskRead::Missing(target.parent)),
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
    if expected.is_some_and(|r| r != before.revision) { return Err(changed()) }
    if for_export { before.check_export()?; }
    let location = target.location(link, &before)?;
    let (data, content) = read(&file)?;
    let after = metadata(&file)?;
    let writable = target.writable(link, &after)?.is_some();
    if !before.same_version(&after) {
        return Err(Error::other("file changed while reading"));
    }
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
    let target = Target::pin(path, for_export).map_err(missing_or_switched)?;
    target.check_spelling()?;
    match expected {
        ExpectedDisk::Missing { parent } => {
            if parent != target.parent {
                return Err(changed());
            }
            let content = disk_digest(bytes);
            let written = target.stage(bytes, None, || target.verify_parent())?;
            let meta = committed_meta(&written, 1)?;
            let writable = !meta.read_only;
            Ok(target.revision(target.parent.clone(), meta, content, writable))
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
            if for_export { accepted.check_export()?; }
            if accepted.links != links || accepted.identity != identity || target.location(link, &accepted)? != location {
                return Err(changed());
            }
            // Directory permission to rename over an existing file is not authority to write it.
            // Open without truncating, and bind an explicit override to the observed permission.
            let writable = target.writable(link, &accepted)?;
            let can_write = writable.is_some();
            let read_only = accepted.read_only || !can_write;
            if (allow_read_only || for_export) && accepted.permission_version(can_write) != permissions {
                return Err(changed());
            }
            let denied = || Error::new(ErrorKind::PermissionDenied, "Permission denied: existing file is read-only");
            if read_only && (!allow_read_only || for_export) {
                return Err(denied());
            }
            let recheck = || {
                // Compare exact bytes late on the actual original handle, even on filesystems
                // where timestamps are coarse or writes defer their metadata updates.
                let observed = open_read()?;
                let meta = metadata(&observed)?;
                if !accepted.same_version(&meta) || digest_file(&observed, max_read)? != content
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
                Ok(())
            };
            let written_content = disk_digest(bytes);
            let written = if link || accepted.links > 1 {
                let mut file = writable.ok_or_else(denied)?;
                recheck()?;
                file.seek(SeekFrom::Start(0))?;
                let incomplete = |e| Error::other(format!("In-place save may be incomplete: {e}; reconcile with disk before retrying"));
                file.write_all(bytes).map_err(incomplete)?;
                file.set_len(bytes.len() as u64).map_err(incomplete)?;
                file.sync_all().map_err(published("file durability unconfirmed"))?;
                finish_write(file).map_err(published("could not finish the written file"))?
            } else {
                // Some Windows filesystems will not replace an open destination, even if the
                // handle shared deletion. Retain the identity, not an open handle to the old file.
                drop(read);
                drop(writable);
                target.stage(bytes, Some(&accepted), recheck)?
            };
            // Do not look up the path here. An intervening replacement isn't our written object.
            let meta = committed_meta(&written, links)?;
            let writable = !meta.read_only;
            Ok(target.revision(location.to_owned(), meta, written_content, writable))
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

    #[cfg(unix)]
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

    #[cfg(unix)]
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

    #[cfg(unix)]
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

    #[cfg(unix)]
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
            target.stage(b"draft", original.as_ref(), || {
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
            let written = target.stage(b"new", original.as_ref(), || fs::write(&variant, "late"));
            assert!(matches!(written, Err(e) if e.to_string().contains("case variant")));
            assert_eq!(fs::read(&variant).unwrap(), b"late");
            if present { assert_eq!(fs::read(&path).unwrap(), b"original"); } else { assert!(!path.exists()); }
            fs::remove_file(&variant).unwrap();
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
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

    #[cfg(unix)]
    #[test]
    fn checked_final_permissions_checked_before_create_and_replace() {
        use std::os::unix::fs::PermissionsExt;
        let dir = test_directory("stage-mode-change");
        let path = dir.join("out");
        for replacing in [false, true] {
            if replacing { fs::write(&path, "original").unwrap(); }
            let target = Target::pin(&path, true).unwrap();
            let original = replacing.then(|| metadata(&File::open(&path).unwrap()).unwrap());
            let write = target.stage(b"new", original.as_ref(), || {
                let stage = fs::read_dir(&dir)?.filter_map(Result::ok).map(|e| e.path()).find(|p| p.is_dir()).unwrap();
                fs::set_permissions(stage.join("data"), fs::Permissions::from_mode(0o601))
            });
            assert!(matches!(write, Err(e) if e.to_string().contains("staged file permissions changed")));
            if replacing { assert_eq!(fs::read(&path).unwrap(), b"original"); } else { assert!(!path.exists()); }
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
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

    #[cfg(unix)]
    pub(crate) fn at_next_commit(force_link: bool, hook: impl FnOnce() + 'static) {
        LINK_FALLBACK.set(force_link);
        AFTER_COMMIT.set(Some(Box::new(hook)));
    }

    #[cfg(unix)]
    thread_local! {
        pub(super) static AFTER_COMMIT: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
        pub(super) static LINK_FALLBACK: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    }

    #[cfg(unix)]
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

    #[cfg(unix)]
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

    #[cfg(unix)]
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

    #[cfg(unix)]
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
            let result = target.check_export_metadata(&file, &original);
            assert!(matches!(result, Err(e) if e.to_string().contains("ownership")));
            assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        }
        assert_eq!(fs::read(&path).unwrap(), b"original");
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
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
        write_checked_disk(&path, b"approved edit", expected(&observed), 1024, false, true).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"approved edit");
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o444);
        fs::remove_dir_all(dir).unwrap();
    }
}
