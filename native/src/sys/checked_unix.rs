use super::{Access, Entry, Meta};
use std::ffi::{CString, OsStr};
use std::fs::{File, Permissions};
use std::io::{self, Error, ErrorKind};
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

pub(crate) fn entry_identity(path: &Path) -> io::Result<Option<String>> {
    match std::fs::symlink_metadata(path) {
        Ok(m) if m.is_file() => Ok(Some(format!("{}:{}", m.dev(), m.ino()))),
        Ok(_) => Err(Error::other("entry is a symbolic link or not a regular file")),
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => Ok(None),
        Err(e) => Err(e),
    }
}

pub(crate) fn stage_name(random: u64) -> String { format!(".edwin-{random:016x}~") }

pub(super) struct Stage {
    dir: Dir,
    name: CString,
}

const DATA: &std::ffi::CStr = c"data";

pub(super) struct Dir {
    file: File,
    pub(super) identity: String,
}

fn c_name(name: &OsStr) -> io::Result<CString> {
    CString::new(name.as_bytes()).map_err(|e| Error::new(ErrorKind::InvalidInput, e))
}

fn from_fd(fd: libc::c_int) -> io::Result<File> {
    if fd < 0 {
        return Err(Error::last_os_error());
    }
    // SAFETY: the successful open transfers ownership of this new descriptor.
    Ok(unsafe { File::from_raw_fd(fd) })
}

fn dired_row_at(fd: BorrowedFd<'_>, name: &OsStr) -> io::Result<super::DiredRow> {
    use rustix::fs::{statat, readlinkat, AtFlags, FileType, Stat};
    use std::os::unix::ffi::OsStringExt;
    let name = c_name(name)?;
    let st = statat(fd, name.as_c_str(), AtFlags::SYMLINK_NOFOLLOW)?;
    let ty = |st: &Stat| FileType::from_raw_mode(st.st_mode as _);
    let kind = match ty(&st) {
        FileType::Directory => "dir", FileType::RegularFile => "file", FileType::Symlink => "link", _ => "other",
    };
    let stamp = |st: &Stat| super::super::unix::listed_stamp_parts(
        st.st_dev as u64, st.st_ino as u64, st.st_size as u64,
        (st.st_mtime as i64, st.st_mtime_nsec as i64), (st.st_ctime as i64, st.st_ctime_nsec as i64), ty(st) == FileType::Directory);
    let (target, referent) = if kind == "link" {
        (readlinkat(fd, name.as_c_str(), Vec::new()).ok().map(|s| std::ffi::OsString::from_vec(s.into_bytes())),
         statat(fd, name.as_c_str(), AtFlags::empty()).ok())
    } else { (None, None) };
    Ok(super::DiredRow { kind, revision: stamp(&st), size: st.st_size as u64, mode: (st.st_mode & 0o7777) as i32,
        mtime: st.st_mtime as f64 * 1000.0 + (st.st_mtime_nsec / 1_000_000) as f64, target,
        dir: referent.as_ref().is_some_and(|r| ty(r) == FileType::Directory), referent: referent.as_ref().map(stamp) })
}

pub(crate) fn dired_entry(path: &Path) -> io::Result<super::DiredRow> {
    dired_row_at(rustix::fs::CWD, path.as_os_str())
}

impl Dir {
    pub(super) fn dired_stamp(&self) -> io::Result<String> { Ok(super::super::dired_stamp(&self.file.metadata()?)) }

    pub(super) fn pin_entry(&self, name: &OsStr) -> io::Result<File> {
        #[cfg(target_os = "linux")]
        let flags = libc::O_PATH | libc::O_NOFOLLOW;
        #[cfg(target_os = "macos")]
        let flags = libc::O_EVTONLY | libc::O_SYMLINK;
        let name = c_name(name)?;
        // The metadata descriptor names the link itself, not its target.
        from_fd(unsafe { libc::openat(self.file.as_raw_fd(), name.as_ptr(), flags | libc::O_NONBLOCK | libc::O_CLOEXEC) })
    }

    #[cfg(not(target_os = "linux"))]
    pub(super) fn listed_stamp(&self, name: &OsStr) -> io::Result<String> {
        Ok(super::super::listed_revision(&self.pin_entry(name)?.metadata()?))
    }

