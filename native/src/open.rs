//! Opening a file or URL in the desktop's own application (references, mail parts): `xdg-open TARGET`, found on
//! PATH, with an argv of exactly those two, never a shell.
//!
//! What it is handed decides what runs, so the target is checked first. A URL's scheme is one of http, https,
//! mailto and file; a mailto never names an attachment. A local file is pinned and checked by descriptor.
//! The opener gets a private read-only snapshot, retaining its canonical basename and file extension but
//! not allowing a change to the source pathname or contents to change what is handed off. A .desktop file,
//! a file with an execute bit, and a script or program by its content (#!, ELF) are never opened. Any other
//! file whose type is not on the allow-list below opens only when the caller says the user confirmed it.
//!
//! The opener outlives the call and the program, as the application it starts does: it is not one of proc.rs's
//! children (those are ended with the program). It runs in a session of its own with no terminal and nothing on
//! its standard input, output or error, and a thread of its own waits for it, so it is never left a zombie and
//! the loop never waits for it.
//! A desktop dispatch may forward the staged pathname to an existing app, so successful handoffs leave the
//! snapshot for system temporary-file cleanup rather than removing it at xdg-open or editor exit.

use std::ffi::{OsStr, OsString};
use std::fs::{self, File, OpenOptions, Permissions};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// The opener, looked up on PATH.
const OPENER: &str = "xdg-open";

/// Extensions (lower case) of the files that open without a confirmation.
#[rustfmt::skip]
const ALLOWED: &[&str] = &[
    // documents
    "pdf", "epub", "djvu", "djv", "ps", "eps", "odt", "ods", "odp", "odg", "doc", "docx", "xls",
    "xlsx", "ppt", "pptx", "rtf",
    // plain text
    "txt", "md", "csv", "tsv", "tex", "bib", "log",
    // images
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "tif", "tiff", "avif", "heic", "heif",
    // audio
    "mp3", "ogg", "oga", "opus", "flac", "wav", "m4a", "aac",
    // video
    "mp4", "m4v", "mkv", "webm", "mov", "avi", "ogv",
];

/// Open TARGET with xdg-open. Err says why it was refused or could not start.
pub fn open(target: &OsStr, confirmed: bool) -> Result<(), String> {
    open_with(OPENER, target, confirmed)
}

/// As open, with PROGRAM as the opener (the tests' fake).
fn open_with(program: &str, target: &OsStr, confirmed: bool) -> Result<(), String> {
    open_checked(target, confirmed, |arg| launch(program, arg))
}

fn open_checked(
    target: &OsStr,
    confirmed: bool,
    launch: impl FnOnce(&OsStr) -> Result<(), String>,
) -> Result<(), String> {
    let mut target = check(target, confirmed)?;
    launch(target.arg())?;
    if let Target::File { stage, .. } = &mut target {
        stage.handed_off = true;
    }
    Ok(())
}

/// The argument the opener gets for TARGET, or why it is refused.
fn check(target: &OsStr, confirmed: bool) -> Result<Target<'_>, String> {
    let bytes = target.as_bytes();
    if bytes.is_empty() {
        return Err("Nothing to open".into());
    }
    if bytes.utf8_chunks().any(|chunk| chunk.valid().chars().any(char::is_control)) {
        return Err(format!("Not opened: {target:?} holds a control character"));
    }
    if bytes.starts_with(b"-") {
        return Err(format!("Not opened: {} reads as an option", target.to_string_lossy()));
    }
    if bytes.starts_with(b"/") {
        return check_file(Path::new(target), confirmed);
    }
    let Some(target) = target.to_str() else {
        return Err(format!("Not opened: {target:?} is not a valid URL or an absolute file name"));
    };
    let Some((scheme, rest)) = target.split_once(':').filter(|(s, _)| is_scheme(s)) else {
        return Err(format!(
            "Not opened: {target} is neither a URL nor an absolute file name"
        ));
    };
    if target.chars().any(char::is_whitespace) {
        return Err(format!("Not opened: the URL {target:?} holds a space"));
    }
    match scheme.to_ascii_lowercase().as_str() {
        "http" | "https" => Ok(Target::Url(target)),
        "mailto" => {
            // Some mail programs attach a local file that a mailto: URL names.
            let query = rest.split_once('?').map_or("", |(_, q)| q);
            let query = String::from_utf8_lossy(&decode(query.as_bytes())?).to_ascii_lowercase();
            if query.contains("attach") {
                return Err(format!("Not opened: {target} names an attachment"));
            }
            Ok(Target::Url(target))
        }
        "file" => check_file(&file_path(rest)?, confirmed),
        s => Err(format!(
            "Not opened: {s}: is not a scheme Edwin opens (http, https, mailto, file)"
        )),
    }
}

