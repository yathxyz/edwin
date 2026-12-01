#!/usr/bin/env python3
"""Linux only: python3 test/released-spec-proof.py /nix/store/...-edwin-0.5.4."""

import argparse
from contextlib import closing, contextmanager, suppress
import errno
import fcntl
import os
from pathlib import Path
import pty
import re
import select
import signal
import struct
import subprocess
import tempfile
import termios
import time


ITEMS = ("1a", "1b", "1c", "1d", "2a", "2b", "2c", "2d")
SEEDS = (3, 100, 197, 294)
STEPS = 2_000_000
TICK_SECONDS = 1 / os.sysconf("SC_CLK_TCK")
TIMEOUT = 30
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
    def __init__(self, pid, fd):
        self.pid = pid
        self.fd = fd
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
def terminal(binary, root, env):
    pid, fd = pty.fork()
    if pid == 0:
        try:
            os.chdir(root)
            fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 24, 120, 0, 0))
            os.execve(binary, [str(binary), "probe.txt"], env)
        except OSError as exc:
            os.write(2, f"Edwin launch: {exc}\n".encode())
        finally:
            os._exit(127)
    try:
        yield Terminal(pid, fd)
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


def init_scheme():
    def inputs(steps):
        return " ".join(f"({steps} . {seed})" for seed in SEEDS)

    return f"""\
(set! brain-program #f)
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


def proof(binary, root, env):
    require(os.access(binary, os.X_OK) and binary.is_file(), f"not executable: {binary}")
    config = Path(env["XDG_CONFIG_HOME"]) / "edwin"
    config.mkdir(parents=True)
    (config / "init.scm").write_text(init_scheme())
    (root / "probe.txt").write_text("probe-line\n")

    with terminal(binary, root, env) as tty:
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

    output = run([binary, "--module-list"], root, env)
    require("edwin-example" in output and "not installed" in output, f"unexpected list: {output!r}")
    yield f"exit 0; stdout: {output!r}"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("edwin", type=Path, help="Nix store package or its bin/edwin")
    args = parser.parse_args()
    binary = args.edwin.absolute()
    if binary.is_dir():
        binary /= "bin/edwin"
    with tempfile.TemporaryDirectory(prefix="edwin-release-proof-", dir="/tmp") as tmp:
        root = Path(tmp)
        env = {"TERM": "xterm-256color", "LANG": "C.UTF-8", "PATH": os.defpath, "TMPDIR": tmp}
        for key, name in (("HOME", "home"), ("XDG_CONFIG_HOME", "config"),
                          ("XDG_STATE_HOME", "state"), ("XDG_DATA_HOME", "data")):
            (root / name).mkdir()
            env[key] = str(root / name)
        with closing(proof(binary, root, env)) as checks:
            for i, item in enumerate(ITEMS):
                try:
                    detail = next(checks)
                except (Failure, OSError, subprocess.TimeoutExpired) as exc:
                    print(f"FAIL {item}: {' '.join(str(exc).splitlines())}", flush=True)
                    for skipped in ITEMS[i + 1:]:
                        print(f"FAIL {skipped}: not run (stopped after {item})", flush=True)
                    return 1
                print(f"PASS {item}: {detail}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
