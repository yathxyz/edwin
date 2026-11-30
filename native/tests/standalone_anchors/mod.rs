use super::{read, workdir, Pty};
use std::fs;

fn eval(t: &mut Pty, form: &str, observed: &[u8]) {
    t.keys_until("\x1bxeval-in-frame\r", b"Eval in frame:");
    t.keys_until(&format!("{form}\r"), observed);
}

#[test]
fn standalone_file_anchors_survive_edits_and_reopening() {
    let home = workdir("standalone-anchors");
    let file = home.join("page.md");
    let text = "Intro\n# Target words with a durable context\nTail\n";
    let pos = text.find("Target").unwrap();
    fs::write(&file, text).unwrap();
    let mut t = Pty::spawn(&home, &["-nw", "page.md"], &[]);
    t.ready();
    eval(&mut t, &format!(r#"(if (equal? (anchor-add! #f {pos} "here" "fixed") "fixed") (string-append "Anchor " "created") (error "unexpected anchor id"))"#), b"Anchor created");
    eval(&mut t, &format!(r#"(begin (goto-char {}) (insert "new ") (if (= (cdr (assq 'pos (car (buffer-anchors)))) {}) (string-append "Anchor " "shifted") (error "anchor did not follow insertion")))"#, pos + 1, pos + 4), b"Anchor shifted");
    t.keys_until("\x18\x13", b"Wrote page.md");
    assert_eq!(t.keys(":q\r").exit(), 0);

    let disk = format!("A paragraph inserted outside Edwin.\n\n{}", read(&file));
    let moved = disk.find("Target").unwrap();
    fs::write(&file, disk).unwrap();
    let mut t = Pty::spawn(&home, &["-nw", "page.md"], &[]);
    t.ready();
    eval(&mut t, &format!(r#"(let ((a (car (buffer-anchors)))) (if (and (equal? (cdr (assq 'id a)) "fixed") (equal? (cdr (assq 'label a)) "here") (= (cdr (assq 'pos a)) {moved})) (string-append "Anchor " "relocated") (error "persisted anchor did not follow disk text")))"#), b"Anchor relocated");
    eval(&mut t, r#"(if (anchor-remove! #f "fixed") (string-append "Anchor " "removed") (error "existing anchor could not be removed"))"#, b"Anchor removed");
    assert_eq!(t.keys(":q\r").exit(), 0);

    let mut t = Pty::spawn(&home, &["-nw", "page.md"], &[]);
    t.ready();
    eval(&mut t, r#"(if (null? (buffer-anchors)) (string-append "No anchor " "after restart") (error "removed anchor returned"))"#, b"No anchor after restart");
    assert_eq!(t.keys(":q\r").exit(), 0);
}
