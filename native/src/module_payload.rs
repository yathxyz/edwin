//! Bounded HTTPS downloads and portable, plain USTAR extraction for the module manager.

use std::collections::HashMap;
use std::ffi::OsStr;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::net::Ipv6Addr;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

const CURL: &str = if cfg!(windows) { "curl.exe" } else { "curl" };
const CURL_SECONDS: u64 = 120;
const POLL_INTERVAL: Duration = Duration::from_millis(20);
const STDERR_LIMIT: usize = 8192;
const BLOCK: usize = 512;
const PATH_LIMIT: usize = 155 + 1 + 100;
const ENTRY_LIMIT: usize = 4096; // includes implicit directories
const FILE_BYTES_LIMIT: usize = 64 * 1024 * 1024;

pub(crate) fn validate_url(url: &str) -> Result<(), String> {
    let invalid = || "expected an absolute HTTPS URL without credentials".to_owned();
    if url.len() > 2048 {
        return Err("HTTPS URL exceeds 2048 bytes".into());
    }
    let rest = url
        .get(..8)
        .filter(|scheme| scheme.eq_ignore_ascii_case("https://"))
        .map(|_| &url[8..])
        .ok_or_else(invalid)?;
    let mut chars = rest.bytes();
    while let Some(b) = chars.next() {
        if b == b'%' {
            if !chars.next().is_some_and(|c| c.is_ascii_hexdigit())
                || !chars.next().is_some_and(|c| c.is_ascii_hexdigit())
            {
                return Err(invalid());
            }
        } else if !b.is_ascii_alphanumeric() && !b"-._~:/?#[]@!$&'()*+,;=".contains(&b) {
            return Err(invalid());
        }
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    let port = if let Some(address) = authority.strip_prefix('[') {
        let (ip, suffix) = address.split_once(']').ok_or_else(invalid)?;
        ip.parse::<Ipv6Addr>().map_err(|_| invalid())?;
        if suffix.is_empty() {
            None
        } else {
            Some(suffix.strip_prefix(':').ok_or_else(invalid)?)
        }
    } else {
        let (host, port) = match authority.split_once(':') {
            Some((host, port)) => (host, Some(port)),
            None => (authority, None),
        };
        let host = host.strip_suffix('.').unwrap_or(host);
        if host.len() > 253
            || !host.split('.').all(|label| {
                !label.is_empty()
                    && label.len() <= 63
                    && !label.starts_with('-')
                    && !label.ends_with('-')
                    && label.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
        {
            return Err(invalid());
        }
        port
    };
    if let Some(port) = port {
        if !port.bytes().all(|b| b.is_ascii_digit()) || !matches!(port.parse::<u16>(), Ok(1..=65535))
        {
            return Err(invalid());
        }
    }
    Ok(())
}

fn curl_command(program: impl AsRef<OsStr>, url: &str, max: usize) -> Command {
    let mut command = Command::new(program);
    command
        .args([
            "--disable", // must be first: do not load the user's curl configuration
            // With a zero hop limit curl reports a redirect as an error rather than returning its body.
            "--proto", "=https", "--proto-redir", "=https", "--location", "--max-redirs", "0",
            "--globoff", "--fail", "--silent", "--show-error", "--connect-timeout", "10",
        ])
        .arg("--max-time")
        .arg(CURL_SECONDS.to_string())
        .arg("--max-filesize")
        .arg(max.to_string())
        .args(["--url", url])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command
}

fn curl_missing() -> String {
    format!("{CURL} is required for module downloads but was not found in PATH")
}

pub(crate) fn fetch_https(url: &str, max: usize, cancelled: &AtomicBool) -> Result<Vec<u8>, String> {
    check_cancelled(cancelled)?;
    validate_url(url)?;
    #[cfg(not(windows))]
    let mut command = curl_command(CURL, url, max);
    #[cfg(windows)]
    let mut command = {
        use std::os::windows::process::CommandExt;
        // Use an absolute .exe from PATH, rather than an implicit Windows search location.
        let paths = std::env::var_os("PATH").ok_or_else(curl_missing)?;
        let exe = std::env::split_paths(&paths)
            .filter(|dir| !dir.as_os_str().is_empty())
            .filter_map(|dir| std::path::absolute(dir.join(CURL)).ok())
            .find(|candidate| candidate.is_file())
            .ok_or_else(curl_missing)?;
        let mut command = curl_command(exe, url, max);
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
        command
    };
    check_cancelled(cancelled)?;
    let mut child = command.spawn().map_err(|err| match err.kind() {
        io::ErrorKind::NotFound => curl_missing(),
        _ => format!("could not start {CURL}: {err}"),
    })?;
    supervise_download(&mut child, max, cancelled)
}

fn supervise_download(child: &mut Child, max: usize, cancelled: &AtomicBool) -> Result<Vec<u8>, String> {
    let result = receive_download(child, max, cancelled);
    if let Err(error) = &result {
        // A blocked pipe reader does not own the child. Kill and reap it before reporting an
        // error; terminating curl also closes its pipes, allowing the readers to finish.
        if let Err(err) = child.kill() {
            if !matches!(child.try_wait(), Ok(Some(_))) {
                return Err(format!("{error}; could not terminate {CURL}: {err}"));
            }
        }
        if let Err(err) = child.wait() {
            return Err(format!("{error}; could not reap {CURL}: {err}"));
        }
    }
    result
}

fn check_cancelled(cancelled: &AtomicBool) -> Result<(), String> {
    if cancelled.load(Ordering::Acquire) {
        Err("module operation cancelled".into())
    } else {
        Ok(())
    }
}

fn check_transfer(cancelled: &AtomicBool, started: Instant) -> Result<(), String> {
    check_cancelled(cancelled)?;
    if started.elapsed() >= Duration::from_secs(CURL_SECONDS + 5) {
        return Err(format!("{CURL} did not finish the HTTPS download in time"));
    }
    Ok(())
}

fn join_reader<T>(reader: JoinHandle<T>, cancelled: &AtomicBool, started: Instant) -> Result<T, String> {
    while !reader.is_finished() {
        check_transfer(cancelled, started)?;
        thread::sleep(POLL_INTERVAL);
    }
    reader.join().map_err(|_| format!("{CURL} pipe reader failed"))
}

fn receive_download(child: &mut Child, max: usize, cancelled: &AtomicBool) -> Result<Vec<u8>, String> {
    let started = Instant::now();
    let stdout = child.stdout.take().expect("curl stdout is piped");
    let stderr = child.stderr.take().expect("curl stderr is piped");
    let stdout = thread::Builder::new()
        .spawn(move || read_download(stdout, max))
        .map_err(|err| format!("could not start {CURL} stdout reader: {err}"))?;
    let stderr = thread::Builder::new()
        .spawn(move || read_diagnostics(stderr))
        .map_err(|err| format!("could not start {CURL} stderr reader: {err}"))?;
    let data = join_reader(stdout, cancelled, started)??;
    let diagnostic = join_reader(stderr, cancelled, started)?;
    let status = loop {
        check_transfer(cancelled, started)?;
        match child.try_wait().map_err(|err| format!("could not wait for {CURL}: {err}"))? {
            Some(status) => break status,
            None => thread::sleep(POLL_INTERVAL),
        }
    };
    if status.success() {
        return Ok(data);
    }
    let message = if status.code() == Some(63) {
        download_limit(max)
    } else {
        format!("HTTPS download failed ({CURL}: {status})")
    };
    match diagnostic {
        Ok((diagnostic, truncated)) => {
            let text = String::from_utf8_lossy(&diagnostic);
            let text = text.trim();
            if text.is_empty() {
                Err(message)
            } else {
                let suffix = if truncated { " [truncated]" } else { "" };
                Err(format!("{message}: {text:?}{suffix}"))
            }
        }
        Err(err) => Err(format!("{message}; could not read {CURL} diagnostics: {err}")),
    }
}

fn read_retry(reader: &mut impl Read, buf: &mut [u8]) -> io::Result<usize> {
    loop {
        match reader.read(buf) {
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            result => return result,
        }
    }
}

fn download_limit(max: usize) -> String {
    format!("HTTPS download exceeds the {max}-byte limit")
}

fn read_download(mut reader: impl Read, max: usize) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    let mut buf = [0; 8192];
    loop {
        let remaining = max - bytes.len();
        let probe = remaining.saturating_add(1).min(buf.len());
        let n = read_retry(&mut reader, &mut buf[..probe])
            .map_err(|err| format!("could not read {CURL} download: {err}"))?;
        if n == 0 {
            return Ok(bytes);
        }
        if n > remaining {
            return Err(download_limit(max));
        }
        if n > bytes.capacity() - bytes.len() {
            let capacity = bytes.capacity().saturating_mul(2).max(bytes.len() + n).min(max);
            bytes.try_reserve_exact(capacity - bytes.len()).map_err(|err| {
                format!("could not allocate memory for the HTTPS download: {err}")
            })?;
        }
        bytes.extend_from_slice(&buf[..n]);
    }
}

fn read_diagnostics(mut reader: impl Read) -> io::Result<(Vec<u8>, bool)> {
    let mut bytes = Vec::new();
    let mut buf = [0; 4096];
    let mut truncated = false;
    loop {
        let n = read_retry(&mut reader, &mut buf)?;
        if n == 0 {
            return Ok((bytes, truncated));
        }
        let keep = n.min(STDERR_LIMIT - bytes.len());
        bytes.extend_from_slice(&buf[..keep]);
        truncated |= n > keep;
    }
}

#[derive(Clone, Copy)]
enum Member<'a> {
    Parent,
    Directory,
    File(&'a [u8]),
}

struct Entry<'a> {
    name: Box<str>,
    member: Member<'a>,
}

#[derive(Default)]
struct Entries<'a> {
    by_path: HashMap<Box<str>, usize>,
    ordered: Vec<Entry<'a>>,
}

