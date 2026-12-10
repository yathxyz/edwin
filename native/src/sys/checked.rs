//! Local editor saves authorize a particular directory entry and its original bytes. The polling
//! stamp is only for change notification; it cannot tell whether bytes were changed in place.
use sha2::{Digest, Sha256};
use std::ffi::OsStr;
use std::fs::File;
use std::io::{self, Error, ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};

#[cfg_attr(unix, path = "checked_unix.rs")]
#[cfg_attr(windows, path = "checked_windows.rs")]
mod platform;
use platform::{Dir, finish_write, metadata, prepare_stage};

pub(crate) struct DiskFileRevision {
    pub(crate) parent: String,
    pub(crate) location: String,
    pub(crate) identity: String,
    pub(crate) content: String,
    pub(crate) permissions: String,
    pub(crate) read_only: bool,
    pub(crate) stamp: String,
    pub(crate) links: u64,
    #[cfg(unix)]
    pub(crate) mode: u32,
}

pub(crate) enum DiskRead<T> {
    Missing(String),
    Other(&'static str),
    File { data: T, revision: String, disk: DiskFileRevision },
}

pub(crate) enum ExpectedDisk<'a> {
    Missing { parent: &'a str, replace_entry: bool },
    File { parent: &'a str, location: &'a str, identity: &'a str, content: &'a str, permissions: &'a str, replace_entry: bool },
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
    Read,
    Write,
    Stage { replacing: bool, materialize: bool },
}

struct Meta {
    identity: String,
    stamp: String,
    revision: String,
    #[cfg(windows)]
    change_time: i64,
    links: u64,
    #[cfg(unix)]
    owner: (u32, u32),
    #[cfg(unix)]
    mode: u32,
    read_only: bool,
}

impl Meta {
    fn same_version(&self, other: &Self) -> bool {
        #[cfg(windows)]
        if self.change_time != other.change_time {
            return false;
        }
        #[cfg(unix)]
        if self.mode != other.mode || self.owner != other.owner || self.links != other.links { return false; }
        self.revision == other.revision
    }

    fn permission_version(&self, writable: bool) -> String {
        #[cfg(unix)]
        return format!("{}:{:o}:{}:{}:{}:{writable}", self.revision, self.mode, self.owner.0, self.owner.1, self.read_only);
        #[cfg(windows)]
        return format!("{}:{}:{writable}", self.change_time, self.read_only);
    }
}

fn materializable(meta: &Meta) -> io::Result<()> {
    if meta.links != 1 { return Err(Error::other("target must be a single-link regular file")); }
    #[cfg(unix)]
    if meta.mode & 0o6002 != 0 { return Err(Error::other("unsafe target mode: set-ID or world-writable")); }
    if meta.read_only { return Err(Error::new(ErrorKind::PermissionDenied, "target is read-only")); }
    Ok(())
}

fn open_parent(path: &Path, materialize: bool) -> io::Result<Dir> {
    if !materialize { return Dir::open(path); }
    #[cfg(unix)]
    { Dir::open_canonical(path) }
    #[cfg(not(unix))]
    { Err(Error::new(ErrorKind::Unsupported, "cannot verify Unix target permissions on this host")) }
}

#[derive(Debug)]
pub(crate) struct PublishedError(Error);
impl std::fmt::Display for PublishedError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "output published; could not record its revision: {}", self.0)
    }
}
impl std::error::Error for PublishedError {}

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
        hash.update(&buf[..len]);
    }
    Ok(hex_digest(&hash.finalize()))
}

struct Target<'a> {
    path: &'a Path,
    dir: Dir,
    name: &'a OsStr,
    parent: String,
}

impl<'a> Target<'a> {
    fn pin(path: &'a Path, materialize: bool) -> io::Result<Self> {
        let name = path.file_name().filter(|name| path.as_os_str().as_encoded_bytes().ends_with(name.as_encoded_bytes()))
            .ok_or_else(|| Error::new(ErrorKind::InvalidInput, "missing file name"))?;
        let dir = open_parent(path.parent().unwrap(), materialize)?;
        let parent = format!("{}:{}", dir.identity, disk_digest(name.as_encoded_bytes()));
        Ok(Self { path, dir, name, parent })
    }

