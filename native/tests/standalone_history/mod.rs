use super::{read, workdir, Pty};
use serde_json::{json, Value};
use std::fs;
use std::path::Path;

fn launch(home: &Path) -> Pty {
    let tmp = home.join("tmp");
    fs::create_dir_all(&tmp).unwrap();
    let mut t = Pty::spawn(home, &["-nw", "subject.txt"], &[("TMPDIR", tmp.to_str().unwrap())]);
    t.ready();
    t
}

#[track_caller]
fn eval(t: &mut Pty, form: &str, result: &[u8]) {
    t.keys_until("\x1bxeval-in-frame\r", b"Eval in frame:");
    t.keys(form);
    t.keys_until("\r", result);
}

#[track_caller]
fn expect_text(t: &mut Pty, buffer: Option<&str>, text: &str, mark: &str) {
    let actual = match buffer {
        None => "(buffer-string)".into(),
        Some(name) => format!("(with-current-buffer {} (buffer-string))", json!(name)),
    };
    eval(
        t,
        &format!("(if (string=? {actual} {}) (string-append {} \"-OK\") {actual})", json!(text), json!(mark)),
        format!("{mark}-OK").as_bytes(),
    );
}

#[track_caller]
fn expect_preview(t: &mut Pty, text: &str, mark: &str) {
    expect_text(t, Some(" *History Preview*"), text, mark);
}

