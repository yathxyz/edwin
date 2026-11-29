//! Ordered filesystem barriers for the managed module store.

use std::path::Path;

pub(crate) use platform::{ensure_dir, publish, require_supported, sync_dir, sync_tree};

/// Do not switch the active pointer until the version and its directory entry are durable.
pub(crate) fn publish_current(
    from: &Path,
    to: &Path,
    version_barrier: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    require_supported()?;
    version_barrier()?;
    publish(from, to)
}

#[cfg(unix)]
mod platform {
    use std::fs::{self, DirBuilder, File, OpenOptions};
    use std::io;
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    use std::path::Path;

    pub(crate) fn require_supported() -> Result<(), String> { Ok(()) }

    fn parent_dir(path: &Path) -> Option<&Path> {
        path.parent()
            .map(|p| if p.as_os_str().is_empty() { Path::new(".") } else { p })
            .filter(|p| *p != path)
    }

    fn sync(path: &Path, file: io::Result<File>) -> Result<(), String> {
        file.and_then(|f| f.sync_all()).map_err(|e| format!("Cannot sync {}: {e}", path.display()))
    }

    pub(crate) fn sync_dir(path: &Path) -> Result<(), String> {
        sync(path, OpenOptions::new().read(true).custom_flags(libc::O_DIRECTORY).open(path))
    }

    /// Flush an unpublished tree bottom-up, rejecting link and special-file entries.
    pub(crate) fn sync_tree(path: &Path, check: &impl Fn() -> Result<(), String>) -> Result<(), String> {
        sync_tree_with(path, check, &mut |path, directory| {
            let kind = if directory { libc::O_DIRECTORY } else { libc::O_NONBLOCK };
            sync(path, OpenOptions::new().read(true).custom_flags(kind | libc::O_NOFOLLOW).open(path))
        })
    }

    fn sync_tree_with(
        path: &Path,
        check: &impl Fn() -> Result<(), String>,
        barrier: &mut impl FnMut(&Path, bool) -> Result<(), String>,
    ) -> Result<(), String> {
        check()?;
        let at_path = |e| format!("{}: {e}", path.display());
        let meta = fs::symlink_metadata(path).map_err(at_path)?;
        if meta.is_dir() {
            for entry in fs::read_dir(path).map_err(at_path)? {
                sync_tree_with(&entry.map_err(at_path)?.path(), check, barrier)?;
            }
            check()?;
        } else if !meta.is_file() {
            return Err(format!("Not a regular module file or directory: {}", path.display()));
        }
        barrier(path, meta.is_dir())
    }

    /// Rename atomically (never copy across volumes). An error after the rename is not a rollback.
    pub(crate) fn publish(from: &Path, to: &Path) -> Result<(), String> {
        publish_with(from, to, &mut sync_dir)
    }

    fn publish_with(
        from: &Path,
        to: &Path,
        barrier: &mut impl FnMut(&Path) -> Result<(), String>,
    ) -> Result<(), String> {
        let parent = |path: &Path| format!("Cannot publish a path without a parent: {}", path.display());
        let source = parent_dir(from).ok_or_else(|| parent(from))?;
        let destination = parent_dir(to).ok_or_else(|| parent(to))?;
        fs::rename(from, to).map_err(|e| format!("Cannot publish {} as {}: {e}", from.display(), to.display()))?;
        // Commit the new name before the disappearance of the old name.
        let already_published = |e| format!(
            "{} was already published from {}, but the rename could not be made durable: {e}",
            to.display(), from.display()
        );
        barrier(destination).map_err(already_published)?;
        if source != destination { barrier(source).map_err(already_published)?; }
        Ok(())
    }

    /// Create missing private directories, binding each child durably before creating its children.
    pub(crate) fn ensure_dir(path: &Path) -> Result<(), String> {
        ensure_dir_with(path, &mut sync_dir)
    }

