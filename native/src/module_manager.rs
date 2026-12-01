//! Indexes and transactions for the desktop's managed module store. No downloaded code is evaluated here.
use crate::module_durability::{ensure_dir, publish, publish_current, require_supported, sync_dir, sync_tree};
use crate::module_payload::{fetch_https, unpack_tar, validate_url};
use semver::Version;
use serde::de::{self, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::fs::{self, DirBuilder, File, Metadata, OpenOptions};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

pub(crate) const INDEX_URL: &str = "https://raw.githubusercontent.com/yathxyz/edwin/main/modules/index.json";
const SHIPPED_INDEX: &[u8] = include_bytes!("../../modules/index.json");
const INDEX_BYTES: usize = 256 * 1024;
const MODULE_BYTES: usize = 64 * 1024 * 1024;
const MAX_INDEXES: usize = 8;
const MAX_ENTRIES: usize = 1024;
const OFFICIAL_STATE: &str = "official.json";
const OFFICIAL_BYTES: usize = 1024 * 1024;
const MAX_RESERVED: usize = 8192;
const STORE: &str = "managed-modules";
const CANCELLED: &str = "Module operation cancelled";
type Result<T, E = String> = std::result::Result<T, E>;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Entry {
    description: String,
    source: String,
    version: String,
    sha256: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Installed {
    entry: Entry,
    index: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
enum Provenance {
    Embedded,
    Refreshed { url: String, fetched_at: Option<u64> },
    Additional { url: String },
    Retained,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Plan {
    name: String,
    entry: Entry,
    index: Option<String>,
    provenance: Provenance,
    requested_version: Option<String>,
    old: Option<Installed>,
}

#[derive(Serialize)]
struct Listed {
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    available: Option<Entry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    installed: Option<Installed>,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "kebab-case", deny_unknown_fields)]
enum Request {
    List,
    Plan { name: String, update: bool, version: Option<String>, indexes: Vec<String> },
    Apply { plan: Plan },
    Remove { name: String },
    IndexUpdate,
}

// Windows recognizes these basenames even when followed by an extension.
fn reserved(s: &str) -> bool {
    let base = s.split('.').next().unwrap_or(s);
    matches!(base, "con" | "prn" | "aux" | "nul")
        || ((base.starts_with("com") || base.starts_with("lpt"))
            && base.len() == 4 && base.as_bytes()[3].is_ascii_digit())
}

fn token(s: &str, version: bool) -> bool {
    let alnum = |c: u8| c.is_ascii_lowercase() || c.is_ascii_digit();
    s.len() <= 64
        && s.bytes().next().is_some_and(alnum)
        && s.bytes().all(|c| alnum(c) || c == b'-' || (version && b"._+".contains(&c)))
        && !s.ends_with('.')
        && !reserved(s)
}

fn name_ok(name: &str) -> Result<()> {
    if token(name, false) { Ok(()) } else { Err("Invalid module name (use lowercase letters, digits and hyphens)".into()) }
}

fn native_suffix() -> Option<&'static str> {
    if cfg!(windows) { Some(".dll") } else if cfg!(target_os = "linux") { Some(".so") } else { None }
}

fn format_of(source: &str) -> Result<&'static str> {
    let path = source.get(8..).and_then(|rest| rest.split(['?', '#']).next())
        .and_then(|url| url.split_once('/')).map_or("", |(_, path)| path);
    [".scm", ".tar", ".so", ".dll"]
        .into_iter().find(|ext| path.ends_with(ext))
        .ok_or_else(|| "Module source must end in .scm, .so, .dll or .tar".into())
}

impl Entry {
    fn validate(&self) -> Result<()> {
        if !token(&self.version, true) { return Err("Invalid module version".into()); }
        if self.description.trim().is_empty() || self.description.len() > 512 || self.description.chars().any(char::is_control) {
            return Err("Invalid module description".into());
        }
        if self.sha256.len() != 64 || !self.sha256.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            return Err("Expected a lowercase SHA-256 digest (64 hexadecimal digits)".into());
        }
        validate_url(&self.source)?;
        format_of(&self.source)?;
        Ok(())
    }
}

