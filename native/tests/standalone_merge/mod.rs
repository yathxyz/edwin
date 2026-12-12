use super::{read, recovery_records, workdir, Pty};
use serde_json::Value;
use std::fs;
use std::path::Path;

const BASE: &str = "local-base\nmiddle\nremote-base\n";
const OURS: &str = "local-base ours\nmiddle\nremote-base\n";

fn launch(d: &Path) -> Pty {
    let config = d.join("config/edwin");
    let tmp = d.join("tmp");
    fs::create_dir_all(&config).unwrap();
    fs::create_dir_all(&tmp).unwrap();
    fs::write(config.join("init.scm"), r#"
(set! auto-revert-interval 1)
(define saw-disk-edit #f)
(add-hook! 'after-change-functions
  (lambda (beg end old-length)
    (when (eq? (edit-origin) 'disk) (set! saw-disk-edit #t))))
(define-command (check-disk-origin)
  (interactive)
  (message (if saw-disk-edit "Disk writer verified" "Disk writer not observed")))
"#).unwrap();
    Pty::spawn(d, &["-nw", "note.txt"], &[("TMPDIR", tmp.to_str().unwrap())])
}

fn replace(d: &Path, contents: impl AsRef<[u8]>) {
    let new = d.join("note.new");
    fs::write(&new, contents).unwrap();
    fs::rename(new, d.join("note.txt")).unwrap();
}

fn draft(t: &mut Pty, d: &Path, text: &str, previous_stamp: Option<&Value>) -> Value {
    t.wait_until("recovery draft with expected text and disk baseline", |_| {
        let records = recovery_records(d);
        let [path] = records.as_slice() else { return None; };
        let record: Value = serde_json::from_str(&read(path)).unwrap();
        (record["text"].as_str() == Some(text) && record["stamp"].is_string()
            && previous_stamp.is_none_or(|stamp| stamp != &record["stamp"]))
            .then_some(record)
    })
}

#[test]
fn standalone_dirty_disk_merge_advances_baseline_and_is_undoable() {
    const DISK_ONE: &str = "local-base\nmiddle\ndisk-one\n";
    const DISK_TWO: &str = "local-base\nmiddle\ndisk-two\n";
    const MERGED_ONE: &str = "local-base ours\nmiddle\ndisk-one\n";
    const MERGED_TWO: &str = "local-base ours\nmiddle\ndisk-two\n";
    let d = workdir("standalone-disk-merge");
    let file = d.join("note.txt");
    fs::write(&file, BASE).unwrap();
    let mut t = launch(&d);
    t.ready().keys("ggA ours").esc();
    let original = draft(&mut t, &d, OURS, None);

    let from = t.out.len();
    replace(&d, DISK_ONE);
    t.wait_for(from, b"Merged disk changes in note.txt");
    let first = draft(&mut t, &d, MERGED_ONE, Some(&original["stamp"]));
    t.keys_until("\x1bxcheck-disk-origin\r", b"Disk writer verified");

    // Both external edits touch the same line. The second merges only against the first accepted revision.
    let from = t.out.len();
    replace(&d, DISK_TWO);
    t.wait_for(from, b"Merged disk changes in note.txt");
    let second = draft(&mut t, &d, MERGED_TWO, Some(&first["stamp"]));
    assert_eq!(read(&file), DISK_TWO);

    // Even an identical external replacement advances the recovery base, without a new undo step.
    replace(&d, DISK_TWO);
    let touched = draft(&mut t, &d, MERGED_TWO, Some(&second["stamp"]));
    for expected in [MERGED_ONE, OURS, BASE] {
        t.keys("u");
        let undone = draft(&mut t, &d, expected, None);
        assert_eq!(undone["stamp"], touched["stamp"]);
    }
    t.keys("\x12\x12\x12");
    draft(&mut t, &d, MERGED_TWO, None);
    t.keys_until(":w\r", b"Wrote note.txt");
    assert_eq!(read(&file), MERGED_TWO);
    assert!(recovery_records(&d).is_empty());
    assert_eq!(t.keys(":q\r").exit(), 0);
}

#[test]
fn standalone_conflicting_and_binary_disk_edits_still_require_confirmed_save() {
    const CONFLICT: &[u8] = b"local-base theirs\nmiddle\nremote-base\n";
    const BINARY: &[u8] = b"\x00\xff\x01";
    let d = workdir("standalone-disk-conflict");
    let file = d.join("note.txt");
    fs::write(&file, BASE).unwrap();
    let mut t = launch(&d);
    // The full path belongs to the reviewed question; keep it on one terminal row.
    t.resize(180, 24);
    t.ready().keys("ggA ours").esc();
    let original = draft(&mut t, &d, OURS, None);

    for external in [CONFLICT, BINARY] {
        let from = t.out.len();
        replace(&d, external);
        t.wait_for(from, b"Disk change conflicts with edits in note.txt");
        t.keys_until(":w\r", b"changed on disk; save anyway?");
        t.keys_until("n", b"note.txt not saved");
        assert_eq!(fs::read(&file).unwrap(), external);
        assert_eq!(draft(&mut t, &d, OURS, None)["stamp"], original["stamp"]);
    }
    t.keys_until(":w\r", b"changed on disk; save anyway?");
    t.keys_until("y", b"Wrote note.txt");
    assert_eq!(read(&file), OURS);
    assert_eq!(t.keys(":q\r").exit(), 0);
}
