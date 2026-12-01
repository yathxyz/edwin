use super::*;
#[cfg(unix)]
use std::cell::RefCell;

const EXAMPLE: &[u8] = include_bytes!("../../modules/example/1.0.0/edwin-example.scm");
const NAME: &str = "edwin-example";
#[cfg(unix)]
const EXTRA_INDEX: &str = "https://modules.example.test/index.json";

#[cfg(unix)]
fn install_plan(manager: &Manager) -> Plan {
    manager.plan(NAME.into(), false, None, &[], &|_, _, _| panic!("built-in lookup fetched"), &Job::default()).unwrap()
}

#[test]
fn index_parses_shipped_bytes_and_rejects_ambiguous_or_unsafe_fields() {
    let shipped = std::str::from_utf8(SHIPPED_INDEX).unwrap();
    let index = parse_index(SHIPPED_INDEX).unwrap();
    let entry = &index.0[NAME];
    assert_eq!(entry.sha256, sha256(EXAMPLE));
    assert!(entry.source.starts_with("https://raw.githubusercontent.com/yathxyz/edwin/"));
    let quoted = serde_json::to_string(entry).unwrap();
    for bad in [
        "[]".into(),
        "{\"x\":{}}".into(),
        format!("{{\"x\":{quoted},\"x\":{quoted}}}"),
        format!("{{\"x\":{{\"version\":\"1.0\",{}}}", &quoted[1..]),
        format!("{{\"x\":{{\"extra\":true,{}}}", &quoted[1..]),
        shipped.replace(NAME, "../outside"),
        shipped.replace(NAME, "NUL"),
        shipped.replace(NAME, "nul"),
        shipped.replace("\"1.0.0\"", "\"../version\""),
        shipped.replace("\"1.0.0\"", "\"con.txt\""),
        shipped.replace("\"1.0.0\"", "\"1.0.\""),
        shipped.replace("https://", "http://"),
        shipped.replace("https://", "https://u@"),
        shipped.replace(".scm", ".zip"),
        shipped.replace(&entry.source, "https://example.scm"),
        shipped.replace(&entry.sha256, "zz"),
        shipped.replace(&entry.sha256, &entry.sha256.to_uppercase()),
        " ".repeat(INDEX_BYTES + 1),
    ] {
        assert!(parse_index(bad.as_bytes()).is_err(), "accepted invalid index: {}", &bad[..bad.len().min(100)]);
    }
}

