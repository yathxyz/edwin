#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Exercise an installed edwin, edwinclient and edwind with private Maildirs and a file-only transport."""
import argparse
from collections import Counter
from contextlib import contextmanager, ExitStack
from email import policy
from email.headerregistry import Address
from email.message import EmailMessage
from email.parser import BytesParser
import json
import os
from pathlib import Path
import shutil
import socket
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
DISCARD_DRAFT = "Kill buffer “*notmuch draft*” and discard its unsaved changes? (y or n)"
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
    def __init__(self, root, env, client):
        self.root = root
        self.env = env
        self.client = client
        config = root / "tmux.conf"
        config.write_text("set-option -g remain-on-exit on\nset-option -g status off\n", encoding="utf-8")
        self.argv = ["tmux", "-u", "-f", str(config), "-S", str(root / "tmux.sock")]
        self.target = "edwin:0.0"

    def tmux(self, *args, check=True):
        return command([*self.argv, *args], self.root, self.env, check=check)

    def start(self, edwin):
        if self.client:
            argv = [*self.client, "-t", str(self.root / "notes" / "welcome.txt")]
            ready = "Notmuch attached terminal fixture."
        else:
            argv, ready = [str(edwin), "-nw"], "*scratch*"
        self.tmux("new-session", "-d", "-s", "edwin", "-x", "180", "-y", "38", "--", *argv)
        self.expect("Frame ready", ready, log=False)
        self.mx("notmuch")

    def mx(self, name):
        self.keys("M-x")
        self.expect("Command prompt", "M-x", log=False)
        self.enter(name)

    def cli(self, *forms):
        return command([*self.client, "-e", *forms], self.root, self.env).strip()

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
        counts = Counter(present)
        deadline = time.monotonic() + TIMEOUT
        while True:
            screen = self.screen()
            missing = [text for text, count in counts.items() if screen.count(text) < count]
            unexpected = [text for text in absent if text in screen]
            if not missing and not unexpected:
                if log:
                    print(f"\n--- {stage} ---\n{screen}", flush=True)
                return
            if time.monotonic() >= deadline:
                raise AssertionError(f"{stage}: missing {missing!r}; unexpectedly present {unexpected!r}")
            time.sleep(0.05)

    def evaluate(self, expression, *, owner=False):
        # A terminal's point and Evil state are frame-local. A transport/program setting belongs to its owner.
        if self.client and not owner:
            prompt = "Eval in frame:"
            self.mx("eval-in-frame")
        else:
            prompt = "Eval:"
            self.keys("M-:")
        self.expect("Scheme prompt", prompt, log=False)
        self.enter(f"(begin {expression} 'notmuch-fixture-ready)")
        self.expect("Scheme execution", "notmuch-fixture-ready", absent=(prompt,), log=False)

    def row(self, text):
        # Locate a fixture row by its visible data, not by terminal geometry.
        self.evaluate(f"(goto-char (point-min)) (unless (search-forward {scheme_string(text)} #f #t)"
                      ' (error "Missing fixture row")) (beginning-of-line)')

    def at_row(self, text):
        self.evaluate(f"(unless (save-excursion (beginning-of-line)"
                      f" (search-forward {scheme_string(text)} (line-end-position) #t))"
                      f' (error "Expected message summary" {scheme_string(text)}))')


def python_program(path, body):
    path.write_text(f"#!{sys.executable}\n" + body, encoding="utf-8")
    path.chmod(0o700)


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
    # Even a regression that silently falls back to `sendmail -t` must leave only a marker, never deliver mail.
    programs = root / "bin"
    programs.mkdir()
    python_program(programs / "sendmail", "import pathlib, sys\n"
                   f"pathlib.Path({str(root / 'unexpected-program')!r}).write_text(sys.argv[0])\n"
                   "sys.exit(70)\n")
    (programs / "fixture-python").symlink_to(sys.executable)
    env["PATH"] = os.pathsep.join((str(programs), env.get("PATH", os.defpath)))
    env.update(LC_ALL="C.UTF-8", TZ="UTC", TERM="xterm-256color", SHELL=shutil.which("sh") or "/bin/sh",
               EDWIN_LOG=str(root / "edwin.log"),
               NOTMUCH_CONFIG=str(root / "notmuch.ini"))
    return env


def prepare(root, env):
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
    # No load-path mutation, checkout, or transport: test the installed module and its actual defaults.
    # Expected command errors must return to the draft, not suspend the test frame in the debugger.
    (config / "init.scm").write_text("(require 'notmuch)\n(set! notmuch-sent-folder \"Sent\")\n"
                                    "(when (image-server?) (set! debug-on-error #f))\n", encoding="utf-8")
    return root / "outbound.eml"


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


def cancel_slow_search(term):
    # This command can *never* complete normally until the harness releases the socket. Accept proves the
    # real child is alive; EOF after C-g proves that cancellation stopped it rather than just hiding the wait.
    gate = term.root / "slow.sock"
    python_program(term.root / "bin" / "slow-notmuch",
                   "import socket, sys\n"
                   "assert sys.argv[1] == 'search' and sys.argv[-1] == 'tag:waiting'\n"
                   "with socket.socket(socket.AF_UNIX) as s:\n"
                   f"    s.connect({str(gate)!r})\n"
                   "    s.recv(1)\n"
                   "print('[]')\n")
    term.evaluate('(set! notmuch-program "slow-notmuch")', owner=True)
    with socket.socket(socket.AF_UNIX) as listener:
        listener.bind(str(gate))
        listener.listen(1)
        listener.settimeout(TIMEOUT)
        term.keys("s")
        term.expect("Slow search prompt", "Notmuch search:", log=False)
        term.enter("tag:waiting")
        conn, _ = listener.accept()
        with conn:
            conn.settimeout(5)
            if term.client:
                require(term.cli("(featurep 'notmuch)") == "#t", "Daemon did not answer during search")
            term.keys("C-g")
            require(conn.recv(1) == b"", "C-g did not stop the slow search")
    term.evaluate('(set! notmuch-program "notmuch")', owner=True)
    term.expect("Cancelled search left its original buffer usable", "*notmuch-hello*", absent=("Search: tag:waiting",))


def address_message(root, env, name, sender, recipients=(), outgoing=False):
    mail = EmailMessage(policy=policy.SMTP)
    mail["From"] = sender
    mail["To"] = recipients or Address("Fixture User", "fixture-user", "example.invalid")
    mail["Date"] = "Fri, 14 Mar 2025 10:00:00 +0000"
    mail["Message-ID"] = f"<{name}@example.invalid>"
    mail["Subject"] = "Address book fixture"
    mail.set_content("Synthetic address book entry.")
    (root / "mail" / "new" / name).write_bytes(mail.as_bytes())
    command(["notmuch", "new", "--no-hooks"], root, env)
    tags = ["+address-fixture", "+address-outgoing" if outgoing else "-address-outgoing"]
    command(["notmuch", "tag", *tags, "--", f"id:{name}@example.invalid"], root, env)


