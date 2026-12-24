//! The Windows floor: the console, files and edwind's local named pipes or SSH streams.

use super::{Ready, ssh_spec};
use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::ffi::{OsStr, OsString};
use std::fs::{self, File, Metadata, OpenOptions};
use std::io::{self, IsTerminal, PipeReader, Read, Write};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::{self as winfs, FileTypeExt, MetadataExt, OpenOptionsExt};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::os::windows::process::{ChildExt, CommandExt};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::ptr::{null, null_mut};
use std::sync::{Mutex, PoisonError};
use std::time::{Duration, Instant};
use windows_sys::core::PCWSTR;
use windows_sys::Win32::Foundation::{
    ERROR_NO_DATA, GENERIC_READ, GENERIC_WRITE, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
    WAIT_TIMEOUT,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, GetFileInformationByHandle, GetFileType, BY_HANDLE_FILE_INFORMATION,
    FILE_ATTRIBUTE_DEVICE, FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT,
    FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, FILE_SHARE_WRITE, FILE_TYPE_DISK, OPEN_EXISTING,
    SECURITY_IDENTIFICATION,
    MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
};
use windows_sys::Win32::System::Console::*;
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
    SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Pipes::{
    PeekNamedPipe, SetNamedPipeHandleState, PIPE_NOWAIT, PIPE_READMODE_BYTE,
};
use windows_sys::Win32::System::Threading::{
    ResumeThread, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED,
};
use windows_sys::Win32::System::WindowsProgramming::GetUserNameW;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{VkKeyScanW, VK_MENU};

// V8's GN build lists these imports, but rusty_v8 130.0.1 does not emit them.
// Declare them here so both build.rs (the snapshot generator) and edwin link them.
#[link(name = "advapi32")]
extern "C" {}
#[link(name = "ws2_32")]
extern "C" {}

pub const CLIENT_EXE: &str = "edwinclient.exe";
const PIPE_PREFIX: &str = r"\\.\pipe\";
pub const PIPE_POLL_INTERVAL: Duration = Duration::from_millis(10);
const RESIZE_POLL_INTERVAL: Duration = Duration::from_millis(100);
const OUTQ_MAX: usize = 64 << 20;

pub fn user_socket() -> Option<OsString> {
    // UNLEN (256 UTF-16 code units) plus the terminating NUL, included in len on success.
    let mut name = [0u16; 257];
    let mut len = name.len() as u32;
    // SAFETY: len describes the size of the writable buffer.
    if unsafe { GetUserNameW(name.as_mut_ptr(), &mut len) } == 0 {
        return None;
    }
    let mut pipe = OsString::from(format!("{PIPE_PREFIX}edwin-"));
    pipe.push(OsString::from_wide(&name[..len as usize - 1]));
    pipe.push("-edit");
    Some(pipe)
}

pub fn no_daemon(tried: &[OsString]) -> String {
    if tried.is_empty() {
        "no edwind to attach to: check --socket PIPE or EDWIN_SOCKET. Use `edwin` standalone".into()
    } else {
        format!(
            "no edwind answers at {}; check --socket PIPE or EDWIN_SOCKET. Use `edwin` standalone",
            tried.iter().map(|p| p.to_string_lossy()).collect::<Vec<_>>().join(" or ")
        )
    }
}

pub fn run_daemon(flag: &str) -> String {
    format!("{flag} is not supported on Windows yet")
}

pub fn start_daemon(
    _open: impl Fn(&OsStr) -> Result<(OsString, u32), String>,
) -> Result<(OsString, u32), String> {
    Err("starting edwind with -a is not supported on Windows yet".into())
}