    #[cfg(not(target_os = "linux"))]
    pub(super) fn rename_listed(&self, name: &OsStr, _entry: &str, dst: &Path) -> io::Result<()> {
        let (src, dst) = (c_name(name)?, c_name(dst.as_os_str())?);
        #[cfg(target_os = "macos")]
        if unsafe { libc::renameatx_np(self.file.as_raw_fd(), src.as_ptr(), libc::AT_FDCWD, dst.as_ptr(), libc::RENAME_EXCL) } == 0 { return Ok(()) }
        Err(Error::last_os_error())
    }
    pub(super) fn move_file(&self, name: &OsStr, expected: &super::Meta, target: &Dir, dest: &OsStr) -> io::Result<()> {
        let (src, dst) = (c_name(name)?, c_name(dest)?);
        if !metadata(&self.open_file(name, Access::Metadata, false)?)?.same_version(expected) { return Err(super::changed()) }
        // Both parents are pinned descriptors. Never emulate no-replace with check-then-rename.
        #[cfg(test)]
        super::tests::BEFORE_RENAME.with_borrow_mut(|hook| if let Some(hook) = hook.take() { hook() });
        #[cfg(target_os = "linux")]
        let result = unsafe { libc::syscall(libc::SYS_renameat2, self.file.as_raw_fd(), src.as_ptr(),
            target.file.as_raw_fd(), dst.as_ptr(), libc::RENAME_NOREPLACE) };
        #[cfg(target_os = "macos")]
        let result = unsafe { libc::renameatx_np(self.file.as_raw_fd(), src.as_ptr(), target.file.as_raw_fd(), dst.as_ptr(), libc::RENAME_EXCL) };
        if result == 0 { Ok(()) } else { Err(Error::last_os_error()) }
    }
    pub(super) fn try_clone(&self) -> io::Result<Self> {
        Ok(Self { file: self.file.try_clone()?, identity: self.identity.clone() })
    }

    pub(super) fn child(&self, name: &OsStr) -> io::Result<Self> {
        use rustix::fs::{openat, Mode, OFlags};
        let file = File::from(openat(&self.file, name, OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC, Mode::empty())?);
        let m = file.metadata()?;
        Ok(Self { file, identity: format!("{}:{}", m.dev(), m.ino()) })
    }

    pub(super) fn open(path: &Path) -> io::Result<Self> {
        let name = c_name(path.as_os_str())?;
        #[cfg(target_os = "linux")]
        let search = libc::O_PATH;
        #[cfg(target_os = "macos")]
        let search = libc::O_SEARCH;
        // SAFETY: name is NUL terminated, and no create flag is set.
        let file = from_fd(unsafe { libc::open(name.as_ptr(), search | libc::O_DIRECTORY | libc::O_CLOEXEC) })?;
        let m = file.metadata()?;
        Ok(Self { file, identity: format!("{}:{}", m.dev(), m.ino()) })
    }

    fn stat(&self, name: &std::ffi::CStr, follow: bool) -> io::Result<libc::stat> {
        let mut st = std::mem::MaybeUninit::uninit();
        let flags = if follow { 0 } else { libc::AT_SYMLINK_NOFOLLOW };
        // SAFETY: the descriptor stays live, name is NUL terminated and fstatat initializes st on success.
        if unsafe { libc::fstatat(self.file.as_raw_fd(), name.as_ptr(), st.as_mut_ptr(), flags) } != 0 {
            return Err(Error::last_os_error());
        }
        Ok(unsafe { st.assume_init() })
    }

    pub(super) fn entry(&self, name: &OsStr, follow: bool) -> io::Result<Entry> {
        match self.stat(&c_name(name)?, follow) {
            Ok(st) => Ok(match st.st_mode & libc::S_IFMT {
                libc::S_IFREG => Entry::File,
                libc::S_IFLNK => Entry::Link,
                libc::S_IFDIR => Entry::Other("is a directory"),
                _ => Entry::Other("not a regular file"),
            }),
            Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => Ok(Entry::Missing),
            Err(e) => Err(e),
        }
    }

