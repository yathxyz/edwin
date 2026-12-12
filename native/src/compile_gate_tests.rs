use super::*;
use crate::proc::{close_cwd, configure_cwd, open_cwd, tests::{test_shell, PinTestDir}};
use std::fs;
use std::process::Child;

// Nix supplies the absolute store interpreter on Linux; the deployed Darwin gate
// never consults this variable. Exercise the very same embedded program/arguments.
fn perl() -> Command {
    let path: PathBuf = std::env::var_os("EDWIN_TEST_PERL").unwrap_or_else(|| "/usr/bin/perl".into()).into();
    assert!(path.is_absolute());
    perl_runner(&path)
}

fn start(cmd: &mut Command) -> (Child, UnixStream) {
    let (parent, child) = UnixStream::pair().unwrap();
    parent.set_read_timeout(Some(std::time::Duration::from_secs(3))).unwrap();
    let child = cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::from(OwnedFd::from(child)))
        .spawn().expect("start Darwin gate (on Nix set EDWIN_TEST_PERL to the store perl)");
    (child, parent)
}

#[test]
fn darwin_gate_executes_the_prepared_bytes_only_after_approval() {
    let dir = PinTestDir::new();
    let name = dir.0.canonicalize().unwrap().join("work");
    fs::create_dir(&name).unwrap();
    fs::create_dir(name.join("tools")).unwrap();
    std::os::unix::fs::symlink(test_shell(), name.join("tools/sh")).unwrap();
    fs::write(name.join("Trap.pm"), b"BEGIN { open(my $f, '>', 'loaded'); exit 99 }").unwrap();
    let value = b"'\"=$HOME\n$(exit 22)\\\xff";
    let pin = open_cwd(&name, &name).unwrap();
    let spec = Spec {
        argv: vec!["sh".into(), "-c".into(), OsStr::from_bytes(b"read -r junk && exit 97; printf '%s\\n%s' \"$0\" \"$VALUE\"; printf '\x80' >&2; : > ran").into()],
        env: vec![("PATH".into(), Some("first:tools".into())), ("VALUE".into(), Some(OsStr::from_bytes(value).into())),
            ("PERL5LIB".into(), Some(".".into())), ("PERL5OPT".into(), Some("-MTrap".into()))],
        cwd_handle: Some(pin), start_gate: true, merge: true, lossy: true, wait_group: true, ..Spec::default()
    };
    let (_, record) = prepare(&spec).unwrap();
    let mut go = perl();
    configure_cwd(&mut go, pin).unwrap();
    close_cwd(pin);
    // The pinned directory is renamed before spawn. A second PATH lookup from the
    // correct directory would now find a non-shell at first/sh.
    let moved = name.with_file_name("moved");
    fs::rename(&name, &moved).unwrap();
    fs::create_dir(&name).unwrap();
    fs::create_dir(moved.join("first")).unwrap();
    std::os::unix::fs::symlink(go.get_program(), moved.join("first/sh")).unwrap();
    let (mut child, mut wire) = start(&mut go);
    drop(go); // release parent copy of the child's socket end
    wire.write_all(&record).unwrap();
    wire.shutdown(Shutdown::Write).unwrap();
    let mut ack = Vec::new();
    wire.read_to_end(&mut ack).unwrap(); // proves that descriptor 2 was rebound
    assert_eq!(ack, [READY]);
    assert!(!moved.join("ran").exists() && !moved.join("loaded").exists());
    #[cfg(target_os = "linux")]
    {
        let proc = Path::new("/proc").join(child.id().to_string());
        assert!(fs::read(proc.join("environ")).unwrap().is_empty());
        let argv = fs::read(proc.join("cmdline")).unwrap();
        assert!(!argv.windows(value.len()).any(|s| s == value));
        assert!(!argv.windows(spec.argv[2].len()).any(|s| s == spec.argv[2].as_bytes()));
    }
    child.stdin.take().unwrap().write_all(GO).unwrap();
    let output = child.wait_with_output().unwrap();
    assert_eq!(output.status.code(), Some(0), "{:?}", output.stdout);
    assert_eq!(output.stdout, [b"sh\n".as_slice(), value, b"\x80"].concat());
    assert!(moved.join("ran").exists() && !name.join("ran").exists() && !moved.join("loaded").exists());
}

fn frame(bytes: &[u8]) -> Vec<u8> {
    [&(bytes.len() as u32).to_be_bytes()[..], bytes].concat()
}

#[test]
fn darwin_gate_refuses_invalid_frames_and_incomplete_release() {
    let command = frame(b"./sh\0: > ran\0");
    let dir = PinTestDir::new();
    std::os::unix::fs::symlink(test_shell(), dir.0.join("sh")).unwrap();
    for (record, release, ack) in [
        (vec![0, 0], &b""[..], false), ((MAX_RECORD as u32 + 1).to_be_bytes().to_vec(), b"", false),
        (command[..command.len()-1].to_vec(), b"", false), ([&command[..], b"x"].concat(), b"", false),
        (frame(b"./sh\0: > ran"), b"", false), (frame(b"sh\0: > ran\0"), b"", false),
        (frame(b"./sh\0\0"), b"", false), (frame(b"./sh\0: > ran\0=x\0"), b"", false),
        (frame(&[b"./sh\0".as_slice(), &vec![b'a'; MAX_COMMAND + 1], b"\0"].concat()), b"", false),
        (command.clone(), b"go", true), (command, b"go\nx", true),
    ] {
        let (mut child, mut wire) = start(perl().current_dir(&dir.0));
        wire.write_all(&record).unwrap();
        wire.shutdown(Shutdown::Write).unwrap();
        let mut reply = Vec::new();
        wire.read_to_end(&mut reply).unwrap();
        assert_eq!(reply, if ack { &[READY][..] } else { &[][..] });
        child.stdin.take().unwrap().write_all(release).unwrap();
        assert_eq!(child.wait().unwrap().code(), Some(125));
        assert!(!dir.0.join("ran").exists());
    }
}
