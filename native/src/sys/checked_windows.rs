use super::{Access, Entry, Meta};
use super::super::windows::{file_info, open_disk_file, revision};
use std::ffi::OsStr;
use std::fs::{File, OpenOptions};
use std::io::{self, Error, ErrorKind};
use std::mem::{offset_of, size_of, size_of_val};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::path::Path;
use std::ptr::{null, null_mut};
use windows_sys::Wdk::Foundation::OBJECT_ATTRIBUTES;
use windows_sys::Wdk::Storage::FileSystem::{
    FileDispositionInformation, FileRenameInformation, NtCreateFile, NtSetInformationFile,
    FILE_CREATE, FILE_DISPOSITION_INFORMATION, FILE_NON_DIRECTORY_FILE, FILE_OPEN,
    FILE_OPEN_REPARSE_POINT, FILE_RENAME_INFORMATION, FILE_SYNCHRONOUS_IO_NONALERT,
};
use windows_sys::Win32::Foundation::{
    RtlNtStatusToDosError, GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE, NTSTATUS,
    OBJ_CASE_INSENSITIVE, UNICODE_STRING,
};
use windows_sys::Win32::Storage::FileSystem::{
    FileBasicInfo, GetFileInformationByHandleEx, ReOpenFile, BY_HANDLE_FILE_INFORMATION,
    DELETE, FILE_ATTRIBUTE_DEVICE, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_READONLY, FILE_ATTRIBUTE_REPARSE_POINT,
    FILE_BASIC_INFO, FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE,
    FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TRAVERSE, SYNCHRONIZE,
};
use windows_sys::Win32::System::IO::IO_STATUS_BLOCK;

const SHARE: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;

pub(super) struct Dir {
    file: File,
    pub(super) identity: String,
}

fn file_id(info: &BY_HANDLE_FILE_INFORMATION) -> String {
    format!("{}:{}:{}", info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow)
}

fn nt_result(status: NTSTATUS) -> io::Result<()> {
    if status < 0 {
        // SAFETY: the status is from an NT system call.
        return Err(Error::from_raw_os_error(unsafe { RtlNtStatusToDosError(status) } as i32));
    }
    Ok(())
}

fn filename(name: &OsStr) -> io::Result<Vec<u16>> {
    let wide: Vec<_> = name.encode_wide().collect();
    if wide.iter().any(|&c| c == 0 || c == u16::from(b':')) ||
        wide.last().is_some_and(|&c| c == u16::from(b'.') || c == u16::from(b' '))
    {
        return Err(Error::new(ErrorKind::InvalidInput, "not an ordinary Windows filename"));
    }
    Ok(wide)
}

impl Dir {
    pub(super) fn open(path: &Path) -> io::Result<Self> {
        let file = open_disk_file(path, OpenOptions::new().access_mode(FILE_READ_ATTRIBUTES | FILE_TRAVERSE)
            .share_mode(SHARE).custom_flags(FILE_FLAG_BACKUP_SEMANTICS))?;
        let info = file_info(&file)?;
        if info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0 {
            return Err(ErrorKind::NotADirectory.into());
        }
        Ok(Self { file, identity: file_id(&info) })
    }

    fn open_at(&self, name: &OsStr, access: u32, create: bool, options: u32) -> io::Result<File> {
        let wide = filename(name)?;
        let length = u16::try_from(size_of_val(wide.as_slice())).map_err(Error::other)?;
        let name = UNICODE_STRING { Length: length, MaximumLength: length, Buffer: wide.as_ptr().cast_mut() };
        let attrs = OBJECT_ATTRIBUTES {
            Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
            RootDirectory: self.file.as_raw_handle(),
            ObjectName: &name,
            Attributes: OBJ_CASE_INSENSITIVE,
            ..Default::default()
        };
        let mut handle = null_mut();
        let mut status = IO_STATUS_BLOCK::default();
        // SAFETY: counted relative name, live root handle and valid output pointers. FILE_CREATE
        // is exclusive: an existing final entry cannot be removed, truncated or followed.
        nt_result(unsafe {
            NtCreateFile(&mut handle, access | SYNCHRONIZE, &attrs, &mut status, null(), 0, SHARE,
                if create { FILE_CREATE } else { FILE_OPEN }, options | FILE_SYNCHRONOUS_IO_NONALERT, null(), 0)
        })?;
        Ok(unsafe { File::from_raw_handle(handle) })
    }

