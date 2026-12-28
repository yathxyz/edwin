#!/usr/bin/env python3
"""Linux with strace: python3 test/released-spec-proof.py /nix/store/...-edwin-0.5.4."""

import argparse
from contextlib import closing, contextmanager, suppress
import errno
import fcntl
import json
import os
from pathlib import Path
import pty
import re
import select
import signal
import shutil
from statistics import median
import struct
import subprocess
import sys
import tempfile
import termios
import time


ITEMS = ("1a", "1b", "1c", "1d", "2a", "2b", "2c", "2d", "3", "4", "5")
SEEDS = (3, 100, 197, 294)
STEPS = 2_000_000
TICK_SECONDS = 1 / os.sysconf("SC_CLK_TCK")
TIMEOUT = 30
IDLE_SECONDS = 20
IDLE_RUNS = 5
DRAWN = rb"\x1b\[\?2026l"
QUERIES = (
    (b"\x1b]11;?", b"\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\"),
    (b"\x1b[c", b"\x1b[?62;22c"),
)


class Failure(Exception):
    pass


def require(condition, detail):
    if not condition:
        raise Failure(detail)


def stop_group(pid):
    with suppress(ProcessLookupError):
        os.killpg(pid, signal.SIGKILL)


class Terminal:
    def __init__(self, pid, fd, exec_started):
        self.pid = pid
        self.fd = fd
        self.exec_started = exec_started
        self.output = bytearray()

    def send(self, keys):
        start = len(self.output)
        os.write(self.fd, keys)
        return start

    def read(self, timeout):
        if not select.select([self.fd], [], [], timeout)[0]:
            return
        try:
            data = os.read(self.fd, 65536)
        except OSError as exc:
            if exc.errno != errno.EIO:
                raise
            data = b""
        require(data, f"Edwin closed the PTY; screen tail: {self.tail()}")
        start = len(self.output)
        self.output.extend(data)
        # Same replies as native/tests/terminal.rs; queries can straddle reads.
        for query, response in QUERIES:
            if self.output.find(query, max(0, start - len(query) + 1)) >= 0:
                self.send(response)

    def tail(self):
        return repr(bytes(self.output[-1200:]).decode(errors="replace"))

    def wait(self, pattern, start=0):
        deadline = time.monotonic() + TIMEOUT
        regex = re.compile(rb"(?:" + pattern + rb")|(Proof error: [^\x1b\r\n]*)")
        while True:
            match = regex.search(self.output, start)
            if match:
                text = match[0].decode(errors="replace").rstrip()
                require(match[1] is None, text)
                return text, match.end()
            left = deadline - time.monotonic()
            require(left > 0, f"waiting for {pattern!r} timed out; screen tail: {self.tail()}")
            self.read(left)

    def pump(self, seconds):
        deadline = time.monotonic() + seconds
        while (left := deadline - time.monotonic()) > 0:
            self.read(left)

    def worker_ticks(self):
        ticks = {}
        for stat in Path(f"/proc/{self.pid}/task").glob("*/stat"):
            try:
                name, fields = stat.read_text().split("(", 1)[1].rsplit(")", 1)
            except FileNotFoundError:  # Thread exited between listing and reading.
                continue
            if name == "edwin-worker":
                fields = fields.split()
                ticks[int(stat.parent.name)] = int(fields[11]) + int(fields[12])
        return ticks


@contextmanager
def terminal(binary, root, env, *args, exec_trace=None):
    argv = [str(binary), *args]
    if exec_trace is not None:
        strace = shutil.which("strace")
        require(strace is not None, "strace is required to verify no edwind exec")
        argv = [strace, "--kill-on-exit", "-f", "-qq", "-y", "-s", "256",
                "-e", "trace=execve,execveat", "-o", str(exec_trace), "--", *argv]
    clock_read, clock_write = os.pipe()
    try:
        pid, fd = pty.fork()
    except OSError:
        os.close(clock_read)
        os.close(clock_write)
        raise
    if pid == 0:
        try:
            os.close(clock_read)
            os.chdir(root)
            fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 120, 0, 0))
            os.write(clock_write, struct.pack("d", time.monotonic()))
            os.execve(argv[0], argv, env)
        except OSError as exc:
            os.write(2, f"Edwin launch: {exc}\n".encode())
        finally:
            os._exit(127)
    os.close(clock_write)
    try:
        with os.fdopen(clock_read, "rb") as clock:
            stamp = clock.read(struct.calcsize("d"))
        require(stamp, "Edwin did not reach exec in the PTY child")
        yield Terminal(pid, fd, struct.unpack("d", stamp)[0])
    finally:
        stop_group(pid)
        os.close(fd)
        os.waitpid(pid, 0)


