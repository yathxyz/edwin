use super::{Pty, read, workdir};

#[test]
#[cfg(target_os = "linux")]
fn standalone_babel_runs_explicit_local_blocks_and_tangles() {
    let d = workdir("standalone-babel");
    let sub = d.join("sub");
    std::fs::create_dir_all(sub.join("work")).unwrap();
    let note = sub.join("blocks.md");
    let text = r#"# Local blocks

```scheme {#seed}
(define fixture-number 40)
```

```scheme {#answer in=n=2 tangle=out/answer.scm}
(+ fixture-number n)
```

```sh {#demo dir=work in=n=7}
[ "${PWD##*/}" = work ] || exit 9
printf 'local-%s\n' "$n"
printf 'fixture-stderr\n' >&2
printf ran > launched
```

```sh {#disabled eval=no}
printf bad > disallowed
```

```sh {#failed}
printf 'fixture failure\n'
exit 2
```

```scheme {#after-failure}
99
```
"#;
    std::fs::write(&note, text).unwrap();
    let mut t = Pty::spawn(&d, &["sub/blocks.md"], &[]);
    t.ready();
    assert_eq!(read(&note), text);
    assert!(!sub.join("work/launched").exists(), "opening never runs a block");

    t.keys_until("\x1bxbabel-execute-buffer\r", b"Run all runnable source blocks");
    t.keys_until("n", b"Babel execution cancelled");
    assert!(!sub.join("work/launched").exists(), "declining never runs a block");

    t.keys_until("\x1bxbabel-execute-buffer\r", b"Run all runnable source blocks");
    t.keys_until("y", b"Stopped at failed");
    assert_eq!(read(sub.join("work/launched")), "ran");
    assert!(!sub.join("disallowed").exists());

    t.keys_until("\x1bxbabel-tangle\r", b"Tangle into");
    t.keys_until("n", b"Babel tangle cancelled");
    assert!(!sub.join("out").exists());
    t.keys_until("\x1bxbabel-tangle\r", b"Tangle into");
    t.keys_until("y", b"Tangled");
    assert_eq!(read(sub.join("out/answer.scm")), "(+ fixture-number n)\n");

    t.keys(":wq\r");
    assert_eq!(t.exit(), 0);
    let saved = read(&note);
    assert!(saved.contains("```result {of=answer}\n42\n```"), "{saved}");
    assert!(saved.contains("```result {of=demo}\nlocal-7\nfixture-stderr\n```"), "{saved}");
    assert!(saved.contains("```result {of=failed error}\nfixture failure\n[exit 2]\n```"), "{saved}");
    assert!(!saved.contains("of=disabled"), "{saved}");
    assert!(!saved.contains("of=after-failure"), "{saved}");
}

#[test]
fn standalone_widgets_edit_source_and_live_run_requires_confirmation() {
    let d = workdir("standalone-widgets");
    let note = d.join("widgets.md");
    std::fs::write(&note, "# Widgets\n\n```scheme live name=gain\n(slider -0.5 -1 1 0.25)\n```\n").unwrap();
    let mut t = Pty::spawn(&d, &["widgets.md"], &[]);
    t.ready();
    t.keys_until("\x1b[17~\x1b[C\x1b[C", b"Run gain from");
    t.keys_until("n", b"Babel execution cancelled");
    t.keys_until(":w\r", b"Wrote");
    assert_eq!(read(&note), "# Widgets\n\n```scheme live name=gain\n(slider 0 -1 1 0.25)\n```\n");

    t.keys_until("\x1b[17~\x1b[D", b"Run gain from");
    t.keys_until("y", b"gain: -0.25");
    t.keys(":wq\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(
        read(&note),
        "# Widgets\n\n```scheme live name=gain\n(slider -0.25 -1 1 0.25)\n```\n\n```result {of=gain}\n-0.25\n```\n"
    );
}