impl<'a> Entries<'a> {
    fn record(&mut self, path: &str, member: Member<'a>, max: usize) -> Result<(), String> {
        let mut folded = [0; PATH_LIMIT];
        let folded = &mut folded[..path.len()];
        folded.copy_from_slice(path.as_bytes());
        folded.make_ascii_lowercase();
        let folded = std::str::from_utf8(folded).expect("validated ASCII path");
        for (end, _) in path.match_indices('/') {
            self.insert(&path[..end], &folded[..end], Member::Parent, max)?;
        }
        self.insert(path, folded, member, max)
    }

    fn insert(&mut self, path: &str, folded: &str, member: Member<'a>, max: usize) -> Result<(), String> {
        if let Some(&index) = self.by_path.get(folded) {
            let entry = &mut self.ordered[index];
            if &*entry.name != path {
                return Err(format!("USTAR path {path:?} aliases {:?}", entry.name));
            }
            return match (entry.member, member) {
                (Member::Directory | Member::Parent, Member::Parent) => Ok(()),
                (Member::Parent, Member::Directory) => {
                    entry.member = member;
                    Ok(())
                }
                _ => Err(format!("duplicate or conflicting USTAR path {path:?}")),
            };
        }
        if self.ordered.len() == max {
            return Err(format!("USTAR archive exceeds the {max}-entry limit"));
        }
        self.by_path.insert(folded.into(), self.ordered.len());
        self.ordered.push(Entry { name: path.into(), member });
        Ok(())
    }
}

