use super::{read, workdir, Pty};
use std::fs::{self, Permissions};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

struct Fixture(PathBuf);
impl Fixture {
    fn new(name: &str) -> Self {
        let d = workdir(name);
        fs::write(d.join("ssh.py"), include_str!("../fake-remote-ssh.py")).unwrap();
        fs::create_dir(d.join("repo")).unwrap();
        Self(d)
    }
    fn start(&self, args: &[&str]) -> Pty {
        Pty::spawn(&self.0, args, &[
            ("EDWIN_SSH", &format!("python3 {}/ssh.py", self.0.display())),
            ("EDWIN_FAKE_REMOTE", self.0.to_str().unwrap()),
        ])
    }
    fn start_palette(&self, file: &str, init: &str) -> Pty {
        let config = self.0.join("config/edwin");
        fs::create_dir_all(&config).unwrap();
        fs::write(config.join("init.scm"), format!("(set! brain-program #f)\n{init}\n")).unwrap();
        self.start(&["-nw", file])
    }
    fn name(&self, dest: &str, rel: &str) -> String {
        format!("/ssh:{dest}:{}/repo/{rel}", self.0.display())
    }
    fn file(&self, rel: &str) -> PathBuf { self.0.join("repo").join(rel) }
    fn calls(&self, op: &str) -> Vec<String> {
        read(self.0.join(".calls")).lines().filter(|l| l.starts_with(op)).map(str::to_owned).collect()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
}

fn ex(t: &mut Pty, expr: &str, want: &str) {
    t.keys_until(&format!(":{expr}\r"), want.as_bytes());
}

fn ssh_pid(t: &mut Pty, marker: &Path) -> libc::pid_t {
    t.wait_until(&format!("SSH pid in {}", marker.display()), |_| {
        fs::read_to_string(marker).ok()?.parse().ok()
    })
}

fn palette_stall(t: &mut Pty, f: &Fixture, op: &str) -> libc::pid_t {
    let pid = ssh_pid(t, &f.0.join(format!(".{op}-pid")));
    // SAFETY: probe the SSH process named by this test's fixture.
    assert_eq!(unsafe { libc::kill(pid, 0) }, 0, "{op} was not stalled");
    pid
}

fn wait_for_cancelled_ssh(t: &mut Pty, pid: libc::pid_t) {
    t.wait_until(&format!("SSH process {pid} to be reaped"), |_| {
        // SAFETY: signal 0 probes the process without changing its state.
        (unsafe { libc::kill(pid, 0) } == -1
            && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH))
            .then_some(())
    });
}

fn check_detached_read_and_cancel(t: &mut Pty, pid: libc::pid_t) {
    assert_eq!(unsafe { libc::kill(pid, 0) }, 0, "C-g ended the SSH process");
    ex(t, "(define pending-ssh (car (background-jobs))) (job-status pending-ssh)", "running");
    ex(t, "(job-cancel! pending-ssh) (job-status pending-ssh)", "cancelled");
    wait_for_cancelled_ssh(t, pid);
}

#[test]
fn ssh_cli_places_point_and_initializes_the_visited_mode() {
    let f = Fixture::new("ssh-visit-mode");
    let config = f.0.join("config/edwin");
    fs::create_dir_all(&config).unwrap();
    fs::write(
        config.join("init.scm"),
        "(define seen-ssh-mode #f)\n\
         (define seen-ssh-visit #f)\n\
         (add-hook! 'rust-mode-hook (lambda () (set! seen-ssh-mode #t)))\n\
         (add-hook! 'find-file-hook (lambda () (set! seen-ssh-visit (if seen-ssh-mode 'after-mode 'before-mode))))\n",
    )
    .unwrap();
    let disk = f.file("cursor.rs");
    fs::write(&disk, "// remote cursor fixture\n// a😀bc\n").unwrap();
    let mut t = f.start(&["+2:6", &f.name("fake", "cursor.rs")]);
    t.ready().wait_for(0, b"remote cursor fixture");
    t.keys("x");
    ex(&mut t, "(eq? seen-ssh-visit 'after-mode)", "#t");
    ex(&mut t, "w", "Wrote");
    assert_eq!(read(&disk), "// remote cursor fixture\n// a😀c\n");
    assert_eq!(t.keys(":q!\r").exit(), 0);

    fs::write(f.file("binary.rs"), b"one\0\xff").unwrap();
    for (name, visible) in [
        ("binary.rs", "Binary file opened read-only"),
        ("", "cursor.rs"),
    ] {
        let mut t = f.start(&["+2:6", &f.name("fake", name)]);
        t.ready().wait_for(0, visible.as_bytes());
        ex(&mut t, "(not (or seen-ssh-mode seen-ssh-visit))", "#t");
        assert_eq!(t.keys(":q!\r").exit(), 0);
    }
}