pub fn same_dir(p: &Path) -> bool {
    match (fs::canonicalize(p), fs::canonicalize(".")) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

pub fn file_stamp(p: &Path) -> Option<String> {
    // The single handle supplies both the file's identity and the version, without read access.
    let file = open_disk_file(p, &OpenOptions::new().access_mode(0)).ok()?;
    let info = file_info(&file).ok()?;
    if info.dwFileAttributes & (FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_DEVICE) != 0 {
        return None;
    }
    Some(revision(&info))
}

pub fn open_for_read(p: &Path, follow_links: bool) -> io::Result<File> {
    open_disk_file(
        p,
        OpenOptions::new()
            .read(true)
            .custom_flags(if follow_links { 0 } else { FILE_FLAG_OPEN_REPARSE_POINT }),
    )
}

pub(super) fn open_disk_file(p: &Path, opts: &OpenOptions) -> io::Result<File> {
    use std::path::{Component, Prefix};

    // Windows' absolute() normalizes DOS device aliases (such as NUL) via GetFullPathNameW.
    // Open only filesystem paths, not DOS devices, raw device namespaces or SMB pipes.
    let path = if p.as_os_str().as_encoded_bytes().starts_with(b"//?/") {
        // The JS host spells canonical Windows paths with forward slashes.
        let wide: Vec<_> = p.as_os_str().encode_wide()
            .map(|c| if c == u16::from(b'/') { u16::from(b'\\') } else { c })
            .collect();
        OsString::from_wide(&wide).into()
    } else {
        std::path::absolute(p)?
    };
    let nonregular = || io::Error::other("not a regular file");
    let Some(Component::Prefix(prefix)) = path.components().next() else {
        return Err(nonregular());
    };
    match prefix.kind() {
        Prefix::Disk(_) | Prefix::VerbatimDisk(_) => {}
        Prefix::UNC(_, share) | Prefix::VerbatimUNC(_, share) => {
            let share = share.to_str().unwrap_or("").trim_end_matches([' ', '.']);
            if share.eq_ignore_ascii_case("pipe") || share.eq_ignore_ascii_case("mailslot") {
                return Err(nonregular());
            }
        }
        _ => return Err(nonregular()),
    }

    let file = opts.open(path)?;
    // SAFETY: the file owns the handle; check it before attempting metadata or a read.
    if unsafe { GetFileType(file.as_raw_handle()) } != FILE_TYPE_DISK {
        return Err(nonregular());
    }
    Ok(file)
}

pub(super) fn file_info(file: &File) -> io::Result<BY_HANDLE_FILE_INFORMATION> {
    let mut info = std::mem::MaybeUninit::uninit();
    // SAFETY: the file keeps the handle alive; the API initializes info on success.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), info.as_mut_ptr()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { info.assume_init() })
}

pub fn same_file(a: &Path, b: &Path) -> bool {
    let info = |p| open_disk_file(p, &OpenOptions::new().access_mode(0)).and_then(|f| file_info(&f));
    match (info(a), info(b)) {
        (Ok(a), Ok(b)) => a.dwVolumeSerialNumber == b.dwVolumeSerialNumber
            && a.nFileIndexHigh == b.nFileIndexHigh && a.nFileIndexLow == b.nFileIndexLow,
        _ => false,
    }
}

pub fn ai_file_identity(path: &Path, directory: bool) -> Option<String> {
    use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS;
    let mut opts = OpenOptions::new();
    opts.access_mode(0).custom_flags(if directory { FILE_FLAG_BACKUP_SEMANTICS } else { 0 });
    let file = open_disk_file(path, &opts).ok()?;
    let info = file_info(&file).ok()?;
    if (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0) != directory {
        return None;
    }
    Some(format!("{}:{}:{}", info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow))
}

pub fn file_revision(file: &File) -> io::Result<String> {
    Ok(revision(&file_info(file)?))
}

/// Windows uses the same token for revisions and stamps.
pub fn file_stamp_if_revision(file: &File, expected: &str) -> io::Result<Option<String>> {
    let stamp = file_revision(file)?;
    Ok((stamp == expected).then_some(stamp))
}

pub(super) fn revision(info: &BY_HANDLE_FILE_INFORMATION) -> String {
    let wide = |hi, lo| (u64::from(hi) << 32) | u64::from(lo);
    format!(
        "{}:{}:{}:{}:{}",
        info.dwVolumeSerialNumber,
        wide(info.nFileIndexHigh, info.nFileIndexLow),
        wide(info.nFileSizeHigh, info.nFileSizeLow),
        wide(info.ftCreationTime.dwHighDateTime, info.ftCreationTime.dwLowDateTime),
        wide(info.ftLastWriteTime.dwHighDateTime, info.ftLastWriteTime.dwLowDateTime)
    )
}

pub fn write_file(path: &Path, text: &[u8]) -> io::Result<()> {
    write_file_inner(path, text, &[], false)
}

pub fn write_private_state(path: &Path, text: &[u8]) -> io::Result<()> {
    write_file_inner(path, text, &[], true)
}

pub(crate) fn write_history_record(path: &Path, prefix: &[u8], tail: &[u8]) -> io::Result<()> {
    write_file_inner(path, prefix, tail, false)
}

fn write_file_inner(path: &Path, text: &[u8], tail: &[u8], private: bool) -> io::Result<()> {
    match fs::symlink_metadata(path) {
        Ok(m) => {
            let linked = if m.file_type().is_symlink() {
                true
            } else if m.is_file() {
                file_info(&OpenOptions::new().access_mode(0).open(path)?)?.nNumberOfLinks > 1
            } else {
                return Err(io::Error::other("not a regular file"));
            };
            if linked {
                if private {
                    return Err(io::Error::other("private state must be an unaliased file"));
                }
                let mut file = OpenOptions::new().write(true).create(m.file_type().is_symlink()).open(path)?;
                if !file.metadata()?.is_file() {
                    return Err(io::Error::other("not a regular file"));
                }
                file.write_all(text)?;
                file.write_all(tail)?;
                file.set_len(text.len() as u64 + tail.len() as u64)?;
                return file.sync_all();
            }
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e),
    }
    let base = path
        .file_name()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "missing file name"))?;
    let mut temp_name = OsString::from(".");
    temp_name.push(base);
    temp_name.push(format!(".edwin-{}~", std::process::id()));
    let tmp = path.with_file_name(temp_name);
    let mut file = OpenOptions::new().write(true).create_new(true).open(&tmp)?;
    let written = file.write_all(text).and_then(|()| file.write_all(tail)).and_then(|()| file.sync_all());
    drop(file);

    let result = written.and_then(|()| {
        if !private {
            return fs::rename(&tmp, path);
        }
        let src: Vec<_> = tmp.as_os_str().encode_wide().chain([0]).collect();
        let dst: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
        // The atomic private state replacement must be on disk before a send can start.
        if unsafe { MoveFileExW(src.as_ptr(), dst.as_ptr(), MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    });
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

pub fn require_single_link_file(file: &File) -> io::Result<()> {
    let info = file_info(file)?;
    if info.nNumberOfLinks != 1
        || info.dwFileAttributes & (FILE_ATTRIBUTE_DEVICE | FILE_ATTRIBUTE_DIRECTORY | FILE_ATTRIBUTE_REPARSE_POINT) != 0
    {
        return Err(io::Error::other("expected an unaliased regular file"));
    }
    Ok(())
}

pub fn append_file(p: &Path, text: &[u8], single_link: bool) -> io::Result<()> {
    let mut opts = OpenOptions::new();
    opts.append(true).create(true);
    if !single_link {
        return opts.open(p)?.write_all(text);
    }
    let mut file = open_disk_file(p, opts.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT))?;
    require_single_link_file(&file)?;
    file.write_all(text)
}

pub fn local_time_zone() -> Option<String> {
    // Windows ICU maps the Control Panel zone to an IANA ID. The small ICU
    // data set embedded in V8 is for Unicode properties, not timezone names.
    let mut name = [0u16; 256];
    let mut status = 0;
    // SAFETY: name has the given capacity in UTF-16 units; status is writable.
    let n = unsafe { windows_sys::Win32::Globalization::ucal_getDefaultTimeZone(name.as_mut_ptr(), name.len() as i32, &mut status) };
    if status > 0 || n <= 0 { return None; }
    String::from_utf16(name.get(..n as usize)?).ok().filter(|z| z != "Etc/Unknown")
}

pub fn mtime_ms(m: &Metadata) -> f64 {
    // FILETIME counts 100 ns ticks since 1601-01-01.
    (m.last_write_time() / 10_000) as f64 - 11_644_473_600_000.0
}

pub fn mode(m: &Metadata) -> i32 {
    // Display bits only: these describe the read-only attribute, not the Windows ACL.
    let rw = if m.permissions().readonly() {
        0o444
    } else {
        0o666
    };
    rw | if m.is_dir() { 0o111 } else { 0 }
}

pub fn remove_file(p: &Path) -> io::Result<()> {
    if fs::symlink_metadata(p)?.file_type().is_symlink_dir() {
        fs::remove_dir(p)
    } else {
        fs::remove_file(p)
    }
}

pub fn mkdirs(p: &Path, _mode: u32) -> io::Result<()> {
    // Windows inherits the parent's ACL rather than applying a Unix mode.
    fs::create_dir_all(p)
}

pub fn copy_into(src: &Path, dst: &Path) -> io::Result<()> {
    let m = fs::symlink_metadata(src)?;
    let t = m.file_type();
    if t.is_symlink_dir() {
        winfs::symlink_dir(fs::read_link(src)?, dst)
    } else if t.is_symlink_file() {
        winfs::symlink_file(fs::read_link(src)?, dst)
    } else if t.is_dir() {
        fs::create_dir(dst)?;
        for ent in fs::read_dir(src)? {
            let ent = ent?;
            copy_into(&ent.path(), &dst.join(ent.file_name()))?;
        }
        fs::set_permissions(dst, m.permissions())
    } else if t.is_file() {
        let mut from = File::open(src)?;
        let mut to = OpenOptions::new().write(true).create_new(true).open(dst)?;
        io::copy(&mut from, &mut to)?;
        to.set_permissions(m.permissions())
    } else {
        Err(io::Error::other("Not a file, a link or a directory"))
    }
}

pub fn install_signals() -> Result<(), &'static str> {
    // WINCH and HUP come from console polling, not Unix-style process signals.
    // Rust's panic hook also runs in release builds (panic = "abort").
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let _ = restore_modes();
        previous(info);
    }));
    Ok(())
}