#[cfg(unix)]
#[test]
fn install_update_remove_the_managed_versions_only() {
    let tmp = Stage::new(&std::env::temp_dir()).unwrap();
    let m = Manager::new(tmp.0.join("edwin"));
    let hand_placed = tmp.0.join("edwin-example.scm");
    fs::write(&hand_placed, b"hand-placed").unwrap();
    let network = RefCell::new(Vec::new());
    let v2 = b"(provide 'edwin-example)\n";
    let first = install_plan(&m);
    let url1 = first.entry.source.clone();
    let mut second = first.entry.clone();
    second.version = "2.0.0".into();
    second.source = "https://modules.example.test/v2.scm".into();
    second.sha256 = sha256(v2);
    let newer = json_bytes(&BTreeMap::from([(NAME, &second)])).unwrap();
    let fetch = |url: &str, max, _: &AtomicBool| {
        network.borrow_mut().push(url.to_owned());
        match url {
            INDEX_URL => { assert_eq!(max, INDEX_BYTES); Ok(newer.clone()) }
            url if url == url1 => { assert_eq!(max, MODULE_BYTES); Ok(EXAMPLE.to_vec()) }
            url if url == second.source => { assert_eq!(max, MODULE_BYTES); Ok(v2.to_vec()) }
            _ => panic!("unexpected fetch: {url}"),
        }
    };

    assert!(m.list().unwrap()[0].installed.is_none());
    // This also checks the exact plan representation round-tripped through the desktop approval UI.
    let approved: Plan = serde_json::from_slice(&json_bytes(&first).unwrap()).unwrap();
    assert_eq!(m.apply(approved, &fetch, &Job::default()).unwrap(), "1.0.0");
    let old = m.install_path(NAME).unwrap().unwrap();
    assert_eq!(fs::read(old.join("edwin-example.scm")).unwrap(), EXAMPLE);
    assert!(m.plan(NAME.into(), true, None, &[], &fetch, &Job::default()).unwrap_err().contains("already at"));
    assert_eq!(m.refresh(&fetch, &Job::default()).unwrap(), 1);
    let update = m.plan(NAME.into(), true, None, &[], &fetch, &Job::default()).unwrap();
    assert_eq!(update.old.as_ref().unwrap().entry.sha256, first.entry.sha256);
    assert_eq!(update.entry, second);
    let stale = serde_json::from_slice(&json_bytes(&update).unwrap()).unwrap();
    assert_eq!(m.apply(update, &fetch, &Job::default()).unwrap(), "2.0.0");
    assert!(m.apply(stale, &fetch, &Job::default()).unwrap_err().contains("changed"));
    let current = m.install_path(NAME).unwrap().unwrap();
    assert_ne!(old, current);
    assert!(old.is_dir());
    assert_eq!(fs::read(current.join("edwin-example.scm")).unwrap(), v2);
    assert_eq!(m.list().unwrap()[0].installed.as_ref().unwrap().entry, second);
    assert_eq!(&*network.borrow(), &[url1, INDEX_URL.to_owned(), second.source]);

    assert_eq!(m.remove(NAME, &Job::default()).unwrap(), ["1.0.0", "2.0.0"]);
    assert!(!old.exists() && !current.exists());
    assert!(m.install_path(NAME).unwrap().is_none());
    assert!(m.list().unwrap()[0].installed.is_none());
    assert_eq!(fs::read(hand_placed).unwrap(), b"hand-placed");
}

#[cfg(unix)]
#[test]
fn writer_can_reacquire_store_lock_while_inherited_descriptor_is_open() {
    let tmp = Stage::new(&std::env::temp_dir()).unwrap();
    let m = Manager::new(tmp.0.clone());
    let lock = m.lock().unwrap();
    // dup shares the open file description, just like a child before exec.
    let inherited = lock.0.try_clone().unwrap();
    let refresh = || m.refresh(&|_, _, _| Ok(b"{}".to_vec()), &Job::default());
    assert!(refresh().unwrap_err().contains("cannot lock the module store:"));
    drop(lock);
    assert_eq!(refresh().unwrap(), 0);
    drop(inherited);
}

#[cfg(unix)]
#[test]
fn additional_index_is_used_only_on_lookup_and_pinned_for_update() {
    let tmp = Stage::new(&std::env::temp_dir()).unwrap();
    let m = Manager::new(tmp.0.clone());
    let mut entry = parse_index(SHIPPED_INDEX).unwrap().0.remove(NAME).unwrap();
    entry.source = "https://modules.example.test/extra.scm".into();
    let extras = json_bytes(&BTreeMap::from([("extra", &entry), (NAME, &entry)])).unwrap();
    let fetch = |url: &str, _, _: &AtomicBool| {
        if url == EXTRA_INDEX { Ok(extras.clone()) }
        else if url == entry.source { Ok(EXAMPLE.to_vec()) }
        else { panic!("unexpected fetch: {url}") }
    };
    let urls = [EXTRA_INDEX.into()];
    assert!(m.plan(NAME.into(), false, None, &urls, &|_, _, _| panic!("queried extra index before built-in"), &Job::default()).unwrap().index.is_none());
    let extra = m.plan("extra".into(), false, None, &urls, &fetch, &Job::default()).unwrap();
    assert_eq!(extra.index.as_deref(), Some(EXTRA_INDEX));
    m.apply(extra, &fetch, &Job::default()).unwrap();
    assert!(m.plan("extra".into(), true, None, &[], &fetch, &Job::default()).unwrap_err().contains("no longer configured"));
    assert!(m.plan("extra".into(), true, None, &urls, &fetch, &Job::default()).unwrap_err().contains("already at"));
    let rows = m.list().unwrap();
    assert!(rows.iter().any(|r| r.name == "extra" && r.available.is_none() && r.installed.is_some()));
}