def exercise_addresses(term, env):
    root = term.root
    me = Address("Fixture User", "fixture-user", "example.invalid")
    # GMime drops double quotes inside the decoded text of an encoded-word.
    # Use separate entries for an encoded Unicode name and an ASCII quoted pair.
    frequent = Address("Léa, Jo", "rank-frequent", "example.invalid")
    written = Address('Zed, "Written"', "rank-written", "example.invalid")
    received = Address("Aardvark Received", "rank-received", "example.invalid")
    address_message(root, env, "address-sent-1", me, (frequent, written), outgoing=True)
    address_message(root, env, "address-sent-2", me, (frequent,), outgoing=True)
    for i in range(3):
        address_message(root, env, f"address-in-{i}", received)
    address_message(root, env, "address-in-variant", Address("Alternate Zed", "RANK-WRITTEN", "example.invalid"))
    term.evaluate('(set! notmuch-address-query "tag:address-fixture")'
                  ' (set! notmuch-address-sent-query "tag:address-outgoing")', owner=True)
    term.mx("notmuch-compose")
    term.expect("New draft for address completion", "*notmuch draft*", "To:")
    draft = ('From: Fixture User <fixture-user@example.invalid>\n'
             'To: "Existing, Person" <existing@example.invalid>, rank-old, keep@example.invalid\n'
             'Cc: Lé\nBcc: "Zed, \\"Written\\"" <rank-wri\nSubject: Keep this\n\nTo: rank\n')
    term.evaluate(f"(evil-emacs-state) (erase-buffer) (insert {scheme_string(draft)})"
                  ' (goto-char (point-min)) (search-forward ", rank")')

    # A slow child proves both that typing continues and that C-g cancels the real
    # process in standalone and at the hub. Its stale result must not alter the draft.
    gate = root / "slow-address.sock"
    python_program(root / "bin" / "slow-address-notmuch",
                   "import socket, sys\n"
                   "assert sys.argv[1] == 'address' and sys.argv[-1] == 'tag:address-fixture'\n"
                   "with socket.socket(socket.AF_UNIX) as s:\n"
                   f"    s.connect({str(gate)!r})\n"
                   "    s.recv(1)\n"
                   "print('[]')\n")
    term.evaluate('(set! notmuch-program "slow-address-notmuch")', owner=True)
    with socket.socket(socket.AF_UNIX) as listener:
        listener.bind(str(gate))
        listener.listen(1)
        listener.settimeout(TIMEOUT)
        term.keys("C-c", "Tab")
        conn, _ = listener.accept()
        with conn:
            conn.settimeout(5)
            term.literal("x")
            term.expect("Typing continues while address lookup runs", "rankx-old", log=False)
            term.keys("C-g")
            require(conn.recv(1) == b"", "C-g did not stop the slow address lookup")
    term.evaluate('(set! notmuch-program "notmuch")', owner=True)
    term.evaluate('(goto-char (point-min)) (search-forward "rankx") (delete-region (- (point) 1) (point))')
    lea = '"Léa, Jo" <rank-frequent@example.invalid>'
    zed = r'"Zed, \"Written\"" <rank-written@example.invalid>'
    term.keys("C-c", "Tab")
    term.expect("Address popup lists ranked and deduplicated matches", lea, zed, "Aardvark Received",
                absent=("Alternate Zed",))
    # RET without movement chooses the most frequent outgoing match, ahead of
    # the more frequent receive-only mailbox and the alphabetically earlier one.
    term.keys("Enter")
    term.expect("To completion replaced only the current mailbox",
                f'To: "Existing, Person" <existing@example.invalid>, {lea}, keep@example.invalid')

    term.evaluate('(goto-char (point-min)) (search-forward "Cc: Lé")'
                  " (put-text-property (- (point) 1) (point) 'read-only #t)")
    term.keys("C-c", "Tab")
    term.expect("Read-only region refused", "Address target is read-only", "Cc: Lé")
    term.evaluate("(remove-text-property (- (point) 1) (point) 'read-only) (set-buffer-read-only! #t)")
    term.keys("C-c", "Tab")
    term.expect("Read-only buffer refused", "Address target is read-only", "Cc: Lé")
    term.evaluate("(set-buffer-read-only! #f)")
    term.keys("C-c", "Tab")
    # To already contains this address. Wait for a second copy, in the Cc popup.
    term.expect("Cc matches a partial Unicode display name", "Cc: Lé", lea, lea)
    term.keys("Tab")
    term.expect("Cc completion preserved quoted Unicode name", f"Cc: {lea}")
    term.evaluate(f'(unless (equal? (notmuch--compose-mailboxes {scheme_string(lea)})'
                  ' \'(("rank-frequent@example.invalid" . "Léa, Jo"))) (error "Name did not round trip"))')

    term.evaluate('(goto-char (point-min)) (search-forward "<rank-wri")'
                  ' (narrow-to-region (- (point) 8) (point))')
    term.keys("C-c", "Tab")
    term.expect("Narrowing that clips a mailbox refuses completion", "not in an accessible To, Cc or Bcc",
                "rank-wri")
    term.evaluate('(widen) (narrow-to-region (+ (line-beginning-position) 5) (line-end-position))')
    term.keys("C-c", "Tab")
    term.expect("Bcc completion sees the header outside the narrowing", zed)
    term.keys("Enter")
    term.evaluate(f'(unless (string=? (buffer-string) {scheme_string(zed)})'
                  ' (error "Bcc completion changed the restriction or mailbox")) (widen)'
                  ' (goto-char (point-max)) (forward-line -1)'
                  ' (narrow-to-region (line-beginning-position) (line-end-position)) (goto-char (point-max))')
    term.keys("C-c", "Tab")
    term.expect("A header-looking body line remains body while narrowed", "not in an accessible To, Cc or Bcc")
    term.evaluate("(widen)")
    term.keys("C-c", "C-k")
    term.expect("Discard address fixture draft", DISCARD_DRAFT)
    term.keys("y")
    term.expect("Returned to Hello", "*notmuch-hello*", absent=(DISCARD_DRAFT,))

    term.mx("notmuch-address-lookup")
    term.expect("Lookup is available outside compose", "Look up address:")
    term.enter("rank-")
    term.expect("Lookup shows ranked choices in the minibuffer", "Choose address:", lea, "Aardvark Received")
    term.keys("Down", "Enter")
    term.expect("Lookup copied the selected mailbox", "Copied address to the kill ring")
    term.evaluate(f'(unless (string=? (car kill-ring) {scheme_string(zed)})'
                  ' (error "Wrong address copied"))')

    address_message(root, env, "address-late", Address("Late Arrival", "late-arrival", "example.invalid"))
    term.mx("notmuch-address-lookup")
    term.expect("Cached lookup prompt", "Look up address:", log=False)
    term.enter("late-arrival")
    term.expect("Cache stays stable after new mail", "No matching notmuch addresses")
    term.mx("notmuch-address-refresh")
    term.expect("Explicit address refresh", "Notmuch address cache cleared")
    term.evaluate('(switch-to-buffer (get-buffer-create "*address insertion*")) (evil-emacs-state)')
    # A numeric prefix of one avoids repeating the first typed M-x character.
    term.keys("C-u", "1")
    term.mx("notmuch-address-lookup")
    term.expect("Insert lookup prompt", "Look up address:", log=False)
    term.enter("late-arr")
    term.expect("Refreshed lookup sees new mail", "Choose address:", "Late Arrival <late-arrival@example.invalid>")
    term.keys("Enter")
    term.expect("Lookup inserted the chosen address", "Late Arrival <late-arrival@example.invalid>",
                absent=("Choose address:",))
    term.evaluate('(unless (string=? (buffer-string) "Late Arrival <late-arrival@example.invalid>")'
                  ' (error "Lookup did not insert at point"))')
    term.mx("notmuch")
    term.expect("Returned to Hello after address lookup", "*notmuch-hello*", log=False)


HTML_FIXTURES = FIXTURES / "html"
RECEIVER_PORT = b"RECEIVER_PORT"
HOSTILE_ABSENT = ("sentinel", "Tracking pixel alt", "Inline logo alt", "127.0.0.1", "prefetch.example.com",
                  "javascript:", "onload", "cid:", "<p", "</")
# Today's text rendering of each fixture (step 1 of docs/design/mail-html.md): (message id, present, absent).
HTML_VIEWS = (
    # A plain alternative wins; the hostile HTML and its multipart/related image are never rendered.
    ("edwin-html-hostile-alternative",
     ("Hostile alternative plain text wins.", "[Attachment 5: (unnamed) (image/gif)]"),
     ("Hostile HTML", "Inline style block text.", "bank.example.com", *HOSTILE_ABSENT)),
    # With no plain part the HTML is stripped to text: script, style, title and every attribute are dropped
    # (link targets, form values, srcdoc, alt), element text stays, including a link label naming another host.
    # Escape and BEL characters and bidi overrides are removed; the rest of an escape sequence stays as text.
    ("edwin-html-hostile-only",
     ("Hostile HTML visible paragraph.\nInline style block text.\nForm button label\n"
      "https://bank.example.com/login\nJavascript link label\nIframe fallback text.\n"
      "Object fallback text. SVG link label\nEscape probe [2J]0;title done.\n"
      "Bidi probe txet desrever done.\nHostile HTML closing paragraph.\n[Attachment 3: (unnamed) (image/gif)]",),
     HOSTILE_ABSENT),
    ("edwin-html-latin1", ("Latin-1 plain: café crème £5.",), ("Latin-1 HTML alternative",)),
    # notmuch decodes ISO-8859-1 as Windows-1252.
    ("edwin-html-latin1-only", ("Latin-1 HTML: naïve café £5.\nWindows-1252 bytes: “quoted” €.",), ()),
    # Bytes invalid in the declared UTF-8 are silently dropped by notmuch's JSON, so by the text view.
    # The page reads the raw part instead (HTML_PAGES).
    ("edwin-html-wrong-charset", ("Declared UTF-8: caf nave end.",), ("café",)),
    # notmuch passes an unknown charset's bytes through unconverted; Edwin replaces the invalid UTF-8,
    # and the part's own <meta charset> has no effect.
    ("edwin-html-unknown-charset", ("Unknown charset: caf\ufffd end.",), ("café",)),
    # A 2.3 MiB HTML alternative still fits notmuch's JSON under the 4 MiB capture limit; the plain part wins.
    ("edwin-html-oversize", ("Oversize plain alternative wins.",), ("Oversize filler",)),
)
# Attached, the show view adds one line per HTML part (step 3 of docs/design/mail-html.md); standalone adds none.
HTML_LINES = {
    "edwin-html-hostile-alternative": ("[HTML part 4: H opens it as a page]",),
    "edwin-html-hostile-only": ("[HTML part 2: H opens it as a page]",),
    "edwin-html-latin1": ("[HTML part 3: H opens it as a page]",),
    "edwin-html-latin1-only": ("[HTML part 1: H opens it as a page]",),
    "edwin-html-wrong-charset": ("[HTML part 1: H opens it as a page]",),
    "edwin-html-unknown-charset": ("[HTML part 1: H opens it as a page]",),
    "edwin-html-oversize": ("[HTML part 3: over 2 MiB, too large to open as a page]",),
}
# What notmuch-show-html-part returns for a fixture: its file, the codec Edwin's text matches and the part's line.
# A part declared UTF-8 is read raw, so bad bytes become U+FFFD; notmuch converts ISO-8859-1 as Windows-1252
# and passes an unknown charset's bytes through.
HTML_PAGES = (
    ("edwin-html-hostile-alternative", "hostile-alternative.eml", "utf-8", 4),
    ("edwin-html-hostile-only", "hostile-html.eml", "utf-8", 2),
    ("edwin-html-latin1-only", "charset-latin1-html.eml", "cp1252", 1),
    ("edwin-html-wrong-charset", "charset-wrong.eml", "utf-8", 1),
    ("edwin-html-unknown-charset", "charset-unknown.eml", "utf-8", 1),
)


