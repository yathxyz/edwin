//! Tree-sitter in the native program: a grammar loaded by its name, a text parsed into a tree, a query run over it.
//!
//! The grammars are the bundle nix/grammars.nix builds, which the package links as share/edwin/grammars beside
//! bin/: one directory NAME per language, holding parser.so (the grammar's library, loaded with dlopen; its entry
//! point is tree_sitter_NAME) and queries/KIND.scm. A grammar is named, never given by a path: the name is
//! letters, digits and underscores, so nothing a buffer or the user's Scheme says can load a library from
//! elsewhere. A library once loaded stays loaded (the grammar's tables are its static data).
//!
//! Texts are parsed as UTF-16, as JS holds them, so every offset JS gets is an index into its string. Trees are
//! kept here by number until freed; the natives (synLoad, synParse, synEdit, synQuery, synNodes, synFree in
//! natives.rs) are thin. A query that runs past its bound stops with an error rather than holding the frame.
//!
//! A key does not wait for a parse. An edit tells the tree what changed and tries the reparse for KEY_LIMIT. When
//! that is too short the tree is behind its text: its places are right, its nodes those of before the edit. Only
//! the highlights query reads such a tree; every other query, and nodes, bring it up to date first, within
//! PARSE_LIMIT. The reparse meanwhile goes on in one thread for all trees (work), which wakes the event loop when it
//! is done; settled gives the trees to draw again.
//!
//! A text's first parse goes the same way. Until it is done there is a number without a tree, which is behind too and
//! has no highlights. One the thread gave up is not tried again, whatever is typed.
//!
//! An incremental parse can give another tree than a whole one for the same correct text (in Go a key typed and
//! taken back did). So the thread also parses a text whole once no tree was edited for QUIET, and that tree takes
//! the kept one's place where the two differ.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;
use std::ffi::{CStr, CString};
use std::ops::ControlFlow;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};
use tree_sitter::{
    InputEdit, Language, Node, ParseOptions, Parser, Point, Query, QueryCursor, QueryCursorOptions,
    StreamingIterator, Tree, TreeCursor, LANGUAGE_VERSION, MIN_COMPATIBLE_LANGUAGE_VERSION,
};

/// A parse that a command waits for stops with an error after this.
pub const PARSE_LIMIT: Duration = Duration::from_secs(1);
/// A text's or an edit's own try at the parse; then the thread goes on with it.
const KEY_LIMIT: Duration = Duration::from_millis(5);
/// The thread's parses, which nothing waits for: 92,000 lines of broken C took 3.6 s.
const THREAD_LIMIT: Duration = Duration::from_secs(20);
/// How long no tree was edited before a text is parsed whole.
const QUIET: Duration = Duration::from_millis(500);
/// Code units the parser is given at once, so that it can also be stopped inside one long token.
const CHUNK: usize = 8192;
/// So does a query after this.
pub const QUERY_LIMIT: Duration = Duration::from_secs(1);
/// Matches a query keeps in progress at once (the query cursor's match limit); past it the oldest are dropped.
pub const MATCH_LIMIT: u32 = 1024;
/// Trees kept at once: a parse past it is refused until one is freed.
pub const MAX_TREES: usize = 256;

/// A loaded grammar: its language, the query kinds the bundle has for it, and those compiled so far.
pub struct Grammar {
    name: String,
    language: Language,
    dir: PathBuf,
    kinds: Vec<String>,
    queries: RefCell<HashMap<String, Rc<Query>>>,
}

struct Parsed {
    grammar: Rc<Grammar>,
    /// Told of every edit of the text. None until the first parse is done.
    tree: Option<Tree>,
    /// Shared with the thread while it reads it: an edit then goes to a copy.
    text: Arc<Vec<u16>>,
    /// The tree is not yet parsed from the text.
    behind: bool,
    /// Bringing it up to date took over PARSE_LIMIT: not tried again until the text or the tree changes. Or the thread
    /// gave up its first parse: not tried again.
    refused: bool,
    /// The job the thread has for it, and the edits since that was given.
    job: Option<Ticket>,
    since: Vec<InputEdit>,
}

#[derive(Clone, Copy)]
struct Ticket {
    number: u64,
    /// A whole parse in a quiet moment, to compare with the tree; else the parse of one that is behind.
    check: bool,
}

struct State {
    key_limit: Duration,
    quiet: Duration,
    /// The bundle's directory, found from the executable on first use.
    dir: Option<Result<PathBuf, String>>,
    grammars: HashMap<String, Rc<Grammar>>,
    trees: HashMap<u32, Parsed>,
    next: u32,
    /// The thread's side, once a job was given; the number of the last one.
    desk: Option<Arc<Desk>>,
    jobs: u64,
    /// Trees replaced since settled last told.
    changed: Vec<u32>,
}

impl Default for State {
    fn default() -> State {
        State {
            key_limit: KEY_LIMIT,
            quiet: QUIET,
            dir: None,
            grammars: HashMap::new(),
            trees: HashMap::new(),
            next: 0,
            desk: None,
            jobs: 0,
            changed: Vec::new(),
        }
    }
}

thread_local! {
    static STATE: RefCell<State> = RefCell::new(State::default());
}

/// share/edwin/grammars beside the directory of the program EXE (bin/edwin). The kernel names the program's file
/// itself, so edwinclient (a link to edwin) and a link to either from a profile find the same bundle.
fn bundle_dir(exe: &Path) -> Result<PathBuf, String> {
    let dir = exe
        .parent()
        .and_then(Path::parent)
        .map(|p| p.join("share/edwin/grammars"))
        .filter(|d| d.is_dir())
        .ok_or("no tree-sitter grammars beside the program (share/edwin/grammars)")?;
    Ok(dir)
}

fn valid(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

fn dlerror() -> String {
    // SAFETY: dlerror returns null or a string that stays valid until the next dl call on this thread.
    let e = unsafe { libc::dlerror() };
    if e.is_null() {
        "unknown error".into()
    } else {
        unsafe { CStr::from_ptr(e) }.to_string_lossy().into_owned()
    }
}

impl Grammar {
    /// NAME's grammar from the bundle DIR: its library loaded, its entry point called and its ABI version checked.
    pub fn load(dir: &Path, name: &str) -> Result<Grammar, String> {
        if !valid(name) {
            return Err(format!(
                "no grammar {name:?}: a grammar's name is letters, digits and _"
            ));
        }
        let gdir = dir.join(name);
        let lib = gdir.join("parser.so");
        if !lib.is_file() {
            return Err(format!("no grammar {name}"));
        }
        let path = CString::new(lib.as_os_str().as_encoded_bytes())
            .map_err(|_| format!("no grammar {name}"))?;
        let symbol = CString::new(format!("tree_sitter_{name}")).unwrap();
        // SAFETY: a library of the bundle (a tree-sitter grammar: generated C with no constructors that matter);
        // the handle is kept open on success, closed on failure before anything of it is used.
        let language = unsafe {
            let handle = libc::dlopen(path.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL);
            if handle.is_null() {
                return Err(format!("{name}'s grammar does not load: {}", dlerror()));
            }
            let f = libc::dlsym(handle, symbol.as_ptr());
            if f.is_null() {
                libc::dlclose(handle);
                return Err(format!("{name}'s grammar has no tree_sitter_{name}"));
            }
            let f: unsafe extern "C" fn() -> *const () = std::mem::transmute(f);
            if f().is_null() {
                libc::dlclose(handle);
                return Err(format!("{name}'s grammar gave no language"));
            }
            let language = Language::new(tree_sitter_language::LanguageFn::from_raw(f));
            let abi = language.abi_version();
            if !(MIN_COMPATIBLE_LANGUAGE_VERSION..=LANGUAGE_VERSION).contains(&abi) {
                drop(language);
                libc::dlclose(handle);
                return Err(format!(
                    "{name}'s grammar has ABI version {abi}; this tree-sitter reads {MIN_COMPATIBLE_LANGUAGE_VERSION} to {LANGUAGE_VERSION}"
                ));
            }
            language
        };
        let mut kinds: Vec<String> = std::fs::read_dir(gdir.join("queries"))
            .map(|d| {
                d.flatten()
                    .filter_map(|e| {
                        e.file_name()
                            .to_str()?
                            .strip_suffix(".scm")
                            .map(String::from)
                    })
                    .filter(|k| valid(k))
                    .collect()
            })
            .unwrap_or_default();
        kinds.sort();
        Ok(Grammar {
            name: name.into(),
            language,
            dir: gdir,
            kinds,
            queries: RefCell::default(),
        })
    }

    /// The query kinds the bundle has for this grammar (highlights, injections, locals, tags), sorted.
    pub fn kinds(&self) -> &[String] {
        &self.kinds
    }

    /// Its query of KIND, compiled on first use.
    pub fn query(&self, kind: &str) -> Result<Rc<Query>, String> {
        if let Some(q) = self.queries.borrow().get(kind) {
            return Ok(q.clone());
        }
        let name = &self.name;
        if !self.kinds.iter().any(|k| k == kind) {
            return Err(format!("{name} has no {kind:?} query"));
        }
        let file = self.dir.join("queries").join(format!("{kind}.scm"));
        let source = std::fs::read_to_string(&file)
            .map_err(|e| format!("{name}'s {kind}.scm: {}", e.kind()))?;
        let q = Query::new(&self.language, &source).map_err(|e| {
            format!(
                "{name}'s {kind}.scm, line {} column {}: {}",
                e.row + 1,
                e.column + 1,
                e.message
            )
        })?;
        let q = Rc::new(q);
        self.queries.borrow_mut().insert(kind.into(), q.clone());
        Ok(q)
    }

    /// TEXT parsed (UTF-16, as JS holds it), stopped after PARSE_LIMIT.
    pub fn parse(&self, text: &[u16]) -> Result<Tree, String> {
        parse_until(&self.language, text, None, after(PARSE_LIMIT)).ok_or_else(|| self.too_long())
    }

    fn too_long(&self) -> String {
        format!(
            "parsing {} took over {} ms",
            self.name,
            PARSE_LIMIT.as_millis()
        )
    }
}

/// Whether LIMIT has passed since now.
fn after(limit: Duration) -> impl Fn() -> bool {
    let end = Instant::now() + limit;
    move || Instant::now() > end
}

/// TEXT parsed, from OLD if given: a tree of the text before the edits it has been told of (Tree::edit), of which
/// tree-sitter reuses what the edits left alone. None once STOP says so.
fn parse_until(
    language: &Language,
    text: &[u16],
    old: Option<&Tree>,
    stop: impl Fn() -> bool,
) -> Option<Tree> {
    let mut parser = Parser::new();
    parser
        .set_language(language)
        .expect("Grammar::load checked the version");
    let stopped = Cell::new(false);
    let stop = || {
        stopped.set(stopped.get() || stop());
        stopped.get()
    };
    let mut progress = |_: &tree_sitter::ParseState| {
        if stop() {
            ControlFlow::Break(())
        } else {
            ControlFlow::Continue(())
        }
    };
    let len = text.len();
    // A stopped parse is told that the text ends here, and what it makes of that is dropped.
    let mut read = |i: usize, _| {
        if i >= len || stop() {
            &[][..]
        } else {
            // A pair stays whole: tree-sitter takes a half at the end of what it is given for a character.
            let end = len.min(i + CHUNK);
            &text[i..end + usize::from(end < len && lead(text[end - 1]))]
        }
    };
    let tree = parser.parse_utf16_le_with_options(
        &mut read,
        old,
        Some(ParseOptions::new().progress_callback(&mut progress)),
    );
    tree.filter(|_| !stopped.get())
}

/// One capture of a query: the capture's index among the query's names, its node's extent in UTF-16 code units,
/// the pattern that matched, and the match it belongs to (the captures of one match share it).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Capture {
    pub capture: u32,
    pub start: usize,
    pub end: usize,
    pub pattern: usize,
    pub id: u32,
}

