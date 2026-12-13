use super::{Access, Entry, Meta};
use super::super::windows::{file_info, open_disk_file, revision};
use std::ffi::OsStr;
use std::fs::{File, OpenOptions};
use std::io::{self, Error, ErrorKind};
use std::mem::{offset_of, size_of, size_of_val};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::path::Path;
use std::ptr::{null, null_mut};
use windows_sys::Wdk::Foundation::OBJECT_ATTRIBUTES;
use windows_sys::Wdk::Storage::FileSystem::{
    FileDispositionInformation, FileRenameInformation, NtCreateFile, NtSetInformationFile,
    FILE_CREATE, FILE_DELETE_ON_CLOSE, FILE_DIRECTORY_FILE, FILE_DISPOSITION_INFORMATION, FILE_NON_DIRECTORY_FILE, FILE_OPEN,
    FILE_OPEN_REPARSE_POINT, FILE_RENAME_INFORMATION, FILE_SYNCHRONOUS_IO_NONALERT,
};
use windows_sys::Win32::Foundation::{
    RtlNtStatusToDosError, GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE, NTSTATUS,
    OBJ_CASE_INSENSITIVE, UNICODE_STRING,
};
use windows_sys::Win32::Storage::FileSystem::{
    FileBasicInfo, GetFileInformationByHandleEx, ReOpenFile, BY_HANDLE_FILE_INFORMATION,
    DELETE, FILE_ADD_FILE, FILE_ALL_ACCESS, FILE_ATTRIBUTE_DEVICE, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_READONLY, FILE_ATTRIBUTE_REPARSE_POINT,
    FILE_BASIC_INFO, FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE,
    FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TRAVERSE, SYNCHRONIZE,
};
use windows_sys::Win32::System::IO::IO_STATUS_BLOCK;
use windows_sys::Win32::Security::{
    ACE_HEADER, ACL, ACL_REVISION, AclSizeInformation, ACL_SIZE_INFORMATION, DACL_SECURITY_INFORMATION, EqualSid,
    GetAclInformation, GetKernelObjectSecurity, GROUP_SECURITY_INFORMATION, SECURITY_CREATOR_SID_AUTHORITY, SID,
    OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, SE_DACL_PRESENT, SE_DACL_PROTECTED,
    SE_SELF_RELATIVE, SECURITY_DESCRIPTOR_RELATIVE, SetKernelObjectSecurity, UNPROTECTED_DACL_SECURITY_INFORMATION,
};
use windows_sys::Win32::Storage::FileSystem::{READ_CONTROL, WRITE_DAC};

const SHARE: u32 = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;

// Use an actual 8.3 name, not a long filename which could acquire an additional short alias.
pub(super) fn stage_name(random: u64) -> String { format!("{:08x}.{:03x}", random as u32, random >> 52) }
pub(super) struct Stage { dir: File, final_dacl: Security }

// Aligned, self-relative descriptor returned by GetKernelObjectSecurity.
struct Security(Vec<usize>);

impl Security {
    fn read(file: &File) -> io::Result<Self> {
        let flags = DACL_SECURITY_INFORMATION | OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION;
        let mut size = 0;
        unsafe { GetKernelObjectSecurity(file.as_raw_handle(), flags, null_mut(), 0, &mut size) };
        if size == 0 { return Err(Error::last_os_error()) }
        let mut data = vec![0usize; (size as usize).div_ceil(size_of::<usize>())];
        if unsafe { GetKernelObjectSecurity(file.as_raw_handle(), flags, data.as_mut_ptr().cast(), size, &mut size) } == 0 {
            return Err(Error::last_os_error());
        }
        Ok(Self(data))
    }

    fn header(&self) -> &SECURITY_DESCRIPTOR_RELATIVE {
        unsafe { &*self.0.as_ptr().cast() }
    }

