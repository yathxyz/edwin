use super::{read, workdir, Pty};
use serde_json::{json, Value};
use std::fs;
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

const WAIT: Duration = Duration::from_secs(15);

fn listen() -> (TcpListener, String) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    (listener, origin)
}

fn request(listener: &TcpListener, path: &str, model: &str) -> TcpStream {
    let deadline = Instant::now() + WAIT;
    let mut socket = loop {
        match listener.accept() {
            Ok((socket, _)) => break socket,
            Err(e) if e.kind() == ErrorKind::WouldBlock && Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(5));
            }
            Err(e) => panic!("waiting for {path} ({model}): {e}"),
        }
    };
    socket.set_nonblocking(false).unwrap();
    socket.set_read_timeout(Some(WAIT)).unwrap();
    socket.set_write_timeout(Some(WAIT)).unwrap();
    let mut reader = BufReader::new(&mut socket);
    let mut head = String::new();
    while !head.ends_with("\r\n\r\n") {
        assert_ne!(reader.read_line(&mut head).unwrap(), 0);
    }
    assert_eq!(head.lines().next().unwrap(), format!("POST {path} HTTP/1.1"));
    let size = head.lines().filter_map(|line| line.split_once(':'))
        .find_map(|(name, value)| name.eq_ignore_ascii_case("content-length").then(|| value.trim().parse().unwrap()))
        .expect("model POST has a known content length");
    let mut bytes = vec![0; size];
    reader.read_exact(&mut bytes).unwrap();
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(body["model"], model);
    socket
}

fn sse_head(socket: &mut TcpStream) {
    socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n").unwrap();
}

fn sse(socket: &mut TcpStream, data: Value) {
    write!(socket, "data: {data}\n\n").unwrap();
}

fn text(socket: &mut TcpStream, text: &str) {
    sse(socket, json!({"choices": [{"index": 0, "delta": {"content": text}}]}));
}