/// QUERY's captures in TREE (parsed from TEXT) between code units START and END, in the order of the text. The
/// text predicates (#eq?, #match?, #any-of? and their negations) are applied to each node's text as UTF-8;
/// directives (#set! and the rest) are the caller's.
pub fn captures(
    query: &Query,
    tree: &Tree,
    text: &[u16],
    start: usize,
    end: usize,
) -> Result<Vec<Capture>, String> {
    let mut cursor = QueryCursor::new();
    cursor.set_match_limit(MATCH_LIMIT);
    cursor.set_byte_range(start.saturating_mul(2)..end.saturating_mul(2));
    let deadline = Instant::now() + QUERY_LIMIT;
    let mut late = false;
    let mut stop = |_: &tree_sitter::QueryCursorState| {
        if Instant::now() > deadline {
            late = true;
            ControlFlow::Break(())
        } else {
            ControlFlow::Continue(())
        }
    };
    // A tree behind its text may have a node past the end.
    let node_text = |n: Node| {
        let of = text.get(n.start_byte() / 2..n.end_byte() / 2);
        std::iter::once(String::from_utf16_lossy(of.unwrap_or_default()).into_bytes())
    };
    let mut it = cursor.captures_with_options(
        query,
        tree.root_node(),
        node_text,
        QueryCursorOptions::new().progress_callback(&mut stop),
    );
    let mut out = Vec::new();
    while let Some((m, i)) = it.next() {
        let c = m.captures[*i];
        out.push(Capture {
            capture: c.index,
            start: c.node.start_byte() / 2,
            end: c.node.end_byte() / 2,
            pattern: m.pattern_index,
            id: m.id(),
        });
    }
    drop(it);
    if late {
        return Err(format!(
            "the query took over {} ms",
            QUERY_LIMIT.as_millis()
        ));
    }
    Ok(out)
}

/* ---------- the parser thread ---------- */

/// What the editor's thread and the parser thread share.
#[derive(Default)]
struct Desk {
    papers: Mutex<Papers>,
    ready: Condvar,
    /// The running job is to stop.
    stop: AtomicBool,
    /// A test holds this to keep a job running.
    #[cfg(test)]
    gate: Mutex<()>,
}

#[derive(Default)]
struct Papers {
    /// At most one a tree: a newer one takes its place.
    jobs: Vec<Job>,
    /// The running job, until nobody wants it.
    running: Option<(u32, Ticket)>,
    done: Vec<Done>,
    /// When the next whole parse may start.
    quiet: Option<Instant>,
    /// Trees to free, with no lock held: up to 50 ms for a big one.
    dead: Vec<Tree>,
    closed: bool,
}

struct Job {
    id: u32,
    ticket: Ticket,
    language: Language,
    tree: Option<Tree>,
    /// Gone once the text is edited before the job starts.
    text: Weak<Vec<u16>>,
}

/// A job's outcome: a tree to take over, or None when there is none (stopped by THREAD_LIMIT, which LATE tells, the
/// text edited before the job started, or the whole parse gave the same tree).
struct Done {
    id: u32,
    number: u64,
    tree: Option<Tree>,
    late: bool,
}

impl Desk {
    fn lock(&self) -> MutexGuard<'_, Papers> {
        self.papers.lock().unwrap()
    }
}

impl Papers {
    /// Drop tree ID's job, waiting or running.
    fn cancel(&mut self, id: u32, stop: &AtomicBool) {
        if let Some(i) = self.jobs.iter().position(|j| j.id == id) {
            self.dead.extend(self.jobs.remove(i).tree);
        }
        if self.running.is_some_and(|(r, _)| r == id) {
            self.running = None;
            stop.store(true, Ordering::Relaxed);
        }
    }
}

/// The thread: the parses of trees that are behind first, the newest before the others, since that text was just shown
/// or edited; then in a quiet moment the whole parses.
fn work(desk: &Desk) {
    let mut p = desk.lock();
    while !p.closed {
        // Those that come meanwhile wait until the next job is done, so a job always has its turn.
        let dead = std::mem::take(&mut p.dead);
        if !dead.is_empty() {
            drop(p);
            drop(dead);
            p = desk.lock();
            if p.closed {
                break;
            }
        }
        let wait = p.quiet.map_or(Duration::ZERO, |q| {
            q.saturating_duration_since(Instant::now())
        });
        let next = p.jobs.iter().rposition(|j| !j.ticket.check);
        let i = match next {
            Some(i) => i,
            None if !p.dead.is_empty() => continue,
            None if p.jobs.is_empty() => {
                p = desk.ready.wait(p).unwrap();
                continue;
            }
            None if !wait.is_zero() => {
                p = desk.ready.wait_timeout(p, wait).unwrap().0;
                continue;
            }
            None => 0,
        };
        let job = p.jobs.remove(i);
        let (mut tree, mut late) = (None, false);
        if let Some(text) = job.text.upgrade() {
            p.running = Some((job.id, job.ticket));
            desk.stop.store(false, Ordering::Relaxed);
            drop(p);
            #[cfg(test)]
            drop(desk.gate.lock().unwrap());
            let over = after(THREAD_LIMIT);
            let stop = || desk.stop.load(Ordering::Relaxed) || over();
            let old = job.tree.as_ref();
            if job.ticket.check {
                tree = parse_until(&job.language, &text, None, stop)
                    .filter(|t| old.is_some_and(|old| !same(t, old, stop)));
            } else {
                tree = parse_until(&job.language, &text, old, stop);
                late = tree.is_none();
            }
            drop(text);
            p = desk.lock();
            if p.running.take().is_none() {
                p.dead.extend(job.tree);
                p.dead.extend(tree);
                continue;
            }
            if job.ticket.check && desk.stop.load(Ordering::Relaxed) {
                // Another tree was edited: again after the next quiet moment.
                p.jobs.push(job);
                continue;
            }
        }
        // A whole parse that changes nothing need not wake the editor.
        let wake = tree.is_some() || !job.ticket.check;
        p.done.push(Done {
            id: job.id,
            number: job.ticket.number,
            tree,
            late,
        });
        p.dead.extend(job.tree);
        if wake {
            crate::sys::wake_loop();
        }
    }
}

/// Whether A and B are the same tree, node by node; true also once STOP says so.
fn same(a: &Tree, b: &Tree, stop: impl Fn() -> bool) -> bool {
    let key = |c: &TreeCursor| {
        let n = c.node();
        (n.kind_id(), c.field_id(), n.byte_range(), n.is_missing())
    };
    let (mut x, mut y) = (a.walk(), b.walk());
    for i in 1usize.. {
        if i.is_multiple_of(1024) && stop() {
            return true;
        }
        if key(&x) != key(&y) {
            return false;
        }
        let down = x.goto_first_child();
        if down != y.goto_first_child() {
            return false;
        }
        if down {
            continue;
        }
        loop {
            let next = x.goto_next_sibling();
            if next != y.goto_next_sibling() {
                return false;
            }
            if next {
                break;
            }
            if !x.goto_parent() {
                return true;
            }
            y.goto_parent();
        }
    }
    unreachable!()
}

impl State {
    /// The thread's desk; the thread is started on first use.
    fn desk(&mut self) -> Option<Arc<Desk>> {
        if self.desk.is_none() {
            let desk = Arc::new(Desk::default());
            let theirs = desk.clone();
            let thread = std::thread::Builder::new().name("edwin-parser".into());
            thread.spawn(move || work(&theirs)).ok()?;
            self.desk = Some(desk);
        }
        self.desk.clone()
    }

    /// Give the thread tree ID as it is now, in place of an older job for it.
    fn post(&mut self, id: u32, check: bool) {
        // Without a thread the next edit of a tree tries again, and a command parses for itself.
        let Some(desk) = self.desk() else { return };
        let p = self.trees.get_mut(&id).unwrap();
        self.jobs += 1;
        let ticket = Ticket {
            number: self.jobs,
            check,
        };
        p.job = Some(ticket);
        p.since.clear();
        let mut papers = desk.lock();
        papers.cancel(id, &desk.stop);
        papers.quiet = Some(Instant::now() + self.quiet);
        if papers.running.is_some_and(|(_, t)| t.check) {
            desk.stop.store(true, Ordering::Relaxed);
        }
        papers.jobs.push(Job {
            id,
            ticket,
            language: p.grammar.language.clone(),
            tree: p.tree.clone(),
            text: Arc::downgrade(&p.text),
        });
        desk.ready.notify_one();
    }

    /// TREE is tree ID's from now on.
    fn replace(&mut self, id: u32, tree: Tree) {
        let p = self.trees.get_mut(&id).unwrap();
        p.refused = false;
        if let Some(old) = p.tree.replace(tree) {
            self.bury(old);
        }
    }

    /// Let the thread free TREE.
    fn bury(&mut self, tree: Tree) {
        if let Some(desk) = self.desk() {
            desk.lock().dead.push(tree);
            desk.ready.notify_one();
        }
    }

    /// Take over what the thread has finished. A tree is told of the edits made since its text was given; it is
    /// behind them then, and the thread goes on from it.
    fn collect(&mut self) {
        let Some(desk) = &self.desk else { return };
        let done = std::mem::take(&mut desk.lock().done);
        for Done { id, number, tree, late } in done {
            let p = self.trees.get_mut(&id);
            let Some((p, job)) = p.and_then(|p| {
                let job = p.job.take_if(|j| j.number == number)?;
                Some((p, job))
            }) else {
                tree.into_iter().for_each(|t| self.bury(t));
                continue;
            };
            let edited = !p.since.is_empty();
            let first = p.tree.is_none();
            if let Some(mut tree) = tree {
                p.since.iter().for_each(|e| tree.edit(e));
                p.behind = edited;
                self.replace(id, tree);
                self.changed.push(id);
            } else if first && late {
                p.refused = true;
                continue;
            } else if !edited {
                continue;
            }
            // A first parse was a whole one.
            if edited || !(job.check || first) {
                self.post(id, !edited);
            }
        }
    }