    pub(super) fn entry(&self, name: &OsStr, follow: bool) -> io::Result<Entry> {
        match self.open_at(name, FILE_READ_ATTRIBUTES, false, if follow { 0 } else { FILE_OPEN_REPARSE_POINT }) {
            Ok(file) => {
                let a = file_info(&file)?.dwFileAttributes;
                Ok(if a & FILE_ATTRIBUTE_REPARSE_POINT != 0 { Entry::Link }
                else if a & FILE_ATTRIBUTE_DIRECTORY != 0 { Entry::Other("is a directory") }
                else if a & FILE_ATTRIBUTE_DEVICE != 0 { Entry::Other("not a regular file") }
                else { Entry::File })
            }
            Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => Ok(Entry::Missing),
            Err(e) => Err(e),
        }
    }

    pub(super) fn open_file(&self, name: &OsStr, access: Access, follow: bool) -> io::Result<File> {
        let (access, create) = match access {
            Access::Read => (GENERIC_READ, false),
            Access::Write => (GENERIC_READ | GENERIC_WRITE, false),
            Access::Stage { .. } => (GENERIC_WRITE | DELETE, true),
        };
        self.open_at(name, access, create, FILE_NON_DIRECTORY_FILE | if follow { 0 } else { FILE_OPEN_REPARSE_POINT })
    }

    pub(super) fn publish(&self, _name: &OsStr, stage: &File, dest: &OsStr, replacing: bool) -> io::Result<()> {
        let dest = filename(dest)?;
        // FILE_RENAME_INFORMATION's trailing flexible array must fit the UTF-16 name, and the
        // header still needs its normal alignment. NtSetInformationFile honors the root handle.
        let offset = offset_of!(FILE_RENAME_INFORMATION, FileName);
        let length = (offset + size_of_val(dest.as_slice())).max(size_of::<FILE_RENAME_INFORMATION>());
        let mut buf = vec![0usize; length.div_ceil(size_of::<usize>())];
        let info = buf.as_mut_ptr().cast::<FILE_RENAME_INFORMATION>();
        let mut status = IO_STATUS_BLOCK::default();
        // SAFETY: the aligned buffer holds the struct and full counted name, both handles are live,
        // and the kernel borrows the buffers until this synchronous call returns.
        nt_result(unsafe {
            (*info).Anonymous.ReplaceIfExists = replacing;
            (*info).RootDirectory = self.file.as_raw_handle();
            (*info).FileNameLength = size_of_val(dest.as_slice()) as u32;
            std::ptr::copy_nonoverlapping(dest.as_ptr(), info.cast::<u8>().add(offset).cast(), dest.len());
            NtSetInformationFile(stage.as_raw_handle(), &mut status, info.cast(), length as u32, FileRenameInformation)
        })
    }

    pub(super) fn discard(&self, _name: &OsStr, stage: &File) {
        let mut status = IO_STATUS_BLOCK::default();
        let info = FILE_DISPOSITION_INFORMATION { DeleteFile: true };
        // SAFETY: the stage handle is live and refers to the actual stage, not a path lookup.
        unsafe {
            NtSetInformationFile(stage.as_raw_handle(), &mut status, (&info as *const FILE_DISPOSITION_INFORMATION).cast(),
                size_of_val(&info) as u32, FileDispositionInformation);
        }
    }

    pub(super) fn sync(&self) {} // The file itself was flushed; Windows does not flush directory handles.
}

pub(super) fn metadata(file: &File) -> io::Result<Meta> {
    let info = file_info(file)?;
    if info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_DEVICE | FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
        return Err(Error::other("not a regular file"));
    }
    let mut basic = FILE_BASIC_INFO::default();
    // SAFETY: the handle is held by file and the correctly sized output buffer is writable.
    if unsafe { GetFileInformationByHandleEx(file.as_raw_handle(), FileBasicInfo,
        (&mut basic as *mut FILE_BASIC_INFO).cast(), size_of_val(&basic) as u32) } == 0
    {
        return Err(Error::last_os_error());
    }
    let stamp = revision(&info);
    Ok(Meta {
        identity: file_id(&info), revision: stamp.clone(), stamp, change_time: basic.ChangeTime,
        links: info.nNumberOfLinks.into(),
        read_only: info.dwFileAttributes & FILE_ATTRIBUTE_READONLY != 0,
    })
}

pub(super) fn prepare_stage(_file: &File, _original: &Meta) -> io::Result<()> { Ok(()) }

pub(super) fn finish_write(file: File) -> io::Result<File> {
    // A write handle can defer publication of mtime until close. Reopen *by handle* to keep the
    // same file alive across closing it, then take the receipt from that metadata-only handle.
    let handle = unsafe { ReOpenFile(file.as_raw_handle(), FILE_READ_ATTRIBUTES, SHARE, 0) };
    if handle == INVALID_HANDLE_VALUE {
        return Err(Error::last_os_error());
    }
    drop(file);
    Ok(unsafe { File::from_raw_handle(handle) })
}