    fn kind(st: &libc::stat) -> &'static str {
        match st.st_mode & libc::S_IFMT {
            libc::S_IFDIR => "dir", libc::S_IFLNK => "link", libc::S_IFREG => "file", _ => "other",
        }
    }

    pub(super) fn kind_at(&self, name: &OsStr, follow: bool) -> io::Result<&'static str> {
        Ok(Self::kind(&self.stat(&c_name(name)?, follow)?))
    }

    pub(super) fn dired_row(&self, name: &OsStr) -> io::Result<super::DiredRow> {
        dired_row_at(self.file.as_fd(), name)
    }

    pub(super) fn each_name(&self, mut visit: impl FnMut(&OsStr, Option<&'static str>) -> io::Result<bool>) -> io::Result<()> {
        use rustix::fs::FileType;
        // Opening "." grants read access separately from the ordinary search-only parent pin.
        let fd = rustix::fs::openat(&self.file, c".", rustix::fs::OFlags::RDONLY | rustix::fs::OFlags::DIRECTORY |
            rustix::fs::OFlags::CLOEXEC, rustix::fs::Mode::empty())?;
        for entry in rustix::fs::Dir::new(fd)? {
            let entry = entry?;
            let kind = match entry.file_type() {
                FileType::Directory => Some("dir"), FileType::Symlink => Some("link"), FileType::RegularFile => Some("file"),
                FileType::Unknown => None, _ => Some("other"),
            };
            if !visit(OsStr::from_bytes(entry.file_name().to_bytes()), kind)? { break }
        }
        Ok(())
    }

    pub(super) fn open_file(&self, name: &OsStr, access: Access, follow: bool) -> io::Result<File> {
        let name = c_name(name)?;
        let (access, mode): (_, libc::c_uint) = match access {
            #[cfg(target_os = "linux")]
            Access::Metadata => (libc::O_PATH, 0),
            #[cfg(target_os = "macos")]
            Access::Metadata => (libc::O_EVTONLY, 0),
            Access::Read => (libc::O_RDONLY, 0),
            Access::Write => (libc::O_RDWR, 0),
            Access::Stage { mode } => (libc::O_RDWR | libc::O_CREAT | libc::O_EXCL, mode),
        };
        let flags = access | libc::O_CLOEXEC | libc::O_NOCTTY | libc::O_NONBLOCK | if follow { 0 } else { libc::O_NOFOLLOW };
        // SAFETY: the descriptor stays live and name is NUL terminated. The mode is promoted for varargs.
        from_fd(unsafe { libc::openat(self.file.as_raw_fd(), name.as_ptr(), flags, mode) })
    }

    fn is_stage(&self, name: &std::ffi::CStr, stage: &File) -> io::Result<bool> {
        let entry = self.stat(name, false)?;
        let fd = stage.metadata()?;
        Ok(entry.st_dev as u64 == fd.dev() && entry.st_ino as u64 == fd.ino())
    }

    fn remove_created_dir(&self, name: &std::ffi::CStr, created: &libc::stat) -> io::Result<()> {
        let now = self.stat(name, false)?;
        if (now.st_dev, now.st_ino) != (created.st_dev, created.st_ino) {
            return Err(Error::other("staging directory changed; not removed"));
        }
        Ok(rustix::fs::unlinkat(&self.file, name, rustix::fs::AtFlags::REMOVEDIR)?)
    }

    pub(super) fn create_stage(&self, name: &OsStr, mode: u32) -> io::Result<(Stage, File)> {
        use rustix::fs::{mkdirat, openat, Mode, OFlags};
        let name = c_name(name)?;
        mkdirat(&self.file, &*name, Mode::RWXU)?;
        // mkdirat doesn't return a handle. Record the identity before any fallible open or
        // permission repair; don't clean up another user's entry if the name was switched.
        let created = self.stat(&name, false)?;
        if created.st_mode & libc::S_IFMT != libc::S_IFDIR || created.st_uid != unsafe { libc::geteuid() } {
            return Err(Error::other("staging directory changed"));
        }
        #[cfg(target_os = "linux")]
        let access = OFlags::PATH;
        #[cfg(target_os = "macos")]
        let access = OFlags::from_bits_retain(libc::O_EVTONLY as _);
        let file = match openat(&self.file, &*name, access | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC, Mode::empty()) {
            Ok(fd) => File::from(fd),
            Err(e) => { self.remove_created_dir(&name, &created)?; return Err(e.into()) }
        };
        // Keep the pin alive even while handling an error (the unlinked inode must not be reused).
        let dir = Dir { file, identity: format!("{}:{}", created.st_dev, created.st_ino) };
        let open = || -> io::Result<File> {
            #[cfg(test)]
            STAGE_OPENED.with_borrow_mut(|hook| if let Some(hook) = hook.take() { hook() });
            let file = &dir.file;
            let m = file.metadata()?;
            if (m.dev(), m.ino()) != (created.st_dev as u64, created.st_ino as u64) || m.uid() != created.st_uid || m.mode() & 0o077 != 0 {
                return Err(Error::other("could not secure staging directory"));
            }
            if m.mode() & 0o700 != 0o700 {
                repair_owner_access(file, m.mode() & 0o7000 | 0o700)?;
                if file.metadata()?.mode() & 0o777 != 0o700 {
                    return Err(Error::other("could not secure staging directory"));
                }
            }
            dir.open_file(OsStr::from_bytes(DATA.to_bytes()), Access::Stage { mode }, false)
        };
        match open() {
            Ok(data) => Ok((Stage { dir, name }, data)),
            Err(e) => { self.remove_created_dir(&name, &created)?; Err(e) }
        }
    }

    pub(super) fn ordinary_stage_owner(&self, owner: (u32, u32)) -> io::Result<bool> {
        // Both usual Unix group policies yield the requested group. Otherwise use the kernel's
        // actual choice; guessing from the setgid bit alone is wrong on grpid mounts.
        Ok(owner == unsafe { (libc::geteuid(), libc::getegid()) } && self.file.metadata()?.gid() == owner.1)
    }

    fn open_for_sync(&self) -> io::Result<File> {
        let fd = rustix::fs::openat(&self.file, c".", rustix::fs::OFlags::RDONLY | rustix::fs::OFlags::DIRECTORY |
            rustix::fs::OFlags::CLOEXEC, rustix::fs::Mode::empty())?;
        Ok(File::from(fd))
    }

    pub(super) fn prepare_sync(&self) -> io::Result<File> {
        let dir = self.open_for_sync()?;
        dir.sync_all()?;
        Ok(dir)
    }

    pub(super) fn sync_rename(&self) -> io::Result<()> {
        #[cfg(test)]
        super::tests::RENAME_SYNC.with_borrow_mut(|hook| {
            if let Some(hook) = hook { hook(&self.identity)?; }
            Ok::<_, Error>(())
        })?;
        self.open_for_sync()?.sync_all()
    }
}