impl Installed {
    fn validate(&self) -> Result<()> {
        self.entry.validate()?;
        if let Some(url) = &self.index { validate_url(url)?; }
        Ok(())
    }
}

#[derive(Serialize)]
#[serde(transparent)]
struct Index(BTreeMap<String, Entry>);
impl<'de> Deserialize<'de> for Index {
    fn deserialize<D: Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        struct Entries;
        impl<'de> Visitor<'de> for Entries {
            type Value = Index;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result { f.write_str("a module index object") }
            fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> std::result::Result<Index, M::Error> {
                let mut entries = BTreeMap::new();
                while let Some((name, entry)) = map.next_entry::<String, Entry>()? {
                    if entries.len() == MAX_ENTRIES { return Err(de::Error::custom("Too many modules in index")); }
                    name_ok(&name).map_err(de::Error::custom)?;
                    entry.validate().map_err(|e| de::Error::custom(format!("{name}: {e}")))?;
                    if entries.insert(name, entry).is_some() { return Err(de::Error::custom("Duplicate module in index")); }
                }
                Ok(Index(entries))
            }
        }
        d.deserialize_map(Entries)
    }
}

fn parse_index(bytes: &[u8]) -> Result<Index> {
    if bytes.len() > INDEX_BYTES { return Err("Module index is too large".into()); }
    serde_json::from_slice(bytes).map_err(|e| format!("Invalid module index: {e}"))
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct OfficialState {
    index: Index,
    reserved: BTreeSet<String>,
    fetched_at: Option<u64>,
}

fn update_policy(name: &str, old: &Installed, entry: &Entry, requested: Option<&str>) -> Result<()> {
    let prior = &old.entry;
    if prior.version == entry.version {
        return Err(if prior.sha256 == entry.sha256 {
            format!("Module {name} is already at version {}", entry.version)
        } else {
            format!("Module {name} version {} changed its hash; publish a new version", entry.version)
        });
    }
    if let Some(wanted) = requested {
        return if wanted == entry.version { Ok(()) } else {
            Err(format!("The requested version {wanted} is not retained or offered (index offers {})", entry.version))
        };
    }
    if let (Ok(current), Ok(candidate)) = (Version::parse(&prior.version), Version::parse(&entry.version)) {
        if candidate.cmp_precedence(&current).is_gt() { return Ok(()); }
    }
    Err(format!("Refusing to replace {} with {} implicitly; specify the exact version to use",
        prior.version, entry.version))
}

// Cancellation and the publication boundary are serialized. Once committing, report the outcome,
// not a quit (which would incorrectly tell the caller no disk state changed).
#[derive(Default)]
pub(crate) struct Job {
    cancelled: AtomicBool,
    committing: Mutex<bool>,
}
impl Job {
    pub(crate) fn cancel(&self) -> bool {
        let committing = self.committing.lock().unwrap();
        if *committing { return false; }
        self.cancelled.store(true, Relaxed);
        true
    }
    fn check(&self) -> Result<()> {
        if self.cancelled.load(Relaxed) { Err(CANCELLED.into()) } else { Ok(()) }
    }
    fn commit(&self) -> Result<()> {
        let mut committing = self.committing.lock().unwrap();
        self.check()?;
        *committing = true;
        Ok(())
    }
}

fn io_at(path: &Path, e: io::Error) -> String { format!("{}: {e}", path.display()) }
fn reparse(meta: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        meta.file_attributes() & 0x400 != 0 // FILE_ATTRIBUTE_REPARSE_POINT
    }
    #[cfg(not(windows))]
    meta.file_type().is_symlink()
}

