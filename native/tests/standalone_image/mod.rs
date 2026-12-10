use super::{read, workdir, Pty, DRAWN};
use serde_json::Value;

fn form(t: &mut Pty, code: &str, result: &str) {
    t.keys_until("\x1bxeval-in-frame\r", b"Eval in frame:");
    t.keys_until(&format!("{code}\r"), result.as_bytes());
}

#[test]
fn standalone_image_checkpoints_rolls_back_and_restarts() {
    let home = workdir("standalone-image");
    let state = home.join("state/edwin/scheme-image");
    let config_dir = home.join("custom-config");
    let init = config_dir.join("init.scm");
    let config = home.join("edit.json");
    std::fs::write(&config, serde_json::json!({ "configDir": config_dir }).to_string()).unwrap();
    let env = [("EDWIND_CONFIG", config.to_str().unwrap())];
    let mut t = Pty::spawn(&home, &["-nw"], &env);
    t.ready().resize(118, 38);
    // Spell the name differently in the input; only the evaluated result
    // prints the plain symbol.
    form(&mut t, r"(define |\x69;mage-test-value| 41)", "image-test-value");
    form(&mut t, "(image-checkpoint \"first\")", "Image generation 1: 1 entries");
    form(&mut t, r"(define |\x69;mage-test-value| 42)", "image-test-value");
    form(&mut t, "(image-compact)", "Image compacted: 1 dropped, 1 kept");
    form(&mut t, r#"(if (= image-test-value 42) (string-append "Live " "forty-two") (error "unexpected value"))"#, "Live forty-two");
    form(&mut t, "(image-revert-entry 2)", "Image entry 2 reverted");
    t.keys_until("\x1bxeval-in-frame\r", b"Eval in frame:");
    let from = t.out.len();
    let enter = b"\x1b[?1049h";
    t.keys("(image-rollback 1 \"yes\")\r");
    t.wait_until("the restarted image draws", |tty| {
        let at = tty.out[from..].windows(enter.len()).position(|s| s == enter)?;
        tty.out[from + at + enter.len()..]
            .windows(DRAWN.len()).any(|s| s == DRAWN).then_some(())
    });
    form(&mut t, r#"(if (= image-test-value 41) (string-append "Rolled " "back") (error "unexpected value"))"#, "Rolled back");
    form(&mut t, "(image-save-to-init \"yes\")", "1 entries saved");
    assert!(read(&init).contains("(define image-test-value 41)"));
    assert_eq!(t.keys(":qa\r").exit(), 0);

    let log = read(state.join("image.jsonl"));
    let values: Vec<Value> = log.lines().map(|line| serde_json::from_str(line).unwrap()).collect();
    assert_eq!(values.len(), 1);
    assert_eq!(values[0]["gen"], 0);
    let mut second = Pty::spawn(&home, &["-nw"], &env);
    second.ready();
    form(&mut second, r#"(if (= image-test-value 41) (string-append "Value from " "init") (error "unexpected value"))"#, "Value from init");
    assert_eq!(second.keys(":qa\r").exit(), 0);
}
