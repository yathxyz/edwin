#!/usr/bin/env python3
"""What a person does in Edwin, driven through a real terminal: python3 tools/feel-bench.py BIN [BIN...] [options].

Each BIN is a packaged bin/edwin (or LABEL=PATH). Every scenario runs in a fresh process with a fresh HOME, and the
binaries take turns, so a busy machine is busy for each of them alike. For every action it prints user-space
instructions and CPU time of the editor and all its threads and children until it is idle again, and the wall time to
the first and to the last output. Instructions hardly depend on load; compare those first. What opens
something waits for it on the drawn screen; other keys are not checked, so one that did nothing is a fast sample.
An action ends after a set time of quiet: work that a timer starts later is counted with the next action, or not at all.

Needs Linux with perf_event_paranoid <= 2, git, and Python with pyte. Fixtures are synthetic or copies of this
repository's own files. JSON lines go to --out; the table to stdout.
"""
import argparse
import ctypes
import fcntl
import json
import os
from pathlib import Path
import pty
import random
import re
import select
import shutil
import signal
import statistics
import struct
import subprocess
import sys
import tempfile
import termios
import time

import pyte

ROOT = Path(__file__).resolve().parent.parent
libc = ctypes.CDLL(None, use_errno=True)


def counter(pid, kind, config):
    """A counter on pid and everything it starts from now on, live from its exec."""
    attr = bytearray(128)
    # disabled, inherit, exclude_kernel, exclude_hv, enable_on_exec
    flags = 1 | 1 << 1 | 1 << 5 | 1 << 6 | 1 << 12
    struct.pack_into('<IIQQQQQ', attr, 0, kind, 128, config, 0, 0, 0, flags)
    buf = (ctypes.c_char * 128).from_buffer(attr)
    fd = libc.syscall(298, buf, pid, -1, -1, 8)
    if fd < 0:
        raise OSError(ctypes.get_errno(), 'perf_event_open')
    return fd


def instruction_counters(pid):
    # A hybrid CPU has one PMU per core type; a thread is counted by the one it runs on.
    pmus = [int(p.read_text()) for p in map(Path, ('/sys/devices/cpu_core/type', '/sys/devices/cpu_atom/type')) if p.exists()]
    return [counter(pid, 0, pmu << 32 | 1) for pmu in pmus] or [counter(pid, 0, 1)]


def tools(home):
    """The only PATH the editor gets: git, rg and a signed-out brain. Never the user's own brain, agents or mail."""
    bin = Path(home) / 'bin'
    bin.mkdir()
    for name in ('git', 'rg', 'sh', 'env', 'cat'):
        if found := shutil.which(name):
            (bin / name).symlink_to(os.path.realpath(found))
    (bin / 'brain').write_text(f'#!{os.path.realpath(shutil.which("sh"))}\necho "brain: signed out" >&2\nexit 1\n')
    (bin / 'brain').chmod(0o755)
    return bin