fn metadata(path: &Path) -> Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(m) if reparse(&m) => Err(format!("Managed module path is a link: {}", path.display())),
        Ok(m) => Ok(Some(m)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(io_at(path, e)),
    }
}
fn directory(path: &Path) -> Result<bool> {
    match metadata(path)? {
        Some(m) if m.is_dir() => Ok(true),
        None => Ok(false),
        _ => Err(format!("Not a module directory: {}", path.display())),
    }
}
fn read_bounded(path: &Path, max: usize) -> Result<Option<Vec<u8>>> {
    let Some(meta) = metadata(path)? else { return Ok(None); };
    if !meta.is_file() || meta.len() > max as u64 {
        return Err(format!("Not a small regular file: {}", path.display()));
    }
    let mut buf = Vec::with_capacity(meta.len() as usize);
    File::open(path).and_then(|f| f.take(max as u64 + 1).read_to_end(&mut buf)).map_err(|e| io_at(path, e))?;
    if buf.len() > max { return Err(format!("Module metadata is too large: {}", path.display())); }
    Ok(Some(buf))
}
fn write(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    OpenOptions::new().create_new(true).write(true).open(path)
        .and_then(|mut f| f.write_all(bytes)).map_err(|e| io_at(path, e))
}
fn mkdir(path: &Path) -> Result<()> { fs::create_dir(path).map_err(|e| io_at(path, e)) }

fn private_dir() -> DirBuilder {
    let builder = DirBuilder::new();
    #[cfg(unix)]
    let builder = {
        use std::os::unix::fs::DirBuilderExt;
        let mut builder = builder;
        builder.mode(0o700);
        builder
    };
    builder
}

struct Stage(PathBuf, bool);
impl Stage {
    fn new(parent: &Path) -> Result<Self> {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let builder = private_dir();
        loop {
            let path = parent.join(format!(".edwin-module-{}-{}", std::process::id(), NEXT.fetch_add(1, Relaxed)));
            match builder.create(&path) {
                Ok(()) => return Ok(Self(path, true)),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(io_at(&path, e)),
            }
        }
    }

    fn keep(mut self) { self.1 = false; }
}
impl Drop for Stage {
    fn drop(&mut self) {
        if self.1 { let _ = fs::remove_dir_all(&self.0); }
    }
}

struct StoreLock(File);

impl Drop for StoreLock {
    fn drop(&mut self) {
        // A fork can inherit the descriptor even with CLOEXEC. Closing our
        // copy alone can leave the lock held until the child execs or exits.
        let _ = self.0.unlock();
    }
}

struct Manager {
    data: PathBuf,
    root: PathBuf,
}
impl Manager {
    fn new(data: PathBuf) -> Self { Self { root: data.join(STORE), data } }

    fn stage(&self) -> Result<Stage> {
        // Stage on the data filesystem without creating the data or managed directories on failure.
        for parent in self.data.ancestors() {
            match fs::metadata(parent) {
                Ok(m) if m.is_dir() => return Stage::new(parent),
                Ok(_) => return Err(format!("Not a module data directory: {}", parent.display())),
                Err(e) if e.kind() == io::ErrorKind::NotFound => (),
                Err(e) => return Err(io_at(parent, e)),
            }
        }
        Err("Cannot find a parent for the module data directory".into())
    }

    fn official(&self) -> Result<(OfficialState, Provenance)> {
        let embedded = parse_index(SHIPPED_INDEX)?;
        let mut reserved: BTreeSet<_> = embedded.0.keys().cloned().collect();
        if directory(&self.root)? {
            if let Some(bytes) = read_bounded(&self.root.join(OFFICIAL_STATE), OFFICIAL_BYTES)? {
                let mut state: OfficialState = serde_json::from_slice(&bytes).map_err(|e| format!("Invalid refreshed module index: {e}"))?;
                if !matches!(state.fetched_at, Some(0..=8_640_000_000_000)) {
                    return Err("Invalid refreshed module index fetch date".into());
                }
                reserved.extend(state.index.0.keys().cloned());
                state.reserved.append(&mut reserved);
                if state.reserved.len() > MAX_RESERVED || !state.reserved.iter().all(|name| token(name, false)) {
                    return Err("Invalid official module name history".into());
                }
                let provenance = Provenance::Refreshed { url: INDEX_URL.into(), fetched_at: state.fetched_at };
                return Ok((state, provenance));
            }
            // A cache written by older Edwin records no fetch date; do not invent one.
            if let Some(bytes) = read_bounded(&self.root.join("index.json"), INDEX_BYTES)? {
                let index = parse_index(&bytes)?;
                reserved.extend(index.0.keys().cloned());
                return Ok((
                    OfficialState { index, reserved, fetched_at: None },
                    Provenance::Refreshed { url: INDEX_URL.into(), fetched_at: None },
                ));
            }
        }
        Ok((OfficialState { index: embedded, reserved, fetched_at: None }, Provenance::Embedded))
    }

