#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Run with Python 3: integration.py EDWIN [MODULE_DIR]. Requires tmux and notmuch on PATH."""
import argparse
from email import policy
from email.parser import BytesParser
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time


FIXTURES = Path(__file__).resolve().parent / "fixtures"
ROOT_ID = "<edwin-root@example.invalid>"
REPLY_ID = "<edwin-reply@example.invalid>"
SUBJECT = "Résumé café fixture"
QUERY = "subject:Résumé"
SHOW = "*Notmuch Show:"
PLAIN = 'Root plaintext café says "hello".'
HTML = "HTML-only café fallback proof."
ATTACHMENT = "fixture-payload.bin"
PAYLOAD = b"\x00\x01\xff\x7f\x80\x00\r\n\xfe\xff"
OUTBOUND_BODY = "Confirmed synthetic reply from Edwin."
TIMEOUT = 20


def require(condition, problem):
    if not condition:
        raise AssertionError(problem)


def scheme_string(value):
    return json.dumps(str(value), ensure_ascii=False)


def command(argv, root, env, check=True):
    result = subprocess.run(argv, cwd=root, env=env, stdin=subprocess.DEVNULL,
                            capture_output=True, encoding="utf-8", errors="replace", timeout=TIMEOUT)
    if check and result.returncode:
        raise RuntimeError(f"{argv!r} exited {result.returncode}:\n{result.stdout}{result.stderr}")
    return result.stdout


class Terminal:
    def __init__(self, root, env):
        self.root = root
        self.env = env
        config = root / "tmux.conf"
        config.write_text("set-option -g remain-on-exit on\nset-option -g status off\n", encoding="utf-8")
        self.argv = ["tmux", "-u", "-f", str(config), "-S", str(root / "tmux.sock")]
        self.target = "edwin:0.0"

    def tmux(self, *args, check=True):
        return command([*self.argv, *args], self.root, self.env, check=check)

    def start(self, edwin):
        self.tmux("new-session", "-d", "-s", "edwin", "-x", "180", "-y", "38",
                  "--", str(edwin), "-nw")
        self.expect("Standalone Edwin", "*Edwin*", log=False)
        self.keys("M-x")
        self.expect("Command prompt", "M-x", log=False)
        self.enter("notmuch")

    def stop(self):
        try:
            state = ("display-message", "-p", "-t", self.target, "#{pane_dead}")
            if self.tmux(*state, check=False).strip() == "0":
                self.tmux("send-keys", "-t", self.target, "C-g", "M-x", check=False)
                self.tmux("send-keys", "-t", self.target, "-l", "--", "kill-emacs", check=False)
                self.tmux("send-keys", "-t", self.target, "Enter", check=False)
                deadline = time.monotonic() + 2
                while time.monotonic() < deadline and self.tmux(*state, check=False).strip() == "0":
                    time.sleep(0.05)
        finally:
            self.tmux("kill-server", check=False)

    def screen(self):
        return self.tmux("capture-pane", "-p", "-t", self.target).rstrip()

    def keys(self, *keys):
        self.tmux("send-keys", "-t", self.target, *keys)

    def literal(self, text):
        self.tmux("send-keys", "-t", self.target, "-l", "--", str(text))

    def enter(self, text):
        self.literal(text)
        self.keys("Enter")

    def expect(self, stage, *present, absent=(), log=True):
        deadline = time.monotonic() + TIMEOUT
        while True:
            screen = self.screen()
            missing = [text for text in present if text not in screen]
            unexpected = [text for text in absent if text in screen]
            if not missing and not unexpected:
                if log:
                    print(f"\n--- {stage} ---\n{screen}", flush=True)
                return
            if time.monotonic() >= deadline:
                raise AssertionError(f"{stage}: missing {missing!r}; unexpectedly present {unexpected!r}")
            time.sleep(0.05)

    def evaluate(self, expression):
        self.keys("M-:")
        self.expect("Scheme prompt", "Eval:", log=False)
        self.enter(f"(begin {expression} 'notmuch-fixture-ready)")
        self.expect("Scheme execution", "notmuch-fixture-ready", absent=("Eval:",), log=False)

    def row(self, text):
        # Locate a fixture row by its visible data, not by terminal geometry.
        self.evaluate(f"(goto-char (point-min)) (unless (search-forward {scheme_string(text)} #f #t)"
                      ' (error "Missing fixture row")) (beginning-of-line)')

    def at_row(self, text):
        self.evaluate(f"(unless (save-excursion (beginning-of-line)"
                      f" (search-forward {scheme_string(text)} (line-end-position) #t))"
                      f' (error "Expected message summary" {scheme_string(text)}))')


