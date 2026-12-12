//! Metadata only: jj may look up two config IDs under XDG_CONFIG_HOME. Never import TOML,
//! and never give migration a writable destination, including for a privileged process.
use std::{ffi::CString, fs::{self, File, OpenOptions, Permissions}, io::{self, Read, Write},
    os::unix::{ffi::{OsStrExt, OsStringExt}, fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt}}, path::{Path, PathBuf}};

pub(crate) struct Registry { pub(crate) path: PathBuf, dirs: Vec<(PathBuf, File)> }

impl Drop for Registry {
    fn drop(&mut self) {
        // Restore only the directories we created, through their own descriptors.
        for (_, dir) in &self.dirs { let _ = dir.set_permissions(Permissions::from_mode(0o700)); }
        if self.dirs.is_empty() { let _ = fs::remove_dir(&self.path); return; }
        if self.dirs.first().is_some_and(|(_, fd)| fd.metadata().is_ok_and(|m|
            fs::symlink_metadata(&self.path).is_ok_and(|p| p.dev() == m.dev() && p.ino() == m.ino()))) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

fn invalid() -> io::Error { io::Error::other("unverified jj configuration identity") }
fn open_directory(path: &Path) -> io::Result<File> {
    OpenOptions::new().read(true).custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW).open(path)
}
fn check_id(dir: &Path, name: &str, id: Option<&str>) -> io::Result<()> {
    if !dir.is_absolute() || dir.as_os_str().len() > 4096 || dir.to_str().is_none() ||
        fs::canonicalize(dir)?.as_os_str() != dir.as_os_str() || !fs::metadata(dir)?.is_dir() { return Err(invalid()) }
    if id.is_some_and(|s| s.len() != 20 || !s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))) { return Err(invalid()) }
    let path = dir.join(name);
    // Never open a link, block on a FIFO, or read a path supplied by the ID file.
    let file = match OpenOptions::new().read(true).custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW).open(&path) {
        Err(e) if id.is_none() && e.kind() == io::ErrorKind::NotFound => return Ok(()),
        result => result?,
    };
    let expected = id.ok_or_else(invalid)?;
    let m = file.metadata()?;
    if !m.is_file() || m.len() != 20 { return Err(invalid()) }
    let mut bytes = [0; 20]; let mut file = file;
    file.read_exact(&mut bytes)?;
    let named = fs::symlink_metadata(path)?;
    if bytes != expected.as_bytes() || named.len() != 20 || named.dev() != m.dev() || named.ino() != m.ino() ||
        (named.ctime(), named.ctime_nsec()) != (m.ctime(), m.ctime_nsec()) { return Err(invalid()) }
    Ok(())
}

fn require_denied(attempt: io::Result<File>) -> io::Result<()> {
    match attempt {
        Err(e) if e.kind() == io::ErrorKind::PermissionDenied || e.raw_os_error() == Some(libc::EROFS) => Ok(()),
        Err(e) => Err(e),
        Ok(_) => Err(io::Error::other("writable jj configuration registry")),
    }
}

impl Registry {
    pub(crate) fn new(repo: Option<&str>, repo_dir: &Path, workspace: Option<&str>, workspace_dir: &Path) -> io::Result<Self> {
        Self::under(Path::new("/tmp"), repo, repo_dir, workspace, workspace_dir)
    }