#[test]
fn ssh_file_formats_survive_an_actual_write_without_text_changes() {
    let f = Fixture::new("ssh-file-formats");
    let le: Vec<_> = "\u{feff}one\r\n𝄞\r\n".encode_utf16().flat_map(u16::to_le_bytes).collect();
    let be: Vec<_> = "\u{feff}one\r\n𝄞\r\n".encode_utf16().flat_map(u16::to_be_bytes).collect();
    for (name, bytes, visible) in [
        ("utf8-bom.txt", b"\xef\xbb\xbfone\r\nend".as_slice(), "utf-8-bom"),
        ("utf16le.txt", &le, "utf-16le"),
        ("utf16be.txt", &be, "utf-16be"),
        ("latin1.txt", b"caf\xe9\r\n", "latin-1"),
        ("invalid.txt", b"one\xc3(\n", "latin-1"),
        ("crlf.txt", b"first CRLF line\r\ntwo", "first CRLF line"),
    ] {
        let disk = f.file(name);
        fs::write(&disk, bytes).unwrap();
        let path = f.name("fake", name);
        let mut t = f.start(&[&path]);
        t.resize(132, 24);
        t.ready().wait_for(0, visible.as_bytes());
        let from = t.out.len();
        t.keys(&format!(":sav {path}\r"));
        t.wait_for(from, b"Wrote");
        assert_eq!(fs::read(&disk).unwrap(), bytes, "{name}");
        assert_eq!(fs::read(f.file(&format!("{name}~"))).unwrap(), bytes, "backup {name}");
        assert_eq!(t.keys(":q!\r").exit(), 0);
    }
    let disk = f.file("binary.scm");
    fs::write(&disk, b"one\0\xff").unwrap();
    let path = f.name("fake", "binary.scm");
    let mut t = f.start(&[&path]);
    t.ready().wait_for(0, b"Binary file opened read-only");
    let from = t.out.len();
    t.keys(&format!(":sav {path}\r"));
    t.wait_for(from, b"Buffer is read-only");
    assert_eq!(fs::read(&disk).unwrap(), b"one\0\xff");
    assert!(!f.file("binary.scm~").exists());
    assert_eq!(t.keys(":q!\r").exit(), 0);
}

#[test]
fn ssh_named_write_copies_encoded_bytes_but_never_exports_over_a_visited_alias() {
    let f = Fixture::new("ssh-named-write");
    let disk = f.file("original.txt");
    fs::write(&disk, b"caf\xe9\r\n").unwrap();
    std::os::unix::fs::symlink("original.txt", f.file("alias.txt")).unwrap();
    let original = f.name("fake", "original.txt");
    let mut t = f.start(&[&original]);
    t.ready().wait_for(0, "café".as_bytes());
    t.keys("Ax").esc();
    let alias = f.name("fake", "alias.txt");
    ex(&mut t, &format!("w {alias}"), "alias of the visited SSH file");
    assert_eq!(fs::read(&disk).unwrap(), b"caf\xe9\r\n");
    assert!(!f.file("original.txt~").exists());
    ex(&mut t, "w", &format!("Wrote {original}"));
    assert!(fs::symlink_metadata(f.file("alias.txt")).unwrap().is_symlink());
    assert_eq!(fs::read(&disk).unwrap(), b"caf\xe9x\r\n");
    assert_eq!(fs::read(f.file("original.txt~")).unwrap(), b"caf\xe9\r\n");
    let copy = f.name("fake", "copy.txt");
    ex(&mut t, &format!("w {copy}"), &format!("Wrote {copy}"));
    assert_eq!(fs::read(f.file("copy.txt")).unwrap(), b"caf\xe9x\r\n");
    assert_eq!(t.keys(":q\r").exit(), 0);
}

#[test]
fn ssh_plain_revert_reuses_only_the_unchanged_read_override() {
    let f = Fixture::new("ssh-read-coding");
    let disk = f.file("coding.txt");
    fs::write(&disk, b"A\0B\0").unwrap();
    let mut t = f.start(&[&f.name("fake", "coding.txt")]);
    t.resize(132, 24);
    t.ready().wait_for(0, b"Binary file opened read-only");
    let from = t.out.len();
    t.keys("\x1bxrevert-buffer-with-coding-system\r").wait_for(from, b"Coding system:");
    t.keys("utf-16le\r").wait_for(from, b"Reloaded");
    ex(&mut t, "(set-buffer-file-coding-system 'latin-1)", "#f");
    let from = t.out.len();
    t.keys("\x1bxrevert-buffer\r").wait_for(from, b"Discard edits");
    t.keys("y").wait_for(from, b"Reloaded");
    ex(&mut t, &format!("w {}", f.name("fake", "copy.txt")), "Wrote");
    assert_eq!(fs::read(f.file("copy.txt")).unwrap(), b"A\0B\0");
    fs::write(&disk, b"changed on disk").unwrap();
    let from = t.out.len();
    t.keys("\x1bxrevert-buffer\r").wait_for(from, b"changed on disk");
    assert_eq!(t.keys(":q\r").exit(), 0);
}

#[test]
fn ssh_dired_visits_and_saves_a_non_utf8_name() {
    use std::ffi::OsStr;
    use std::os::unix::ffi::OsStrExt;

    let f = Fixture::new("ssh-byte-name");
    let disk = f.file("").join(OsStr::from_bytes(b"odd-\xff.txt"));
    fs::write(&disk, b"raw path\n").unwrap();
    let mut t = f.start(&[&f.name("fake", "")]);
    t.ready().wait_for(0, b"odd-");
    let from = t.out.len();
    t.keys("\r").wait_for(from, b"raw path");
    t.keys("A saved").esc();
    ex(&mut t, "w", "Wrote");
    assert_eq!(fs::read(&disk).unwrap(), b"raw path saved\n");
    assert_eq!(t.keys(":q!\r").exit(), 0);
}

