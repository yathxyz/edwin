use super::{read, workdir, Provider, Pty};
use serde_json::{json, Value};
use std::fs;
use std::os::unix::fs::symlink;
use std::path::Path;

fn save_init(home: &Path, text: String) {
    let config = home.join("config/edwin");
    fs::create_dir_all(&config).unwrap();
    fs::write(config.join("init.scm"), text).unwrap();
}

#[cfg(target_os = "linux")]
#[test]
fn standalone_external_acp_reviews_literal_launch_permission_export_and_stdin() {
    use std::process::Command;

    let home = fs::canonicalize(workdir("standalone-external-acp")).unwrap();
    let python = Command::new("python3").args(["-I", "-c", "import os,sys; print(os.path.realpath(sys.executable))"])
        .output().unwrap();
    assert!(python.status.success());
    let binary = json!(String::from_utf8_lossy(&python.stdout).trim());
    let script = json!(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fake-acp.py"));
    let cwd = json!(home.to_str().unwrap());
    let program_home = home.join("program-cwd");
    fs::create_dir(&program_home).unwrap();
    let program_cwd = json!(program_home.to_str().unwrap());
    save_init(&home, format!(r#"
(set! edwin-start-screen #f)
(set! corfu-auto #f)
(set! ai-chat-external-driver
  (ai-agent-client (list {binary} "-I" {script} "acp" "literal $WORD")
    (list (cons 'recipient "local-only") (cons 'directory {cwd}))
    (lambda (description args scope) '(allow))))
(define-command (external-program-fixture)
  (interactive) (:where 'server)
  (ai-start "Reviewed program fixture" (lambda (cancel)
    (message "~a" (ai-program (list {binary} "-I" {script} "program" "literal $WORD")
      "stdin $WORD\nsecond line" cancel {program_cwd}))) #f)
  #f)
(define-command (external-history-fixture)
  (interactive) (:where 'server)
  (let ((s (ai-chat-session)))
    (ai-start "Untrusted log fixture" (lambda (cancel)
      (ai-append! s 'message (ai-message 'user "generated-only-marker" 'ai-imported-source))
      (message "untyped-fixture-ready")) s))
  #f)
"#));
    let trace = home.join("acp-requests.jsonl");
    let trace_rows = || -> Vec<Value> {
        fs::read_to_string(&trace).unwrap_or_default().split_inclusive('\n')
            .filter_map(|line| line.strip_suffix('\n')).map(|line| serde_json::from_str(line).unwrap()).collect()
    };
    let mut t = Pty::spawn(&home, &["-nw"], &[]);
    t.ready().resize(122, 49);
    t.keys_until("\x1bxai-chat\r", b"AI chat topic:");
    t.keys("External fixture\r");
    t.keys_until("\x1bxexternal-history-fixture\r", b"untyped-fixture-ready");
    t.keys_until("\x1bxai-chat-use-external\r", b"External AI selected");
    t.keys_until("\x1bxai-chat-export-to-agent\r", b"no original typed messages");
    assert!(!trace.exists());
    t.keys_until("\x1bxai-chat-send\r", b"AI message:");
    t.keys_until("Only typed ACP text\r", b"M-x ai-review-tool");
    let from = t.out.len();
    t.keys_until("\x1bxai-review-tool\r", b"Type yes to start this local process once:");
    t.wait_for(from, b"literal $WORD");
    assert!(!trace.exists(), "review launched the process before yes");
    t.keys_until("yes\r", b"AI tool ready: M-x ai-review-tool");
    let from = t.out.len();
    t.keys_until("\x1bxai-review-tool\r", b"Approve this exact AI operation?");
    t.wait_for(from, b"fixture exact operation");
    t.wait_for(from, b"literal-reviewed-value");
    assert!(!trace_rows().iter().any(|m| m["id"] == "fixture-permission"));
    t.keys_until("yes\r", b"acp-fixture-reply");
    let rows = trace_rows();
    assert_eq!(rows[0], json!({"argv": ["acp", "literal $WORD"], "cwd": cwd, "has_home": false}));
    assert_eq!(rows[3]["params"]["prompt"], json!([{"type":"text", "text":"Only typed ACP text"}]));
    assert_eq!(rows[4]["result"]["outcome"], json!({"outcome":"selected", "optionId":"once"}));

    t.keys_until("\x1bxai-chat-export-to-agent\r", b"M-x ai-review-disclosure");
    t.keys_until("\x1bxai-review-disclosure\r", b"Send these sources to the recipient?");
    t.keys_until("yes\r", b"acp-export-received");
    let rows = trace_rows();
    let exported = rows.last().unwrap()["params"]["prompt"][0]["text"].as_str().unwrap();
    assert!(exported.contains("Only typed ACP text"));
    assert!(!exported.contains("generated-only-marker") && !exported.contains("acp-fixture-reply"));

    t.keys_until("\x1bxai-chat-send\r", b"AI message:");
    t.keys_until("Cancel this turn\r", b"M-x ai-review-tool");
    t.keys_until("\x1bxai-chat-use-local\r", b"Local AI driver selected");
    t.wait_until("ACP running turn gets cancelled", |_| trace_rows().iter().any(|m| m["method"] == "session/cancel").then_some(()));

    t.keys_until("\x1bxexternal-program-fixture\r", b"M-x ai-review-tool");
    let from = t.out.len();
    t.keys_until("\x1bxai-review-tool\r", b"Type yes to start this local process once:");
    t.wait_for(from, b"Stdin (literal):");
    t.wait_for(from, b"stdin $WORD\\nsecond line");
    assert!(!program_home.join("program-input").exists());
    fs::rename(&program_home, home.join("replaced-program-cwd")).unwrap();
    fs::create_dir(&program_home).unwrap();
    t.keys_until("yes\r", b"External process launch was not approved");
    assert!(!program_home.join("program-input").exists());

    t.keys_until("\x1bxexternal-program-fixture\r", b"M-x ai-review-tool");
    t.keys_until("\x1bxai-review-tool\r", b"Type yes to start this local process once:");
    t.keys_until("yes\r", b"program-fixture-result");
    assert_eq!(read(program_home.join("program-input")), "stdin $WORD\nsecond line");
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

#[test]
fn standalone_legacy_pi_note_steers_reviewed_custom_tool_and_imports_only_text() {
    let provider = Provider::start("standalone-legacy-pi", false);
    let home = &provider.home;
    let init = read(home.join("config/edwin/init.scm"));
    save_init(home, init + r#"
(define-pi-tool 'pi_fixture "A reviewed fixture tool." '((literal string "Exact argument"))
  (lambda (args) (string-append "ran: " (assq-ref args 'literal))))
(define-command (pi-session-fixture)
  (interactive) (:where 'server)
  (message "Pi saved messages: ~a" (assq-ref (%pi-session-info (pi--session (current-buffer))) 'messages))
  #f)
"#);
    let notes = home.join("pi");
    fs::create_dir_all(&notes).unwrap();
    fs::write(notes.join("chat.md"), "## You\n\nRun the legacy Pi fixture").unwrap();
    let state = home.join("state/edwin/pi");
    fs::create_dir_all(&state).unwrap();
    let saved_note = state.join("pi-chat.json");
    fs::write(&saved_note, json!({"backend":"openai", "tier":"default", "messages":[
        {"role":"user", "content":"earlier pi user"}, {"role":"assistant", "content":"earlier pi reply"}
    ]}).to_string()).unwrap();
    fs::write(state.join("archive.json"), json!({"messages":[
        {"role":"user", "content":[{"type":"text", "text":"imported-user-marker"}, {"type":"image","data":"private-image"}]},
        {"role":"assistant", "stopReason":"toolUse", "content":[{"type":"text", "text":"imported-reply-marker"}, {"type":"toolCall","name":"private-tool-marker"}]},
        {"role":"toolResult", "content":"private-result-marker"},
        {"role":"assistant", "stopReason":"aborted", "content":"partial-private-marker"}
    ]}).to_string()).unwrap();
    symlink(state.join("archive.json"), state.join("symlink.json")).unwrap();
    let hard_target = home.join("hard-target.json");
    fs::write(&hard_target, json!({"messages":[{"role":"user", "content":"hardlink-private-marker"}]}).to_string()).unwrap();
    fs::hard_link(hard_target, state.join("hardlink.json")).unwrap();

    let mut t = provider.editor(&["-nw", "pi/chat.md"]);
    t.ready().resize(106, 44);
    t.keys_until("\x03\r", b"M-x ai-review-tool");
    let requests = provider.requests();
    assert_eq!(requests.len(), 1);
    let messages = requests[0]["body"]["messages"].as_array().unwrap();
    assert_eq!(messages[messages.len()-3]["content"], "earlier pi user");
    assert_eq!(messages[messages.len()-2]["content"], "earlier pi reply");
    assert_eq!(messages.last().unwrap()["content"], "\nRun the legacy Pi fixture");
    t.keys_until("\x1bxpi-steer\r", b"Steer pi:");
    t.keys_until("Steered Pi text\r", b"steer: Steered Pi text");
    let from = t.out.len();
    t.keys_until("\x03\r", b"Approve this exact AI operation?");
    t.wait_for(from, b"reviewed Pi argument");
    assert_eq!(provider.requests().len(), 1, "custom tool ran before approval");
    t.keys_until("yes\r", b"Tool round completed.");
    let requests = provider.wait_for_requests(&mut t, 2);
    let messages = requests[1]["body"]["messages"].as_array().unwrap();
    assert_eq!(messages[messages.len()-2]["content"], "ran: reviewed Pi argument");
    assert_eq!(messages.last().unwrap()["content"], "Steered Pi text");
    t.wait_until("Pi saved the completed turn", |_| read(&saved_note).contains("Tool round completed.").then_some(()));
    t.keys_until("\x18\x13", b"Wrote");
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);

    let mut t = provider.editor(&["-nw", "pi/chat.md"]);
    t.ready().resize(106, 44);
    t.keys_until("\x1bxpi-session-fixture\r", b"Pi saved messages: 5");
    t.keys_until("\x1bxpi-forget\r", b"pi: forgot pi-chat");
    assert!(!saved_note.exists(), "forget left the saved conversation");
    assert!(read(notes.join("chat.md")).contains("Tool round completed."), "forget changed the note");
    for link in ["symlink", "hardlink"] {
        t.keys_until("\x1bxai-chat-import-pi\r", b"Saved pi session name:");
        t.keys_until(&format!("{link}\r"), b"Cannot import that saved pi log");
    }
    t.keys_until("\x1bxai-chat-import-pi\r", b"Saved pi session name:");
    let from = t.out.len();
    t.keys("archive\r");
    t.wait_for(from, b"imported-user-marker");
    t.wait_for(from, b"imported-reply-marker");
    let screen = String::from_utf8_lossy(&t.out[from..]);
    for private in ["private-image", "private-tool-marker", "private-result-marker", "partial-private-marker", "hardlink-private-marker"] {
        assert!(!screen.contains(private));
    }
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}