fn zeroes(bytes: &[u8]) -> bool {
    bytes.iter().all(|&b| b == 0)
}

fn octal(field: &[u8]) -> Option<u64> {
    let start = field.iter().position(|&b| b != b' ')?;
    let end = field[start..].iter().position(|&b| matches!(b, b' ' | 0))? + start;
    if start == end || !field[end..].iter().all(|&b| matches!(b, b' ' | 0)) {
        return None;
    }
    field[start..end].iter().try_fold(0u64, |value, &digit| {
        (b'0'..=b'7').contains(&digit).then(|| value * 8 + u64::from(digit - b'0'))
    })
}

fn text_field(field: &[u8]) -> Result<&[u8], String> {
    let size = field.iter().position(|&b| b == 0).unwrap_or(field.len());
    if !zeroes(&field[size..]) {
        return Err("nonzero bytes after a USTAR text field terminator".into());
    }
    Ok(&field[..size])
}

fn checksum(header: &[u8]) -> u64 {
    header[..148].iter().chain(&header[156..]).map(|&b| u64::from(b)).sum::<u64>() + 8 * u64::from(b' ')
}

fn header_size(header: &[u8]) -> Result<u64, String> {
    if &header[257..263] != b"ustar\0" || &header[263..265] != b"00" {
        return Err("archive must use plain POSIX USTAR headers".into());
    }
    if octal(&header[148..156]) != Some(checksum(header)) {
        return Err("invalid USTAR header checksum".into());
    }
    if !zeroes(&header[157..257]) || !zeroes(&header[500..]) {
        return Err("unexpected link target or reserved USTAR header data".into());
    }
    for field in [&header[329..337], &header[337..345]] {
        if !field.iter().all(|&b| matches!(b, b' ' | 0)) && octal(field) != Some(0) {
            return Err("unexpected USTAR device metadata".into());
        }
    }
    for field in [&header[100..108], &header[108..116], &header[116..124], &header[136..148]] {
        if octal(field).is_none() {
            return Err("invalid numeric USTAR metadata".into());
        }
    }
    text_field(&header[265..297])?;
    text_field(&header[297..329])?;
    octal(&header[124..136]).ok_or_else(|| "invalid USTAR member size".into())
}