    /// Bring tree ID up to date with its text, for what must be exact.
    fn settle(&mut self, id: u32) -> Result<(), String> {
        // Only then may the thread's tree take its place: the queries of one command read one tree.
        if !self.trees.get(&id).is_some_and(|p| p.behind) {
            return Ok(());
        }
        self.collect();
        let Some(p) = self.trees.get_mut(&id).filter(|p| p.behind) else { return Ok(()) };
        let stop = after(PARSE_LIMIT);
        let tree = Some(&p.grammar)
            .filter(|_| !p.refused)
            .and_then(|g| parse_until(&g.language, &p.text, p.tree.as_ref(), stop));
        let Some(tree) = tree else {
            p.refused = true;
            self.collect(); // The thread may have done it meanwhile.
            let p = &self.trees[&id];
            return if p.behind { Err(p.grammar.too_long()) } else { Ok(()) };
        };
        p.behind = false;
        self.replace(id, tree);
        self.changed.push(id);
        self.post(id, true);
        crate::sys::wake_loop();
        Ok(())
    }
}

impl Drop for State {
    fn drop(&mut self) {
        if let Some(desk) = &self.desk {
            desk.lock().closed = true;
            desk.stop.store(true, Ordering::Relaxed);
            desk.ready.notify_one();
        }
    }
}

/// The trees that changed by themselves since the last call: what was drawn from them is out of date.
pub fn settled() -> Vec<u32> {
    STATE.with_borrow_mut(|s| {
        s.collect();
        std::mem::take(&mut s.changed)
    })
}

/* ---------- the natives' side: grammars by name, trees by number ---------- */

/// Use the bundle DIR from now on, in place of the one beside the program (the tests: their binary has none).
#[cfg(test)]
pub fn use_dir(dir: &Path) {
    STATE.with_borrow_mut(|s| {
        *s = State::default();
        s.dir = Some(Ok(dir.into()));
    });
}

/// NAME's grammar, loaded on first use.
pub fn grammar(name: &str) -> Result<Rc<Grammar>, String> {
    STATE.with(|s| {
        let mut s = s.borrow_mut();
        if let Some(g) = s.grammars.get(name) {
            return Ok(g.clone());
        }
        let dir = s
            .dir
            .get_or_insert_with(|| {
                let exe =
                    std::env::current_exe().map_err(|e| format!("cannot find the program: {e}"))?;
                bundle_dir(&exe)
            })
            .clone()?;
        let g = Rc::new(Grammar::load(&dir, name)?);
        s.grammars.insert(name.into(), g.clone());
        Ok(g)
    })
}

/// TEXT parsed with NAME's grammar: the tree's number. Tried for KEY_LIMIT, then the thread goes on with it; with WAIT
/// it is parsed here, and stops with an error after PARSE_LIMIT.
pub fn parse(name: &str, text: Vec<u16>, wait: bool) -> Result<u32, String> {
    let grammar = grammar(name)?;
    if STATE.with(|s| s.borrow().trees.len()) >= MAX_TREES {
        return Err(format!(
            "too many syntax trees: at most {MAX_TREES} are kept at once"
        ));
    }
    STATE.with_borrow_mut(|s| {
        let tree = if wait {
            Some(grammar.parse(&text)?)
        } else {
            parse_until(&grammar.language, &text, None, after(s.key_limit))
        };
        let behind = tree.is_none();
        let mut id = s.next.wrapping_add(1).max(1);
        while s.trees.contains_key(&id) {
            id = id.wrapping_add(1).max(1);
        }
        s.next = id;
        s.trees.insert(
            id,
            Parsed {
                grammar,
                tree,
                text: Arc::new(text),
                behind,
                refused: false,
                job: None,
                since: Vec::new(),
            },
        );
        if behind {
            s.post(id, false);
        }
        Ok(id)
    })
}

const LF: u16 = b'\n' as u16;

/// The point of code unit AT in TEXT as tree-sitter counts a UTF-16 text: rows by line feeds, columns in bytes
/// (two a code unit).
fn point(text: &[u16], at: usize) -> Point {
    let before = &text[..at];
    let line = before.iter().rposition(|&c| c == LF).map_or(0, |i| i + 1);
    Point {
        row: before.iter().filter(|&&c| c == LF).count(),
        column: (at - line) * 2,
    }
}

/// The point just past TEXT when TEXT starts at FROM.
fn past(from: Point, text: &[u16]) -> Point {
    match text.iter().rposition(|&c| c == LF) {
        Some(i) => Point {
            row: from.row + text.iter().filter(|&&c| c == LF).count(),
            column: (text.len() - i - 1) * 2,
        },
        None => Point {
            row: from.row,
            column: from.column + text.len() * 2,
        },
    }
}

fn lead(c: u16) -> bool {
    (0xd800..0xdc00).contains(&c)
}
fn trail(c: u16) -> bool {
    (0xdc00..0xe000).contains(&c)
}

/// Tree ID's text changed, the DEL code units at POS replaced by INS: the tree is told of the edit and parsed again
/// from itself, for KEY_LIMIT here and after that in the thread. Without a tree yet, the first parse's is told of it.
///
/// JS indices can fall between the halves of a surrogate pair, and tree-sitter, decoding a lead half, reads the
/// unit after it without counting it as looked at: a token ending at such an edit would be reused though its
/// character changed. So an edit is widened to whole characters first, by the lead half before it and the trail
/// half after it.
pub fn edit(id: u32, pos: usize, del: usize, ins: &[u16]) -> Result<(), String> {
    STATE.with_borrow_mut(|s| {
        s.collect();
        let p = s.trees.get_mut(&id).ok_or_else(|| format!("no syntax tree {id}"))?;
        let len = p.text.len();
        if pos > len || del > len - pos {
            return Err(format!(
                "synEdit: {del} deleted at {pos} goes past syntax tree {id}'s text of {len}"
            ));
        }
        let (mut pos, mut del, mut ins) = (pos, del, ins.to_vec());
        if pos > 0 && lead(p.text[pos - 1]) {
            pos -= 1;
            del += 1;
            ins.insert(0, p.text[pos]);
        }
        if pos + del < len && trail(p.text[pos + del]) {
            ins.push(p.text[pos + del]);
            del += 1;
        }
        let ins = &ins[..];
        let start_position = point(&p.text, pos);
        let edit = InputEdit {
            start_byte: pos * 2,
            old_end_byte: (pos + del) * 2,
            new_end_byte: (pos + ins.len()) * 2,
            start_position,
            old_end_position: past(start_position, &p.text[pos..pos + del]),
            new_end_position: past(start_position, ins),
        };
        Arc::make_mut(&mut p.text).splice(pos..pos + del, ins.iter().copied());
        if p.job.is_some() {
            p.since.push(edit);
        }
        let Some(tree) = &mut p.tree else {
            if p.job.is_some() {
                p.refused = false;
            } else if !p.refused {
                s.post(id, false); // There was no thread before.
            } // Else given up, and stays so.
            return Ok(());
        };
        tree.edit(&edit);
        p.behind = true;
        p.refused = false;
        let stop = after(s.key_limit);
        if let Some(tree) = parse_until(&p.grammar.language, &p.text, Some(tree), stop) {
            p.behind = false;
            s.replace(id, tree);
            s.post(id, true);
        } else if p.job.is_none_or(|j| j.check) {
            s.post(id, false);
        }
        // Else a reparse is on its way: its tree is told of this edit when it comes (collect).
        Ok(())
    })
}

/// Tree ID's captures of its grammar's KIND query between code units START and END (None: to the text's end),
/// and the query's capture names. The highlights are for drawing: they may come from a tree that is behind, and
/// there are none before the first parse is done.
pub fn query(
    id: u32,
    kind: &str,
    start: usize,
    end: Option<usize>,
) -> Result<(Vec<String>, Vec<Capture>), String> {
    STATE.with_borrow_mut(|s| {
        if kind != "highlights" {
            s.settle(id)?;
        }
        let p = s.trees.get(&id).ok_or(format!("no syntax tree {id}"))?;
        let q = p.grammar.query(kind)?;
        let end = end.unwrap_or(p.text.len()).min(p.text.len());
        let caps = match &p.tree {
            Some(tree) => captures(&q, tree, &p.text, start.min(end), end)?,
            None => Vec::new(),
        };
        Ok((
            q.capture_names().iter().map(|n| n.to_string()).collect(),
            caps,
        ))
    })
}

/// The extents of the named nodes of TREE that hold code units START..END, innermost first, out to the root,
/// each extent once (a node with its only child's extent is the same selection) and none empty. An empty range
/// is held by a node it is inside, not by one that ends at it. Found from the root down, a child at a time,
/// since a node's parent is itself found from the root.
pub fn holders(tree: &Tree, start: usize, end: usize) -> Vec<(usize, usize)> {
    let (s, e) = (start * 2, end * 2);
    let holds = |n: &Node| {
        n.start_byte() <= s
            && n.end_byte() >= e
            && n.end_byte() > n.start_byte()
            && (s < e || s < n.end_byte())
    };
    let mut out: Vec<(usize, usize)> = Vec::new();
    let mut cursor = tree.walk();
    let mut node = Some(tree.root_node()).filter(|n| holds(n));
    while let Some(n) = node {
        let span = (n.start_byte() / 2, n.end_byte() / 2);
        if n.is_named() && out.last() != Some(&span) {
            out.push(span);
        }
        node = n.children(&mut cursor).find(|c| holds(c));
    }
    out.reverse();
    out
}

/// Tree ID's named nodes holding code units START..END (holders), the range taken to the text's end.
pub fn nodes(id: u32, start: usize, end: usize) -> Result<Vec<(usize, usize)>, String> {
    STATE.with_borrow_mut(|s| {
        s.settle(id)?;
        let p = s.trees.get(&id).ok_or(format!("no syntax tree {id}"))?;
        let end = end.min(p.text.len());
        Ok(p.tree.as_ref().map_or(Vec::new(), |tree| holders(tree, start.min(end), end)))
    })
}