def run(argv, root, env):
    with subprocess.Popen(argv, cwd=root, env=env, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                          start_new_session=True, text=True) as proc:
        try:
            output, _ = proc.communicate(timeout=TIMEOUT)
        except BaseException:
            stop_group(proc.pid)
            proc.wait()
            raise
        require(proc.returncode == 0, f"{argv[0]} exited {proc.returncode}: {output.strip()}")
        return output.strip()


def init_scheme(brain):
    def inputs(steps):
        return " ".join(f"({steps} . {seed})" for seed in SEEDS)

    return f"""\
(set! brain-program {json.dumps(str(brain))})
(define proof-inputs '({inputs(STEPS)}))
(define (proof-spin input)
  (unless (in-thread?) (error "spin ran outside a worker"))
  (let loop ((n (car input)) (acc (cdr input)))
    (if (= n 0) acc (loop (- n 1) (modulo (+ (* acc 33) 1) 65521)))))
(define (proof-error e)
  (message "Proof error: ~a: ~a" (error-kind e) (error-message e)))
(define (proof-serial-loop inputs results)
  (if (null? inputs)
      (message "Proof serial: ~a" (reverse results))
      (future-then (parallel-map proof-spin (list (car inputs)) 1)
        (lambda (values) (proof-serial-loop (cdr inputs) (cons (car values) results)))
        proof-error)))
(define-command (proof-warm)
  (interactive)
  (future-then (parallel-map proof-spin '({inputs(STEPS // 4)}) 1)
    (lambda (_) (message "Warm ready")) proof-error)
  #f)
(define-command (proof-serial)
  (interactive)
  (proof-serial-loop proof-inputs '())
  #f)
(define-command (proof-parallel)
  (interactive)
  (message "Proof jobs started")
  (future-then (parallel-map proof-spin proof-inputs 1)
    (lambda (values) (message "Proof parallel: ~a" values)) proof-error)
  #f)
(define-command (proof-failing-job)
  (interactive)
  (let ((f (future (error (if (in-thread?) "worker-boom" "not a worker")))))
    (future-then f
      (lambda (_) (message "Proof error: failing job returned normally"))
      (lambda (_)
        (guard (e (#t (message "Worker ~a: ~a" (error-kind e) (error-message e))))
          (touch f)
          (message "Proof error: touch did not signal the worker failure")))))
  #f)
(define-key evil-normal-state-map "Q" 'proof-warm)
(define-key evil-normal-state-map "S" 'proof-serial)
(define-key evil-normal-state-map "W" 'proof-parallel)
(define-key evil-normal-state-map "X" 'proof-failing-job)
"""


def cpu_deltas(before, after):
    return {tid: (after[tid] - before[tid]) * TICK_SECONDS for tid in before.keys() & after.keys()}


def expected_values():
    values = []
    for seed in SEEDS:
        for _ in range(STEPS):
            seed = (seed * 33 + 1) % 65521
        values.append(seed)
    return "(" + " ".join(map(str, values)) + ")"


def asset(package, name, fallback):
    for subtree in ("include", "share"):
        for path in sorted((package / subtree).rglob(name)):
            if path.is_file():
                return path
    require(fallback.is_file(), f"no {name} in the package or checkout")
    return fallback



