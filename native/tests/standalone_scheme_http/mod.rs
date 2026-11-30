use super::{workdir, Pty};
use serde_json::json;
use std::fs;
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

const WAIT: Duration = Duration::from_secs(10);
const KEY: &str = "synthetic-http-fixture";

fn listen() -> (TcpListener, String) {
    let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    (listener, origin)
}

fn header<'a>(head: &'a str, name: &str) -> Option<&'a str> {
    head.lines().filter_map(|line| line.split_once(':'))
        .find_map(|(key, value)| key.eq_ignore_ascii_case(name).then(|| value.trim()))
}

fn accept(listener: &TcpListener, method: &str, path: &str) -> (TcpStream, String, Vec<u8>) {
    let deadline = Instant::now() + WAIT;
    let mut stream = loop {
        match listener.accept() {
            Ok((socket, _)) => break socket,
            Err(e) if e.kind() == ErrorKind::WouldBlock && Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(5));
            }
            Err(e) => panic!("waiting for {method} {path}: {e}"),
        }
    };
    stream.set_nonblocking(false).unwrap();
    stream.set_read_timeout(Some(WAIT)).unwrap();
    stream.set_write_timeout(Some(WAIT)).unwrap();
    let mut reader = BufReader::new(&mut stream);
    let mut head = String::new();
    while !head.ends_with("\r\n\r\n") {
        assert_ne!(reader.read_line(&mut head).unwrap(), 0);
    }
    assert_eq!(head.lines().next().unwrap(), format!("{method} {path} HTTP/1.1"));
    let size = header(&head, "content-length").map_or(0, |v| v.parse().unwrap());
    let mut body = vec![0; size];
    reader.read_exact(&mut body).unwrap();
    (stream, head, body)
}

