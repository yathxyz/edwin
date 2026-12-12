"""Linux save-command benchmark. See docs/scheme-speed.md for matched build/run commands."""
import argparse
from contextlib import contextmanager, ExitStack
import errno
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import pty
import select
import signal
import statistics
import struct
import subprocess
import tempfile
import termios
import time


# Use the shipped save binding and hooks in both hosts. Write the observation only
# after the command and its undo finalization; do not time the edit or the probe I/O.
PROBE = '''
(define sample 0)
(define started #f)
(define befores 0)
(define afters 0)
(define record (get-buffer-create " *benchmark observation*"))
(define (report! text)
  (with-current-buffer record
    (erase-buffer) (insert text "\\n")
    (write-region #f #f (string-append RECEIPT (number->string sample)))))
(define-command (save-benchmark-ready)
  (global-auto-revert-mode 0) (evil-emacs-state) (report! "ready"))
(define-command (save-benchmark-edit)
  (set! sample (+ sample 1))
  (replace-region 1 2 (if (odd? sample) "A" "B")))
(global-set-key "C-x J" 'save-benchmark-edit)
(add-hook! 'pre-command-hook (lambda ()
  (when (eq? this-command 'save-buffer) (set! started (performance-now)))))
(add-hook! 'before-save-hook (lambda () (set! befores (+ befores 1))))
(add-hook! 'after-save-hook (lambda () (set! afters (+ afters 1))))
(add-hook! 'post-command-hook (lambda ()
  (when (eq? this-command 'save-buffer)
    (let ((ms (- (performance-now) started)))
      (report! (string-append (number->string ms) " " (number->string befores) " "
                 (number->string afters) " " (if (buffer-modified-p) "dirty" "saved")))))))
'''


@contextmanager
def editor(host, binary, root, mb, parent):
    # Keep the observer's checked write off the journal we are timing. In
    # particular, it must not make the editor thread the last fsync caller.
    with (tempfile.TemporaryDirectory(dir=parent, prefix='edwin-save-') as name,
          tempfile.TemporaryDirectory(dir='/dev/shm', prefix='edwin-save-observer-') as obs):
        d = Path(name).resolve()
        config = d / 'config' / 'edwin'
        config.mkdir(parents=True)
        reports = Path(obs)
        if reports.stat().st_dev == d.stat().st_dev:
            raise ValueError('put the target on a real filesystem separate from the /dev/shm observer')
        (config / 'init.scm').write_text(PROBE.replace('RECEIPT', json.dumps(str(reports / 'r'))))
        target = d / 'save.txt'
        # Exactly decimal MB, ordinary single-link UTF-8 text with a final LF. Only
        # the first byte changes. The independent checker reads every installed byte.
        fixture = bytearray(b'0123456789' * 9 + b'abcdefghi\n') * (mb * 10_000)
        target.write_bytes(fixture)
        target.chmod(0o640)
        accepted = []
        for c in b'BA':
            fixture[0] = c
            accepted.append(hashlib.sha256(fixture).digest())
        del fixture
        baseline = target.stat()
        env = dict(PATH=os.environ['PATH'], HOME=str(d), XDG_CONFIG_HOME=str(d / 'config'),
                   XDG_STATE_HOME=str(d / 'state'), TERM='xterm-256color', EDWIN_LOG=str(d / 'edwin.log'))
        argv = ([binary, '-nw', '-f', 'save-benchmark-ready', str(target)] if host == 'native' else
                [binary, '--random-seed=1', '--no-concurrent-recompilation',
                 str(Path(__file__).with_name('save-bench-headless.mts').resolve()), str(root), host])
        if host == 'native':
            pid, fd = pty.fork()
            if not pid:
                try:
                    os.chdir(d)
                    fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack('HHHH', 24, 80, 0, 0))
                    os.execve(binary, argv, env)
                finally:
                    os._exit(127)
            inp = fd
        else:
            child = subprocess.Popen(argv, cwd=d, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.STDOUT)
            pid, fd, inp = child.pid, child.stdout.fileno(), child.stdin.fileno()
        tail = b''

        def receipt(n):
            nonlocal tail
            marker = reports / f'r{n}'
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                if marker.exists():
                    # write-region publishes an exclusively created name; its bytes
                    # can still be in flight. The newline is the end-of-record fence.
                    text = marker.read_text()
                    if text.endswith('\n'):
                        return text.strip().split()
                if select.select([fd], [], [], 0.01)[0]:
                    try:
                        chunk = os.read(fd, 65536)
                    except OSError as e:
                        if e.errno != errno.EIO:
                            raise
                        chunk = b''
                    if not chunk:
                        break
                    for query, answer in [(b'\033]11;?', b'\033]11;rgb:1e1e/1e1e/1e1e\033\\'),
                                          (b'\033[c', b'\033[?62;22c')]:
                        if host == 'native' and query in tail[-len(query) + 1:] + chunk:
                            os.write(inp, answer)
                    tail = (tail + chunk)[-3000:]
            log = d / 'edwin.log'
            raise RuntimeError(f'{host}: missing observation {n}; output: {tail!r}; '
                               f'log: {log.read_text()[-2000:] if log.exists() else "(none)"}')

        i = 0

        def save():
            nonlocal i, baseline
            i += 1
            os.write(inp, b'\x18J\x18\x13' if host == 'native' else b'save\n')
            ms, before, after, state = receipt(i)
            assert (int(before), int(after), state) == (i, i, 'saved'), (i, ms, before, after, state)
            st = target.stat()
            assert st.st_ino != baseline.st_ino and st.st_size == mb * 1_000_000
            assert st.st_nlink == 1 and (st.st_mode & 0o7777) == 0o640
            with target.open('rb') as f:
                assert hashlib.file_digest(f, 'sha256').digest() == accepted[i % 2]
            baseline = st
            elapsed = float(ms)
            assert math.isfinite(elapsed) and elapsed > 0, ms
            return elapsed

        try:
            assert receipt(0) == ['ready']
            yield save
            if host != 'native':
                child.stdin.close()
                assert child.wait(timeout=10) == 0, child.stdout.read().decode()
        finally:
            if host == 'native':
                os.kill(pid, signal.SIGKILL)
                os.waitpid(pid, 0)
                os.close(fd)
            elif child.poll() is None:
                child.kill()
                child.wait()