#[test]
fn ssh_files_quote_names_list_search_and_check_existence() {
    let f = Fixture::new("ssh-files");
    let odd = "-literal ' \" $(touch PWNED) `touch PWNED`\nlast  ";
    let disk = f.file(odd);
    fs::write(&disk, "Remote origin\n").unwrap();
    fs::set_permissions(&disk, Permissions::from_mode(0o751)).unwrap();
    fs::write(f.file("project.txt"), "completion opened this file\n").unwrap();
    fs::write(f.file("match.txt"), "needle from remote project\n").unwrap();
    let name = f.name("some-user@fake#2222", odd);
    let mut t = f.start(&[&name]);
    t.ready().wait_for(0, b"Remote origin");
    ex(&mut t, "(file-exists-p (buffer-file-name))", "#t");
    ex(&mut t, &format!("(file-exists-p {:?})", f.name("some-user@fake#2222", "absent")), "#f");
    t.keys("A edit").esc();
    ex(&mut t, "w", "Wrote");
    assert_eq!(read(&disk), "Remote origin edit\n");
    assert_eq!(read(f.file(&format!("{odd}~"))), "Remote origin\n");
    assert_eq!(fs::metadata(&disk).unwrap().permissions().mode() & 0o777, 0o751);
    assert!(!f.0.join("PWNED").exists());
    let from = t.out.len();
    t.keys(" ffproj");
    t.wait_for(from, b"ect.txt"); // the matching prefix has a separate terminal face
    t.keys("\t\r");
    t.wait_for(from, b"completion opened this file");
    let from = t.out.len();
    t.keys(" pgneedle\r");
    t.wait_for(from, b"Match:");
    t.keys("\r");
    ex(&mut t, "(string=? (buffer-name) \"match.txt\")", "#t");
    ex(&mut t, &format!("(dired {:?})", f.name("some-user@fake#2222", "")), "-literal");
    ex(&mut t, &format!("(find-file {:?})", f.name("-bad", "x")), "must not start with -");
    let calls = f.calls("");
    let socket = calls[0].split_whitespace().last().unwrap();
    assert!(calls.iter().all(|c| c.ends_with(socket)), "{calls:?}");
    assert_eq!(t.keys(":q!\r").exit(), 0);
}

#[test]
fn ssh_save_never_retries_and_requires_a_new_confirmation_after_disconnect() {
    let f = Fixture::new("ssh-save");
    let disk = f.file("save.txt");
    fs::write(&disk, "first\n").unwrap();
    let remote = f.name("fake", "save.txt");
    let mut t = f.start(&[&remote]);
    t.ready().resize((remote.len() + 48) as u16, 24);
    t.wait_for(0, b"first");
    t.keys("A my-edit").esc();
    fs::write(&disk, "other writer\n").unwrap();
    ex(&mut t, "(verify-visited-file-modtime)", "#f");
    let from = t.out.len();
    t.keys(":w\r");
    t.wait_for(from, b" (y or n)");
    t.keys("n");
    t.wait_for(from, b"not saved");
    assert_eq!(read(&disk), "other writer\n");
    assert!(!f.file("save.txt~").exists());
    assert!(f.calls("write ").is_empty());
    // Lose the upload channel before commit. No automatic reconnect or second upload.
    fs::write(f.0.join(".drops"), "1").unwrap();
    let from = t.out.len();
    t.keys(":w\r");
    t.wait_for(from, b" (y or n)");
    t.keys("y");
    t.wait_for(from, b"disconnected");
    assert_eq!(f.calls("write ").len(), 1);
    assert_eq!(read(&disk), "other writer\n");
    assert!(!f.file("save.txt~").exists());
    assert!(fs::read_dir(f.file("")).unwrap().all(|e| !e.unwrap().file_name().to_string_lossy().starts_with(".edwin-")));
    // Confirmation belongs to one attempted save only; the next save still asks.
    let from = t.out.len();
    t.keys(":wq\r");
    t.wait_for(from, b" (y or n)");
    t.keys("y");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(&disk), "first my-edit\n");
    assert_eq!(read(f.file("save.txt~")), "other writer\n");
    let writes = f.calls("write ");
    assert_eq!(writes.len(), 2, "{writes:?}");
    assert_ne!(writes[0], writes[1]);
}