enum Target<'a> {
    Url(&'a str),
    File { path: PathBuf, stage: Staging },
}

impl Target<'_> {
    fn arg(&self) -> &OsStr {
        match self {
            Self::Url(url) => OsStr::new(url),
            Self::File { path, .. } => path.as_os_str(),
        }
    }
}

struct Staging {
    dir: PathBuf,
    handed_off: bool,
}

impl Staging {
    fn new() -> io::Result<Self> {
        let mut name = *b"/tmp/edwin-open.XXXXXXXX\0";
        // SAFETY: name is a writable C string with trailing Xs. mkdtemp creates the directory
        // atomically, with no permissions for group or others regardless of the editor's umask.
        if unsafe { libc::mkdtemp(name.as_mut_ptr().cast()) }.is_null() {
            return Err(io::Error::last_os_error());
        }
        Ok(Self {
            dir: OsStr::from_bytes(&name[..name.len() - 1]).into(),
            handed_off: false,
        })
    }
}

impl Drop for Staging {
    fn drop(&mut self) {
        if !self.handed_off {
            let _ = fs::remove_dir_all(&self.dir);
        }
    }
}

fn is_scheme(s: &str) -> bool {
    let mut cs = s.chars();
    cs.next().is_some_and(|c| c.is_ascii_alphabetic())
        && cs.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'))
}

/// The file a file: URL's REST (what follows "file:") names: an absolute path, on this machine, with no query or
/// fragment.
fn file_path(rest: &str) -> Result<PathBuf, String> {
    if rest.contains(['?', '#']) {
        return Err("Not opened: a file: URL with a query or a fragment".into());
    }
    let path = match rest.strip_prefix("//") {
        Some(r) => {
            let (host, path) = r.split_at(r.find('/').unwrap_or(r.len()));
            if !(host.is_empty() || host.eq_ignore_ascii_case("localhost")) {
                return Err(format!(
                    "Not opened: a file: URL of another machine ({host})"
                ));
            }
            path
        }
        None => rest,
    };
    if !path.starts_with('/') {
        return Err("Not opened: a file: URL with no absolute path".into());
    }
    let bytes = decode(path.as_bytes())?;
    if bytes.contains(&0) {
        return Err("Not opened: a file name with a NUL".into());
    }
    Ok(PathBuf::from(OsString::from_vec(bytes)))
}

/// Percent-decoding.
fn decode(s: &[u8]) -> Result<Vec<u8>, String> {
    let hex = |b: u8| (b as char).to_digit(16);
    let mut out = Vec::with_capacity(s.len());
    let mut i = 0;
    while i < s.len() {
        if s[i] == b'%' {
            let (Some(h), Some(l)) = (
                s.get(i + 1).and_then(|&b| hex(b)),
                s.get(i + 2).and_then(|&b| hex(b)),
            ) else {
                return Err("Not opened: a broken %-escape".into());
            };
            out.push((h * 16 + l) as u8);
            i += 3;
        } else {
            out.push(s[i]);
            i += 1;
        }
    }
    Ok(out)
}

/// Open a verified descriptor without ever activating a substituted pipe or device.
fn pin_file(path: &Path) -> io::Result<File> {
    // O_PATH obtains a reference without opening the underlying device; NOFOLLOW makes a
    // substituted final symlink itself (not its target) the object we verify.
    let pinned = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_PATH | libc::O_NOFOLLOW)
        .open(path)?;
    if !pinned.metadata()?.is_file() {
        return Err(io::Error::other("is not a file"));
    }
    OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOCTTY)
        .open(format!("/proc/self/fd/{}", pinned.as_raw_fd()))
}

