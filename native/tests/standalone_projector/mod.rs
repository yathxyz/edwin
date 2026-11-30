use super::{read, workdir, Pty};
use serde_json::{json, Value};
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::Path;
use std::sync::{atomic::{AtomicBool, Ordering}, Arc, Mutex};
use std::thread;
use std::time::Duration;

const SECRET: &str = "native-projector-secret-for-loopback-only";
const SAVED: &str = "---\nid: a-file\ntitle: Alpha saved\naliases: [Alpha]\n---\nPrivate prose.\n## Section {#a-section}\n[Task](brain:task:12)\n";

struct Posted {
    authorization: String,
    record: Value,
}
struct FakeBrain {
    base: String,
    posts: Arc<Mutex<Vec<Posted>>>,
    stop: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}
impl FakeBrain {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = format!("http://{}/fixture", listener.local_addr().unwrap());
        listener.set_nonblocking(true).unwrap();
        let posts = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(AtomicBool::new(false));
        let inbox = posts.clone();
        let stopping = stop.clone();
        let thread = thread::spawn(move || {
            while !stopping.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((socket, _)) => inbox.lock().unwrap().push(Self::receive(socket)),
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => thread::sleep(Duration::from_millis(5)),
                    Err(e) => panic!("loopback accept: {e}"),
                }
            }
        });
        Self { base, posts, stop, thread: Some(thread) }
    }

    fn receive(stream: TcpStream) -> Posted {
        stream.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        let mut reader = BufReader::new(stream);
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        assert_eq!(line.trim_end(), "POST /fixture/v1/projection HTTP/1.1");
        let mut length: usize = 0;
        let mut authorization = String::new();
        loop {
            line.clear();
            assert_ne!(reader.read_line(&mut line).unwrap(), 0);
            if line == "\r\n" { break; }
            let (name, value) = line.split_once(':').unwrap();
            if name.eq_ignore_ascii_case("content-length") { length = value.trim().parse().unwrap(); }
            if name.eq_ignore_ascii_case("authorization") { authorization = value.trim().into(); }
        }
        let mut body = vec![0; length];
        reader.read_exact(&mut body).unwrap();
        let record = serde_json::from_slice(&body).unwrap();
        reader.get_mut().write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}").unwrap();
        Posted { authorization, record }
    }

    fn records(&self, file: &str) -> Vec<Value> {
        self.posts.lock().unwrap().iter().filter(|p| p.record["path"] == file).map(|p| p.record.clone()).collect()
    }

    fn wait(&self, editor: &mut Pty, file: &str, count: usize) -> Value {
        editor.wait_until(file, |_| self.records(file).get(count - 1).cloned())
    }
}
impl Drop for FakeBrain {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        let result = self.thread.take().unwrap().join();
        if !thread::panicking() { result.unwrap(); }
    }
}

fn launch(home: &Path) -> Pty {
    let creds = home.join("creds");
    let mut t = Pty::spawn(home, &["-nw", "notes/a.md"], &[
        ("CREDENTIALS_DIRECTORY", creds.to_str().unwrap()),
        ("EDWIND_PROJECTOR_SETTLE_MS", "50"),
        ("EDWIND_PROJECTOR_RETRY_MS", "50"),
    ]);
    t.ready();
    t
}

fn identified(id: &str, title: &str) -> String {
    format!("---\nid: {id}\ntitle: {title}\n---\n")
}