/// Forget tree ID: false when there was none.
pub fn free(id: u32) -> bool {
    STATE.with_borrow_mut(|s| {
        let Some(p) = s.trees.remove(&id) else { return false };
        if let Some(desk) = &s.desk {
            desk.lock().cancel(id, &desk.stop);
        }
        if p.behind {
            // What was drawn from it would keep the old colours.
            s.changed.push(id);
            crate::sys::wake_loop();
        }
        p.tree.into_iter().for_each(|tree| s.bury(tree));
        true
    })
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// The grammar bundle under test: EDWIN_TEST_GRAMMARS, which the package build sets to nix/grammars.nix's
    /// output (target/'s binary has no share/ beside it).
    pub(crate) fn bundle() -> PathBuf {
        let dir = std::env::var_os("EDWIN_TEST_GRAMMARS")
            .map(PathBuf::from)
            .expect("set EDWIN_TEST_GRAMMARS to a grammar bundle (nix build .#edwin-grammars)");
        assert!(
            dir.join("grammars.json").is_file(),
            "{} is no grammar bundle",
            dir.display()
        );
        dir
    }

    /// The tests that time a parse, or take a second or more of the machine, run one at a time, so that neither
    /// slows the other past its bound.
    pub(crate) fn heavy() -> std::sync::MutexGuard<'static, ()> {
        static HEAVY: std::sync::Mutex<()> = std::sync::Mutex::new(());
        HEAVY.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(crate) fn thread_cpu() -> Duration {
        let mut time = libc::timespec { tv_sec: 0, tv_nsec: 0 };
        // SAFETY: time is writable, and this clock reads the calling thread's CPU usage.
        assert_eq!(unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut time) }, 0);
        Duration::new(time.tv_sec as u64, time.tv_nsec as u32)
    }

    /// The tests of what comes after it wait for the first parse.
    fn parse(name: &str, text: Vec<u16>) -> Result<u32, String> {
        super::parse(name, text, true)
    }

    fn utf16(s: &str) -> Vec<u16> {
        s.encode_utf16().collect()
    }

    /// The text each capture of NAME covers in TEXT: (capture name, text).
    fn spans(names: &[&str], caps: &[Capture], text: &[u16]) -> Vec<(String, String)> {
        caps.iter()
            .map(|c| {
                (
                    names[c.capture as usize].to_string(),
                    String::from_utf16_lossy(&text[c.start..c.end]),
                )
            })
            .collect()
    }

    /// Per language of the bundle: a source, the root node's kind, and one capture its highlights give.
    const FIXTURES: &[(&str, &str, &str, &str, &str)] = &[
        (
            "rust",
            "fn main() { let x = 1; }\n",
            "source_file",
            "keyword",
            "let",
        ),
        (
            "nix",
            "{ x = let y = 1; in y; }\n",
            "source_code",
            "keyword",
            "let",
        ),
        (
            "go",
            "package main\nfunc main() { return }\n",
            "source_file",
            "keyword",
            "func",
        ),
        (
            "c",
            "int main(void) { return 0; }\n",
            "translation_unit",
            "keyword",
            "return",
        ),
        (
            "cpp",
            "class A { public: int f(); };\n",
            "translation_unit",
            "keyword",
            "class",
        ),
        (
            "java",
            "class A { void f() { return; } }\n",
            "program",
            "function.method",
            "f",
        ),
        (
            "c_sharp",
            "class A { void F() { return; } }\n",
            "compilation_unit",
            "keyword",
            "return",
        ),
        (
            "python",
            "def f(x):\n    return x\n",
            "module",
            "keyword",
            "def",
        ),
        (
            "javascript",
            "function f() { return 1; }\n",
            "program",
            "keyword",
            "function",
        ),
        (
            "typescript",
            "function f(x: number): number { return x; }\n",
            "program",
            "type.builtin",
            "number",
        ),
        (
            "tsx",
            "const a = <div>{x}</div>;\n",
            "program",
            "tag",
            "div",
        ),
        (
            "json",
            "{\"a\": [1, true, null]}\n",
            "document",
            "constant.builtin",
            "null",
        ),
        ("yaml", "a: 1\nb: [x, y]\n", "stream", "property", "b"),
        ("toml", "[a]\nb = \"c\"\n", "document", "string", "\"c\""),
        (
            "bash",
            "if true; then echo hi; fi\n",
            "program",
            "keyword",
            "then",
        ),
        (
            "hcl",
            "resource \"a\" \"b\" {\n  x = 1\n}\n",
            "config_file",
            "constant.numeric",
            "1",
        ),
        (
            "gdscript",
            "func f():\n\treturn 1\n",
            "source",
            "keyword.control.return",
            "return",
        ),
        (
            "just",
            "build:\n    cargo build\n",
            "source_file",
            "function",
            "build",
        ),
        (
            "meson",
            "project('a', 'c')\n",
            "source_file",
            "function",
            "project",
        ),
        (
            "nasm",
            "section .text\nmov eax, 1\n",
            "source_file",
            "constant.builtin",
            "eax",
        ),
        (
            "nginx",
            "server {\n    listen 80;\n}\n",
            "source_file",
            "keyword",
            "listen",
        ),
        (
            "typst",
            "= Title\n#let x = 1\n",
            "source_file",
            "markup.heading.1",
            "= Title",
        ),
    ];

    #[test]
    fn every_grammar_parses_and_queries_its_fixture() {
        let dir = bundle();
        let mut names: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.path().is_dir())
            .map(|e| e.file_name().into_string().unwrap())
            .collect();
        names.sort();
        let mut fixed: Vec<String> = FIXTURES.iter().map(|f| f.0.to_string()).collect();
        fixed.sort();
        assert_eq!(names, fixed, "a fixture for each grammar of the bundle");
        for &(name, src, root, capture, covers) in FIXTURES {
            let g = Grammar::load(&dir, name).unwrap_or_else(|e| panic!("{e}"));
            assert!(
                g.kinds().iter().any(|k| k == "highlights"),
                "{name}: {:?}",
                g.kinds()
            );
            let text = utf16(src);
            let tree = g.parse(&text).unwrap();
            let node = tree.root_node();
            assert_eq!(node.kind(), root, "{name}: {}", node.to_sexp());
            assert!(!node.has_error(), "{name}: {}", node.to_sexp());
            assert_eq!(
                node.end_byte() / 2,
                text.len(),
                "{name}: the tree covers the text"
            );
            for kind in g.kinds() {
                g.query(kind).unwrap_or_else(|e| panic!("{e}"));
            }
            let q = g.query("highlights").unwrap();
            let caps = captures(&q, &tree, &text, 0, text.len()).unwrap();
            let got = spans(q.capture_names(), &caps, &text);
            assert!(
                got.contains(&(capture.to_string(), covers.to_string())),
                "{name}: no {capture} on {covers:?} in {got:?}"
            );
            assert!(
                caps.windows(2).all(|w| w[0].start <= w[1].start),
                "{name}: in order"
            );
        }
    }

    /// Offsets are UTF-16 code units, as JS indexes its strings; predicates see the node's text as UTF-8.
    #[test]
    fn offsets_are_utf16_and_predicates_see_the_text() {
        let g = Grammar::load(&bundle(), "rust").unwrap();
        let src = "fn 𝔸() { let é = Foo; let x = é; }\n";
        let text = utf16(src);
        let tree = g.parse(&text).unwrap();
        assert!(
            !tree.root_node().has_error(),
            "{}",
            tree.root_node().to_sexp()
        );
        let q = g.query("highlights").unwrap();
        let caps = captures(&q, &tree, &text, 0, text.len()).unwrap();
        let got = spans(q.capture_names(), &caps, &text);
        // 𝔸 is two code units: Foo starts at JS index 18, not at its byte (20) or character (17) offset.
        let foo = caps
            .iter()
            .find(|c| q.capture_names()[c.capture as usize] == "constructor")
            .unwrap();
        assert_eq!((foo.start, foo.end), (18, 21));
        assert!(got.contains(&("function".into(), "𝔸".into())), "{got:?}");
        // #match? "^[A-Z]" holds for Foo and for neither é nor x.
        let constructors: Vec<_> = got.iter().filter(|(c, _)| c == "constructor").collect();
        assert_eq!(
            constructors,
            [&("constructor".to_string(), "Foo".to_string())]
        );
        // The node's text is its own characters, whole: what #eq? and an anchored #match? compare.
        let exact = Query::new(
            &g.language,
            "((identifier) @e (#eq? @e \"é\"))\n((identifier) @a (#match? @a \"^𝔸$\"))",
        )
        .unwrap();
        let caps = captures(&exact, &tree, &text, 0, text.len()).unwrap();
        let got = spans(exact.capture_names(), &caps, &text);
        assert_eq!(
            got,
            [("a", "𝔸"), ("e", "é"), ("e", "é")].map(|(c, t)| (c.into(), t.into()))
        );
        // A range keeps to the captures it overlaps: the second let statement alone.
        let second = src.encode_utf16().count() - "let x = é; }\n".encode_utf16().count();
        let caps = captures(&q, &tree, &text, second, text.len()).unwrap();
        let got = spans(q.capture_names(), &caps, &text);
        assert!(got.iter().all(|(c, _)| c != "constructor"), "{got:?}");
        assert!(got.contains(&("keyword".into(), "let".into())), "{got:?}");
    }

    #[test]
    fn bad_grammars_and_queries_fail_cleanly() {
        let dir = bundle();
        let scratch = std::env::temp_dir().join(format!("edwin-syntax-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&scratch);
        let make = |name: &str| {
            let d = scratch.join(name);
            std::fs::create_dir_all(d.join("queries")).unwrap();
            d
        };
        let err = |name: &str| Grammar::load(&scratch, name).err().unwrap();
        // Names that are not a grammar's: no path, no traversal, no other characters.
        for name in [
            "../rust",
            "rust/../rust",
            "/abs",
            "",
            "Rust",
            "a b",
            "rust\0",
        ] {
            assert!(
                Grammar::load(&dir, name)
                    .err()
                    .unwrap()
                    .starts_with("no grammar "),
                "{name:?}"
            );
        }
        assert_eq!(err("missing"), "no grammar missing");
        // A file that is no library.
        std::fs::write(make("text").join("parser.so"), "not a library").unwrap();
        assert!(
            err("text").starts_with("text's grammar does not load: "),
            "{}",
            err("text")
        );
        // A grammar's library under another name: its entry point is not there.
        std::os::unix::fs::symlink(
            dir.join("python/parser.so"),
            make("other").join("parser.so"),
        )
        .unwrap();
        assert_eq!(err("other"), "other's grammar has no tree_sitter_other");
        // ABI versions this tree-sitter does not read: a library whose language says 99, and one that says 12
        // (a TSLanguage starts with its ABI version).
        for (name, abi) in [("newabi", 99), ("oldabi", 12)] {
            let d = make(name);
            let c = d.join("lib.c");
            std::fs::write(
                &c,
                format!("static const unsigned v[64] = {{{abi}}};\nconst void *tree_sitter_{name}(void) {{ return v; }}\n"),
            )
            .unwrap();
            let cc = std::env::var("CC").unwrap_or_else(|_| "cc".into());
            let ok = std::process::Command::new(&cc)
                .args(["-shared", "-fPIC", "-o"])
                .arg(d.join("parser.so"))
                .arg(&c)
                .status()
                .unwrap_or_else(|e| {
                    panic!("{cc}: {e} (the test makes a library with a C compiler)")
                });
            assert!(ok.success());
            assert_eq!(
                err(name),
                format!("{name}'s grammar has ABI version {abi}; this tree-sitter reads {MIN_COMPATIBLE_LANGUAGE_VERSION} to {LANGUAGE_VERSION}")
            );
        }
        // A query that does not compile says where; a kind the bundle lacks is refused; a good one still works.
        let d = make("rust");
        std::os::unix::fs::symlink(dir.join("rust/parser.so"), d.join("parser.so")).unwrap();
        std::fs::write(
            d.join("queries/highlights.scm"),
            "(identifier) @x\n(no_such_node) @y\n",
        )
        .unwrap();
        std::fs::write(d.join("queries/locals.scm"), "(identifier) @x\n").unwrap();
        let g = Grammar::load(&scratch, "rust").unwrap();
        assert_eq!(g.kinds(), ["highlights", "locals"]);
        let e = g.query("highlights").err().unwrap();
        assert!(
            e.starts_with("rust's highlights.scm, line 2 column 2: "),
            "{e}"
        );
        assert_eq!(g.query("tags").err().unwrap(), "rust has no \"tags\" query");
        assert_eq!(g.query("../x").err().unwrap(), "rust has no \"../x\" query");
        assert_eq!(g.query("locals").unwrap().capture_names(), ["x"]);
        std::fs::remove_dir_all(&scratch).unwrap();
    }

    /// The package's layout: bin/edwin and share/edwin/grammars.
    #[test]
    fn the_bundle_is_found_beside_the_program() {
        use std::os::unix::ffi::OsStrExt;

        let temp = std::env::temp_dir().join(format!("edwin-syntax-exe-{}", std::process::id()));
        let root = temp.join(std::ffi::OsStr::from_bytes(b"raw-\xff"));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("bin")).unwrap();
        let exe = root.join("bin/edwin");
        assert_eq!(
            bundle_dir(&exe).err().unwrap(),
            "no tree-sitter grammars beside the program (share/edwin/grammars)"
        );
        std::fs::create_dir_all(root.join("share/edwin")).unwrap();
        std::os::unix::fs::symlink(bundle(), root.join("share/edwin/grammars")).unwrap();
        let dir = bundle_dir(&exe).unwrap();
        assert_eq!(dir, root.join("share/edwin/grammars"));
        assert!(Grammar::load(&dir, "rust").is_ok());
        std::fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn trees_are_kept_by_number_until_freed() {
        use_dir(&bundle());
        assert!(grammar("../python").is_err());
        let a = parse("python", utf16("x = 1\n")).unwrap();
        let b = parse("python", utf16("def f(): pass\n")).unwrap();
        assert_ne!(a, b);
        let (names, caps) = query(b, "highlights", 0, None).unwrap();
        assert!(caps
            .iter()
            .any(|c| names[c.capture as usize] == "keyword" && (c.start, c.end) == (0, 3)));
        // Past the end is the end; a start past the end gives nothing.
        assert_eq!(query(b, "highlights", 0, Some(1 << 30)).unwrap().1, caps);
        assert!(query(b, "highlights", 1 << 30, None).unwrap().1.is_empty());
        assert!(free(a));
        assert!(!free(a));
        assert_eq!(
            query(a, "highlights", 0, None).err().unwrap(),
            format!("no syntax tree {a}")
        );
        let mut kept = vec![b];
        while kept.len() < MAX_TREES {
            kept.push(parse("python", utf16("1\n")).unwrap());
        }
        assert_eq!(
            parse("python", utf16("1\n")).err().unwrap(),
            format!("too many syntax trees: at most {MAX_TREES} are kept at once")
        );
        assert!(free(kept.pop().unwrap()));
        kept.push(parse("python", utf16("1\n")).unwrap());
        for id in kept {
            assert!(free(id));
        }
    }

    /// The named nodes holding a range, innermost first, each extent once: the steps expreg grows by.
    #[test]
    fn the_nodes_holding_a_range_innermost_first() {
        use_dir(&bundle());
        let text = "{ a = [ 1 2 ]; }\n";
        let id = parse("nix", utf16(text)).unwrap();
        let at = |s: usize, e: usize| -> Vec<&str> {
            nodes(id, s, e)
                .unwrap()
                .into_iter()
                .map(|(s, e)| &text[s..e])
                .collect()
        };
        let one = text.find('1').unwrap();
        let steps = at(one, one + 1);
        assert_eq!(
            &steps[..4],
            ["1", "[ 1 2 ]", "a = [ 1 2 ];", "{ a = [ 1 2 ]; }"],
            "{steps:?}"
        );
        // Then the root, whatever it takes of the newline; no extent twice.
        assert!(steps.len() == 5 && steps[4].starts_with("{ a"), "{steps:?}");
        // A range over two siblings is held by their parent; an empty one by the node it is inside.
        assert_eq!(at(one, one + 3)[0], "[ 1 2 ]");
        assert_eq!(at(one, one)[0], "1");
        // Past the end is the end; a range in no node (the empty text's) has none.
        assert_eq!(nodes(id, 1 << 30, 1 << 30).unwrap(), vec![]);
        let empty = parse("nix", utf16("")).unwrap();
        assert_eq!(nodes(empty, 0, 0).unwrap(), vec![]);
        assert!(free(id) && free(empty));
        assert_eq!(
            nodes(id, 0, 1).err().unwrap(),
            format!("no syntax tree {id}")
        );
    }

    /// Once the parser reaches an expired deadline, its progress callback cancels the parse.
    #[test]
    fn a_parse_past_its_bound_stops() {
        let g = Grammar::load(&bundle(), "json").unwrap();
        let text = utf16(&format!("[{}1]", "[1,2,3],".repeat(1024)));
        let checks = Cell::new(0);
        let stop = || {
            checks.set(checks.get() + 1);
            checks.get() == 5
        };
        assert!(
            parse_until(&g.language, &text, None, stop).is_none(),
            "the parser ignored an expired deadline"
        );
        assert_eq!(checks.get(), 5, "the parser must run until the deadline expires");
        // One token to the end of a long text calls no progress: the reading stops it.
        let string = utf16(&format!("\"{}\"", "a".repeat(CHUNK * 20)));
        checks.set(0);
        assert!(parse_until(&g.language, &string, None, stop).is_none());
        assert_eq!(checks.get(), 5);
    }

    /// The text goes to the parser in pieces; a pair of surrogates at the edge of one is still one character.
    #[test]
    fn a_pair_at_the_edge_of_a_piece_is_one_character() {
        use_dir(&bundle());
        for pad in 0..3 {
            let name = "𝔸".repeat(CHUNK);
            let id = parse("python", utf16(&format!("{} = 1\n", "a".repeat(pad) + &name))).unwrap();
            kept(id, |tree, _| assert!(!tree.root_node().has_error(), "{pad}"));
            assert!(free(id));
        }
    }

    /* ---------- incremental reparse ---------- */

    /// Tree ID and its text, for a test to compare with a whole parse.
    fn kept<T>(id: u32, f: impl FnOnce(&Tree, &[u16]) -> T) -> T {
        STATE.with(|s| {
            let s = s.borrow();
            let p = &s.trees[&id];
            f(p.tree.as_ref().unwrap(), &p.text)
        })
    }

    /// Where trees A and B first differ, node by node in preorder: kind, field, extent in bytes and in points, and
    /// the named, error and missing flags. None when they are the same tree.
    fn differ(a: &Tree, b: &Tree) -> Option<String> {
        let key = |c: &tree_sitter::TreeCursor| {
            let n = c.node();
            format!(
                "{} {:?} {:?} {:?}-{:?} named {} error {} missing {}",
                n.kind(),
                c.field_name(),
                n.byte_range(),
                n.start_position(),
                n.end_position(),
                n.is_named(),
                n.is_error(),
                n.is_missing()
            )
        };
        let (mut x, mut y) = (a.walk(), b.walk());
        loop {
            if key(&x) != key(&y) {
                return Some(format!("{} against {}", key(&x), key(&y)));
            }
            let down = x.goto_first_child();
            if down != y.goto_first_child() {
                return Some(format!("children differ: {} against {}", key(&x), key(&y)));
            }
            if down {
                continue;
            }
            loop {
                let next = x.goto_next_sibling();
                if next != y.goto_next_sibling() {
                    return Some(format!("siblings differ: {} against {}", key(&x), key(&y)));
                }
                if next {
                    break;
                }
                if !x.goto_parent() {
                    return None;
                }
                y.goto_parent();
            }
        }
    }

    /// A seeded xorshift: the same edits on every run.
    struct Rng(u64);
    impl Rng {
        fn below(&mut self, n: usize) -> usize {
            let mut x = self.0;
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            self.0 = x;
            (x % n.max(1) as u64) as usize
        }
    }

    /// Per grammar, a source the random edits start from; the scanners (Python's indentation, Bash's heredocs,
    /// YAML's blocks) are among them.
    const SOURCES: &[(&str, &str)] = &[
        (
            "rust",
            "// é 𝔸\nfn main() {\n    let x = vec![1, 2];\n    for y in &x {\n        println!(\"{y} é\");\n    }\n}\n\nstruct A { b: u8 }\n",
        ),
        (
            "python",
            "def f(x):\n    if x:\n        return [x, 'é']\n    else:\n        pass\n\nclass A:\n    y = \"\"\"𝔸\n doc\"\"\"\n",
        ),
        (
            "bash",
            "for f in *.txt; do\n  echo \"$f é\"\ndone\ncat <<EOF\nhello $USER\nEOF\nif [ -n \"$x\" ]; then x=1; fi\n",
        ),
        (
            "yaml",
            "a: 1\nb:\n  - x\n  - 'é'\nc: |\n  block 𝔸\n  text\nd: {e: f}\n",
        ),
        (
            "nix",
            "{ pkgs, ... }:\nlet\n  x = \"é ${pkgs.hello}\";\nin {\n  y = [ 1 2 ];\n  z = ''\n    𝔸\n  '';\n}\n",
        ),
        (
            "json",
            "{\"a\": [1, 2.5, true, null],\n \"b\": {\"c\": \"é 𝔸\"}}\n",
        ),
        (
            "javascript",
            "function f(a, b) {\n  return `é ${a}` + b;\n}\nconst o = { x: [1, 2], y: /re/g };\n",
        ),
        (
            "c",
            "#include <stdio.h>\nint main(void) {\n  /* é */\n  printf(\"%d\\n\", 1);\n  return 0;\n}\n",
        ),
    ];

    /// What the random edits insert: tokens, brackets and quotes that open and close, line breaks and indentation,
    /// characters of two and four bytes, and a lone half of a surrogate pair (JS indices can split a pair).
    const PIECES: &[&str] = &[
        " ", "\n", "\n    ", "\t", "(", ")", "{", "}", "[", "]", "\"", "'", "`", ";", ",", ":",
        "=", "x", "foo", "1", "#", "//", "/*", "*/", "-", "é", "𝔸", "${", "EOF", "do", "let", "in",
        "''",
    ];

    /// Random edits through edit(), each compared with a whole parse of the same text. TEXT's tree must equal the
    /// whole parse's whenever that has no error; where both hold an error the two may recover differently (as
    /// tree-sitter's own corpus tests allow), so those are counted, and the edits are then undone one by one, which
    /// must bring back the very tree of the source.
    fn random_edits(name: &str, src: &str, seed: u64, rounds: usize) -> (usize, usize) {
        use_dir(&bundle());
        timing(PARSE_LIMIT, QUIET);
        let g = grammar(name).unwrap();
        let source = utf16(src);
        let first = g.parse(&source).unwrap();
        assert!(
            !first.root_node().has_error(),
            "{name}: {}",
            first.root_node().to_sexp()
        );
        let id = parse(name, source.clone()).unwrap();
        let mut rng = Rng(seed);
        let mut text = source.clone();
        let mut undo: Vec<(usize, usize, Vec<u16>)> = Vec::new();
        let (mut same, mut recovered) = (0, 0);
        let mut check = |text: &[u16], what: &str| {
            kept(id, |tree, kept| {
                assert_eq!(kept, text, "{name}: the kept text");
                let whole = g.parse(text).unwrap();
                // The points edit() gives are tree-sitter's own.
                let mut c = whole.walk();
                'nodes: loop {
                    let n = c.node();
                    assert_eq!(
                        point(text, n.start_byte() / 2),
                        n.start_position(),
                        "{name}: {n:?}"
                    );
                    assert_eq!(
                        point(text, n.end_byte() / 2),
                        n.end_position(),
                        "{name}: {n:?}"
                    );
                    if c.goto_first_child() {
                        continue;
                    }
                    while !c.goto_next_sibling() {
                        if !c.goto_parent() {
                            break 'nodes;
                        }
                    }
                }
                match differ(tree, &whole) {
                    None => same += 1,
                    Some(d) if whole.root_node().has_error() && tree.root_node().has_error() => {
                        let _ = d;
                        recovered += 1
                    }
                    Some(d) => panic!(
                        "{name}, seed {seed}, after {what}: {d}\ntext {:?}\nincremental {}\nwhole       {}",
                        String::from_utf16_lossy(text),
                        tree.root_node().to_sexp(),
                        whole.root_node().to_sexp()
                    ),
                }
            })
        };
        let apply =
            |text: &mut Vec<u16>, undo: &mut Vec<_>, pos: usize, del: usize, ins: Vec<u16>| {
                edit(id, pos, del, &ins).unwrap();
                let old: Vec<u16> = text.splice(pos..pos + del, ins.iter().copied()).collect();
                undo.push((pos, ins.len(), old));
            };
        for round in 0..rounds {
            let len = text.len();
            let pos = rng.below(len + 1);
            match rng.below(6) {
                // Retype a line: delete it, then insert it again a code unit at a time.
                0 => {
                    let start = text[..pos]
                        .iter()
                        .rposition(|&c| c == LF)
                        .map_or(0, |i| i + 1);
                    let end = text[pos..]
                        .iter()
                        .position(|&c| c == LF)
                        .map_or(len, |i| pos + i);
                    let line = text[start..end].to_vec();
                    apply(&mut text, &mut undo, start, end - start, vec![]);
                    check(&text, "deleting a line");
                    for (i, &c) in line.iter().enumerate() {
                        apply(&mut text, &mut undo, start + i, 0, vec![c]);
                        check(&text, "retyping");
                    }
                }
                // A lone half of a surrogate pair.
                1 => apply(&mut text, &mut undo, pos, 0, vec![0xd835]),
                // Delete, insert or replace up to a few pieces.
                k => {
                    let del = if k == 2 {
                        0
                    } else {
                        rng.below(12).min(len - pos)
                    };
                    let ins: Vec<u16> = if k == 3 {
                        vec![]
                    } else {
                        (0..1 + rng.below(3))
                            .flat_map(|_| utf16(PIECES[rng.below(PIECES.len())]))
                            .collect()
                    };
                    apply(&mut text, &mut undo, pos, del, ins);
                }
            }
            check(&text, &format!("round {round}"));
        }
        while let Some((pos, del, ins)) = undo.pop() {
            edit(id, pos, del, &ins).unwrap();
            text.splice(pos..pos + del, ins);
            check(&text, "undoing");
        }
        assert_eq!(text, source);
        kept(id, |tree, _| {
            assert_eq!(
                differ(tree, &first),
                None,
                "{name}: the source's tree again"
            )
        });
        assert!(free(id));
        (same, recovered)
    }

    /// The property: after random edits, the incremental tree is the tree a whole parse gives.
    #[test]
    fn incremental_trees_equal_whole_parses_after_random_edits() {
        let _alone = heavy();
        for &(name, src) in SOURCES {
            let (mut same, mut recovered) = (0, 0);
            for seed in 1..=8u64 {
                let (s, r) = random_edits(name, src, seed.wrapping_mul(0x9e37_79b9_7f4a_7c15), 60);
                same += s;
                recovered += r;
            }
            eprintln!("{name}: {same} edits gave the whole parse's tree, {recovered} recovered from an error otherwise");
            assert!(
                same > 10 * recovered,
                "{name}: {same} the same, {recovered} not"
            );
        }
    }

    /* ---------- the parser thread ---------- */

    /// No key's parse finishes: the thread does them all.
    const NO_TIME: Duration = Duration::ZERO;
    const HOUR: Duration = Duration::from_secs(3600);

    pub(crate) fn timing(key: Duration, quiet: Duration) {
        STATE.with_borrow_mut(|s| (s.key_limit, s.quiet) = (key, quiet));
    }

    /// The thread's desk, started with a job for a tree that is freed again.
    fn desk() -> Arc<Desk> {
        let id = parse("json", utf16("1")).unwrap();
        edit(id, 0, 0, &utf16("1")).unwrap();
        assert!(free(id));
        settled();
        STATE.with_borrow(|s| s.desk.clone().unwrap())
    }

    fn until(what: &str, mut done: impl FnMut() -> bool) {
        let late = after(Duration::from_secs(60));
        while !done() {
            assert!(!late(), "{what}: not within a minute");
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    /// Wait until the thread has nothing more to do for any tree; what settled told meanwhile.
    fn rest() -> Vec<u32> {
        let mut told = Vec::new();
        until("the thread's work", || {
            told.extend(settled());
            STATE.with_borrow(|s| s.trees.values().all(|p| p.job.is_none()))
        });
        told
    }

    fn assert_whole(id: u32, what: &str) {
        let grammar = STATE.with_borrow(|s| s.trees[&id].grammar.clone());
        kept(id, |tree, text| {
            if let Some(d) = differ(tree, &grammar.parse(text).unwrap()) {
                panic!("{what}: {d}\n{:?}", String::from_utf16_lossy(text));
            }
        });
    }

    /// The texts of tree ID's nodes of KIND, as its text is now.
    fn texts(id: u32, kind: &str) -> Vec<String> {
        kept(id, |tree, text| {
            let (mut c, mut out) = (tree.walk(), Vec::new());
            loop {
                let n = c.node();
                if n.kind() == kind {
                    out.push(String::from_utf16_lossy(
                        &text[n.start_byte() / 2..n.end_byte() / 2],
                    ));
                }
                if c.goto_first_child() {
                    continue;
                }
                while !c.goto_next_sibling() {
                    if !c.goto_parent() {
                        return out;
                    }
                }
            }
        })
    }

    /// In Go a letter typed after the package's name and deleted left a wrong tree of the correct text.
    #[test]
    fn a_key_taken_back_leaves_the_whole_parses_tree() {
        use_dir(&bundle());
        timing(PARSE_LIMIT, NO_TIME);
        let text = "package p\n\nfunc f() {\n\tseen := make(map[string]bool)\n\tnames := list.Of[core.Name]()\n\tfor _, r := range all {\n\t\tif seen[r.ID] {\n\t\t\tnames.Add(join(r.Name))\n\t\t}\n\t}\n}\n";
        let id = parse("go", utf16(text)).unwrap();
        edit(id, 14, 0, &utf16("x")).unwrap();
        edit(id, 14, 1, &[]).unwrap();
        let told = rest();
        eprintln!("go: replaced {} times", told.len());
        assert_whole(id, "go");
    }

    /// Whatever is typed while the thread parses, once it rests every tree is the whole parse's, with an error in
    /// the text or without.
    #[test]
    fn at_rest_every_tree_is_the_whole_parses() {
        let _alone = heavy();
        use_dir(&bundle());
        for &(name, src, ..) in FIXTURES {
            let src = SOURCES.iter().find(|s| s.0 == name).map_or(src, |s| s.1);
            let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
            let id = parse(name, utf16(&src.repeat(20))).unwrap();
            for round in 0..12 {
                timing(if round % 3 == 0 { KEY_LIMIT } else { NO_TIME }, NO_TIME);
                for _ in 0..rng.below(20) {
                    let len = kept(id, |_, text| text.len());
                    let pos = rng.below(len + 1);
                    let del = rng.below(8).min(len - pos);
                    edit(id, pos, del, &utf16(PIECES[rng.below(PIECES.len())])).unwrap();
                    // A tree told of edits is asked for colours as it is.
                    query(id, "highlights", 0, None).unwrap();
                    match rng.below(4) {
                        0 => drop(settled()),
                        1 => std::thread::sleep(Duration::from_micros(300)),
                        _ => (),
                    }
                }
                rest();
                assert_whole(id, &format!("{name}, round {round}"));
            }
            assert!(free(id));
        }
    }

    /// Keys, their undo and another writer's edits while the thread parses: a tree that counts as up to date is never
    /// that of an older text. Every number of a list is one node, so a stale tree shows as a wrong list. Every 100 steps
    /// the text is opened again, so that many edits fall in its first parse.
    #[test]
    fn a_late_tree_never_passes_for_the_text_of_now() {
        let _alone = heavy();
        use_dir(&bundle());
        timing(NO_TIME, Duration::from_millis(1));
        let mut now: Vec<String> = (0..4000).map(|i| i.to_string()).collect();
        let open = |now: &[String]| super::parse("json", utf16(&format!("[{},0]", now.join(","))), false).unwrap();
        let mut id = open(&now);
        let place = |list: &[String], i: usize| 1 + list[..i].iter().map(|n| n.len() + 1).sum::<usize>();
        let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
        let mut undo: Vec<(usize, Option<String>)> = Vec::new();
        let (mut late, mut exact, mut first) = (0, 0, 0);
        for step in 0..3000 {
            if step % 100 == 0 {
                assert!(free(id));
                id = open(&now);
            }
            let i = rng.below(now.len());
            // None: the number at I goes; else this one comes before it.
            let (i, ins) = match rng.below(4) {
                0 if !undo.is_empty() => undo.pop().unwrap(),
                1 if now.len() > 3900 => (i, None),
                _ => (i, Some((10_000 + step).to_string())),
            };
            let at = place(&now, i);
            let back = match ins {
                Some(n) => {
                    edit(id, at, 0, &utf16(&format!("{n},"))).unwrap();
                    now.insert(i, n);
                    None
                }
                None => {
                    edit(id, at, now[i].len() + 1, &[]).unwrap();
                    Some(now.remove(i))
                }
            };
            undo.push((i, back));
            if rng.below(3) == 0 {
                undo.clear(); // The edits after another writer's do not undo by their places.
            }
            if rng.below(8) == 0 {
                std::thread::sleep(Duration::from_micros(rng.below(4000) as u64));
            }
            settled();
            if rng.below(10) == 0 {
                nodes(id, at, at).unwrap();
            }
            if STATE.with_borrow(|s| s.trees[&id].tree.is_none()) {
                first += 1;
            }
            if STATE.with_borrow(|s| s.trees[&id].behind) {
                late += 1;
                continue;
            }
            exact += 1;
            let mut told = texts(id, "number");
            assert_eq!(told.pop().unwrap(), "0");
            assert!(told == now, "step {step}: the tree is of an older text");
        }
        assert!(late > 100 && exact > 100 && first > 30, "{late} steps behind, {first} without a tree, {exact} up to date");
        rest();
        assert_whole(id, "at rest");
        assert!(free(id));
    }

    /// Edits while the thread parses: its tree has them at their places when it is taken over, before the next
    /// parse, and no edit nor command waits for the thread.
    #[test]
    fn edits_during_a_parse_are_told_to_its_tree() {
        use_dir(&bundle());
        let desk = desk();
        timing(NO_TIME, HOUR);
        let id = parse("python", utf16("aa = 1\nb = 2\nc = 3\n")).unwrap();
        let gate = desk.gate.lock().unwrap();
        edit(id, 11, 0, &utf16("'é' + ")).unwrap();
        until("the parse", || desk.lock().running.is_some());
        edit(id, 0, 0, &utf16("x = 7\n")).unwrap(); // before the place
        edit(id, 7, 0, &utf16("yy")).unwrap();
        let end = kept(id, |_, text| text.len());
        edit(id, end, 0, &utf16("d = 4\n")).unwrap(); // and after it
        edit(id, end - 2, 1, &utf16("55")).unwrap();
        assert!(settled().is_empty());
        assert!(texts(id, "string").is_empty(), "drawn from the old tree");
        assert_eq!(texts(id, "integer"), ["1", "2", "55"]);
        drop(gate);
        until("its tree", || !desk.lock().done.is_empty());
        let gate = desk.gate.lock().unwrap();
        assert_eq!(settled(), [id]);
        assert_eq!(texts(id, "string"), ["'é'"]);
        assert_eq!(texts(id, "integer"), ["1", "2", "55"]);
        assert_eq!(texts(id, "identifier"), ["ayya", "b", "c"]);
        // A command does not take the tree that is behind.
        assert!(nodes(id, 0, 1).unwrap().contains(&(0, 5)));
        assert_whole(id, "after a command");
        assert_eq!(settled(), [id]);
        drop(gate);
    }

    #[test]
    fn a_tree_freed_during_its_parse_is_forgotten() {
        use_dir(&bundle());
        let desk = desk();
        timing(NO_TIME, HOUR);
        let id = parse("python", utf16("a = 1\n")).unwrap();
        let gate = desk.gate.lock().unwrap();
        edit(id, 0, 0, &utf16("b")).unwrap();
        until("the parse", || desk.lock().running.is_some());
        assert!(free(id));
        assert!(desk.stop.load(Ordering::Relaxed) && desk.lock().running.is_none());
        let other = parse("python", utf16("c = 1\n")).unwrap();
        edit(other, 0, 0, &utf16("d")).unwrap();
        drop(gate);
        until("the other's tree", || !desk.lock().done.is_empty());
        assert_eq!(settled(), [id, other], "what the freed tree coloured is drawn again too");
        assert_whole(other, "the other tree");
    }

    /// A tree the thread has finished waits for settled, unless the query needs it: a command's queries read one tree.
    #[test]
    fn a_tree_up_to_date_changes_only_between_commands() {
        use_dir(&bundle());
        let desk = desk();
        timing(PARSE_LIMIT, HOUR);
        let id = parse("python", utf16("a = 1\n")).unwrap();
        edit(id, 0, 0, &utf16("b")).unwrap();
        let before = nodes(id, 0, 1).unwrap();
        let number = STATE.with_borrow(|s| s.trees[&id].job.unwrap().number);
        let tree = Some(grammar("python").unwrap().parse(&utf16("f(x)\n")).unwrap());
        desk.lock().done.push(Done { id, number, tree, late: false });
        assert_eq!(nodes(id, 0, 1).unwrap(), before);
        assert_eq!(settled(), [id]);
        assert_ne!(nodes(id, 0, 1).unwrap(), before);
    }

    /// Freeing trees never keeps a reparse waiting.
    #[test]
    fn a_reparse_has_its_turn_among_trees_to_free() {
        use_dir(&bundle());
        let desk = desk();
        timing(NO_TIME, HOUR);
        let spare = grammar("json").unwrap().parse(&utf16("1")).unwrap();
        let id = parse("python", utf16("a = 1\n")).unwrap();
        let over = Arc::new(AtomicBool::new(false));
        let (theirs, end) = (desk.clone(), over.clone());
        let feeder = std::thread::spawn(move || {
            while !end.load(Ordering::Relaxed) {
                let mut p = theirs.lock();
                if p.dead.is_empty() {
                    p.dead.push(spare.clone());
                }
            }
        });
        edit(id, 0, 0, &utf16("b")).unwrap();
        until("its tree", || !desk.lock().done.is_empty());
        over.store(true, Ordering::Relaxed);
        feeder.join().unwrap();
        assert_eq!(settled(), [id]);
    }

    /// The thread holds one job a tree however much is typed in however many trees.
    #[test]
    fn the_newest_state_of_a_tree_is_the_only_one_waiting() {
        use_dir(&bundle());
        let desk = desk();
        timing(NO_TIME, HOUR);
        let gate = desk.gate.lock().unwrap();
        let ids: Vec<u32> = (0..MAX_TREES)
            .map(|_| parse("json", utf16("[1]")).unwrap())
            .collect();
        for _ in 0..3 {
            for &id in &ids {
                edit(id, 1, 0, &utf16("2,")).unwrap();
            }
        }
        assert!(desk.lock().jobs.len() <= MAX_TREES);
        drop(gate);
        until("the reparses", || {
            settled();
            STATE.with_borrow(|s| s.trees.values().all(|p| !p.behind))
        });
        // Each waits for its whole parse until nothing was typed for an hour.
        assert_eq!(desk.lock().jobs.len(), MAX_TREES);
        assert!(desk.lock().running.is_none());
        for id in ids {
            assert_whole(id, "one of many");
            assert!(free(id));
        }
        assert!(desk.lock().jobs.is_empty());
    }

    /// A key stops a whole parse, another tree's too, which then comes again.
    #[test]
    fn a_whole_parse_makes_way_for_keys() {
        use_dir(&bundle());
        let desk = desk();
        timing(PARSE_LIMIT, NO_TIME);
        let [a, b] = [(); 2].map(|_| parse("json", utf16("[1]")).unwrap());
        let gate = desk.gate.lock().unwrap();
        edit(a, 1, 0, &utf16("2,")).unwrap();
        until("the whole parse", || desk.lock().running.is_some());
        timing(PARSE_LIMIT, HOUR);
        edit(b, 1, 0, &utf16("2,")).unwrap();
        assert!(desk.stop.load(Ordering::Relaxed));
        drop(gate);
        until("both to wait", || desk.lock().jobs.len() == 2);
        timing(PARSE_LIMIT, NO_TIME);
        edit(b, 1, 0, &utf16("3,")).unwrap();
        rest();
        assert_whole(a, "a");
        assert_whole(b, "b");
    }

    /// Where no parse comes to an end the tree stays, the colours with it; commands fail, and the next edit tries
    /// again.
    #[test]
    fn a_tree_whose_parses_all_take_too_long_is_kept() {
        use_dir(&bundle());
        let desk = desk();
        timing(NO_TIME, NO_TIME);
        let id = parse("python", utf16("a = 1\n")).unwrap();
        let gate = desk.gate.lock().unwrap();
        edit(id, 0, 0, &utf16("b")).unwrap();
        until("the parse", || desk.lock().running.is_some());
        let number = STATE.with_borrow_mut(|s| {
            let p = s.trees.get_mut(&id).unwrap();
            p.refused = true;
            p.job.unwrap().number
        });
        desk.lock().running = None;
        desk.lock().done.push(Done { id, number, tree: None, late: true });
        assert!(settled().is_empty());
        drop(gate);
        let error = "parsing python took over 1000 ms";
        assert_eq!(nodes(id, 0, 1).err().unwrap(), error);
        assert_eq!(query(id, "tags", 0, None).err().unwrap(), error);
        assert!(!query(id, "highlights", 0, None).unwrap().1.is_empty());
        assert!(desk.lock().jobs.is_empty(), "not tried again by itself");
        edit(id, 0, 0, &utf16("c")).unwrap();
        assert!(!nodes(id, 0, 1).unwrap().is_empty());
        rest();
        assert_whole(id, "after the next edit");
    }

    /* ---------- the first parse ---------- */

    /// Whether tree ID is there yet.
    fn there(id: u32) -> bool {
        STATE.with_borrow(|s| s.trees[&id].tree.is_some())
    }

    /// What the key's try is enough for has its highlights at once; the rest has none until the thread is done, which is
    /// told once. A whole parse needs no second one to compare with, so nothing is left to do.
    #[test]
    fn a_first_parse_too_long_for_a_key_goes_on_in_the_thread() {
        use_dir(&bundle());
        let desk = desk();
        timing(PARSE_LIMIT, NO_TIME);
        let small = super::parse("python", utf16("a = 1\n"), false).unwrap();
        assert!(!query(small, "highlights", 0, None).unwrap().1.is_empty());
        assert!(settled().is_empty());
        timing(NO_TIME, NO_TIME);
        let gate = desk.gate.lock().unwrap();
        let id = super::parse("python", utf16("a = 1\n"), false).unwrap();
        let (names, caps) = query(id, "highlights", 0, None).unwrap();
        assert!(!names.is_empty() && caps.is_empty() && settled().is_empty());
        drop(gate);
        assert_eq!(rest(), [id]);
        assert_eq!(query(id, "highlights", 0, None), query(small, "highlights", 0, None));
        assert!(settled().is_empty() && desk.lock().jobs.is_empty());
    }

    #[test]
    fn edits_during_a_first_parse_are_told_to_its_tree() {
        use_dir(&bundle());
        let desk = desk();
        timing(NO_TIME, HOUR);
        let gate = desk.gate.lock().unwrap();
        let id = super::parse("python", utf16("aa = 1\nb = 2\n"), false).unwrap();
        until("the parse", || desk.lock().running.is_some());
        edit(id, 0, 0, &utf16("x = 7\n")).unwrap();
        edit(id, 6, 1, &[]).unwrap();
        assert!(settled().is_empty() && !there(id));
        drop(gate);
        until("its tree", || !desk.lock().done.is_empty());
        let gate = desk.gate.lock().unwrap();
        assert_eq!(settled(), [id]);
        assert_eq!(texts(id, "identifier"), ["a", "b"], "the first text's nodes, where they are now");
        drop(gate);
        assert_eq!(rest_until_whole(id), [id]);
        assert_eq!(texts(id, "identifier"), ["x", "a", "b"]);
        // Before the parse has begun, too: it is of the text as it was then, or none.
        let gate = desk.gate.lock().unwrap();
        let [a, b] = [(); 2].map(|_| super::parse("python", utf16("a = 1\n"), false).unwrap());
        for id in [a, b] {
            edit(id, 0, 0, &utf16("x = 7\n")).unwrap();
        }
        drop(gate);
        until("both", || {
            settled();
            STATE.with_borrow(|s| s.trees.values().all(|p| !p.behind))
        });
        assert_whole(a, "a");
        assert_whole(b, "b");
    }

    /// What settled told until tree ID is up to date.
    fn rest_until_whole(id: u32) -> Vec<u32> {
        let mut told = Vec::new();
        until("the tree", || {
            told.extend(settled());
            STATE.with_borrow(|s| !s.trees[&id].behind)
        });
        assert_whole(id, "at rest");
        told
    }

    #[test]
    fn a_text_freed_during_its_first_parse_leaves_nothing() {
        use_dir(&bundle());
        let desk = desk();
        timing(NO_TIME, HOUR);
        let gate = desk.gate.lock().unwrap();
        let [running, waiting] = [(); 2].map(|_| {
            let id = super::parse("python", utf16("a = 1\n"), false).unwrap();
            until("the parse", || desk.lock().running.is_some());
            id
        });
        let text = STATE.with_borrow(|s| Arc::downgrade(&s.trees[&running].text));
        assert!(free(waiting) && free(running));
        assert!(desk.stop.load(Ordering::Relaxed) && desk.lock().running.is_none() && desk.lock().jobs.is_empty());
        drop(gate);
        until("the text's end", || text.upgrade().is_none());
        settled();
        assert!(settled().is_empty() && STATE.with_borrow(|s| s.trees.is_empty()));
    }

    /// The error a command gets for a text whose parse takes over PARSE_LIMIT, once; then the thread's tree serves it.
    #[test]
    fn a_command_waits_for_a_first_parse_no_longer_than_its_bound() {
        let _alone = heavy();
        use_dir(&bundle());
        let desk = desk();
        timing(NO_TIME, HOUR);
        let id = super::parse("json", utf16("[1]"), false).unwrap();
        assert!(!nodes(id, 1, 2).unwrap().is_empty(), "a short one is done at once");
        let c = grammar("c").unwrap();
        let mut text = utf16(&BLOCKS[1].1.repeat(4000));
        while c.parse(&text).is_ok() {
            text.extend_from_within(..);
        }
        text.extend_from_within(..); // Over the limit at a lower load too.
        let gate = desk.gate.lock().unwrap();
        let id = super::parse("c", text, false).unwrap();
        let error = "parsing c took over 1000 ms";
        let start = Instant::now();
        assert_eq!(nodes(id, 0, 1).err().unwrap(), error);
        assert!(start.elapsed() < PARSE_LIMIT * 2, "{:?}", start.elapsed());
        let start = thread_cpu();
        assert_eq!(query(id, "tags", 0, None).err().unwrap(), error);
        assert!(thread_cpu() - start < PARSE_LIMIT / 10, "it does not wait twice");
        drop(gate);
        until("the tree", || settled() == [id]);
        assert!(!nodes(id, 0, 1).unwrap().is_empty());
    }

    /// The text shown last does not wait for all those opened before it.
    #[test]
    fn the_newest_first_parse_comes_first() {
        use_dir(&bundle());
        let desk = desk();
        timing(NO_TIME, HOUR);
        let gate = desk.gate.lock().unwrap();
        let running = super::parse("json", utf16("[0]"), false).unwrap();
        until("the parse", || desk.lock().running.is_some());
        let mut ids: Vec<u32> = (0..20).map(|_| super::parse("json", utf16("[1]"), false).unwrap()).collect();
        drop(gate);
        until("all", || desk.lock().done.len() == 21);
        ids.push(running);
        ids.rotate_right(1);
        ids[1..].reverse();
        assert_eq!(settled(), ids);
    }

    /// A first parse the thread stopped at its limit is over: no edit begins it again, no command waits for it.
    #[test]
    fn a_first_parse_given_up_is_not_tried_again() {
        use_dir(&bundle());
        let desk = desk();
        timing(NO_TIME, NO_TIME);
        let gate = desk.gate.lock().unwrap();
        let id = super::parse("python", utf16("a = 1\n"), false).unwrap();
        until("the parse", || desk.lock().running.is_some());
        edit(id, 0, 0, &utf16("b")).unwrap();
        let number = STATE.with_borrow(|s| s.trees[&id].job.unwrap().number);
        desk.lock().running = None;
        desk.lock().done.push(Done { id, number, tree: None, late: true });
        drop(gate);
        for _ in 0..3 {
            assert!(settled().is_empty());
            assert!(query(id, "highlights", 0, None).unwrap().1.is_empty());
            assert_eq!(nodes(id, 0, 1).err().unwrap(), "parsing python took over 1000 ms");
            edit(id, 0, 0, &utf16("c")).unwrap();
            assert!(desk.lock().jobs.is_empty() && STATE.with_borrow(|s| s.trees[&id].job.is_none()));
        }
        assert!(free(id));
    }

    /// Per grammar of the budget tests (and natives.rs's), ten lines of source that the test repeats to 10,000, and where in them a
    /// character is typed (inside an identifier, so the text stays without an error).
    pub(crate) const BLOCKS: &[(&str, &str, &str)] = &[
        (
            "rust",
            "fn f(x: u32) -> u32 {\n    let y = x * 2; // é\n    if y > 3 {\n        return y;\n    }\n    match x {\n        0 => 1,\n        _ => x + g(\"𝔸\").len() as u32,\n    }\n}\n",
            "return y",
        ),
        (
            "c",
            "int f(int x) {\n  int y = x * 2; /* é */\n  if (y > 3) {\n    return y;\n  }\n  for (int i = 0; i < x; i++) {\n    printf(\"%d 𝔸\", i);\n  }\n  return y;\n}\n",
            "return y",
        ),
        (
            "javascript",
            "function f(x) {\n  const y = x * 2; // é\n  if (y > 3) {\n    return y;\n  }\n  for (const i of [1, 2]) {\n    console.log(i, \"𝔸\");\n  }\n  return { a: y };\n}\n",
            "return y",
        ),
        (
            "nix",
            "{\n  a = x: x * 2; # é\n  b = if c then 3 else 4;\n  d = [ 1 2 ];\n  e = \"𝔸 ${f}\";\n  g = let h = 1; in h;\n  i = {\n    j = k.l;\n  };\n}\n",
            "in h",
        ),
        (
            "python",
            "def f(x):\n    y = x * 2  # é\n    if y > 3:\n        return y\n    for i in range(x):\n        print(i, \"𝔸\")\n    return [\n        y,\n    ]\n\n",
            "return y",
        ),
    ];

    /// Compare edit plus incremental reparse of 10,000 lines with a whole parse on the same thread.
    /// Python's top-level repetition and scanner state limit reuse, but it must still beat a full parse
    /// by at least a factor of two. This workload runs on request with `-- --ignored keystroke_in_10000_lines`.
    #[test]
    #[ignore]
    fn a_keystroke_in_10000_lines_reparses_within_its_budget() {
        let _alone = heavy();
        use_dir(&bundle());
        timing(PARSE_LIMIT, QUIET);
        let median = |mut v: Vec<Duration>| {
            v.sort();
            v[v.len() / 2]
        };
        for &(name, block, word) in BLOCKS {
            assert_eq!(block.lines().count(), 10);
            let text = utf16(&block.repeat(1000));
            let g = grammar(name).unwrap();
            assert!(!g.parse(&text).unwrap().root_node().has_error(), "{name}");
            let id = parse(name, text.clone()).unwrap();
            for (place, block_no) in [("first", 0), ("middle", 500), ("last", 999)] {
                let at = block_no * block.encode_utf16().count()
                    + block[..block.find(word).unwrap()].encode_utf16().count()
                    + word.encode_utf16().count();
                let (mut key, mut whole) = (Duration::MAX, Duration::MAX);
                for _ in 0..3 {
                    let start = thread_cpu();
                    g.parse(&text).unwrap();
                    whole = whole.min(thread_cpu() - start);
                    let keys = (0..50)
                        .map(|i| {
                            let start = thread_cpu();
                            if i % 2 == 0 {
                                edit(id, at, 0, &utf16("z")).unwrap();
                            } else {
                                edit(id, at, 1, &[]).unwrap();
                            }
                            thread_cpu() - start
                        })
                        .collect();
                    key = key.min(median(keys));
                }
                eprintln!("{name}: a keystroke in the {place} ten lines of 10,000: {key:?}; a whole parse {whole:?}");
                let factor = if name == "python" { 2 } else { 10 };
                assert!(
                    key * factor < whole,
                    "{name}, {place}: {key:?} CPU against a whole parse's {whole:?} CPU (need {factor}x less)"
                );
            }
            kept(id, |tree, kept| {
                assert_eq!(kept, &text[..]);
                assert_eq!(differ(tree, &g.parse(&text).unwrap()), None);
            });
            assert!(free(id));
        }
    }
}