def wrong_abi(tty, root, env, compiler, header, source):
    example = source.read_text()
    export = "EDWIN_MODULE_VERSION;"
    init = "EDWIN_MODULE_EXPORT int edwin_module_init(edwin_env *env) {"
    require(example.count(export) == example.count(init) == 1,
            f"cannot instrument the version export and initializer in {source}")
    marker = root / "wrong-abi-entered"
    copy = root / "wrong-abi.c"
    copy.write_text("#include <stdio.h>\n" + example.replace(
        export, "EDWIN_MODULE_EXPORT const uint32_t edwin_module_abi_version = "
                "EDWIN_MODULE_ABI_VERSION + 1;").replace(
        init, init + f"\n    FILE *entered = fopen({json.dumps(str(marker))}, \"w\");\n"
                     "    if (!entered || fclose(entered) != 0) abort();"))
    library = root / "abi.so"
    run([compiler, "-std=c11", "-shared", "-fPIC", "-I", header.parent,
         copy, "-o", library], root, env)
    version = rb"unsupported native module ABI version \d+ \(expected \d+\)"
    text, end = tty.wait(version, tty.send(
        b':(guard (e (#t (message "~a" (error-message e)))) (load-module "./abi.so"))\r'))
    tty.wait(DRAWN, end)
    require(not marker.exists(), f"edwin_module_init was called; screen: {text!r}")
    alive, end = tty.wait(rb"After ABI refusal: 42", tty.send(
        b':(message "After ABI refusal: ~a" (+ 19 23))\r'))
    tty.wait(DRAWN, end)
    return f"screen: {text!r}; edwin_module_init not called; next command: {alive!r}"


def fake_brain(root):
    program = root / "second-brain"
    program.write_text(f"#!{Path(sys.executable).resolve()}\n" + """\
import json
from pathlib import Path
import sys

root = Path(__file__).parent
argv = sys.argv[1:]
if len(argv) != 3 or argv[0] != "request":
    sys.exit(f"fake second-brain: unexpected argv {argv!r}")
method, path = argv[1:]
body = json.loads(sys.stdin.read()) if method == "POST" else None
with (root / "brain-requests.jsonl").open("a") as log:
    log.write(json.dumps([method, path, body]) + "\\n")

closed = root / "brain-task-closed"
task = {"id": "proof-task", "title": "Canned agenda task", "place": "document", "tags": ["issue"],
        "change": 1, "base": 1, "body": {"state": "next", "names": ["task:42"]}}
note = {"id": "proof-note", "title": "Canned release needle result", "place": "document", "change": 2, "base": 2}
if (method, path) == ("POST", "/v1/save"):
    closed.touch()
    answer = {"id": "proof-task", "change": 3}
elif path.startswith("/v1/changes?"):
    answer = {"upto": 2, "changes": []}
elif path == "/v1/show/proof-note":
    answer = dict(note, body={"title": note["title"], "text": "Canned note body opened from second-brain"}, links=[], linked_by=[], thread=[])
elif path.startswith("/v1/find?") and "tag=issue" in path:
    answer = {"found": [] if closed.exists() else [task]}
elif path.startswith("/v1/find?title=release%20needle"):
    answer = {"found": [note]}
elif path.startswith("/v1/find?"):
    answer = {"found": []}
else:
    sys.exit(f"fake second-brain: unexpected request {argv!r}")
print(json.dumps({"code": 200, "answer": answer}))
""")
    program.chmod(0o700)
    return program


def brain_proof(binary):
    with fresh_home() as (root, env, init):
        return check_brain(binary, root, env, init)


