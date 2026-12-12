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

/// The byte receipt comes from an off-thread, checked read. Revalidate its generation
/// and permissions on an open descriptor before the bounded no-replace namespace change.
pub(crate) fn rename_visited(src: &Path, dst: &Path, destination: &str, disk: DiskFileRevision, excluded: Option<&Path>) -> io::Result<DiskFileRevision> {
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
    src.dir.move_file(src.name, &before, &dst.dir, dst.name)?;
    // Never adopt a later occupant of the new path, even if it has exactly the same bytes.
    let receipt = || {
        let after = metadata(&file)?;
        if after.identity != before.identity || after.stamp != before.stamp || after.links != before.links ||
            after.read_only != before.read_only { return Err(changed()) }
        #[cfg(unix)]
        if after.mode != before.mode || after.owner != before.owner { return Err(changed()) }
        let at_name = dst.dir.open_file(dst.name, Access::Metadata, false)?;
        if !metadata(&at_name)?.same_version(&after) { return Err(changed()) }
        dst.verify_parent()?;
        let writable = dst.writable(false, &after)?.is_some();
        Ok(dst.revision(dst.parent.clone(), after, disk.content, writable))
    };
    receipt().map_err(|e| Error::other(format!("File moved, but its new binding could not be verified: {e}; reconcile with disk")))
}
