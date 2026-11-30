use super::{read, workdir, Pty};
use serde_json::{json, Value};
use std::fs;

fn board(t: &mut Pty, command: &str, args: Value, assertion: &str, tag: &str) {
    t.keys_until("\x1bxeval-in-frame\r", b"Eval in frame:");
    let encoded = serde_json::to_string(&args.to_string()).unwrap();
    let form = format!(r#"(let ((r (notes-board-request "{command}" {encoded}))) (if {assertion} (string-append "Board " "{tag}") (error "unexpected board reply" r)))"#);
    t.keys_until(&format!("{form}\r"), format!("Board {tag}").as_bytes());
}

#[test]
fn standalone_board_reads_reviews_and_edits_live_notes() {
    let home = workdir("standalone-board");
    let notes = home.join("notes");
    fs::create_dir_all(&notes).unwrap();
    fs::create_dir_all(home.join("config/edwin")).unwrap();
    fs::write(home.join("config/edwin/init.scm"), r##"(define journal-template "# Journal <day>\n")"##).unwrap();
    let text = "---\nid: a-id\ntitle: First note\n---\n\n## TODO Build ^feature\n\n## Prompt\ncard:: basic\ndeck:: inbox\nback:: Answer\n";
    fs::write(notes.join("a.md"), text).unwrap();
    fs::write(notes.join("b.md"), "# Second\n\n[[First note]]\n").unwrap();
    let mut t = Pty::spawn(&home, &["-nw", "notes/a.md"], &[]);
    t.ready().resize(118, 38);

    board(&mut t, "notes-nodes", json!([{ "limit": 2 }]), r#"(= (length (hash-ref r "nodes")) 2)"#, "nodes");
    board(&mut t, "notes-file-by-id", json!(["a-id"]), r#"(equal? (hash-ref r "path") "a.md")"#, "note ID");
    board(&mut t, "notes-links", json!([]), r#"(= (hash-ref (hash-ref r "backlinks") "a.md") 1)"#, "links");
    board(&mut t, "notes-task", json!(["^feature"]), r#"(equal? (hash-ref r "kw") "TODO")"#, "task");
    board(&mut t, "notes-task-set", json!([{ "id": "^feature", "kw": "DONE" }]), r#"(equal? (hash-ref r "kw") "DONE")"#, "updated task");
    board(&mut t, "notes-append", json!([{ "path": "a.md", "text": "Appended content" }]), r#"(equal? (hash-ref r "path") "a.md")"#, "append");
    assert_eq!(read(notes.join("a.md")), text, "board edits must not save the live note");

    let line = text.lines().position(|row| row == "## Prompt").unwrap() + 1;
    let card = format!("a.md#{line}");
    board(&mut t, "notes-cards", json!([]), &format!(r#"(equal? (hash-ref (car (hash-ref r "cards")) "id") "{card}")"#), "card");
    board(&mut t, "notes-reviews-append", json!([{ "reviews": [{ "card": card, "g": 3, "t": "2026-11-10" }] }]),
        r#"(and (= (hash-ref r "appended") 1) (hash-table? (hash-ref r "anchored")))"#, "recorded review");
    board(&mut t, "notes-reviews", json!([]), r#"(= (length (hash-ref r "reviews")) 1)"#, "read review");
    t.keys_until("\x18\x13", b"Wrote notes/a.md");
    let saved = read(notes.join("a.md"));
    assert!(saved.contains("## DONE Build ^feature"));
    assert!(saved.ends_with("Appended content\n"));
    let label = saved.lines().find_map(|line| line.strip_prefix("## Prompt ^")).unwrap();
    let review: Value = serde_json::from_str(&read(notes.join(".reviews/standalone.jsonl"))).unwrap();
    assert_eq!(review["card"], format!("a.md#^{label}"));

    board(&mut t, "notes-journal", json!([{ "day": "2026-11-10" }]), r#"(hash-ref r "created")"#, "created journal");
    board(&mut t, "notes-journal", json!([{ "day": "2026-11-10" }]), r#"(not (hash-ref r "created"))"#, "existing journal");
    assert_eq!(read(notes.join("journal/2026-11-10.md")), "# Journal 2026-11-10\n");
    board(&mut t, "notes-fill", json!([{ "path": "incoming/one.md", "text": "exact bytes" }]), r#"(hash-ref r "same")"#, "fill");
    board(&mut t, "notes-fill", json!([{ "path": "incoming/one.md", "text": "must not overwrite" }]), r#"(not (hash-ref r "same"))"#, "kept existing note");
    assert_eq!(read(notes.join("incoming/one.md")), "exact bytes");
    assert_eq!(t.keys(":qa\r").exit(), 0);
}