class Editor:
    def __init__(self, argv, cwd, home, size=(50, 160), env=None):
        self.rows, self.cols = size
        self.screen = pyte.Screen(self.cols, self.rows)
        self.stream = pyte.ByteStream(self.screen)
        gate_r, gate_w = os.pipe()
        environ = {k: os.environ[k] for k in ('LANG', 'LOCALE_ARCHIVE') if k in os.environ}
        environ |= {'PATH': str(tools(home)), 'HOME': str(home), 'XDG_STATE_HOME': f'{home}/state', 'XDG_CONFIG_HOME': f'{home}/config',
                    'XDG_RUNTIME_DIR': f'{home}/run', 'TERM': 'xterm-256color', 'PWD': str(cwd), 'GIT_CONFIG_NOSYSTEM': '1'} | (env or {})
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            # Whatever fails here ends the child alone: unwinding would run the parent's cleanup.
            try:
                os.chdir(cwd)
                os.read(gate_r, 1)
                os.execve(argv[0], argv, environ)
            finally:
                os._exit(127)
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, struct.pack('HHHH', self.rows, self.cols, 0, 0))
        self.instr = instruction_counters(self.pid)
        self.clock = counter(self.pid, 1, 1)
        self.started = time.monotonic()
        os.write(gate_w, b'x')
        os.close(gate_r)
        os.close(gate_w)

    def count(self):
        return sum(int.from_bytes(os.read(fd, 8), 'little') for fd in self.instr), int.from_bytes(os.read(self.clock, 8), 'little')

    def read(self, timeout):
        if not select.select([self.fd], [], [], timeout)[0]:
            return b''
        try:
            data = os.read(self.fd, 1 << 16)
        except OSError:
            raise RuntimeError('Edwin exited:\n' + self.text())
        # Terminal queries: primary device attributes, status, cursor position.
        for ask, answer in ((b'\x1b[c', b'\x1b[?62;22c'), (b'\x1b[5n', b'\x1b[0n'), (b'\x1b[6n', b'\x1b[1;1R')):
            if ask in data:
                os.write(self.fd, answer)
        return data

    def feed(self, data):
        # pyte does not know the private-marker forms Edwin sends (kitty keyboard, modifyOtherKeys).
        self.stream.feed(re.sub(rb'\x1b\[[<>=][0-9;]*[a-zA-Z]|\x1b\[\?[0-9;$]*[a-gi-km-zA-Z]|\x1b[P_].*?\x1b\\|\x1b\[[0-9;]*:[0-9;:]*m', b'', data, flags=re.S))

    def text(self):
        return '\n'.join(self.screen.display)

    def act(self, keys, expect=None, quiet=.12, limit=60, since=None):
        """Send keys; wait for the expected screen and then for idle. Returns the sample."""
        i0, c0 = (0, 0) if since is not None else self.count()
        t0 = self.started if since is not None else time.monotonic()
        if keys:
            os.write(self.fd, keys if isinstance(keys, bytes) else keys.encode())
        first = last = seen = None
        size, chunks = 0, []
        mark, mark_at, end = i0, time.monotonic(), t0 + limit
        ok = expect is None
        while True:
            data = self.read(.02)
            now = time.monotonic()
            if data:
                first = first or now
                last = now
                size += len(data)
                self.feed(data)
                if not ok and expect(self.text()):
                    ok, seen = True, now
            i, _ = self.count()
            # Timers and cursor blinks cost little; work is anything above a million instructions in the window.
            if data or i - mark > 1_000_000:
                mark, mark_at = i, now
            elif ok and now - mark_at >= quiet:
                break
            if now > end:
                raise RuntimeError(f'after {keys!r}: the expected screen did not come\n{self.text()}')
        i1, c1 = self.count()
        ms = lambda t: None if t is None else round((t - t0) * 1000, 2)
        return {'instr': i1 - i0, 'cpu_ms': round((c1 - c0) / 1e6, 3), 'first_ms': ms(first), 'seen_ms': ms(seen or last), 'last_ms': ms(last), 'bytes': size}

    def idle(self, seconds):
        i0, c0 = self.count()
        end = time.monotonic() + seconds
        while (left := end - time.monotonic()) > 0:
            self.feed(self.read(left))
        i1, c1 = self.count()
        return {'instr': i1 - i0, 'cpu_ms': round((c1 - c0) / 1e6, 3)}

    def tree(self):
        pids, todo = [], [self.pid]
        while todo:
            pid = todo.pop()
            pids.append(pid)
            for task in Path(f'/proc/{pid}/task').glob('*/children'):
                try:
                    todo += map(int, task.read_text().split())
                except OSError:
                    pass
        return pids

    def rss(self):
        kib = 0
        for pid in self.tree():
            try:
                kib += int(re.search(r'^Pss:\s+(\d+)', Path(f'/proc/{pid}/smaps_rollup').read_text(), re.M)[1])
            except (OSError, TypeError):
                pass
        return round(kib / 1024, 1)

    def close(self):
        for pid in reversed(self.tree()):
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        os.waitpid(self.pid, 0)
        for fd in (*self.instr, self.clock, self.fd):
            os.close(fd)


