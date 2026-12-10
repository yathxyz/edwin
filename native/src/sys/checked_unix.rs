use super::{Access, Entry, Meta};
use std::ffi::{CString, OsStr};
use std::fs::{File, Permissions};
use std::io::{self, Error, ErrorKind};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::MetadataExt;
use std::path::Path;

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

impl Dir {
    fn search_flags() -> libc::c_int {
        #[cfg(target_os = "linux")]
        let search = libc::O_PATH;
        #[cfg(target_os = "macos")]
        let search = libc::O_SEARCH;
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        let search = libc::O_RDONLY;
        search | libc::O_DIRECTORY | libc::O_CLOEXEC
    }

    pub(super) fn open(path: &Path) -> io::Result<Self> {
        let name = c_name(path.as_os_str())?;
        // SAFETY: name is NUL terminated, and no create flag is set.
        let file = from_fd(unsafe { libc::open(name.as_ptr(), Self::search_flags()) })?;
        let m = file.metadata()?;
        Ok(Self { file, identity: format!("{}:{}", m.dev(), m.ino()) })
    }

    pub(super) fn open_canonical(path: &Path) -> io::Result<Self> {
        use std::path::Component;
        if !path.is_absolute() { return Err(Error::other("expected an absolute target directory")); }
        let flags = Self::search_flags() | libc::O_NOFOLLOW;
        // SAFETY: all names are NUL-terminated, no create flags; file pins each parent for openat.
        let mut file = from_fd(unsafe { libc::open(c"/".as_ptr(), flags) })?;
        for component in path.components() {
            match component {
                Component::RootDir => continue,
                Component::Normal(name) => {
                    let name = c_name(name)?;
                    file = from_fd(unsafe { libc::openat(file.as_raw_fd(), name.as_ptr(), flags) })?;
                }
                _ => return Err(Error::other("target directory spelling changed")),
            }
        }
        let m = file.metadata()?;
        Ok(Self { file, identity: format!("{}:{}", m.dev(), m.ino()) })
    }

    pub(super) fn require_exact_leaf(&self, name: &OsStr) -> io::Result<()> {
        use std::ffi::CStr;
        // fdopendir takes ownership on success. A fresh open (not dup) has its own offset.
        let fd = unsafe { libc::openat(self.file.as_raw_fd(), c".".as_ptr(), libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC) };
        if fd < 0 { return Err(Error::last_os_error()); }
        let dir = unsafe { libc::fdopendir(fd) };
        if dir.is_null() {
            let err = Error::last_os_error();
            unsafe { libc::close(fd) };
            return Err(err);
        }
        let found = loop {
            // SAFETY: this live DIR has one reader; d_name is NUL terminated until the next call.
            let entry = unsafe { libc::readdir(dir) };
            if entry.is_null() { break false; }
            if unsafe { CStr::from_ptr((*entry).d_name.as_ptr()) }.to_bytes() == name.as_bytes() { break true; }
        };
        unsafe { libc::closedir(dir) };
        if found { Ok(()) } else { Err(Error::other("could not verify exact target spelling in the directory")) }
    }

    fn stat(&self, name: &CString, follow: bool) -> io::Result<libc::stat> {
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

    pub(super) fn open_file(&self, name: &OsStr, access: Access, follow: bool) -> io::Result<File> {
        let name = c_name(name)?;
        let (access, mode): (_, libc::c_uint) = match access {
            Access::Read => (libc::O_RDONLY, 0),
            Access::Write => (libc::O_RDWR, 0),
            Access::Stage { replacing, materialize } => (
                (if materialize { libc::O_RDWR } else { libc::O_WRONLY }) | libc::O_CREAT | libc::O_EXCL,
                if replacing { 0o600 } else if materialize { 0o644 } else { 0o666 },
            ),
        };
        let flags = access | libc::O_CLOEXEC | libc::O_NOCTTY | libc::O_NONBLOCK | if follow { 0 } else { libc::O_NOFOLLOW };
        // SAFETY: the descriptor stays live and name is NUL terminated. The mode is promoted for varargs.
        from_fd(unsafe { libc::openat(self.file.as_raw_fd(), name.as_ptr(), flags, mode) })
    }

    fn is_stage(&self, name: &CString, stage: &File) -> io::Result<bool> {
        let entry = self.stat(name, false)?;
        let fd = stage.metadata()?;
        Ok(entry.st_dev as u64 == fd.dev() && entry.st_ino as u64 == fd.ino())
    }

    pub(super) fn publish(&self, name: &OsStr, stage: &File, dest: &OsStr, replacing: bool) -> io::Result<()> {
        let name = c_name(name)?;
        let dest = c_name(dest)?;
        if !self.is_stage(&name, stage)? {
            return Err(super::changed());
        }
        let dir = self.file.as_raw_fd();
        if !replacing {
            #[cfg(any(target_os = "linux", target_os = "macos"))]
            {
                // Try a native no-replace rename first (works on filesystems without hard links).
                // SAFETY: relative NUL-terminated names and a live directory descriptor.
                #[cfg(target_os = "linux")]
                let result = unsafe { libc::syscall(libc::SYS_renameat2, dir, name.as_ptr(), dir, dest.as_ptr(), libc::RENAME_NOREPLACE) };
                #[cfg(target_os = "macos")]
                let result = unsafe { libc::renameatx_np(dir, name.as_ptr(), dir, dest.as_ptr(), libc::RENAME_EXCL) };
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
            if unsafe { libc::linkat(dir, name.as_ptr(), dir, dest.as_ptr(), 0) } != 0 {
                return Err(Error::last_os_error());
            }
            if matches!(self.is_stage(&name, stage), Ok(true)) {
                unsafe { libc::unlinkat(dir, name.as_ptr(), 0) };
            }
            return Ok(());
        }
        // SAFETY: both names are NUL terminated, relative to the live directory descriptor.
        if unsafe { libc::renameat(dir, name.as_ptr(), dir, dest.as_ptr()) } != 0 {
            return Err(Error::last_os_error());
        }
        Ok(())
    }

    pub(super) fn discard(&self, name: &OsStr, stage: &File) {
        if let Ok(name) = c_name(name) {
            if matches!(self.is_stage(&name, stage), Ok(true)) {
                // SAFETY: name is NUL terminated, relative to the live directory descriptor.
                unsafe { libc::unlinkat(self.file.as_raw_fd(), name.as_ptr(), 0) };
            }
        }
    }

    pub(super) fn sync(&self) {
        // This is best effort, as for the ordinary writer. A search-only fd cannot itself sync.
        // SAFETY: '.' is NUL terminated; the live descriptor selects the original directory.
        let dir = from_fd(unsafe { libc::openat(self.file.as_raw_fd(), c".".as_ptr(), libc::O_RDONLY | libc::O_CLOEXEC) });
        if let Ok(dir) = dir {
            let _ = dir.sync_all();
        }
    }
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

pub(super) fn prepare_stage(file: &File, original: &Meta) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    file.set_permissions(Permissions::from_mode(original.mode))
}

pub(super) fn prepare_materialization(file: &File, original: &Meta) -> io::Result<()> {
    let owner = file.metadata()?;
    if (owner.uid(), owner.gid()) != original.owner {
        // SAFETY: chown the stage by its live descriptor, never by its pathname.
        if unsafe { libc::fchown(file.as_raw_fd(), original.owner.0, original.owner.1) } != 0 {
            return Err(Error::last_os_error());
        }
    }
    prepare_stage(file, original)
}

pub(super) fn finish_write(file: File) -> io::Result<File> {
    Ok(file)
}