    fn install_path(&self, name: &str) -> Result<Option<PathBuf>> {
        Ok(self.current(name)?.map(|entry| {
            self.root.join(name).join("versions").join(&entry.entry.version).join("payload")
        }))
    }

    fn record(path: &Path) -> Result<Installed> {
        if !directory(path)? { return Err(format!("Missing managed module version: {}", path.display())); }
        let record = path.join("record.json");
        let bytes = read_bounded(&record, INDEX_BYTES)?.ok_or_else(|| format!("Not a managed module: {}", path.display()))?;
        let installed: Installed = serde_json::from_slice(&bytes).map_err(|e| format!("{}: {e}", record.display()))?;
        installed.validate()?;
        if path.file_name().and_then(|n| n.to_str()) != Some(&installed.entry.version) {
            return Err(format!("Unexpected module version record: {}", record.display()));
        }
        Ok(installed)
    }

    fn current(&self, name: &str) -> Result<Option<Installed>> {
        let p = self.root.join(name);
        if !directory(&self.root)? || !directory(&p)? { return Ok(None); }
        let current = p.join("current");
        let bytes = read_bounded(&current, 64)?.ok_or_else(|| format!("Not a managed module: {}", p.display()))?;
        let version = std::str::from_utf8(&bytes).ok().filter(|v| token(v, true))
            .ok_or_else(|| format!("Invalid active module version: {}", current.display()))?;
        let versions = p.join("versions");
        if !directory(&versions)? { return Err(format!("Missing versions directory: {}", versions.display())); }
        let version = versions.join(version);
        let result = Self::record(&version)?;
        if !directory(&version.join("payload"))? {
            return Err(format!("Missing module payload: {}", version.display()));
        }
        Ok(Some(result))
    }

    fn list(&self) -> Result<Vec<Listed>> {
        let mut all: BTreeMap<_, _> = self.official()?.0.index.0.into_iter().map(|(name, available)| (name, (Some(available), None))).collect();
        if directory(&self.root)? {
            for dir in fs::read_dir(&self.root).map_err(|e| io_at(&self.root, e))? {
                let dir = dir.map_err(|e| io_at(&self.root, e))?;
                if let Ok(name) = dir.file_name().into_string() {
                    if token(&name, false) { all.entry(name.clone()).or_default().1 = self.current(&name)?; }
                }
            }
        }
        Ok(all.into_iter().map(|(name, (available, installed))| Listed { name, available, installed }).collect())
    }