const CONIN: PCWSTR = windows_sys::w!("CONIN$");
const CONOUT: PCWSTR = windows_sys::w!("CONOUT$");

fn console_device(name: PCWSTR) -> io::Result<OwnedHandle> {
    // Open the devices directly, independent of stdin/stdout redirection (notably `edwin -`).
    // SAFETY: name is one of the NUL-terminated device names above.
    let handle = unsafe {
        CreateFileW(
            name,
            GENERIC_READ | GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            null(),
            OPEN_EXISTING,
            0,
            null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: the successful call returned a new owned handle.
    Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
}

pub fn write_stderr(text: &str) {
    let stderr = io::stderr();
    let handle = stderr.as_raw_handle();
    // Preserve redirection. For an interactive console, write directly to the
    // active buffer rather than relying on the standard handle or its code page.
    let redirected = !handle.is_null() && handle != INVALID_HANDLE_VALUE && !stderr.is_terminal();
    if redirected && stderr.lock().write_all(text.as_bytes()).is_ok() {
        return;
    }
    if let Ok(console) = console_device(CONOUT) {
        let text: Vec<_> = text.encode_utf16().collect();
        let _ = write_console(console.as_raw_handle(), &text);
    } else if !redirected {
        let _ = stderr.lock().write_all(text.as_bytes());
    }
}

pub fn terminal_available() -> bool {
    console_device(CONIN).is_ok() && console_device(CONOUT).is_ok()
}

struct Tty {
    input: OwnedHandle,
    output: OwnedHandle,
    out: Vec<u16>,
    high_surrogate: Option<u16>,
    size: (u16, u16),
    next_resize: Instant,
}

thread_local! {
    static TTY: RefCell<Option<Tty>> = const { RefCell::new(None) };
}

struct SavedModes([(HANDLE, CONSOLE_MODE); 2]);

// SAFETY: Win32 handles may be used from any thread. Tty keeps them open until
// after restoration under this lock, including when another thread panics.
unsafe impl Send for SavedModes {}

// Kept separate from the I/O state so a panic hook can restore while TTY is borrowed.
static SAVED_MODES: Mutex<Option<SavedModes>> = Mutex::new(None);

fn restore_modes() -> Result<(), &'static str> {
    let mut saved = SAVED_MODES.lock().unwrap_or_else(PoisonError::into_inner);
    let Some(SavedModes([(input, in_mode), (output, out_mode)])) = saved.take() else {
        return Ok(());
    };
    // SAFETY: both handles are still open; the modes came from GetConsoleMode.
    let input_ok = unsafe { SetConsoleMode(input, in_mode) };
    // SAFETY: the output handle is still open for the same reason as input.
    let output_ok = unsafe { SetConsoleMode(output, out_mode) };
    if input_ok == 0 || output_ok == 0 {
        Err("cannot restore Windows console modes")
    } else {
        Ok(())
    }
}

impl Drop for Tty {
    fn drop(&mut self) {
        let _ = restore_modes();
    }
}

fn raw_input_mode(saved: CONSOLE_MODE) -> CONSOLE_MODE {
    // Processed input consumes Ctrl-C; Quick Edit can pause the console on a click.
    (saved | ENABLE_EXTENDED_FLAGS | ENABLE_VIRTUAL_TERMINAL_INPUT)
        & !(ENABLE_PROCESSED_INPUT
            | ENABLE_LINE_INPUT
            | ENABLE_ECHO_INPUT
            | ENABLE_MOUSE_INPUT
            | ENABLE_WINDOW_INPUT
            | ENABLE_QUICK_EDIT_MODE)
}

fn raw_output_mode(saved: CONSOLE_MODE) -> CONSOLE_MODE {
    saved
        | ENABLE_PROCESSED_OUTPUT
        | ENABLE_VIRTUAL_TERMINAL_PROCESSING
        | DISABLE_NEWLINE_AUTO_RETURN
}

fn window_size(rect: SMALL_RECT) -> Option<(u16, u16)> {
    // srWindow uses inclusive edges, in screen-buffer coordinates.
    let cols = u16::try_from(i32::from(rect.Right) - i32::from(rect.Left) + 1).ok()?;
    let rows = u16::try_from(i32::from(rect.Bottom) - i32::from(rect.Top) + 1).ok()?;
    (cols != 0 && rows != 0).then_some((cols, rows))
}

fn console_size(output: HANDLE) -> Result<(u16, u16), &'static str> {
    let mut info = CONSOLE_SCREEN_BUFFER_INFO::default();
    // SAFETY: output is a live console handle and info is writable.
    if unsafe { GetConsoleScreenBufferInfo(output, &mut info) } == 0 {
        return Err("cannot query Windows console size");
    }
    window_size(info.srWindow).ok_or("invalid Windows console size")
}

