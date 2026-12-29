use super::{read, workdir, Pty};
use std::fs;
use std::io::Write;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const ALPHA: &str = "00000000-0000-4000-8000-000000000002";
const BETA: &str = "00000000-0000-4000-8000-000000000003";
const NOTE: &str = "00000000-0000-4000-8000-000000000007";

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
    t.keys_until("\x1bxsecond-brain-agenda\r", b"all open tasks");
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
    fs::write(dir.join("fake-brain.mts"), include_str!("../../../test/fake-brain.mts")).unwrap();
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
  (switch-to-buffer "*second-brain status*")
  (message "Back at second-brain status"))
(define-command (fixture-at-dashboard)
  (unless (string=? (buffer-name) "*second-brain status*") (error "Not on the dashboard"))
  (message "Dashboard selected"))
(define-command (fixture-buffer-info)
  (let ((names (map buffer-name (buffer-list))) (dirty (buffer-modified-p)))
    (call-with-temporary-buffer " *fixture info*" (string-append (if dirty "dirty\n" "clean\n") (string-join names "\n") "\n")
      (lambda (b) (with-current-buffer b (write-region #f #f "info.out"))))))
(define-command (fixture-kill) (kill-buffer (current-buffer)))
(define-command (fixture-dump-conflict)
  (let ((name (string-append "*second-brain current: " (buffer-name) "*")))
    (with-current-buffer name (write-region #f #f "conflict.out"))))
(define-key global-map "C-x B" 'second-brain-status)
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
    t.keys("\x1bxsecond-brain-status\r");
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

#[track_caller]
fn called(dir: &Path, expected: &str) {
    let calls = read(dir.join("calls"));
    assert!(calls.lines().any(|line| line == expected), "missing {expected} in\n{calls}");
}

/// Edwin changed the fields SET of the document ID, whose newest state was the change BASE.
#[track_caller]
fn saved(dir: &Path, id: &str, base: u32, set: &str) {
    called(dir, &format!(r#"POST /v1/save {{"ref":"{id}","base":{base},"set":{set}}}"#));
}

fn writes(dir: &Path) -> usize {
    calls(dir, "POST /v1/save")
}

/// Somebody else asks second-brain; its answer.
fn elsewhere(dir: &Path, method: &str, path: &str, body: &str) -> String {
    let mut child = Command::new("node").args(["brain.mjs", "request", method, path]).current_dir(dir).env("SOMEBODY_ELSE", "1")
        .stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
    child.stdin.take().unwrap().write_all(body.as_bytes()).unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success());
    String::from_utf8(out.stdout).unwrap()
}

#[track_caller]
fn change(dir: &Path, id: &str, set: &str) {
    let answer = elsewhere(dir, "POST", "/v1/save", &format!(r#"{{"ref":"{id}","set":{set}}}"#));
    assert!(answer.starts_with(r#"{"code":200"#), "{answer}");
}

fn document(dir: &Path, id: &str) -> String {
    elsewhere(dir, "GET", &format!("/v1/show/{id}"), "")
}

// Use the default program name here, not the explicit argv in the dashboard fixture.
fn brain_path(dir: &Path) -> std::ffi::OsString {
    let init = dir.join("config/edwin/init.scm");
    fs::write(&init, read(&init) + "\n(set! brain-program \"second-brain\")\n").unwrap();
    let program = dir.join("second-brain");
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
    t.wait_for(0, b"Today's second-brain agenda");
    t.wait_for(0, b"A task for today");

    action(&mut t, "  n:Recent note", b"Original note body");
    action(&mut t, "\x07", b"Quit");
    action(&mut t, "  t:Alpha", b"Original task body");
    action(&mut t, "\x07", b"Quit");
    action(&mut t, "  c:second-brain-status\r", "second-brain · edwin".as_bytes());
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
    action(&mut t, "Captured from standalone\x03\x03", b" added :default-tag:");
    action(&mut t, "\x1bxsecond-brain-task-add\r", b"Task: ");
    action(&mut t, "Added from standalone\r", b" added :default-tag:");
    let log = read(dir.join("calls"));
    let made: Vec<_> = log.lines().filter(|l| l.starts_with("POST ")).map(|l| l.split_once(r#""body":"#).unwrap().1).collect();
    assert_eq!(made.len(), 2, "{log}");
    for (made, title) in made.iter().zip(["Captured from standalone", "Added from standalone"]) {
        assert!(made.contains(&format!(r#""title":"{title}""#)) && made.contains(r#""default-tag""#) && made.contains(r#""issue""#), "{made}");
        assert_eq!(made.contains(r#""text":"Selected capture body"#), title.starts_with("Captured"), "{made}");
    }

    action(&mut t, " ma", b"Agenda: [a] agenda");
    action(&mut t, "t", b"Open tasks (");
    dump(&mut t);
    let rows = read(dir.join("status.out"));
    assert!(rows.contains("Captured from standalone") && rows.contains("Added from standalone"));
    action(&mut t, " maa", b"Overdue agenda task");
    action(&mut t, " nrf", b"Document: ");
    t.keys("recent note");
    t.wait_until("the picker asks", |_| (calls(&dir, "GET /v1/find?title=recent%20note") > 0).then_some(()));
    action(&mut t, "\r", b"Original note body");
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
    mark(&dir, "hides-nothing");
    let tzdir = std::env::var("TZDIR").unwrap_or_default();
    let calendar = [("TZ", "America/Los_Angeles"), ("TZDIR", tzdir.as_str())];
    {
        let mut t = Pty::spawn(&dir, &["-nw"], &calendar);
        t.ready().keys_until("\x18U", b"1969-12-31");
        action(&mut t, "\x18V", b"hides nothing for this second-brain key");
        assert_eq!(writes(&dir), 0);
        fs::remove_file(dir.join("hides-nothing")).unwrap();
        action(&mut t, "\x18\x13", b"Saved in second-brain: journal 1969-12-31");
        let log = read(dir.join("calls"));
        let made = log.lines().find(|l| l.starts_with("POST ")).unwrap();
        assert!(made.ends_with(r#""body":{"title":"1969-12-31","tags":["journal","prv"],"journal":{"date":"1969-12-31","tz":"America/Los_Angeles"},"text":"- Private café\nSecond line.\n"}}"#), "{made}");
        assert!(!read(dir.join("argv")).contains("Private"), "journal text must not appear on the command line");
    }
    let mut t = Pty::spawn(&dir, &["-nw"], &calendar);
    t.ready().keys_until("\x18U", b"Second line.");
}

#[test]
fn actions_confirm_requests_and_rollback_without_blocking_terminal_input() {
    let (dir, mut t) = fixture("brain-status-actions");
    go(&mut t, "Alpha next task");
    dump(&mut t);
    let status = read(dir.join("status.out"));
    assert!(status.contains("task:20261201-151207  NEXT  Alpha next task  :old:"), "{status}");
    assert!(status.contains("00000003  NEXT  Beta next task"), "{status}");
    let done = b"Saved 1/1 second-brain item(s)";
    // The nine documents of the fixture are its changes 1 to 9, Alpha the fourth; each save here is the next.
    let mut base = 4;
    let mut then = |t: &mut Pty, keys: &str, set: &str| {
        action(t, keys, done);
        saved(&dir, ALPHA, base, set);
        base = if base == 4 { 10 } else { base + 1 };
    };
    then(&mut t, "d2026-12-04\r", r#"{"due":"2026-12-04"}"#);
    then(&mut t, "d\r", r#"{"due":null}"#);
    action(&mut t, "\x18D", b"Wrote dates.out");
    let dates = read(dir.join("dates.out"));
    for ((key, field, input), date) in [('s', "scheduled", "+3d"), ('d', "due", "mon")].into_iter().zip(dates.lines()) {
        then(&mut t, &format!("{key}{input}\r"), &format!(r#"{{"{field}":"{date}"}}"#));
    }
    then(&mut t, "s\r", r#"{"scheduled":null}"#);
    then(&mut t, ":+focus -old\r", r#"{"tags":["issue","focus"]}"#);
    then(&mut t, &format!("e{}Renamed task\r", "\x7f".repeat("Alpha next task".len())), r#"{"title":"Renamed task"}"#);

    mark(&dir, "hold-write");
    mark(&dir, "refuse-write");
    replace_title(&mut t, "Renamed task", "Denied edit", "[saving…]".as_bytes());
    wait_file(&mut t, &dir, "held-write");
    dump(&mut t); // A *new command*, not just a redraw, completes while the child is held.
    assert!(read(dir.join("row.out")).contains("Denied edit"));
    let from = t.out.len();
    mark(&dir, "release-write");
    t.wait_for(from, b"fixture refused this");
    dump(&mut t);
    let row = read(dir.join("row.out"));
    assert!(row.contains("Renamed task") && row.contains(":focus:") && !row.contains("saving"), "{row}");

    action(&mut t, "b", b"Original task body");
    t.keys("G0iChanged: \x1b[27u");
    action(&mut t, "\x18\x13", b"Saved in second-brain: Renamed task");
    saved(&dir, ALPHA, 16, r#"{"text":"Changed: Original task body"}"#);
    action(&mut t, "\x18B\x18T", b"Dashboard selected");
    go(&mut t, "Renamed task");
    action(&mut t, "tw", done);
    saved(&dir, ALPHA, 17, r#"{"state":"waiting"}"#);
    go(&mut t, "Renamed task");
    action(&mut t, "tn", done);
    saved(&dir, ALPHA, 18, r#"{"state":"next"}"#);
    go(&mut t, "Renamed task");
    action(&mut t, "x", done);
    assert_eq!(calls(&dir, &format!(r#"{{"ref":"{ALPHA}","base":19,"set":{{"state":"done","resolved":""#)), 1);
    action(&mut t, "u", b"Undid 1/1 second-brain item(s)");
    saved(&dir, ALPHA, 20, r#"{"state":"next","resolved":null}"#);

    go(&mut t, "Renamed task");
    let show = format!("GET /v1/show/{ALPHA}");
    let before = calls(&dir, &show);
    action(&mut t, "l", b"Incoming note");
    assert_eq!(calls(&dir, &show), before + 1, "backlinks must fetch the selected task");
    dump(&mut t);
    let backlinks = read(dir.join("status.out"));
    assert!(backlinks.contains("# Show backlinks: Renamed task"), "{backlinks}");
    assert!(backlinks.contains("- [Incoming note](id:00000000-0000-4000-8000-000000000009)"), "{backlinks}");
    action(&mut t, "q\x18T", b"Dashboard selected");
    go(&mut t, "Renamed task");
    action(&mut t, "l", b"Incoming note");
    go(&mut t, "Incoming note");
    action(&mut t, "\r", b"The incoming note body");
    action(&mut t, "\x18B\x18T", b"Dashboard selected");
    go(&mut t, "Incoming note");
    action(&mut t, "o", b"Changed: Original task body");
    action(&mut t, "\x18B\x18T", b"Dashboard selected");
    go(&mut t, "Recent note");
    action(&mut t, "b", b"Original note body");
    t.keys("G0iEdited: \x1b[27u");
    action(&mut t, "\x18\x13", b"Saved in second-brain: Recent note");
    saved(&dir, NOTE, 9, r#"{"text":"Edited: Original note body"}"#);
    action(&mut t, "\x18B\x18T", b"Dashboard selected");
    // a and n write in the task draft and a note's draft; their saves add.
    action(&mut t, "a", b"C-c C-c adds");
    t.keys("-new task\x1b[27u");
    action(&mut t, "\x03\x03", b" added");
    assert_eq!(calls(&dir, r#""title":"-new task""#), 1);
    action(&mut t, "nNew note\r", b"*second-brain note: New note");
    action(&mut t, "\x18\x13", b"Saved in second-brain: New note");
    let log = read(dir.join("calls"));
    let made = log.lines().find(|l| l.contains(r#""title":"New note""#)).unwrap();
    assert!(made.contains(r#""hidden""#), "{made}");
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

#[test]
fn refresh_keeps_point_and_folds_and_both_keymaps_apply_to_regions() {
    let (dir, mut t) = fixture("second-brain-status-refresh");
    dump(&mut t);
    let text = read(dir.join("status.out"));
    assert!(text.starts_with("second-brain · edwin"));
    assert!(text.find("Latest done task").unwrap() < text.find("Earlier done task").unwrap());

    go(&mut t, "Waiting (1)");
    t.keys("\t");
    go(&mut t, "Beta next task");
    change(&dir, BETA, r#"{"priority":"A"}"#);
    change(&dir, NOTE, r#"{"title":"New from refresh"}"#);
    action(&mut t, "?", b"second-brain status keys");
    action(&mut t, "g", b"New from refresh");
    dump(&mut t);
    assert!(read(dir.join("row.out")).contains("Beta next task"));
    let text = read(dir.join("status.out"));
    assert!(text.contains("▸ Waiting (1)") && !text.contains("Waiting task body"));
    assert!(text.find("Beta next task").unwrap() < text.find("Alpha next task").unwrap());

    // In read-only Motion state, j is still a motion; a Visual range updates both tasks.
    action(&mut t, "Vjpc", b"Saved 2/2 second-brain item(s)");
    saved(&dir, BETA, 10, r#"{"priority":"C"}"#);
    saved(&dir, ALPHA, 4, r#"{"priority":"C"}"#);
    action(&mut t, "u", b"Undid 2/2 second-brain item(s)");
    saved(&dir, BETA, 12, r#"{"priority":"A"}"#);
    saved(&dir, ALPHA, 13, r#"{"priority":null}"#);

    // Explicit Normal state keeps g g, rather than firing status refresh twice.
    t.keys("\x18Ngg");
    dump(&mut t);
    assert!(read(dir.join("row.out")).starts_with("second-brain · edwin"));
    t.keys("\x18M\x1bxevil-mode\r");
    go(&mut t, "Beta next task");
    action(&mut t, "\x18K\x0e\x05pb", b"Saved 2/2 second-brain item(s)");
    saved(&dir, BETA, 14, r#"{"priority":"B"}"#);
    saved(&dir, ALPHA, 15, r#"{"priority":"B"}"#);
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

fn calls(dir: &Path, needle: &str) -> usize {
    read(dir.join("calls")).lines().filter(|line| line.contains(needle)).count()
}

fn replace_title(t: &mut Pty, before: &str, title: &str, confirmation: &[u8]) {
    action(t, &format!("e{}{title}\r", "\x7f".repeat(before.len())), confirmation);
}

#[test]
fn a_save_over_another_text_stops_once_and_shows_both() {
    let (dir, mut t) = fixture("brain-body-stale");
    go(&mut t, "Alpha next task");
    action(&mut t, "b", b"Original task body");
    t.keys("G0iLocal: ").esc();
    change(&dir, ALPHA, r#"{"text":"Remote body version"}"#);
    action(&mut t, "\x18\x13", b"Changed there meanwhile: the text.");
    action(&mut t, "\x18J", b"Wrote conflict.out");
    assert!(read(dir.join("conflict.out")).ends_with("---\n\nRemote body version"));
    dump(&mut t);
    assert!(read(dir.join("status.out")).ends_with("---\n\nLocal: Original task body"));
    assert!(document(&dir, ALPHA).contains(r#""text":"Remote body version""#));
    action(&mut t, "\x18I", b"Wrote info.out");
    assert!(read(dir.join("info.out")).starts_with("dirty\n"));
    action(&mut t, "\x18\x13", b"Saved in second-brain: Alpha next task");
    assert!(document(&dir, ALPHA).contains(r#""text":"Local: Original task body""#));
    action(&mut t, "\x18\x13", b"(No changes need to be saved)");
    assert_eq!(writes(&dir), 2);
}

#[test]
fn batch_undo_checks_each_task_immediately_before_its_own_write() {
    let (dir, mut t) = fixture("brain-undo-race");
    go(&mut t, "Alpha next task");
    action(&mut t, "Vjpa", b"Saved 2/2 second-brain item(s)");
    mark(&dir, "hold-write");
    t.keys("u");
    wait_file(&mut t, &dir, "held-write");
    change(&dir, BETA, r#"{"priority":"C"}"#);
    mark(&dir, "release-write");
    t.wait_for(0, b"Undid 1/2 second-brain item(s)");
    saved(&dir, ALPHA, 10, r#"{"priority":null}"#);
    assert!(document(&dir, BETA).contains(r#""priority":"C""#));
    action(&mut t, "g", b"[#C]  Beta next task");
}

#[test]
fn dirty_and_saving_drafts_block_kill_and_terminal_exit() {
    // A task by b and a note by RET: each saves in the foreground, as any draft's save does.
    for (row, open, shown, id) in [("Alpha next task", "b", "Original task body", ALPHA), ("Recent note", "\r", "Original note body", NOTE)] {
        let (dir, mut t) = fixture("brain-draft-quit");
        go(&mut t, row);
        action(&mut t, open, shown.as_bytes());
        t.keys("G0iUnsaved: ").esc();
        // Unsaved, it is closed only interactively, which asks first.
        action(&mut t, "\x18Y", b"close the buffer interactively");
        mark(&dir, "hold-write");
        t.keys("\x18\x13");
        wait_file(&mut t, &dir, "held-write");
        // Being saved, an exit waits for the save; C-g gives the editor back and the write goes on: it
        // neither exits nor closes until the write has settled.
        t.keys("\x18\x03");
        action(&mut t, "\x07", b"second-brain save in progress; not exiting");
        action(&mut t, "\x18Y", b"second-brain save in progress; not killing buffer");
        mark(&dir, "release-write");
        t.wait_for(0, format!("Saved in second-brain: {row}").as_bytes());
        assert!(document(&dir, id).contains(&format!(r#""text":"Unsaved: {shown}""#)));
        t.keys("\x18Y\x18\x03");
        assert_eq!(t.exit(), 0);
    }
}

#[test]
fn reopened_dashboard_waits_for_the_existing_write() {
    let (dir, mut t) = fixture("brain-reopen-write");
    go(&mut t, "Alpha next task");
    mark(&dir, "hold-write");
    replace_title(&mut t, "Alpha next task", "Delayed title", "[saving…]".as_bytes());
    wait_file(&mut t, &dir, "held-write");
    t.keys("\x18Y\x18B");
    action(&mut t, "x", b"A second-brain status write is already running");
    let from = t.out.len();
    mark(&dir, "release-write");
    t.wait_for(from, b"Delayed title");
    dump(&mut t);
    assert!(read(dir.join("status.out")).contains("Delayed title"));
    assert_eq!(writes(&dir), 1);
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
        change(&dir, ALPHA, r#"{"title":"Remote renamed task"}"#);
        let from = t.out.len();
        mark(&dir, "release-open");
        t.wait_for(from, b"Remote renamed task");
        if changed_input {
            // Sent against the title the prompt showed, so second-brain refuses it.
            action(&mut t, " extra\r", b"Changed there meanwhile: title is now");
        } else {
            action(&mut t, "\r", b"No second-brain changes");
        }
        assert_eq!(writes(&dir), usize::from(changed_input));
        assert!(document(&dir, ALPHA).contains(r#""title":"Remote renamed task""#));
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
    let inserted = "00000000-0000-4000-8000-000000000011";
    elsewhere(&dir, "POST", "/v1/save", &format!(r#"{{"id":"{inserted}","body":{{"title":"An inserted task","tags":["issue"],"state":"next"}}}}"#));
    let from = t.out.len();
    mark(&dir, "release-open");
    t.wait_for(from, b"An inserted task");
    action(&mut t, "x", b"reselect tasks before writing");
    assert_eq!(writes(&dir), 0);
    go(&mut t, "An inserted task");
    action(&mut t, "Vx", b"Saved 1/1 second-brain item(s)");
    assert_eq!(calls(&dir, &format!(r#"{{"ref":"{inserted}","base":10,"set":{{"state":"done""#)), 1);
}

#[test]
fn overlapping_body_opens_and_both_note_paths_reuse_the_live_draft() {
    let (dir, mut t) = fixture("brain-shared-drafts");
    go(&mut t, "Alpha next task");
    mark(&dir, "hold-show");
    t.keys("b");
    wait_file(&mut t, &dir, "held-show");
    change(&dir, ALPHA, r#"{"text":"Newer task body"}"#);
    action(&mut t, "b", b"Newer task body");
    t.keys("G0iLocal: ").esc();
    // Drain the draft's edit redraw before we release the old request: it must see the
    // dashboard selected, and only the subsequent reopen can redraw the edited body.
    action(&mut t, "\x18R", b"Back at second-brain status");
    let from = t.out.len();
    mark(&dir, "release-show");
    t.wait_for(from, b"Local: Newer task body");
    action(&mut t, "\x18I", b"Wrote info.out");
    let info = read(dir.join("info.out"));
    assert!(info.starts_with("dirty\n"), "{info}");
    assert_eq!(info.lines().filter(|l| l.contains("*second-brain note: Alpha next task")).count(), 1);

    t.keys("\x18R");
    go(&mut t, "Recent note");
    action(&mut t, "\r", b"Original note body");
    t.keys("G0iNote draft: ").esc();
    // The edit and the reopen draw the same text. Consume the intervening
    // dashboard redraw so the wait after `b` cannot accept the edit's frame.
    action(&mut t, "\x18R", b"Back at second-brain status");
    go(&mut t, "Recent note");
    action(&mut t, "b", b"Note draft: Original note body");
    action(&mut t, "\x18I", b"Wrote info.out");
    let info = read(dir.join("info.out"));
    assert!(info.starts_with("dirty\n"), "{info}");
    assert_eq!(info.lines().filter(|l| l.contains("note: Recent note")).count(), 1);
}

#[test]
fn a_change_whose_answer_is_lost_is_not_sent_again_and_an_add_makes_one_task() {
    let (dir, mut t) = fixture("brain-unknown");
    go(&mut t, "Alpha next task");
    mark(&dir, "lose-write");
    replace_title(&mut t, "Alpha next task", "Unconfirmed edit", b"it may have been saved");
    action(&mut t, "g", b"Unconfirmed edit");
    dump(&mut t);
    let text = read(dir.join("status.out"));
    assert!(text.contains("Unconfirmed edit") && !text.contains("[saving"));
    assert_eq!(writes(&dir), 1);
    // second-brain takes the ID of a new task once: sent again, it is still one.
    mark(&dir, "lose-write");
    action(&mut t, "a", b"C-c C-c adds");
    t.keys("Unconfirmed task\x1b[27u");
    action(&mut t, "\x03\x03", b"C-c C-c again is safe");
    action(&mut t, "\x03\x03", b" added");
    assert_eq!(writes(&dir), 3);
    let found = elsewhere(&dir, "GET", "/v1/find?title=Unconfirmed%20task", "");
    assert_eq!(found.matches(r#""title":"Unconfirmed task""#).count(), 1, "{found}");
}

#[test]
fn newest_record_filters_agenda_and_concurrent_due_removal_refetches_it() {
    let (dir, mut t) = fixture("brain-agenda-skew");
    fs::remove_file(dir.join("read-open")).unwrap();
    mark(&dir, "hold-done");
    t.keys("g");
    wait_file(&mut t, &dir, "held-done");
    wait_file(&mut t, &dir, "read-open");
    change(&dir, "00000000-0000-4000-8000-000000000001", r#"{"title":"Concurrently closed task","state":"done","resolved":"2026-11-04T10:00:00Z"}"#);
    change(&dir, ALPHA, r#"{"due":"2000-01-01"}"#);
    let from = t.out.len();
    mark(&dir, "release-done");
    t.wait_for(from, b"Concurrently closed task");
    dump(&mut t);
    let text = read(dir.join("status.out"));
    assert!(text.contains("agenda (0)"));
    assert_eq!(text.matches("Concurrently closed task").count(), 1);
    action(&mut t, "g", b"agenda (1)");
    go(&mut t, "Alpha next task");
    change(&dir, ALPHA, r#"{"due":null}"#);
    action(&mut t, "pa", b"changed there meanwhile: due is now nothing");
    dump(&mut t);
    let text = read(dir.join("status.out"));
    assert!(text.contains("agenda (0)") && text.contains("[#A]  Alpha next task"), "{text}");
}

#[test]
fn task_region_skips_notes_and_section_headers() {
    let (dir, mut t) = fixture("brain-mixed-region");
    go(&mut t, "Waiting task body");
    // Down over a heading, three notes and a heading to the latest done task.
    action(&mut t, "V6jpa", b"Saved 2/2 second-brain item(s)");
    for n in [4, 6] {
        assert_eq!(calls(&dir, &format!(r#""ref":"00000000-0000-4000-8000-00000000000{n}""#)), 1);
    }
    assert_eq!(writes(&dir), 2);
}
