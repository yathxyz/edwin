use super::{contains, read, workdir, Pty};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};

struct Provider {
    home: PathBuf,
    child: Child,
}

impl Provider {
    fn start(name: &str, gate_chat: bool) -> Self {
        let home = workdir(name);
        let mut command = Command::new("python3");
        command
            .args([
                "-I",
                concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fake-ai-provider.py"),
            ])
            .arg(&home)
            .stdout(Stdio::piped());
        if gate_chat {
            command.arg("--gate-chat");
        }
        let mut fixture = Self {
            home,
            child: command.spawn().unwrap(),
        };
        let mut ready = String::new();
        let stdout = fixture.child.stdout.take().unwrap();
        BufReader::new(stdout).read_line(&mut ready).unwrap();
        assert!(ready.starts_with("http://127.0.0.1:"), "fixture did not start: {ready:?}");
        fixture
    }

    fn editor(&self, args: &[&str]) -> Pty {
        let credentials = self.home.join("credentials");
        Pty::spawn(&self.home, args, &[("CREDENTIALS_DIRECTORY", credentials.to_str().unwrap())])
    }

    fn requests(&self) -> Vec<Value> {
        read(self.home.join("requests.jsonl"))
            .split_inclusive('\n')
            .filter_map(|line| line.strip_suffix('\n'))
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    fn wait_for_requests(&self, t: &mut Pty, count: usize) -> Vec<Value> {
        t.wait_until(&format!("{count} loopback AI requests"), |_| {
            let requests = self.requests();
            (requests.len() >= count).then_some(requests)
        })
    }
}

impl Drop for Provider {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn chat_request(request: &Value) -> &Value {
    assert_eq!(request["path"], "/v1/chat/completions");
    let body = &request["body"];
    assert_eq!(body["model"], "fixture-chat");
    assert_eq!(body["stream"], true);
    body
}

#[test]
fn standalone_ai_chat_streams_from_a_loopback_model() {
    let provider = Provider::start("standalone-ai-chat", true);
    let mut t = provider.editor(&["-nw"]);
    t.ready().keys_until("\x1bxai-chat\r", b"AI chat topic:");
    t.keys("Offline fixture\r")
        .keys_until("\x1bxai-chat-send\r", b"AI message:");
    let sent = t.out.len();
    t.keys("Ask the local fixture\r");
    t.wait_for(sent, b"chat-head-marker");
    assert!(!contains(&t.out[sent..], b"chat-tail-marker"), "first chunk must paint before the response is released");

    let requests = provider.requests();
    assert_eq!(requests.len(), 1);
    let body = chat_request(&requests[0]);
    assert_eq!(body["messages"], json!([{ "role": "user", "content": "Ask the local fixture" }]));
    assert!(body["tools"].is_null() || body["tools"] == json!([]), "plain chat advertised tools: {body}");

    let release = t.out.len();
    std::fs::write(provider.home.join("chat-continue"), "").unwrap();
    t.wait_for(release, b"chat-tail-marker");
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

#[test]
fn standalone_ai_inline_completion_only_edits_when_accepted() {
    let provider = Provider::start("standalone-ai-inline", false);
    let file = provider.home.join("inline.txt");
    let mut t = provider.editor(&["-nw", "inline.txt"]);
    t.ready().keys("A").keys_until("\x1bxai-inline-complete\r", b"fixture-inline-marker");
    assert_eq!(read(&file), "fill-prefix\nfill-suffix\n", "the ghost must not write the file");
    let requests = provider.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0]["path"], "/infill");
    let body = &requests[0]["body"];
    assert_eq!(body["input_prefix"], "fill-prefix");
    assert_eq!(body["input_suffix"], "\nfill-suffix\n");
    assert_eq!(body["stream"], true);

    t.keys_until("\x18\x13", b"No changes need to be saved");
    t.keys("\x1bxai-inline-accept\r");
    assert_eq!(read(&file), "fill-prefix\nfill-suffix\n", "accepting a preview must not save");
    t.keys_until("\x18\x13", b"Wrote inline.txt");
    assert_eq!(read(&file), "fill-prefix fixture-inline-marker\nfill-suffix\n");
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

#[test]
fn standalone_ai_agent_reviews_scoped_edits_before_execution() {
    let provider = Provider::start("standalone-ai-agent", false);
    let file = provider.home.join("tool.txt");
    let mut t = provider.editor(&["-nw", "tool.txt"]);
    t.ready();
    let reviews = [
        ("Deny this fixture edit", false),
        ("Approve this fixture edit", true),
    ];
    for (round, (prompt, approve)) in reviews.into_iter().enumerate() {
        t.keys_until("\x1bxai-agent\r", b"AI agent message:");
        t.keys_until(&format!("{prompt}\r"), b"M-x ai-review-tool");
        let review = t.out.len();
        t.keys_until("\x1bxai-review-tool\r", b"Approve this exact AI operation?");
        t.wait_for(review, b"- before-fixture");
        t.wait_for(review, b"+ after-fixture");
        assert_eq!(read(&file), "before-fixture\n");

        let requests = provider.requests();
        assert_eq!(requests.len(), 2 * round + 1, "provider continued before review");
        let body = chat_request(requests.last().unwrap());
        let mut names: Vec<_> = body["tools"].as_array().unwrap().iter()
            .map(|tool| tool["function"]["name"].as_str().unwrap())
            .collect();
        names.sort_unstable();
        assert_eq!(names, ["edit_buffer", "insert_text", "list_buffers", "read_buffer"]);
        let messages = body["messages"].as_array().unwrap();
        assert_eq!(messages.last().unwrap(), &json!({ "role": "user", "content": prompt }));
        assert!(!body["messages"].to_string().contains("before-fixture"), "original buffer text was sent without a tool call");

        t.keys(if approve { "yes\r" } else { "no\r" });
        let requests = provider.wait_for_requests(&mut t, 2 * round + 2);
        let followup = chat_request(requests.last().unwrap());
        let messages = followup["messages"].as_array().unwrap();
        let call = &messages[messages.len() - 2]["tool_calls"][0];
        let result = messages.last().unwrap();
        assert_eq!(call["function"]["name"], "edit_buffer");
        assert_eq!(result["role"], "tool");
        assert_eq!(result["tool_call_id"], call["id"]);
        let result = result["content"].as_str().unwrap();
        assert_eq!(read(&file), "before-fixture\n", "tools must not save the file");
        if !approve {
            assert!(result.contains("Tool review was not approved"), "unexpected tool result: {result}");
            t.keys_until("\x18\x13", b"No changes need to be saved");
            assert_eq!(read(&file), "before-fixture\n");
        } else {
            assert!(result.contains("Replaced 14 characters with 13"), "unexpected tool result: {result}");
            t.keys_until("\x18\x13", b"Wrote tool.txt");
            assert_eq!(read(&file), "after-fixture\n");
        }
    }
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}