#[test]
fn standalone_babel_markdown_keys_replace_remove_results_and_reset_session() {
    let d = workdir("standalone-babel-keys");
    let note = d.join("fixture.md");
    // A named environment keeps the reset message independent of the sandbox's absolute path.
    let text = r#"# Local blocks

```scheme name=example env=key-test
(if (environment-bound? (the-environment) 'fixture-counter)
    (set! fixture-counter (+ fixture-counter 1))
    (eval '(define fixture-counter 1) (the-environment)))
fixture-counter
```
"#;
    std::fs::write(&note, text).unwrap();
    let mut t = Pty::spawn(&d, &["+4", "fixture.md"], &[]);
    t.ready();
    t.keys_until("\x03\x03", b"Run example");
    t.keys_until("y", b"example: 1");
    t.keys_until("\x03\x03", b"Run example");
    t.keys_until("y", b"example: 2");
    t.keys(":w\r");
    t.wait_until("exactly one saved result for the second run", |_| {
        let saved = read(&note);
        (saved.matches("```result").count() == 1 && saved.contains("```result {of=example}\n2\n```"))
            .then_some(())
    });
    t.keys_until("\x03\x16r", b"Environment key-test is empty now");
    t.keys_until("\x03\x16e", b"Run example");
    t.keys_until("y", b"example: 1");
    t.keys("\x03\x16k:wq\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(&note), text);
}

#[test]
#[cfg(target_os = "linux")]
fn standalone_babel_run_cancels_a_waiting_shell_block_without_storing_a_result() {
    let d = workdir("standalone-babel-quit");
    let note = d.join("fixture.md");
    let text = "```sh {#sleeper}\nprintf started > started\nsleep 30\nprintf reached > after-sleep\n```\n";
    std::fs::write(&note, text).unwrap();
    let mut t = Pty::spawn(&d, &["fixture.md"], &[]);
    t.ready();
    t.keys_until("\x1b:(babel-run \"fixture.md\" \"sleeper\")\r", b"Run sleeper");
    t.keys("y");
    t.wait_until("local child startup", |_| d.join("started").exists().then_some(()));
    t.keys_until("\x07", b"Quit");
    t.keys(":wq\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(&note), text);
    assert!(!d.join("after-sleep").exists());
}

#[test]
fn standalone_babel_tangle_refuses_an_alias_of_its_input() {
    let d = workdir("standalone-babel-self");
    let note = d.join("fixture.md");
    let text = "```scheme {tangle=alias.md}\n42\n```\n";
    std::fs::write(&note, text).unwrap();
    std::os::unix::fs::symlink("fixture.md", d.join("alias.md")).unwrap();
    let mut t = Pty::spawn(&d, &["fixture.md"], &[]);
    t.ready().resize(128, 28);
    t.keys_until("\x1bxbabel-tangle\r", b"a note cannot tangle onto itself");
    t.keys(":q\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(&note), text);
}

#[test]
#[cfg(target_os = "linux")]
fn standalone_review_arms_one_target_but_only_saving_the_note_writes_it() {
    let d = workdir("standalone-tangle-on-save");
    let note = d.join("fixture.md");
    let target = d.join("script.sh");
    let text = "# title\n~~~sh {tangle=script.sh}\nprintf ran > executed\n~~~\n";
    std::fs::write(&note, text).unwrap();
    std::fs::write(&target, "old\n").unwrap();
    let mut t = Pty::spawn(&d, &["fixture.md"], &[]);
    t.ready().resize(128, 28);
    t.keys_until("\x1bxbabel-tangle-arm-on-save\r", b"Arm tangle on successful saves");
    t.keys_until("yes\r", b"Tangle on save armed");
    assert_eq!(read(&target), "old\n");
    t.keys("ggiX\x1b");
    t.keys_until(":w\r", b"Wrote");
    t.wait_until("approved script published", |_| {
        std::fs::read_to_string(&target).ok().filter(|s| s == "printf ran > executed\n")
    });
    t.keys(":q\r");
    assert_eq!(t.exit(), 0);
    assert_eq!(read(note), format!("X{text}"));
    assert!(!d.join("executed").exists());
}
