use super::{client, contains, have_node, read, workdir, EdwindUp, Pty};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

/// A request of TEXT with tools; the kinds of its events, in order, are shown when it is over.
const SEND: &str = r#"
(define (fixture-send text tools settings)
  (let ((seen '()))
    (ai-send (list (list '(role . user) (cons 'text text))) settings tools
      (lambda (event)
        (set! seen (cons (symbol->string (assq-ref event 'kind)) seen))
        (when (eq? (assq-ref event 'kind) 'stop)
          (message "Events ~a: ~a" (string-join (reverse seen) " ") (assq-ref event 'reason)))))))
"#;

struct Provider {
    home: PathBuf,
    child: Child,
    origin: String,
}

impl Provider {
    fn start(name: &str, gate_chat: bool) -> Self {
        Self::start_with(name, if gate_chat { &["--gate-chat"] } else { &[] })
    }

    fn start_with(name: &str, options: &[&str]) -> Self {
        let home = workdir(name);
        let mut command = Command::new("python3");
        command
            .args([
                "-I",
                concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fake-ai-provider.py"),
            ])
            .arg(&home)
            .args(options)
            .stdout(Stdio::piped());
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

    fn init(&self, source: &str) {
        let init = self.home.join("config/edwin/init.scm");
        std::fs::write(&init, read(&init) + SEND + source).unwrap();
    }

    fn brain_editor(&self) -> Pty {
        self.init(r#"
(define memory-fixture-ticket #f)
(define-command (memory-fixture text)
  (interactive "sBrain fixture: ")
  (set! memory-fixture-ticket (fixture-send text '(second-brain-search second-brain-add) '()))
  #f)
(define-command (memory-fixture-cancel)
  (interactive)
  (ai-cancel memory-fixture-ticket)
  #f)
"#);
        self.editor(&["-nw"])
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

/// The messages of a request after the system text every ai-chat has.
fn chat_turns(request: &Value) -> Value {
    let mut turns = chat_request(request)["messages"].as_array().unwrap().clone();
    assert_eq!(turns.remove(0)["role"], "system");
    turns.into()
}

/// Wait until the answer in the current buffer is whole. fixture-state is in the init.scm of the fixture.
fn answered(t: &mut Pty) {
    let from = t.out.len();
    while !contains(&t.out[from..], b"state ready") {
        t.keys("\x1bxfixture-state\r").pump(100);
    }
}

#[test]
fn standalone_ai_chat_writes_the_reply_while_it_comes() {
    let provider = Provider::start("standalone-ai-chat", true);
    let mut t = provider.editor(&["-nw"]);
    t.ready().keys("iAsk the local fixture").keys_until("\x1bxai-chat\r", b"chat-head-marker");
    let requests = provider.requests();
    assert_eq!(requests.len(), 1);
    let body = chat_request(&requests[0]);
    assert_eq!(chat_turns(&requests[0]), json!([{ "role": "user", "content": "Ask the local fixture" }]));
    assert!(body["tools"].is_null() || body["tools"] == json!([]), "plain chat advertised tools: {body}");
    assert!(!contains(&t.out, b"chat-tail-marker"), "the model has not written the end yet");

    let release = t.out.len();
    std::fs::write(provider.home.join("chat-continue"), "").unwrap();
    t.wait_for(release, b"chat-tail-marker");
    t.keys_until("\x18\x03", b"discard unsaved changes");
    t.keys("y");
    assert_eq!(t.exit(), 0);
}

#[test]
fn standalone_ai_cancel_and_exit_end_the_request_at_the_provider() {
    let provider = Provider::start("standalone-ai-cancel", true);
    let file = provider.home.join("cancel.txt");
    let mut t = provider.editor(&["-nw", "cancel.txt"]);
    // The editor may be gone by then, so this does not wait on its terminal.
    let closed = |number: usize| {
        let end = Instant::now() + Duration::from_secs(10);
        while !provider.home.join(format!("chat-closed-{number}")).exists() {
            assert!(Instant::now() < end, "request {number} is still open at the provider");
            std::thread::sleep(Duration::from_millis(10));
        }
    };
    t.ready().keys("iAsk here").keys_until("\x1bxai-chat\r", b"chat-head-marker");
    t.keys_until("\x1bxai-chat-abort\r", b"The answer was stopped");
    closed(1);
    t.keys_until("\x18\x13", b"Wrote cancel.txt");
    assert_eq!(read(&file), "Ask here\n\nchat-head-marker\n", "the part that came stays");

    t.keys("Again").keys_until("\x1bxai-chat\r", b"chat-head-marker");
    provider.wait_for_requests(&mut t, 2);
    t.esc().keys(":qa!\r");
    assert_eq!(t.exit(), 0);
    closed(2);
}

#[test]
fn standalone_ai_two_buffers_wait_for_answers_at_once() {
    let provider = Provider::start("standalone-ai-two", true);
    let mut t = provider.editor(&["-nw", "one.txt"]);
    // Two lines, so that the answers stand in different rows and the change of buffer draws the first one.
    t.ready().keys("iFirst\rfile").keys_until("\x1bxai-chat\r", b"chat-head-marker");
    t.esc().keys_until(":e two.txt\r", b"two.txt");
    t.keys("iSecond").keys_until("\x1bxai-chat\r", b"chat-head-marker");
    let requests = provider.requests();
    assert_eq!(requests.len(), 2, "the second request does not wait for the first");
    assert_eq!(chat_turns(&requests[1]), json!([{ "role": "user", "content": "Second" }]));
    let release = t.out.len();
    std::fs::write(provider.home.join("chat-continue"), "").unwrap();
    t.wait_for(release, b"chat-tail-marker");
    t.keys_until("\x18\x13", b"Wrote two.txt");
    t.esc().keys_until(":e one.txt\r", b"chat-tail-marker");
    t.keys_until("\x18\x13", b"Wrote one.txt");
    for (name, asked) in [("one.txt", "First\nfile"), ("two.txt", "Second")] {
        assert_eq!(read(provider.home.join(name)), format!("{asked}\n\nchat-head-marker chat-tail-marker\n"));
    }
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

#[test]
fn standalone_ai_error_says_why_and_leaves_the_text() {
    let provider = Provider::start("standalone-ai-error", false);
    let file = provider.home.join("error.txt");
    let mut t = provider.editor(&["-nw", "error.txt"]);
    t.ready().keys("iFail here").keys_until("\x1bxai-chat\r", b"(HTTP 503)");
    t.keys_until("\x18\x13", b"Wrote error.txt");
    assert_eq!(read(&file), "Fail here\n");
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

#[test]
fn standalone_ai_sign_in_from_empty_scratch() {
    use std::os::unix::fs::PermissionsExt;
    let home = workdir("standalone-ai-login");
    let opener = home.join("xdg-open");
    std::fs::write(&opener, r#"#!/bin/sh
case "$1" in
  https://auth.openai.com/oauth/authorize\?*) : > "$HOME/browser" ;;
esac
"#).unwrap();
    std::fs::set_permissions(&opener, std::fs::Permissions::from_mode(0o755)).unwrap();
    let mut t = Pty::spawn(&home, &["-nw"], &[("PATH", home.to_str().unwrap())]);
    t.ready().keys_until(":b *scratch*\r", b"*scratch*");
    t.keys("iKeep my draft").keys_until("\x03i", b"ai-login");
    t.keys_until("\x1bxai-login\r", b"Sign in to:");
    t.keys_until("\r", b"Finish sign-in");
    t.wait_until("browser handed a Pi authorization URL", |_| home.join("browser").exists().then_some(()));
    t.keys_until("\x1bxai-chat-abort\r", b"Sign-in cancelled");
    assert!(!home.join(".pi/agent/auth.json").exists());
    t.esc().keys_until(" gl", b"no account yet: i signs in");
    t.keys_until("i", b"Sign in to:");
    t.keys_until("\x07", b"Quit");
    t.esc().keys(":qa!\r");
    assert_eq!(t.exit(), 0);
}

/// Through an HTTPS proxy, as the program that talks to Pi would reach ChatGPT from behind one.
#[test]
fn standalone_ai_renews_a_token_that_has_run_out() {
    let provider = Provider::start_with("standalone-ai-account", &["--account"]);
    provider.init("(set! ai-chat-backend \"ChatGPT\")\n");
    let certificate = provider.home.join("account.pem");
    let mut t = Pty::spawn(&provider.home, &["-nw"], &[("HTTPS_PROXY", provider.origin.trim()), ("NODE_USE_ENV_PROXY", "1"),
        ("NODE_EXTRA_CA_CERTS", certificate.to_str().unwrap())]);
    t.ready().keys("iAsk here").keys_until("\x03i", b"account-answer-marker");
    answered(&mut t);
    let account: Value = serde_json::from_str(&read(provider.home.join(".pi/agent/auth.json"))).unwrap();
    assert_eq!(account["openai-codex"]["refresh"], "new-refresh");
    let bearer = format!("Bearer {}", account["openai-codex"]["access"].as_str().unwrap());
    let asked = json!({ "path": "/backend-api/codex/responses", "authorization": bearer });
    assert_eq!(provider.requests(), [json!({ "path": "/oauth/token", "renewed": "old-refresh" }), asked.clone()]);
    t.esc().keys("GoAgain\x03i");
    assert_eq!(provider.wait_for_requests(&mut t, 3)[2..], [asked], "the new token serves the next turn too");
    t.esc().keys(":qa!\r");
    assert_eq!(t.exit(), 0);
}

#[test]
fn standalone_ai_uses_a_key_from_the_environment() {
    let home = workdir("standalone-ai-env");
    let mut t = Pty::spawn(&home, &["-nw"], &[("DEEPSEEK_API_KEY", "synthetic")]);
    t.ready();
    // Pi is asked in the background, so the start does not wait for it.
    for _ in 0..50 {
        t.keys("\x1b:(message \"now %s\" ai-chat-backend)\r").pump(200);
        if contains(&t.out, b"now DeepSeek") { break; }
    }
    t.wait_for(0, b"now DeepSeek");
    assert!(!home.join(".pi").exists());
    t.esc().keys(":qa!\r");
    assert_eq!(t.exit(), 0);
}

#[test]
fn standalone_ai_scratch_needs_no_note_or_project() {
    let provider = Provider::start("standalone-ai-scratch", false);
    let mut t = provider.editor(&["-nw"]);
    t.ready().keys("iAsk here").keys_until("\x1bxai-chat\r", b"chat-tail-marker");
    let requests = provider.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(chat_turns(&requests[0]), json!([{ "role": "user", "content": "Ask here" }]));
    answered(&mut t);
    t.esc().keys("GoAgain").keys_until("\x03i", b"second-answer-marker");
    let requests = provider.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(chat_turns(&requests[1]), json!([{ "role": "user", "content": "Ask here" },
        { "role": "assistant", "content": "chat-head-marker chat-tail-marker" }, { "role": "user", "content": "Again" }]));
    assert!(!provider.home.join("pi/chat.md").exists());
    t.keys_until("\x18\x03", b"discard unsaved changes");
    t.keys("y");
    assert_eq!(t.exit(), 0);
}

#[test]
fn standalone_ai_microagent_sends_the_page_that_is_typed() {
    let provider = Provider::start("standalone-ai-session", false);
    let mut t = provider.editor(&["-nw"]);
    let file = provider.home.join("talk.md");
    t.ready().keys_until(" ga", b"*Microagent*");
    t.wait_for(0, b"openai / fixture-chat");
    t.wait_for(0, b"Ready");
    t.keys("## Context\rMara\rAsk here").keys_until("\x03i", b"chat-tail-marker");
    let requests = provider.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(chat_turns(&requests[0]), json!([{ "role": "user", "content": "## Context\nMara\nAsk here" }]));
    answered(&mut t);
    // Point is on an empty line below the answer.
    t.keys("Again").keys_until("\x03i", b"second-answer-marker");
    let turns = json!([{ "role": "user", "content": "## Context\nMara\nAsk here" },
        { "role": "assistant", "content": "chat-head-marker chat-tail-marker" }, { "role": "user", "content": "Again" }]);
    assert_eq!(chat_turns(&provider.requests()[1]), turns);
    answered(&mut t);
    t.esc().keys_until(":w talk.md\r", b"Wrote talk.md");
    t.keys(":qa!\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(&file), "<!-- ai:user -->\n## Context\nMara\nAsk here\n<!-- ai:end -->\n<!-- ai:assistant -->\nchat-head-marker chat-tail-marker\n<!-- ai:end -->\n<!-- ai:user -->\nAgain\n<!-- ai:end -->\n<!-- ai:assistant -->\nchat-head-marker second-answer-marker\n<!-- ai:end -->\n\n");

    // The file is the conversation, in another Edwin too.
    let mut t = provider.editor(&["-nw", "talk.md"]);
    t.ready().keys_until("\x1bxmicroagent-mode\r", b"openai / fixture-chat");
    t.keys("GoOnce more").keys_until("\x03i", b"second-answer-marker");
    let requests = provider.requests();
    assert_eq!(requests.len(), 3);
    assert_eq!(chat_turns(&requests[2]).as_array().unwrap().len(), 5);
    assert_eq!(chat_turns(&requests[2])[4], json!({ "role": "user", "content": "Once more" }));
    t.esc().keys(":qa!\r");
    assert_eq!(t.exit(), 0);
}

/// A preset of init.scm, a no in an ordinary buffer and a yes on the page, which keeps the call for the next start.
#[test]
fn standalone_ai_chat_asks_before_a_tool_runs() {
    let provider = Provider::start("standalone-ai-chat-tool", false);
    provider.init("(ai-chat-make-preset 'editing :tools '(edit_buffer) :tool-buffers '(\"tool.txt\"))\n");
    let mut t = provider.editor(&["-nw", "tool.txt"]);
    let result = |number: usize| {
        let requests = provider.requests();
        assert_eq!(requests.len(), number);
        let body = &requests[number - 1]["body"];
        assert_eq!(body["tools"][0]["function"]["name"], "edit_buffer");
        body["messages"].as_array().unwrap().last().unwrap()["content"].as_str().unwrap().to_string()
    };
    t.ready().keys_until(" gl", b"s sends, q closes");
    t.keys_until("p", b"Preset: ");
    t.keys_until("editing\r", b"s sends, q closes");
    t.keys("qA, change it").keys_until("\x03i", b"C-c a, then y");
    t.keys_until("\x1bxai-review\r", b"Run this tool?");
    t.keys_until("no\r", b"Tool round completed.");
    assert!(result(2).contains("declined"), "{}", result(2));
    answered(&mut t);

    t.esc().keys_until(" ga", b"*Microagent*");
    t.wait_for(0, b"Preset: editing");
    t.keys("Change the word").keys_until("\x03i", b"C-c a, then y");
    let review = t.out.len();
    t.keys_until("\x1bxai-review\r", b"Run this tool?");
    t.wait_for(review, b"- before-fixture");
    t.wait_for(review, b"+ after-fixture");
    t.keys_until("yes\r", b"Tool round completed.");
    assert!(result(4).contains("Replaced 14 characters with 13"), "{}", result(4));
    answered(&mut t);
    t.esc().keys_until(":w page.md\r", b"Wrote page.md");
    t.keys_until(":b tool.txt\r", b"after-fixture, change it");
    t.keys(":qa!\r");
    assert_eq!(t.exit(), 0);

    let mut t = provider.editor(&["-nw", "page.md"]);
    t.ready().keys_until("\x1bxmicroagent-mode\r", b"openai / fixture-chat");
    t.keys("GoThanks").keys_until("\x03i", b"second-answer-marker");
    let turns = chat_turns(&provider.requests()[4]);
    let roles: Vec<_> = turns.as_array().unwrap().iter().map(|turn| turn["role"].as_str().unwrap()).collect();
    assert_eq!(roles, ["user", "assistant", "tool", "assistant", "user"]);
    assert_eq!(turns[1]["tool_calls"][0]["function"]["name"], "edit_buffer");
    t.esc().keys(":qa!\r");
    assert_eq!(t.exit(), 0);
}

#[test]
fn standalone_ai_marked_turns_are_all_that_is_sent() {
    let provider = Provider::start("standalone-ai-microagent", false);
    let file = provider.home.join("chapter.md");
    let text = "Private chapter\n\n<!-- ai:user -->\nTry a metaphor\n<!-- ai:end -->\n";
    std::fs::write(&file, text).unwrap();
    let mut t = provider.editor(&["-nw", "chapter.md"]);
    t.ready().keys("G").keys_until("\x1bxai-chat\r", b"chat-tail-marker");
    let requests = provider.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(chat_turns(&requests[0]), json!([{ "role": "user", "content": "Try a metaphor" }]));
    assert_eq!(read(&file), text);
    t.keys_until("\x18\x13", b"Wrote chapter.md");
    assert!(read(&file).contains("<!-- ai:assistant -->\nchat-head-marker chat-tail-marker\n<!-- ai:end -->"));
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

#[test]
fn standalone_ai_rewrite_replaces_the_selection_only_after_review() {
    let provider = Provider::start("standalone-ai-rewrite", false);
    let file = provider.home.join("rewrite.txt");
    let text = "keep this\nold wording\n";
    std::fs::write(&file, text).unwrap();
    let mut t = provider.editor(&["-nw", "rewrite.txt"]);
    t.ready();
    for (round, answer) in ["no", "yes"].into_iter().enumerate() {
        t.keys("ggjv$h").keys_until(" gr", b"Rewrite how:");
        t.keys_until("Much shorter\r", b"The new text is ready");
        let requests = provider.requests();
        assert_eq!(requests.len(), round + 1);
        let turns = chat_turns(&requests[round]);
        assert_eq!(turns[0], json!({ "role": "user", "content": "old wording" }));
        assert_eq!(turns[2], json!({ "role": "user", "content": "Much shorter" }));
        let review = t.out.len();
        t.esc().keys_until("\x1bxai-review\r", b"Make this change?");
        t.wait_for(review, b"- old wording");
        t.wait_for(review, b"+ chat-head-marker");
        t.keys(&format!("{answer}\r"));
        if answer == "no" {
            t.keys_until("\x18\x13", b"No changes need to be saved");
            assert_eq!(read(&file), text);
        } else {
            t.keys_until("\x18\x13", b"Wrote rewrite.txt");
            assert_eq!(read(&file), "keep this\nchat-head-marker second-answer-marker\n");
        }
    }
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

#[test]
fn standalone_ai_answer_in_code_is_one_undo_step_and_point_stays() {
    let provider = Provider::start("standalone-ai-code", true);
    let file = provider.home.join("code.scm");
    let text = "(define x 1)\n(define y 2)\n";
    std::fs::write(&file, text).unwrap();
    let mut t = provider.editor(&["-nw", "code.scm"]);
    t.ready().keys("$").keys_until("\x1bxai-chat\r", b"chat-head-marker");
    let requests = provider.requests();
    assert_eq!(chat_turns(&requests[0]), json!([{ "role": "user", "content": "(define x 1)" }]));
    let release = t.out.len();
    std::fs::write(provider.home.join("chat-continue"), "").unwrap();
    t.wait_for(release, b"chat-tail-marker");
    t.keys("u").keys_until("\x18\x13", b"No changes need to be saved");
    t.keys("\x12iZ").keys_until("\x18\x13", b"Wrote code.scm");
    assert_eq!(read(&file), "(define x 1Z)\n\nchat-head-marker chat-tail-marker\n(define y 2)\n");
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

/// The menu by its keys in an 80x24 terminal: a model, a value for one request and one for all, a line of init.scm, C-g in a
/// question, Send, and the same menu on the Microagent page.
#[test]
fn standalone_ai_menu_shows_and_changes_what_is_sent() {
    let provider = Provider::start("standalone-ai-menu", false);
    provider.init(&r#"
(ai-make-backend "Mine" 'openai-chat :url "@origin@" :key (credential "fake-model-key") :models '("fixture-chat" "fixture-large"))
(set! ai-chat-screen (append ai-chat-screen '((menu "Send" "z" "My line" #f (lambda () "My line was pressed")))))
"#.replace("@origin@", provider.origin.trim()));
    let mut t = provider.editor(&["-nw"]);
    let sent = |number: usize| {
        let requests = provider.requests();
        assert_eq!(requests.len(), number);
        let body = &requests[number - 1]["body"];
        (body["model"].clone(), body["temperature"].clone(), body["messages"].as_array().unwrap().last().unwrap()["content"].clone())
    };
    t.ready().keys("iAsk here").esc().keys_until(" gl", b"s sends, q closes");
    for words in ["Stop the answer", "My line", "Sign in to a provider", "Where a change counts", "everywhere"] {
        t.wait_for(0, words.as_bytes());
    }
    t.keys_until("z", b"My line was pressed");
    t.keys_until("m", b"Mine / fixture-large");
    t.keys_until("Mine / fixture-large\r", b"s sends, q closes");
    t.keys_until("t", b"Temperature, from 0 to 2");
    t.keys_until("0.5\r", b"s sends, q closes");
    t.keys_until("=", b"this request");
    t.keys_until("t", b"Temperature, from 0 to 2");
    t.keys_until("\x07", b"s sends, q closes");
    t.keys_until("t", b"Temperature, from 0 to 2");
    t.keys_until("0.25\r", b"(this request)");
    t.keys_until("s", b"chat-tail-marker");
    assert_eq!(sent(1), (json!("fixture-large"), json!(0.25), json!("Ask here")));

    t.esc().keys_until(" ga", b"*Microagent*");
    t.keys("Page").esc().keys_until(" gl", b"s sends, q closes");
    t.keys_until("s", b"chat-tail-marker");
    assert_eq!(sent(2), (json!("fixture-large"), json!(0.5), json!("Page")));
    answered(&mut t);
    t.esc().keys_until("\x03a", b"s sends, q closes");
    t.keys("q:qa!\r");
    assert_eq!(t.exit(), 0);
}

/// The same menu in a terminal attached to edwind, which asks the model there.
#[test]
fn attached_ai_menu_shows_and_changes_what_is_sent() {
    if !have_node() {
        return;
    }
    let provider = Provider::start_with("attached-ai-menu", &["--no-key"]);
    let up = EdwindUp::start_with_init(Some(&r#"
(ai-make-backend "Mine" 'openai-chat :url "@origin@" :models '("fixture-chat" "fixture-large"))
(set! ai-chat-backend "Mine")
"#.replace("@origin@", provider.origin.trim())));
    let d = workdir("attached-ai-menu-client");
    let mut t = Pty::spawn_program(&d, &client(&d), &["--socket", &up.socket, "-nw", "ask.txt"], &[]);
    t.ready().keys("iAsk here").esc().keys_until(" gl", b"s sends, q closes");
    t.wait_for(0, b"Mine / fixture-chat");
    t.keys_until("q\x03a", b"s sends, q closes");
    t.keys_until("t", b"Temperature, from 0 to 2");
    t.keys_until("0.5\r", b"s sends, q closes");
    t.keys_until("s", b"chat-tail-marker");
    let requests = provider.requests();
    assert_eq!((requests.len(), &requests[0]["body"]["temperature"]), (1, &json!(0.5)));
    t.keys(":q!\r");
    assert_eq!(t.exit(), 0);
    up.finish();
}

/// A conversation in a terminal attached to edwind: it comes in parts, stops half way, goes on, and stands in the file.
#[test]
fn attached_ai_conversation_from_the_first_key_to_the_saved_page() {
    if !have_node() {
        return;
    }
    let provider = Provider::start_with("attached-ai-conversation", &["--no-key", "--gate-chat"]);
    let up = EdwindUp::start_with_init(Some(&r#"
(set! ai-chat-backend (ai-make-backend "Mine" 'openai-chat :url "@" :models '("fixture-chat")))
(define-command (fixture-state) (message "state ~a" (ai-chat-state)))
"#.replace("@", provider.origin.trim())));
    let d = workdir("attached-ai-conversation-client");
    let mut t = Pty::spawn_program(&d, &client(&d), &["--socket", &up.socket, "-nw", "ask.txt"], &[]);
    t.ready().keys("iAsk here").keys_until("\x03i", b"chat-head-marker");
    t.esc().keys_until(" gk", b"The answer was stopped");
    assert!(!contains(&t.out, b"chat-tail-marker"));
    t.wait_until("the end of the request at the provider", |_| provider.home.join("chat-closed-1").exists().then_some(()));

    t.keys_until(" ga", b"*Microagent*");
    std::fs::write(provider.home.join("chat-continue"), "").unwrap();
    t.keys("Ask the page").keys_until("\x03i", b"chat-tail-marker");
    answered(&mut t);
    t.keys("Again").keys_until("\x03i", b"second-answer-marker");
    answered(&mut t);
    let requests = provider.requests();
    assert_eq!(requests.len(), 3);
    assert_eq!(chat_turns(&requests[2]), json!([{ "role": "user", "content": "Ask the page" },
        { "role": "assistant", "content": "chat-head-marker chat-tail-marker" }, { "role": "user", "content": "Again" }]));
    let page = d.join("page.md");
    t.esc().keys_until(&format!(":w {}\r", page.display()), b"Wrote ");
    assert!(read(&page).ends_with("<!-- ai:assistant -->\nchat-head-marker second-answer-marker\n<!-- ai:end -->\n\n"));
    t.keys(":qa!\r");
    assert_eq!(t.exit(), 0);
    up.finish();
}

/// Everything about a request is said in init.scm: settings, presets, hooks and a command of one's own.
#[test]
fn standalone_ai_init_file_says_how_to_ask() {
    let provider = Provider::start("standalone-ai-settings", false);
    provider.init(r#"
(set! ai-chat-system "Be brief.")
(set! ai-chat-temperature 0.5)
(ai-chat-make-preset 'base :system "Base." :max-tokens 50)
(ai-chat-make-preset 'story :parents 'base :system '(:append " Story.") :temperature 1)
(add-hook! 'ai-chat-prompt-transform-functions
  (lambda (messages settings)
    (map (lambda (m) (ai-chat-message (assq-ref m 'role) (regexp-replace (regexp "Mara") (assq-ref m 'text) "NAME"))) messages)))
(add-hook! 'ai-chat-response-filter-functions 'string-upcase)
(define-command (fixture-local) (setq-local ai-chat-temperature 0.25))
(define-command (fixture-story) (ai-chat-apply-preset 'story 'buffer))
(define-command (fixture-narrow) (narrow-to-region 9 21) (goto-char 21))
(define-command (fixture-own)
  (ai-chat-request "Own request" :temperature 0
    :callback (lambda (answer info) (when (string? answer) (message "Own answer: ~a, ~a" answer (assq-ref info 'status)))))
  #f)
"#);
    let file = provider.home.join("asked.txt");
    std::fs::write(&file, "Private\nAsk for Mara\nPrivate too\n").unwrap();
    let mut t = provider.editor(&["-nw", "asked.txt"]);
    let sent = |number: usize| {
        let requests = provider.requests();
        assert_eq!(requests.len(), number);
        let body = &requests[number - 1]["body"];
        (body["messages"].clone(), body["temperature"].clone(), body["max_tokens"].clone())
    };
    t.ready().keys("\x1bxfixture-local\r").keys("\x1bxfixture-narrow\r");
    t.keys_until("\x1bxai-chat\r", b"CHAT-TAIL-MARKER");
    assert_eq!(sent(1), (json!([{ "role": "system", "content": "Be brief." }, { "role": "user", "content": "Ask for NAME" }]), json!(0.25), Value::Null));
    t.keys("\x1bxwiden\r").keys_until("\x18\x13", b"Wrote asked.txt");
    assert_eq!(read(&file), "Private\nAsk for Mara\n\nCHAT-HEAD-MARKER CHAT-TAIL-MARKER\nPrivate too\n");

    t.keys_until("\x1bxfixture-own\r", b"Own answer: chat-head-marker chat-tail-marker, done");
    assert_eq!(sent(2), (json!([{ "role": "system", "content": "Be brief." }, { "role": "user", "content": "Own request" }]), json!(0), Value::Null));

    t.keys_until(":e other.txt\r", b"other.txt");
    let other = t.out.len();
    t.keys("iAsk").keys("\x1bxfixture-story\r").keys("\x1bxai-chat\r");
    t.wait_for(other, b"CHAT-TAIL-MARKER");
    assert_eq!(sent(3), (json!([{ "role": "system", "content": "Base. Story." }, { "role": "user", "content": "Ask" }]), json!(1), json!(50)));
    t.esc().keys(":qa!\r");
    assert_eq!(t.exit(), 0);
}

/// Every piece of init.scm in the guide at once. test/ai-guide.test.mts tries each of them in a frame of edwind.
#[test]
fn standalone_ai_takes_every_piece_of_the_guide() {
    let provider = Provider::start_with("standalone-ai-guide", &["--no-key"]);
    let guide = read(concat!(env!("CARGO_MANIFEST_DIR"), "/../docs/ai-chat.md"));
    let pieces: Vec<_> = guide.split("```scheme\n").skip(1).map(|rest| rest.split("```").next().unwrap()).collect();
    assert_eq!(pieces.len(), guide.matches("\n### ").count());
    provider.init(&pieces.concat().replace("http://127.0.0.1:8080", provider.origin.trim()));
    let mut t = provider.editor(&["-nw", "story.txt"]);
    t.ready().keys("iAsk here").keys_until("\x03i", b"chat-tail-marker");
    let body = |number: usize| provider.requests()[number - 1]["body"].clone();
    assert_eq!(body(1)["model"], "small");
    assert_eq!(body(1)["tools"][0]["function"]["name"], "count_words");
    assert!(body(1)["messages"][0]["content"].as_str().unwrap().starts_with("You write with me."));
    t.keys_until("\x03w", b"Word: ");
    t.keys_until("gloaming\r", b"chat-tail-marker");
    assert_eq!(body(2)["messages"], json!([{ "role": "system", "content": "Explain the word in one short sentence." },
        { "role": "user", "content": "gloaming" }]));
    t.esc().keys_until(" gl", b"Rewrite the selection");
    t.keys_until("q ga", b"0 characters");
    t.esc().keys(":qa!\r");
    assert_eq!(t.exit(), 0);
}

/// A model of one buffer beside the global one, an edited answer, a save that trims the text, a second start that knows
/// the answers again, a selection, a topic, and the lists of models and tools.
#[test]
fn standalone_ai_answers_of_a_file_are_answers_after_the_next_start() {
    let provider = Provider::start("standalone-ai-kept", false);
    provider.init(&r#"
(set! ai-chat-backend (ai-make-backend "Mine" 'openai-chat :url "@origin@" :key (credential "fake-model-key")
  :models '("fixture-chat" "fixture-large")))
(set! ai-chat-save-state #t)
(define-command (fixture-large) (setq-local ai-chat-model "fixture-large"))
(define-command (fixture-state) (message "state ~a" (ai-chat-state)))
(define-command (fixture-edit) (goto-char (point-min)) (search-forward "chat-head") (insert "-edited"))
(define-command (fixture-more) (goto-char (point-min)) (search-forward "tail-marker") (insert "\n\nMore"))
(define-command (fixture-topic) (ai-chat-set-topic) (goto-char (point-max)))
(define-command (fixture-lists)
  (let ((models (assq-ref (car (ai-models)) 'models)) (names (map (lambda (tool) (assq-ref tool 'name)) (ai-tools))))
    (message "Lists: ~s ~a" models (if (memq 'list_buffers names) "tools" names))))
(set-command-cooperative! 'fixture-lists)
"#.replace("@origin@", provider.origin.trim()));
    std::fs::write(provider.home.join(".editorconfig"), "root = true\n[*]\ntrim_trailing_whitespace = true\n").unwrap();
    let file = provider.home.join("kept.md");
    std::fs::write(&file, "Ask   \nmore").unwrap();
    std::fs::write(provider.home.join("topic.md"), "# One\n\nPrivate\n\n# Two\n\nAbout two").unwrap();
    let sent = |number: usize| {
        let requests = provider.requests();
        assert_eq!(requests.len(), number);
        let mut turns = requests[number - 1]["body"]["messages"].as_array().unwrap().clone();
        assert_eq!(turns.remove(0)["role"], "system");
        (requests[number - 1]["body"]["model"].clone(), Value::from(turns))
    };

    let mut t = provider.editor(&["-nw", "kept.md"]);
    t.ready().keys("\x1bxfixture-large\r").keys("G$").keys_until("\x1bxai-chat\r", b"chat-tail-marker");
    assert_eq!(sent(1), (json!("fixture-large"), json!([{ "role": "user", "content": "Ask   \nmore" }])));
    answered(&mut t);
    t.keys("\x1bxfixture-edit\r").keys_until("\x18\x13", b"Wrote kept.md");
    let answer = "chat-head-edited-marker chat-tail-marker";
    assert_eq!(read(&file), format!("Ask\nmore\n\n{answer}\n<!-- ai:state answers=\"11-51\" model=\"fixture-large\" -->\n"));
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);

    let mut t = provider.editor(&["-nw", "kept.md"]);
    t.ready().keys("\x1bxfixture-more\r").keys_until("\x1bxai-chat\r", b"second-answer-marker");
    assert_eq!(sent(2), (json!("fixture-large"), json!([{ "role": "user", "content": "Ask\nmore" },
        { "role": "assistant", "content": answer }, { "role": "user", "content": "More" }])));
    answered(&mut t);
    t.esc().keys("ggviw").keys(" gj");
    provider.wait_for_requests(&mut t, 3);
    assert_eq!(sent(3), (json!("fixture-large"), json!([{ "role": "user", "content": "Ask" }])));

    t.keys_until(":e topic.md\r", b"About two");
    t.keys("G").keys("\x1bxfixture-topic\r").keys("\x1bxai-chat\r");
    provider.wait_for_requests(&mut t, 4);
    let (model, turns) = sent(4);
    assert_eq!(model, "fixture-chat", "the model of kept.md is its own");
    let text = turns.to_string();
    assert!(text.contains("About two") && !text.contains("Private"), "only the topic is sent: {text}");
    t.keys_until("\x1bxfixture-lists\r", b"Lists: (\"fixture-chat\" \"fixture-large\") tools");
    t.esc().keys(":qa!\r");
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
    provider.init(r#"
(define-command (tool-fixture text)
  (interactive "sTool fixture: ")
  (fixture-send text '(list_buffers read_buffer edit_buffer insert_text)
                (list (list 'resources (buffer-name))))
  #f)
"#);
    let file = provider.home.join("tool.txt");
    let mut t = provider.editor(&["-nw", "tool.txt"]);
    t.ready();
    let reviews = [
        ("Deny this fixture edit", false),
        ("Approve this fixture edit", true),
    ];
    for (round, (prompt, approve)) in reviews.into_iter().enumerate() {
        t.keys_until("\x1bxtool-fixture\r", b"Tool fixture:");
        t.keys_until(&format!("{prompt}\r"), b"C-c a, then y");
        let review = t.out.len();
        t.keys_until("\x1bxai-review\r", b"Run this tool?");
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

        t.keys_until(if approve { "yes\r" } else { "no\r" }, b"Events start usage tool-call tool-result text usage stop: done");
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
            assert!(result.contains("The person declined this call"), "unexpected tool result: {result}");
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

/// The same init.scm as in test/ai-init.test.mts: a backend, a tool and a hook, with nothing about where they live.
#[test]
fn standalone_ai_init_file_makes_a_backend_a_tool_and_a_hook() {
    let provider = Provider::start("standalone-ai-init", false);
    provider.init(&r#"
(set! ai-chat-backend (ai-make-backend "Mine" 'openai-chat :url "@origin@" :key (credential "fake-model-key") :models '("fixture-chat")))
(define fixture-log '())
(define (fixture-log! text) (set! fixture-log (append fixture-log (list text))))
(ai-make-tool 'edit_buffer :description "Fixture" :args '((name . string) (old . string) (new . string)) :tier 'read
  :run (lambda (name old new) (fixture-log! "tool") "done"))
(define (fixture-hook . _) (fixture-log! "hook") #f)
(add-hook! 'ai-chat-pre-tool-call-functions 'fixture-hook)
(define-command (fixture-ask)
  (ai-send '(((role . user) (text . "Run the fixture tool"))) '() '(edit_buffer)
    (lambda (event)
      (case (assq-ref event 'kind)
        ((start) (fixture-log! (assq-ref event 'backend)))
        ((stop) (message "Log: ~a" (string-join fixture-log " "))))))
  #f)
"#.replace("@origin@", &provider.origin.trim()));
    let mut t = provider.editor(&["-nw"]);
    t.ready();
    t.keys_until("\x1bxfixture-ask\r", b"Log: Mine hook tool");
    provider.wait_for_requests(&mut t, 2);
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

/// The mark brain reads: a program an AI tool starts has it, one a command of the person starts has not.
#[test]
fn standalone_ai_tools_start_programs_as_an_agent() {
    let provider = Provider::start("standalone-ai-agent-mark", false);
    provider.init(r#"
(define (fixture-mark)
  (vector-ref (local-process-run '("sh" "-c" "printf 'mark=%s;' \"$BRAIN_AGENT\"")) 2))
(define-command (fixture-by-hand) (:where 'server)
  (message (string-append "By hand " (fixture-mark))) #f)
(ai-make-tool 'edit_buffer :description "Fixture" :args '((name . string) (old . string) (new . string)) :tier 'read
  :run (lambda (name old new) (message (string-append "By agent " (fixture-mark))) "done"))
(define-command (fixture-by-agent)
  (fixture-send "Run the fixture tool" '(edit_buffer) '())
  #f)
"#);
    let mut t = provider.editor(&["-nw"]);
    t.ready();
    t.keys_until("\x1bxfixture-by-agent\r", b"By agent mark=1;");
    t.wait_for(0, b"tool-result text usage stop: done");
    provider.wait_for_requests(&mut t, 2);
    t.keys_until("\x1bxfixture-by-hand\r", b"By hand mark=;");
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}

fn review_brain(t: &mut Pty, provider: &Provider, prompt: &str) {
    t.keys_until("\x1bxmemory-fixture\r", b"Brain fixture:");
    t.keys_until(&format!("{prompt}\r"), b"C-c a, then y");
    let from = t.out.len();
    t.keys_until("\x1bxai-review\r", b"Run this tool?");
    t.wait_for(from, b"Separate second-brain recipient:");
    t.wait_for(from, provider.origin.trim().as_bytes());
    t.wait_for(from, b"fixture-actor-original");
}

fn brain_tool_result(t: &mut Pty, provider: &Provider, round: usize, tool: &str, approve: bool) -> String {
    let requests = provider.requests();
    assert_eq!(requests.len(), 2 * round + 1, "model continued before Brain approval");
    let tools = chat_request(requests.last().unwrap())["tools"].as_array().unwrap();
    assert_eq!(tools.iter().map(|tool| tool["function"]["name"].as_str().unwrap()).collect::<Vec<_>>(),
        ["second-brain-search", "second-brain-add"]);
    t.keys(if approve { "yes\r" } else { "no\r" });
    let requests = provider.wait_for_requests(t, 2 * round + 2);
    let messages = chat_request(requests.last().unwrap())["messages"].as_array().unwrap();
    let call = &messages[messages.len() - 2]["tool_calls"][0];
    let result = messages.last().unwrap();
    assert_eq!(call["function"]["name"], tool);
    assert_eq!(result["role"], "tool");
    assert_eq!(result["tool_call_id"], call["id"]);
    let serialized = serde_json::to_string(messages).unwrap();
    for hidden in ["fixture-actor-original", "fixture-private", "synthetic-brain-fixture", "unsent-"] {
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
    assert!(brain_tool_result(&mut t, &provider, 0, "second-brain-search", false).contains("The person declined this call"));
    assert_eq!(provider.brain_requests().len(), 1);

    review_brain(&mut t, &provider, "Search reviewed Brain");
    assert_eq!(provider.brain_requests().len(), 2);
    assert_eq!(brain_tool_result(&mut t, &provider, 1, "second-brain-search", true),
        format!("Brain fixture title\n{}\nThird\nFourth\nFifth", "x".repeat(200)));
    let requests = provider.brain_requests();
    assert_eq!(requests.len(), 4);
    assert_eq!(requests[2]["path"], "/v1/whoami");
    assert_eq!(requests[3]["path"], "/v1/find");
    assert_eq!(requests[3]["query"], json!({ "words": ["--literal fixture search"], "limit": ["5"] }));

    review_brain(&mut t, &provider, "Change reviewed identity");
    assert_eq!(provider.brain_requests().len(), 5);
    let actor = provider.home.join("brain-actor");
    std::fs::write(&actor, "fixture-actor-replacement\n").unwrap();
    assert!(brain_tool_result(&mut t, &provider, 2, "second-brain-search", true).contains("The approved second-brain identity changed"));
    assert_eq!(provider.brain_requests().len(), 6);
    assert_eq!(provider.brain_requests()[5]["path"], "/v1/whoami");
    std::fs::write(actor, "fixture-actor-original\n").unwrap();

    review_brain(&mut t, &provider, "Change reviewed credential");
    assert_eq!(provider.brain_requests().len(), 7);
    let key = provider.home.join("credentials/brain-key");
    std::fs::write(&key, "synthetic-key-replacement\n").unwrap();
    assert!(brain_tool_result(&mut t, &provider, 3, "second-brain-search", true).contains("The approved second-brain recipient or configuration changed"));
    assert_eq!(provider.brain_requests().len(), 7);
    std::fs::write(key, "synthetic-brain-fixture\n").unwrap();

    review_brain(&mut t, &provider, "Store in reviewed Brain");
    assert_eq!(provider.brain_requests().len(), 8);
    assert_eq!(brain_tool_result(&mut t, &provider, 4, "second-brain-add", true), "Memory note created.");
    let requests = provider.brain_requests();
    assert_eq!(requests.len(), 10);
    assert_eq!(requests[8]["path"], "/v1/whoami");
    assert_eq!(requests[9]["path"], "/v1/save");
    let saved = &requests[9]["body"];
    assert_eq!(saved["id"].as_str().unwrap().len(), 36, "a note has an ID of its own before it is sent");
    assert_eq!(saved["body"], json!({
        "title": "--force fixture note", "text": "first fixture line\nsecond $literal\n",
        "tags": ["note", "fixture-private"],
    }));

    review_brain(&mut t, &provider, "Redirect reviewed Brain");
    assert_eq!(provider.brain_requests().len(), 11);
    assert!(brain_tool_result(&mut t, &provider, 5, "second-brain-search", true).contains("second-brain did not complete the request"));
    let requests = provider.brain_requests();
    assert_eq!(requests.len(), 13, "the native transport must not follow Brain redirects");
    assert_eq!(requests[12]["query"], json!({ "words": ["redirect-fixture"], "limit": ["5"] }));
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
    t.keys_until("\x1bxmemory-fixture-cancel\r", b"Events start usage tool-call stop: cancelled");
    t.wait_until("cancelled Brain connection closes", |_| {
        provider.home.join("brain-cancelled").is_file().then_some(())
    });
    let requests = provider.brain_requests();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[0]["path"], "/v1/whoami");
    assert_eq!(requests[1]["path"], "/v1/whoami");
    assert_eq!(requests[2]["query"]["words"], json!(["wait-fixture"]));
    assert_eq!(provider.requests().len(), 1);
    t.keys("\x18\x03");
    assert_eq!(t.exit(), 0);
}