def p95(xs):
    return sorted(xs)[math.ceil(len(xs) * .95) - 1]


def compare(files):
    old, new = (json.loads(Path(f).read_text()) for f in files)
    if old['protocol'] != new['protocol'] or old['settings'] != new['settings'] or old['cells'].keys() != new['cells'].keys():
        raise ValueError('incompatible benchmark runs')
    passed = True
    for name in old['cells']:
        a, b = [p95([ms for trial in r['cells'][name] for ms in trial]) for r in (old, new)]
        print(f'{name:14s} {a:8.2f} -> {b:8.2f} ms  {b / a - 1:+7.1%}')
        passed &= b <= 1.10 * a
    return 0 if passed else 1


def main():
    if not __debug__:
        raise RuntimeError('save verification requires Python assertions; do not use -O')
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--compare', nargs=2, metavar=('BEFORE', 'AFTER'))
    p.add_argument('--native', type=Path, help='standalone Edwin binary; do not use edwinclient')
    p.add_argument('--node', type=Path, help='Node 24 executable')
    p.add_argument('--source', type=Path, help='product checkout for the headless driver')
    p.add_argument('--native-only', action='store_true', help='measure just the standalone native editor')
    p.add_argument('--data', type=Path, help='temporary fixture parent on the filesystem to measure')
    p.add_argument('--output', type=Path, help='write raw samples and run settings as JSON')
    p.add_argument('--baseline', type=Path, nargs=3, metavar=('NATIVE', 'SOURCE', 'OUTPUT'),
                   help='also run this baseline, alternating before/after order, and enforce the p95 gate')
    p.add_argument('--interleave-saves', action='store_true',
                   help='keep both editors live; alternate the first saver after every pair of commands')
    p.add_argument('--samples', type=int, default=41)
    p.add_argument('--warmups', type=int, default=6)
    p.add_argument('--trials', type=int, default=6, help='independent editor processes per cell; even counts balance order')
    args = p.parse_args()
    if args.compare:
        return compare(args.compare)
    if not all([args.native, args.source, args.output, args.data]) or not (args.native_only or args.node):
        p.error('supply --native, --source, --data, --output and (unless --native-only) --node')
    if args.interleave_saves and not args.baseline:
        p.error('--interleave-saves requires --baseline')
    cpus = sorted(os.sched_getaffinity(0))
    if len(cpus) != 1:
        p.error('pin to one idle physical CPU with taskset -c CPU')
    if min(args.trials, args.samples) <= 0 or args.warmups < 0:
        p.error('invalid trial/sample/warmup count')
    node_version = None
    if not args.native_only:
        node_version = subprocess.check_output([args.node, '--version'], text=True).strip()
        if not node_version.startswith('v24.'):
            p.error(f'need Node 24, got {node_version}')
    settings = dict(cpus=cpus, filesystem_device=args.data.stat().st_dev, node=node_version,
                    samples=args.samples, warmups=args.warmups, trials=args.trials)

    def image(native, source):
        return dict(protocol=3 if args.interleave_saves else 2, settings=settings,
                    native=str(native.resolve()), source=str(source.resolve()), cells={})

    images = [('product', args.output, image(args.native, args.source))]
    if args.baseline:
        native, source, output = args.baseline
        if output.resolve() == args.output.resolve():
            p.error('baseline and product require separate output files')
        images.insert(0, ('baseline', output, image(native, source)))
    for t in range(args.trials):
        for host in (['native'] if args.native_only else ['native', 'direct', 'gen']):
            for mb in [1, 20]:
                name = f'{host}-{mb}MB'
                order = images[::-1] if t % 2 else images
                groups = [order] if args.interleave_saves else [[entry] for entry in order]
                for group in groups:
                    with ExitStack() as stack:
                        saves = []
                        for label, _, result in group:
                            binary = result['native'] if host == 'native' else str(args.node.resolve())
                            save = stack.enter_context(editor(host, binary, result['source'], mb, args.data))
                            obs = []
                            result['cells'].setdefault(name, []).append(obs)
                            saves.append((label, save, obs))
                        for i in range(args.warmups + args.samples):
                            for _, save, obs in (reversed(saves) if i % 2 else saves):
                                elapsed = save()
                                if i >= args.warmups:
                                    obs.append(elapsed)
                        for label, _, obs in saves:
                            print(f'{label} {name:14s} trial {t+1}: p50 {statistics.median(obs):.2f}  p95 {p95(obs):.2f} ms', flush=True)
    for _, output, result in images:
        output.write_text(json.dumps(result, indent=2) + '\n')
    return compare([output for _, output, _ in images]) if args.baseline else 0


if __name__ == '__main__':
    raise SystemExit(main())