#[cfg(unix)]
#[test]
fn failed_or_cancelled_install_leaves_no_stage_or_managed_store() {
    let tmp = Stage::new(&std::env::temp_dir()).unwrap();
    let m = Manager::new(tmp.0.join("not-created").join("edwin"));
    let empty = || assert!(fs::read_dir(&tmp.0).unwrap().next().is_none());
    let first = install_plan(&m);
    let job = Job::default();
    let bad = m.apply(first, &|_, _, _| Ok(b"different download".to_vec()), &job).unwrap_err();
    assert!(bad.contains("SHA-256 mismatch"));
    empty();

    let mut archive = install_plan(&m);
    archive.entry.source = "https://modules.example.test/module.tar".into();
    archive.entry.sha256 = sha256(b"not an archive");
    assert!(m.apply(archive, &|_, _, _| Ok(b"not an archive".to_vec()), &Job::default()).is_err());
    empty();

    let job = Job::default();
    let cancelled = |_: &str, _, _: &AtomicBool| {
        // Even if the fetcher races with cancel and returns the complete bytes, apply must not publish.
        assert!(job.cancel());
        Ok(EXAMPLE.to_vec())
    };
    assert_eq!(m.apply(install_plan(&m), &cancelled, &job).unwrap_err(), CANCELLED);
    empty();
}

