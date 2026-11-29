use crate::natives::os_string::to_utf16;
use std::fs::File;
use std::io::{self, ErrorKind};
use std::mem::{size_of, size_of_val};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;
use std::ptr::{null, null_mut};
use windows_sys::Wdk::Foundation::OBJECT_ATTRIBUTES;
use windows_sys::Wdk::Storage::FileSystem::{
    FileFsDeviceInformation, NtCreateFile, NtQueryVolumeInformationFile, FILE_DIRECTORY_FILE,
    FILE_OPEN, FILE_OPEN_REPARSE_POINT, FILE_SYNCHRONOUS_IO_NONALERT,
};
use windows_sys::Wdk::System::SystemServices::{
    FILE_FS_DEVICE_INFORMATION, FILE_REMOTE_DEVICE, FILE_REMOTE_DEVICE_VSMB,
};
use windows_sys::Win32::Foundation::{
    RtlNtStatusToDosError, HANDLE, NTSTATUS, OBJ_CASE_INSENSITIVE, OBJ_DONT_REPARSE,
    STATUS_REPARSE_POINT_ENCOUNTERED, UNICODE_STRING,
};
use windows_sys::Win32::Storage::FileSystem::{
    FileAttributeTagInfo, GetFileInformationByHandleEx, GetFileType, QueryDosDeviceW,
    FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_ATTRIBUTE_TAG_INFO,
    FILE_GENERIC_READ, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    FILE_TRAVERSE, FILE_TYPE_DISK, SYNCHRONIZE,
};
use windows_sys::Win32::System::IO::IO_STATUS_BLOCK;

const SEP: u16 = b'\\' as u16;
const DOT: u16 = b'.' as u16;
const VERBATIM: [u16; 4] = [SEP, SEP, b'?' as u16, SEP];
const DIRECTORY_ACCESS: u32 = FILE_TRAVERSE | FILE_READ_ATTRIBUTES;

fn not_local() -> io::Error {
    ErrorKind::InvalidInput.into()
}

// Accept an absolute drive spelling, including the native host's forward slashes. Do not ask
// Win32 to translate DOS aliases into device names. Only literal, relative components reach NT.
fn drive_path(path: &mut [u16]) -> io::Result<(u16, &[u16])> {
    let path = if path.starts_with(&VERBATIM) { &mut path[4..] } else { path };
    let [letter, colon, separator, relative @ ..] = path else { return Err(not_local()) };
    let letter = u8::try_from(*letter).ok().filter(u8::is_ascii_alphabetic).ok_or_else(not_local)?;
    if *colon != u16::from(b':') || ![SEP, u16::from(b'/')].contains(separator) {
        return Err(not_local());
    }
    for c in relative.iter_mut().filter(|c| **c == u16::from(b'/')) {
        *c = SEP;
    }
    let components = relative.strip_suffix(&[SEP]).unwrap_or(relative);
    if relative.first() == Some(&SEP) || relative.contains(&0) || relative.contains(&u16::from(b':'))
        || (!components.is_empty() && components.split(|&c| c == SEP).any(|part| {
            part.is_empty() || matches!(part, [DOT] | [DOT, DOT])
        }))
    {
        return Err(not_local());
    }
    Ok((u16::from(letter.to_ascii_uppercase()), relative))
}

// QueryDosDeviceW returns the current Object Manager target first, then prior targets. Accept
// only direct native volume device names, never SUBST (even local), MUP/redirectors, UNC, aliases
// or subdirectories. This classifies the mapping without sending any I/O to the target volume.
fn volume_root(targets: &mut [u16]) -> Option<&[u16]> {
    let end = targets.iter().position(|&c| c == 0)?;
    let target = &targets[..end];
    let direct = [b"\\Device\\HarddiskVolume".as_slice(), b"\\Device\\CdRom", b"\\Device\\Floppy"];
    if !direct.iter().any(|stem| {
        target.len() > stem.len()
            && target.iter().zip(*stem).all(|(&wide, &ascii)| wide == u16::from(ascii))
            && target[stem.len()..].iter().all(|c| (u16::from(b'0')..=u16::from(b'9')).contains(c))
    }) {
        return None;
    }
    targets[end] = SEP;
    Some(&targets[..=end])
}

fn nt_result(status: NTSTATUS) -> io::Result<()> {
    if status >= 0 {
        Ok(())
    } else if status == STATUS_REPARSE_POINT_ENCOUNTERED {
        Err(not_local())
    } else {
        // SAFETY: the status is returned by an NT system call.
        Err(io::Error::from_raw_os_error(unsafe { RtlNtStatusToDosError(status) } as i32))
    }
}

