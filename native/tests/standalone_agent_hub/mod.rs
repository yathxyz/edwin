use super::{common::{have_node, Helper}, contains, workdir, Pty};
use serde_json::Value;
use std::fs;
use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Command, Stdio};

fn fixture(dir: &Path, scenario: &str) -> Helper {
    let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/standalone_agent_hub/fixture.mts");
    let mut node = Helper(Command::new("node").arg(script).arg(dir).arg(scenario)
        .stdout(Stdio::piped()).spawn().unwrap());
    let mut ready = String::new();
    BufReader::new(node.0.stdout.take().unwrap()).read_line(&mut ready).unwrap();
    assert!(ready.trim() == "ready", "loopback fixture did not start");
    node
}

fn open(t: &mut Pty, name: &str, marker: &[u8]) {
    t.keys_until("\x1bxagent-session-open\r", b"Session:");
    t.keys_until(&format!("{name}\r"), marker);
}

fn quick_prompt(t: &mut Pty, body: &str, marker: &[u8]) {
    t.keys_until("\x1bxagent-session-quick-prompt\r", b"Prompt alpha:");
    t.keys_until(&format!("{body}\r"), marker);
}

fn stats(t: &mut Pty, dir: &Path, check: impl Fn(&Value) -> bool) -> Value {
    t.wait_until("expected loopback hub actions", |_| {
        let values = serde_json::from_slice(&fs::read(dir.join("hub-stats.json")).ok()?).ok()?;
        check(&values).then_some(values)
    })
}

#[test]
fn standalone_agent_hub_lists_follows_steers_and_redacts() {
    if !have_node() { return; }
    let dir = workdir("standalone-agent-hub");
    let _hub = fixture(&dir, "clean");
    let mut t = Pty::spawn(&dir, &["-nw"], &[]);
    t.ready().resize(118, 38);
    t.keys_until("\x1bxagent-sessions\r", b"Agents by folder");
    t.wait_for(0, b"to allow Review fixture");
    open(&mut t, "alpha", b"Initial transcript");
    t.keys_until("\x1bxagent-session-answer\r", b"Permission (1 Allow once");
    t.keys_until("1", b"Agent request answered");
    t.wait_for(0, b"Followed transcript");
    quick_prompt(&mut t, "Clean prompt", b"Prompt sent to alpha");
    let clean = stats(&mut t, &dir, |r| r["accepted"] == 1);
    assert_eq!(clean["posts"], 1);
    assert_eq!(clean["lookups"], 0);
    assert_eq!(clean["sameId"], true);
    assert_eq!(clean["permission"], true);
    open(&mut t, "diagnostic", b"Diagnostic [redacted]");
    t.keys_until("\x1bxfind-file\r", b"Find file:");
    t.keys_until("hub-token\r", b"Private file: access refused");
    t.keys_until("\x1bxeval-in-frame\r", b"Eval in frame:");
    t.keys("(begin (with-current-buffer \"*Agent: alpha*\" (write-region #f #f \"transcript.out\")) (with-current-buffer \"*Messages*\" (write-region #f #f \"messages.out\")))\r");
    t.wait_until("exported test buffers", |_| dir.join("messages.out").is_file().then_some(()));
    for name in ["transcript.out", "messages.out"] {
        let buffer = fs::read(dir.join(name)).unwrap();
        assert!(!contains(&buffer, &vec![b'a'; 64]), "credential reached an editor buffer");
    }
    // Steering acts on the session shown; reached by M-x rather than a key on the view, each asks a y.
    // The terminal redraws only what differs from the diagnostic view, so the question below shows which view is up.
    t.keys_until("\x1bxagent-session-open\r", b"Session:");
    t.keys("alpha\r");
    t.keys_until("\x1bxagent-session-cancel\r", b"Cancel the turn of alpha");
    t.keys("y");
    stats(&mut t, &dir, |r| r["cancelled"] == true);
    t.keys_until("\x1bxagent-session-remove\r", b"Remove alpha");
    t.keys("y");
    stats(&mut t, &dir, |r| r["removed"] == true);
    assert_eq!(t.keys(":q!\r").exit(), 0);
    t.drain_output();
    assert!(!contains(&t.out, &vec![b'a'; 64]), "credential reached terminal logs");
}

#[test]
fn standalone_agent_hub_resolves_ambiguous_prompt_after_process_death() {
    if !have_node() { return; }
    for (scenario, accepted, posts) in [("accepted", 1, 1), ("absent", 0, 2)] {
        let dir = workdir(scenario);
        let _hub = fixture(&dir, scenario);
        let mut first = Pty::spawn(&dir, &["-nw"], &[]);
        first.ready().resize(118, 38);
        open(&mut first, "alpha", b"Initial transcript");
        quick_prompt(&mut first, "Restart marker", b"retained for retry");
        let initial = stats(&mut first, &dir, |r| r["posts"] == 1);
        assert_eq!(initial["accepted"], accepted);
        assert_eq!(initial["lookups"], 0);
        first.signal(libc::SIGKILL);
        assert_eq!(first.exit(), 128 + libc::SIGKILL);

        let mut restarted = Pty::spawn(&dir, &["-nw"], &[]);
        restarted.ready().resize(118, 38);
        restarted.keys_until("\x1bxagent-prompt-open\r", b"Restart marker");
        restarted.esc().keys_until("\x1bxagent-prompt-send\r", b"first checked by receipt");
        restarted.keys_until("y", b"Prompt sent to alpha");
        let final_state = stats(&mut restarted, &dir, |r| r["accepted"] == 1 && r["lookups"] == 1);
        assert_eq!(final_state["posts"], posts);
        assert_eq!(final_state["sameId"], true);
        assert_eq!(final_state["checkedSameId"], true);
        assert_eq!(restarted.keys(":q!\r").exit(), 0);
    }
}