#[test]
fn ssh_detached_save_ack_cannot_mark_newer_bytes_saved_or_spill_them_locally() {
    let f = Fixture::new("ssh-save-retarget");
    let disk = f.file("remote.txt");
    let local = f.0.join("local.txt");
    fs::write(&disk, "original\n").unwrap();
    let hold_ack = f.0.join(".hold-write-ack");
    fs::write(&hold_ack, "").unwrap();
    let remote = f.name("fake", "remote.txt");
    let mut t = f.start(&[&remote]);
    t.ready().wait_for(0, b"original");
    t.keys("A pending").esc();
    t.keys(":(save-buffer)\r");
    let pid = ssh_pid(&mut t, &f.0.join(".write-ack-pid"));
    assert_eq!(read(&disk), "original pending\n");
    let from = t.out.len();
    t.keys("\x07");
    t.wait_for(from, b"Quit");
    assert_eq!(unsafe { libc::kill(pid, 0) }, 0, "C-g ended the SSH process");
    ex(&mut t, "(define pending-save (car (background-jobs))) (job-status pending-save)", "running");
    ex(&mut t, "(job-cancel! pending-save) (if (eq? (job-status pending-save) 'running) \"commit pending\" #f)", "commit pending");
    t.keys("A newer").esc();
    ex(&mut t, &format!("(write-file {:?})", local.to_str().unwrap()), "SSH destination");
    assert!(!local.exists());
    let from = t.out.len();
    fs::remove_file(hold_ack).unwrap();
    t.wait_for(from, b"Wrote /ssh:fake:");
    ex(&mut t, "(job-status pending-save)", "done");
    // One result: identical successive "#t" echoes need not repaint the terminal.
    ex(&mut t, &format!("(list (string=? (buffer-file-name) {remote:?}) (buffer-modified-p))"), "(#t #t)");
    assert!(!local.exists());
    assert_eq!(read(&disk), "original pending\n");
    assert_eq!(t.keys(":q!\r").exit(), 0);
}

#[test]
fn ssh_cancelled_before_commit_leaves_no_write_or_backup() {
    use std::os::fd::AsRawFd;

    let f = Fixture::new("ssh-save-cancel");
    let disk = f.file("locked.txt");
    fs::write(&disk, "original\n").unwrap();
    fs::write(f.0.join(".observe-write"), "").unwrap();
    let dir = fs::File::open(f.file("")).unwrap();
    // SAFETY: dir is the fixture directory, kept open until after cancellation.
    assert_eq!(unsafe { libc::flock(dir.as_raw_fd(), libc::LOCK_EX) }, 0);
    let mut t = f.start(&[&f.name("fake", "locked.txt")]);
    t.ready().wait_for(0, b"original");
    t.keys("A pending").esc();
    t.keys(":(save-buffer)\r");
    let pid = ssh_pid(&mut t, &f.0.join(".write-pid"));
    let stage = t.wait_until("complete staged SSH payload", |_| {
        fs::read_dir(f.file("")).ok()?.flatten().find_map(|e| {
            let path = e.path();
            (e.file_name().to_string_lossy().starts_with(".edwin-") &&
                fs::read(path.join("data")).ok().as_deref() == Some(b"original pending\n".as_slice())).then_some(path)
        })
    });
    let from = t.out.len();
    t.keys("\x07");
    t.wait_for(from, b"Quit");
    wait_for_cancelled_ssh(&mut t, pid);
    t.wait_until("cancelled SSH staging directory to be removed while the lock is still held", |_| {
        (!stage.exists()).then_some(())
    });
    drop(dir);
    assert_eq!(read(&disk), "original\n");
    assert!(!f.file("locked.txt~").exists());
    ex(&mut t, "(buffer-modified-p)", "#t");
    assert_eq!(t.keys(":q!\r").exit(), 0);
}

#[test]
fn ssh_lost_commit_ack_is_unknown_and_not_retried() {
    let f = Fixture::new("ssh-save-lost-ack");
    let disk = f.file("lost.txt");
    fs::write(&disk, "original\n").unwrap();
    fs::write(f.0.join(".lose-write-ack"), "").unwrap();
    let mut t = f.start(&[&f.name("fake", "lost.txt")]);
    t.ready().wait_for(0, b"original");
    t.keys("A pending").esc();
    ex(&mut t, "(save-buffer)", "SSH save outcome unknown");
    assert_eq!(f.calls("write ").len(), 1);
    assert_eq!(read(&disk), "original pending\n");
    assert_eq!(read(f.file("lost.txt~")), "original\n");
    ex(&mut t, "(buffer-modified-p)", "#t");
    ex(&mut t, "(verify-visited-file-modtime)", "#f");
    assert_eq!(t.keys(":q!\r").exit(), 0);
}