fn stop(mut socket: TcpStream, input: u32, output: u32) {
    sse(&mut socket, json!({"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]}));
    sse(&mut socket, json!({"choices": [], "usage": {"prompt_tokens": input, "completion_tokens": output}}));
    socket.write_all(b"data: [DONE]\n\n").unwrap();
}

fn prepare(name: &str, origin: &str) -> (PathBuf, PathBuf) {
    let home = workdir(name).canonicalize().unwrap();
    let config = home.join("config/edwin");
    let state = home.join("model-state");
    fs::create_dir_all(&config).unwrap();
    fs::write(config.join("edit.json"), json!({
        "stateDir": state,
        "models": {"openai": {"baseUrl": origin}, "tiers": {"default": "fixture-ai"}}
    }).to_string()).unwrap();
    fs::write(config.join("init.scm"), format!(r#"
(set! edwin-start-screen #f)
(set! corfu-auto #f)
(set! gptel-backend "openai")
(gptel-make-openai "metered-gptel" :host "{origin}"
  :models '("fixture-gptel" "fixture-error") :tiers '((default . "fixture-gptel") (quick . "fixture-gptel")))
(set! ai-inline-controller
  (ai-inline (ai-register-backend!
    (ai-backend "metered-fill" 'llama-infill "{origin}/infill" "fixture-fill" #f '()))
    '() '()))
"#)).unwrap();
    fs::write(home.join("inline.txt"), "prefix\nsuffix\n").unwrap();
    (home, state.join("usage.jsonl"))
}

fn eval(t: &mut Pty, form: &str, result: &[u8]) {
    t.keys_until("\x1bxeval-in-frame\r", b"Eval in frame:");
    t.keys_until(&format!("{}\r", form.replace('\n', " ")), result);
}

fn rows(file: &Path) -> Vec<Value> {
    fs::read_to_string(file).unwrap_or_default().split_inclusive('\n')
        .filter_map(|line| line.strip_suffix('\n'))
        .map(|line| serde_json::from_str(line).unwrap()).collect()
}

#[test]
fn standalone_usage_persists_chat_gptel_and_infill_by_model_backend_and_caller() {
    let (listener, origin) = listen();
    let (home, ledger) = prepare("standalone-model-usage", &origin);
    let (release, stalled) = mpsc::channel::<()>();
    let provider = thread::spawn(move || {
        let mut fill = request(&listener, "/infill", "fixture-fill");
        sse_head(&mut fill);
        sse(&mut fill, json!({"content": " fixture-inline-meter", "stop": false}));
        sse(&mut fill, json!({"content": "", "stop": true, "stop_type": "eos"}));
        drop(fill);

        let mut gptel = request(&listener, "/v1/chat/completions", "fixture-gptel");
        sse_head(&mut gptel);
        text(&mut gptel, "fixture-gptel-meter");
        stop(gptel, 11, 5);

        let mut chat = request(&listener, "/v1/chat/completions", "fixture-ai");
        sse_head(&mut chat);
        text(&mut chat, "fixture-chat-head");
        stalled.recv_timeout(WAIT).unwrap();
        text(&mut chat, " fixture-chat-tail");
        stop(chat, 7, 3);

        let mut failed = request(&listener, "/v1/chat/completions", "fixture-error");
        failed.write_all(b"HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
    });

    let mut t = Pty::spawn(&home, &["-nw", "inline.txt"], &[]);
    t.ready().keys("A").keys_until("\x1bxai-inline-complete\r", b"fixture-inline-meter");
    t.wait_until("infill usage is persisted", |_| (rows(&ledger).len() == 1).then_some(()));
    eval(&mut t,
        r#"(if (equal? (assq-ref gptel-tiers 'default) "fixture-ai")
             (string-append "Configured " "tiers") (error "bad tier metadata"))"#, b"Configured tiers");
    eval(&mut t,
        r#"(let ((r (gptel-request "legacy-fixture-prompt" :backend "metered-gptel" :tier 'quick :caller 'legacy-usage)))
             (if (and (= (assq-ref r 'input-tokens) 11) (= (assq-ref r 'output-tokens) 5))
                 (string-append "GPTel " "metered") (error "missing GPTel tokens")))"#, b"GPTel metered");

    t.keys_until("\x1bxai-chat-new-log\r", b"AI chat topic:");
    t.keys("Usage fixture\r").keys_until("\x1bxai-chat-send\r", b"AI message:");
    let from = t.out.len();
    t.keys("unified-fixture-prompt\r");
    t.wait_for(from, b"fixture-chat-head");
    eval(&mut t,
        r#"(let ((rs (%model-requests)))
             (if (and (= (length rs) 1) (= (assq-ref (model-usage-summary) 'requests) 2)
                      (equal? (assq-ref (car rs) 'backend) "openai")
                      (equal? (assq-ref (car rs) 'model) "fixture-ai")
                      (equal? (assq-ref (car rs) 'tier) "default")
                      (equal? (assq-ref (car rs) 'caller) "ai")
                      (number? (assq-ref (car rs) 'startedAt)) (>= (assq-ref (car rs) 'runningMs) 0))
                 (string-append "Active " "chat inspected") (error "unexpected active requests")))"#, b"Active chat inspected");
    release.send(()).unwrap();
    t.wait_until("chat usage is persisted", |_| (rows(&ledger).len() == 3).then_some(()));
    eval(&mut t,
        r#"(if (null? (%model-requests)) (string-append "Completed " "chat removed") (error "retained request"))"#,
        b"Completed chat removed");
    eval(&mut t,
        r#"(guard (e ((eq? (error-kind e) 'http-error) (string-append "Upstream " "failure metered")))
             (gptel-request "failed-fixture-prompt" :backend "metered-gptel" :model "fixture-error"))"#, b"Upstream failure metered");
    assert_eq!(t.keys("\x18\x03").exit(), 0);
    provider.join().unwrap();

    let recorded = rows(&ledger);
    let expected = [
        ("fixture-fill", "metered-fill", "default", "ai-complete", 0, 0),
        ("fixture-gptel", "metered-gptel", "quick", "legacy-usage", 11, 5),
        ("fixture-ai", "openai", "default", "ai", 7, 3),
        ("fixture-error", "metered-gptel", "default", "gptel", 0, 0),
    ];
    assert_eq!(recorded.len(), expected.len());
    for (row, (model, backend, tier, caller, input, output)) in recorded.iter().zip(expected) {
        assert_eq!(row["model"], model);
        assert_eq!(row["backend"], backend);
        assert_eq!(row["tier"], tier);
        assert_eq!(row["caller"], caller);
        assert_eq!(row["inputTokens"], input);
        assert_eq!(row["outputTokens"], output);
        assert!(row["latencyMs"].is_u64());
    }
    assert_eq!(recorded[3]["error"], "upstream_error");
    assert!(!read(&ledger).contains("fixture-prompt"));
    assert!(!home.join("state/edwin/usage.jsonl").exists());

    let mut t = Pty::spawn(&home, &["-nw"], &[]);
    t.ready();
    eval(&mut t, r#"(let* ((u (%model-usage #f)) (models (assq-ref u 'by-model))
                           (callers (assq-ref u 'by-caller)) (backends (assq-ref u 'by-backend)))
          (if (and (= (assq-ref u 'days) 30) (string? (assq-ref u 'since))
                   (= (assq-ref u 'requests) 4) (= (assq-ref u 'errors) 1)
                   (= (assq-ref u 'input-tokens) 18) (= (assq-ref u 'output-tokens) 8)
                   (number? (assq-ref u 'latency-ms))
                   (= (assq-ref (assq-ref models 'fixture-ai) 'output-tokens) 3)
                   (= (assq-ref (assq-ref models 'fixture-fill) 'requests) 1)
                   (= (assq-ref (assq-ref callers 'legacy-usage) 'input-tokens) 11)
                   (= (assq-ref (assq-ref callers 'ai-complete) 'requests) 1)
                   (= (assq-ref (assq-ref backends 'metered-gptel) 'requests) 2)
                   (= (assq-ref (assq-ref backends 'openai) 'input-tokens) 7)
                   (= (assq-ref (model-usage-summary 0) 'requests) 0)
                   (null? (%model-requests)))
              (string-append "Usage survives " "editor restart") (error "bad persisted usage summary")))"#,
        b"Usage survives editor restart");
    assert_eq!(t.keys("\x18\x03").exit(), 0);
    assert_eq!(rows(&ledger), recorded);
}

#[test]
fn standalone_usage_does_not_read_or_append_aliases() {
    let (listener, origin) = listen();
    let (home, ledger) = prepare("standalone-model-usage-alias", &origin);
    let unrelated = home.join("unrelated.jsonl");
    let original = "{\"at\":\"2099-01-01T00:00:00Z\",\"model\":\"unrelated-file\"}\n";
    fs::create_dir_all(ledger.parent().unwrap()).unwrap();
    fs::write(&unrelated, original).unwrap();
    let provider = thread::spawn(move || {
        for _ in 0..2 {
            let mut socket = request(&listener, "/v1/chat/completions", "fixture-gptel");
            sse_head(&mut socket);
            text(&mut socket, "fixture-alias-meter");
            stop(socket, 1, 1);
        }
    });
    for symlink in [false, true] {
        if symlink { std::os::unix::fs::symlink(&unrelated, &ledger).unwrap(); }
        else { fs::hard_link(&unrelated, &ledger).unwrap(); }
        let mut t = Pty::spawn(&home, &["-nw"], &[]);
        t.ready();
        eval(&mut t, r#"(guard (e ((eq? (error-kind e) 'user-error) (string-append "Ledger alias " "refused")))
                          (%model-usage))"#, b"Ledger alias refused");
        eval(&mut t, r#"(if (equal? (assq-ref (gptel-request "fixture" :backend "metered-gptel") 'text) "fixture-alias-meter")
                               (string-append "Provider still " "works") (error "model reply lost"))"#,
            b"Provider still works");
        assert_eq!(t.keys("\x18\x03").exit(), 0);
        assert_eq!(read(&unrelated), original);
        fs::remove_file(&ledger).unwrap();
    }
    provider.join().unwrap();
}