def check_brain(binary, root, env, init):
    program = fake_brain(root)
    (root / "brain-probe.txt").write_text("second-brain proof buffer\n")
    init.write_text(f"(set! brain-program {json.dumps(str(program))})\n")
    trace = root / "brain-exec.trace"
    log = root / "brain-requests.jsonl"

    def calls():
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    observed = []
    try:
        with terminal(binary, root, env, "brain-probe.txt", exec_trace=trace) as tty:
            tty.wait(DRAWN)
            tty.wait(b"all open tasks", tty.send(b"\x1bxsecond-brain-agenda\r"))
            agenda, end = tty.wait(b"Canned agenda task", tty.send(b"a"))
            tty.wait(DRAWN, end)
            asked = [path for method, path, _ in calls() if method == "GET"]
            require(any(path.startswith("/v1/find?tag=issue&open=1") for path in asked), f"unexpected brain-agenda requests: {asked!r}")
            observed.append(f"agenda requests={asked!r}, screen={agenda!r}")

            before = len(calls())
            done, end = tty.wait(rb"task:42: done", tty.send(b"jx"))
            tty.wait(DRAWN, end)
            saves = [body for method, _, body in calls()[before:] if method == "POST"]
            require(len(saves) == 1 and saves[0]["ref"] == "proof-task" and saves[0]["base"] == 1
                    and saves[0]["set"]["state"] == "done" and saves[0]["set"]["resolved"],
                    f"brain-task-done sent {saves!r}")
            observed.append(f"task-done save={saves[0]!r}, screen={done!r}")

            before = len(calls())
            tty.wait(b"Document: ", tty.send(b"\x1bxsecond-brain-node-find\r"))
            # The terminal highlights the query words with SGR in the candidate.
            sgr = rb"(?:\x1b\[[0-9;]*m)*"
            candidate = sgr.join((b"Canned ", b"release", b" ", b"needle", b" result"))
            found, end = tty.wait(candidate, tty.send(b"release needle"))
            tty.wait(DRAWN, end)
            body, end = tty.wait(b"Canned note body opened from second-brain", tty.send(b"\r"))
            tty.wait(DRAWN, end)
            queried = [path for _, path, _ in calls()[before:]]
            require(any(path.startswith("/v1/find?title=release%20needle") for path in queried)
                    and "/v1/show/proof-note" in queried, f"brain-node-find asked {queried!r}")
            found = re.sub(r"\x1b\[[0-9;]*m", "", found)
            observed.append(f"find requests={queried!r}, screen={found!r}, {body!r}")

        execs = trace.read_text()
        for path in (binary, program):
            require(f'execve("{path}",' in execs, f"strace did not record exec of {path}")
        daemon = re.search(
            r'\bexecve(?:at)?\([^"\n]*["<](?:[^"<>\n]*/)?(?:edwind|edwin-daemon)["<>]',
            execs)
        if daemon:
            raise Failure(f"strace recorded daemon exec: {daemon.group(0)}")
    except Failure as exc:
        raise Failure("; ".join([*observed, str(exc), f"fake second-brain requests: {calls()!r}"])) from exc
    return "; ".join([*observed, "no edwind or edwin-daemon exec in the traced process tree"])


def idle_info(binary):
    startup, rss, pss, threads = [], [], [], []
    start_text = b"second-brain agenda unavailable."
    for sample in range(1, IDLE_RUNS + 1):
        try:
            with fresh_home() as (root, env, _), terminal(binary, root, env) as tty:
                # Ignore setup frames; time the first completed frame showing the start screen.
                _, shown = tty.wait(re.escape(start_text))
                tty.wait(DRAWN, shown)
                startup.append((time.monotonic() - tty.exec_started) * 1000)
                tty.pump(IDLE_SECONDS)
                proc = Path(f"/proc/{tty.pid}")
                status = dict(line.split(":", 1) for line in (proc / "status").read_text().splitlines())
                rss.append(int(status["VmRSS"].split()[0]) / 1024)
                threads.append(int(status["Threads"]))
                try:
                    rollup = (proc / "smaps_rollup").read_text()
                except (FileNotFoundError, PermissionError):
                    pass
                else:
                    match = re.search(r"^Pss:\s+(\d+) kB$", rollup, re.M)
                    require(match is not None, f"no Pss field in {proc}/smaps_rollup")
                    pss.append(int(match[1]) / 1024)
        except (Failure, OSError) as exc:
            raise Failure(f"idle sample {sample}/{IDLE_RUNS}: {exc}") from exc

    def stats(values, unit):
        return f"{median(values):g} {unit} ({min(values):g}–{max(values):g})"

    pss_stats = f"{stats(pss, 'MiB')} ({len(pss)}/{IDLE_RUNS} readable)" if pss else "unavailable"
    return (f"{IDLE_RUNS} runs, {IDLE_SECONDS}s idle; median (min–max): "
            f"exec to first full start screen {stats(startup, 'ms')}, VmRSS {stats(rss, 'MiB')}, "
            f"Pss {pss_stats}, threads {stats(threads, 'threads')}; "
            f"screen: {start_text.decode()!r}; earlier daemon baseline: 347 MiB idle")