def environment(root):
    # Scope this to child processes. Do not inherit a live tmux server, Edwin daemon,
    # mail configuration, shell startup file, or proxy configuration.
    env = {key: os.environ[key] for key in ("PATH", "LD_LIBRARY_PATH", "DYLD_LIBRARY_PATH", "LOCALE_ARCHIVE")
           if key in os.environ}
    for key in ("HOME", "TMPDIR", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME",
                "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CONFIG_DIRS", "XDG_DATA_DIRS"):
        path = root / key.lower()
        path.mkdir(mode=0o700)
        env[key] = str(path)
    # Even a regression that ignores the explicitly configured argv must not
    # hand this fixture to the host's default sendmail.
    blocked = root / "blocked-transports"
    blocked.mkdir()
    (blocked / "sendmail").symlink_to(Path(shutil.which("false") or "/bin/false").absolute())
    env["PATH"] = os.pathsep.join((str(blocked), env.get("PATH", os.defpath)))
    env.update(LC_ALL="C.UTF-8", TZ="UTC", TERM="xterm-256color", SHELL=shutil.which("sh") or "/bin/sh",
               EDWIN_LOG=str(root / "edwin.log"),
               NOTMUCH_CONFIG=str(root / "notmuch.ini"))
    return env


def prepare(root, env, module):
    maildir = root / "mail"
    for name in ("new", "cur", "tmp"):
        (maildir / name).mkdir(parents=True)
    for fixture in sorted(FIXTURES.glob("*.eml")):
        (maildir / "new" / fixture.name).write_bytes(fixture.read_bytes())
    Path(env["NOTMUCH_CONFIG"]).write_text(
        f"[database]\npath={maildir}\n"
        "[user]\nname=Fixture User\nprimary_email=fixture-user@example.invalid\n"
        "[new]\ntags=inbox;unread;\nignore=\n"
        "[maildir]\nsynchronize_flags=false\n", encoding="utf-8")
    command(["notmuch", "new", "--no-hooks"], root, env)

    config = Path(env["XDG_CONFIG_HOME"]) / "edwin"
    config.mkdir()
    outbound = root / "outbound.eml"
    sendmail = (sys.executable, FIXTURES / "sendmail.py", outbound)
    (config / "init.scm").write_text(
        f"(set! load-path (cons {scheme_string(module)} load-path))\n"
        "(require 'notmuch)\n"
        f"(set! notmuch-sendmail-command (list {' '.join(map(scheme_string, sendmail))}))\n"
        '(set! notmuch-sent-folder "Sent")\n', encoding="utf-8")
    return outbound


def count(root, env, search):
    return int(command(["notmuch", "count", "--", search], root, env))


def assert_outbound(path):
    require(path.is_file(), "The confirmed send did not reach the private sendmail sink")
    with path.open("rb") as stream:
        sent = BytesParser(policy=policy.default).parse(stream)
    for field, expected in (("From", {"fixture-user@example.invalid"}),
                            ("To", {"jose@example.invalid", "partner@example.invalid"}),
                            ("Cc", {"copied@example.invalid"})):
        header = sent[field]
        actual = {address.addr_spec for address in header.addresses} if header else set()
        require(actual == expected, f"Outbound {field}: expected {expected!r}, got {actual!r}")
    require(str(sent["Subject"]) == f"Re: {SUBJECT}", f"Wrong outbound subject: {sent['Subject']!r}")
    require(str(sent["In-Reply-To"]) == REPLY_ID, f"Wrong outbound In-Reply-To: {sent['In-Reply-To']!r}")
    require(str(sent["References"]).split() == [ROOT_ID, REPLY_ID],
            f"Wrong outbound References: {sent['References']!r}")
    body = sent.get_body(preferencelist=("plain",))
    require(body is not None and OUTBOUND_BODY in body.get_content(), "Outbound draft body was not delivered")
    print("Private sendmail: To, Cc, From, Unicode subject, threading headers and edited body verified.", flush=True)