// Use the same portable namespace on both hosts. In particular, a tilde can
// denote a generated Windows 8.3 alias, and ASCII folding is sufficient here.
fn portable_component(part: &str) -> bool {
    if part.is_empty()
        || part.ends_with(['.', ' '])
        || !part.bytes().all(|b| {
            (b' '..=b'~').contains(&b)
                && !matches!(b, b'<' | b'>' | b':' | b'"' | b'\\' | b'|' | b'?' | b'*' | b'~')
        })
    {
        return false;
    }
    let stem = part.split('.').next().unwrap_or_default().trim_end_matches(' ');
    !["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$", "CLOCK$"]
        .iter()
        .any(|name| stem.eq_ignore_ascii_case(name))
        && !(stem.len() == 4
            && stem.as_bytes()[3].is_ascii_digit()
            && (stem[..3].eq_ignore_ascii_case("COM") || stem[..3].eq_ignore_ascii_case("LPT")))
}

fn member_path<'a>(header: &'a [u8], path: &'a mut [u8; PATH_LIMIT], directory: bool) -> Result<&'a str, String> {
    let name = text_field(&header[..100])?;
    let prefix = text_field(&header[345..500])?;
    if name.is_empty() {
        return Err("empty USTAR member name".into());
    }
    let bytes = if prefix.is_empty() {
        name
    } else {
        path[..prefix.len()].copy_from_slice(prefix);
        path[prefix.len()] = b'/';
        let end = prefix.len() + 1 + name.len();
        path[prefix.len() + 1..end].copy_from_slice(name);
        &path[..end]
    };
    let raw = std::str::from_utf8(bytes).map_err(|_| "non-ASCII USTAR member name".to_owned())?;
    let relative = if directory { raw.strip_suffix('/').unwrap_or(raw) } else { raw };
    if !relative.split('/').all(portable_component) {
        return Err(format!("non-portable or non-relative USTAR path {raw:?}"));
    }
    Ok(relative)
}

fn parse_ustar<'a>(mut bytes: &'a [u8], cancelled: &AtomicBool, max_entries: usize, max_data: usize) -> Result<Vec<Entry<'a>>, String> {
    if bytes.len() % BLOCK != 0 {
        return Err("USTAR archive has a truncated block".into());
    }
    let mut entries = Entries::default();
    let mut remaining = max_data as u64;
    let mut path = [0; PATH_LIMIT];
    while bytes.len() >= BLOCK {
        check_cancelled(cancelled)?;
        let (header, rest) = bytes.split_at(BLOCK);
        if zeroes(header) {
            if rest.len() < BLOCK {
                return Err("USTAR archive requires two zero end blocks".into());
            }
            for block in rest.chunks_exact(BLOCK) {
                check_cancelled(cancelled)?;
                if !zeroes(block) {
                    return Err("unexpected data after the USTAR end marker".into());
                }
            }
            return Ok(entries.ordered);
        }
        let size = header_size(header)?;
        let directory = match header[156] {
            b'0' | 0 => false,
            b'5' => true,
            kind => return Err(format!("unsupported USTAR member type {kind:#04x}; only files and directories are allowed")),
        };
        let name = member_path(header, &mut path, directory)?;
        if directory && size != 0 {
            return Err(format!("USTAR directory {name:?} contains data"));
        }
        if size > remaining {
            return Err(format!("USTAR archive exceeds the {max_data}-byte unpacked file limit"));
        }
        remaining -= size;
        let size = size as usize;
        let Some(padded) = size.checked_add((BLOCK - size % BLOCK) % BLOCK) else {
            return Err("USTAR member size overflows its padded block size".into());
        };
        if padded > rest.len() {
            return Err(format!("truncated USTAR data for {name:?}"));
        }
        if !zeroes(&rest[size..padded]) {
            return Err(format!("nonzero USTAR data padding for {name:?}"));
        }
        let member = if directory { Member::Directory } else { Member::File(&rest[..size]) };
        entries.record(name, member, max_entries)?;
        bytes = &rest[padded..];
    }
    Err("USTAR archive has no end marker".into())
}