fn high_surrogate(unit: u16) -> bool {
    (0xd800..=0xdbff).contains(&unit)
}

fn decode_input(carry: &mut Option<u16>, mut units: &[u16]) -> OsString {
    let high = carry.take();
    if let Some((&last, rest)) = units.split_last().filter(|(&last, _)| high_surrogate(last)) {
        *carry = Some(last);
        units = rest;
    }
    // Keep split pairs together. An unpaired code unit still reaches JS, where the terminal
    // parser can distinguish malformed clipboard input from a literal U+FFFD.
    if let Some(high) = high {
        let mut joined = Vec::with_capacity(units.len() + 1);
        joined.push(high);
        joined.extend_from_slice(units);
        OsString::from_wide(&joined)
    } else {
        OsString::from_wide(units)
    }
}

/// A pending event may not be readable by ReadConsoleW (e.g. focus or a modifier release).
fn stream_char(record: &INPUT_RECORD) -> bool {
    if u32::from(record.EventType) != KEY_EVENT {
        return false;
    }
    // SAFETY: KEY_EVENT selects the key member; UnicodeChar is a 16-bit code unit for the W API.
    let key = unsafe { record.Event.KeyEvent };
    // SAFETY: ReadConsoleInputW and PeekConsoleInputW store the wide character here.
    let unit = unsafe { key.uChar.UnicodeChar };
    if key.bKeyDown == 0 {
        return unit != 0 && key.wVirtualKeyCode == VK_MENU; // Alt+numpad composition
    }
    if unit != 0 {
        return true;
    }
    // Conhost represents a VT NUL (Ctrl-@) as the layout's zero key, not as an empty key event.
    // SAFETY: VkKeyScanW takes a UTF-16 code unit by value.
    let zero = unsafe { VkKeyScanW(0) } as u16;
    zero != u16::MAX
        && key.wVirtualKeyCode == zero & 0xff
        && (key.dwControlKeyState & SHIFT_PRESSED != 0) == (zero & 0x100 != 0)
        && (key.dwControlKeyState & (LEFT_CTRL_PRESSED | RIGHT_CTRL_PRESSED) != 0)
            == (zero & 0x200 != 0)
        && (key.dwControlKeyState & (LEFT_ALT_PRESSED | RIGHT_ALT_PRESSED) != 0)
            == (zero & 0x400 != 0)
}

fn write_console(output: HANDLE, mut remaining: &[u16]) -> Result<(), &'static str> {
    while !remaining.is_empty() {
        let mut len = remaining.len().min(16 * 1024);
        if len < remaining.len() && high_surrogate(remaining[len - 1]) {
            len -= 1;
        }
        let mut written = 0;
        // SAFETY: output is a live console handle; len bounds the UTF-16 slice being read.
        if unsafe { WriteConsoleW(output, remaining.as_ptr(), len as u32, &mut written, null()) }
            == 0
            || written == 0
        {
            return Err("cannot write Windows console output");
        }
        remaining = &remaining[written as usize..];
    }
    Ok(())
}