    fn ensure_dir_with(
        path: &Path,
        barrier: &mut impl FnMut(&Path) -> Result<(), String>,
    ) -> Result<(), String> {
        let parent = parent_dir(path);
        let at_path = |e| format!("{}: {e}", path.display());
        let not_directory = || format!("Not a module directory: {}", path.display());
        match fs::metadata(path) {
            Ok(m) if m.is_dir() => (),
            Ok(_) => return Err(not_directory()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                let Some(parent) = parent else { return Err(at_path(e)); };
                ensure_dir_with(parent, barrier)?;
                match DirBuilder::new().mode(0o700).create(path) {
                    Ok(()) => (),
                    Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {
                        if !fs::metadata(path).map_err(at_path)?.is_dir() {
                            return Err(not_directory());
                        }
                    }
                    Err(e) => return Err(at_path(e)),
                }
            }
            Err(e) => return Err(at_path(e)),
        }
        // Also flush observed directories: another writer might have just created this one,
        // or an earlier attempt failed after mkdir. Its own ancestors must precede that mkdir.
        barrier(path)?;
        if let Some(parent) = parent { barrier(parent)?; }
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use super::super::{publish_current, tests::TempDir};
        use std::cell::Cell;

        #[test]
        fn staged_tree_barriers_are_postorder_and_cancellable() {
            let temp = TempDir::new();
            let nested = temp.0.join("nested");
            let file = nested.join("payload");
            fs::create_dir(&nested).unwrap();
            fs::write(&file, b"contents").unwrap();

            let mut seen = Vec::new();
            sync_tree_with(&temp.0, &|| Ok(()), &mut |path, directory| {
                seen.push((path.to_owned(), directory));
                Ok(())
            }).unwrap();
            assert_eq!(seen, [(file, false), (nested, true), (temp.0.clone(), true)]);

            let cancelled = Cell::new(false);
            let check = || if cancelled.get() { Err("cancelled".into()) } else { Ok(()) };
            let error = sync_tree_with(&temp.0, &check, &mut |_, directory| {
                assert!(!directory);
                cancelled.set(true);
                Ok(())
            }).unwrap_err();
            assert_eq!(error, "cancelled");
        }

        #[test]
        fn failed_version_barrier_never_switches_current_or_rolls_back_version() {
            let temp = TempDir::new();
            let staged = temp.0.join("staged");
            let versions = temp.0.join("versions");
            fs::create_dir(&staged).unwrap();
            fs::create_dir(&versions).unwrap();
            let new = staged.join("v2");
            let version = versions.join("v2");
            fs::create_dir(&new).unwrap();
            let staged_current = staged.join("current");
            let current = temp.0.join("current");
            fs::write(&staged_current, b"v2").unwrap();
            fs::write(&current, b"v1").unwrap();

            let error = publish_current(&staged_current, &current, || {
                publish_with(&new, &version, &mut |path| {
                    assert_eq!(path, versions.as_path());
                    assert!(version.is_dir());
                    assert!(!new.exists());
                    Err("injected destination barrier failure".into())
                })
            }).unwrap_err();
            assert!(error.contains("already published"));
            assert!(error.contains("injected destination barrier failure"));
            assert!(version.is_dir());
            assert_eq!(fs::read(&current).unwrap(), b"v1");
            assert_eq!(fs::read(&staged_current).unwrap(), b"v2");
        }

        #[test]
        fn rename_flushes_destination_then_distinct_source_parent() {
            let temp = TempDir::new();
            let source = temp.0.join("source");
            fs::create_dir(&source).unwrap();
            let original = source.join("file");
            let published = temp.0.join("published");
            fs::write(&original, b"contents").unwrap();
            let mut seen = Vec::new();
            let error = publish_with(&original, &published, &mut |path| {
                assert!(!original.exists());
                assert!(published.is_file());
                seen.push(path.to_owned());
                if path == source.as_path() { Err("injected source barrier failure".into()) } else { Ok(()) }
            }).unwrap_err();
            assert_eq!(seen, [temp.0.clone(), source]);
            assert!(error.contains("already published"));
            assert!(error.contains("injected source barrier failure"));
            assert_eq!(fs::read(&published).unwrap(), b"contents");

            let renamed = temp.0.join("renamed");
            seen.clear();
            publish_with(&published, &renamed, &mut |path| {
                seen.push(path.to_owned());
                Ok(())
            }).unwrap();
            assert_eq!(seen, [temp.0.clone()]);
        }

        #[test]
        fn directory_creation_waits_for_each_parent_barrier_and_retries_it() {
            let temp = TempDir::new();
            let parent = temp.0.join("parent");
            let child = parent.join("child");
            let mut seen = Vec::new();
            let error = ensure_dir_with(&child, &mut |path| {
                assert!(!child.exists());
                seen.push(path.to_owned());
                if path == temp.0.as_path() && parent.is_dir() {
                    Err("injected mkdir barrier failure".into())
                } else {
                    Ok(())
                }
            }).unwrap_err();
            assert_eq!(error, "injected mkdir barrier failure");
            assert_eq!(&seen[seen.len() - 2..], &[parent.clone(), temp.0.clone()]);
            assert!(!child.exists());

            seen.clear();
            ensure_dir_with(&child, &mut |path| {
                seen.push(path.to_owned());
                Ok(())
            }).unwrap();
            assert_eq!(seen, [parent.clone(), temp.0.clone(), child.clone(), parent]);
            assert!(child.is_dir());
        }
    }
}

#[cfg(not(unix))]
mod platform {
    use std::path::Path;

    pub(crate) fn require_supported() -> Result<(), String> {
        // MoveFileExW's WRITE_THROUGH explicitly guarantees flushing copy/delete moves, not
        // the parent directories of an atomic same-volume rename. A volume flush requires admin.
        Err("Durable managed-module changes are not supported on this platform: no supported directory flush".into())
    }

    pub(crate) fn sync_tree(_: &Path, check: &impl Fn() -> Result<(), String>) -> Result<(), String> {
        check()?;
        require_supported()
    }

    pub(crate) fn sync_dir(_: &Path) -> Result<(), String> { require_supported() }

    pub(crate) fn ensure_dir(_: &Path) -> Result<(), String> { require_supported() }

    pub(crate) fn publish(_: &Path, _: &Path) -> Result<(), String> { require_supported() }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::io::ErrorKind;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering::Relaxed};

    pub(super) struct TempDir(pub(super) PathBuf);

    impl TempDir {
        pub(super) fn new() -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let parent = std::env::temp_dir();
            loop {
                let path = parent.join(format!("edwin-durability-{}-{}", std::process::id(), NEXT.fetch_add(1, Relaxed)));
                match fs::create_dir(&path) {
                    Ok(()) => return Self(path),
                    Err(e) if e.kind() == ErrorKind::AlreadyExists => (),
                    Err(e) => panic!("{}: {e}", path.display()),
                }
            }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
    }

    #[cfg(not(unix))]
    #[test]
    fn unsupported_platform_rejects_persistent_mutation() {
        use super::*;
        let temp = TempDir::new();
        let from = temp.0.join("from");
        let to = temp.0.join("to");
        fs::write(&from, b"contents").unwrap();
        for e in [
            sync_tree(&from, &|| Ok(())).unwrap_err(),
            ensure_dir(&to).unwrap_err(),
            publish(&from, &to).unwrap_err(),
            publish_current(&from, &to, || panic!("unsupported platform must not run the version barrier")).unwrap_err(),
        ] {
            assert!(e.contains("not supported"));
        }
        assert_eq!(fs::read(&from).unwrap(), b"contents");
        assert!(!to.exists());
    }
}