def proof(binary, root, env, init):
    init.write_text(init_scheme(root / "no-brain"))
    (root / "probe.txt").write_text("probe-line\n")

    with terminal(binary, root, env, "probe.txt") as tty:
        tty.wait(DRAWN)
        tty.wait(b"Warm ready", tty.send(b"Q"))

        def timed(key, mode):
            now = time.monotonic()
            text, _ = tty.wait(rb"Proof " + mode + rb": \([^)\x1b\r\n]*\)", tty.send(key))
            return time.monotonic() - now, text

        serial, serial_text = timed(b"S", b"serial")
        parallel, parallel_text = timed(b"W", b"parallel")
        ratio = serial / parallel
        timing = (f"4 x {STEPS:,} iterations; serial {serial:.3f}s, parallel {parallel:.3f}s, "
                  f"{ratio:.2f}x; screen: {serial_text!r}, {parallel_text!r}")
        require(ratio >= 2, f"expected at least 2x; {timing}")
        yield timing

        # Separate parallel batch: CPU sampling and input do not enter the timing above.
        _, started = tty.wait(b"Proof jobs started", tty.send(b"W"))
        tty.wait(DRAWN, started)
        before = tty.worker_ticks()
        sample_start = time.monotonic()
        tty.pump(0.120)
        cpu = cpu_deltas(before, tty.worker_ticks())
        wall = time.monotonic() - sample_start
        busy = {tid: seconds for tid, seconds in cpu.items() if seconds >= 0.020}
        times = ", ".join(f"{tid}={seconds * 1000:.0f}ms" for tid, seconds in sorted(cpu.items()))
        detail = f"{len(busy)} busy worker TIDs in {wall * 1000:.0f}ms wall: {times or 'none'}"
        require(len(busy) >= 4, f"expected four workers with >=20ms CPU; {detail}")
        yield detail + "; screen: 'Proof jobs started'"

        # Insert one printable character at the start of the already-drawn line.
        key_time = time.monotonic()
        tty.send(b"i@")
        screen, drawn = tty.wait(rb"@probe-line|Proof parallel: ", started)
        require(screen == "@probe-line", "the batch finished before '@probe-line' was drawn")
        _, end_of_frame = tty.wait(DRAWN, drawn)
        require(b"Proof parallel: " not in tty.output[drawn:end_of_frame],
                "the result was drawn in the same frame as the keystroke")
        key_latency = time.monotonic() - key_time
        after_key = tty.worker_ticks()
        tty.pump(0.100)
        remaining_cpu = max(cpu_deltas(after_key, tty.worker_ticks()).values(), default=0)
        require(remaining_cpu >= 0.020,
                f"screen: {screen!r}; no worker used >=20ms CPU after the redraw")
        yield (f"screen: {screen!r} after {key_latency * 1000:.1f}ms; "
               f"a worker used {remaining_cpu * 1000:.0f}ms more CPU after the redraw")

        tty.send(b"\x1b")
        second, _ = tty.wait(rb"Proof parallel: \([^)\x1b\r\n]*\)", end_of_frame)
        expected = expected_values()
        for text in (serial_text, parallel_text, second):
            require(text.split(": ", 1)[1] == expected, f"expected {expected}; screen: {text!r}")
        now = time.monotonic()
        error, _ = tty.wait(rb"Worker [^\x1b\r\n]*", tty.send(b"X"))
        require(error == "Worker error: worker-boom", f"expected worker-boom; screen: {error!r}")
        yield (f"both batches and the serial run returned {expected}; "
               f"screen: {error!r} in {(time.monotonic() - now) * 1000:.1f}ms")

        package, repo = binary.parent.parent, Path(__file__).resolve().parents[1]
        header = asset(package, "edwin-module.h", repo / "native/include/edwin-module.h")
        source = asset(package, "example-c.c", repo / "native/examples/modules/example-c.c")
        compiler = next(iter(sorted(Path("/nix/store").glob("*-gcc-wrapper-*/bin/gcc"))), None)
        require(compiler is not None, "no Nix store gcc wrapper with bin/gcc")
        library = root / "example-c.so"
        run([compiler, "-std=c11", "-shared", "-fPIC", "-I", header.parent,
             source, "-o", library], root, env)
        require(library.is_file(), "gcc did not produce example-c.so")
        yield f"{compiler} compiled {source} against {header}; {library.stat().st_size} bytes"

        text, _ = tty.wait(rb"Native example #t: 42", tty.send(
            b':(let ((ok (load-module "./example-c.so"))) (message "Native example ~a: ~a" ok (example-c-add 20 22)))\r'))
        yield f"screen: {text!r}"

        text, _ = tty.wait(rb"module-error: Cannot find native module: proof-absent\.so", tty.send(
            b':(guard (e (#t (message "~a: ~a" (error-kind e) (error-message e)))) (load-module "proof-absent.so"))\r'))
        alive, _ = tty.wait(rb"Editor still running: 3", tty.send(
            b':(message "Editor still running: ~a" (example-c-add 1 2))\r'))
        yield f"screen: {text!r}; next command: {alive!r}"

        # Keep the original module-list proof in its original position in the output.
        output = run([binary, "--module-list"], root, env)
        require("edwin-example" in output and "not installed" in output, f"unexpected list: {output!r}")
        yield f"exit 0; stdout: {output!r}"

        shipped = asset(package, "edwin-module.h", package / "include/edwin-module.h")
        yield wrong_abi(tty, root, env, compiler, shipped, repo / "native/examples/modules/example-c.c")


