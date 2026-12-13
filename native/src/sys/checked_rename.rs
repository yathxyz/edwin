use super::{Access, DiskFileRevision, Entry, Target, changed, check_private_identity, metadata};
use std::{io::{self, Error, ErrorKind}, path::Path};

fn vacant(target: &Target<'_>) -> io::Result<()> {
    if target.dir.entry(target.name, false)? == Entry::Missing { Ok(()) }
    else { Err(Error::new(ErrorKind::AlreadyExists, "rename destination exists")) }
}

pub(crate) fn rename_destination(path: &Path, excluded: Option<&Path>) -> io::Result<String> {
    let target = Target::pin(path, false)?;
    target.check_private_slot(excluded)?;
    vacant(&target)?;
    Ok(target.parent)
}

pub(crate) struct RenameOutcome {
    pub(crate) revision: DiskFileRevision,
    pub(crate) durability_warning: Option<String>,
}

#[cfg(any(windows, test))]
pub(super) fn windows_moved_leaf(dst: &Target<'_>, before: &super::Meta) -> io::Result<super::Meta> {
    let after = metadata(&dst.dir.open_file(dst.name, Access::Metadata, false)?)?;
    // The pinned source cannot be recycled. NTFS keeps its volume and file ID but
    // can tunnel the old destination's creation time into its new stamp.
    if after.identity != before.identity { return Err(Error::other("moved file changed")) }
    Ok(after)
}

/// The byte receipt comes from an off-thread, checked read. Revalidate its generation
/// and permissions on an open descriptor before the bounded no-replace namespace change.
pub(crate) fn rename_visited(src: &Path, dst: &Path, destination: &str, disk: DiskFileRevision, excluded: Option<&Path>) -> io::Result<RenameOutcome> {
    let src = Target::pin(src, false)?;
    let dst = Target::pin(dst, false)?;
    if src.parent != disk.parent || disk.location != disk.parent || dst.parent != destination ||
        src.dir.entry(src.name, false)? != Entry::File { return Err(changed()) }
    vacant(&dst)?;
    let file = src.dir.open_file(src.name, Access::Metadata, false)?;
    let before = metadata(&file)?;
    if before.identity != disk.identity || before.links != disk.links || before.stamp != disk.stamp ||
        before.permission_version(true) != disk.permissions { return Err(changed()) }
    if disk.read_only || before.read_only || src.writable(false, &before)?.is_none() {
        return Err(Error::new(ErrorKind::PermissionDenied, "rename source is read-only"))
    }
    src.check_private_slot(excluded)?;
    dst.check_private_slot(excluded)?;
    check_private_identity(excluded, &before.identity)?;
    src.verify_parent()?;
    dst.verify_parent()?;
    #[cfg(windows)]
    let byte_pin = super::platform::pin_rename_bytes(&file)?;
    src.dir.move_file(src.name, &before, &dst.dir, dst.name)?;
    #[cfg(unix)]
    let durability_warning = {
        let flush = |target: &Target<'_>, role| {
            target.dir.sync_rename().map_err(|e| format!("File moved, durability unconfirmed: {role} directory: {e}"))
        };
        let destination_sync = flush(&dst, "destination");
        let source_sync = if dst.dir.identity != src.dir.identity { flush(&src, "source") } else { Ok(()) };
        destination_sync.and(source_sync).err()
    };
    #[cfg(windows)]
    let durability_warning: Option<String> = None;
    // Never adopt a later occupant of the new path, even if it has exactly the same bytes.
    let receipt = || -> io::Result<DiskFileRevision> {
        src.verify_parent().map_err(|_| Error::other("source parent changed or could not be checked"))?;
        #[cfg(windows)]
        let after = {
            // move_file checked the full source version under this exclusion. The
            // off-thread byte digest is still good at the destination snapshot.
            let after = windows_moved_leaf(&dst, &before)?;
            drop(byte_pin); // The ordinary destination write-access probe needs to open a writer.
            after
        };
        #[cfg(unix)]
        let after = {
            let after = metadata(&file)?;
            if after.identity != before.identity || after.stamp != before.stamp || after.links != before.links ||
                after.read_only != before.read_only { return Err(Error::other("moved file changed")) }
            if after.mode != before.mode || after.owner != before.owner { return Err(Error::other("moved file permissions changed")) }
            after
        };
        let writable = dst.bound_writable(false, &after, &dst.parent)
            .map_err(|_| Error::other("destination access or binding changed"))?;
        Ok(dst.revision(dst.parent.clone(), after, disk.content, writable))
    };
    match receipt() {
        Ok(revision) => Ok(RenameOutcome { revision, durability_warning }),
        Err(e) => {
            let moved = durability_warning.as_deref().unwrap_or("File moved");
            Err(Error::other(format!("{moved}, but its new binding could not be verified: {e}; reconcile with disk")))
        }
    }
}