    fn private(&self) -> bool {
        let sd = self.header();
        sd.Control & (SE_DACL_PRESENT | SE_DACL_PROTECTED) == (SE_DACL_PRESENT | SE_DACL_PROTECTED) &&
            sd.Dacl != 0 && unsafe { (*self.0.as_ptr().byte_add(sd.Dacl as usize).cast::<ACL>()).AceCount == 0 }
    }

    fn acl(&self) -> *const ACL {
        let offset = self.header().Dacl;
        if offset == 0 { null() } else { unsafe { self.0.as_ptr().byte_add(offset as usize).cast() } }
    }

    fn check_dacl(&self, control: u16, expected: *const ACL) -> io::Result<()> {
        let sd = self.header();
        let actual = self.acl();
        let policy = SE_DACL_PRESENT | SE_DACL_PROTECTED;
        if sd.Control & policy == control & policy {
            if actual.is_null() || expected.is_null() {
                if actual == expected { return Ok(()) }
            } else if unsafe { same_acl(actual, expected)? } {
                return Ok(());
            }
        }
        Err(Error::other("filesystem did not preserve the requested DACL"))
    }

    fn verify(&self, file: &File) -> io::Result<()> {
        Security::read(file)?.check_dacl(self.header().Control, self.acl())
    }

    fn same_principals(&self, other: &Self) -> bool {
        [(self.header().Owner, other.header().Owner), (self.header().Group, other.header().Group)].into_iter().all(|(a, b)| {
            if a == 0 || b == 0 { return a == b }
            unsafe { EqualSid(self.0.as_ptr().byte_add(a as usize).cast_mut().cast(),
                              other.0.as_ptr().byte_add(b as usize).cast_mut().cast()) != 0 }
        })
    }
}

// Both pointers must designate complete ACLs (system descriptors or our OwnerAcl). Compare
// the exact ACE sequence, flags and masks, but not unused allocation capacity.
unsafe fn same_acl(a: *const ACL, b: *const ACL) -> io::Result<bool> {
    if (*a).AclRevision != (*b).AclRevision || (*a).AceCount != (*b).AceCount { return Ok(false) }
    let used = |p: *const ACL| -> io::Result<usize> {
        let mut info = ACL_SIZE_INFORMATION::default();
        if GetAclInformation(p, (&mut info as *mut ACL_SIZE_INFORMATION).cast(),
            size_of_val(&info) as u32, AclSizeInformation) == 0 { return Err(Error::last_os_error()) }
        Ok(info.AclBytesInUse as usize - size_of::<ACL>())
    };
    let n = used(a)?;
    Ok(n == used(b)?
        && std::slice::from_raw_parts(a.add(1).cast::<u8>(), n)
            == std::slice::from_raw_parts(b.add(1).cast::<u8>(), n))
}

// A protected ACL granting only OWNER RIGHTS (S-1-3-4). The ACE is not inheritable:
// ordinary files get the actual destination parent's default DACL, not this ACL.
#[repr(C)]
struct OwnerAcl { acl: ACL, ace: ACE_HEADER, mask: u32, sid: SID }
#[repr(C)]
struct PrivateDirectory { sd: SECURITY_DESCRIPTOR_RELATIVE, owner: OwnerAcl }

impl PrivateDirectory {
    fn new() -> Self {
        Self {
            sd: SECURITY_DESCRIPTOR_RELATIVE { Revision: 1, Control: SE_SELF_RELATIVE | SE_DACL_PROTECTED | SE_DACL_PRESENT,
                Dacl: offset_of!(Self, owner) as u32, ..Default::default() },
            owner: OwnerAcl {
                acl: ACL { AclRevision: ACL_REVISION as u8, AclSize: size_of::<OwnerAcl>() as u16, AceCount: 1, ..Default::default() },
                ace: ACE_HEADER { AceType: 0, AceFlags: 0, AceSize: (size_of::<OwnerAcl>() - size_of::<ACL>()) as u16 },
                mask: FILE_ALL_ACCESS,
                sid: SID { Revision: 1, SubAuthorityCount: 1, IdentifierAuthority: SECURITY_CREATOR_SID_AUTHORITY, SubAuthority: [4] },
            },
        }
    }
}