fn nt_open(root: HANDLE, name: &[u16], access: u32, options: u32) -> io::Result<OwnedHandle> {
    let length = u16::try_from(size_of_val(name)).map_err(|_| not_local())?;
    let name = UNICODE_STRING { Length: length, MaximumLength: length, Buffer: name.as_ptr().cast_mut() };
    let attributes = OBJECT_ATTRIBUTES {
        Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
        RootDirectory: root,
        ObjectName: &name,
        Attributes: OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE,
        ..Default::default()
    };
    let mut handle = null_mut();
    let mut status = IO_STATUS_BLOCK::default();
    // SAFETY: the name is counted and read-only, the optional root is held by the caller, and
    // both output pointers are valid. No writes, creates, or expansion through reparses.
    nt_result(unsafe {
        NtCreateFile(
            &mut handle, access | SYNCHRONIZE, &attributes, &mut status, null(), 0,
            FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, FILE_OPEN,
            options | FILE_OPEN_REPARSE_POINT | FILE_SYNCHRONOUS_IO_NONALERT, null(), 0,
        )
    })?;
    // SAFETY: a successful NtCreateFile transfers ownership of the newly opened handle.
    Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
}

fn check_volume(handle: &OwnedHandle) -> io::Result<()> {
    let handle = handle.as_raw_handle();
    let mut status = IO_STATUS_BLOCK::default();
    let mut volume = FILE_FS_DEVICE_INFORMATION::default();
    // SAFETY: the handle is live and synchronous; the output buffers have the declared sizes.
    unsafe {
        if GetFileType(handle) != FILE_TYPE_DISK {
            return Err(not_local());
        }
        nt_result(NtQueryVolumeInformationFile(
            handle, &mut status, (&mut volume as *mut FILE_FS_DEVICE_INFORMATION).cast(),
            size_of::<FILE_FS_DEVICE_INFORMATION>() as u32, FileFsDeviceInformation,
        ))?;
    }
    if volume.Characteristics & (FILE_REMOTE_DEVICE | FILE_REMOTE_DEVICE_VSMB) != 0 {
        return Err(not_local());
    }
    Ok(())
}

fn attributes(handle: &OwnedHandle) -> io::Result<u32> {
    let mut info = FILE_ATTRIBUTE_TAG_INFO::default();
    // SAFETY: the handle and sized output buffer are both valid for the duration of the call.
    if unsafe {
        GetFileInformationByHandleEx(
            handle.as_raw_handle(), FileAttributeTagInfo, (&mut info as *mut FILE_ATTRIBUTE_TAG_INFO).cast(),
            size_of::<FILE_ATTRIBUTE_TAG_INFO>() as u32,
        )
    } == 0 {
        return Err(io::Error::last_os_error());
    }
    if info.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(not_local());
    }
    Ok(info.FileAttributes)
}

