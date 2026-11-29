use super::{read, workdir, Pty};
use std::fs;
use std::path::{Path, PathBuf};

fn fixture(name: &str) -> (PathBuf, Pty) {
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
  (with-current-buffer (get-buffer-create " *fixture dates*")
    (insert (org-parse-date "+3d") "\n" (org-parse-date "mon") "\n")
    (write-region #f #f "dates.out")))
(define-command (fixture-normal)
  (evil-emacs-state)
  (evil-normal-state))
(define-command (fixture-motion)
  (evil-emacs-state)
  (evil-exit-emacs-state))
(define-command (fixture-mark) (set-mark (point)))
(define-key global-map "C-x B" 'brain-status)
(define-key global-map "C-x P" 'fixture-goto)
(define-key global-map "C-x W" 'fixture-dump)
(define-key global-map "C-x D" 'fixture-dates)
(define-key global-map "C-x N" 'fixture-normal)
(define-key global-map "C-x M" 'fixture-motion)
(define-key global-map "C-x K" 'fixture-mark)
"#,
    )
    .unwrap();
    let mut t = Pty::spawn(&dir, &["-nw"], &[]);
    t.ready().resize(118, 32);
    t.keys("\x1bxbrain-status\r");
    t.wait_for(0, b"Overdue agenda task");
    (dir, t)
}

fn go(t: &mut Pty, title: &str) {
    t.keys(&format!("\x18P{title}\r"));
}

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

#[test]
fn actions_confirm_argv_and_rollback_without_blocking_terminal_input() {
    let (dir, mut t) = fixture("brain-status-actions");
    go(&mut t, "Alpha next task");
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
    t.keys("0iChanged: ").esc();
    action(&mut t, "\x18\x13", saved);
    argv(&dir, r#"["--json","task","set","--base-revision=8","--body-file=-","--","alpha-id"]"#);
    assert_eq!(read(dir.join("alpha-id.stdin")), "Changed: Original task body");
    action(&mut t, "\x18B", b"Renamed task");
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
    action(&mut t, "l", b"Incoming note");
    assert!(read(dir.join("calls")).ends_with("[\"--json\",\"show\",\"--\",\"alpha-id\"]\n"));
    t.keys("q");
    go(&mut t, "Renamed task");
    action(&mut t, "o", b"Linked body opened");
    argv(&dir, r#"["--json","show","--","linked-id"]"#);
    action(&mut t, "\x18B", b"Renamed task");
    go(&mut t, "Renamed task");
    action(&mut t, "\r", b"Original task body");
    argv(&dir, r#"["--json","show","--","alpha-id"]"#);
    action(&mut t, "\x18B", b"Recent note");
    go(&mut t, "Recent note");
    action(&mut t, "b", b"Original note body");
    t.keys("0iEdited: ").esc();
    action(&mut t, "\x18\x13", saved);
    argv(&dir, r#"["--json","edit","--expect-revision=1","--body-file=-","--","note-id"]"#);
    assert_eq!(read(dir.join("note-id.stdin")), "Edited: Original note body");
    action(&mut t, "\x18B", b"Recent note");
    action(&mut t, "a-new task\r", b"Added Brain task");
    argv(&dir, r#"["--json","task","add","--state=next","--tag=default-tag","--","-new task"]"#);
    action(&mut t, "nNew note\r", b"Added Brain note");
    argv(&dir, r#"["--json","add","--tag=hidden","--body-file=-","--","note","New note"]"#);
    action(&mut t, "u", b"creation cannot be undone");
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