    fn plan(&self, name: String, update: bool, requested_version: Option<String>, indexes: &[String], fetch: &Fetcher<'_>, job: &Job) -> Result<Plan> {
        name_ok(&name)?;
        if requested_version.as_deref().is_some_and(|v| !update || !token(v, true)) {
            return Err("Invalid requested module update version".into());
        }
        if indexes.len() > MAX_INDEXES { return Err("At most eight additional module indexes may be configured".into()); }
        let old = self.current(&name)?;
        if update && old.is_none() { return Err(format!("Module {name} is not installed")); }
        if !update && old.is_some() { return Err(format!("Module {name} is already installed; use module-update")); }
        if let (Some(old_record), Some(wanted)) = (&old, requested_version.as_deref()) {
            let path = self.root.join(&name).join("versions").join(wanted);
            if directory(&path)? {
                let Installed { entry, index } = Self::record(&path)?;
                update_policy(&name, old_record, &entry, Some(wanted))?;
                if index != old_record.index { return Err("Retained version came from another index".into()); }
                return Ok(Plan { name, entry, index, provenance: Provenance::Retained, requested_version, old });
            }
        }
        let (mut official, provenance) = self.official()?;
        let remote = |url: &str| -> Result<Option<Entry>> {
            validate_url(url)?;
            job.check()?;
            let bytes = fetch(url, INDEX_BYTES, &job.cancelled).map_err(|e| format!("Index {url}: {e}"))?;
            Ok(parse_index(&bytes)?.0.remove(&name))
        };
        let offered = match &old {
            Some(Installed { index: Some(url), .. }) if !official.reserved.contains(&name) => {
                if !indexes.contains(url) { return Err(format!("Module {name} came from an index no longer configured: {url}")); }
                remote(url)?.map(|entry| (entry, Provenance::Additional { url: url.clone() }))
            }
            Some(Installed { index: Some(_), .. }) => return Err(format!("Module {name} is reserved by the official index; no additional index may supply it")),
            _ => match official.index.0.remove(&name) {
                Some(entry) => Some((entry, provenance)),
                None if old.is_some() || official.reserved.contains(&name) => {
                    return Err(format!("Module {name} is no longer offered by the official index"));
                }
                None => {
                    let mut found = None;
                    for url in indexes {
                        if let Some(entry) = remote(url)? {
                            found = Some((entry, Provenance::Additional { url: url.clone() }));
                            break;
                        }
                    }
                    found
                }
            },
        };
        let (entry, provenance) = offered.ok_or_else(|| format!("Module {name} was not found in its module index(es)"))?;
        if let Some(old) = &old { update_policy(&name, old, &entry, requested_version.as_deref())?; }
        let index = match &provenance { Provenance::Additional { url } => Some(url.clone()), _ => None };
        Ok(Plan { name, entry, index, provenance, requested_version, old })
    }

    fn check_transition(&self, name: &str, new: &Installed, old: Option<&Installed>, requested: Option<&str>, retained: bool) -> Result<()> {
        let current = self.current(name)?;
        if current.as_ref() != old { return Err("Installed module changed; request a new plan".into()); }
        if let Some(current) = current.as_ref() {
            if current.index != new.index { return Err("Module update cannot change indexes".into()); }
            update_policy(name, current, &new.entry, requested)?;
        } else if requested.is_some() {
            return Err("An explicit version requires an installed module".into());
        }
        if retained && requested != Some(new.entry.version.as_str()) {
            return Err("A retained version must be requested explicitly".into());
        }
        if !retained && new.index.is_some() && self.official()?.0.reserved.contains(name) {
            return Err(format!("Module {name} is reserved by the official index; no additional index may supply it"));
        }
        Ok(())
    }