#[test]
fn standalone_saved_note_projection() {
    let brain = FakeBrain::start();
    let home = workdir("standalone-projector");
    for subdir in ["config/edwin", "notes", "creds"] { fs::create_dir_all(home.join(subdir)).unwrap(); }
    let notes = home.join("notes");
    let config = home.join("config/edwin/edit.json");
    let state = home.join("state/edwin");
    let ledger = state.join("standalone-projector.json");
    let log = state.join("edwin.log");
    fs::write(home.join("creds/writer"), SECRET).unwrap();
    fs::write(notes.join("a.md"), SAVED).unwrap();
    fs::write(notes.join("gone.md"), identified("old", "Delete me")).unwrap();
    fs::write(notes.join("keep.md"), identified("kept", "Keep me")).unwrap();
    fs::write(notes.join("a.sync-conflict-copy.md"), SAVED).unwrap();
    let brain_config = json!({"url": brain.base, "credential": "writer", "tags": ["roam"]});
    fs::write(&config, json!({"brain": brain_config}).to_string()).unwrap();
    let mut off = launch(&home);
    off.keys_until("\x1bxnotes-rebuild\r", b"Notes index rebuilt");
    off.pump(300);
    assert!(brain.posts.lock().unwrap().is_empty());
    assert!(!state.join("standalone-projector.lock").exists());
    off.keys(":qa!\r");
    assert_eq!(off.exit(), 0);

    let mut enabled = brain_config;
    enabled["projector"] = json!("standalone");
    fs::write(&config, json!({"brain": enabled, "models": { "credentials": { "writer": {"origin": brain.base} } }}).to_string()).unwrap();
    let mut invalid = launch(&home);
    invalid.wait_until("projector credential collision", |_| fs::read_to_string(&log).ok()
        .filter(|text| text.contains("brain.credential must not be a models credential")));
    assert!(brain.posts.lock().unwrap().is_empty());
    invalid.keys(":qa!\r");
    assert_eq!(invalid.exit(), 0);

    fs::write(&config, json!({"brain": enabled}).to_string()).unwrap();
    let mut owner = launch(&home);
    let alpha = brain.wait(&mut owner, "a.md", 1);
    assert_eq!(alpha, json!({"path":"a.md","tags":["roam"],"notes":[
        {"id":"a-file","title":"Alpha saved","aliases":["Alpha"]},
        {"id":"a-section","title":"Section","parent":"a-file","links":["brain:task:12"]}
    ]}));
    brain.wait(&mut owner, "gone.md", 1);
    brain.wait(&mut owner, "keep.md", 1);
    owner.wait_until("persisted saved-note ledger", |_| fs::read_to_string(&ledger).ok().filter(|text| text.contains("keep.md")));
    assert!(brain.records("a.sync-conflict-copy.md").is_empty());

    let mut standby = launch(&home);
    standby.wait_until("projector state lock contention", |_| fs::read_to_string(&log).ok()
        .filter(|text| text.contains("another standalone editor is publishing notes")));
    owner.keys_until("\x1bxeval-in-frame\r", b"Eval in frame:");
    owner.keys_until(concat!(r#"(begin (erase-buffer) (insert "---\nid: a-file\ntitle: Alpha changed\n---\nNever publish this body.\n") (string-append "Unsaved" " edit"))"#, "\r"), b"Unsaved edit");
    fs::write(notes.join("marker.md"), identified("marker", "Scan marker")).unwrap();
    brain.wait(&mut owner, "marker.md", 1);
    assert_eq!(brain.records("a.md"), [alpha]);
    assert_eq!(read(notes.join("a.md")), SAVED);
    owner.keys("\x18\x13");
    assert_eq!(brain.wait(&mut owner, "a.md", 2)["notes"], json!([{"id":"a-file","title":"Alpha changed"}]));

    // A real deletion is published, an oversized file the index dropped is not.
    fs::write(notes.join("keep.md"), vec![b'x'; 4 * 1024 * 1024 + 1]).unwrap();
    fs::remove_file(notes.join("gone.md")).unwrap();
    assert_eq!(brain.wait(&mut owner, "gone.md", 2)["notes"], json!([]));
    assert_eq!(brain.records("keep.md").len(), 1);

    // Lose the mount with a different nonempty directory visible at the same path.
    let mount = home.join("mounted-notes");
    fs::rename(&notes, &mount).unwrap();
    fs::create_dir(&notes).unwrap();
    fs::write(notes.join("intruder.md"), identified("not-ours", "Wrong corpus")).unwrap();
    owner.keys_until("\x1bxnotes-rebuild\r", b"Notes index rebuilt");
    owner.pump(300);
    assert!(brain.records("intruder.md").is_empty());
    fs::remove_dir_all(&notes).unwrap();
    fs::rename(&mount, &notes).unwrap();

    // Keep on-disk files that were not indexed and do not tombstone the last saved files for an empty index.
    for name in ["a.md", "marker.md", "a.sync-conflict-copy.md"] { fs::remove_file(notes.join(name)).unwrap(); }
    owner.keys_until("\x1bxeval-in-frame\r", b"Eval in frame:");
    owner.keys_until("(begin (notes-rebuild) (string-append \"Empty corpus \" \"scanned\"))\r", b"Empty corpus scanned");
    owner.pump(300);
    assert_eq!(brain.records("a.md").len(), 2);
    assert_eq!(brain.records("marker.md").len(), 1);
    assert_eq!(brain.records("keep.md").len(), 1);

    owner.keys(":qa!\r");
    assert_eq!(owner.exit(), 0);
    // Another opted-in editor takes over with the same ledger. A newly populated index can now delete.
    fs::write(notes.join("next.md"), identified("next", "Next owner")).unwrap();
    brain.wait(&mut standby, "next.md", 1);
    assert_eq!(brain.wait(&mut standby, "a.md", 3)["notes"], json!([]));
    assert_eq!(brain.wait(&mut standby, "marker.md", 2)["notes"], json!([]));
    assert_eq!(brain.records("keep.md").len(), 1);
    assert_eq!(brain.records("gone.md").len(), 2);
    assert!(brain.posts.lock().unwrap().iter().all(|p| p.authorization == format!("Bearer {SECRET}")));
    assert!(!read(&log).contains(SECRET));
    assert!(!read(&ledger).contains(SECRET));
    standby.keys(":qa!\r");
    assert_eq!(standby.exit(), 0);
    fs::remove_dir_all(home).unwrap();
}