fn repair_owner_access(dir: &File, mode: u32) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    #[cfg(target_os = "linux")]
    {
        // fchmod cannot operate on O_PATH. AT_EMPTY_PATH (or the kernel's descriptor symlink
        // on older systems) changes the pinned directory, never a freshly resolved stage name.
        if unsafe { libc::fchmodat(dir.as_raw_fd(), c"".as_ptr(), mode, libc::AT_EMPTY_PATH) } == 0 { return Ok(()) }
        let e = Error::last_os_error();
        if !matches!(e.raw_os_error(), Some(libc::EINVAL | libc::ENOSYS | libc::ENOENT | libc::EOPNOTSUPP)) { return Err(e) }
        std::fs::set_permissions(format!("/proc/self/fd/{}", dir.as_raw_fd()), Permissions::from_mode(mode))
    }
    #[cfg(not(target_os = "linux"))]
    dir.set_permissions(Permissions::from_mode(mode))
}

impl Stage {
    fn remove_directory(&self, parent: &Dir) -> io::Result<()> {
        if !parent.is_stage(&self.name, &self.dir.file)? { return Err(Error::other("staging directory changed")) }
        Ok(rustix::fs::unlinkat(&parent.file, &*self.name, rustix::fs::AtFlags::REMOVEDIR)?)
    }