pub(super) fn open(path: &Path) -> io::Result<File> {
    let mut wide = to_utf16(path.as_os_str());
    let (letter, relative) = drive_path(&mut wide)?;
    if relative.is_empty() || relative.last() == Some(&SEP) {
        return Err(ErrorKind::IsADirectory.into());
    }
    let drive = [letter, u16::from(b':'), 0];
    let mut targets = [0u16; 512];
    // SAFETY: the drive is NUL-terminated and targets has the capacity passed to the API.
    let len = unsafe { QueryDosDeviceW(drive.as_ptr(), targets.as_mut_ptr(), targets.len() as u32) };
    let root = targets.get_mut(..len as usize).and_then(volume_root).ok_or_else(not_local)?;

    // Use the captured device path, never the drive alias again. Then open one component at a
    // time relative to the validated, pinned parent. Inspect each no-follow handle before using
    // it, so a concurrent replacement of a path component cannot redirect the next open.
    let mut dir = nt_open(null_mut(), root, DIRECTORY_ACCESS, FILE_DIRECTORY_FILE)?;
    check_volume(&dir)?;
    attributes(&dir)?;
    let mut names = relative.split(|&c| c == SEP);
    let leaf = names.next_back().ok_or_else(not_local)?;
    for name in names {
        dir = nt_open(dir.as_raw_handle(), name, DIRECTORY_ACCESS, FILE_DIRECTORY_FILE)?;
        attributes(&dir)?;
    }
    let file = nt_open(dir.as_raw_handle(), leaf, FILE_GENERIC_READ, 0)?;
    check_volume(&file)?;
    if attributes(&file)? & FILE_ATTRIBUTE_DIRECTORY != 0 {
        return Err(ErrorKind::IsADirectory.into());
    }
    Ok(File::from(file))
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::{read_image, NOT_LOCAL};
    use std::fs;
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT};
    use windows_sys::Win32::System::Ioctl::FSCTL_SET_REPARSE_POINT;
    use windows_sys::Win32::System::SystemServices::IO_REPARSE_TAG_MOUNT_POINT;
    use windows_sys::Win32::System::IO::DeviceIoControl;

    #[test]
    fn accepts_only_absolute_literal_drive_paths() {
        for path in [r"\\server\share\img.jpg", r"\\?\UNC\server\share\img.jpg", r"\\.\C:\img.jpg",
            r"\\?\GLOBALROOT\Device\HarddiskVolume1\img.jpg", r"\\?\Volume{guid}\img.jpg",
            r"C:img.jpg", r"C:\\img.jpg", r"C:\..\img.jpg", r"C:\img.jpg:stream"]
        {
            let mut wide: Vec<_> = path.encode_utf16().collect();
            assert!(drive_path(&mut wide).is_err(), "{path}");
        }
        for path in [r"c:\dir\img.jpg", "C:/dir/img.jpg", r"\\?\C:\dir\img.jpg"] {
            let mut wide: Vec<_> = path.encode_utf16().collect();
            let (letter, relative) = drive_path(&mut wide).unwrap();
            assert_eq!(letter, u16::from(b'C'));
            assert!(relative.iter().copied().eq(r"dir\img.jpg".encode_utf16()));
        }
        let mut non_unicode = [u16::from(b'C'), u16::from(b':'), SEP, 0xd800];
        assert_eq!(drive_path(&mut non_unicode).unwrap().1, &[0xd800]);
    }

    #[test]
    fn rejects_mapped_drives_and_aliases_before_opening_a_volume() {
        for target in [r"\Device\Mup\server\share", r"\Device\LanmanRedirector\server\share",
            r"\Device\WebDavRedirector\server\share", r"\??\UNC\server\share", r"\??\C:\directory",
            r"\??\Z:\", r"\Device\NamedPipe", r"\Device\HarddiskVolumeShadowCopy1",
            r"\Device\HarddiskVolume1\directory"]
        {
            // A previous local mapping must not allow the current non-local target.
            let mut wide: Vec<_> = target.encode_utf16().chain([0])
                .chain(r"\Device\HarddiskVolume1".encode_utf16()).chain([0, 0]).collect();
            assert!(volume_root(&mut wide).is_none(), "{target}");
        }
        for target in [r"\Device\HarddiskVolume123", r"\Device\CdRom0", r"\Device\Floppy0"] {
            let mut wide: Vec<_> = target.encode_utf16().chain([0, 0]).collect();
            assert!(volume_root(&mut wide).unwrap().iter().copied().eq(target.encode_utf16().chain([SEP])));
        }
    }

    // Unlike symbolic links, junctions can be made by an ordinary user without Developer Mode.
    fn make_junction(link: &Path, target: &Path) {
        fs::create_dir(link).unwrap();
        let dir = fs::OpenOptions::new().write(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(link).unwrap();
        let target = to_utf16(target.as_os_str());
        let target = target.strip_prefix(&VERBATIM).unwrap_or(&target);
        let substitute = [SEP, u16::from(b'?'), u16::from(b'?'), SEP].into_iter().chain(target.iter().copied());
        let bytes = u16::try_from((4 + target.len()) * 2).unwrap();
        let mut data = Vec::with_capacity(20 + usize::from(bytes));
        data.extend(IO_REPARSE_TAG_MOUNT_POINT.to_le_bytes());
        for field in [12 + bytes, 0, 0, bytes, bytes + 2, 0] {
            data.extend(field.to_le_bytes());
        }
        for unit in substitute.chain([0, 0]) {
            data.extend(unit.to_le_bytes());
        }
        let mut returned = 0;
        // SAFETY: dir and the input/output storage are live, and no overlapped I/O is requested.
        let ok = unsafe {
            DeviceIoControl(dir.as_raw_handle(), FSCTL_SET_REPARSE_POINT, data.as_ptr().cast(),
                data.len() as u32, null_mut(), 0, &mut returned, null_mut())
        };
        assert_ne!(ok, 0, "setting junction reparse data: {}", io::Error::last_os_error());
    }

    #[test]
    fn refuses_reparse_points_at_leaf_and_ancestor() {
        let dir = std::env::temp_dir().join(format!("edwin-inline-junction-{}", std::process::id()));
        let target = dir.join("target");
        let link = dir.join("junction");
        let image = "inline.jpg";
        fs::create_dir(&dir).unwrap();
        fs::create_dir(&target).unwrap();
        fs::write(target.join(image), b"inline bytes").unwrap();
        make_junction(&link, &target);
        let direct = read_image(&target.join(image));
        let ordinary = fs::read(link.join(image));
        let leaf = read_image(&link);
        let ancestor = read_image(&link.join(image));
        fs::remove_dir(&link).unwrap();
        fs::remove_dir_all(&dir).unwrap();
        assert_eq!(ordinary.unwrap(), b"inline bytes");
        assert_eq!(direct.unwrap(), b"inline bytes");
        assert_eq!(leaf.unwrap_err(), NOT_LOCAL);
        assert_eq!(ancestor.unwrap_err(), NOT_LOCAL);
    }
}
