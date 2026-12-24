use super::{read, workdir, Pty};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

#[test]
fn standalone_agenda_paginates_and_follows_external_changes() {
    use std::io::{BufRead, BufReader};
    use std::process::{Child, Command, Stdio};

    struct Fixture(Child);
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    let dir = setup("brain-agenda-pages");
    let path = brain_path(&dir);
    let token = dir.join("brain-token");
    fs::write(&token, "fixture-brain-task-token\n").unwrap();
    fs::write(dir.join("tasks.mjs"), include_str!("tasks.mjs")).unwrap();
    let mut fixture = Fixture(Command::new("node").arg("tasks.mjs").current_dir(&dir)
        .env("HOME", &dir).stdout(Stdio::piped()).spawn().unwrap());
    let mut url = String::new();
    BufReader::new(fixture.0.stdout.take().unwrap()).read_line(&mut url).unwrap();
    assert!(url.starts_with("http://127.0.0.1:"));

    let mut t = Pty::spawn(&dir, &["-nw"], &[
        ("PATH", path.to_str().unwrap()),
        ("BRAIN_URL", url.trim()),
        ("BRAIN_TOKEN_FILE", token.to_str().unwrap()),
    ]);
    t.ready().keys_until("\x1bxbrain-agenda\r", b"all open tasks");
    t.keys("t");
    t.wait_for(0, b"Open tasks (201)");
    go(&mut t, "Original page two task");
    dump(&mut t);
    assert!(read(dir.join("row.out")).contains("task:20261201-151208 TODO Original page two task"));

    let from = t.out.len();
    fs::write(dir.join("tasks-revised"), "").unwrap();
    t.wait_for(from, b"Revised page two task");
    t.keys("\x18W");
    t.wait_until("the revised task at the preserved agenda point", |_| {
        fs::read_to_string(dir.join("row.out")).ok()
            .filter(|row| row.contains("task:20261201-151208 NEXT Revised page two task"))
    });
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

/// C-h, C-j, C-k and C-l, then C-w x, L, > and c, typed in the agenda. `fixture-window` says which window of how many is
/// selected, and its columns.
#[test]
fn window_keys_work_from_the_agenda() {
    let dir = setup("agenda-window-keys");
    let init = dir.join("config/edwin/init.scm");
    fs::write(&init, read(&init) + r#"
(define-command (fixture-window)
  (let* ((all (window-list)) (w (selected-window))
         (g (find (lambda (r) (eq? (vector-ref r 0) w)) (window-geometry))))
    (call-with-temporary-buffer " *fixture window*" (format #f "~a/~a ~a ~a." (- (length all) (length (memq w all)) -1) (length all)
                                                            (- (vector-ref g 3) (vector-ref g 1)) (buffer-name))
      (lambda (b) (with-current-buffer b (write-region #f #f "window.out"))))))
(define-key global-map "C-x G" 'fixture-window)
"#).unwrap();
    let mut t = Pty::spawn(&dir, &["-nw"], &[]);
    t.ready().resize(101, 30);
    t.keys_until("\x1bxbrain-agenda\r", b"all open tasks");
    t.keys_until("a", b"days from");
    let out = dir.join("window.out");
    let mut check = |keys: &str, window: &str| {
        let _ = fs::remove_file(&out);
        t.keys(keys).keys("\x18G");
        t.wait_until("the selected window", |_| fs::read_to_string(&out).ok().filter(|s| s.ends_with('.')));
        assert_eq!(read(&out), format!("{window} *Agenda*."), "{keys:?}");
    };
    check("\x17o\x17v\x17s", "1/3 50");
    check("\x0a", "2/3 50");
    check("\x0c", "3/3 50");
    check("\x08\x0b", "1/3 50");
    check("5\x17>", "1/3 55");
    check("\x17L", "3/3 33");
    check("\x17x", "3/3 33");
    check("\x17c", "2/2 50");
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

fn setup(name: &str) -> PathBuf {
    let dir = workdir(name);
    fs::create_dir_all(dir.join("config/edwin")).unwrap();
    fs::write(dir.join("brain.mjs"), include_str!("brain.mjs")).unwrap();
    fs::write(
        dir.join("config/edwin/init.scm"),
        r#"(set! brain-program '("node" "./brain.mjs"))
(set! brain-task-tags "default-tag")
(set! brain-note-tags '("hidden"))
(define-command (fixture-goto text)
  (interactive "sFind row: ")
  (beginning-of-buffer)
  (search-forward text)
  (beginning-of-line))
(define-command (fixture-dump)
  (write-region (line-beginning-position) (line-end-position) "row.out")
  (write-region #f #f "status.out"))
(define-command (fixture-dates)
  (call-with-temporary-buffer " *fixture dates*" (string-append (notes-parse-date "+3d") "\n" (notes-parse-date "mon") "\n")
    (lambda (b) (with-current-buffer b (write-region #f #f "dates.out")))))
(define-command (fixture-normal)
  (evil-emacs-state)
  (evil-normal-state))
(define-command (fixture-motion)
  (evil-emacs-state)
  (evil-exit-emacs-state))
(define-command (fixture-mark) (set-mark (point)))
(define-command (fixture-back)
  (switch-to-buffer "*Brain Status*")
  (message "Back at Brain status"))
(define-command (fixture-at-dashboard)
  (unless (string=? (buffer-name) "*Brain Status*") (error "Not on the dashboard"))
  (message "Dashboard selected"))
(define-command (fixture-buffer-info)
  (let ((names (map buffer-name (buffer-list))) (dirty (buffer-modified-p)))
    (call-with-temporary-buffer " *fixture info*" (string-append (if dirty "dirty\n" "clean\n") (string-join names "\n") "\n")
      (lambda (b) (with-current-buffer b (write-region #f #f "info.out"))))))
(define-command (fixture-kill) (kill-buffer (current-buffer)))
(define-command (fixture-dump-conflict)
  (let ((name (string-append "*brain current: " (buffer-name) "*")))
    (with-current-buffer name (write-region #f #f "conflict.out"))))
(define-key global-map "C-x B" 'brain-status)
(define-key global-map "C-x P" 'fixture-goto)
(define-key global-map "C-x W" 'fixture-dump)
(define-key global-map "C-x D" 'fixture-dates)
(define-key global-map "C-x N" 'fixture-normal)
(define-key global-map "C-x M" 'fixture-motion)
(define-key global-map "C-x K" 'fixture-mark)
(define-key global-map "C-x R" 'fixture-back)
(define-key global-map "C-x I" 'fixture-buffer-info)
(define-key global-map "C-x T" 'fixture-at-dashboard)
(define-key global-map "C-x Y" 'fixture-kill)
(define-key global-map "C-x J" 'fixture-dump-conflict)
"#,
    )
    .unwrap();
    dir
}

fn fixture(name: &str) -> (PathBuf, Pty) {
    let dir = setup(name);
    let mut t = Pty::spawn(&dir, &["-nw"], &[]);
    t.ready().resize(118, 32);
    t.keys("\x1bxbrain-status\r");
    t.wait_for(0, b"Overdue agenda task");
    (dir, t)
}

fn go(t: &mut Pty, title: &str) {
    t.keys(&format!("\x18P{title}\r"));
}

#[track_caller]
fn action(t: &mut Pty, keys: &str, confirmation: &[u8]) {
    let from = t.out.len();
    t.keys(keys);
    t.wait_for(from, confirmation);
}

fn dump(t: &mut Pty) {
    action(t, "\x18W", b"Wrote status.out");
}

fn argv(dir: &Path, expected: &str) {
    let calls = read(dir.join("calls"));
    assert!(calls.lines().any(|line| line == expected), "missing {expected} in\n{calls}");
}

// Use the default program name here, not the explicit argv in the dashboard fixture.
fn brain_path(dir: &Path) -> std::ffi::OsString {
    let init = dir.join("config/edwin/init.scm");
    fs::write(&init, read(&init) + "\n(set! brain-program \"brain\")\n").unwrap();
    let program = dir.join("brain");
    fs::write(&program, "#!/bin/sh\nexec node ./brain.mjs \"$@\"\n").unwrap();
    fs::set_permissions(&program, fs::Permissions::from_mode(0o700)).unwrap();
    std::env::join_paths(
        std::iter::once(dir.to_owned())
            .chain(std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())),
    )
    .unwrap()
}

#[test]
fn palette_and_start_screen_share_brain_with_the_dashboard() {
    let dir = setup("brain-surfaces");
    fs::write(dir.join("seed-today"), "").unwrap();
    let path = brain_path(&dir);
    let mut t = Pty::spawn(&dir, &["-nw"], &[("PATH", path.to_str().unwrap())]);
    t.ready().resize(118, 32);
    t.wait_for(0, b"Today's Brain agenda");
    t.wait_for(0, b"A task for today");

    action(&mut t, "  n:Recent note", b"Original note body");
    action(&mut t, "\x07", b"Quit");
    action(&mut t, "  t:Alpha", b"Original task body");
    action(&mut t, "\x07", b"Quit");
    action(&mut t, "  c:brain-status\r", b"Fixture User");
    t.wait_for(0, b"Overdue agenda task");
}

#[test]
fn standalone_capture_and_minibuffer_add_use_brain_on_path() {
    let dir = setup("brain-capture");
    let path = brain_path(&dir);
    fs::write(dir.join("input.md"), "Selected capture body").unwrap();
    let mut t = Pty::spawn(&dir, &["-nw", "input.md"], &[("PATH", path.to_str().unwrap())]);
    t.ready().resize(118, 32);
    action(&mut t, "v$ o", b"C-c C-c adds the task");
    action(&mut t, "Captured from standalone\x03\x03", b"task:10 added");
    assert_eq!(read(dir.join("created-task-9.stdin")), "Selected capture body");
    argv(&dir, r#"["--json","task","add","--state=todo","--tag=default-tag","--body-file=-","--","Captured from standalone"]"#);

    action(&mut t, "\x1bxbrain-task-add\r", b"Task: ");
    action(&mut t, "Added from standalone\r", b"task:11 added");
    argv(&dir, r#"["--json","task","add","--tag=default-tag","--","Added from standalone"]"#);

    action(&mut t, " ma", b"Agenda: [a] agenda");
    action(&mut t, "t", b"Open tasks (");
    dump(&mut t);
    let rows = read(dir.join("status.out"));
    assert!(rows.contains("Captured from standalone") && rows.contains("Added from standalone"));
    argv(&dir, r#"["--json","tasks","--state=open","--limit=200"]"#);
    action(&mut t, " maa", b"Overdue agenda task");
    assert!(read(dir.join("calls")).lines().any(|line| {
        line.starts_with(r#"["--json","agenda","--from="#) && line.ends_with(r#""--days=7"]"#)
    }));
    action(&mut t, " nrf", b"Node: ");
    action(&mut t, "recent note\r", b"Original note body");
    argv(&dir, r#"["--json","search","--limit=50","--","recent note"]"#);
}

#[test]
fn standalone_journal_checks_clearance_and_writes_private_text_only_on_stdin() {
    let dir = setup("brain-journal-stdin");
    let init = dir.join("config/edwin/init.scm");
    fs::write(&init, read(&init) + r#"
(define-command (fixture-open-journal) (dailies-goto-date (journal-day-string 0)))
(define-command (fixture-write-journal)
  (insert "- Private café\nSecond line.\n")
  (save-buffer))
(define-key global-map "C-x U" 'fixture-open-journal)
(define-key global-map "C-x V" 'fixture-write-journal)
"#).unwrap();
    let tzdir = std::env::var("TZDIR").unwrap_or_default();
    let calendar = [("TZ", "America/Los_Angeles"), ("TZDIR", tzdir.as_str())];
    {
        let mut t = Pty::spawn(&dir, &["-nw"], &calendar);
        t.ready().keys_until("\x18U", b"1969-12-31");
        action(&mut t, "\x18V", b"not cleared");
        assert!(!read(dir.join("calls")).contains(r#""journal","add""#));
        fs::write(dir.join("journal-cleared"), "").unwrap();
        action(&mut t, "\x18\x13", b"Saved Brain journal: 1969-12-31");
        assert!(read(dir.join("nodes.json")).contains(r#"- Private café\nSecond line.\n"#));
        let log = read(dir.join("calls"));
        assert!(!log.contains("Private café"), "journal text must not appear on the command line");
        argv(&dir, r#"["--json","journal","add","--tz=America/Los_Angeles","--tag=journal","--tag=prv","--body-file=-","--","1969-12-31"]"#);
    }
    // A fresh frame must open the full held note via show, not the list snippet.
    let mut t = Pty::spawn(&dir, &["-nw"], &calendar);
    t.ready().keys_until("\x18U", b"Second line.");
    argv(&dir, r#"["--json","show","--","00000000-0000-4000-8000-000000000033"]"#);
}

#[test]
fn actions_confirm_argv_and_rollback_without_blocking_terminal_input() {
    let (dir, mut t) = fixture("brain-status-actions");
    go(&mut t, "Alpha next task");
    dump(&mut t);
    let status = read(dir.join("status.out"));
    assert!(status.contains("task:20261201-151207  NEXT  Alpha next task"), "{status}");
    assert!(status.contains("task:3  NEXT  Beta next task"), "{status}");
    let saved = b"Saved 1/1 Brain item(s)";
    action(&mut t, "d2026-12-04\r", saved);
    argv(&dir, r#"["--json","task","set","--due=2026-12-04","--base-revision=1","--","alpha-id"]"#);
    action(&mut t, "d\r", saved);
    argv(&dir, r#"["--json","task","set","--due=none","--base-revision=2","--","alpha-id"]"#);
    action(&mut t, "\x18D", b"Wrote dates.out");
    let dates = read(dir.join("dates.out"));
    for (i, ((key, field, input), date)) in [('s', "scheduled", "+3d"), ('d', "due", "mon")].into_iter().zip(dates.lines()).enumerate() {
        action(&mut t, &format!("{key}{input}\r"), saved);
        argv(&dir, &format!(r#"["--json","task","set","--{field}={date}","--base-revision={}","--","alpha-id"]"#, 3 + i));
    }
    action(&mut t, "s\r", saved);
    argv(&dir, r#"["--json","task","set","--scheduled=none","--base-revision=5","--","alpha-id"]"#);
    action(&mut t, ":+focus -old\r", saved);
    argv(&dir, r#"["--json","task","set","--base-revision=6","--tag=focus","--untag=old","--","alpha-id"]"#);
    action(&mut t, &format!("e{}Renamed task\r", "\x7f".repeat("Alpha next task".len())), saved);
    argv(&dir, r#"["--json","task","set","--title=Renamed task","--base-revision=7","--","alpha-id"]"#);

    action(&mut t, &format!("e{}Denied edit\r", "\x7f".repeat("Renamed task".len())), "[saving…]".as_bytes());
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !dir.join("write-started").exists() {
        assert!(std::time::Instant::now() < deadline, "fake Brain did not receive the write");
        t.pump(20);
    }
    argv(&dir, r#"["--json","task","set","--title=Denied edit","--base-revision=8","--","alpha-id"]"#);
    dump(&mut t); // A *new command*, not just a redraw, completes while the child is held.
    assert!(read(dir.join("row.out")).contains("Denied edit"));
    let from = t.out.len();
    fs::write(dir.join("release-write"), "").unwrap();
    t.wait_for(from, b"fixture refused the title");
    dump(&mut t);
    let row = read(dir.join("row.out"));
    assert!(row.contains("Renamed task") && row.contains(":focus:") && !row.contains("saving"), "{row}");

    action(&mut t, "b", b"Original task body");
    t.keys("0iChanged: \x1b[27u");
    action(&mut t, "\x18\x13", b"Saved the text of: Renamed task");
    argv(&dir, r#"["--json","task","set","--base-revision=8","--body-file=-","--","alpha-id"]"#);
    assert_eq!(read(dir.join("alpha-id.stdin")), "Changed: Original task body");
    action(&mut t, "\x18B\x18T", b"Dashboard selected");
    go(&mut t, "Renamed task");
    action(&mut t, "tw", saved);
    argv(&dir, r#"["--json","task","set","--state=waiting","--base-revision=9","--","alpha-id"]"#);
    go(&mut t, "Renamed task");
    action(&mut t, "tn", saved);
    argv(&dir, r#"["--json","task","set","--state=next","--base-revision=10","--","alpha-id"]"#);
    go(&mut t, "Renamed task");
    action(&mut t, "x", saved);
    argv(&dir, r#"["--json","task","set","--state=done","--base-revision=11","--","alpha-id"]"#);
    action(&mut t, "u", b"Undid 1/1 Brain item(s)");
    argv(&dir, r#"["--json","task","set","--state=next","--base-revision=12","--","alpha-id"]"#);

    go(&mut t, "Renamed task");
    let show = r#"["--json","show","--","alpha-id"]"#;
    let before = calls(&dir, show);
    action(&mut t, "l", b"Incoming note");
    assert_eq!(calls(&dir, show), before + 1, "backlinks must fetch the selected task");
    dump(&mut t);
    let backlinks = read(dir.join("status.out"));
    assert!(backlinks.contains("# Show backlinks: Renamed task"), "{backlinks}");
    assert!(backlinks.contains("- [Incoming note](brain:back-id) · note"), "{backlinks}");
    action(&mut t, "q\x18T", b"Dashboard selected");
    go(&mut t, "Renamed task");
    action(&mut t, "l", b"Incoming note");
    go(&mut t, "Incoming note");
    action(&mut t, "\r", b"The incoming note body");
    argv(&dir, r#"["--json","show","--","back-id"]"#);
    action(&mut t, "\x18B\x18T", b"Dashboard selected");
    go(&mut t, "Renamed task");
    action(&mut t, "o", b"Linked body opened");
    argv(&dir, r#"["--json","show","--","linked-id"]"#);
    action(&mut t, "\x18B\x18T", b"Dashboard selected");
    go(&mut t, "Renamed task");
    action(&mut t, "\r", b"Original task body");
    argv(&dir, r#"["--json","show","--","alpha-id"]"#);
    action(&mut t, "\x18B\x18T", b"Dashboard selected");
    go(&mut t, "Recent note");
    action(&mut t, "b", b"Original note body");
    t.keys("0iEdited: \x1b[27u");
    action(&mut t, "\x18\x13", b"Saved brain note: Recent note");
    argv(&dir, r#"["--json","edit","--expect-revision=1","--body-file=-","--","note-id"]"#);
    assert_eq!(read(dir.join("note-id.stdin")), "Edited: Original note body");
    action(&mut t, "\x18B\x18T", b"Dashboard selected");
    // a and n write in the task draft and a note's draft; their saves add.
    action(&mut t, "a", b"C-c C-c adds");
    t.keys("-new task\x1b[27u");
    action(&mut t, "\x03\x03", b" added");
    argv(&dir, r#"["--json","task","add","--state=next","--tag=default-tag","--","-new task"]"#);
    action(&mut t, "nNew note\r", b"brain note: New note");
    action(&mut t, "\x18\x13", b"Saved brain note: New note");
    argv(&dir, r#"["--json","add","--tag=hidden","--body-file=-","--","note","New note"]"#);
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

#[test]
fn refresh_keeps_point_and_folds_and_both_keymaps_apply_to_regions() {
    let (dir, mut t) = fixture("brain-status-refresh");
    dump(&mut t);
    let text = read(dir.join("status.out"));
    assert!(text.starts_with("Brain · Fixture User (owner)"));
    assert!(text.find("Latest done task").unwrap() < text.find("Earlier done task").unwrap());
    argv(&dir, r#"["--json","whoami"]"#);
    argv(&dir, r#"["--json","tasks","--state=open","--limit=200"]"#);
    argv(&dir, r#"["--json","tasks","--state=done","--limit=200"]"#);
    argv(&dir, r#"["--json","recent","--limit=20","--kind=note"]"#);
    assert!(read(dir.join("calls")).lines().any(|line| line.starts_with(r#"["--json","agenda","--from="#) && line.ends_with(r#"","--days=1"]"#)));

    go(&mut t, "Waiting (1)");
    t.keys("\t");
    go(&mut t, "Beta next task");
    fs::write(dir.join("reorder"), "").unwrap();
    action(&mut t, "?", b"Brain status keys");
    action(&mut t, "g", b"New from refresh");
    dump(&mut t);
    assert!(read(dir.join("row.out")).contains("Beta next task"));
    let text = read(dir.join("status.out"));
    assert!(text.contains("▸ Waiting (1)") && !text.contains("Waiting task body"));
    assert!(text.find("Beta next task").unwrap() < text.find("Alpha next task").unwrap());

    // In read-only Motion state, j is still a motion; a Visual range updates both tasks.
    action(&mut t, "Vjpb", b"Saved 2/2 Brain item(s)");
    argv(&dir, r#"["--json","task","set","--priority=B","--base-revision=1","--","beta-id"]"#);
    argv(&dir, r#"["--json","task","set","--priority=B","--base-revision=1","--","alpha-id"]"#);
    action(&mut t, "u", b"Undid 2/2 Brain item(s)");
    argv(&dir, r#"["--json","task","set","--priority=none","--base-revision=2","--","beta-id"]"#);
    argv(&dir, r#"["--json","task","set","--priority=none","--base-revision=2","--","alpha-id"]"#);

    // Explicit Normal state keeps g g, rather than firing status refresh twice.
    t.keys("\x18Ngg");
    dump(&mut t);
    assert!(read(dir.join("row.out")).starts_with("Brain · Fixture User"));
    t.keys("\x18M\x1bxevil-mode\r");
    go(&mut t, "Beta next task");
    action(&mut t, "\x18K\x0e\x05pa", b"Saved 2/2 Brain item(s)");
    argv(&dir, r#"["--json","task","set","--priority=A","--base-revision=3","--","beta-id"]"#);
    argv(&dir, r#"["--json","task","set","--priority=A","--base-revision=3","--","alpha-id"]"#);
    go(&mut t, "Waiting (1)");
    action(&mut t, "\t", b"Waiting task body");
    t.keys("q\x18\x03");
    assert_eq!(t.exit(), 0);
}

fn mark(dir: &Path, name: &str) {
    fs::write(dir.join(name), "").unwrap();
}

fn wait_file(t: &mut Pty, dir: &Path, name: &str) {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(8);
    while !dir.join(name).exists() {
        assert!(std::time::Instant::now() < deadline, "fixture never created {name}");
        t.pump(20);
    }
}

fn remote(dir: &Path, changes: &str) {
    fs::write(dir.join("remote.new"), changes).unwrap();
    fs::rename(dir.join("remote.new"), dir.join("remote.json")).unwrap();
}

fn calls(dir: &Path, needle: &str) -> usize {
    read(dir.join("calls")).lines().filter(|line| line.contains(needle)).count()
}

fn replace_title(t: &mut Pty, before: &str, title: &str, confirmation: &[u8]) {
    action(t, &format!("e{}{title}\r", "\x7f".repeat(before.len())), confirmation);
}

#[test]
fn body_save_refuses_a_stale_draft_and_preserves_remote_text() {
    let (dir, mut t) = fixture("brain-body-stale");
    go(&mut t, "Alpha next task");
    action(&mut t, "b", b"Original task body");
    t.keys("0iLocal: ").esc();
    remote(&dir, r#"{"alpha-id":{"revision":2,"body":"Remote body version"}}"#);
    action(&mut t, "\x18\x13", b"no write sent \xe2\x80\x94 current text shown");
    assert_eq!(calls(&dir, "\"set\""), 0);
    action(&mut t, "\x18J", b"Wrote conflict.out");
    assert_eq!(read(dir.join("conflict.out")), "Remote body version");
    dump(&mut t);
    assert_eq!(read(dir.join("status.out")), "Local: Original task body");
    action(&mut t, "\x18I", b"Wrote info.out");
    assert!(read(dir.join("info.out")).starts_with("dirty\n"));
}

#[test]
fn body_merge_clash_saves_the_draft_and_shows_the_replaced_text() {
    let (dir, mut t) = fixture("brain-body-clash");
    go(&mut t, "Alpha next task");
    action(&mut t, "b", b"Original task body");
    t.keys("0iLocal: ").esc();
    mark(&dir, "hold-body-write");
    t.keys("\x18\x13");
    wait_file(&mut t, &dir, "held-body-write");
    remote(&dir, r#"{"alpha-id":{"revision":2,"body":"Won the preflight race"}}"#);
    mark(&dir, "release-body-write");
    t.wait_for(0, b"it replaced a text changed meanwhile");
    action(&mut t, "\x18J", b"Wrote conflict.out");
    assert_eq!(read(dir.join("conflict.out")), "Won the preflight race");
    // Brain has the draft's text: the draft is saved, and saving again sends nothing.
    action(&mut t, "\x18I", b"Wrote info.out");
    assert!(read(dir.join("info.out")).starts_with("clean\n"));
    action(&mut t, "\x18\x13", b"(No changes need to be saved)");
    assert_eq!(calls(&dir, "--body-file=-"), 1);
}

#[test]
fn batch_undo_checks_each_task_immediately_before_its_own_write() {
    let (dir, mut t) = fixture("brain-undo-race");
    go(&mut t, "Alpha next task");
    action(&mut t, "Vjpb", b"Saved 2/2 Brain item(s)");
    mark(&dir, "hold-undo-alpha-id");
    t.keys("u");
    wait_file(&mut t, &dir, "held-undo-alpha-id");
    remote(&dir, r#"{"beta-id":{"revision":3,"props":{"priority":"C"}}}"#);
    mark(&dir, "release-undo-alpha-id");
    t.wait_for(0, b"Undid 1/2 Brain item(s)");
    assert_eq!(calls(&dir, "--priority=none"), 1);
    argv(&dir, r#"["--json","task","set","--priority=none","--base-revision=2","--","alpha-id"]"#);
    dump(&mut t);
    assert!(read(dir.join("status.out")).contains("[#C]  Beta next task"));
}

#[test]
fn dirty_and_saving_drafts_block_kill_and_terminal_exit() {
    // A task's text by b and a held note by RET: each saves in the foreground, as any draft's save does.
    for (row, open, shown, saved, stdin) in [
        ("Alpha next task", "b", "Original task body", "Saved the text of: Alpha next task", "alpha-id.stdin"),
        ("Recent note", "\r", "Original note body", "Saved brain note: Recent note", "note-id.stdin"),
    ] {
        let (dir, mut t) = fixture("brain-draft-quit");
        go(&mut t, row);
        action(&mut t, open, shown.as_bytes());
        t.keys("0iUnsaved: ").esc();
        // Unsaved, it is closed only interactively, which asks first.
        action(&mut t, "\x18Y", b"close the buffer interactively");
        mark(&dir, "hold-body-write");
        t.keys("\x18\x13");
        wait_file(&mut t, &dir, "held-body-write");
        // Being saved, an exit waits for the save; C-g gives the editor back and the write goes on: it
        // neither exits nor closes until the write has settled.
        t.keys("\x18\x03");
        action(&mut t, "\x07", b"Brain save in progress; not exiting");
        action(&mut t, "\x18Y", b"Brain save in progress; not killing buffer");
        mark(&dir, "release-body-write");
        t.wait_for(0, saved.as_bytes());
        assert_eq!(read(dir.join(stdin)), format!("Unsaved: {shown}"));
        t.keys("\x18Y\x18\x03");
        assert_eq!(t.exit(), 0);
    }
}

#[test]
fn reopened_dashboard_waits_for_the_existing_write() {
    let (dir, mut t) = fixture("brain-reopen-write");
    go(&mut t, "Alpha next task");
    mark(&dir, "hold-title-write");
    replace_title(&mut t, "Alpha next task", "Delayed title", "[saving…]".as_bytes());
    wait_file(&mut t, &dir, "held-title-write");
    t.keys("\x18Y\x18B");
    action(&mut t, "x", b"A Brain status write is already running");
    let from = t.out.len();
    mark(&dir, "release-title-write");
    t.wait_for(from, b"Delayed title");
    dump(&mut t);
    assert!(read(dir.join("status.out")).contains("Delayed title"));
    assert_eq!(calls(&dir, "\"set\""), 1);
    assert_eq!(calls(&dir, "\"add\""), 0);
}

#[test]
fn refreshed_title_neither_rewrites_unchanged_prefill_nor_rebases_a_typed_title() {
    for changed_input in [false, true] {
        let (dir, mut t) = fixture(if changed_input { "brain-title-edit" } else { "brain-title-accept" });
        go(&mut t, "Alpha next task");
        mark(&dir, "hold-open");
        t.keys("g");
        wait_file(&mut t, &dir, "held-open");
        action(&mut t, "e", b"Title:");
        remote(&dir, r#"{"alpha-id":{"revision":2,"title":"Remote renamed task"}}"#);
        let from = t.out.len();
        mark(&dir, "release-open");
        t.wait_for(from, b"Remote renamed task");
        if changed_input {
            action(&mut t, " extra\r", b"title changed while prompting");
        } else {
            action(&mut t, "\r", b"No Brain changes");
        }
        assert_eq!(calls(&dir, "\"set\""), 0);
    }
}

#[test]
fn refreshed_range_with_a_new_task_requires_reselection() {
    let (dir, mut t) = fixture("brain-reselect");
    go(&mut t, "Alpha next task");
    mark(&dir, "hold-open");
    t.keys("g");
    wait_file(&mut t, &dir, "held-open");
    t.keys("Vj");
    remote(&dir, r#"{"inserted-id":{"index":2,"title":"Inserted between tasks","props":{"state":"next"}}}"#);
    let from = t.out.len();
    mark(&dir, "release-open");
    t.wait_for(from, b"Inserted between tasks");
    action(&mut t, "x", b"reselect tasks before writing");
    assert_eq!(calls(&dir, "\"set\""), 0);
    go(&mut t, "Inserted between tasks");
    action(&mut t, "Vx", b"Saved 1/1 Brain item(s)");
    argv(&dir, r#"["--json","task","set","--state=done","--base-revision=1","--","inserted-id"]"#);
}

#[test]
fn overlapping_body_opens_and_both_note_paths_reuse_the_live_draft() {
    let (dir, mut t) = fixture("brain-shared-drafts");
    go(&mut t, "Alpha next task");
    mark(&dir, "hold-show-alpha-id");
    t.keys("b");
    wait_file(&mut t, &dir, "held-show-alpha-id");
    remote(&dir, r#"{"alpha-id":{"revision":2,"body":"Newer task body"}}"#);
    action(&mut t, "b", b"Newer task body");
    t.keys("0iLocal: ").esc();
    // Drain the draft's edit redraw before we release the old request: it must see the
    // dashboard selected, and only the subsequent reopen can redraw the edited body.
    action(&mut t, "\x18R", b"Back at Brain status");
    let from = t.out.len();
    mark(&dir, "release-show-alpha-id");
    t.wait_for(from, b"Local: Newer task body");
    action(&mut t, "\x18I", b"Wrote info.out");
    let info = read(dir.join("info.out"));
    assert!(info.starts_with("dirty\n"), "{info}");
    assert_eq!(info.lines().filter(|l| l.contains("Brain body: Alpha next task")).count(), 1);

    t.keys("\x18R");
    go(&mut t, "Recent note");
    action(&mut t, "\r", b"Original note body");
    t.keys("0iNote draft: ").esc();
    // The edit and the reopen draw the same text. Consume the intervening
    // dashboard redraw so the wait after `b` cannot accept the edit's frame.
    action(&mut t, "\x18R", b"Back at Brain status");
    go(&mut t, "Recent note");
    action(&mut t, "b", b"Note draft: Original note body");
    action(&mut t, "\x18I", b"Wrote info.out");
    let info = read(dir.join("info.out"));
    assert!(info.starts_with("dirty\n"), "{info}");
    assert_eq!(info.lines().filter(|l| l.contains("note: Recent note")).count(), 1);
}

#[test]
fn unusable_write_replies_are_never_sent_again_and_an_add_asks_first() {
    let (dir, mut t) = fixture("brain-unknown");
    go(&mut t, "Alpha next task");
    // As on the agenda: a change whose answer is lost is never sent again, nor refetched on its own.
    replace_title(&mut t, "Alpha next task", "Unconfirmed edit", b"Brain may have made it");
    assert_eq!(calls(&dir, r#""show""#), 0);
    assert_eq!(calls(&dir, "--title=Unconfirmed edit"), 1);
    action(&mut t, "g", b"Unconfirmed edit");
    dump(&mut t);
    let text = read(dir.join("status.out"));
    assert!(text.contains("Unconfirmed edit") && !text.contains("[saving"));
    // An add whose answer is lost is made again only after a y to the question; n adds nothing.
    action(&mut t, "a", b"C-c C-c adds");
    t.keys("Unconfirmed task\x1b[27u");
    action(&mut t, "\x03\x03", b"C-c C-c asks before adding it again");
    action(&mut t, "\x03\x03", b"(y or n)");
    t.keys("n");
    assert_eq!(calls(&dir, "\"add\""), 1);
    // The question asked again draws the same text: clear it first.
    action(&mut t, "\x07", b"Quit");
    action(&mut t, "\x03\x03", b"(y or n)");
    t.keys("n");
    action(&mut t, "\x07", b"Quit");
    assert_eq!(calls(&dir, "\"add\""), 1);
}

#[test]
fn newest_record_filters_agenda_and_concurrent_due_removal_refetches_it() {
    let (dir, mut t) = fixture("brain-agenda-skew");
    fs::remove_file(dir.join("agenda-read")).unwrap();
    mark(&dir, "hold-done");
    t.keys("g");
    wait_file(&mut t, &dir, "held-done");
    wait_file(&mut t, &dir, "agenda-read");
    remote(&dir, r#"{"agenda-id":{"revision":2,"title":"Concurrently closed task","props":{"state":"done"}},"alpha-id":{"revision":2,"props":{"due":"2000-01-01"}}}"#);
    let from = t.out.len();
    mark(&dir, "release-done");
    t.wait_for(from, b"Concurrently closed task");
    dump(&mut t);
    let text = read(dir.join("status.out"));
    assert!(text.contains("agenda (0)"));
    assert_eq!(text.matches("Concurrently closed task").count(), 1);
    action(&mut t, "g", b"agenda (1)");
    go(&mut t, "Alpha next task");
    remote(&dir, r#"{"agenda-id":{"revision":2,"title":"Concurrently closed task","props":{"state":"done"}},"alpha-id":{"revision":3,"props":{"due":null}}}"#);
    fs::remove_file(dir.join("agenda-read")).unwrap();
    action(&mut t, "pa", b"Saved 1/1 Brain item(s)");
    wait_file(&mut t, &dir, "agenda-read");
    dump(&mut t);
    let text = read(dir.join("status.out"));
    assert!(text.contains("agenda (0)") && text.contains("[#A]  Alpha next task"));
}

#[test]
fn task_region_skips_notes_and_section_headers() {
    let (dir, mut t) = fixture("brain-mixed-region");
    go(&mut t, "Waiting task body");
    action(&mut t, "V4jpa", b"Saved 2/2 Brain item(s)");
    argv(&dir, r#"["--json","task","set","--priority=A","--base-revision=1","--","waiting-id"]"#);
    argv(&dir, r#"["--json","task","set","--priority=A","--base-revision=1","--","new-done-id"]"#);
    assert_eq!(calls(&dir, "\"set\""), 2);
}