#[test]
fn malformed_remote_fields_are_literal_in_diagnostics() {
    let good = serde_json::to_string(&parse_index(SHIPPED_INDEX).unwrap().0[NAME]).unwrap();
    let input = format!(r#"{{"{NAME}":{{"\u001b[2J\u009b\u202e":true,{}}}"#, &good[1..]);
    let error = parse_index(input.as_bytes()).err().expect("unknown field was accepted");
    let shown = crate::module_jobs::diagnostic(&error);
    assert!(shown.contains("unknown field"), "{shown}");
    assert!(shown.contains(r"\u001b[2J\u009b\u202e"), "{shown}");
    assert!(!shown.chars().any(|c| c.is_control() || c == '\u{202e}'), "{shown:?}");
}

#[cfg(unix)]
#[test]
fn refreshed_index_preserves_official_ownership_of_dropped_names() {
    let tmp = Stage::new(&std::env::temp_dir()).unwrap();
    let m = Manager::new(tmp.0.clone());
    let look = |name: &str| {
        m.plan(name.into(), false, None, &[EXTRA_INDEX.into()],
            &|url, _, _| panic!("unexpected fallback to {url}"), &Job::default())
    };
    assert!(matches!(look(NAME).unwrap().provenance, Provenance::Embedded));
    let index = parse_index(SHIPPED_INDEX).unwrap();
    let first = json_bytes(&BTreeMap::from([(NAME, &index.0[NAME]), ("new-official", &index.0[NAME])])).unwrap();
    m.refresh(&|url, _, _| {
        assert_eq!(url, INDEX_URL);
        Ok(first.clone())
    }, &Job::default()).unwrap();
    assert!(matches!(look(NAME).unwrap().provenance, Provenance::Refreshed { url, fetched_at: Some(t) }
        if url == INDEX_URL && t > 0));
    m.refresh(&|_, _, _| Ok(b"{}".to_vec()), &Job::default()).unwrap();
    let restarted = Manager::new(tmp.0.clone());
    for name in [NAME, "new-official"] {
        let e = restarted.plan(name.into(), false, None, &[EXTRA_INDEX.into()],
            &|url, _, _| panic!("unexpected fallback to {url}"), &Job::default()).unwrap_err();
        assert!(e.contains("no longer offered"), "{e}");
    }
    assert!(restarted.list().unwrap().is_empty());
}

#[cfg(unix)]
#[test]
fn implicit_rollback_fails_and_explicit_retained_version_needs_no_network() {
    let tmp = Stage::new(&std::env::temp_dir()).unwrap();
    let m = Manager::new(tmp.0.clone());
    let fetch = |_: &str, _, _: &AtomicBool| Ok(EXAMPLE.to_vec());
    let offline = |_: &str, _, _: &AtomicBool| panic!("unexpected network request");
    let first = install_plan(&m);
    let initial = first.entry.clone();
    m.apply(first, &fetch, &Job::default()).unwrap();
    let second = Entry { version: "2.0.0".into(), ..initial.clone() };
    let catalog = |entry: &Entry| json_bytes(&BTreeMap::from([(NAME, entry)])).unwrap();
    m.refresh(&|_, _, _| Ok(catalog(&second)), &Job::default()).unwrap();
    let update = m.plan(NAME.into(), true, None, &[], &offline, &Job::default()).unwrap();
    m.apply(update, &fetch, &Job::default()).unwrap();
    m.refresh(&|_, _, _| Ok(catalog(&initial)), &Job::default()).unwrap();
    let requested = |v: Option<&str>| m.plan(NAME.into(), true, v.map(str::to_owned), &[], &offline, &Job::default());
    assert!(requested(None).unwrap_err().contains("specify the exact version"));
    assert!(requested(Some("0.9.0")).unwrap_err().contains("requested version"));
    let mut downgrade = requested(Some("1.0.0")).unwrap();
    assert!(matches!(downgrade.provenance, Provenance::Retained));
    downgrade.requested_version = None;
    assert!(m.apply(downgrade, &offline, &Job::default()).unwrap_err().contains("specify the exact version"));
    assert_eq!(m.current(NAME).unwrap().unwrap().entry.version, "2.0.0");
    m.apply(requested(Some("1.0.0")).unwrap(), &offline, &Job::default()).unwrap();
    assert_eq!(m.current(NAME).unwrap().unwrap().entry.version, "1.0.0");
}

#[cfg(unix)]
#[test]
fn publication_rechecks_update_after_another_writer_advances_current() {
    let tmp = Stage::new(&std::env::temp_dir()).unwrap();
    let m = Manager::new(tmp.0.clone());
    let fetch = |_: &str, _, _: &AtomicBool| Ok(EXAMPLE.to_vec());
    let first = install_plan(&m);
    let release = |v: &str| Entry { version: v.into(), ..first.entry.clone() };
    let second = release("2.0.0");
    let third = release("3.0.0");
    m.apply(first, &fetch, &Job::default()).unwrap();
    let plan_for = |entry: &Entry| {
        let bytes = json_bytes(&BTreeMap::from([(NAME, entry)])).unwrap();
        m.refresh(&|_, _, _| Ok(bytes.clone()), &Job::default()).unwrap();
        m.plan(NAME.into(), true, None, &[], &fetch, &Job::default()).unwrap()
    };
    let pending = plan_for(&second);
    let newer = RefCell::new(Some(plan_for(&third)));
    let e = m.apply(pending, &|_, _, _| {
        // The first preflight has passed, but the operation is still downloading.
        m.apply(newer.borrow_mut().take().unwrap(), &fetch, &Job::default()).unwrap();
        Ok(EXAMPLE.to_vec())
    }, &Job::default()).unwrap_err();
    assert!(e.contains("Installed module changed"), "{e}");
    assert_eq!(m.current(NAME).unwrap().unwrap().entry.version, "3.0.0");
    assert!(!m.root.join(NAME).join("versions/2.0.0").exists());
}

#[test]
fn automatic_update_uses_semver_precedence_without_treating_build_ids_as_newer() {
    let first = parse_index(SHIPPED_INDEX).unwrap().0.remove(NAME).unwrap();
    let installed = |v: &str| Installed { entry: Entry { version: v.into(), ..first.clone() }, index: None };
    let check = |old, new| update_policy(NAME, &installed(old), &installed(new).entry, None);
    assert!(check("2.9.0", "2.10.0").is_ok());
    assert!(check("3.0.0-rc.9", "3.0.0-rc.10").is_ok());
    assert!(check("3.0.0-rc.10", "3.0.0").is_ok());
    assert!(check("3.0.0", "3.0.0-rc.10").is_err());
    assert!(check("3.0.0+a", "3.0.0+b").is_err());
    assert!(check("old-tag", "3.0.0").is_err());
}