def exercise(term, outbound):
    root, env = term.root, term.env
    require(count(root, env, "*") == 3 and count(root, env, QUERY) == 2, "Fixture did not index as expected")
    term.expect("Hello", "*notmuch-hello*", "Saved searches", "All tags", "inbox (3)", "unread (3)")
    term.keys("s")
    term.expect("Search prompt", "Notmuch search:")
    term.enter(QUERY)
    term.expect("Search shows the Unicode two-message thread", "*notmuch-search*", f"Search: {QUERY}",
                SUBJECT, "[2/2]", absent=("Unrelated fixture thread",))

    term.row(SUBJECT)
    term.keys("+")
    term.expect("Add tag prompt", "Add tag:")
    term.enter("fixture-proof")
    term.expect("Search shows the applied tag", SUBJECT, "fixture-proof", absent=("Add tag:",))
    require(count(root, env, "tag:fixture-proof") == 2 and
            count(root, env, f"tag:fixture-proof and {QUERY}") == 2,
            "Adding the tag should affect both thread messages and no other message")
    command(["notmuch", "tag", "+fixture-refresh", "--", QUERY], root, env)
    term.evaluate("(evil-emacs-state)")
    term.keys("g")
    term.expect("Search refresh reads the database", SUBJECT, "fixture-refresh")
    term.evaluate("(evil-exit-emacs-state)")

    term.row(SUBJECT)
    term.keys("Enter")
    term.expect("Show consumes the decoded MIME thread", SHOW, "Renée", "José", PLAIN, ATTACHMENT,
                HTML, "Visible link label", "[+Quote:", "[+Signature:", "From: Renée",
                absent=("Unchosen HTML alternative marker", "Script sentinel", "127.0.0.1",
                        "remote.gif", "hidden-link", "Prior synthetic text.", "Synthetic signature."))
    term.row("[+Quote:")
    term.keys("Enter")
    term.expect("Show unfolds a quote", "Prior synthetic text.")
    term.keys("Enter")
    term.expect("Show refolds the quote", "[+Quote:", absent=("Prior synthetic text.",))
    term.row("Renée")
    term.keys("Enter")
    term.expect("Show folds a message", SHOW, "Renée", absent=(PLAIN, ATTACHMENT))
    term.keys("Enter")
    term.expect("Show unfolds a message", SHOW, PLAIN, ATTACHMENT)

    term.row(ATTACHMENT)
    term.keys("w")
    term.expect("Binary attachment destination prompt", "Save attachment to:")
    attached = root / "saved attachment.bin"
    term.enter(attached)
    term.expect("Attachment saved", SHOW, "Saved attachment to", "saved attachment.bin",
                absent=("Save attachment to:",))
    require(attached.read_bytes() == PAYLOAD, "Saved attachment does not match the fixture byte for byte")

    term.row("Renée")
    term.keys("r")
    term.expect("Reply to sender uses Reply-To", "To: Reply Desk <reply-desk@example.invalid>",
                f"Subject: Re: {SUBJECT}", f"In-Reply-To: {ROOT_ID}", f"References: {ROOT_ID}",
                absent=("partner@example.invalid",))
    term.keys("C-c", "C-c")
    term.expect("Send asks for confirmation", "type yes to send", "reply-desk@example.invalid")
    require(not outbound.exists(), "Sendmail ran before confirmation")
    term.keys("C-g")
    term.expect("Cancel confirmation keeps the draft", "To: Reply Desk <reply-desk@example.invalid>",
                absent=("type yes to send",))
    require(not outbound.exists(), "Canceling confirmation ran sendmail")
    term.keys("C-c", "C-k")
    term.expect("Discard confirmation", "Discard this draft buffer?", "type yes")
    term.enter("yes")
    term.expect("Discard switched back to Show without sending", SHOW, PLAIN,
                absent=("Discard this draft buffer?",))
    require(not outbound.exists(), "Discarding the draft ran sendmail")

    term.row("Renée")
    term.keys("N")
    term.at_row("José")
    term.keys("P")
    term.at_row("Renée")
    term.keys("N", "R")  # Return to the child, then reply all.
    term.expect("Reply all uses the child and preserves its references", "jose@example.invalid",
                "partner@example.invalid", "Cc: Copied Person <copied@example.invalid>",
                f"Subject: Re: {SUBJECT}", f"In-Reply-To: {REPLY_ID}", f"References: {ROOT_ID} {REPLY_ID}")
    term.evaluate("(evil-emacs-state)")
    term.enter(OUTBOUND_BODY)
    term.expect("Edited reply-all draft", OUTBOUND_BODY, f"In-Reply-To: {REPLY_ID}")
    term.keys("C-c", "C-c")
    term.expect("Reply-all confirmation displays recipients", "type yes to send",
                "jose@example.invalid", "partner@example.invalid", "copied@example.invalid")
    require(not outbound.exists(), "Reply-all reached sendmail while awaiting confirmation")
    term.enter("yes")
    term.expect("Confirmed send returns to Show", SHOW, PLAIN, absent=("type yes to send",))
    assert_outbound(outbound)
    require(count(root, env, "folder:Sent and tag:sent and not tag:inbox and not tag:unread") == 1,
            "The accepted message was not filed as read in the configured Sent folder")
    print("Binary attachment bytes, database tags, inert HTML and sent filing verified.", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("edwin", help="standalone Edwin executable")
    parser.add_argument("module_dir", nargs="?", type=Path, default=FIXTURES.parent.parent,
                        help="directory containing notmuch.scm; defaults to the adjacent version directory")
    options = parser.parse_args()
    edwin = shutil.which(os.path.expanduser(options.edwin))
    if edwin is None:
        parser.error(f"not an executable: {options.edwin}")
    for dependency in ("tmux", "notmuch"):
        if shutil.which(dependency) is None:
            parser.error(f"{dependency} is required on PATH")
    module = options.module_dir.expanduser().resolve()
    if not (module / "notmuch.scm").is_file():
        parser.error(f"no notmuch.scm in {module}")
    with tempfile.TemporaryDirectory(prefix="edwin-notmuch-") as temp:
        root = Path(temp)
        env = environment(root)
        outbound = prepare(root, env, module)
        term = Terminal(root, env)
        try:
            term.start(Path(edwin).absolute())
            exercise(term, outbound)
        except Exception:
            screen = term.tmux("capture-pane", "-p", "-t", term.target, check=False).rstrip()
            print(f"\n--- Last Edwin screen ---\n{screen}", file=sys.stderr)
            log = Path(env["EDWIN_LOG"])
            if log.is_file():
                print(f"\n--- Edwin log ---\n{log.read_text(encoding='utf-8', errors='replace')}", file=sys.stderr)
            raise
        finally:
            term.stop()


if __name__ == "__main__":
    main()