    fn require_exact_leaf(&self) -> io::Result<()> {
        #[cfg(unix)]
        { self.dir.require_exact_leaf(self.name) }
        #[cfg(not(unix))]
        { Err(ErrorKind::Unsupported.into()) }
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

    fn verify_parent(&self, materialize: bool) -> io::Result<()> {
        if open_parent(self.path.parent().unwrap(), materialize).map_err(missing_or_switched)?.identity != self.dir.identity {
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

    fn stage(&self, bytes: &[u8], original: Option<&Meta>, materialized_content: Option<&str>, recheck: impl FnOnce() -> io::Result<()>) -> io::Result<File> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let name = format!(".edwin-{}-{}~", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed));
        let name = OsStr::new(&name);
        let replacing = original.is_some();
        let materialize = materialized_content.is_some();
        let mut stage = self.dir.open_file(name, Access::Stage { replacing, materialize }, false)?;
        let result = (|| {
            stage.write_all(bytes)?;
            if let Some(original) = original.filter(|_| !materialize) {
                prepare_stage(&stage, original)?;
            }
            if !materialize || !replacing { stage.sync_all()?; }
            recheck()?;
            if let Some(content) = materialized_content {
                if let Some(old) = original {
                    // Private throughout the authority/content checks; install reviewed mode
                    // only for the final publication, not while building the staged output.
                    #[cfg(unix)]
                    platform::prepare_materialization(&stage, old)?;
                    stage.sync_all()?;
                }
                let staged = metadata(&stage)?;
                #[cfg(unix)]
                if original.is_some_and(|old| old.mode != staged.mode || old.owner != staged.owner) {
                    return Err(Error::other("could not preserve reviewed permissions"));
                }
                stage.seek(SeekFrom::Start(0))?;
                if staged.links != 1 || digest_file(&stage, bytes.len() as u64)? != content {
                    return Err(Error::other("staging file changed"));
                }
                if original.is_some() { self.require_exact_leaf()?; }
                self.verify_parent(true)?;
                if let Some(old) = original {
                    let current = metadata(&self.dir.open_file(self.name, Access::Read, false)?)?;
                    if !old.same_version(&current) || current.links != 1 { return Err(changed()); }
                }
                if !staged.same_version(&metadata(&stage)?) { return Err(Error::other("staging file changed")); }
            }
            // Replacement has an optimistic last check; there is no portable replace-if-same-inode
            // rename. Creation enforces exclusivity at publication, without following a new link.
            self.dir.publish(name, &stage, self.name, replacing).map_err(missing_or_switched)
        })();
        if result.is_err() {
            self.dir.discard(name, &stage);
        }
        result?;
        let written = finish_write(stage)?;
        self.dir.sync();
        Ok(written)
    }

    fn revision(&self, location: String, meta: Meta, content: String, writable: bool) -> DiskFileRevision {
        DiskFileRevision {
            parent: self.parent.clone(), location, content, read_only: meta.read_only || !writable,
            permissions: meta.permission_version(writable), identity: meta.identity, stamp: meta.stamp,
            links: meta.links,
            #[cfg(unix)]
            mode: meta.mode,
        }
    }
}

pub(crate) fn materialization_entry(path: &Path) -> io::Result<(&'static str, String, String)> {
    let target = Target::pin(path, true)?;
    let entry = target.dir.entry(target.name, false)?;
    if entry == Entry::File { target.require_exact_leaf()?; }
    target.verify_parent(true)?;
    let kind = match entry { Entry::Missing => "missing", Entry::File => "file", _ => "other" };
    Ok((kind, target.parent, target.dir.identity))
}

enum Inspection<'a> {
    Visit { follow_links: bool },
    Materialize { private: Option<&'a str> },
}

pub(crate) fn read_checked_disk<T>(
    path: &Path,
    follow_links: bool,
    read: impl FnOnce(&File) -> io::Result<(T, String)>,
) -> io::Result<DiskRead<T>> {
    inspect_disk(path, Inspection::Visit { follow_links }, read)
}

pub(crate) fn read_materialization<T>(path: &Path, private: Option<&str>, read: impl FnOnce(&File) -> io::Result<(T, String)>) -> io::Result<DiskRead<T>> {
    inspect_disk(path, Inspection::Materialize { private }, read)
}

fn inspect_disk<T>(path: &Path, policy: Inspection<'_>, read: impl FnOnce(&File) -> io::Result<(T, String)>) -> io::Result<DiskRead<T>> {
    let materialize = matches!(policy, Inspection::Materialize { .. });
    let target = Target::pin(path, materialize)?;
    let link = match target.dir.entry(target.name, false)? {
        Entry::Missing => {
            if materialize { target.verify_parent(true)?; }
            return Ok(DiskRead::Missing(target.parent));
        }
        Entry::Other(reason) => return Ok(DiskRead::Other(reason)),
        Entry::Link if !matches!(policy, Inspection::Visit { follow_links: true }) => return Ok(DiskRead::Other("not a regular file")),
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
    if materialize { target.require_exact_leaf()?; }
    let file = target.dir.open_file(target.name, Access::Read, link)?;
    let before = metadata(&file)?;
    if materialize { materializable(&before)?; }
    if let Inspection::Materialize { private: Some(id) } = policy {
        if id == before.identity { return Err(Error::new(ErrorKind::PermissionDenied, "Private file: access refused")); }
    }
    let location = target.location(link, &before)?;
    let (data, content) = read(&file)?;
    let after = metadata(&file)?;
    let writable = target.writable(link, &after)?.is_some();
    if !before.same_version(&after) {
        return Err(Error::other("file changed while reading"));
    }
    if materialize {
        target.require_exact_leaf()?;
        target.verify_parent(true)?;
        let current = metadata(&target.dir.open_file(target.name, Access::Read, false)?)?;
        if !current.same_version(&after) || current.links != 1 { return Err(changed()); }
        if !writable { return Err(Error::new(ErrorKind::PermissionDenied, "target is read-only")); }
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
    allow_read_only: bool,
) -> io::Result<DiskFileRevision> {
    let materialize = match &expected { ExpectedDisk::Missing { replace_entry, .. } | ExpectedDisk::File { replace_entry, .. } => *replace_entry };
    let target = Target::pin(path, materialize).map_err(missing_or_switched)?;
    let receipt_meta = |written: &File| metadata(written).map_err(|e| if materialize {
        Error::other(PublishedError(e))
    } else { e });
    match expected {
        ExpectedDisk::Missing { parent, .. } => {
            if parent != target.parent {
                return Err(changed());
            }
            let content = disk_digest(bytes);
            let written = target.stage(bytes, None, materialize.then_some(content.as_str()), || target.verify_parent(materialize))?;
            let meta = receipt_meta(&written)?;
            let writable = !meta.read_only;
            Ok(target.revision(target.parent.clone(), meta, content, writable))
        }
        ExpectedDisk::File { parent, location, identity, content, permissions, replace_entry } => {
            if parent != target.parent {
                return Err(changed());
            }
            let link = match target.dir.entry(target.name, false)? {
                Entry::File => false,
                Entry::Link if !replace_entry && target.dir.entry(target.name, true)? == Entry::File => true,
                _ => return Err(changed()),
            };
            if materialize { target.require_exact_leaf()?; }
            let open_read = || target.dir.open_file(target.name, Access::Read, link).map_err(missing_or_switched);
            let read = open_read()?;
            let accepted = metadata(&read)?;
            if materialize { materializable(&accepted)?; }
            if accepted.identity != identity || target.location(link, &accepted)? != location {
                return Err(changed());
            }
            // Directory permission to rename over an existing file is not authority to write it.
            // Open without truncating, and bind an explicit override to the observed permission.
            let writable = target.writable(link, &accepted)?;
            let can_write = writable.is_some();
            let read_only = accepted.read_only || !can_write;
            if (materialize || allow_read_only) && accepted.permission_version(can_write) != permissions {
                return Err(changed());
            }
            let denied = || Error::new(ErrorKind::PermissionDenied, "Permission denied: existing file is read-only");
            if read_only && (materialize || !allow_read_only) {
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
                target.verify_parent(materialize)?;
                if target.dir.entry(target.name, false)? != if link { Entry::Link } else { Entry::File } {
                    return Err(changed());
                }
                let current = metadata(&open_read()?)?;
                if !accepted.same_version(&current) || current.links != accepted.links || target.location(link, &current)? != location {
                    return Err(changed());
                }
                if target.writable(link, &current)?.is_some() != can_write {
                    return Err(changed());
                }
                Ok(())
            };
            let written_content = disk_digest(bytes);
            let written = if !replace_entry && (link || accepted.links > 1) {
                let mut file = writable.ok_or_else(denied)?;
                recheck()?;
                file.seek(SeekFrom::Start(0))?;
                file.write_all(bytes)?;
                file.set_len(bytes.len() as u64)?;
                file.sync_all()?;
                finish_write(file)?
            } else {
                // Some Windows filesystems will not replace an open destination, even if the
                // handle shared deletion. Retain the identity, not an open handle to the old file.
                drop(read);
                drop(writable);
                target.stage(bytes, Some(&accepted), materialize.then_some(written_content.as_str()), recheck)?
            };
            // Do not look up the path here. An intervening replacement isn't our written object.
            let meta = receipt_meta(&written)?;
            let writable = !meta.read_only;
            Ok(target.revision(location.to_owned(), meta, written_content, writable))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn test_directory(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("edwin-checked-save-{}-{name}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        dir.canonicalize().unwrap()
    }

    fn observe(path: &Path) -> DiskRead<()> {
        read_checked_disk(path, true, |file| Ok(((), digest_file(file, 1024)?))).unwrap()
    }

    fn revision(path: &Path) -> DiskFileRevision {
        let DiskRead::File { disk, .. } = observe(path) else { panic!("expected a file") };
        disk
    }

    fn expected(disk: &DiskFileRevision) -> ExpectedDisk<'_> {
        ExpectedDisk::File {
            parent: &disk.parent, location: &disk.location, identity: &disk.identity,
            content: &disk.content, permissions: &disk.permissions, replace_entry: false,
        }
    }

    #[test]
    fn checked_receipt_never_authorizes_a_later_pathname_replacement() {
        let dir = test_directory("receipt");
        let path = dir.join("note.txt");
        fs::write(&path, "original").unwrap();
        let original = revision(&path);
        let receipt = write_checked_disk(&path, b"saved bytes", expected(&original), 1024, false).unwrap();
        assert_ne!(receipt.identity, original.identity, "a single-link write stages with atomic replacement");
        assert_eq!(receipt.stamp, revision(&path).stamp, "the receipt is for the bytes at commit");
        let later = dir.join("later");
        fs::write(&later, "external").unwrap();
        fs::rename(&later, &path).unwrap();
        let failed = write_checked_disk(&path, b"new edit", expected(&receipt), 1024, false);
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
        let write = || write_checked_disk(&path, b"local", ExpectedDisk::Missing { parent: &missing, replace_entry: false }, 1024, false);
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
        assert!(write_checked_disk(&alias, b"wrong", ExpectedDisk::Missing { parent: &missing, replace_entry: false }, 1024, false).is_err());
        assert!(!path.exists());
        fs::write(&path, "old").unwrap();
        assert!(matches!(read_checked_disk(&alias, false, |file| Ok(((), digest_file(file, 1024)?))).unwrap(),
            DiskRead::Other("not a regular file")));
        let never_read = |_: &File| -> io::Result<((), String)> { panic!("must not read the referent") };
        assert!(matches!(read_materialization(&alias, None, never_read).unwrap(), DiskRead::Other(_)));
        let hard = dir.join("hard");
        fs::hard_link(&path, &hard).unwrap();
        assert!(read_materialization(&hard, None, never_read).is_err());
        let visit = revision(&alias);
        let wrote = write_checked_disk(&alias, b"alias write", expected(&visit), 1024, false).unwrap();
        assert_eq!(wrote.identity, visit.identity);
        assert_eq!(fs::read(&hard).unwrap(), b"alias write");
        fs::remove_file(&alias).unwrap();
        symlink(&hard, &alias).unwrap();
        assert!(write_checked_disk(&alias, b"retargeted", expected(&wrote), 1024, false).is_err());
        assert_eq!(fs::read(&hard).unwrap(), b"alias write");
        let visit = revision(&hard);
        let wrote = write_checked_disk(&hard, b"hard link write", expected(&visit), 1024, false).unwrap();
        assert_eq!(wrote.identity, visit.identity);
        assert_eq!(fs::read(&path).unwrap(), b"hard link write");
        let visit = revision(&hard);
        let entry = ExpectedDisk::File {
            parent: &visit.parent, location: &visit.location, identity: &visit.identity,
            content: &visit.content, permissions: &visit.permissions, replace_entry: true,
        };
        assert!(write_checked_disk(&hard, b"derived output", entry, 1024, false).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"hard link write");
        assert_eq!(fs::read(&hard).unwrap(), b"hard link write");
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    fn materialize(path: &Path, visit: &DiskFileRevision) -> io::Result<DiskFileRevision> {
        write_checked_disk(path, b"new", ExpectedDisk::File {
            parent: &visit.parent, location: &visit.location, identity: &visit.identity,
            content: &visit.content, permissions: &visit.permissions, replace_entry: true,
        }, 1024, false)
    }

    #[cfg(unix)]
    #[test]
    fn materialization_rechecks_writable_mode_and_preserves_a_reviewed_executable() {
        use std::os::unix::fs::PermissionsExt;
        let dir = test_directory("mode-change");
        let path = dir.join("out");
        fs::write(&path, "original").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        let visit = revision(&path);
        fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(materialize(&path, &visit).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"original");
        materialize(&path, &revision(&path)).unwrap();
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o7777, 0o755);
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn materialization_refuses_unsafe_modes_independently_of_the_caller() {
        use std::os::unix::fs::PermissionsExt;
        let dir = test_directory("unsafe-mode");
        let path = dir.join("out");
        fs::write(&path, "original").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o602)).unwrap();
        assert!(materialize(&path, &revision(&path)).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"original");
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn materialization_binds_the_canonical_parent_spelling_not_only_its_inode() {
        let dir = test_directory("parent-spelling");
        let parent = dir.join("reviewed");
        fs::create_dir(&parent).unwrap();
        let path = parent.join("out");
        fs::write(&path, "original").unwrap();
        let visit = revision(&path);
        let moved = dir.join("moved");
        fs::rename(&parent, &moved).unwrap();
        std::os::unix::fs::symlink(&moved, &parent).unwrap();
        assert!(materialize(&path, &visit).is_err());
        assert_eq!(fs::read(moved.join("out")).unwrap(), b"original");
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn materialization_creates_with_umasked_mode_and_no_replacement() {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let dir = test_directory("create-mode");
        let path = dir.join("out");
        let DiskRead::Missing(parent) = observe(&path) else { panic!("expected missing") };
        let reference = fs::OpenOptions::new().create_new(true).write(true).mode(0o644).open(dir.join("reference")).unwrap();
        let create = || write_checked_disk(&path, b"derived", ExpectedDisk::Missing { parent: &parent, replace_entry: true }, 1024, false);
        let receipt = create().unwrap();
        assert_eq!(receipt.mode, reference.metadata().unwrap().permissions().mode() & 0o7777);
        assert!(create().is_err());
        assert_eq!(fs::read(path).unwrap(), b"derived");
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
        let denied = write_checked_disk(&path, b"unapproved", expected(&initial), 1024, false);
        assert!(matches!(denied, Err(e) if e.kind() == ErrorKind::PermissionDenied));
        assert!(write_checked_disk(&path, b"stale permission", expected(&initial), 1024, true).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"original");
        let observed = revision(&path);
        assert!(observed.read_only);
        write_checked_disk(&path, b"approved edit", expected(&observed), 1024, true).unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"approved edit");
        assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o444);
        fs::remove_dir_all(dir).unwrap();
    }
}