#[cfg(not(windows))]
fn is_reparse_point(_: &fs::Metadata) -> bool {
    false
}

#[cfg(windows)]
fn is_reparse_point(metadata: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

/// The caller must own the existing, empty staging directory exclusively and discard it on error.
/// The whole archive is validated before any entry is written.
pub(crate) fn unpack_tar(bytes: &[u8], fresh: &Path, cancelled: &AtomicBool) -> Result<(), String> {
    check_cancelled(cancelled)?;
    let (Some(parent), Some(leaf)) = (fresh.parent(), fresh.file_name()) else {
        return Err(format!("module staging path {fresh:?} is not a fresh directory"));
    };
    // Strip trailing separators and `.` so lstat checks the leaf rather than following it.
    let staging = parent.join(leaf);
    let fresh = staging.as_path();
    let fresh_error = |err| format!("cannot inspect module staging directory {fresh:?}: {err}");
    let meta = fs::symlink_metadata(fresh).map_err(fresh_error)?;
    if !meta.is_dir() || is_reparse_point(&meta) {
        return Err(format!("module staging path {fresh:?} is not a fresh directory"));
    }
    if fs::read_dir(fresh).map_err(fresh_error)?.next().transpose().map_err(fresh_error)?.is_some() {
        return Err(format!("module staging directory {fresh:?} is not empty"));
    }
    let entries = parse_ustar(bytes, cancelled, ENTRY_LIMIT, FILE_BYTES_LIMIT)?;
    for Entry { name, member } in entries {
        check_cancelled(cancelled)?;
        let path = fresh.join(&*name);
        let write_error = |err| format!("cannot extract USTAR member {name:?}: {err}");
        match member {
            Member::Parent | Member::Directory => fs::create_dir(&path).map_err(write_error)?,
            Member::File(data) => {
                let mut file = OpenOptions::new().write(true).create_new(true).open(&path).map_err(write_error)?;
                for chunk in data.chunks(64 * 1024) {
                    check_cancelled(cancelled)?;
                    file.write_all(chunk).map_err(write_error)?;
                }
            }
        }
    }
    check_cancelled(cancelled)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::AtomicUsize;

    static NOT_CANCELLED: AtomicBool = AtomicBool::new(false);

    fn set_octal(field: &mut [u8], value: u64) {
        let width = field.len() - 1;
        let digits = format!("{value:0width$o}");
        field[..width].copy_from_slice(digits.as_bytes());
        field[width] = 0;
    }

    fn set_checksum(header: &mut [u8]) {
        let value = checksum(header);
        set_octal(&mut header[148..155], value);
        header[155] = b' ';
    }

    fn member(name: &str, prefix: &str, kind: u8, data: &[u8]) -> Vec<u8> {
        let mut header = [0; BLOCK];
        header[..name.len()].copy_from_slice(name.as_bytes());
        header[345..345 + prefix.len()].copy_from_slice(prefix.as_bytes());
        header[257..263].copy_from_slice(b"ustar\0");
        header[263..265].copy_from_slice(b"00");
        set_octal(&mut header[100..108], 0o7777);
        set_octal(&mut header[108..116], 999);
        set_octal(&mut header[116..124], 999);
        set_octal(&mut header[124..136], data.len() as u64);
        set_octal(&mut header[136..148], 1);
        header[156] = kind;
        set_checksum(&mut header);
        let mut entry = header.to_vec();
        entry.extend_from_slice(data);
        entry.resize(entry.len().div_ceil(BLOCK) * BLOCK, 0);
        entry
    }

    fn file(name: &str) -> Vec<u8> {
        member(name, "", b'0', b"payload")
    }

    fn archive(entries: impl IntoIterator<Item = Vec<u8>>) -> Vec<u8> {
        let mut bytes: Vec<u8> = entries.into_iter().flatten().collect();
        bytes.resize(bytes.len() + 2 * BLOCK, 0);
        bytes
    }

    fn reject(bytes: &[u8], message: &str) {
        let error = parse_ustar(bytes, &NOT_CANCELLED, ENTRY_LIMIT, FILE_BYTES_LIMIT)
            .err()
            .expect("expected archive rejection");
        assert!(error.contains(message), "{error:?} does not contain {message:?}");
    }

    struct Scratch(PathBuf);

    impl Scratch {
        fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            loop {
                let id = NEXT.fetch_add(1, Ordering::Relaxed);
                let path = std::env::temp_dir().join(format!("edwin-module-payload-{}-{id}", std::process::id()));
                match fs::create_dir(&path) {
                    Ok(()) => return Self(path),
                    Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
                    Err(err) => panic!("cannot create scratch directory: {err}"),
                }
            }
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn extracts_plain_ustar_without_archive_permissions() {
        let prefix = format!("Docs/{}", "n".repeat(140));
        let long_name = "f".repeat(100);
        let mut bytes = archive([
            member("lib/sample.scm", "", b'0', b"first"),
            member("lib/", "", b'5', b""), // parent may be described later
            member("empty/", "", b'5', b""),
            member(&long_name, &prefix, 0, &[17; BLOCK]), // full-length name, old regular flag
            member("empty.scm", "", b'0', b""),
        ]);
        bytes.resize(bytes.len() + BLOCK, 0); // POSIX tar can pad the final record with zeroes
        let scratch = Scratch::new();
        unpack_tar(&bytes, &scratch.0, &NOT_CANCELLED).unwrap();
        let sample = scratch.0.join("lib/sample.scm");
        assert_eq!(fs::read(&sample).unwrap(), b"first");
        assert_eq!(fs::read(scratch.0.join(prefix).join(long_name)).unwrap(), [17; BLOCK]);
        assert!(scratch.0.join("empty").is_dir());
        assert_eq!(fs::metadata(scratch.0.join("empty.scm")).unwrap().len(), 0);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&sample).unwrap().permissions().mode() & 0o7111, 0);
        }
    }

    #[test]
    fn rejects_escaping_and_nonportable_paths() {
        for name in [
            "", ".", "..", "/abs", "../up", "nested/../up", "./here", "nested/./here",
            "nested//double", "regular/", "C:/abs", "C:relative", "name:stream", "nested\\back",
            "\\\\server\\share", "name.", "name ", "name./child", "name /child",
            "NuL.txt", "NUL .txt", "CoN", "prn", "aux", "COM1.bin", "lpt9",
            "COM¹.txt", "CONIN$", "conout$.scm", "CLOCK$", "SAMPLE~1", "x\u{7f}", "caf\u{e9}",
            "x?y", "x*y", "x<y", "x>y", "x|y", "x\"y", "x\ny",
        ] {
            let bytes = archive([file(name)]);
            let error = parse_ustar(&bytes, &NOT_CANCELLED, ENTRY_LIMIT, FILE_BYTES_LIMIT).err();
            assert!(error.is_some(), "accepted {name:?}");
        }
        for prefix in ["/abs", "a/..", "a/", "C:/drive", "nested/NUL"] {
            let bytes = archive([member("file.scm", prefix, b'0', b"")]);
            reject(&bytes, "non-portable");
        }
        reject(&archive([member("a//", "", b'5', b"")]), "non-portable");
    }

    #[test]
    fn rejects_duplicate_conflicting_and_case_aliased_members() {
        reject(&archive([file("file"), file("file")]), "duplicate");
        reject(&archive([file("Case"), file("case")]), "aliases");
        reject(&archive([file("Parent/a"), file("parent/b")]), "aliases");
        reject(&archive([file("parent"), file("parent/child")]), "conflicting");
        reject(&archive([file("parent/child"), file("parent")]), "conflicting");
        reject(&archive([file("a/b"), member("b", "a", b'0', b"")]), "duplicate");
        reject(&archive([
            member("d/", "", b'5', b""),
            member("d", "", b'5', b""),
        ]), "duplicate");
    }

    #[test]
    fn rejects_links_devices_and_extension_members() {
        // Hard/symbolic links, devices, FIFO, contiguous file, vendor extensions,
        // PAX local/global metadata, GNU long names/links and sparse files.
        for kind in *b"123467VxgLKSpX" {
            reject(&archive([member("entry", "", kind, b"")]), "member type");
        }
        reject(&archive([member("dir/", "", b'5', b"data")]), "contains data");
        for (position, value, error) in [
            (257, b'v', "plain POSIX USTAR"),
            (264, b'1', "plain POSIX USTAR"),
            (157, b'a', "link target"),
            (500, 1, "reserved"),
            (329, b'1', "device metadata"),
            (337, b'1', "device metadata"),
            (100, b'8', "numeric"),
            (136, b'-', "numeric"),
            (124, 0x80, "member size"), // GNU base-256 numeric encoding
            (15, b'a', "text field terminator"),
            (267, b'a', "text field terminator"),
        ] {
            let mut entry = file("entry");
            entry[position] = value;
            set_checksum(&mut entry[..BLOCK]);
            reject(&archive([entry]), error);
        }
    }

    #[test]
    fn rejects_bad_checksum_padding_and_end_framing() {
        let mut data = archive([file("entry")]);
        data[0] = b'E';
        reject(&data, "checksum");
        let mut data = archive([file("entry")]);
        data[BLOCK + b"payload".len()] = 1;
        reject(&data, "data padding");
        let mut data = archive([file("entry")]);
        data.pop();
        reject(&data, "truncated block");
        let mut data = archive([file("entry")]);
        data.truncate(data.len() - BLOCK);
        reject(&data, "two zero end blocks");
        data.truncate(data.len() - BLOCK);
        reject(&data, "no end marker");
        let mut data = archive([file("entry")]);
        data.extend(file("hidden"));
        reject(&data, "after the USTAR end marker");
        let mut bad = file("truncated");
        set_octal(&mut bad[124..136], (4 * BLOCK) as u64);
        set_checksum(&mut bad[..BLOCK]);
        reject(&archive([bad]), "truncated USTAR data");
    }

    #[test]
    fn bounds_entry_count_including_parents_and_total_file_bytes() {
        let bytes = archive([file("parent/one"), file("two")]);
        assert!(parse_ustar(&bytes, &NOT_CANCELLED, 3, 14).is_ok());
        let entries = parse_ustar(&bytes, &NOT_CANCELLED, 2, 14).err().unwrap();
        assert!(entries.contains("2-entry limit"), "{entries}");
        let data = parse_ustar(&bytes, &NOT_CANCELLED, 3, 13).err().unwrap();
        assert!(data.contains("13-byte"), "{data}");
    }

    #[test]
    fn requires_fresh_staging_and_validates_before_writing() {
        let scratch = Scratch::new();
        let bytes = archive([file("safe"), file("../bad")]);
        assert!(unpack_tar(&bytes, &scratch.0, &NOT_CANCELLED).is_err());
        assert!(fs::read_dir(&scratch.0).unwrap().next().is_none());

        let bytes = archive([file("safe")]);
        let cancelled = AtomicBool::new(true);
        assert!(unpack_tar(&bytes, &scratch.0, &cancelled).unwrap_err().contains("cancelled"));
        let not_dir = scratch.0.join("missing");
        assert!(unpack_tar(&bytes, &not_dir, &NOT_CANCELLED).is_err());
        fs::write(&not_dir, b"file").unwrap();
        assert!(unpack_tar(&bytes, &not_dir, &NOT_CANCELLED).is_err());
        assert!(unpack_tar(&bytes, &scratch.0, &NOT_CANCELLED).unwrap_err().contains("not empty"));

        #[cfg(unix)]
        {
            let real = scratch.0.join("real");
            let link = scratch.0.join("link");
            fs::create_dir(&real).unwrap();
            std::os::unix::fs::symlink(&real, &link).unwrap();
            assert!(unpack_tar(&bytes, &link, &NOT_CANCELLED).unwrap_err().contains("not a fresh directory"));
            assert!(unpack_tar(&bytes, &link.join("."), &NOT_CANCELLED).unwrap_err().contains("not a fresh directory"));
            assert!(fs::read_dir(&real).unwrap().next().is_none());
        }
    }

    #[test]
    fn validates_https_urls_and_curl_argv() {
        let url = "https://example.test/[1,2]?q=a%20b&token=@c";
        for good in [url, "HTTPS://example.test.", "https://[::1]:443/", "https://127.0.0.1/", "https://localhost:8443/"] {
            validate_url(good).unwrap();
        }
        for bad in [
            "", "http://example.test", "file:///etc/passwd", "https:/example.test",
            "//example.test", "https:///no-host", "https://user:pass@example.test",
            "https://example.test@evil.test", "https://example.test\\@evil.test",
            "https://example.test:0", "https://example.test:+1", "https://example.test:",
            "https://example.test:65536", "https://[::1", "https://[::1]x",
            "https://[not-an-ip]", "https://a..test", "https://-a.test", "https://a.test/bad%9",
            "https://a.test/bad%XX", "https://a.test/space here", "https://a.test/new\nline",
        ] {
            assert!(validate_url(bad).is_err(), "accepted {bad:?}");
        }
        let command = curl_command(CURL, url, 1234);
        assert_eq!(command.get_program(), OsStr::new(CURL));
        let args: Vec<_> = command.get_args().map(|arg| arg.to_str().unwrap()).collect();
        assert_eq!(args, [
            "--disable", "--proto", "=https", "--proto-redir", "=https", "--location",
            "--max-redirs", "0", "--globoff", "--fail", "--silent", "--show-error",
            "--connect-timeout", "10", "--max-time", "120", "--max-filesize", "1234",
            "--url", url,
        ]);
        assert!(fetch_https(url, 1234, &AtomicBool::new(true)).unwrap_err().contains("cancelled"));
    }

    #[test]
    fn stream_limits_do_not_rely_on_curl() {
        assert_eq!(read_download(&b""[..], 0).unwrap(), b"");
        assert_eq!(read_download(&b"hello"[..], 5).unwrap(), b"hello");
        assert!(read_download(&b"hello!"[..], 5).unwrap_err().contains("5-byte"));
        assert!(read_download(&b"!"[..], 0).unwrap_err().contains("0-byte"));
        let large = vec![7; STDERR_LIMIT + 500];
        let (stderr, truncated) = read_diagnostics(large.as_slice()).unwrap();
        assert_eq!(stderr.len(), STDERR_LIMIT);
        assert!(truncated);
    }

    #[test]
    fn stalled_transfer_child() {
        if let Some(ready) = std::env::var_os("EDWIN_TEST_STALLED_TRANSFER_CHILD") {
            // Filling the stdout pipe proves the supervisor started draining it before cancellation.
            io::stdout().write_all(&vec![b'x'; 1 << 20]).unwrap();
            fs::write(ready, "").unwrap();
            io::copy(&mut io::stdin(), &mut io::sink()).unwrap();
        }
    }

    #[test]
    fn cancellation_kills_and_reaps_the_stalled_direct_process() {
        let (_, module) = module_path!().split_once("::").unwrap();
        let scratch = Scratch::new();
        let ready = scratch.0.join("started");
        let mut child = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", &format!("{module}::stalled_transfer_child")])
            .env("EDWIN_TEST_STALLED_TRANSFER_CHILD", &ready)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        let stdin = child.stdin.take().unwrap();
        let cancelled = AtomicBool::new(false);
        let (done, finished) = std::sync::mpsc::channel();
        let (result, started) = thread::scope(|scope| {
            let cancelled = &cancelled;
            let cancel = scope.spawn(move || {
                let end = Instant::now() + Duration::from_secs(10);
                while !ready.exists() && Instant::now() < end {
                    thread::sleep(POLL_INTERVAL);
                }
                let started = ready.exists();
                cancelled.store(true, Ordering::Release);
                // Release a regressed supervisor that failed to kill the child.
                let _ = finished.recv_timeout(Duration::from_secs(10));
                drop(stdin);
                started
            });
            let result = supervise_download(&mut child, 2 << 20, &cancelled);
            let _ = done.send(());
            (result, cancel.join().unwrap())
        });
        assert!(started, "the transfer never started draining stdout");
        assert!(result.unwrap_err().contains("cancelled"));
        assert!(!child.try_wait().unwrap().expect("transfer was not reaped").success());
    }
}
