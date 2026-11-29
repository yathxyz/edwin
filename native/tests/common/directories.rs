use super::{client, have_node, workdir, EdwindUp, Pty};
use std::ffi::OsStr;
use std::fs::{self, Permissions};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::Path;

#[test]
fn directory_argument_opens_dired_at_the_first_entry() {
    let d = workdir("cli-dired-dot");
    fs::create_dir(d.join("aa-first-directory")).unwrap();
    fs::write(d.join("aa-first-directory/alpha.txt"), "first file\n").unwrap();
    fs::write(d.join("aa-first-directory/beta.txt"), "selected by Dired\n").unwrap();
    let mut t = Pty::spawn(&d, &["."], &[]);
    t.ready().wait_for(0, b"aa-first-directory");
    let from = t.out.len();
    t.keys("\r");
    t.wait_for(from, b"alpha.txt");
    let from = t.out.len();
    t.keys("^");
    t.wait_for(from, b"aa-first-directory");
    let from = t.out.len();
    t.keys("\r");
    t.wait_for(from, b"beta.txt");
    let from = t.out.len();
    t.keys("f");
    t.wait_for(from, b"Filter file names:");
    t.keys("beta\r");
    let from = t.out.len();
    t.keys("\r");
    t.wait_for(from, b"selected by Dired");
    assert_eq!(t.keys(":q!\r").exit(), 0);
}

#[test]
fn directory_arguments_resolve_trailing_slashes_parent_and_symlinks() {
    let d = workdir("cli-dired-paths");
    fs::create_dir_all(d.join("folder/nested")).unwrap();
    fs::write(d.join("folder/marker.txt"), "file\n").unwrap();
    symlink("folder", d.join("alias")).unwrap();
    for path in ["./folder/", "folder/nested/..", "alias"] {
        let mut t = Pty::spawn(&d, &[path], &[]);
        t.ready().wait_for(0, b"~/folder:");
        t.wait_for(0, b"marker.txt");
        assert_eq!(t.keys(":q!\r").exit(), 0);
    }
}

#[cfg(target_os = "linux")]
#[test]
fn local_and_ssh_dired_refuse_deletion_from_a_stale_listing() {
    for remote in [false, true] {
        let d = workdir(if remote { "cli-dired-ssh-stale" } else { "cli-dired-stale" });
        fs::create_dir(d.join("inbox")).unwrap();
        fs::create_dir(d.join("archive")).unwrap();
        fs::write(d.join("inbox/report.txt"), "visible copy\n").unwrap();
        fs::write(d.join("archive/report.txt"), "not visible\n").unwrap();
        let mut t = if remote {
            fs::write(d.join("ssh.py"), include_str!("../fake-remote-ssh.py")).unwrap();
            let arg = format!("/ssh:fake:{}/inbox", d.display());
            Pty::spawn(&d, &[&arg], &[
                ("EDWIN_SSH", &format!("python3 {}/ssh.py", d.display())),
                ("EDWIN_FAKE_REMOTE", d.to_str().unwrap()),
            ])
        } else {
            Pty::spawn(&d, &["inbox"], &[])
        };
        t.resize(160, 24);
        t.ready().wait_for(0, b"report.txt");
        let from = t.out.len();
        t.keys("dx");
        t.wait_for(from, b"Delete report.txt?");
        fs::rename(d.join("inbox"), d.join("old")).unwrap();
        symlink("archive", d.join("inbox")).unwrap();
        let from = t.out.len();
        t.keys("y");
        t.wait_for(from, b"Listed directory changed");
        assert_eq!(fs::read_to_string(d.join("archive/report.txt")).unwrap(), "not visible\n");
        assert_eq!(fs::read_to_string(d.join("old/report.txt")).unwrap(), "visible copy\n");
        if remote {
            // Replace the remote path with a local one, then type an explicit SSH path from local Dired.
            let from = t.out.len();
            t.keys(&format!(":(dired {:?})\r", d.join("old").to_str().unwrap()));
            t.wait_for(from, b"/old:");
            let from = t.out.len();
            t.keys(" ff");
            t.wait_for(from, b"Find file:");
            t.keys(&format!("/ssh:fake:{}/archive/report.txt\r", d.display()));
            t.wait_for(from, b"not visible");
        }
        assert_eq!(t.keys(":q!\r").exit(), 0);
    }
}

#[test]
fn inaccessible_directory_arguments_leave_a_visible_error() {
    // SAFETY: geteuid takes no arguments. Root can read the fixture despite its mode.
    if unsafe { libc::geteuid() } == 0 {
        return;
    }
    let d = workdir("cli-dired-permission");
    let private = d.join("private");
    fs::create_dir(&private).unwrap();
    fs::set_permissions(&private, Permissions::from_mode(0o000)).unwrap();
    let mut t = Pty::spawn(&d, &["private"], &[]);
    t.resize(132, 24);
    t.ready().wait_for(0, b"Permission denied");
    assert_eq!(t.keys(":q!\r").exit(), 0);
    fs::set_permissions(&private, Permissions::from_mode(0o700)).unwrap();
}

#[test]
fn attached_directory_arguments_choose_local_or_served_dired() {
    if !have_node() {
        return;
    }
    let up = EdwindUp::start();
    let d = workdir("cli-client-dired");
    let c = client(&d);
    fs::write(d.join("local-only.txt"), "not a daemon note\n").unwrap();
    let mut t = Pty::spawn_program(&d, &c, &["--socket", &up.socket, "."], &[]);
    t.ready().wait_for(0, b"local-only.txt");
    assert_eq!(t.keys(":q!\r").exit(), 0);

    let raw = Path::new(&up.notes).join(OsStr::from_bytes(b"raw-notes-name-\xff.txt"));
    fs::write(&raw, "opened in the native frame\n").unwrap();
    let mut t = Pty::spawn_program(&d, &c, &["--socket", &up.socket, &up.notes], &[]);
    t.ready().wait_for(0, b"a.md");
    t.wait_for(0, b"Skipped 1 name");
    assert_eq!(t.keys(":q!\r").exit(), 0);

    // The daemon skipped the name rather than offering a path it cannot carry. An explicit
    // native visit can still open the raw name on this machine.
    let args = [OsStr::new("--socket"), OsStr::new(&up.socket), raw.as_os_str()];
    let mut t = Pty::spawn_os(&d, OsStr::new(&c), args, &[]);
    t.ready().wait_for(0, b"opened in the native frame");
    assert_eq!(t.keys(":q!\r").exit(), 0);
    up.finish();
}

#[test]
fn ssh_directory_argument_opens_dired_and_sets_its_project_root() {
    let d = workdir("cli-dired-ssh");
    fs::write(d.join("ssh.py"), include_str!("../fake-remote-ssh.py")).unwrap();
    fs::create_dir_all(d.join("repo/child")).unwrap();
    fs::write(d.join("repo/child/ordinary.txt"), "nested match for ssh-root-needle\n").unwrap();
    let arg = format!("/ssh:fake:{}/repo/child/..", d.display());
    let mut t = Pty::spawn(&d, &[&arg], &[
        ("EDWIN_SSH", &format!("python3 {}/ssh.py", d.display())),
        ("EDWIN_FAKE_REMOTE", d.to_str().unwrap()),
    ]);
    t.ready().wait_for(0, b"drwx");
    let from = t.out.len();
    t.keys(" pgssh-root-needle\r");
    t.wait_for(from, b"Match:");
    let from = t.out.len();
    t.keys("\r");
    t.wait_for(from, b"nested match for ssh-root-needle");
    assert_eq!(t.keys(":q!\r").exit(), 0);
}