    fn under(parent: &Path, repo: Option<&str>, repo_dir: &Path, workspace: Option<&str>, workspace_dir: &Path) -> io::Result<Self> {
        if repo.is_none() && workspace.is_none() { return Err(invalid()) }
        check_id(repo_dir, "config-id", repo)?;
        check_id(workspace_dir, "workspace-config-id", workspace)?;
        let meta = fs::metadata(parent)?;
        if !meta.is_dir() || meta.uid() != 0 && meta.uid() != unsafe { libc::geteuid() } ||
            meta.mode() & 0o022 != 0 && meta.mode() & 0o1000 == 0 { return Err(io::Error::other("unprotected jj registry parent")) }
        let mut name = CString::new(parent.join("edwin-jj.XXXXXXXX").as_os_str().as_bytes())?.into_bytes_with_nul();
        if unsafe { libc::mkdtemp(name.as_mut_ptr().cast()) }.is_null() { return Err(io::Error::last_os_error()) }
        name.pop(); // mkdtemp preserved the terminating NUL.
        let path = PathBuf::from(std::ffi::OsString::from_vec(name));
        let mut view = Self { path, dirs: Vec::new() };
        view.dirs.push((view.path.clone(), open_directory(&view.path)?));
        let jj = view.mkdir(view.path.join("jj"))?;
        for (kind, id, dir) in [("repos", repo, repo_dir), ("workspaces", workspace, workspace_dir)] {
            let Some(id) = id else { continue };
            let kind = view.mkdir(jj.join(kind))?;
            let meta = view.mkdir(kind.join(id))?.join("metadata.binpb");
            // jj metadata's protobuf field 1 is the canonical admin path. At our 4096-byte
            // bound the length fits in at most two varint bytes. There are no other fields.
            let bytes = dir.as_os_str().as_bytes(); let n = bytes.len();
            let mut file = OpenOptions::new().write(true).create_new(true).mode(0o400).open(&meta)?;
            if n < 128 { file.write_all(&[10, n as u8])?; }
            else { file.write_all(&[10, n as u8 | 128, (n >> 7) as u8])?; }
            file.write_all(bytes)?; file.set_permissions(Permissions::from_mode(0o400))?; drop(file);
            require_denied(OpenOptions::new().write(true).open(meta))?;
        }
        for (path, dir) in view.dirs.iter().rev() {
            dir.set_permissions(Permissions::from_mode(0o500))?;
            require_denied(OpenOptions::new().write(true).create_new(true).mode(0o600).open(path.join(".write-check")))?;
        }
        Ok(view)
    }

    fn mkdir(&mut self, path: PathBuf) -> io::Result<PathBuf> {
        fs::DirBuilder::new().mode(0o700).create(&path)?;
        self.dirs.push((path.clone(), open_directory(&path)?));
        Ok(path)
    }
}

#[cfg(test)]
#[test]
fn generated_registry_contains_only_immutable_metadata() {
    use std::ffi::OsStr;
    let mut name = *b"/tmp/edwin-registry-test.XXXXXXXX\0";
    assert!(!unsafe { libc::mkdtemp(name.as_mut_ptr().cast()) }.is_null());
    let tmp = fs::canonicalize(OsStr::from_bytes(&name[..name.len()-1])).unwrap();
    let workspace = tmp.join("w".repeat(130));
    let repo = workspace.join("repo");
    fs::create_dir_all(&repo).unwrap();
    let id = "0123456789abcdef0123";
    fs::write(repo.join("config-id"), id).unwrap();
    let registry = |id| Registry::under(&tmp, Some(id), &repo, None, &workspace);
    assert!(registry("0123456789abcdef0124").is_err());
    // The sandbox's /tmp need not have the host's ownership or sticky bit.
    // Exercise both parent policies explicitly without changing the host's /tmp.
    let shared = tmp.join("shared");
    fs::create_dir(&shared).unwrap();
    fs::set_permissions(&shared, Permissions::from_mode(0o777)).unwrap();
    assert_eq!(Registry::under(&shared, Some(id), &repo, None, &workspace).err().unwrap().to_string(), "unprotected jj registry parent");
    match registry(id) {
        Err(e) if e.to_string() == "writable jj configuration registry" => {
            // A privileged caller cannot acquire a view that its child could write.
            let file = repo.join("config-id");
            fs::set_permissions(&file, Permissions::from_mode(0o400)).unwrap();
            OpenOptions::new().write(true).open(file).unwrap();
        }
        Err(e) => panic!("{e}"),
        Ok(view) => {
            let registration = view.path.join("jj/repos").join(id);
            assert_eq!(fs::read_dir(&registration).unwrap().count(), 1);
            assert!(!view.path.join("jj/workspaces").exists());
            let meta = registration.join("metadata.binpb");
            let data = fs::read(&meta).unwrap();
            assert_eq!(data[0], 10);
            assert_eq!(data[1] >> 7, 1);
            assert_eq!(((data[1] & 127) as usize) | ((data[2] as usize) << 7), data.len()-3);
            assert_eq!(&data[3..], repo.as_os_str().as_bytes());
            assert!(OpenOptions::new().write(true).open(meta).is_err());
            assert!(File::create(registration.join("config.toml")).is_err());
            let path = view.path.clone(); drop(view); assert!(!path.exists());
        }
    }
    fs::remove_dir_all(tmp).unwrap();
}
