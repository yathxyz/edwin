use super::{read, workdir, Pty};
use serde_json::{json, Value};
use std::fs;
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
    t.keys_until("\x1bxai-chat-new-log\r", b"AI chat topic:");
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