fn set_dacl(file: &File, descriptor: *const std::ffi::c_void, control: u16) -> io::Result<()> {
    let inheritance = if control & SE_DACL_PROTECTED != 0 { PROTECTED_DACL_SECURITY_INFORMATION }
        else { UNPROTECTED_DACL_SECURITY_INFORMATION };
    if unsafe { SetKernelObjectSecurity(file.as_raw_handle(), DACL_SECURITY_INFORMATION | inheritance,
        descriptor.cast_mut()) } == 0 { return Err(Error::last_os_error()) }
    Ok(())
}

fn make_private(file: &File) -> io::Result<()> {
    #[repr(C)]
    struct Private { sd: SECURITY_DESCRIPTOR_RELATIVE, acl: ACL }
    let private = Private {
        sd: SECURITY_DESCRIPTOR_RELATIVE { Revision: 1, Control: SE_SELF_RELATIVE | SE_DACL_PROTECTED | SE_DACL_PRESENT,
            Dacl: offset_of!(Private, acl) as u32, ..Default::default() },
        acl: ACL { AclRevision: ACL_REVISION as u8, AclSize: size_of::<ACL>() as u16, ..Default::default() },
    };
    set_dacl(file, std::ptr::from_ref(&private).cast(), private.sd.Control)?;
    if !Security::read(file)?.private() { return Err(Error::other("filesystem cannot secure a private staging file")) }
    Ok(())
}

pub(super) struct Dir {
    file: File,
    pub(super) identity: String,
}

fn file_id(info: &BY_HANDLE_FILE_INFORMATION) -> String {
    format!("{}:{}:{}", info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow)
}

pub(crate) fn entry_identity(path: &Path) -> io::Result<Option<String>> {
    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
    match open_disk_file(path, OpenOptions::new().access_mode(FILE_READ_ATTRIBUTES).share_mode(SHARE)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)) {
        Ok(file) => {
            let info = file_info(&file)?;
            if info.dwFileAttributes & (FILE_ATTRIBUTE_DEVICE | FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DIRECTORY) != 0 {
                return Err(Error::other("entry is a symbolic link or not a regular file"));
            }
            Ok(Some(file_id(&info)))
        }
        Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => Ok(None),
        Err(e) => Err(e),
    }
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

pub(crate) fn dired_entry(path: &Path) -> io::Result<super::DiredRow> {
    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
    let open = |flags| open_disk_file(path, OpenOptions::new().access_mode(FILE_READ_ATTRIBUTES).share_mode(SHARE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | flags));
    dired_row(open(FILE_FLAG_OPEN_REPARSE_POINT)?, || open(0))
}

fn dired_row(file: File, follow: impl FnOnce() -> io::Result<File>) -> io::Result<super::DiredRow> {
    let m = file.metadata()?;
    let kind = kind(&m);
    let (target, referent) = if kind == "link" {
        (link_target(&file), follow().and_then(|fd| file_info(&fd)).ok())
    } else { (None, None) };
    Ok(super::DiredRow { kind, revision: revision(&file_info(&file)?), size: m.len(),
        mode: super::super::mode(&m), mtime: super::super::mtime_ms(&m), target,
        dir: referent.as_ref().is_some_and(|r| r.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0),
        referent: referent.as_ref().map(revision) })
}

fn kind(meta: &std::fs::Metadata) -> &'static str {
    let ft = meta.file_type();
    if ft.is_symlink() { "link" } else if ft.is_dir() { "dir" } else if ft.is_file() { "file" } else { "other" }
}