#[test]
fn ssh_read_detaches_on_quit_and_idle_edits_leave_private_recovery() {
    let f = Fixture::new("ssh-cancel");
    fs::write(f.file("keep.txt"), "keep me\n").unwrap();
    let mut t = f.start(&[&f.name("fake", "keep.txt")]);
    t.ready().wait_for(0, b"keep me");
    let from = t.out.len();
    t.keys(&format!(":(find-file {:?})\r", f.name("fake", "slow.txt")));
    let pid = ssh_pid(&mut t, &f.0.join(".slow-pid"));
    t.wait_for(from, b"Jobs 1");
    let from = t.out.len();
    t.keys("\x07");
    t.wait_for(from, b"Quit");
    ex(&mut t, "(buffer-file-name)", "keep.txt");
    ex(&mut t, "(vector-ref (job-progress (car (background-jobs))) 3)", "KiB received");
    check_detached_read_and_cancel(&mut t, pid);
    t.keys(":(set! remote-auto-save-delay 0.05)\r");
    t.keys("A recover").esc();
    let recovery = t.wait_until("SSH recovery file for keep.txt", |_| {
        fs::read_dir(f.file("")).unwrap().flatten()
            .find(|e| e.file_name().to_string_lossy().starts_with("#keep.txt."))
            .map(|e| e.path())
    });
    assert_eq!(read(&recovery), "keep me recover\n");
    assert_eq!(fs::metadata(&recovery).unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(read(f.file("keep.txt")), "keep me\n");
    ex(&mut t, "w", "Wrote");
    assert!(!recovery.exists());
    let from = t.out.len();
    t.keys(&format!(":e {}\r", f.name("noagent", "keep.txt")));
    t.wait_for(from, b"batch mode");
    assert_eq!(t.keys(":q!\r").exit(), 0);
}

#[test]
fn ssh_layout_reuses_only_live_exact_paths_without_asking_or_reading() {
    let f = Fixture::new("ssh-layout");
    fs::write(f.file("keep.txt"), "keep this tab\n").unwrap();
    let name = f.name("fake", "layout.txt");
    fs::write(f.file("layout.txt"), "remote layout content\n").unwrap();
    let mut t = f.start(&["repo/keep.txt"]);
    t.ready().wait_for(0, b"keep this tab");
    ex(&mut t, &format!("tabnew {name}"), "remote layout content");
    t.keys(":(layout-save \"remote\")\r");
    let layouts = f.0.join("state/edwin/layouts");
    let saved = t.wait_until("saved SSH layout", |_| fs::read_to_string(layouts.join("layout-remote.json")).ok());
    assert!(saved.contains(&name), "{saved}");
    t.keys(":tabclose\r");
    ex(&mut t, "(buffer-file-name)", "keep.txt");

    ex(&mut t, "(layout-restore \"remote\")", "remote layout content");
    ex(&mut t, &format!("(and (string=? (buffer-file-name) {name:?}) (buffer-name))"), "layout.txt");
    assert_eq!(f.calls("read ").len(), 1, "restore must reuse the live SSH buffer");
    t.keys(":tabclose\r");
    ex(&mut t, "(kill-buffer \"layout.txt\")", "#t");

    // Same label and pathname, different SSH authority.
    let other = f.name("some-user@fake#2222", "layout.txt");
    ex(&mut t, &format!("tabnew {other}"), "remote layout content");
    let reads = f.calls("read ");
    assert_eq!(reads.len(), 2);
    ex(&mut t, "(layout-restore \"remote\")", "keep this tab");
    ex(&mut t, "(and (= (tab-count) 1) (buffer-file-name))", "keep.txt");
    assert_eq!(f.calls("read "), reads, "the missing remote tab must not be revisited");
    assert_eq!(t.keys(":q!\r").exit(), 0);
}

#[test]
fn ssh_grep_revalidates_a_live_buffer_reused_by_layout_restore() {
    let f = Fixture::new("ssh-layout-grep");
    fs::write(f.file("local.txt"), "local tab\n").unwrap();
    std::os::unix::fs::symlink("repo", f.0.join("alias")).unwrap();
    let name = format!("/ssh:fake:{}/alias/result.txt", f.0.display());
    fs::write(f.file("result.txt"), "original remote text\n").unwrap();
    let mut t = f.start(&["repo/local.txt"]);
    t.ready().wait_for(0, b"local tab");
    ex(&mut t, &format!("tabnew {name}"), "original remote text");
    t.keys(":(layout-save \"hits\")\r");
    t.wait_until("saved layout", |_| fs::metadata(f.0.join("state/edwin/layouts/layout-hits.json")).ok());
    ex(&mut t, "tabclose", "local tab");

    fs::write(f.file("replacement"), "new grep needle\n").unwrap();
    fs::rename(f.file("replacement"), f.file("result.txt")).unwrap();
    let reads = f.calls("read ").len();
    ex(&mut t, "(layout-restore \"hits\")", "original remote text");
    assert_eq!(f.calls("read ").len(), reads, "layout restore must not consult SSH");

    t.keys_until(" pg", b"Find regexp");
    t.keys_until("needle\r", b"Match:");
    t.keys_until("\r", b"Project match is stale");
    assert_eq!(f.calls("read ").len(), reads + 1, "a grep visit must check the remote revision even for a live buffer");
    ex(&mut t, &format!("(and (string=? (buffer-file-name) {name:?}) (string=? (buffer-string) \"original remote text\\n\"))"), "#t");
    assert_eq!(t.keys(":q!\r").exit(), 0);
}

#[test]
fn ssh_helper_fault_injections() {
    let test = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/remote-helper-test.py");
    let out = std::process::Command::new("python3").arg(test).output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
}

#[test]
fn ssh_rejects_a_false_save_confirmation_and_truncated_read() {
    let f = Fixture::new("ssh-reply");
    let file = f.file("reply.txt");
    fs::write(&file, "original\n").unwrap();
    let remote = f.name("fake", "reply.txt");
    let mut t = f.start(&[&remote]);
    // The failed job prefixes the protocol error with its full SSH path.
    // Keep the asserted error and the confirmation visible as complete PTY strings.
    t.ready().resize((remote.len() + 128) as u16, 24);
    t.wait_for(0, b"original");
    t.keys("A unsaved edit").esc();
    fs::write(&file, "external editor\n").unwrap();
    for bad in [".banner", ".extra"] {
        fs::write(f.0.join(bad), "").unwrap();
        let from = t.out.len();
        t.keys(":w\r").wait_for(from, b" (y or n)");
        t.keys("y").wait_for(from, b"Invalid SSH reply");
        assert_eq!(read(&file), "external editor\n");
        ex(&mut t, "(buffer-modified-p)", "#t");
        fs::remove_file(f.0.join(bad)).unwrap();
    }
    ex(&mut t, &format!("e {}", f.name("fake", "short.txt")), "Invalid SSH reply");
    ex(&mut t, "(buffer-modified-p)", "#t");
    assert_eq!(t.keys(":q!\r").exit(), 0);
}

#[test]
fn ssh_alias_buffers_keep_independent_recovery_files() {
    let f = Fixture::new("ssh-aliases");
    fs::write(f.file("alias.txt"), "original\n").unwrap();
    let mut t = f.start(&[&f.name("fake", "alias.txt")]);
    t.ready().wait_for(0, b"original");
    t.keys(":(set! remote-auto-save-delay 0.05)\r");
    t.keys("A one").esc();
    fn copies(f: &Fixture, t: &mut Pty, want: usize) -> Vec<PathBuf> {
        t.wait_until(&format!("{want} SSH recovery copies for alias.txt"), |_| {
            let paths: Vec<_> = fs::read_dir(f.file("")).unwrap().flatten()
                .filter(|e| e.file_name().to_string_lossy().starts_with("#alias.txt."))
                .map(|e| e.path()).collect();
            (paths.len() == want).then_some(paths)
        })
    }
    let first = copies(&f, &mut t, 1).pop().unwrap();
    let dotted = f.name("fake", "./alias.txt");
    ex(&mut t, &format!("e {dotted}"), "alias.txt<2>");
    t.keys("A two").esc();
    let second = copies(&f, &mut t, 2).into_iter().find(|p| *p != first).unwrap();
    assert_eq!(read(&first), "original one\n");
    assert_eq!(read(&second), "original two\n");
    let plain = f.name("fake", "alias.txt");
    ex(&mut t, &format!("e {plain}"), "original one");
    ex(&mut t, "w", "Wrote");
    assert_eq!(read(f.file("alias.txt")), "original one\n");
    assert!(!first.exists());
    assert_eq!(read(&second), "original two\n");
    assert_eq!(t.keys(":q!\r").exit(), 0);
}

#[test]
fn ssh_write_region_rejects_a_split_surrogate() {
    let f = Fixture::new("ssh-unicode");
    fs::write(f.0.join("local.txt"), "😀\n").unwrap();
    let mut t = f.start(&["local.txt"]);
    t.ready();
    let name = f.name("fake", "utf8.txt");
    ex(&mut t, &format!("(write-region 1 2 {name:?})"), "unpaired UTF-16 surrogate");
    assert!(!f.file("utf8.txt").exists());
    ex(&mut t, &format!("(write-region 1 3 {name:?})"), "#f");
    assert_eq!(read(f.file("utf8.txt")), "😀");
    assert_eq!(t.keys(":q!\r").exit(), 0);
}

#[test]
fn ssh_large_text_round_trips_without_changing_bom_or_line_endings() {
    let f = Fixture::new("ssh-large");
    let disk = f.file("large.txt");
    let lines = format!("{}🦉\r\n", "x".repeat(16382)).repeat(400);
    let before = format!("\u{feff}first\r\n{lines}end\r\n");
    fs::write(&disk, &before).unwrap();
    let mut t = f.start(&[&f.name("fake", "large.txt")]);
    t.ready().wait_for(0, b"first");
    let from = t.out.len();
    t.keys("A edit").wait_for(from, b"-- INSERT --");
    t.wait_for(from, b"first edit");
    let from = t.out.len();
    // CSI-u Escape is complete on arrival, even if the PTY is busy.
    t.esc().wait_for(from, b"\x1b[2 q");
    let from = t.out.len();
    t.send_raw(b":w\r");
    t.wait_for(from, b"Wrote");
    ex(&mut t, r#"(if (buffer-modified-p) #f (string-append "upload" "-is-clean"))"#, "upload-is-clean");
    assert!(fs::read(disk).unwrap().as_slice() == format!("\u{feff}first edit\r\n{lines}end\r\n").as_bytes());
    assert!(fs::read(f.file("large.txt~")).unwrap().as_slice() == before.as_bytes());
    assert_eq!(t.keys(":q!\r").exit(), 0);
}

#[test]
fn ssh_revert_is_undone_by_one_undo() {
    let f = Fixture::new("ssh-revert-history");
    let file = f.file("notes.md");
    fs::write(&file, "saved text\n").unwrap();
    let mut t = f.start(&[&f.name("fake", "notes.md")]);
    t.ready().wait_for(0, b"saved text");
    t.keys("A local edit").esc();
    fs::write(&file, "new disk version\n").unwrap();
    let from = t.out.len();
    t.keys(":e!\r").wait_for(from, b"Discard edits");
    t.keys("y").wait_for(from, b"new disk version");
    let from = t.out.len();
    t.keys("u").wait_for(from, b"local edit");
    ex(&mut t, r#"(if (buffer-modified-p) (string-append "undone" "-is-modified") #f)"#, "undone-is-modified");
    assert_eq!(fs::read_to_string(&file).unwrap(), "new disk version\n");
    assert_eq!(t.keys(":q!\r").exit(), 0);
}

#[test]
fn ssh_palette_previews_and_visits_an_unseen_project_file() {
    let f = Fixture::new("ssh-palette-project");
    let dest = "some-user@fake#2222";
    let root = f.name(dest, "scope/");
    let rel = "scope/nested/odd path.txt";
    let name = f.name(dest, rel);
    fs::create_dir_all(f.file("scope/nested")).unwrap();
    fs::write(f.file(rel), "Project preview from SSH\n").unwrap();
    fs::write(f.0.join("origin.txt"), "Local palette origin\n").unwrap();
    let mut t = f.start_palette("origin.txt", &format!("(set! project-root {root:?})"));
    t.ready().resize(120, 32);
    t.wait_for(0, b"Local palette origin");

    let from = t.out.len();
    t.keys("  f:odd path.txt");
    t.wait_for(from, b"Project preview from SSH");
    assert_eq!(f.calls("project-files some-user@fake ").len(), 1);
    assert!(!f.calls("preview some-user@fake ").is_empty());
    assert!(f.calls("read ").is_empty(), "preview must not visit");

    // RET must visit the selected path, not merely keep displaying the preview contents.
    fs::write(f.file(rel), "Fresh project visit from SSH\n").unwrap();
    let from = t.out.len();
    t.keys("\r");
    t.wait_for(from, b"Fresh project visit from SSH");
    ex(&mut t, &format!("(string=? (buffer-file-name) {name:?})"), "#t");
    assert_eq!(f.calls("read "), f.calls("read some-user@fake "));
    assert_eq!(f.calls("read ").len(), 1);
    assert_eq!(t.keys(":q!\r").exit(), 0);
}

#[test]
fn ssh_project_file_finder_previews_and_visits_a_nested_file() {
    let f = Fixture::new("ssh-project-file-finder");
    let root = f.name("fake", "scope/");
    let rel = "scope/nested/picker-target.txt";
    fs::create_dir_all(f.file("scope/nested")).unwrap();
    fs::write(f.file(rel), "SSH picker excerpt\n").unwrap();
    fs::write(f.0.join("origin.txt"), "SSH picker origin\n").unwrap();
    let mut t = f.start_palette("origin.txt", &format!("(set! project-root {root:?})"));
    t.ready().wait_for(0, b"SSH picker origin");
    t.keys_until(" pfpkrtrg", b"SSH picker excerpt");
    assert!(f.calls("read ").is_empty(), "preview must not visit");
    fs::write(f.file(rel), "SSH picker fresh visit\n").unwrap();
    t.keys_until("\r", b"SSH picker fresh visit");
    ex(&mut t, &format!("(string=? (buffer-file-name) {:?})", f.name("fake", rel)), "#t");
    assert_eq!(t.keys(":q!\r").exit(), 0);
}

#[test]
fn ssh_palette_visit_does_not_hold_keys_or_replace_a_newer_window_choice() {
    let f = Fixture::new("ssh-palette-detached");
    fs::write(f.file("gated.txt"), "Remote gated contents\n").unwrap();
    fs::write(f.0.join("origin.txt"), "Original window\n").unwrap();
    fs::write(f.0.join("newer.txt"), "Newer selection\n").unwrap();
    let root = f.name("fake", "");
    let init = format!("(set! project-root {root:?})");
    let mut t = f.start_palette("origin.txt", &init);
    t.ready().keys_until("  f:gated.txt", b"Remote gated contents");
    t.send_raw(b"\r");
    ssh_pid(&mut t, &f.0.join(".gated-pid"));
    ex(&mut t, "(define gated-read (car (background-jobs))) (job-status gated-read)", "running");
    t.keys_until("A typed\x1b[27u", b"Original window typed");
    t.keys_until(":e newer.txt\r", b"Newer selection");
    t.keys(":(job-wait gated-read)\r");
    fs::write(f.0.join(".gated-release"), "").unwrap();
    ex(&mut t, r#"(if (and (get-buffer "gated.txt") (string=? (buffer-name) "newer.txt")) (string-append "still-" "newer") #f)"#, "still-newer");
    assert_eq!(t.keys(":q!\r").exit(), 0);
}

#[test]
fn ssh_palette_previews_a_recent_file_after_its_buffer_is_killed() {
    let f = Fixture::new("ssh-palette-recent");
    let rel = "recent-remote.txt";
    let name = f.name("some-user@fake#2222", rel);
    fs::write(f.file(rel), "First remote visit\n").unwrap();
    fs::write(f.0.join("origin.txt"), "Recent palette origin\n").unwrap();
    let mut t = f.start_palette("origin.txt", "");
    t.ready().resize(120, 32);
    t.wait_for(0, b"Recent palette origin");
    ex(&mut t, &format!("e {name}"), "First remote visit");
    let from = t.out.len();
    t.keys(" bk");
    t.wait_for(from, b"Recent palette origin");
    let reads = f.calls("read ");
    assert_eq!(reads.len(), 1);

    fs::write(f.file(rel), "Fresh recent preview from SSH\n").unwrap();
    let from = t.out.len();
    t.keys("  r:recent-remote.txt");
    t.wait_for(from, b"Fresh recent preview from SSH");
    assert!(!f.calls("preview some-user@fake ").is_empty());
    assert_eq!(f.calls("read "), reads, "recent preview must not revisit");

    fs::write(f.file(rel), "Fresh recent visit from SSH\n").unwrap();
    let from = t.out.len();
    t.keys("\r");
    t.wait_for(from, b"Fresh recent visit from SSH");
    ex(&mut t, &format!("(string=? (buffer-file-name) {name:?})"), "#t");
    assert_eq!(f.calls("read some-user@fake ").len(), 2);
    assert_eq!(t.keys(":q!\r").exit(), 0);
}

#[test]
fn ssh_project_finder_streams_and_handles_keys_before_inventory_finishes() {
    let f = Fixture::new("ssh-project-finder-stalled");
    let origin = f.name("fake", "anchor.txt");
    let visible = f.file("stream-visible.txt");
    fs::write(f.file("anchor.txt"), "Stalled project finder origin\n").unwrap();
    fs::write(&visible, "Remote stream target\n").unwrap();
    fs::write(f.0.join(".stall-project-files"), f.file("").to_str().unwrap()).unwrap();
    fs::write(f.0.join(".frame-project-files"), visible.to_str().unwrap()).unwrap();
    let mut t = f.start_palette(&origin, "");
    t.ready().resize(120, 32);
    t.wait_for(0, b"Stalled project finder origin");

    let from = t.out.len();
    t.keys(" pf");
    let pid = palette_stall(&mut t, &f, "project-files");
    t.wait_for(from, b"stream-visible.txt");
    // Both observations start only after the child is in its gate and the
    // editor has rendered the streamed result while the gate is still closed.
    let key = Instant::now();
    t.keys_until("%", b"%");
    let key_delay = key.elapsed();
    assert_eq!(unsafe { libc::kill(pid, 0) }, 0, "inventory finished during ordinary input");
    let quit = Instant::now();
    t.keys_until("\x07", b"Quit");
    let quit_delay = quit.elapsed();

    wait_for_cancelled_ssh(&mut t, pid);
    let reap_delay = quit.elapsed();
    assert!(reap_delay <= Duration::from_secs(1), "SSH transport reap: {reap_delay:?}");
    let budget = Duration::from_millis(100);
    assert!(key_delay < budget && quit_delay < budget, "ordinary key: {key_delay:?}, C-g: {quit_delay:?}");
    eprintln!("stalled SSH inventory: ordinary key {key_delay:?}, C-g {quit_delay:?}, transport reap {reap_delay:?}");
    assert_eq!(t.keys(":q!\r").exit(), 0);
}

#[test]
fn ssh_palette_cancels_stalled_inventory_and_preview_without_blocking_keys() {
    let f = Fixture::new("ssh-palette-cancel");
    let origin = f.name("fake", "anchor.txt");
    fs::write(f.file("anchor.txt"), "Cancellation palette origin\n").unwrap();
    fs::write(f.file("zz-blocked.txt"), "Stalled preview body\n").unwrap();
    fs::write(f.file("yy-fast.txt"), "Fast preview after navigation\n").unwrap();
    let stall_listing = f.0.join(".stall-project-files");
    fs::write(&stall_listing, f.file("").to_str().unwrap()).unwrap();
    let mut t = f.start_palette(&origin, "");
    t.ready().resize(120, 32);
    t.wait_for(0, b"Cancellation palette origin");
    let reads = f.calls("read ");
    assert_eq!(reads.len(), 1);

    t.keys("  f:zz");
    let pid = palette_stall(&mut t, &f, "project-files");
    let from = t.out.len();
    t.keys("\x15b:anchor"); // C-u replaces the pending file query with the buffer source.
    t.wait_for(from, b"b:anchor");
    t.wait_for(from, b"Buffer");
    let from = t.out.len();
    t.keys("\x07");
    t.wait_for(from, b"Quit");
    wait_for_cancelled_ssh(&mut t, pid);
    fs::remove_file(stall_listing).unwrap();

    fs::write(f.0.join(".stall-preview"), f.file("zz-blocked.txt").to_str().unwrap()).unwrap();
    t.keys("  f:zz");
    let pid = palette_stall(&mut t, &f, "preview");
    let from = t.out.len();
    t.keys("\x15f:yy");
    t.wait_for(from, b"Fast preview after navigation");
    wait_for_cancelled_ssh(&mut t, pid);
    let from = t.out.len();
    t.keys("\x07");
    t.wait_for(from, b"Quit");
    ex(&mut t, &format!("(string=? (buffer-file-name) {origin:?})"), "#t");
    assert_eq!(f.calls("read "), reads, "cancelled picker must not visit");
    assert_eq!(t.keys(":q!\r").exit(), 0);
}