/// Prepare the exact file contents that will be handed off, not the mutable source pathname.
fn check_file(path: &Path, confirmed: bool) -> Result<Target<'static>, String> {
    let shown = path.display();
    let problem = |e| format!("Not opened: {shown}: {}", os_msg(&e));
    let real = fs::canonicalize(path).map_err(problem)?;
    let mut source = pin_file(&real).map_err(problem)?;
    let meta = source.metadata().map_err(problem)?;
    if !meta.is_file() {
        return Err(format!("Not opened: {shown} is not a file"));
    }
    let ext = real
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if ext == "desktop" {
        return Err(format!(
            "Not opened: {shown} is a .desktop file, which runs a program"
        ));
    }
    if meta.permissions().mode() & 0o111 != 0 {
        return Err(format!("Not opened: {shown} is executable"));
    }
    // The snapshot starts with these exact inspected bytes, even if another writer later changes
    // the source. If this reached EOF, do not resume reading a source that may since have grown.
    let mut head = [0u8; 4];
    let mut n = 0;
    while n < head.len() {
        match source.read(&mut head[n..]) {
            Ok(0) => break,
            Ok(k) => n += k,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(problem(e)),
        }
    }
    if head[..n].starts_with(b"#!") || head[..n].starts_with(b"\x7fELF") {
        return Err(format!("Not opened: {shown} is a script or a program"));
    }
    if !confirmed && !ALLOWED.contains(&ext.as_str()) {
        return Err(format!(
            "Not opened: {shown} is not a document, image, audio, video or text file Edwin opens unasked"
        ));
    }
    let basename = real
        .file_name()
        .ok_or_else(|| format!("Not opened: {shown} has no file name"))?;
    let stage = Staging::new().map_err(problem)?;
    let staged_path = stage.dir.join(basename);
    let mut staged = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&staged_path)
        .map_err(problem)?;
    staged.write_all(&head[..n]).map_err(problem)?;
    if n == head.len() {
        io::copy(&mut source, &mut staged).map_err(problem)?;
    }
    staged.set_permissions(Permissions::from_mode(0o400)).map_err(problem)?;
    Ok(Target::File { path: staged_path, stage })
}

fn os_msg(e: &std::io::Error) -> String {
    let m = e.to_string();
    m.split(" (os error").next().unwrap_or(&m).to_string()
}