// Read the substitute name from the opened reparse point, not from its original
// pathname (which may already refer to an unrelated directory). Both symlinks
// and junctions store a counted UTF-16 name, relative to their PathBuffer.
fn link_target(file: &File) -> Option<std::ffi::OsString> {
    use windows_sys::Win32::System::{IO::DeviceIoControl, Ioctl::FSCTL_GET_REPARSE_POINT,
        SystemServices::{IO_REPARSE_TAG_MOUNT_POINT, IO_REPARSE_TAG_SYMLINK}};
    let mut buffer = [0u16; 8192]; // MAXIMUM_REPARSE_DATA_BUFFER_SIZE, in WCHARs
    let mut bytes = 0;
    if unsafe { DeviceIoControl(file.as_raw_handle(), FSCTL_GET_REPARSE_POINT, null(), 0, buffer.as_mut_ptr().cast(),
        size_of_val(&buffer) as u32, &mut bytes, null_mut()) } == 0 { return None }
    let data = buffer.get(..bytes as usize / 2)?;
    let tag = u32::from(*data.first()?) | (u32::from(*data.get(1)?) << 16);
    let base = match tag { IO_REPARSE_TAG_SYMLINK => 10, IO_REPARSE_TAG_MOUNT_POINT => 8, _ => return None };
    let start = base + usize::from(*data.get(4)?) / 2;
    let target = data.get(start..start + usize::from(*data.get(5)?) / 2)?;
    let relative = tag == IO_REPARSE_TAG_SYMLINK && data.get(8)? & 1 != 0;
    if !relative {
        if let Some(dos) = target.strip_prefix(&[92, 63, 63, 92]) {
            // Match read_link: remove the verbatim prefix only when normal Win32
            // path resolution preserves the literal spelling of the target.
            if target.len() < 260 {
                let ordinary = match dos {
                    [_, 58, 92, ..] => Some(std::ffi::OsString::from_wide(dos)),
                    [85, 78, 67, 92, server @ ..] => {
                        let mut unc = std::ffi::OsString::from(r"\\");
                        unc.push(std::ffi::OsString::from_wide(server));
                        Some(unc)
                    }
                    _ => None,
                };
                if let Some(p) = ordinary {
                    if std::path::absolute(&p).is_ok_and(|abs| abs.as_os_str() == p) { return Some(p) }
                }
            }
            let mut path = std::ffi::OsString::from(r"\\?\");
            path.push(std::ffi::OsString::from_wide(dos));
            return Some(path);
        }
    }
    Some(std::ffi::OsString::from_wide(target))
}

impl Dir {
    pub(super) fn dired_stamp(&self) -> io::Result<String> { Ok(revision(&file_info(&self.file)?)) }
    pub(super) fn pin_entry(&self, name: &OsStr) -> io::Result<File> {
        self.open_at(name, FILE_READ_ATTRIBUTES, false, FILE_OPEN_REPARSE_POINT)
    }
    pub(super) fn listed_stamp(&self, name: &OsStr) -> io::Result<String> {
        Ok(revision(&file_info(&self.pin_entry(name)?)?))
    }
    pub(super) fn rename_listed(&self, name: &OsStr, expected: &str, dst: &Path) -> io::Result<()> {
        let target = Dir::open(dst.parent().ok_or_else(super::changed)?)?;
        let source = self.open_at(name, FILE_READ_ATTRIBUTES | DELETE, false, FILE_OPEN_REPARSE_POINT)?;
        if revision(&file_info(&source)?) != expected { return Err(super::changed()) }
        target.rename_handle(&source, dst.file_name().ok_or_else(super::changed)?, false)
    }
    pub(super) fn move_file(&self, name: &OsStr, expected: &super::Meta, target: &Dir, dest: &OsStr) -> io::Result<()> {
        let source = self.open_at(name, FILE_READ_ATTRIBUTES | READ_CONTROL | DELETE, false, FILE_NON_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT)?;
        if !metadata(&source)?.same_version(expected) { return Err(super::changed()) }
        target.rename_handle(&source, dest, false)
    }
    pub(super) fn try_clone(&self) -> io::Result<Self> {
        Ok(Self { file: self.file.try_clone()?, identity: self.identity.clone() })
    }

    pub(super) fn child(&self, name: &OsStr) -> io::Result<Self> {
        let file = self.open_at(name, FILE_READ_ATTRIBUTES | FILE_TRAVERSE, false, FILE_OPEN_REPARSE_POINT | FILE_DIRECTORY_FILE)?;
        let info = file_info(&file)?;
        if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0 { return Err(Error::other("project directory changed")) }
        Ok(Self { file, identity: file_id(&info) })
    }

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
        Self::open_with_security(&self.file, name, access, create, options, null_mut())
    }

    fn open_with_security(root: &File, name: &OsStr, access: u32, create: bool, options: u32, sd: *mut std::ffi::c_void) -> io::Result<File> {
        let wide = filename(name)?;
        let length = u16::try_from(size_of_val(wide.as_slice())).map_err(Error::other)?;
        let name = UNICODE_STRING { Length: length, MaximumLength: length, Buffer: wide.as_ptr().cast_mut() };
        let attrs = OBJECT_ATTRIBUTES {
            Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
            RootDirectory: root.as_raw_handle(),
            ObjectName: &name,
            Attributes: OBJ_CASE_INSENSITIVE,
            SecurityDescriptor: sd.cast(),
            ..Default::default()
        };
        let mut handle = null_mut();
        let mut status = IO_STATUS_BLOCK::default();
        // SAFETY: counted relative name, live root handle and valid output pointers. FILE_CREATE
        // is exclusive: an existing final entry cannot be removed, truncated or followed.
        nt_result(unsafe {
            NtCreateFile(&mut handle, access | SYNCHRONIZE, &attrs, &mut status, null(), 0, if create { 0 } else { SHARE },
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

    pub(super) fn kind_at(&self, name: &OsStr, follow: bool) -> io::Result<&'static str> {
        Ok(kind(&self.open_at(name, FILE_READ_ATTRIBUTES, false, if follow { 0 } else { FILE_OPEN_REPARSE_POINT })?.metadata()?))
    }

    pub(super) fn dired_row(&self, name: &OsStr) -> io::Result<super::DiredRow> {
        let file = self.open_at(name, FILE_READ_ATTRIBUTES, false, FILE_OPEN_REPARSE_POINT)?;
        dired_row(file, || self.open_at(name, FILE_READ_ATTRIBUTES, false, 0))
    }

    pub(super) fn each_name(&self, mut visit: impl FnMut(&OsStr, Option<&'static str>) -> io::Result<bool>) -> io::Result<()> {
        use windows_sys::Win32::Storage::FileSystem::{FILE_LIST_DIRECTORY, FILE_ID_BOTH_DIR_INFO, FileIdBothDirectoryInfo, FileIdBothDirectoryRestartInfo};
        // ReOpenFile rejects directory handles even with FILE_FLAG_BACKUP_SEMANTICS.
        // An empty NT name relative to the pin opens that same directory with its own
        // enumeration cursor. Only callers that enumerate need FILE_LIST_DIRECTORY.
        let file = self.open_at(OsStr::new(""), FILE_LIST_DIRECTORY, false, FILE_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT)?;
        // Aligned storage for a page of variable-length directory entries.
        let mut page = [0u64; 2048];
        let mut class = FileIdBothDirectoryRestartInfo;
        loop {
            let base = page.as_mut_ptr().cast::<u8>();
            if unsafe { GetFileInformationByHandleEx(file.as_raw_handle(), class, base.cast(), size_of_val(&page) as u32) } == 0 {
                let e = Error::last_os_error();
                if e.raw_os_error() == Some(18) { return Ok(()) } // ERROR_NO_MORE_FILES
                return Err(e);
            }
            class = FileIdBothDirectoryInfo;
            let mut offset = 0;
            loop {
                // The OS filled a chain of aligned records with counted UTF-16 names.
                let record = unsafe { base.add(offset) };
                let entry = unsafe { &*record.cast::<FILE_ID_BOTH_DIR_INFO>() };
                let wide = unsafe { std::slice::from_raw_parts(
                    record.add(offset_of!(FILE_ID_BOTH_DIR_INFO, FileName)).cast(), entry.FileNameLength as usize / 2) };
                let a = entry.FileAttributes;
                let hint = if a & FILE_ATTRIBUTE_REPARSE_POINT != 0 { None }
                    else if a & FILE_ATTRIBUTE_DIRECTORY != 0 { Some("dir") }
                    else if a & FILE_ATTRIBUTE_DEVICE != 0 { Some("other") } else { Some("file") };
                if !visit(&std::ffi::OsString::from_wide(wide), hint)? { return Ok(()) }
                if entry.NextEntryOffset == 0 { break }
                offset += entry.NextEntryOffset as usize;
            }
        }
    }

    pub(super) fn open_file(&self, name: &OsStr, access: Access, follow: bool) -> io::Result<File> {
        let access = match access {
            Access::Metadata => FILE_READ_ATTRIBUTES | READ_CONTROL,
            Access::Read => GENERIC_READ,
            Access::Write => GENERIC_READ | GENERIC_WRITE,
        };
        self.open_at(name, access, false, FILE_NON_DIRECTORY_FILE | if follow { 0 } else { FILE_OPEN_REPARSE_POINT })
    }

    fn default_security(&self, name: &OsStr) -> io::Result<Security> {
        // Ask the destination filesystem for the normal file ACL (including inheritance).
        // This template is always empty and automatically deleted, even on process death.
        let template = self.open_at(name, READ_CONTROL | DELETE, true, FILE_NON_DIRECTORY_FILE | FILE_DELETE_ON_CLOSE)?;
        Security::read(&template)
    }

    pub(super) fn check_export_owner(&self, name: &OsStr, original: &File) -> io::Result<()> {
        self.default_security(name)?.export_security(original)?;
        Ok(())
    }

    pub(super) fn create_stage(&self, name: &OsStr, _mode: u32) -> io::Result<(Stage, File)> {
        let final_dacl = self.default_security(name)?;
        let security = PrivateDirectory::new();
        let dir = Self::open_with_security(&self.file, name, FILE_READ_ATTRIBUTES | READ_CONTROL | FILE_ADD_FILE | FILE_TRAVERSE | DELETE,
            true, FILE_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT, std::ptr::from_ref(&security).cast_mut().cast())?;
        let create = || -> io::Result<File> {
            Security::read(&dir)?.check_dacl(security.sd.Control, std::ptr::addr_of!(security.owner).cast())?;
            let child = stage_name(super::random_stage_name()?);
            let file = Self::open_with_security(&dir, OsStr::new(&child), GENERIC_WRITE | DELETE | READ_CONTROL | WRITE_DAC | FILE_READ_ATTRIBUTES,
                true, FILE_NON_DIRECTORY_FILE | FILE_OPEN_REPARSE_POINT, null_mut())?;
            let secure = || {
                if !Security::read(&file)?.same_principals(&final_dacl) {
                    return Err(Error::other("cannot preserve staging file ownership"));
                }
                make_private(&file)
            };
            if let Err(e) = secure() { delete_on_close(&file)?; return Err(e) }
            Ok(file)
        };
        match create() {
            Ok(file) => Ok((Stage { dir, final_dacl }, file)),
            Err(e) => { delete_on_close(&dir)?; Err(e) }
        }
    }
}

impl Security {
    fn export_security(&self, original: &File) -> io::Result<Self> {
        let security = Self::read(original)?;
        if !self.same_principals(&security) { return Err(Error::other("cannot preserve export target ownership")) }
        Ok(security)
    }
}

impl Stage {
    pub(super) fn preserve_dacl(&mut self, original: &File) -> io::Result<()> {
        self.final_dacl = self.final_dacl.export_security(original)?;
        Ok(())
    }

    pub(super) fn prepare_publish(&self, stage: &File) -> io::Result<()> {
        // Never put a deny-all object at the public name, even for one syscall.
        set_dacl(stage, self.final_dacl.0.as_ptr().cast(), self.final_dacl.header().Control)?;
        self.final_dacl.verify(stage)?;
        stage.sync_all()
    }

    pub(super) fn publish(&self, parent: &Dir, stage: &File, dest: &OsStr, replacing: bool) -> io::Result<()> {
        parent.rename_handle(stage, dest, replacing)
    }
}

impl Dir {
    fn rename_handle(&self, stage: &File, dest: &OsStr, replacing: bool) -> io::Result<()> {
        let dest = filename(dest)?;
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
}
impl Stage {

    pub(super) fn discard(self, _parent: &Dir, stage: File) -> io::Result<()> {
        delete_on_close(&stage)?;
        drop(stage);
        delete_on_close(&self.dir)
    }

    pub(super) fn cleanup(&self, _parent: &Dir, _stage: &File) -> io::Result<()> {
        delete_on_close(&self.dir)
    }
}

fn delete_on_close(file: &File) -> io::Result<()> {
    let mut status = IO_STATUS_BLOCK::default();
    let info = FILE_DISPOSITION_INFORMATION { DeleteFile: true };
    // SAFETY: disposition applies to the actual handle; no fresh lookup by pathname.
    nt_result(unsafe {
        NtSetInformationFile(file.as_raw_handle(), &mut status, (&info as *const FILE_DISPOSITION_INFORMATION).cast(),
            size_of_val(&info) as u32, FileDispositionInformation)
    })
}

#[cfg(test)]
#[test]
fn checked_unpublished_windows_stage_has_a_deny_all_dacl() {
    use std::io::Write;
    let root = std::env::temp_dir().join(format!("edwin-private-stage-{}", std::process::id()));
    std::fs::create_dir(&root).unwrap();
    let dir = Dir::open(&root).unwrap();
    let (stage, mut file) = dir.create_stage(OsStr::new("stage.tmp"), 0o666).unwrap();
    file.write_all(b"uncommitted").unwrap();
    // Check the file's persistent access policy, not the writer handle's
    // sharing lock. Keep that handle so cleanup never has to reopen the file.
    let security = Security::read(&file).unwrap();
    let policy = SE_DACL_PRESENT | SE_DACL_PROTECTED;
    assert_eq!(security.header().Control & policy, policy);
    let acl = security.acl();
    assert!(!acl.is_null(), "a null DACL allows access");
    // SAFETY: the ACL points into the live security descriptor read from the file.
    assert_eq!(unsafe { (*acl).AceCount }, 0, "the unpublished file must grant no access");
    stage.discard(&dir, file).unwrap();
    drop(dir);
    std::fs::remove_dir(&root).unwrap();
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

pub(super) fn prepare_stage(_file: &File, _original: &Meta, _for_export: bool) -> io::Result<()> { Ok(()) }

// A metadata-only handle does not participate in data sharing. Request read access
// and omit FILE_SHARE_WRITE: neither a writer nor a writable mapping may overlap
// the checked rename. Share DELETE so the handle-relative rename itself can proceed.
pub(super) fn pin_rename_bytes(file: &File) -> io::Result<File> {
    let handle = unsafe { ReOpenFile(file.as_raw_handle(), GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_DELETE, 0) };
    if handle == INVALID_HANDLE_VALUE { return Err(Error::last_os_error()) }
    Ok(unsafe { File::from_raw_handle(handle) })
}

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