    pub(super) fn publish(&self, parent: &Dir, stage: &File, dest: &OsStr, original: Option<&Meta>) -> io::Result<()> {
        let dest = c_name(dest)?;
        if !self.dir.is_stage(DATA, stage)? {
            return Err(super::changed());
        }
        let src = self.dir.file.as_raw_fd();
        let dir = parent.file.as_raw_fd();
        let Some(original) = original else {
            if use_exclusive_rename() {
                // Try a native no-replace rename first (works on filesystems without hard links).
                // SAFETY: relative NUL-terminated names and a live directory descriptor.
                #[cfg(target_os = "linux")]
                let result = unsafe { libc::syscall(libc::SYS_renameat2, src, DATA.as_ptr(), dir, dest.as_ptr(), libc::RENAME_NOREPLACE) };
                #[cfg(target_os = "macos")]
                let result = unsafe { libc::renameatx_np(src, DATA.as_ptr(), dir, dest.as_ptr(), libc::RENAME_EXCL) };
                if result == 0 {
                    return Ok(());
                }
                let e = Error::last_os_error();
                if !matches!(e.raw_os_error(), Some(libc::ENOSYS | libc::EINVAL | libc::EOPNOTSUPP)) {
                    return Err(e);
                }
            }
            // linkat never replaces or follows the destination entry. Publish the completed inode
            // first, then retire only our own staging entry.
            // SAFETY: relative NUL-terminated names and a live directory descriptor.
            if unsafe { libc::linkat(src, DATA.as_ptr(), dir, dest.as_ptr(), 0) } != 0 {
                return Err(Error::last_os_error());
            }
            return Ok(());
        };
        #[cfg(test)]
        super::tests::BEFORE_REPLACE.with_borrow_mut(|hook| if let Some(hook) = hook.take() { hook() });
        #[cfg(target_os = "linux")]
        if use_exclusive_rename() {
            if let Some(result) = self.exchange(parent, stage, &dest, original) { return result }
        }
        #[cfg(not(target_os = "linux"))]
        let _ = original;
        // SAFETY: both names are NUL terminated, relative to the live directory descriptor.
        if unsafe { libc::renameat(src, DATA.as_ptr(), dir, dest.as_ptr()) } != 0 {
            return Err(Error::last_os_error());
        }
        Ok(())
    }

    /// Swap the new file with the one at DEST, to see which one that was: any but ORIGINAL came after the last
    /// check and is swapped back. None where the file system has no such rename.
    #[cfg(target_os = "linux")]
    fn exchange(&self, parent: &Dir, stage: &File, dest: &std::ffi::CStr, original: &Meta) -> Option<io::Result<()>> {
        use rustix::{fs::{AtFlags, RenameFlags, renameat_with, unlinkat}, io::Errno};
        let swap = || renameat_with(&self.dir.file, DATA, &parent.file, dest, RenameFlags::EXCHANGE);
        match swap() {
            Ok(()) => {}
            Err(Errno::NOSYS | Errno::INVAL | Errno::OPNOTSUPP) => return None,
            Err(e) => return Some(Err(e.into())),
        }
        // The swap itself changes the change time, so that is left out.
        let expected = |m: Meta| m.stamp == original.stamp && m.mode == original.mode && m.owner == original.owner;
        if self.dir.open_file(OsStr::from_bytes(DATA.to_bytes()), Access::Metadata, false).and_then(|f| metadata(&f)).is_ok_and(expected) {
            return Some(unlinkat(&self.dir.file, DATA, AtFlags::empty())
                .map_err(|e| super::published("the replaced file could not be removed")(e.into())));
        }
        let lost = super::published("another program's file is in the staging directory");
        Some(match swap().map_err(Error::from).and_then(|()| self.dir.is_stage(DATA, stage)) {
            Ok(true) => Err(super::changed()),
            Ok(false) => Err(lost(super::changed())),
            Err(e) => Err(lost(e)),
        })
    }

    pub(super) fn discard(self, parent: &Dir, file: File) -> io::Result<()> {
        self.cleanup(parent, &file)
    }

    pub(super) fn cleanup(&self, parent: &Dir, file: &File) -> io::Result<()> {
        match self.dir.is_stage(DATA, file) {
            Ok(true) => rustix::fs::unlinkat(&self.dir.file, DATA, rustix::fs::AtFlags::empty())?,
            Ok(false) => return Err(Error::other("staging entry changed; not removed")),
            Err(e) if e.kind() == ErrorKind::NotFound => {} // rename consumed it
            Err(e) => return Err(e),
        }
        self.remove_directory(parent)
    }
}