impl Tty {
    fn poll_input(&mut self) -> Result<Option<OsString>, &'static str> {
        let input = self.input.as_raw_handle();
        let mut records = [INPUT_RECORD::default(); 32];
        let mut n = 0;
        // SAFETY: the arrays below are writable and input is the console handle we own.
        unsafe {
            if PeekConsoleInputW(input, records.as_mut_ptr(), records.len() as u32, &mut n) == 0 {
                return Err("cannot peek Windows console input");
            }
            if n == 0 {
                return Ok(None);
            }
            if !records[..n as usize].iter().any(stream_char) {
                // Discard only events already inspected. Reading them as text could block
                // the editor even with line mode disabled. Conhost still encodes all VT keys.
                if ReadConsoleInputW(input, records.as_mut_ptr(), n, &mut n) == 0 {
                    return Err("cannot clear non-text Windows console input");
                }
                return Ok(None);
            }
            let mut buf = [0u16; 4096];
            if ReadConsoleW(
                input,
                buf.as_mut_ptr().cast(),
                buf.len() as u32,
                &mut n,
                null(),
            ) == 0
                || n == 0
            {
                return Err("cannot read Windows console input");
            }
            let text = decode_input(&mut self.high_surrogate, &buf[..n as usize]);
            Ok((!text.is_empty()).then_some(text))
        }
    }

    fn flush(&mut self) -> Result<(), &'static str> {
        let result = write_console(self.output.as_raw_handle(), &self.out);
        self.out.clear();
        result
    }
}

pub fn tty_is_open() -> bool {
    TTY.with(|tty| tty.borrow().is_some())
}

pub fn tty_open() -> Result<bool, &'static str> {
    TTY.with(|tty| {
        let mut tty = tty.borrow_mut();
        if tty.is_some() {
            return Ok(true);
        }
        let input =
            console_device(CONIN).map_err(|_| "cannot open Windows console input (CONIN$)")?;
        let output =
            console_device(CONOUT).map_err(|_| "cannot open Windows console output (CONOUT$)")?;
        let (in_handle, out_handle) = (input.as_raw_handle(), output.as_raw_handle());
        let size = console_size(out_handle)?;
        let mut in_mode = 0;
        let mut out_mode = 0;
        // SAFETY: both handles are live and the requested mode locations are writable.
        if unsafe {
            GetConsoleMode(in_handle, &mut in_mode) == 0
                || GetConsoleMode(out_handle, &mut out_mode) == 0
        } {
            return Err("cannot read Windows console modes");
        }
        let console = Tty {
            input,
            output,
            out: Vec::new(),
            high_surrogate: None,
            size,
            next_resize: Instant::now() + RESIZE_POLL_INTERVAL,
        };
        {
            let mut saved = SAVED_MODES.lock().unwrap_or_else(PoisonError::into_inner);
            *saved = Some(SavedModes([(in_handle, in_mode), (out_handle, out_mode)]));
            // SAFETY: console owns the handles. On failure the lock is dropped first,
            // then console restores both modes before closing either handle.
            if unsafe {
                SetConsoleMode(in_handle, raw_input_mode(in_mode)) == 0
                    || SetConsoleMode(out_handle, raw_output_mode(out_mode)) == 0
            } {
                return Err("cannot enable Windows virtual terminal raw mode");
            }
        }
        *tty = Some(console);
        Ok(true)
    })
}

pub fn tty_close() -> Result<(), &'static str> {
    TTY.with(|tty| {
        if let Some(mut tty) = tty.borrow_mut().take() {
            tty.flush().and(restore_modes())
        } else {
            Ok(())
        }
    })
}

pub fn tty_write(s: &str) -> Result<(), &'static str> {
    TTY.with(|tty| {
        let mut tty = tty.borrow_mut();
        let tty = tty.as_mut().ok_or("Windows console is not open")?;
        // Preserve UTF-8 text and VT escapes without changing the console's shared code page.
        tty.out.extend(s.encode_utf16());
        Ok(())
    })
}

pub fn tty_flush() -> Result<(), &'static str> {
    TTY.with(|tty| tty.borrow_mut().as_mut().map_or(Ok(()), Tty::flush))
}

pub fn tty_size() -> Result<(u16, u16), &'static str> {
    TTY.with(|tty| {
        let tty = tty.borrow();
        let tty = tty.as_ref().ok_or("Windows console is not open")?;
        console_size(tty.output.as_raw_handle())
    })
}

pub fn suspend() -> Result<(), &'static str> {
    Err("shell job control is not supported on Windows yet")
}

pub fn flush_out() {
    let _ = tty_flush();
    let _ = io::stdout().flush();
}

#[derive(Default)]
struct Pipes {
    next_id: u32,
    open: HashMap<u32, Pipe>,
    errors: HashMap<u32, String>,
}

thread_local! {
    static PIPES: RefCell<Pipes> = RefCell::new(Pipes::default());
}