    fn apply(&self, plan: Plan, fetch: &Fetcher<'_>, job: &Job) -> Result<String> {
        require_supported()?;
        let Plan { name, entry, index, provenance, requested_version, old } = plan;
        let requested = requested_version.as_deref();
        let approved_retained = matches!(provenance, Provenance::Retained);
        let new = Installed { entry, index };
        name_ok(&name)?;
        new.validate()?;
        self.check_transition(&name, &new, old.as_ref(), requested, approved_retained)?;
        let entry = &new.entry;
        job.check()?;
        let bytes = if approved_retained {
            None
        } else {
            let ext = format_of(&entry.source)?;
            if ext != ".scm" && ext != ".tar" && Some(ext) != native_suffix() {
                return Err(format!("Module {name} is not available for this operating system ({ext})"));
            }
            let bytes = fetch(&entry.source, MODULE_BYTES, &job.cancelled)?;
            if bytes.len() > MODULE_BYTES { return Err("Module download is too large".into()); }
            job.check()?;
            let actual = sha256(&bytes);
            if actual != entry.sha256 {
                return Err(format!("SHA-256 mismatch for {name}: expected {}, got {actual}", entry.sha256));
            }
            Some((ext, bytes))
        };
        job.check()?;
        let stage = self.stage()?;
        let staged_module = stage.0.join("module");
        let staged_versions = staged_module.join("versions");
        let staged_version = staged_versions.join(&entry.version);
        mkdir(&staged_module)?;
        if let Some((ext, bytes)) = bytes {
            let payload = staged_version.join("payload");
            for d in [&staged_versions, &staged_version, &payload] { mkdir(d)?; }
            if ext == ".tar" {
                unpack_tar(&bytes, &payload, &job.cancelled)?;
            } else {
                write(&payload.join(format!("{name}{ext}")), &bytes)?;
            }
            check_payload(&name, &payload)?;
            write(&staged_version.join("record.json"), &json_bytes(&new)?)?;
        }
        let staged_current = staged_module.join("current");
        write(&staged_current, entry.version.as_bytes())?;
        sync_tree(&stage.0, &|| job.check())?;
        let _lock = self.lock()?;
        self.check_transition(&name, &new, old.as_ref(), requested, approved_retained)?;
        let module = self.root.join(&name);
        if old.is_none() {
            job.commit()?;
            publish(&staged_module, &module)?;
        } else {
            let versions = module.join("versions");
            let version = versions.join(&entry.version);
            let retained = directory(&version)?;
            if retained {
                if Self::record(&version)? != new {
                    return Err(format!("Module {name} already has different contents recorded for {}", entry.version));
                }
                check_payload(&name, &version.join("payload"))?;
                sync_tree(&version, &|| job.check())?;
            } else if approved_retained {
                return Err("Retained version disappeared; request a new plan".into());
            }
            job.commit()?;
            publish_current(&staged_current, &module.join("current"), || {
                if retained { sync_dir(&versions) } else { publish(&staged_version, &version) }
            })?;
        }
        Ok(new.entry.version)
    }

    fn remove(&self, name: &str, job: &Job) -> Result<Vec<String>> {
        require_supported()?;
        name_ok(name)?;
        if self.current(name)?.is_none() { return Err(format!("Module {name} is not installed")); }
        let stage = self.stage()?;
        let lock = self.lock()?;
        if self.current(name)?.is_none() { return Err(format!("Module {name} is not installed")); }
        let module = self.root.join(name);
        let versions = module.join("versions");
        let mut removed = Vec::new();
        for dir in fs::read_dir(&versions).map_err(|e| io_at(&versions, e))? {
            removed.push(Self::record(&dir.map_err(|e| io_at(&versions, e))?.path())?.entry.version);
        }
        removed.sort_unstable();
        job.commit()?;
        let deleted = stage.0.join("removed");
        if let Err(e) = publish(&module, &deleted) {
            // An uncertain after-rename error must not delete the quarantined tree.
            if !matches!(fs::symlink_metadata(&deleted), Err(e) if e.kind() == io::ErrorKind::NotFound) {
                stage.keep();
            }
            return Err(e);
        }
        drop(lock);
        fs::remove_dir_all(&deleted).map_err(|e| format!(
            "Module {name} is no longer active, but could not delete {}: {e}", deleted.display()
        ))?;
        Ok(removed)
    }

    fn refresh(&self, fetch: &Fetcher<'_>, job: &Job) -> Result<usize> {
        require_supported()?;
        job.check()?;
        let bytes = fetch(INDEX_URL, INDEX_BYTES, &job.cancelled)?;
        let index = parse_index(&bytes)?;
        let fetched_at = SystemTime::now().duration_since(UNIX_EPOCH)
            .map_err(|_| "Cannot date the refreshed index: clock is before 1970")?.as_secs();
        job.check()?;
        let stage = self.stage()?;
        let staged_index = stage.0.join(OFFICIAL_STATE);
        let count = index.0.len();
        let _lock = self.lock()?;
        let (previous, _) = self.official()?;
        let mut reserved = previous.reserved;
        reserved.extend(index.0.keys().cloned());
        if reserved.len() > MAX_RESERVED { return Err("Official module name history is full".into()); }
        let state = json_bytes(&OfficialState { index, reserved, fetched_at: Some(fetched_at) })?;
        if state.len() > OFFICIAL_BYTES { return Err("Refreshed module index state is too large".into()); }
        write(&staged_index, &state)?;
        sync_tree(&stage.0, &|| job.check())?;
        job.commit()?;
        publish(&staged_index, &self.root.join(OFFICIAL_STATE))?;
        Ok(count)
    }