fn journal(home: &Path) -> Value {
    let mut entries = fs::read_dir(home.join("state/edwin/file-history"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|file| file.extension().is_some_and(|ext| ext == "json"));
    let value = serde_json::from_slice(&fs::read(entries.next().unwrap()).unwrap()).unwrap();
    assert!(entries.next().is_none());
    value
}

#[test]
fn standalone_file_history_reopens_and_undoes_one_writer() {
    const BASE: &str = "first-base\nsecond-base\n";
    const USER: &str = "user-first-base\nsecond-base\n";
    const MIXED: &str = "user-first-base\ndisk-second\n";
    const ONLY_DISK: &str = "first-base\ndisk-second\n";
    let home = workdir("standalone-file-history");
    let file = home.join("subject.txt");
    fs::create_dir_all(home.join("config/edwin")).unwrap();
    fs::write(home.join("config/edwin/init.scm"), "(set! auto-revert-interval 1)\n").unwrap();
    fs::write(&file, BASE).unwrap();

    let mut first = launch(&home);
    eval(&mut first, r#"(begin (goto-char 1) (insert "user-") (string-append "Local edit" " complete"))"#, b"Local edit complete");
    first.keys_until(":w\r", b"Wrote subject.txt");
    assert_eq!(read(&file), USER);
    first.pump(20); // Use distinct timestamps for the two writers.
    fs::write(home.join("replacement"), MIXED).unwrap();
    fs::rename(home.join("replacement"), &file).unwrap();
    first.wait_for(0, b"Reverted subject.txt");
    first.keys(":q\r");
    assert_eq!(first.exit(), 0);

    let saved = journal(&home);
    let batches = saved["batches"].as_array().unwrap();
    assert_eq!(batches.len(), 2);
    assert_eq!(batches[0]["by"], "local");
    assert_eq!(batches[1]["by"], "disk");
    let user_at = batches[0]["at"].as_i64().unwrap();
    assert!(user_at < batches[1]["at"].as_i64().unwrap());

    let mut second = launch(&home);
    second.keys_until("gH", b"Local History:");
    expect_preview(&mut second, MIXED, "JOURNAL-HEAD");
    second.keys_until("v", b"Node or version number:");
    second.keys("0\r");
    expect_preview(&mut second, BASE, "VERSION-ZERO");
    second.keys_until("t", b"Journal time");
    second.keys(&format!("{user_at}\r"));
    expect_preview(&mut second, USER, "USER-TIMESTAMP");
    second.keys_until("w", b"History writer");
    second.keys("disk\r");
    expect_preview(&mut second, MIXED, "DISK-WRITER");
    second.keys_until("w", b"History writer");
    second.keys("local\r");
    expect_preview(&mut second, USER, "LOCAL-WRITER");
    assert_eq!(read(&file), MIXED, "preview does not change the file");
    second.keys_until("U", b"Undo local");
    expect_text(&mut second, None, ONLY_DISK, "SELECTIVE-UNDO");
    second.keys("u");
    expect_text(&mut second, None, MIXED, "TREE-UNDO");
    second.keys("\x12");
    expect_text(&mut second, None, ONLY_DISK, "TREE-REDO");
    second.keys_until("gH", b"Local History:");
    second.keys_until("v", b"Node or version number:");
    second.keys("0\r");
    expect_preview(&mut second, BASE, "RESTORE-TARGET");
    second.keys_until("R", b"Restored journal version 0");
    expect_text(&mut second, None, BASE, "EXPLICIT-RESTORE");
    second.keys("u");
    expect_text(&mut second, None, ONLY_DISK, "UNDO-RESTORE");
    second.keys(":wq\r");
    assert_eq!(second.exit(), 0);
    assert_eq!(read(&file), ONLY_DISK);
    assert_eq!(journal(&home)["batches"][2]["of"], json!(["local", 1]));
    fs::remove_dir_all(home).unwrap();
}

#[test]
fn standalone_file_history_prunes_and_reconstructs_its_moving_base() {
    let home = workdir("standalone-history-retention");
    let file = home.join("subject.txt");
    fs::write(&file, "base\n").unwrap();
    let mut first = launch(&home);
    eval(&mut first,
        r#"(begin (goto-char (point-max)) (do ((i 0 (+ i 1))) ((= i 1064)) (insert "x")) (string-append "Many edits" " complete"))"#,
        b"Many edits complete");
    first.keys(":qa!\r");
    assert_eq!(first.exit(), 0);
    assert_eq!(read(&file), "base\n");
    let saved = journal(&home);
    assert_eq!(saved["batches"].as_array().unwrap().len(), 1024);
    assert_eq!(saved["base"]["ver"], 40);
    assert_eq!(saved["base"]["text"], format!("base\n{}", "x".repeat(40)));

    let mut second = launch(&home);
    expect_text(&mut second, None, "base\n", "DISK-NOT-DRAFT");
    second.keys_until("gH", b"Local History:");
    second.keys_until("v", b"Node or version number:");
    second.keys("0\r");
    // Reopening recorded the observed disk text as a new version, dropping one more old batch.
    expect_preview(&mut second, &format!("base\n{}", "x".repeat(41)), "MOVING-BASE");
    second.keys("q:q\r");
    assert_eq!(second.exit(), 0);
    let reopened = journal(&home);
    assert_eq!(reopened["base"]["ver"], 41);
    assert_eq!(reopened["batches"][1023]["by"], "disk");
    fs::remove_dir_all(home).unwrap();
}

#[test]
fn the_last_history_step_waits_for_another_editor_at_quit() {
    let home = workdir("standalone-history-lock");
    fs::write(home.join("subject.txt"), "base\n").unwrap();
    let mut t = launch(&home);
    eval(&mut t, r#"(begin (insert "one ") (string-append "First edit" " complete"))"#, b"First edit complete");
    t.keys_until(":w\r", b"Wrote subject.txt");
    t.pump(1000); // The record of this step is on the disk.
    let lock = fs::File::open(home.join("state/edwin/file-history/write.lock")).unwrap();
    lock.lock().unwrap(); // Another Edwin is writing its history.
    eval(&mut t, r#"(begin (insert "two ") (string-append "Last edit" " complete"))"#, b"Last edit complete");
    t.send_raw(b":wq\r");
    t.pump(1000);
    drop(lock);
    assert_eq!(t.exit(), 0);
    assert_eq!(journal(&home)["batches"].as_array().unwrap().len(), 2);
    fs::remove_dir_all(home).unwrap();
}