fn nonblocking(handle: HANDLE) -> io::Result<()> {
    // SAFETY: the caller owns the live pipe handle; only the mode is changed.
    let mode = PIPE_READMODE_BYTE | PIPE_NOWAIT;
    if unsafe { SetNamedPipeHandleState(handle, &mode, null(), null()) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

fn create_job(kill_on_close: bool) -> io::Result<OwnedHandle> {
    // SAFETY: the unnamed job is non-inheritable and becomes owned here. `info` is the
    // structure specified by the information class.
    unsafe {
        let job = CreateJobObjectW(null(), null());
        if job.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(job);
        if !kill_on_close {
            return Ok(job);
        }
        let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if SetInformationJobObject(
            job.as_raw_handle(),
            JobObjectExtendedLimitInformation,
            (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            std::mem::size_of_val(&info) as u32,
        ) == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(job)
    }
}

pub fn spawn_in_job(cmd: &mut Command, kill_on_close: bool) -> io::Result<(Child, OwnedHandle)> {
    let job = create_job(kill_on_close)?;
    let mut child = cmd.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED).spawn()?;
    // SAFETY: the job, child and main-thread handles are live. Short-circuiting
    // ensures no child code can run before the job is assigned.
    let resumed = unsafe {
        AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) != 0
            && ResumeThread(child.main_thread_handle().as_raw_handle()) != u32::MAX
    };
    if !resumed {
        let error = io::Error::last_os_error();
        let _ = child.kill();
        drop(job);
        child.wait()?;
        return Err(error);
    }
    Ok((child, job))
}

/// Only read bytes already in the pipe. There is no other reader; the child uses
/// ordinary blocking stdio and can't make a read on this thread wait.
fn read_available(pipe: &mut PipeReader, buf: &mut [u8]) -> io::Result<usize> {
    let mut available = 0;
    // SAFETY: the pipe is live and only the available byte count is requested.
    if unsafe {
        PeekNamedPipe(
            pipe.as_raw_handle(),
            null_mut(),
            0,
            null_mut(),
            &mut available,
            null_mut(),
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    let n = (available as usize).min(buf.len());
    if n == 0 {
        return Ok(0);
    }
    match pipe.read(&mut buf[..n])? {
        0 => Err(io::ErrorKind::BrokenPipe.into()),
        n => Ok(n),
    }
}

struct Ssh {
    _job: OwnedHandle, // Closing this kills ssh, also when the editor process is terminated.
    child: Child,
    stdout: PipeReader,
    stderr: PipeReader,
    diagnostic: Vec<u8>,
}

impl Ssh {
    fn record_stderr(&mut self, reads: usize) {
        let mut tail = [0; 8192];
        for _ in 0..reads {
            let Ok(n @ 1..) = read_available(&mut self.stderr, &mut tail) else {
                break;
            };
            let discard = (self.diagnostic.len() + n).saturating_sub(tail.len());
            self.diagnostic.drain(..discard);
            self.diagnostic.extend_from_slice(&tail[..n]);
        }
    }

    fn reason(&mut self) -> String {
        self.record_stderr(8);
        let text = String::from_utf8_lossy(&self.diagnostic);
        let mut lines: Vec<_> = text
            .lines()
            .rev()
            .map(str::trim)
            .filter(|l| !l.is_empty())
            .take(3)
            .collect();
        if !lines.is_empty() {
            lines.reverse();
            return lines.join("; ");
        }
        match self.child.try_wait() {
            Ok(Some(status)) => format!("ssh ended ({status})"),
            _ => "ssh closed the connection".into(),
        }
    }
}

struct Pipe {
    file: File,
    ssh: Option<Ssh>,
    input: Vec<u8>,
    output: VecDeque<u8>,
    failed: Option<io::Error>,
}

impl Pipe {
    fn connect(path: &OsStr) -> io::Result<Self> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .share_mode(0)
            .security_qos_flags(SECURITY_IDENTIFICATION)
            .open(path)?;
        nonblocking(file.as_raw_handle())?;
        Ok(Self::new(file, None))
    }

    fn ssh(spec: &OsStr) -> Result<Self, String> {
        Self::spawn_ssh(super::ssh_command(spec)?)
    }

    fn spawn_ssh(mut cmd: Command) -> Result<Self, String> {
        let result = (|| -> io::Result<Self> {
            let (stdin, tx) = io::pipe()?;
            let (stdout, rx) = io::pipe()?;
            let (stderr, err) = io::pipe()?;
            nonblocking(tx.as_raw_handle())?;
            cmd.stdin(Stdio::from(stdin))
                .stdout(Stdio::from(rx))
                .stderr(Stdio::from(err));
            let (child, job) = spawn_in_job(&mut cmd, true)?;
            Ok(Self::new(
                File::from(OwnedHandle::from(tx)),
                Some(Ssh {
                    _job: job,
                    child,
                    stdout,
                    stderr,
                    diagnostic: Vec::new(),
                }),
            ))
        })();
        // `cmd` drops here, including its copies of the child's pipe ends.
        result.map_err(|e| format!("cannot run {}: {e}", cmd.get_program().to_string_lossy()))
    }

    fn new(file: File, ssh: Option<Ssh>) -> Self {
        Self {
            file,
            ssh,
            input: Vec::new(),
            output: VecDeque::new(),
            failed: None,
        }
    }

    fn error(&mut self, error: io::Error) -> String {
        match &mut self.ssh {
            Some(ssh) => ssh.reason(),
            None => error.to_string(),
        }
    }

    fn send(&mut self, line: &str) -> io::Result<()> {
        if line.len() >= OUTQ_MAX - self.output.len() {
            return Err(io::Error::other("pipe output queue is full"));
        }
        self.output.extend(line.bytes());
        self.output.push_back(b'\n');
        self.flush()
    }

    fn flush(&mut self) -> io::Result<()> {
        while !self.output.is_empty() {
            let (part, _) = self.output.as_slices();
            // A NOWAIT pipe can report no progress for a write that does not fit.
            let mut len = part.len().min(4096);
            let written = loop {
                let n = self.file.write(&part[..len])?;
                if n != 0 {
                    break n;
                }
                if len == 1 {
                    return Ok(()); // No space even for one byte; try on the next poll.
                }
                len /= 2;
            };
            self.output.drain(..written);
        }
        Ok(())
    }

    fn receive(&mut self) -> io::Result<()> {
        let mut buf = [0u8; 65536];
        if let Some(ssh) = &mut self.ssh {
            ssh.record_stderr(1);
            loop {
                let n = read_available(&mut ssh.stdout, &mut buf)?;
                if n == 0 {
                    return Ok(());
                }
                self.input.extend_from_slice(&buf[..n]);
            }
        }
        loop {
            match self.file.read(&mut buf) {
                Ok(0) => return Err(io::ErrorKind::BrokenPipe.into()),
                Ok(n) => self.input.extend_from_slice(&buf[..n]),
                Err(e) if e.raw_os_error() == Some(ERROR_NO_DATA as i32) => return Ok(()),
                Err(e) => return Err(e),
            }
        }
    }

    fn probe(&mut self, ms: u32) -> Result<(), String> {
        let end = Instant::now() + Duration::from_millis(ms.max(1) as u64);
        let mut written = self.send(r#"{"t":"ping","rid":"edwin-probe"}"#);
        loop {
            let received = self.receive();
            if let Some(lf) = self.input.iter().position(|&b| b == b'\n') {
                if self.input.first() != Some(&b'{') {
                    return Err(format!(
                        "not an edwind: {}",
                        String::from_utf8_lossy(&self.input[..lf]).trim()
                    ));
                }
                self.input.drain(..=lf);
                return Ok(());
            }
            if let Err(error) = written.and(received) {
                // A pipe can close before ssh finishes writing its diagnostic.
                // Bound the startup wait in case another process holds a pipe.
                if let Some(ssh) = &self.ssh {
                    // SAFETY: Child owns the live process handle.
                    unsafe { WaitForSingleObject(ssh.child.as_raw_handle(), 100) };
                }
                return Err(self.error(error));
            }
            let left = end.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(format!("no answer in {} s", ms / 1000));
            }
            std::thread::sleep(left.min(PIPE_POLL_INTERVAL));
            written = self.flush();
        }
    }
}

pub fn sock_open(path: &OsStr, wait: Option<u32>) -> Result<u32, String> {
    let mut pipe = if let Some(spec) = ssh_spec(path) {
        Pipe::ssh(spec)?
    } else {
        if !path.as_encoded_bytes()
            .strip_prefix(PIPE_PREFIX.as_bytes())
            .is_some_and(|name| !name.is_empty() && !name.iter().any(|&b| matches!(b, b'\\' | b'/' | 0)))
        {
            return Err(format!(
                "local edwind on Windows requires a named pipe ({PIPE_PREFIX}NAME)"
            ));
        }
        Pipe::connect(path).map_err(|e| e.to_string())?
    };
    if let Some(ms) = wait {
        pipe.probe(ms)?;
    }
    Ok(register_pipe(pipe))
}

fn register_pipe(pipe: Pipe) -> u32 {
    PIPES.with(|pipes| {
        let mut pipes = pipes.borrow_mut();
        pipes.next_id += 1;
        let id = pipes.next_id;
        pipes.open.insert(id, pipe);
        id
    })
}

pub fn sock_send(id: u32, line: &str) -> bool {
    PIPES.with(|pipes| {
        let mut pipes = pipes.borrow_mut();
        let Some(pipe) = pipes.open.get_mut(&id) else {
            return false;
        };
        if pipe.failed.is_some() {
            return false;
        }
        if let Err(e) = pipe.send(line) {
            pipe.failed = Some(e);
            return false;
        }
        true
    })
}

pub fn sock_error(id: u32) -> Option<String> {
    PIPES.with(|pipes| pipes.borrow_mut().errors.remove(&id))
}

pub fn sock_close(id: u32) {
    PIPES.with(|pipes| pipes.borrow_mut().open.remove(&id));
}

pub fn sock_count() -> usize {
    PIPES.with(|pipes| pipes.borrow().open.len())
}

fn poll_pipes() -> Ready {
    let mut ready = Ready::default();
    PIPES.with(|pipes| {
        let Pipes { open, errors, .. } = &mut *pipes.borrow_mut();
        open.retain(|&id, pipe| {
            let written = pipe.failed.take().map_or_else(|| pipe.flush(), Err);
            // Even a failed write can have a final reply waiting on stdout.
            let received = pipe.receive();
            let result = written.and(received);
            if let Some(lf) = pipe.input.iter().rposition(|&b| b == b'\n') {
                for line in pipe.input[..lf].split(|&b| b == b'\n') {
                    ready
                        .socket_lines
                        .push((id, Some(String::from_utf8_lossy(line).into_owned())));
                }
                pipe.input.drain(..=lf);
            }
            if let Err(e) = result {
                if pipe.ssh.is_some() || e.kind() != io::ErrorKind::BrokenPipe {
                    errors.insert(id, pipe.error(e));
                }
                ready.socket_lines.push((id, None));
                return false;
            }
            true
        });
    });
    ready
}

pub fn wait(timeout: i32) -> Ready {
    let end = (timeout >= 0).then(|| Instant::now() + Duration::from_millis(timeout as u64));
    TTY.with(|tty| {
        let mut tty = tty.borrow_mut();
        loop {
            let mut ready = poll_pipes();
            let resize = tty.as_mut().map(|tty| {
                match tty.poll_input() {
                    Ok(input) => ready.input = input,
                    Err(_) => ready.tty_gone = true,
                }
                let now = Instant::now();
                // Buffer-size events don't necessarily track the visible viewport, and
                // ReadConsoleW filters them out. Poll the viewport even while input is idle.
                if now >= tty.next_resize {
                    tty.next_resize = now + RESIZE_POLL_INTERVAL;
                    if let Ok(size) = console_size(tty.output.as_raw_handle()) {
                        if std::mem::replace(&mut tty.size, size) != size {
                            ready.signals.push("WINCH");
                        }
                    }
                }
                tty.next_resize.saturating_duration_since(now)
            });
            if timeout == 0
                || ready.input.is_some()
                || ready.tty_gone
                || !ready.signals.is_empty()
                || !ready.socket_lines.is_empty()
            {
                return ready;
            }
            let left = end.map(|t| t.saturating_duration_since(Instant::now()));
            if left.is_some_and(|d| d.is_zero()) {
                return ready;
            }
            let pipe_poll = (sock_count() != 0).then_some(PIPE_POLL_INTERVAL);
            let delay = [left, resize, pipe_poll].into_iter().flatten().min();
            if let Some(tty) = tty.as_ref() {
                let ms = delay
                    .unwrap_or(RESIZE_POLL_INTERVAL)
                    .as_nanos()
                    .div_ceil(1_000_000);
                // SAFETY: the console input handle remains alive and is waitable.
                match unsafe { WaitForSingleObject(tty.input.as_raw_handle(), ms as u32) } {
                    WAIT_OBJECT_0 | WAIT_TIMEOUT => {}
                    _ => {
                        ready.tty_gone = true;
                        return ready;
                    }
                }
            } else if let Some(delay) = delay {
                std::thread::sleep(delay);
            } else {
                return ready;
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ssh_round_trips_large_line_and_delivers_final_reply_on_write_failure() {
        let mut cmd = Command::new("node.exe");
        cmd.arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/windows-ssh.cjs"))
            .arg("echo");
        let pipe = Pipe::spawn_ssh(cmd).expect("start SSH echo fixture");
        let child = pipe.ssh.as_ref().unwrap().child.as_raw_handle();
        let id = register_pipe(pipe);
        let payload = format!(r#"{{"data":"{}"}}"#, "0é2😁456789".repeat(12_000));
        assert!(sock_send(id, &payload));
        let deadline = Instant::now() + Duration::from_secs(10);
        let echoed = loop {
            let ready = wait(20);
            if !ready.socket_lines.is_empty() {
                break ready.socket_lines;
            }
            assert!(
                Instant::now() < deadline,
                "large SSH message did not round trip"
            );
        };
        assert_eq!(echoed, [(id, Some(payload))]);

        assert!(sock_send(id, r#"{"t":"close"}"#));
        // SAFETY: the child is owned by the registered pipe, which isn't polled here.
        assert_eq!(unsafe { WaitForSingleObject(child, 5_000) }, WAIT_OBJECT_0);
        assert!(!sock_send(id, r#"{"t":"ping"}"#));
        assert_eq!(
            wait(0).socket_lines,
            [(id, Some(r#"{"t":"last"}"#.into())), (id, None)]
        );
        let _ = sock_error(id);
    }

    #[test]
    fn vt_input_disables_line_editing_echo_and_interrupts() {
        let cooked = ENABLE_LINE_INPUT
            | ENABLE_ECHO_INPUT
            | ENABLE_PROCESSED_INPUT
            | ENABLE_QUICK_EDIT_MODE
            | ENABLE_WINDOW_INPUT
            | ENABLE_MOUSE_INPUT;
        let raw = raw_input_mode(cooked | ENABLE_INSERT_MODE);
        assert_eq!(raw & cooked, 0);
        assert_eq!(
            raw & ENABLE_VIRTUAL_TERMINAL_INPUT,
            ENABLE_VIRTUAL_TERMINAL_INPUT
        );
        assert_eq!(raw & ENABLE_EXTENDED_FLAGS, ENABLE_EXTENDED_FLAGS);
        assert_eq!(raw & ENABLE_INSERT_MODE, ENABLE_INSERT_MODE);
    }

    #[test]
    fn vt_output_processes_escapes_and_delays_end_of_line_wrap() {
        assert_eq!(
            raw_output_mode(ENABLE_WRAP_AT_EOL_OUTPUT),
            ENABLE_WRAP_AT_EOL_OUTPUT
                | ENABLE_PROCESSED_OUTPUT
                | ENABLE_VIRTUAL_TERMINAL_PROCESSING
                | DISABLE_NEWLINE_AUTO_RETURN
        );
    }

    #[test]
    fn viewport_size_uses_inclusive_edges_and_ignores_window_origin() {
        assert_eq!(
            window_size(SMALL_RECT {
                Left: 4,
                Top: 400,
                Right: 83,
                Bottom: 423,
            }),
            Some((80, 24)),
        );
        assert_eq!(window_size(SMALL_RECT::default()), Some((1, 1)));
        assert_eq!(
            window_size(SMALL_RECT {
                Left: 1,
                ..SMALL_RECT::default()
            }),
            None,
        );
    }

    #[test]
    fn a_socket_name_is_one_component_of_a_local_pipe() {
        for name in ["", r"a\b", "a/b", "../b", "a\0b"] {
            let why = sock_open(OsStr::new(&format!("{PIPE_PREFIX}{name}")), None).unwrap_err();
            assert!(why.contains("requires a named pipe"), "{name:?}: {why}");
        }
        let why = sock_open(OsStr::new(&format!("{PIPE_PREFIX}edwin-no-such-pipe")), None).unwrap_err();
        assert!(!why.contains("requires a named pipe"), "{why}");
    }

    #[test]
    fn input_keeps_split_surrogates_and_vt_control_bytes() {
        let mut carry = None;
        assert_eq!(
            decode_input(&mut carry, &[0x1b, b'[' as u16, b'A' as u16, 0xd83d]),
            "\x1b[A",
        );
        assert_eq!(decode_input(&mut carry, &[0xde00, 3, 0]), "😀\x03\0");
        assert_eq!(decode_input(&mut carry, &[0xd800]), "");
        assert_eq!(
            decode_input(&mut carry, &[b'q' as u16, 0xdc00]),
            OsString::from_wide(&[0xd800, b'q' as u16, 0xdc00]),
        );
    }
}