def brain_and_idle(binary):
    yield brain_proof(binary)
    yield idle_info(binary)


@contextmanager
def fresh_home():
    with tempfile.TemporaryDirectory(prefix="edwin-release-proof-", dir="/tmp") as tmp:
        root = Path(tmp)
        env = {"TERM": "xterm-256color", "LANG": "C.UTF-8", "PATH": os.defpath, "TMPDIR": tmp}
        for key, name in (("HOME", "home"), ("XDG_CONFIG_HOME", "config"),
                          ("XDG_STATE_HOME", "state"), ("XDG_DATA_HOME", "data"),
                          ("XDG_RUNTIME_DIR", "run")):
            (root / name).mkdir(mode=0o700)
            env[key] = str(root / name)
        config = Path(env["XDG_CONFIG_HOME"]) / "edwin"
        config.mkdir()
        init = config / "init.scm"
        init.write_text(f"(set! brain-program {json.dumps(str(root / 'no-brain'))})\n")
        yield root, env, init


def all_proofs(binary):
    require(os.access(binary, os.X_OK) and binary.is_file(), f"not executable: {binary}")
    with fresh_home() as (root, env, init):
        yield from proof(binary, root, env, init)
    yield from brain_and_idle(binary)


def report(items, checks):
    with closing(checks):
        for i, item in enumerate(items):
            try:
                detail = next(checks)
            except (Failure, OSError, subprocess.TimeoutExpired) as exc:
                print(f"FAIL {item}: {' '.join(str(exc).splitlines())}", flush=True)
                for skipped in items[i + 1:]:
                    print(f"FAIL {skipped}: not run (stopped after {item})", flush=True)
                return 1
            label = "INFO" if item == "5" else "PASS"
            print(f"{label} {item}: {detail}", flush=True)
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("edwin", type=Path, help="Nix store package or its bin/edwin")
    args = parser.parse_args()
    binary = args.edwin.absolute()
    if binary.is_dir():
        binary /= "bin/edwin"
    return report(ITEMS, all_proofs(binary))


if __name__ == "__main__":
    raise SystemExit(main())
