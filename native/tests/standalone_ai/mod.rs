use super::{contains, read, workdir, Pty};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};

struct Provider {
    home: PathBuf,
    child: Child,
    origin: String,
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
            origin: String::new(),
        };
        let stdout = fixture.child.stdout.take().unwrap();
        BufReader::new(stdout).read_line(&mut fixture.origin).unwrap();
        assert!(fixture.origin.starts_with("http://127.0.0.1:"), "fixture did not start: {:?}", fixture.origin);
        fixture
    }

    fn editor(&self, args: &[&str]) -> Pty {
        let credentials = self.home.join("credentials");
        Pty::spawn(&self.home, args, &[("CREDENTIALS_DIRECTORY", credentials.to_str().unwrap())])
    }

    fn brain_editor(&self) -> Pty {
        let init = self.home.join("config/edwin/init.scm");
        let source = read(&init) + r#"
(set! brain-program "./absent-program/brain")
(set! brain-note-tags '("fixture-private"))
(set! brain-timeout 60)
(define memory-fixture-session (ai-session "Brain fixture" #f #f))
(define memory-fixture-job #f)
(define memory-fixture-sourced #f)
(add-hook! 'ai-after-tool-hook
  (lambda (tool args result scope)
    (when (eq? (assq-ref result 'sources) 'ai-brain-memory-source)
      (set! memory-fixture-sourced #t))))
(define-command (memory-fixture text)
  (interactive "sBrain fixture: ") (:where 'server)
  (set! memory-fixture-job
    (ai-agent-submit memory-fixture-session text (ai-brain-tools) (%backend "openai") '()
      (lambda (tool args scope) '(allow))))
  #f)
(define-command (memory-fixture-provenance)
  (interactive) (:where 'server)
  (message (if memory-fixture-sourced "Brain provenance verified" "Brain provenance missing"))
  #f)
(define-command (memory-fixture-cancel)
  (interactive) (:where 'server)
  (job-cancel! memory-fixture-job)
  (message "Brain fixture job cancelled")
  #f)
"#;
        std::fs::write(init, source).unwrap();
        let credentials = self.home.join("credentials");
        let token = self.home.join("brain-token");
        Pty::spawn(&self.home, &["-nw"], &[
            ("CREDENTIALS_DIRECTORY", credentials.to_str().unwrap()),
            ("BRAIN_URL", self.origin.trim()),
            ("BRAIN_TOKEN_FILE", token.to_str().unwrap()),
        ])
    }

    fn brain_requests(&self) -> Vec<Value> {
        self.trace("brain-requests.jsonl")
    }

    fn requests(&self) -> Vec<Value> {
        self.trace("requests.jsonl")
    }

    fn trace(&self, file: &str) -> Vec<Value> {
        read(self.home.join(file))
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

#[test]
fn standalone_journal_pins_clearance_through_the_private_write_only() {
    let provider = Provider::start("standalone-journal-credential", false);
    let init = provider.home.join("config/edwin/init.scm");
    std::fs::write(&init, read(&init) + r#"
(set! journal-hiding-tag "fixture-private")
(define-command (fixture-open-journal) (dailies-goto-date "2032-01-03"))
(define-command (fixture-next-journal) (dailies-goto-date "2032-01-04"))
(define-command (fixture-edit-journal)
  (erase-buffer)
  (insert "Guarded native edit.\n")
  (save-buffer))
(define-command (fixture-write-journal)
  (erase-buffer)
  (insert "Only the synthetic Brain receives this.\n")
  (save-buffer))
"#).unwrap();
    // brain_editor configures a recognized CLI name at a path with no executable.
    let mut t = provider.brain_editor();
    t.ready().resize(118, 32);
    t.keys_until("\x1bxfixture-open-journal\r", b"2032-01-03");
    std::fs::write(provider.home.join("rotate-journal-token"), "").unwrap();
    t.keys_until("\x1bxfixture-write-journal\r", b"Saved Brain journal: 2032-01-03");
    let write = provider.brain_requests().into_iter()
        .find(|r| r["path"] == "/v1/journal" && !r["body"].is_null()).unwrap();
    assert_eq!(read(provider.home.join("brain-token")), "different-fixture-token\n");
    let body = &write["body"];
    assert!(body["tz"].as_str().is_some_and(|tz| !tz.is_empty()));
    assert_eq!(body, &json!({ "date": "2032-01-03", "tz": body["tz"],
        "body": "Only the synthetic Brain receives this.\n", "tags": ["journal", "fixture-private"] }));
    // A later visit must not reuse the previous save's authenticated callback.
    t.keys_until("\x1bxfixture-next-journal\r", b"HTTP 401");
    // Restore the writer and edit the still-open entry. No CLI is installed.
    std::fs::write(provider.home.join("brain-token"), "synthetic-brain-fixture\n").unwrap();
    std::fs::remove_file(provider.home.join("rotate-journal-token")).unwrap();
    t.keys_until("\x1bxfixture-edit-journal\r", b"Saved Brain journal: 2032-01-03");
    let update = provider.brain_requests().into_iter()
        .find(|r| r["path"] == "/v1/nodes/1bf02e67-e873-4344-b50b-5cb647ab2f18" && !r["body"].is_null()).unwrap();
    assert_eq!(update["body"], json!({ "body": "Guarded native edit.\n", "expect_revision": 1 }));
}

fn review_brain(t: &mut Pty, provider: &Provider, prompt: &str) {
    t.keys_until("\x1bxmemory-fixture\r", b"Brain fixture:");
    t.keys_until(&format!("{prompt}\r"), b"M-x ai-review-tool");
    let from = t.out.len();
    t.keys_until("\x1bxai-review-tool\r", b"Approve this exact AI operation?");
    t.wait_for(from, b"Separate Brain recipient:");
    t.wait_for(from, provider.origin.trim().as_bytes());
    t.wait_for(from, b"fixture-actor-original");
}

fn brain_tool_result(t: &mut Pty, provider: &Provider, round: usize, tool: &str, approve: bool) -> String {
    let requests = provider.requests();
    assert_eq!(requests.len(), 2 * round + 1, "model continued before Brain approval");
    let tools = chat_request(requests.last().unwrap())["tools"].as_array().unwrap();
    assert_eq!(tools.iter().map(|tool| tool["function"]["name"].as_str().unwrap()).collect::<Vec<_>>(),
        ["brain-search", "brain-add"]);
    t.keys(if approve { "yes\r" } else { "no\r" });
    let requests = provider.wait_for_requests(t, 2 * round + 2);
    let messages = chat_request(requests.last().unwrap())["messages"].as_array().unwrap();
    let call = &messages[messages.len() - 2]["tool_calls"][0];
    let result = messages.last().unwrap();
    assert_eq!(call["function"]["name"], tool);
    assert_eq!(result["role"], "tool");
    assert_eq!(result["tool_call_id"], call["id"]);
    let serialized = serde_json::to_string(messages).unwrap();
    for hidden in ["fixture-actor-original", "fixture label", "synthetic-brain-fixture", "unsent-"] {
        assert!(!serialized.contains(hidden), "Brain details leaked to the model: {serialized}");
    }
    result["content"].as_str().unwrap().to_owned()
}

#[test]
fn standalone_ai_brain_requires_review_and_pins_the_recipient() {
    let provider = Provider::start("standalone-ai-brain-review", false);
    let mut t = provider.brain_editor();
    t.ready().resize(118, 48);

    review_brain(&mut t, &provider, "Decline reviewed Brain");
    assert_eq!(provider.brain_requests().len(), 1);
    assert!(brain_tool_result(&mut t, &provider, 0, "brain-search", false).contains("Tool review was not approved"));
    assert_eq!(provider.brain_requests().len(), 1);

    review_brain(&mut t, &provider, "Search reviewed Brain");
    assert_eq!(provider.brain_requests().len(), 2);
    assert_eq!(brain_tool_result(&mut t, &provider, 1, "brain-search", true),
        format!("Brain fixture title\n{}\nThird\nFourth\nFifth", "x".repeat(200)));
    let requests = provider.brain_requests();
    assert_eq!(requests.len(), 4);
    assert_eq!(requests[2]["path"], "/v1/whoami");
    assert_eq!(requests[3]["path"], "/v1/search");
    assert_eq!(requests[3]["query"], json!({ "q": ["--literal fixture search"], "limit": ["5"] }));
    t.keys_until("\x1bxmemory-fixture-provenance\r", b"Brain provenance verified");

    review_brain(&mut t, &provider, "Change reviewed identity");
    assert_eq!(provider.brain_requests().len(), 5);
    let actor = provider.home.join("brain-actor");
    std::fs::write(&actor, "fixture-actor-replacement\n").unwrap();
    assert!(brain_tool_result(&mut t, &provider, 2, "brain-search", true).contains("Tool target changed before execution"));
    assert_eq!(provider.brain_requests().len(), 6);
    assert_eq!(provider.brain_requests()[5]["path"], "/v1/whoami");
    std::fs::write(actor, "fixture-actor-original\n").unwrap();

    review_brain(&mut t, &provider, "Change reviewed credential");
    assert_eq!(provider.brain_requests().len(), 7);
    let token = provider.home.join("brain-token");
    std::fs::write(&token, "synthetic-token-replacement\n").unwrap();
    assert!(brain_tool_result(&mut t, &provider, 3, "brain-search", true).contains("Tool target changed before execution"));
    assert_eq!(provider.brain_requests().len(), 7);
    std::fs::write(token, "synthetic-brain-fixture\n").unwrap();

    review_brain(&mut t, &provider, "Store in reviewed Brain");
    assert_eq!(provider.brain_requests().len(), 8);
    assert_eq!(brain_tool_result(&mut t, &provider, 4, "brain-add", true), "Memory note created.");
    let requests = provider.brain_requests();
    assert_eq!(requests.len(), 10);
    assert_eq!(requests[8]["path"], "/v1/whoami");
    assert_eq!(requests[9]["path"], "/v1/nodes");
    assert_eq!(requests[9]["body"], json!({
        "kind": "note", "title": "--force fixture note", "body": "first fixture line\nsecond $literal\n",
        "tags": ["fixture-private"],
    }));

    review_brain(&mut t, &provider, "Redirect reviewed Brain");
    assert_eq!(provider.brain_requests().len(), 11);
    assert!(brain_tool_result(&mut t, &provider, 5, "brain-search", true).contains("Tool execution failed"));
    let requests = provider.brain_requests();
    assert_eq!(requests.len(), 13, "the native transport must not follow Brain redirects");
    assert_eq!(requests[12]["query"], json!({ "q": ["redirect-fixture"], "limit": ["5"] }));
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

#[test]
fn standalone_ai_brain_cancellation_closes_the_request() {
    let provider = Provider::start("standalone-ai-brain-cancel", false);
    let mut t = provider.brain_editor();
    t.ready().resize(118, 48);
    review_brain(&mut t, &provider, "Cancel reviewed Brain");
    t.keys("yes\r");
    t.wait_until("approved Brain request arrives", |_| {
        (provider.brain_requests().len() == 3).then_some(())
    });
    t.keys_until("\x1bxmemory-fixture-cancel\r", b"Brain fixture job cancelled");
    t.wait_until("cancelled Brain connection closes", |_| {
        provider.home.join("brain-cancelled").is_file().then_some(())
    });
    let requests = provider.brain_requests();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[0]["path"], "/v1/whoami");
    assert_eq!(requests[1]["path"], "/v1/whoami");
    assert_eq!(requests[2]["query"]["q"], json!(["wait-fixture"]));
    assert_eq!(provider.requests().len(), 1);
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

#[path = "../standalone_external_pi/mod.rs"]
mod standalone_external_pi;