/// Start PROGRAM ARG, not waited for here.
fn launch(program: &str, arg: &OsStr) -> Result<(), String> {
    let mut cmd = Command::new(program);
    cmd.arg(arg)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    crate::sys::configure_child_session(&mut cmd, false);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Cannot run {program}: {}", os_msg(&e)))?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("edwin-open-{}-{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }
    fn write(p: &Path, text: &str, mode: u32) {
        std::fs::write(p, text).unwrap();
        std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode)).unwrap();
    }
    /// A fake xdg-open in DIR that writes each of its arguments on a line of DIR/argv, then its pid to DIR/pid.
    fn fake(dir: &Path) -> String {
        let p = dir.join("xdg-open");
        let d = dir.display();
        write(
            &p,
            &format!("#!/bin/sh\nprintf '%s\\n' \"$0\" \"$@\" > {d}/argv.tmp\nmv {d}/argv.tmp {d}/argv\necho $$ > {d}/pid.tmp\nmv {d}/pid.tmp {d}/pid\n"),
            0o755,
        );
        p.display().to_string()
    }
    fn wait_for(p: &Path) -> String {
        let end = Instant::now() + Duration::from_secs(10);
        while Instant::now() < end {
            if let Ok(s) = std::fs::read_to_string(p) {
                return s;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("{} never appeared", p.display());
    }

    #[test]
    fn the_opener_gets_exactly_its_name_and_the_target() {
        let d = tmp("argv");
        let prog = fake(&d);
        let url = "https://example.org/a?b=$HOME;touch%20x&c=`id`";
        open_with(&prog, OsStr::new(url), false).unwrap();
        assert_eq!(wait_for(&d.join("argv")), format!("{prog}\n{url}\n"));
        // the pid file is written last: once it is there, the opener has done; it is reaped, never a zombie
        let pid = wait_for(&d.join("pid"));
        let gone = Instant::now() + Duration::from_secs(10);
        while Path::new(&format!("/proc/{}", pid.trim())).exists() {
            assert!(Instant::now() < gone, "the opener was left a zombie");
            std::thread::sleep(Duration::from_millis(10));
        }
        // Files are private copies with their canonical basename, even through a symlink and file: URL.
        let pdf = d.join("a b.pdf");
        write(&pdf, "%PDF-1.4\n", 0o644);
        std::os::unix::fs::symlink(&pdf, d.join("link.pdf")).unwrap();
        for t in [
            format!("file://{}/link.pdf", d.display()),
            format!("file://localhost{}/a%20b.pdf", d.display()),
            format!("{}/link.pdf", d.display()),
            pdf.display().to_string(),
        ] {
            let _ = std::fs::remove_file(d.join("argv"));
            open_with(&prog, t.as_ref(), false).unwrap();
            let args = wait_for(&d.join("argv"));
            let mut lines = args.lines();
            assert_eq!(lines.next(), Some(prog.as_str()));
            let staged = Path::new(lines.next().unwrap());
            assert!(lines.next().is_none());
            assert_ne!(staged, pdf, "{t}");
            assert_eq!(staged.file_name(), pdf.file_name(), "{t}");
            assert_eq!(fs::read(staged).unwrap(), b"%PDF-1.4\n", "{t}");
            assert_eq!(fs::metadata(staged).unwrap().permissions().mode() & 0o777, 0o400);
            fs::remove_dir_all(staged.parent().unwrap()).unwrap();
        }
        assert_eq!(
            check(OsStr::new("mailto:me@example.org?subject=hi"), false).unwrap().arg(),
            "mailto:me@example.org?subject=hi"
        );
        assert_eq!(
            check(OsStr::new("HTTP://example.org"), false).unwrap().arg(),
            "HTTP://example.org"
        );
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn urls_outside_the_allow_list_and_options_are_refused() {
        for t in [
            "javascript:alert(1)",
            "JavaScript:alert(1)",
            "data:text/html,x",
            "ftp://example.org/",
            "smb://host/share",
            "-x",
            "--help",
            "https://example.org/a b",
            "https://example.org/\nb",
            "relative/file.pdf",
            "file.pdf",
            "",
            "mailto:a@b?attach=/home/u/.ssh/id_ed25519",
            "mailto:a@b?Attachment=x",
            "mailto:a@b?%61ttach=x",
            "file:///etc/passwd?x",
            "file:///etc/passwd#x",
            "file://otherhost/etc/passwd",
            "file:relative",
            "file:///a%zz",
            "file:///a%00b",
        ] {
            assert!(check(OsStr::new(t), true).is_err(), "{t:?} was not refused");
        }
        for target in ["javascript:alert(1)", "-x"] {
            assert!(open_checked(OsStr::new(target), true, |_| {
                panic!("a refused target reached the opener: {target}")
            }).is_err());
        }
    }

    #[test]
    fn programs_scripts_and_desktop_files_are_refused_even_when_confirmed() {
        let d = tmp("files");
        let desktop = d.join("x.desktop");
        write(
            &desktop,
            "[Desktop Entry]\nName=Example\n",
            0o644,
        );
        let exec = d.join("doc.pdf");
        write(&exec, "%PDF-1.4\n", 0o744);
        let script = d.join("notes.txt");
        write(&script, "#!/bin/sh\nprintf 'example\\n'\n", 0o644);
        let sh = d.join("run.sh");
        write(&sh, "#!/bin/sh\necho\n", 0o644);
        let elf = d.join("photo.png");
        write(&elf, "\x7fELF\x02\x01", 0o644);
        let link = d.join("link.pdf");
        std::os::unix::fs::symlink(&desktop, &link).unwrap();
        for p in [&desktop, &exec, &script, &sh, &elf, &link] {
            for confirmed in [false, true] {
                let t = p.display().to_string();
                assert!(
                    check(p.as_os_str(), confirmed).is_err(),
                    "{t} (confirmed {confirmed}) was not refused"
                );
                assert!(
                    check(OsStr::new(&format!("file://{t}")), confirmed).is_err(),
                    "file://{t} was not refused"
                );
            }
        }
        assert!(
            check(d.as_os_str(), true).is_err(),
            "a directory"
        );
        assert!(
            check(d.join("missing.pdf").as_os_str(), true).is_err(),
            "a missing file"
        );
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn a_type_off_the_allow_list_opens_only_when_confirmed() {
        let d = tmp("types");
        let html = d.join("page.HTML");
        write(&html, "<p>x</p>\n", 0o600);
        assert!(check(html.as_os_str(), false).is_err());
        assert_eq!(Path::new(check(html.as_os_str(), true).unwrap().arg()).file_name(), html.file_name());
        let none = d.join("README");
        write(&none, "text\n", 0o600);
        assert!(check(none.as_os_str(), false).is_err());
        let pdf = d.join("Paper.PDF");
        write(&pdf, "%PDF-1.4\n", 0o600);
        assert_eq!(
            Path::new(check(pdf.as_os_str(), false).unwrap().arg()).file_name(),
            pdf.file_name()
        );
        std::fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn a_staged_file_preserves_its_non_utf8_basename() {
        let dir = tmp("raw");
        let basename = OsStr::from_bytes(b"raw-\xff.pdf");
        let original = dir.join(basename);
        write(&original, "%PDF-1.4\n", 0o600);
        let staged = check(original.as_os_str(), false).unwrap();
        assert_eq!(Path::new(staged.arg()).file_name(), Some(basename));
        assert_eq!(fs::read(staged.arg()).unwrap(), b"%PDF-1.4\n");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn an_opened_document_keeps_its_validated_copy_after_handoff() {
        let d = tmp("staged");
        let prog = fake(&d);
        let original = d.join("message.pdf");
        write(&original, "%PDF-1.4\n", 0o600);
        open_with(&prog, original.as_os_str(), false).unwrap();
        let args = wait_for(&d.join("argv"));
        let staged = Path::new(args.lines().nth(1).unwrap());
        let pid = wait_for(&d.join("pid"));
        let end = Instant::now() + Duration::from_secs(10);
        while Path::new(&format!("/proc/{}", pid.trim())).exists() {
            assert!(Instant::now() < end, "the opener was left a zombie");
            std::thread::sleep(Duration::from_millis(10));
        }
        write(&original, "%PDF-1.5\n", 0o600);
        assert_eq!(fs::read(staged).unwrap(), b"%PDF-1.4\n");
        assert_eq!(fs::metadata(staged.parent().unwrap()).unwrap().permissions().mode() & 0o777, 0o700);
        fs::remove_dir_all(staged.parent().unwrap()).unwrap();
        fs::remove_dir_all(&d).unwrap();
    }

    #[test]
    fn the_opener_refuses_a_pipe_without_opening_it_for_io() {
        use std::ffi::CString;
        let d = tmp("pipe");
        let prog = fake(&d);
        let path = d.join("notes.txt");
        let c_path = CString::new(path.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(c_path.as_ptr(), 0o600) }, 0);
        assert!(open_with(&prog, path.as_os_str(), true).unwrap_err().contains("is not a file"));
        assert!(!d.join("argv").exists());
        fs::remove_dir_all(d).unwrap();
    }

    #[test]
    fn an_opener_that_is_not_there_is_said() {
        let e = open_with("edwin-no-such-opener", OsStr::new("https://example.org"), false).unwrap_err();
        assert_eq!(
            e,
            "Cannot run edwin-no-such-opener: No such file or directory"
        );
    }
}