    // All writers cooperate across Edwin processes. Readers see only complete versions; reading the old
    // pointer during an update is safe because a previously published version is retained until removal.
    fn lock(&self) -> Result<StoreLock> {
        directory(&self.root)?;
        ensure_dir(&self.root)?;
        let path = self.root.join(".lock");
        if metadata(&path)?.is_some_and(|m| !m.is_file()) { return Err(format!("Not a lock file: {}", path.display())); }
        let f = OpenOptions::new().read(true).write(true).create(true).truncate(false).open(&path).map_err(|e| io_at(&path, e))?;
        // No uncancellable waits on other Edwin processes.
        f.try_lock().map_err(|e| format!("{}: cannot lock the module store: {e}", path.display()))?;
        Ok(StoreLock(f))
    }
}

fn check_payload(name: &str, payload: &Path) -> Result<()> {
    if directory(payload)? {
        let entry_file = |ext| -> Result<bool> {
            Ok(metadata(&payload.join(format!("{name}{ext}")))?.is_some_and(|m| m.is_file()))
        };
        if entry_file(".scm")? || native_suffix().map(entry_file).transpose()?.unwrap_or(false) {
            return Ok(());
        }
    }
    Err(format!("Module {name} has no top-level {name}.scm or platform library"))
}

pub(crate) fn sha256(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut hex = String::with_capacity(64);
    for b in Sha256::digest(bytes) {
        write!(hex, "{b:02x}").unwrap();
    }
    hex
}

type Fetcher<'a> = dyn Fn(&str, usize, &AtomicBool) -> Result<Vec<u8>> + 'a;
fn json_bytes<T: Serialize>(v: &T) -> Result<Vec<u8>> { serde_json::to_vec(v).map_err(|e| e.to_string()) }
fn json<T: Serialize>(v: &T) -> Result<String> { serde_json::to_string(v).map_err(|e| e.to_string()) }

fn manager() -> Result<Manager> {
    let env_path = |name| std::env::var_os(name).map(PathBuf::from).filter(|p| p.is_absolute());
    let base = env_path("XDG_DATA_HOME").or_else(|| {
        if cfg!(windows) {
            env_path("LOCALAPPDATA").or_else(|| env_path("USERPROFILE").map(|p| p.join("AppData/Local")))
        } else { env_path("HOME").map(|p| p.join(".local/share")) }
    }).ok_or("Cannot locate the user data directory for managed modules")?;
    Ok(Manager::new(base.join("edwin")))
}

pub(crate) fn installed_path(name: &str) -> Result<Option<PathBuf>> {
    if !token(name, false) { return Ok(None); }
    // A missing home must not break `require` of an unrelated, hand-placed module.
    match manager() { Ok(manager) => manager.install_path(name), Err(_) => Ok(None) }
}

pub(crate) fn run(request: &str, job: &Job) -> Result<String> {
    let request: Request = serde_json::from_str(request).map_err(|e| format!("Invalid module operation: {e}"))?;
    let m = manager()?;
    job.check()?;
    match request {
        Request::List => json(&m.list()?),
        Request::Plan { name, update, version, indexes } => {
            require_supported()?;
            json(&m.plan(name, update, version, &indexes, &fetch_https, job)?)
        }
        Request::Apply { plan } => json(&m.apply(plan, &fetch_https, job)?),
        Request::Remove { name } => json(&m.remove(&name, job)?),
        Request::IndexUpdate => json(&m.refresh(&fetch_https, job)?),
    }
}

#[cfg(test)]
#[path = "module_manager_tests.rs"]
mod tests;