fn use_exclusive_rename() -> bool {
    #[cfg(test)]
    return !super::tests::LINK_FALLBACK.replace(false);
    #[cfg(not(test))]
    true
}

pub(super) fn metadata(file: &File) -> io::Result<Meta> {
    let m = file.metadata()?;
    if !m.is_file() {
        return Err(Error::other("not a regular file"));
    }
    use super::super::unix::{revision, stamp};
    Ok(Meta {
        identity: format!("{}:{}", m.dev(), m.ino()),
        stamp: stamp(&m),
        revision: revision(&m),
        links: m.nlink(),
        mode: m.mode() & 0o7777,
        owner: (m.uid(), m.gid()),
        read_only: m.mode() & 0o222 == 0,
    })
}

pub(super) fn check_stage_owner(file: &File, original: &Meta) -> io::Result<()> {
    let m = file.metadata()?;
    if (m.uid(), m.gid()) != original.owner { return Err(Error::other("cannot preserve export target ownership")) }
    Ok(())
}

/// Give FILE the owner and group of the file it stands for; an error where this user may not.
pub(super) fn keep_owner(file: &File, original: &Meta) -> io::Result<()> {
    let m = file.metadata()?;
    if (m.uid(), m.gid()) == original.owner { return Ok(()) }
    std::os::unix::fs::fchown(file, Some(original.owner.0), Some(original.owner.1))
}

/// Replacing a file gives its name a new inode: the access of the old one goes with it.
pub(super) fn prepare_stage(file: &File, old: &File, original: &Meta, for_export: bool) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    if for_export { check_stage_owner(file, original)?; } else { keep_owner(file, original)?; }
    #[cfg(target_os = "linux")]
    keep_access_list(file, old)?;
    #[cfg(not(target_os = "linux"))]
    let _ = old;
    file.set_permissions(Permissions::from_mode(original.mode))
}

// The mode of a file with an access list shows the list's mask as the group's bits, so the mode alone would
// give the group what only the list's members had. A new file may have a list too, from its directory.
#[cfg(target_os = "linux")]
fn keep_access_list(file: &File, old: &File) -> io::Result<()> {
    use rustix::{fs::{fgetxattr, fremovexattr, fsetxattr, XattrFlags}, io::Errno};
    const LIST: &str = "system.posix_acl_access";
    let mut list = vec![0; 65536]; // the kernel's limit
    match fgetxattr(old, LIST, &mut list[..]) {
        Ok(n) => return Ok(fsetxattr(file, LIST, &list[..n], XattrFlags::empty())?),
        Err(Errno::NODATA | Errno::OPNOTSUPP) => {}
        Err(e) => return Err(e.into()),
    }
    match fremovexattr(file, LIST) {
        Ok(()) | Err(Errno::NODATA | Errno::OPNOTSUPP) => Ok(()),
        Err(e) => Err(e.into()),
    }
}

pub(super) fn finish_write(file: File) -> io::Result<File> {
    Ok(file)
}

#[cfg(test)]
thread_local! {
    static STAGE_OPENED: std::cell::RefCell<Option<Box<dyn FnOnce()>>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
#[test]
fn checked_early_insecure_directory_is_retired_without_removing_a_replacement() {
    use std::os::unix::fs::PermissionsExt;
    for replace in [false, true] {
        let root = std::env::temp_dir().join(format!("edwin-stage-access-{}-{replace}", std::process::id()));
        std::fs::create_dir(&root).unwrap();
        let dir = Dir::open(&root).unwrap();
        let stage = root.join("stage");
        let candidate = stage.clone();
        STAGE_OPENED.set(Some(Box::new(move || {
            std::fs::set_permissions(&candidate, Permissions::from_mode(0o755)).unwrap();
            if replace {
                std::fs::rename(&candidate, candidate.with_file_name("moved")).unwrap();
                std::fs::create_dir(&candidate).unwrap();
            }
        })));
        assert!(dir.create_stage(OsStr::new("stage"), 0o600).is_err());
        assert_eq!(stage.exists(), replace, "retire only the rejected staging directory");
        std::fs::remove_dir_all(root).unwrap();
    }
}