def fixtures(root):
    """Everything the scenarios open. Fixed content, so that every binary and every run reads the same bytes."""
    rng = random.Random(7)
    f = root / 'files'
    f.mkdir(parents=True)
    corpus = Path(os.environ.get('FEEL_CORPUS', ROOT))
    shutil.copy(corpus / 'src/editor-core.ts', f / 'code.ts')
    shutil.copy(corpus / 'scm/evil.scm', f / 'code.scm')
    shutil.copy(corpus / 'native/src/gui/mod.rs', f / 'code.rs')
    words = 'the editor keeps every line of text in a rope so that small edits stay cheap even when files grow large'.split()
    para = lambda n: ' '.join(rng.choice(words) for _ in range(n))
    md = []
    for i in range(1200):
        md += [f'{"#" * (1 + i % 3)} Heading {i}', '', para(40), '', f'- item with *stress* and `code {i}`', f'- [link {i}](https://example.invalid/{i})', '',
               '```python', f'def f{i}(x):', f'    return x + {i}  # {para(4)}', '```', '']
    (f / 'doc.md').write_text('\n'.join(md))
    (f / 'small.txt').write_text('\n'.join(para(9) for _ in range(40)) + '\n')
    with (f / 'big.log').open('w') as out:
        for i in range(160_000):
            out.write(f'2026-12-01T00:00:00Z worker-{i % 16:02} INFO request {i:08} {para(9)}\n')
    items = [{'id': i, 'name': para(3), 'tags': [rng.choice(words) for _ in range(3)], 'on': i % 2 == 0} for i in range(9000)]
    (f / 'line.json').write_text(json.dumps(items))
    (f / 'data.json').write_text(json.dumps(items, indent=1))

    repo = root / 'repo'
    for i in range(100):
        for j in range(10):
            d = repo / f'pkg-{i:02}' / f'mod-{j}'
            d.mkdir(parents=True)
            for k in range(20):
                (d / f'file-{k:02}.ts').write_text(''.join(f'export const v{i}_{j}_{k}_{n} = {n};\n' for n in range(30)))
    # An environment of its own: a GIT_DIR or GIT_INDEX_FILE from outside would lead these commits to a real repository.
    env = {'PATH': os.environ['PATH'], 'HOME': str(root), 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': '/dev/null'}
    git = lambda *a: subprocess.run(['git', '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'gc.auto=0', *a], cwd=repo, check=True,
                                    stdout=subprocess.DEVNULL, env=env)
    git('init', '-q', '--template=', '-b', 'main')
    git('add', '.')
    git('commit', '-qm', 'first')
    for n in range(60):
        (repo / f'pkg-00/mod-0/file-{n % 20:02}.ts').open('a').write(f'// change {n}\n')
        git('commit', '-qam', f'change {n}')
    for i in range(100):
        for k in range(4):
            p = repo / f'pkg-{i:02}/mod-{k}/file-{k:02}.ts'
            p.write_text(p.read_text().replace('= 3;', '= 33;').replace('= 20;', '= 200;'))
        (repo / f'pkg-{i:02}/new-{i}.ts').write_text('export {};\n')
    git('add', 'pkg-0*')


HAS = lambda needle: lambda s: needle in s


class Run:
    def __init__(self, binary, data, args, cwd='files', init='', size=(50, 160), env=None):
        self.home = Path(tempfile.mkdtemp(prefix='home-', dir=data))
        (self.home / 'config/edwin').mkdir(parents=True)
        (self.home / 'run').mkdir(mode=0o700)
        if init:
            (self.home / 'config/edwin/init.scm').write_text(init)
        self.ed = Editor([binary, *args], data / cwd, self.home, size, env)
        self.samples = []

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.ed.close()
        shutil.rmtree(self.home, ignore_errors=True)

    def add(self, name, sample):
        self.samples.append({'action': name, **sample})
        return sample

    def start(self, name, expect):
        return self.add(name, self.ed.act('', expect, quiet=.4, since=0))

    def do(self, name, keys, expect=None, **kw):
        return self.add(name, self.ed.act(keys, expect, **kw))

    def quietly(self, keys, expect=None, **kw):
        return self.ed.act(keys, expect, **kw)


def scenario_start(binary, data):
    with Run(binary, data, []) as r:
        r.start('start: empty', lambda s: len(s.split()) > 5)
        r.add('memory after start', {'mib': r.ed.rss()})
        r.add('idle for 5 s', r.ed.idle(5))
        yield from r.samples
    for name, needle in (('small.txt', 'small.txt'), ('code.ts', 'code.ts'), ('doc.md', 'Heading 0'), ('big.log', 'worker-00')):
        with Run(binary, data, [name]) as r:
            r.start(f'start: {name}', HAS(needle))
            yield from r.samples


def scenario_open(binary, data):
    for name, needle in (('code.ts', 'code.ts'), ('code.scm', 'code.scm'), ('doc.md', 'Heading 0'), ('data.json', '"id"'),
                         ('big.log', 'worker-00'), ('line.json', '"id": 0')):
        with Run(binary, data, ['small.txt']) as r:
            r.ed.act('', HAS('small.txt'), quiet=.4)
            r.quietly(f':e {name}')
            r.do(f'open {name}', '\r', HAS(needle), quiet=.3)
            r.add(f'memory with {name}', {'mib': r.ed.rss()})
            yield from r.samples


TYPED = {'code.ts': ':4000\rO', 'code.scm': ':1000\rO', 'code.rs': ':800\rO', 'doc.md': ':3003\rO', 'small.txt': ':20\rO', 'big.log': ':80000\rO', 'data.json': ':30000\rO', 'line.json': '200li'}
LINE = {'code.ts': 'const total = items.map(x => x.size + 1);', 'code.scm': '(define (total items) (map car items))   ', 'code.rs': 'let total: u32 = items.iter().sum(); // n'}


def scenario_type(binary, data):
    for name, goto in TYPED.items():
        with Run(binary, data, [name]) as r:
            r.ed.act('', HAS(name), quiet=.5)
            r.quietly(goto, quiet=.4)
            text = LINE.get(name, 'some plain words typed into the document ')
            for ch in text[:10]:
                r.quietly(ch)
            for ch in text[10:40]:
                r.do(f'type in {name}', ch, quiet=.25)  # A person's pace: work put off until a pause counts too.
            for _ in range(3):
                r.do(f'newline in {name}', '\r')
            r.quietly('\x1b', quiet=.3)
            yield from r.samples


def scenario_move(binary, data):
    for name in ('code.ts', 'code.scm', 'doc.md', 'big.log'):
        with Run(binary, data, [name]) as r:
            r.ed.act('', HAS(name), quiet=.5)
            r.quietly(':1000\r', quiet=.4)
            for _ in range(5):
                r.quietly('\x04')
            for _ in range(15):
                r.do(f'half page down in {name}', '\x04')
            for _ in range(20):
                r.do(f'line down in {name}', 'j')
            r.do(f'to the end of {name}', 'G', quiet=.4)
            r.do(f'to the start of {name}', 'gg', quiet=.4)
            yield from r.samples


def scenario_search(binary, data):
    for name, word in (('code.ts', 'windowFor'), ('big.log', 'request 00150000')):
        with Run(binary, data, [name]) as r:
            r.ed.act('', HAS(name), quiet=.5)
            r.quietly('/')
            for ch in word:
                r.do(f'search key in {name}', ch)
            r.do(f'search RET in {name}', '\r')
            for _ in range(8):
                r.do(f'search next in {name}', 'n')
            yield from r.samples


def scenario_pickers(binary, data):
    with Run(binary, data, ['pkg-00/mod-0/file-00.ts'], cwd='repo') as r:
        r.ed.act('', HAS('file-00.ts'), quiet=.5)
        for turn in ('first', 'again'):
            r.quietly(' ')
            r.do(f'command palette opens ({turn})', ' ', quiet=.5)
            for ch in 'split-window':
                r.do('command palette key', ch, quiet=.2)
            r.quietly('\x07', quiet=.4)
            r.quietly(' p')
            r.do(f'project files open ({turn})', 'f', quiet=.5)
            for ch in 'pkg-77mod3':
                r.do('project files key', ch, quiet=.2)
            r.quietly('\x07', quiet=.4)
            r.quietly(' b')
            r.do(f'buffer list opens ({turn})', 'b', quiet=.4)
            r.quietly('\x07', quiet=.4)
            r.quietly(' ')
            r.do(f'M-x opens ({turn})', ':', quiet=.4)
            for ch in 'forward':
                r.do('M-x key', ch, quiet=.2)
            r.quietly('\x07', quiet=.4)
        yield from r.samples


def scenario_git(binary, data):
    with Run(binary, data, ['pkg-00/mod-0/file-00.ts'], cwd='repo') as r:
        r.ed.act('', HAS('file-00.ts'), quiet=.5)
        r.quietly(' g')
        r.do('git status opens', 'g', HAS('ntracked'), quiet=.6)
        for _ in range(12):
            r.do('git status: line down', 'j')
        for _ in range(6):
            r.do('git status: half page', '\x04')
        r.do('git status: refresh', 'gr', quiet=.6)
        yield from r.samples


def scenario_windows(binary, data):
    with Run(binary, data, ['code.ts']) as r:
        r.ed.act('', HAS('code.ts'), quiet=.5)
        r.do('split the window', '\x17v', quiet=.3)
        for _ in range(6):
            r.do('other window', '\x17w')
        for _ in range(12):
            r.do('half page, two windows', '\x04')
        r.quietly('O')
        for ch in 'const total = items.map(x':
            r.do('type, two windows', ch)
        r.quietly('\x1b', quiet=.3)
        r.do('undo', 'u')
        r.quietly('ggVG', quiet=.4)
        r.do('indent the whole file', '=', quiet=1)
        yield from r.samples


def scenario_attach(binary, data):
    """edwinclient on a throwaway edwind: attaching, then typing in a note the daemon owns."""
    home = Path(tempfile.mkdtemp(prefix='daemon-', dir=data))
    (home / 'run').mkdir(mode=0o700)
    (home / 'notes').mkdir()
    shutil.copy(data / 'files/doc.md', home / 'notes/doc.md')
    env = {'EDWIN_NOTES_DIR': f'{home}/notes'}
    daemon = Editor([str(Path(binary).parent / 'edwin-daemon'), '--fg'], home, home, env=env)
    try:
        sock, end = home / 'run/edwin/edit.sock', time.monotonic() + 60
        while not sock.exists():
            daemon.feed(daemon.read(.02))
            if time.monotonic() > end:
                raise RuntimeError('edwind did not start\n' + daemon.text())
        yield {'action': 'daemon: until its socket is there', 'seen_ms': round((time.monotonic() - daemon.started) * 1000, 1),
               **dict(zip(('instr', 'cpu_ms'), (lambda i, c: (i, round(c / 1e6, 3)))(*daemon.count())))}
        daemon.act('', quiet=1.5)
        yield {'action': 'memory: daemon at rest', 'mib': daemon.rss()}
        for turn in ('first', 'again'):
            with Run(str(Path(binary).parent / 'edwinclient'), data, [str(home / 'notes/doc.md')], env=env | {'XDG_RUNTIME_DIR': f'{home}/run'}) as r:
                r.start(f'attach: doc.md ({turn})', HAS('Heading 0'))
                r.add('memory: attached client', {'mib': r.ed.rss()})
                r.quietly(':3003\rO', quiet=.4)
                i, c = daemon.count()
                for ch in 'some plain words typed into the document':
                    r.do('type in doc.md, attached', ch)
                j, d = daemon.count()
                r.add('the daemon, for 40 of those keys', {'instr': j - i, 'cpu_ms': round((d - c) / 1e6, 3)})
                r.quietly('\x1b', quiet=.3)
                yield from r.samples
        yield {'action': 'daemon idle for 5 s', **daemon.idle(5)}
    finally:
        daemon.close()
        shutil.rmtree(home, ignore_errors=True)


def scenario_soak(binary, data):
    """An afternoon in a few minutes: files, edits, searches and pickers over and over; does it grow or slow down?"""
    with Run(binary, data, ['code.ts']) as r:
        r.ed.act('', HAS('code.ts'), quiet=.5)
        for lap in range(12):
            for name in ('code.ts', 'code.scm', 'doc.md', 'code.rs'):
                r.quietly(f':e {name}\r', HAS(name), quiet=.2)
                r.quietly(f':{300 + 50 * lap}\rO', quiet=.05)
                for ch in 'let value = other + 12;':
                    os.write(r.ed.fd, ch.encode())
                    r.ed.feed(r.ed.read(.03))
                r.quietly('\x1b', quiet=.05)
                r.quietly('\x04' * 6, quiet=.05)
                r.quietly('/return\r', quiet=.05)
                r.quietly('nnnn', quiet=.05)
            r.quietly(' ', quiet=.05)
            r.quietly(' ', quiet=.2)
            r.quietly('\x07', quiet=.1)
            if lap in (0, 5, 11):
                r.add(f'memory: after lap {lap + 1} of 12', {'mib': r.ed.rss()})
                for _ in range(10):
                    r.do(f'line down after lap {lap + 1}', 'j')
        yield from r.samples


SCENARIOS = {k[9:]: v for k, v in globals().items() if k.startswith('scenario_')}


def pct(xs, p):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, max(0, -(-len(xs) * p // 100) - 1))]


def table(rows, labels):
    names = list(dict.fromkeys(r['action'] for r in rows))
    print('| Action | n | ' + ' | '.join(f'{l}: M instr p50 / p95, CPU ms p50 / p95, seen ms p50' for l in labels) + ' | instr, last ÷ first |')
    print('|---|---:|' + '---:|' * (len(labels) + 1))
    for name in names:
        cells, mids = [], []
        for label in labels:
            got = [r for r in rows if r['action'] == name and r['label'] == label]
            if not got:
                cells.append('–')
            elif 'mib' in got[0]:
                mids.append(statistics.median(r['mib'] for r in got))
                cells.append(f'{mids[-1]:.0f} MiB')
            else:
                i, c = [r['instr'] / 1e6 for r in got], [r['cpu_ms'] for r in got]
                w = [r['seen_ms'] for r in got if r.get('seen_ms') is not None]
                mids.append(statistics.median(i))
                cells.append(f'{mids[-1]:.1f} / {pct(i, 95):.1f}, {statistics.median(c):.1f} / {pct(c, 95):.1f}' + (f', {statistics.median(w):.0f}' if w else ''))
        ratio = f'{mids[-1] / mids[0]:.2f}' if len(mids) == len(labels) and mids[0] else ''
        n = [sum(r['action'] == name and r['label'] == l for r in rows) for l in labels]
        print(f'| {name} | {n[0] if len(set(n)) == 1 else " / ".join(map(str, n))} | ' + ' | '.join(cells) + f' | {ratio} |')


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('binary', nargs='+')
    p.add_argument('--only', help='comma-separated: ' + ', '.join(SCENARIOS))
    p.add_argument('--rounds', type=int, default=5)
    p.add_argument('--out', default=os.devnull)
    a = p.parse_args()
    binaries = [b.split('=', 1) if '=' in b else (str(i), b) for i, b in enumerate(a.binary)]
    names = a.only.split(',') if a.only else list(SCENARIOS)
    rows = []
    with tempfile.TemporaryDirectory(prefix='edwin-feel-') as tmp, open(a.out, 'a') as out:
        data = Path(tmp)
        fixtures(data)
        for n in range(a.rounds):
            for name in names:
                for label, binary in binaries if n % 2 == 0 else binaries[::-1]:
                    try:
                        for s in SCENARIOS[name](os.path.abspath(binary), data):
                            rows.append({'label': label, 'round': n, 'scenario': name, **s})
                            out.write(json.dumps(rows[-1]) + '\n')
                    except RuntimeError as e:
                        print(f'{label} {name}, round {n}: {e}', file=sys.stderr, flush=True)
                    out.flush()
            print(f'round {n} done', file=sys.stderr, flush=True)
    table(rows, [l for l, _ in binaries])


if __name__ == '__main__':
    main()