fn redirect(mut stream: TcpStream, to: &str) {
    write!(stream, "HTTP/1.1 303 See Other\r\nLocation: {to}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
}

fn eval_prompt(t: &mut Pty) {
    t.keys_until("\x1bxeval-in-frame\r", b"Eval in frame:");
}

fn eval_until(t: &mut Pty, form: &str, marker: &[u8]) {
    eval_prompt(t);
    t.keys_until(&format!("{form}\r"), marker);
}

#[test]
fn standalone_scheme_http_streams_redirects_and_pins_credentials() {
    let (source, origin) = listen();
    let (sink, other_origin) = listen();
    let home = workdir("standalone-scheme-http");
    let credentials = home.join("credentials");
    fs::create_dir_all(&credentials).unwrap();
    fs::write(credentials.join("http-fixture"), format!("{KEY}\n")).unwrap();
    fs::create_dir_all(home.join("config/edwin")).unwrap();
    fs::write(home.join("config/edwin/edit.json"), json!({
        "models": { "credentials": { "http-fixture": { "origin": origin }, "not-loaded": { "origin": origin } } }
    }).to_string()).unwrap();
    let other = other_origin.clone();
    let (continue_stream, gate) = mpsc::channel();
    let server = thread::spawn(move || {
        let bearer = format!("Bearer {KEY}");
        let (socket, head, body) = accept(&source, "POST", "/begin/redirect");
        assert_eq!(header(&head, "authorization"), Some(bearer.as_str()));
        assert_eq!(header(&head, "content-type"), Some("text/plain"));
        assert_eq!(body.as_slice(), b"upload");
        redirect(socket, "../stream?mode=test");

        let (mut socket, head, body) = accept(&source, "GET", "/stream?mode=test");
        assert_eq!(header(&head, "authorization"), Some(bearer.as_str()));
        assert_eq!(header(&head, "content-type"), None);
        assert_eq!(header(&head, "content-length"), None);
        assert!(body.is_empty());
        socket.write_all(b"HTTP/1.1 200 OK\r\nX-Fixture: stream\r\nContent-Length: 13\r\nConnection: close\r\n\r\npart \xe2\x82").unwrap();
        gate.recv_timeout(WAIT).unwrap();
        socket.write_all(b"\xac tail").unwrap();
        drop(socket);

        let (socket, head, _) = accept(&source, "GET", "/cross-auth");
        assert_eq!(header(&head, "x-fixture-key"), Some(KEY));
        redirect(socket, &format!("{other}/must-not-arrive"));
        let (socket, head, _) = accept(&source, "GET", "/cross-public");
        assert_eq!(header(&head, "authorization"), None);
        redirect(socket, &format!("{other}/public"));
    });
    let mut t = Pty::spawn(&home, &["-nw"], &[("CREDENTIALS_DIRECTORY", credentials.to_str().unwrap())]);
    t.ready().resize(118, 38);

    eval_until(&mut t, &format!(r#"(let ((c (credential "http-fixture"))) (if (and (credential? c) (not (credential? "http-fixture")) (equal? (credential-name c) "http-fixture") (equal? (credential-origin c) "{origin}") (credential-available? c) (not (credential-available? (credential "not-loaded"))) (member "http-fixture" (credential-names))) (string-append "HTTP " "credential metadata") (error "bad credential metadata")))"#), b"HTTP credential metadata");

    eval_prompt(&mut t);
    let from = t.out.len();
    let form = format!(r#"(let ((text "")) (let ((r (http-request "{origin}/begin/redirect" :method 'post :headers '(("content-type" . "text/plain")) :body "upload" :credential (credential "http-fixture") :on-chunk (lambda (c) (set! text (string-append text c)) (when (equal? text "part ") (message (string-append "HTTP " "first chunk"))))))) (if (and (= (assq-ref r 'status) 200) (equal? (assq-ref r 'body) "") (equal? (assoc-ref (assq-ref r 'headers) "x-fixture") "stream") (equal? (assq-ref r 'url) "{origin}/stream?mode=test") (equal? text "part € tail")) (string-append "HTTP " "stream finished") (error "unexpected streamed response" r text))))"#);
    t.keys_until(&format!("{form}\r"), b"HTTP first chunk");
    continue_stream.send(()).unwrap();
    t.wait_for(from, b"HTTP stream finished");

    let refusal = r#"((credential-origin? e) (string-append "HTTP " "origin refused"))"#;
    for (url, header) in [(format!("{other_origin}/must-not-arrive"), "authorization"), (format!("{origin}/cross-auth"), "x-fixture-key")] {
        eval_until(&mut t, &format!(r#"(guard (e {refusal}) (http-request "{url}" :credential (credential "http-fixture") :credential-header "{header}"))"#), b"HTTP origin refused");
    }
    assert!(matches!(sink.accept(), Err(e) if e.kind() == ErrorKind::WouldBlock));
    let destination = thread::spawn(move || {
        let (mut socket, head, _) = accept(&sink, "GET", "/public");
        assert_eq!(header(&head, "authorization"), None);
        assert_eq!(header(&head, "x-fixture-key"), None);
        socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\npublic").unwrap();
    });
    eval_until(&mut t, &format!(r#"(if (equal? (assq-ref (http-request "{origin}/cross-public" :timeout 0) 'body) "public") (string-append "HTTP " "public redirect") (error "unexpected public response"))"#), b"HTTP public redirect");

    server.join().unwrap();
    destination.join().unwrap();
    assert_eq!(t.keys(":qa\r").exit(), 0);
}

#[test]
fn standalone_scheme_http_cancels_and_bounds_responses() {
    let (listener, origin) = listen();
    let home = workdir("standalone-scheme-http-bounds");
    let mut t = Pty::spawn(&home, &["-nw"], &[]);
    t.ready().resize(118, 38);
    let server = thread::spawn(move || {
        let (mut socket, _, _) = accept(&listener, "GET", "/cancel");
        socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\na").unwrap();
        assert_eq!(socket.read(&mut [0]).unwrap(), 0, "keyboard quit closed the pending body");

        let (mut socket, _, _) = accept(&listener, "GET", "/timeout");
        assert_eq!(socket.read(&mut [0]).unwrap(), 0, "deadline closed the pending headers");

        let (mut socket, _, _) = accept(&listener, "GET", "/oversized");
        let limit = 8 * 1024 * 1024;
        write!(socket, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", limit + 1).unwrap();
        let chunk = [b'a'; 16 * 1024];
        for _ in 0..limit / chunk.len() {
            socket.write_all(&chunk).unwrap();
        }
        socket.write_all(b"b").unwrap();
    });
    eval_until(&mut t, &format!(r#"(http-request "{origin}/cancel" :on-chunk (lambda (c) (message (string-append "HTTP " "waiting for body"))))"#), b"HTTP waiting for body");
    t.keys_until("\x07", b"Quit");
    eval_until(&mut t, &format!(r#"(guard (e ((timeout? e) (string-append "HTTP " "timed out"))) (http-request "{origin}/timeout" :timeout 1))"#), b"HTTP timed out");
    eval_until(&mut t, &format!(r#"(guard (e ((http-error? e) (string-append "HTTP " "body bounded"))) (http-request "{origin}/oversized" :on-chunk (lambda (c) #f)))"#), b"HTTP body bounded");
    eval_until(&mut t, r#"(guard (e ((http-error? e) (string-append "HTTP " "scheme refused"))) (http-request "ftp://127.0.0.1/"))"#, b"HTTP scheme refused");
    server.join().unwrap();
    assert_eq!(t.keys(":qa\r").exit(), 0);
}