MULTIBYTE_HTML = "<html><body><p>" + "\u00e9" * 1_048_577 + "</p></body></html>\n"
TWO_PARTS = ("<html><body><p>First HTML part text.</p></body></html>\n",
             "<html><body><p>Second HTML part text.</p></body></html>\n")


def oversize_message(name, subject, plain, size):
    mail = EmailMessage(policy=policy.SMTP)
    mail["From"] = Address("Oversize Sender", "sender", "example.org")
    mail["To"] = Address("Fixture Reader", "reader", "example.com")
    mail["Date"] = "Mon, 01 Dec 2025 10:00:00 +0000"
    mail["Message-ID"] = f"<{name}@example.org>"
    mail["Subject"] = subject
    filler = "<p>" + "Oversize filler line. " * 40 + "</p>\n"
    html = ("<html><body>\n<p>Oversize HTML first line.</p>\n" + filler * (size // len(filler) + 1)
            + "<p>Oversize HTML last line.</p>\n</body></html>\n")
    if plain:
        mail.set_content(plain)
        mail.add_alternative(html, subtype="html")
    else:
        mail.set_content(html, subtype="html")
    return mail.as_bytes()


def html_fixtures(root, env, port):
    for fixture in sorted(HTML_FIXTURES.glob("*.eml")):
        data = fixture.read_bytes().replace(RECEIVER_PORT, str(port).encode())
        (root / "mail" / "new" / fixture.name).write_bytes(data)
    # Generated rather than committed: HTML parts over the design's 2 MiB cap, one just under it, one
    # just over notmuch-show-html-text-limit (262,144 characters) and one over the 4 MiB capture limit.
    for name, subject, plain, size in (
            ("edwin-html-oversize", "Oversize HTML fixture", "Oversize plain alternative wins.", 2_300_000),
            ("edwin-html-oversize-only", "Oversize HTML-only fixture", None, 2_300_000),
            ("edwin-html-large-only", "Large HTML-only fixture", None, 2_000_000),
            ("edwin-html-budget-only", "Budget HTML-only fixture", None, 300_000),
            ("edwin-html-over-capture", "Over capture HTML fixture", "Over capture plain.", 4_500_000)):
        (root / "mail" / "new" / name).write_bytes(oversize_message(name, subject, plain, size))
    # Just over the 2 MiB cap in UTF-8 bytes while about half of it in characters.
    mail = EmailMessage(policy=policy.SMTP)
    mail["From"] = Address("Oversize Sender", "sender", "example.org")
    mail["Message-ID"] = "<edwin-html-multibyte-only@example.org>"
    mail["Subject"] = "Multibyte HTML-only fixture"
    mail.set_content(MULTIBYTE_HTML, subtype="html")
    (root / "mail" / "new" / "edwin-html-multibyte-only").write_bytes(mail.as_bytes())
    # Two HTML parts in one message, so that H on a part's line must choose that part. LF line ends, as
    # TWO_PARTS has them: the part is read raw.
    mail = EmailMessage(policy=policy.default)
    mail["From"] = Address("Hostile Sender", "sender", "example.org")
    mail["Message-ID"] = "<edwin-html-two-parts@example.org>"
    mail["Subject"] = "Two HTML parts fixture"
    mail.set_content(TWO_PARTS[0], subtype="html")
    mail.make_mixed()
    second = EmailMessage(policy=policy.default)
    second.set_content(TWO_PARTS[1], subtype="html")
    mail.attach(second)
    (root / "mail" / "new" / "edwin-html-two-parts").write_bytes(mail.as_bytes())
    # Declared UTF-8, but past the 4 MiB capture limit in bytes notmuch's JSON drops: the view opens,
    # and only the raw read meets the limit.
    (root / "mail" / "new" / "edwin-html-invalid-bulk").write_bytes(
        b"From: Oversize Sender <sender@example.org>\nMessage-ID: <edwin-html-invalid-bulk@example.org>\n"
        b"Subject: Invalid bulk HTML fixture\nMIME-Version: 1.0\nContent-Type: text/html; charset=utf-8\n"
        b"Content-Transfer-Encoding: 8bit\n\n<html><body><p>Invalid bulk first line.</p>\n"
        + (b"\xff" * 900 + b"\n") * 5000 + b"</body></html>\n")
    command(["notmuch", "new", "--no-hooks"], root, env)


def show_message(term, mid):
    term.mx("notmuch-show")
    term.expect("Show query prompt", "Notmuch show query:", log=False)
    term.enter(f"id:{mid}@example.org")


def check_show_text(term, present, absent):
    # The whole buffer, not only the visible screen. Control characters are built in Scheme.
    term.evaluate("(let ((text (buffer-string)))"
                  " (for-each (lambda (s) (unless (string-search-forward s text 0)"
                  ' (error "Missing from show view:" s)))'
                  f" (list {' '.join(map(scheme_string, present))}))"
                  " (for-each (lambda (s) (when (string-search-forward s text 0)"
                  ' (error "Unexpected in show view:" s)))'
                  f" (list {' '.join(map(scheme_string, absent))}"
                  " (string (integer->char 27)) (string (integer->char 7))"
                  " (string (integer->char #x202e)) (string (integer->char #x202c)))))")


def scheme_literal(text):
    # Printable ASCII only, so that the terminal types it unchanged.
    return '"' + "".join(c if 0x20 <= ord(c) < 0x7f and c not in '"\\' else
                         "\\" + c if c in '"\\' else f"\\x{ord(c):x};" for c in text) + '"'


def html_payload(path, codec):
    mail = BytesParser(policy=policy.default).parsebytes(path.read_bytes())
    part = next(part for part in mail.walk() if part.get_content_type() == "text/html")
    return part.get_payload(decode=True).decode(codec, errors="replace")


def html_page(term, tag, check="#t", args="(buffer-name) (point) (buffer-server-version)"):
    # The path the frame's command will take: server-eval-async from the frame, with the frame's settled version.
    # Evaluation shows a future's value when it settles, so return #t at once; the answer's message then
    # replaces it in the echo area, and the caller waits for that message.
    # It is assembled in Scheme: the typed expression, still on screen, must not match it.
    term.mx("eval-in-frame")
    term.expect("Scheme prompt", "Eval in frame:", log=False)
    term.enter(f"(begin (future-then (server-eval-async (list 'notmuch-show-html-part {args}))"
               f' (lambda (r) (if {check} (message "html-page-~a-{tag}" \'ok)'
               f' (message "html-page-~a-{tag}: ~s" \'wrong (substring (car r) 0 (min 160 (string-length (car r)))))))'
               f' (lambda (e) (message "html-page-~a-{tag}: ~a" \'refused (error-message e)))) #t)')


def exercise_html_pages(term):
    for mid, name, codec, part in HTML_PAGES:
        expected = html_payload(term.root / "mail" / "new" / name, codec)
        if mid == "edwin-html-wrong-charset":
            require("caf\ufffd na\ufffdve" in expected, "Expected U+FFFD for the invalid UTF-8 bytes")
        show_message(term, mid)
        term.expect(f"Show {mid} for its page", f"*Notmuch Show: id:{mid}@example.org*", f"[HTML part {part}:")
        check = (f"(and (equal? (car r) {scheme_literal(expected)})"
                 f" (equal? (cdr (assq 'message-id (cadr r))) \"{mid}@example.org\"))")
        # Point on the message summary chooses its first HTML part; on a part's line, that part.
        html_page(term, mid + "-summary", check)
        term.expect(f"Page HTML of {mid} from its summary", f"html-page-ok-{mid}-summary")
        term.row(f"[HTML part {part}:")
        html_page(term, mid + "-line", check)
        term.expect(f"Page HTML of {mid} from its line", f"html-page-ok-{mid}-line")
    html_page(term, "stale", args="(buffer-name) (point) (+ 1 (buffer-server-version))")
    term.expect("A stale version is refused", "html-page-refused-stale: The message view changed or is not current")
    html_page(term, "listing", args='"*notmuch-hello*" (point) (buffer-server-version)')
    term.expect("A buffer that is not a show view is refused", "html-page-refused-listing: Not a notmuch show buffer")
    # Over the text budget but under the page cap: named in the view, and the page gets it whole.
    expected = html_payload(term.root / "mail" / "new" / "edwin-html-large-only", "utf-8")
    require(2_000_000 < len(expected) <= 2_097_152, f"Large fixture is {len(expected)} characters")
    show_message(term, "edwin-html-large-only")
    term.expect("Large HTML-only view names the part", "*Notmuch Show: id:edwin-html-large-only@example.org*",
                "[HTML part 1: too large to show as text]",
                "[HTML part 1: H opens it as a page]", absent=("Oversize HTML first line.", "Timed out"))
    html_page(term, "large", f"(and (= (string-length (car r)) {len(expected)})"
                             f" (string-prefix? {scheme_literal(expected[:60])} (car r))"
                             f" (string-suffix? {scheme_literal(expected[-40:])} (car r)))")
    term.expect("Large page HTML arrives whole", "html-page-ok-large")
    show_message(term, "edwin-html-oversize-only")
    term.expect("Oversize HTML-only view opens in time", "*Notmuch Show: id:edwin-html-oversize-only@example.org*",
                "[HTML part 1: too large to show as text]",
                "[HTML part 1: over 2 MiB, too large to open as a page]",
                absent=("Oversize HTML first line.", "Timed out"))
    html_page(term, "oversize")
    term.expect("Oversize page is refused", "html-page-refused-oversize: HTML part 1 is over 2 MiB")
    # The cap counts UTF-8 bytes, not characters.
    require(len(MULTIBYTE_HTML) < 2_097_152 < len(MULTIBYTE_HTML.encode()), "Multibyte fixture misses the cap")
    show_message(term, "edwin-html-multibyte-only")
    term.expect("Multibyte view names the part", "*Notmuch Show: id:edwin-html-multibyte-only@example.org*",
                "[HTML part 1: over 2 MiB, too large to open as a page]", absent=("Timed out",))
    html_page(term, "multibyte")
    term.expect("Multibyte page is refused", "html-page-refused-multibyte: HTML part 1 is over 2 MiB")
    # The raw read stops at the process primitive's 4 MiB capture limit; the child is stopped.
    show_message(term, "edwin-html-invalid-bulk")
    term.expect("Invalid bulk view opens", "*Notmuch Show: id:edwin-html-invalid-bulk@example.org*",
                "Invalid bulk first line.", "[HTML part 1: H opens it as a page]")
    html_page(term, "capture")
    term.expect("Raw read past the capture limit is refused", "html-page-refused-capture: process-error: process-run-async: Hub pipe adapter exited without a complete result")


# A stand-in for Workbench's frame-local procedure: it keeps what H passes and says only that it was called.
H_STUB = ("(define wb-test-got #f)"
          " (define (wb-show-mail-html html info) (set! wb-test-got (list html info)) (message \"h-stub-~a\" 'called) #t)")
H_STANDALONE = "Opening an HTML part as a page needs Edwin attached to edwind"
H_UNBOUND = "Opening an HTML part as a page needs Workbench"


def press_h(term, stage, *present):
    term.evaluate("(set! wb-test-got #f)")
    term.keys("H")
    term.expect(stage, *(present or ("h-stub-called",)), log=False)


def h_not_called(term):
    term.evaluate('(when wb-test-got (error "H called wb-show-mail-html"))')


def h_passed(term, tag, mid, length, *, contains=None):
    # What the stub received is exactly what the daemon procedure returns for the same buffer, point and version.
    check = f"(= (string-length (car wb-test-got)) {length})"
    if contains:
        check += f" (string-search-forward {scheme_string(contains)} (car wb-test-got) 0)"
    term.evaluate(f"(unless (and wb-test-got {check}"
                  f" (equal? (cdr (assq 'message-id (cadr wb-test-got))) \"{mid}@example.org\"))"
                  ' (error "H passed another part"))')
    term.mx("eval-in-frame")
    term.expect("Scheme prompt", "Eval in frame:", log=False)
    term.enter("(begin (future-then (server-eval-async (list 'notmuch-show-html-part"
               " (buffer-name) (point) (buffer-server-version)))"
               f" (lambda (r) (message (if (equal? r wb-test-got) \"h-same-~a-{tag}\" \"h-differs-~a-{tag}\") 'as))"
               f" (lambda (e) (message \"h-same-~a-{tag}: ~a\" 'refused (error-message e)))) #t)")
    term.expect(f"H passes what the daemon returns for {tag}", f"h-same-as-{tag}")
    # The HTML went only to the stub: no frame buffer (*Messages* included), kill ring entry or echo text has it.
    term.evaluate("(let ((html (car wb-test-got)))"
                  " (for-each (lambda (b) (when (string-search-forward html (with-current-buffer b (buffer-string)) 0)"
                  ' (error "HTML in a frame buffer:" (buffer-name b)))) (buffer-list))'
                  " (let loop ((i 0)) (when (< i (kill-ring-length))"
                  ' (when (string-search-forward html (current-kill i) 0) (error "HTML in the kill ring"))'
                  " (loop (+ i 1))))"
                  " (let ((m (current-message))) (when (and (string? m) (string-search-forward html m 0))"
                  ' (error "HTML in the echo area"))))')


def exercise_h_command(term):
    # Step 6 of docs/design/mail-html.md: H in an attached frame, through a stub of Workbench's procedure.
    show_message(term, "edwin-html-hostile-only")
    term.expect("Show for H without Workbench", "*Notmuch Show: id:edwin-html-hostile-only@example.org*")
    term.keys("H")
    term.expect("H without wb-show-mail-html says so", H_UNBOUND)
    term.evaluate(H_STUB)
    for mid, name, codec, part in HTML_PAGES:
        expected = html_payload(term.root / "mail" / "new" / name, codec)
        show_message(term, mid)
        term.expect(f"Show {mid} for H", f"*Notmuch Show: id:{mid}@example.org*", f"[HTML part {part}:")
        press_h(term, f"H on the summary of {mid}")
        h_passed(term, mid + "-summary", mid, len(expected))
        term.row(f"[HTML part {part}:")
        press_h(term, f"H on the part line of {mid}")
        h_passed(term, mid + "-line", mid, len(expected))
        # Nor did it reach a buffer on edwind.
        found = term.cli(f"(let ((html {scheme_string(expected)}) (found #f))"
                         " (for-each (lambda (b) (when (string-search-forward html (with-current-buffer b (buffer-string)) 0)"
                         " (set! found (buffer-name b)))) (buffer-list)) found)")
        require(found == "#f", f"The HTML of {mid} is in an edwind buffer: {found}")
    mid = "edwin-html-two-parts"
    show_message(term, mid)
    term.expect("Show two HTML parts", f"*Notmuch Show: id:{mid}@example.org*",
                "[HTML part 2: H opens it as a page]", "[HTML part 3: H opens it as a page]")
    mail = BytesParser(policy=policy.default).parsebytes((term.root / "mail" / "new" / mid).read_bytes())
    parts = [part.get_payload(decode=True).decode() for part in mail.walk() if part.get_content_type() == "text/html"]
    require(parts == list(TWO_PARTS), f"Two-part fixture holds {parts!r}")
    for part, html, text in ((3, TWO_PARTS[1], "Second HTML part text."), (2, TWO_PARTS[0], "First HTML part text.")):
        term.row(f"[HTML part {part}:")
        press_h(term, f"H on HTML part {part}")
        h_passed(term, f"{mid}-{part}", mid, len(html), contains=text)
    # A local edit the daemon has not acknowledged leaves the view unsettled: H refuses without asking it.
    # The daemon would refuse an edit to its read-only view, so it lets this one through.
    term.cli(f'(set-buffer-read-only! #f (get-buffer "*Notmuch Show: id:{mid}@example.org*"))')
    term.evaluate("(set! wb-test-got #f)"
                  ' (guard (e (#t (unless (string-search-forward "still updating" (error-message e) 0) (raise e))))'
                  ' (with-inhibit-read-only (save-excursion (goto-char (point-max)) (insert " ")))'
                  ' (notmuch-show-html-page) (error "H ran in an unsettled view"))')
    h_not_called(term)
    show_message(term, "edwin-html-oversize-only")
    term.expect("Show oversize for H", "*Notmuch Show: id:edwin-html-oversize-only@example.org*",
                "[HTML part 1: over 2 MiB, too large to open as a page]")
    press_h(term, "H on an oversize part shows the refusal", "HTML part 1 is over 2 MiB, too large to open as a page")
    h_not_called(term)


def exercise_html(term, env):
    # Remote URLs in the fixtures name this loopback receiver. The text view must never connect to it.
    with socket.socket() as receiver:
        receiver.bind(("127.0.0.1", 0))
        receiver.listen(8)
        port = receiver.getsockname()[1]
        html_fixtures(term.root, env, port)
        for mid, present, absent in HTML_VIEWS:
            show_message(term, mid)
            term.expect(f"Text rendering of {mid}", f"*Notmuch Show: id:{mid}@example.org*",
                        *(line for text in present for line in text.split("\n")))
            if mid == "edwin-html-unknown-charset" and not term.client:
                term.expect("Malformed UTF-8 is reported", "Subprocess output contained malformed UTF-8")
            lines = HTML_LINES[mid]
            if term.client:
                check_show_text(term, (*present, *lines), (*absent, f":{port}"))
            else:
                check_show_text(term, present, (*absent, f":{port}", "[HTML part"))
        # Attached, edwind must finish within a frame command's 2 s, so the view names an HTML part past
        # notmuch-show-html-text-limit instead of converting it. Standalone converts it whole.
        if term.client:
            # Before the step-3 checks, which type HTML into the minibuffer.
            exercise_h_command(term)
            exercise_html_pages(term)
        else:
            # Standalone, H refuses even where the procedure is bound (Edwin's own page in Workbench).
            show_message(term, "edwin-html-hostile-only")
            term.expect("Standalone show for H", "*Notmuch Show: id:edwin-html-hostile-only@example.org*")
            term.evaluate(H_STUB)
            press_h(term, "Standalone H says so", H_STANDALONE)
            h_not_called(term)
            # Past the attached budget, yet quick to convert: the 2.3 MiB part takes 1.6 s alone and nears the
            # 8 s runaway guard on a loaded machine, which is not what this step is about.
            show_message(term, "edwin-html-budget-only")
            term.expect("HTML-only text rendering past the attached budget",
                        "*Notmuch Show: id:edwin-html-budget-only@example.org*", "Oversize HTML first line.")
            check_show_text(term, ("Oversize HTML first line.\nOversize filler line.", "Oversize HTML last line."),
                            ("<p", f":{port}"))
        show_message(term, "edwin-html-oversize")
        term.expect("Back to the oversize alternative", "*Notmuch Show: id:edwin-html-oversize@example.org*",
                    "Oversize plain alternative wins.")
        # Over the capture limit the thread does not open; the previous view stays.
        show_message(term, "edwin-html-over-capture")
        refusal = ("process-run-async: Hub pipe adapter exited without a complete result" if term.client
                   else "process-run-async: output exceeds capture limit")
        term.expect("Oversize thread is refused", refusal, "*Notmuch Show: id:edwin-html-oversize@example.org*")
        opened = '(if (get-buffer "*Notmuch Show: id:edwin-html-over-capture@example.org*") #t #f)'
        if term.client:
            require(term.cli(opened) == "#f", "The over-capture thread opened on the daemon")
        else:
            term.evaluate(f'(when {opened} (error "The over-capture thread opened"))')
        receiver.settimeout(1)
        try:
            connection, _ = receiver.accept()
            connection.close()
            raise AssertionError("The text view connected to the loopback receiver")
        except TimeoutError:
            pass
    term.mx("notmuch")
    term.expect("Returned to Hello after HTML fixtures", "*notmuch-hello*", log=False)


def live_redefinition(term):
    # A separate CLI connection sees the actual mode, query and rendered text, not a local frame imitation.
    view = term.cli('(with-current-buffer "*notmuch-search*" (list (major-mode) notmuch--query (buffer-string)))')
    require("notmuch-search-mode" in view and QUERY in view and SUBJECT in view, f"Not a shared mail view: {view}")
    source = term.cli("(procedure-source notmuch-first-thread)")
    require(source.startswith("(lambda "), f"notmuch-first-thread has no live Scheme source: {source}")
    marker = "CLI replacement ran in open mail view"
    term.cli("(define-command (notmuch-first-thread) (interactive) (:where 'server)"
             f' (with-inhibit-read-only (save-excursion (goto-char (point-max)) (insert "{marker}\\n"))))')
    term.expect("CLI image change reached the open terminal", "Image changed by cli@edwinclient", log=False)
    term.keys("<")
    term.expect("Existing search binding dispatches the CLI replacement", "*notmuch-search*", SUBJECT, marker)
    require(marker in term.cli('(with-current-buffer "*notmuch-search*" (buffer-string))'),
            "The key did not update the daemon's open search buffer")


def file_transport(sink, *options):
    argv = ("fixture-python", FIXTURES / "sendmail.py", sink, *options)
    return f"(set! notmuch-sendmail-command (list {' '.join(map(scheme_string, argv))}))"


def revoke_pending_transport(term, outbound):
    other = term.root / "other-sink.eml"
    for change in ('(set! notmuch-sendmail-command #f)',
                   f'(set-car! (cddr notmuch-sendmail-command) {scheme_string(other)})'):
        term.keys("C-c", "C-c")
        term.expect("Pending send", "Send to To: reply-desk@example.invalid? (type yes to send):")
        require(term.cli('(with-current-buffer "*notmuch send confirmation*"'
                         ' (if (string-search-forward (format "Transport argv: ~s" notmuch-sendmail-command)'
                         '                            (buffer-string)) #t #f))') == "#t",
                "The review did not show the complete quoted argv")
        term.cli(change)
        term.enter("yes")
        term.expect("Changed transport revokes consent", "Transport changed during confirmation",
                    "To: Reply Desk <reply-desk@example.invalid>", absent=("type yes to send",))
        require(not outbound.exists() and not other.exists(), "A revoked transport ran")
        term.cli(file_transport(outbound))


def signaled_transport_locks_draft(term, env):
    sink = term.root / "accepted-before-signal.eml"
    term.row("Renée")
    term.keys("r")
    term.expect("Synthetic draft for signaled transport", "(Notmuch Draft)",
                "To: Reply Desk <reply-desk@example.invalid>")
    term.evaluate(file_transport(sink, "--terminate"), owner=True)
    term.keys("C-c", "C-c")
    term.expect("Signal test confirmation", "Send to To: reply-desk@example.invalid? (type yes to send):")
    term.enter("yes")
    term.expect("Missing exit code locks draft", "delivery unknown", "To: Reply Desk <reply-desk@example.invalid>")
    require(sink.is_file() and b"reply-desk@example.invalid" in sink.read_bytes(),
            "The synthetic transport did not receive the message before its signal")
    term.evaluate('(with-current-buffer "*notmuch draft*"'
                  " (unless (and (eq? notmuch--compose-state 'delivery-unknown) (buffer-read-only?))"
                  '  (error "Unacknowledged draft is not locked" notmuch--compose-state (buffer-read-only?))))',
                  owner=True)
    term.keys("C-c", "C-c")
    term.expect("No retry after signal", "not an unsent notmuch draft", absent=("type yes to send",))
    require(count(term.root, env, "folder:Sent") == 1, "An unacknowledged message was filed as sent")


PLAIN_GOLDEN = FIXTURES / "plain-golden.json"
HTML_HEAD = '<!doctype html><html><head><meta charset="utf-8"></head><body>\n'
HTML_TAIL = "</body></html>\n"
PARTS_LINE = "Parts: text/plain, the Markdown as written; text/html, made from it"
SENT = "Mail sent and filed in Sent"


def draft_expression(draft):
    # {LONG} is a 1200-character line and {LINE} a 990-character one, built in Scheme rather than typed.
    parts = []
    for i, piece in enumerate(draft.split("{LONG}")):
        if i:
            parts.append("(make-string 1200 #\\x)")
        for j, chunk in enumerate(piece.split("{LINE}")):
            if j:
                parts.append("(make-string 990 #\\y)")
            parts.append(scheme_literal(chunk))
    return "(string-append " + " ".join(parts) + ")"


def plain_payload(draft):
    # What a plain send delivers as the body: the draft's body with a final newline.
    body = draft.replace("{LONG}", "x" * 1200).replace("{LINE}", "y" * 990).split("\n\n", 1)[1]
    return body if body == "" or body.endswith("\n") else body + "\n"


def without_varying(data):
    # Date and Message-ID differ between any two sends; nothing else may.
    head, sep, body = data.decode("utf-8").partition("\n\n")
    return "\n".join(line for line in head.split("\n") if not line.startswith(("Date: ", "Message-ID: "))) + sep + body


def open_draft(term, draft, stage):
    # From a quiet buffer, so that the draft locked by the signalled transport is not taken for the new one
    # (and no asynchronous Hello redraw can cover the draft).
    term.evaluate('(switch-to-buffer (get-buffer-create "*fixture-between-drafts*"))')
    term.expect("Between drafts", "*fixture-between-drafts*", absent=("(Notmuch Draft",), log=False)
    term.mx("notmuch-compose")
    term.expect(stage, "(Notmuch Draft", "To:", log=False)
    term.evaluate(f"(evil-emacs-state) (erase-buffer) (insert {draft_expression(draft)})")


def expect_review(term, markdown):
    """The send review is up, and lists the parts exactly when MARKDOWN."""
    term.expect("Send review", "type yes to send", log=False)
    if term.client:
        # Read the daemon's review buffer: what a frame draws of it depends on presentation timing.
        review = term.cli('(with-current-buffer "*notmuch send confirmation*" (buffer-string))')
        require((PARTS_LINE in review) == markdown, f"Review (Markdown {markdown}): {review}")
    elif markdown:
        term.expect("Markdown review lists the parts", PARTS_LINE)
    else:
        term.expect("Plain review has no parts line", "Confirm sending", absent=(PARTS_LINE,))


def send_open_draft(term, sink, markdown):
    term.evaluate(file_transport(sink), owner=True)
    term.keys("C-c", "C-c")
    expect_review(term, markdown)
    require(not sink.exists(), "Sent before confirmation")
    term.enter("yes")
    term.expect("Draft sent and filed", SENT, absent=("type yes to send",), log=False)
    require(sink.is_file(), "The confirmed send did not reach the sink")
    return sink.read_bytes()


def filed_copy(root, env, sent):
    mid = sent["Message-ID"].strip("<>")
    return subprocess.run(["notmuch", "show", "--format=raw", "--", f"id:{mid}"], cwd=root, env=env,
                          stdin=subprocess.DEVNULL, capture_output=True, timeout=TIMEOUT, check=True).stdout


def check_alternative(term, env, data, plain, encoding):
    """The delivered multipart: shape, charsets, the plain part equal to PLAIN, the HTML part the converter's output."""
    sent = BytesParser(policy=policy.default).parsebytes(data)
    require(not sent.defects, f"Defects in the delivered message: {sent.defects!r}")
    require(sent.get_content_type() == "multipart/alternative", f"Not multipart/alternative: {sent.get_content_type()}")
    boundary = sent.get_boundary()
    require(boundary and boundary.startswith("=_edwin_"), f"Unexpected boundary {boundary!r}")
    parts = list(sent.iter_parts())
    require([p.get_content_type() for p in parts] == ["text/plain", "text/html"], f"Parts: {parts!r}")
    for part in parts:
        require(not part.defects, f"Defects in a part: {part.defects!r}")
        require(part.get_content_charset() == "utf-8", f"Charset of {part.get_content_type()}: {part.get_content_charset()}")
        require(boundary not in part.get_payload(decode=False), "The boundary occurs in a part")
    require(parts[0]["Content-Transfer-Encoding"] == encoding, f"Plain encoding {parts[0]['Content-Transfer-Encoding']!r}")
    require(parts[1]["Content-Transfer-Encoding"] == "quoted-printable", "HTML is not quoted-printable")
    require(parts[0].get_content() == plain, f"Plain part differs from the draft:\n{parts[0].get_content()!r}\n{plain!r}")
    html = parts[1].get_content()
    require(html.startswith(HTML_HEAD) and html.endswith(HTML_TAIL), f"HTML is not the minimal document: {html[:200]!r}")
    fragment = html[len(HTML_HEAD):-len(HTML_TAIL)]
    require(all(len(line) <= 998 for line in data.split(b"\n")), "A line over 998 octets")
    require(all(len(line) <= 76 for line in parts[1].get_payload(decode=False).split("\n")), "HTML line over 76")
    # The converter itself, in the image that sent the mail.
    term.evaluate("(require 'markdown-html)"
                  f" (unless (string=? (markdown->html {scheme_literal(plain)}) {scheme_literal(fragment)})"
                  ' (error "The HTML part is not the converter output"))', owner=True)
    filed = filed_copy(term.root, env, sent)
    bcc = sent["Bcc"]
    expected = data if bcc is None else data.replace(f"Bcc: {bcc}\n".encode(), b"", 1)
    require(filed == expected, "The filed copy is not the delivered message without Bcc")
    return sent, fragment


def refuse_markdown(term, setup, refusal, sink, restore):
    open_draft(term, "From: Fixture User <fixture-user@example.org>\nTo: refused@example.org\nSubject: Refused\n\n"
               "Refused *Markdown* draft.\n", "Draft to refuse")
    term.keys("C-c", "m")
    term.evaluate(setup + " " + file_transport(sink), owner=True)
    term.keys("C-c", "C-c")
    term.expect(f"Refused: {refusal}", refusal, "Refused *Markdown* draft.", absent=("type yes to send", PARTS_LINE))
    require(not sink.exists(), "A refused Markdown draft reached the sink")
    term.evaluate(restore, owner=True)
    # Still an unsent draft: it can be sent once the cause is gone.
    term.keys("C-c", "C-c")
    expect_review(term, True)
    term.keys("C-g")
    term.expect("Cancelled the retry", "Refused *Markdown* draft.", absent=("type yes to send",), log=False)
    require(not sink.exists(), "Cancelling the retry reached the sink")
    # The draft locked by the signalled transport still holds the plain name.
    discard = "and discard its unsaved changes? (y or n)"
    term.keys("C-c", "C-k")
    term.expect("Discard refused draft", discard, log=False)
    term.keys("y")
    term.expect("Refused draft discarded", absent=(discard, "Refused *Markdown* draft."), log=False)


def hostile_quote(root, env):
    mail = EmailMessage(policy=policy.SMTP)
    mail["From"] = Address("Hostile Quoter", "quoter", "example.org")
    mail["To"] = Address("Fixture User", "fixture-user", "example.invalid")
    mail["Date"] = "Tue, 02 Dec 2025 10:00:00 +0000"
    mail["Message-ID"] = "<edwin-markdown-hostile@example.org>"
    mail["Subject"] = "Hostile quote fixture"
    mail.set_content('<script>alert("quoted")</script> <img src="http://127.0.0.1:9/x.gif"> & <b>bold</b>\n'
                     "[click](javascript:alert(1)) <a href=\"http://evil.example.com\">link</a>\n")
    (root / "mail" / "new" / "edwin-markdown-hostile").write_bytes(mail.as_bytes())
    command(["notmuch", "new", "--no-hooks"], root, env)


def exercise_markdown(term, env):
    root = term.root
    # 1. Flag off, the default: each plain draft is delivered byte for byte as before Markdown drafts existed.
    for i, case in enumerate(json.loads(PLAIN_GOLDEN.read_text(encoding="utf-8"))):
        open_draft(term, case["draft"], f"Plain golden draft {i}")
        term.expect("A plain draft shows no Markdown flag", "(Notmuch Draft", absent=(" Markdown)",), log=False)
        data = send_open_draft(term, root / f"plain-golden-{i}.eml", False)
        require(without_varying(data) == case["delivered"], f"Plain draft {i} changed:\n{without_varying(data)}")
    print("Plain drafts delivered unchanged.", flush=True)

    # Toggled on, then off again: plain, byte for byte as before.
    case = json.loads(PLAIN_GOLDEN.read_text(encoding="utf-8"))[0]
    open_draft(term, case["draft"], "Draft toggled twice")
    term.keys("C-c", "m")
    term.expect("Toggled on", "Markdown draft: sent as its text and an HTML part", log=False)
    term.keys("C-c", "m")
    term.expect("Toggled off", "Plain draft: sent as its text only", log=False)
    data = send_open_draft(term, root / "plain-toggled.eml", False)
    require(without_varying(data) == case["delivered"], f"A draft toggled off changed:\n{without_varying(data)}")
    # A plain draft past the Markdown size bound sends as before: one text/plain part, the body intact.
    # 7bit lines, because quoted-printable encoding of this much text takes edwind past a frame command's 2 s
    # deadline, with or without Markdown drafts.
    big = ("From: Fixture User <fixture-user@example.org>\nTo: big@example.org\nSubject: Big plain\n\n"
           + "{LINE}\n" * 270)
    require(len(plain_payload(big)) > 262144, "The big plain draft is under the Markdown bound")
    open_draft(term, big, "Big plain draft")
    sent = BytesParser(policy=policy.default).parsebytes(send_open_draft(term, root / "plain-big.eml", False))
    require(sent.get_content_type() == "text/plain" and not sent.is_multipart(), "Big plain draft is not text/plain")
    require(sent["Content-Transfer-Encoding"] == "7bit", "Big plain draft was re-encoded")
    require(sent.get_content() == plain_payload(big), "Big plain draft body changed")

    # 2. notmuch-compose-markdown makes new drafts Markdown: non-ASCII, every header kind, Bcc and filing.
    term.evaluate("(set! notmuch-compose-markdown #t)", owner=True)
    golden = json.loads(PLAIN_GOLDEN.read_text(encoding="utf-8"))[1]["draft"].split("\n\n", 1)[0]
    draft = (golden + "\n\n# Café *naïve* “quoted” 😀\n\nA [link](https://example.org/a?b=1&c=2) and `code`.\n\n"
             "- one\n- two ü\n\n.\ntrailing space \n-- \nFixture User")
    open_draft(term, draft, "Markdown draft by default")
    term.evaluate("(set! notmuch-compose-markdown #f)", owner=True)
    if not term.client:  # An attached frame's mode line does not show the draft's locals (docs/notmuch.md).
        term.expect("The mode line shows the Markdown flag", "Markdown)", log=False)
    data = send_open_draft(term, root / "markdown-headers.eml", True)
    sent, fragment = check_alternative(term, env, data, plain_payload(draft), "quoted-printable")
    golden_head = json.loads(PLAIN_GOLDEN.read_text(encoding="utf-8"))[1]["delivered"].split("\n\n", 1)[0]
    content = ("Content-Type:", "Content-Transfer-Encoding:", "MIME-Version:")
    require([l for l in without_varying(data).split("\n\n", 1)[0].split("\n") if not l.startswith(content)] ==
            [l for l in golden_head.split("\n") if not l.startswith(content)],
            "Markdown top-level headers differ from the same plain draft's")
    require("<h1>Café <em>naïve</em> “quoted” 😀</h1>" in fragment and
            '<a href="https://example.org/a?b=1&amp;c=2">link</a>' in fragment, f"Unexpected HTML: {fragment}")

    # After a Markdown draft, a new draft and a reply start plain while the setting is off.
    for stage, start in (("New draft after a Markdown one", lambda: term.mx("notmuch-compose")),
                         ("Reply after a Markdown one", lambda: (show_message(term, "edwin-html-latin1"),
                                                                 term.expect("Show for a reply", "Latin-1 plain"),
                                                                 term.row("Latin-1 plain"), term.keys("r")))):
        term.evaluate('(switch-to-buffer (get-buffer-create "*fixture-between-drafts*"))')
        term.expect("Between drafts", "*fixture-between-drafts*", absent=("(Notmuch Draft",), log=False)
        start()
        term.expect(stage, "(Notmuch Draft", log=False)
        # On the image that owns drafts: one unsent draft exists, and no unsent draft is Markdown.
        term.evaluate("(let ((drafts (filter (lambda (b) (with-current-buffer b (and (eq? (major-mode) 'notmuch-compose-mode)"
                      " (eq? notmuch--compose-state 'draft)))) (buffer-list))))"
                      " (unless (and (= (length drafts) 1)"
                      " (not (buffer-local-value 'notmuch--compose-markdown (car drafts))))"
                      ' (error "A new draft started as Markdown" drafts)))', owner=True)
        term.keys("C-c", "C-k")
        term.expect("Discard", "and discard its unsaved changes? (y or n)", log=False)
        term.keys("y")
        term.expect("Discarded", absent=("and discard its unsaved changes?",), log=False)

    # 3. A line equal to the first boundary candidate: that candidate is skipped.
    term.evaluate('(define fixture-boundary notmuch--compose-boundary)'
                  ' (define fixture-candidates (list "=_edwin_collide" "=_edwin_chosen"))'
                  ' (set! notmuch--compose-boundary (lambda () (let ((b (car fixture-candidates)))'
                  ' (set! fixture-candidates (cdr fixture-candidates)) b)))', owner=True)
    draft = ("From: Fixture User <fixture-user@example.org>\nTo: boundary@example.org\nSubject: Boundary\n\n"
             "Before.\n--=_edwin_collide\nContent-Type: text/html\n\n<p>forged</p>\n--=_edwin_collide--\nAfter.\n")
    open_draft(term, draft, "Boundary draft")
    term.keys("C-c", "m")
    term.expect("C-c m turns Markdown on", "Markdown draft: sent as its text and an HTML part", log=False)
    data = send_open_draft(term, root / "markdown-boundary.eml", True)
    term.evaluate("(set! notmuch--compose-boundary fixture-boundary)", owner=True)
    sent, _ = check_alternative(term, env, data, plain_payload(draft), "7bit")
    require(sent.get_boundary() == "=_edwin_chosen", f"Boundary {sent.get_boundary()!r} was not the second candidate")

    # 4. Long lines: the plain part is quoted-printable as for plain, and every line stays short.
    draft = ("From: Fixture User <fixture-user@example.org>\nTo: long@example.org\nSubject: Long lines\n\n"
             "Paragraph {LONG} end.\n\n    indented code {LONG}\n")
    open_draft(term, draft, "Long-line draft")
    term.keys("C-c", "m")
    term.expect("Long-line draft is Markdown", "Markdown draft: sent as its text and an HTML part", log=False)
    check_alternative(term, env, send_open_draft(term, root / "markdown-long.eml", True), plain_payload(draft),
                      "quoted-printable")

    # 5. A reply quoting HTML-looking text: the quote arrives escaped, never as markup.
    hostile_quote(root, env)
    show_message(term, "edwin-markdown-hostile")
    term.expect("Hostile quote shown", "*Notmuch Show: id:edwin-markdown-hostile@example.org*", "Hostile Quoter")
    term.row("Hostile Quoter")
    term.keys("r")
    term.expect("Reply to the hostile quote", "To: Hostile Quoter <quoter@example.org>", "> <script>")
    term.keys("C-c", "m")
    term.expect("Reply is Markdown", "Markdown draft: sent as its text and an HTML part", log=False)
    data = send_open_draft(term, root / "markdown-reply.eml", True)
    sent = BytesParser(policy=policy.default).parsebytes(data)
    plain = list(sent.iter_parts())[0].get_content()
    require("> <script>" in plain, f"Reply did not quote the text: {plain!r}")
    _, fragment = check_alternative(term, env, data, plain, "7bit")
    require(str(sent["In-Reply-To"]) == "<edwin-markdown-hostile@example.org>", "Reply lost In-Reply-To")
    for bad in ("<script", "<img", "<b>", 'href="javascript', 'href="http://evil'):
        require(bad not in fragment, f"{bad} in the HTML part: {fragment}")
    require("&lt;script&gt;alert(&quot;quoted&quot;)&lt;/script&gt;" in fragment and "<blockquote>" in fragment,
            f"Quote not escaped: {fragment}")

    # 6. Refusals: nothing reaches the sink and the draft stays a draft.
    refuse_markdown(term, '(define fixture-converter markdown->html)'
                    ' (set! markdown->html (lambda (text) (error "fixture converter failure")))',
                    "Markdown conversion failed; mail not sent", root / "refused-error.eml",
                    "(set! markdown->html fixture-converter)")
    refuse_markdown(term, "(set! notmuch-compose-markdown-limit 10)",
                    "Markdown draft over 10 characters; mail not sent", root / "refused-size.eml",
                    "(set! notmuch-compose-markdown-limit 262144)")
    refuse_markdown(term, '(set! markdown->html (lambda (text) (let ((end (+ (real-time) 200)))'
                    ' (let wait () (when (< (real-time) end) (wait)))) "<p>late</p>\\n"))'
                    " (set! notmuch-compose-markdown-seconds 0.05)",
                    "Markdown conversion took over 0.05 s; mail not sent", root / "refused-time.eml",
                    "(set! markdown->html fixture-converter) (set! notmuch-compose-markdown-seconds 5)")
    print("Markdown drafts: multipart shape, converter output, boundary, long lines, escaped quote, refusals.",
          flush=True)


def close_frame_during_review(term):
    sink = term.root / "frame-closed.eml"
    term.mx("notmuch-compose")
    term.expect("New draft for frame close", "Subject:", "To:", absent=("In-Reply-To:",))
    term.evaluate('(goto-char (point-min)) (search-forward "To: ") (insert "close@example.invalid")')
    # Park this call at the presentation boundary. Wait for the named review to be
    # current, then disconnect the real terminal before a minibuffer can be opened.
    term.cli(file_transport(sink),
             '(define fixture-review-ready (and (image-server?) (make-mailbox)))',
             '(define fixture-review-thread #f)',
             '(let ((present notmuch--present))'
             ' (set! notmuch--present (lambda () (set! fixture-review-thread (current-thread))'
             '  (mailbox-send! fixture-review-ready (buffer-name))'
             '  (mailbox-receive! (make-mailbox)) (present))))')
    term.keys("C-c", "C-c")
    require(term.cli('(equal? (mailbox-receive! fixture-review-ready 5) "*notmuch send confirmation*")') == "#t",
            "Send did not reach review presentation")
    term.tmux("kill-pane", "-t", term.target)
    result = term.cli('(begin (guard (e (else #f)) (thread-join fixture-review-thread 5))'
                      ' (list (thread-alive? fixture-review-thread) (get-buffer "*notmuch send confirmation*")))')
    require(result == "(#f #f)", f"Closing the calling frame left a send or its review alive: {result}")
    require(not sink.exists(), "Closing the frame ran the transport")


def exercise(term, env, outbound):
    root = term.root
    require(count(root, env, "*") == 3 and count(root, env, QUERY) == 2, "Fixture did not index as expected")
    term.expect("Hello", "*notmuch-hello*", "Saved searches", "All tags", "inbox (3)", "unread (3)")
    cancel_slow_search(term)
    exercise_addresses(term, env)
    exercise_html(term, env)
    term.keys("s")
    term.expect("Search prompt", "Notmuch search:")
    term.enter(QUERY)
    term.expect("Search shows the Unicode two-message thread", "*notmuch-search*", f"Search: {QUERY}",
                SUBJECT, "[2/2]", absent=("Unrelated fixture thread",))
    if term.client:
        live_redefinition(term)

    term.row(SUBJECT)
    term.keys("+")
    term.expect("Add tag prompt", "Add tag:")
    if term.client:
        # Another client moving the daemon's point cannot redirect the pending tag operation.
        term.cli('(with-current-buffer "*notmuch-search*" (goto-char (point-min)))')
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
    # Neither a fallback transport nor a preliminary notmuch subprocess is appropriate when sending is off.
    term.evaluate('(set! notmuch-program "sendmail")', owner=True)
    term.keys("C-c", "C-c")
    term.expect("Unset sendmail refuses before confirmation", "notmuch-sendmail-command",
                "To: Reply Desk <reply-desk@example.invalid>", absent=("type yes to send", "Confirm sending"))
    require(not (root / "unexpected-program").exists() and not outbound.exists(), "Unset send ran a transport")
    term.evaluate('(set! notmuch-program "notmuch") ' + file_transport(outbound), owner=True)
    term.keys("C-c", "C-c")
    term.expect("Send asks for confirmation", "type yes to send", "reply-desk@example.invalid")
    require(not outbound.exists(), "Sendmail ran before confirmation")
    term.keys("C-g")
    term.expect("Cancel confirmation keeps the draft", "To: Reply Desk <reply-desk@example.invalid>",
                absent=("type yes to send",))
    require(not outbound.exists(), "Canceling confirmation ran sendmail")
    if term.client:
        revoke_pending_transport(term, outbound)
    term.keys("C-c", "C-k")
    term.expect("Discard confirmation", DISCARD_DRAFT)
    term.keys("n")
    term.expect("Declining discard keeps the draft", "To: Reply Desk <reply-desk@example.invalid>",
                absent=(DISCARD_DRAFT,))
    term.keys("C-c", "C-k")
    term.expect("Discard needs a new answer", DISCARD_DRAFT)
    term.keys("y")
    term.expect("Discard switched back to Show without sending", SHOW, PLAIN,
                absent=(DISCARD_DRAFT,))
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
    term.evaluate('(evil-emacs-state) (goto-char (point-min)) (insert "Bcc: blind@example.invalid\\n")'
                  ' (search-forward "\\n\\n")')
    term.enter(OUTBOUND_BODY)
    term.expect("Edited reply-all draft", OUTBOUND_BODY, f"In-Reply-To: {REPLY_ID}")
    term.keys("C-c", "C-c")
    term.expect("Minibuffer itself names every recipient",
                "Send to To: jose@example.invalid, partner@example.invalid; Cc: copied@example.invalid; "
                "Bcc: blind@example.invalid? (type yes to send):")
    require(not outbound.exists(), "Reply-all reached sendmail while awaiting confirmation")
    term.enter("y")
    term.expect("A shorter answer is not consent", "Mail not sent", OUTBOUND_BODY, absent=("type yes to send",))
    require(not outbound.exists(), "A response other than literal yes ran sendmail")
    term.keys("C-c", "C-c")
    term.expect("Fresh confirmation required", "type yes to send", "jose@example.invalid")
    term.enter("yes")
    term.expect("Confirmed send returns to Show", SHOW, PLAIN, absent=("type yes to send",))
    assert_outbound(outbound)
    require(count(root, env, "folder:Sent and tag:sent and not tag:inbox and not tag:unread") == 1,
            "The accepted message was not filed as read in the configured Sent folder")
    print("Binary attachment bytes, database tags, inert HTML and sent filing verified.", flush=True)
    signaled_transport_locks_draft(term, env)
    exercise_markdown(term, env)
    if term.client:
        close_frame_during_review(term)


@contextmanager
def listening(argv, root, env, endpoint, log):
    with log.open("wb") as stream:
        proc = subprocess.Popen(argv, cwd=root, env=env, stdin=subprocess.DEVNULL,
                                stdout=stream, stderr=subprocess.STDOUT)
        try:
            deadline = time.monotonic() + TIMEOUT
            while not endpoint.is_socket():
                if proc.poll() is not None or time.monotonic() >= deadline:
                    raise RuntimeError(f"{argv[0]} did not listen: {log.read_text(errors='replace')}")
                time.sleep(0.05)
            yield
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


def run_mode(root, edwin, hub_fixture, attached):
    root.mkdir(mode=0o700)
    env = environment(root)
    outbound = prepare(root, env)
    frame_env, client = env.copy(), None
    logs = [Path(env["EDWIN_LOG"])]
    with ExitStack() as children:
        if attached:
            sock, hub = root / "edit.sock", root / "hub.sock"
            notes = root / "notes"
            notes.mkdir()
            (notes / "welcome.txt").write_text("Notmuch attached terminal fixture.\n", encoding="utf-8")
            config = root / "edit.json"
            config.write_text(json.dumps({
                "socket": str(sock), "hubSocket": str(hub), "notesDir": str(notes),
                "configDir": str(Path(env["XDG_CONFIG_HOME"]) / "edwin"), "stateDir": str(root / "state"),
                "writablePaths": [str(root)], "host": "notmuch-fixture",
            }), encoding="utf-8")
            for argv, endpoint, name in ((["node", hub_fixture, hub], hub, "hub"),
                                         ([edwin.with_name("edwind"), "--config", config], sock, "edwind")):
                log = root / (name + ".log")
                logs.append(log)
                children.enter_context(listening(argv, root, env, endpoint, log))
            blocked = root / "client-bin"
            blocked.mkdir()
            for name in ("notmuch", "slow-notmuch", "slow-address-notmuch", "fixture-python"):
                (blocked / name).symlink_to(root / "bin" / "sendmail")
            frame_env["PATH"] = os.pathsep.join((str(blocked), env["PATH"]))
            client = [str(edwin.with_name("edwinclient")), "--socket", str(sock)]
        term = Terminal(root, frame_env, client)
        children.callback(term.stop)
        try:
            if client:
                deadline = time.monotonic() + TIMEOUT
                while term.cli("(hub-status)") != "up":
                    require(time.monotonic() < deadline, "edwind did not connect to its fixture hub")
                    time.sleep(0.05)
            term.start(edwin)
            exercise(term, env, outbound)
            require(not (root / "unexpected-program").exists(), "A disabled transport or client-side tool ran")
        except Exception:
            screen = term.tmux("capture-pane", "-p", "-t", term.target, check=False).rstrip()
            print(f"\n--- Last {root.name} screen ---\n{screen}", file=sys.stderr)
            for log in logs:
                if log.is_file():
                    print(f"\n--- {log.name} ---\n{log.read_text(encoding='utf-8', errors='replace')}", file=sys.stderr)
            raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("edwin", help="installed edwin (edwind and edwinclient must be beside it)")
    parser.add_argument("--hub-fixture", type=Path,
                        default=Path(__file__).resolve().parent / "../../../../test/process-hub.mts",
                        help="real-adapter process hub fixture (default: repository test/process-hub.mts)")
    options = parser.parse_args()
    edwin = shutil.which(os.path.expanduser(options.edwin))
    if edwin is None:
        parser.error(f"not an executable: {options.edwin}")
    edwin = Path(edwin).absolute()
    for dependency in ("tmux", "notmuch", "node", "bash", edwin.with_name("edwinclient"), edwin.with_name("edwind")):
        if shutil.which(dependency) is None:
            parser.error(f"{dependency} is required on PATH")
    hub_fixture = options.hub_fixture.resolve()
    if not hub_fixture.is_file():
        parser.error(f"missing test hub: {hub_fixture}")
    with tempfile.TemporaryDirectory(prefix="nm-") as temp:
        for mode in ("standalone", "attached"):
            print(f"\n=== {mode} ===", flush=True)
            run_mode(Path(temp) / mode, edwin, hub_fixture, mode == "attached")


if __name__ == "__main__":
    main()
