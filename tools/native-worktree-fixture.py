#!/usr/bin/env python3
"""Build the scale fixture from test/worktree-commands-bench.mts; print its origin file.

Usage: python3 tools/native-worktree-fixture.py {status,blame,log,apply} REPO
REPO must be absent or empty. The caller owns it and removes it after the run.
"""
import argparse
import os
from pathlib import Path
import subprocess
import tempfile


def fixture(family, repo, home):
    env = {
        'PATH': os.environ['PATH'], 'HOME': str(home), 'XDG_CONFIG_HOME': str(home / '.config'),
        'TZ': 'UTC', 'LC_ALL': 'C', 'GIT_CONFIG_NOSYSTEM': '1', 'GIT_ATTR_NOSYSTEM': '1',
        'GIT_CONFIG_GLOBAL': os.devnull, 'GIT_TERMINAL_PROMPT': '0',
        'GIT_AUTHOR_NAME': 'Test', 'GIT_COMMITTER_NAME': 'Test',
        'GIT_AUTHOR_EMAIL': 'test@example.invalid', 'GIT_COMMITTER_EMAIL': 'test@example.invalid',
        'GIT_AUTHOR_DATE': '2026-01-01T00:00:00Z', 'GIT_COMMITTER_DATE': '2026-01-01T00:00:00Z',
    }

    def git(*args, stdin=b''):
        subprocess.run(['git', *args], input=stdin, env=env, cwd=repo, check=True,
                       stdout=subprocess.DEVNULL)

    git('init', '-q', '--template=', '-b', 'main')
    if family in ('apply', 'status'):
        base = ''.join(f'line {n}\n' for n in range(1, 21)).encode()
        changed = base.replace(b'line 1\n', b'bench change 1\n').replace(b'line 18\n', b'bench change 18\n')
        names = [repo / f'f{i:03}.txt' for i in range(1 if family == 'apply' else 160)]
        for path in names:
            path.write_bytes(base)
        git('add', '.')
        git('commit', '-qm', 'base')
        for i, path in enumerate(names):
            path.write_bytes(f'modified {i}\n'.encode() if i else changed)
        return names[0].name

    if family == 'blame':
        for version in range(3):
            (repo / 'history.txt').write_bytes(''.join(
                f'line {i + 1} revision {min(i % 3, version)}\n' for i in range(384)).encode())
            git('add', 'history.txt')
            git('commit', '-qm', f'version {version}')
    else:
        def data(s):
            return f'data {len(s)}\n{s}\n'  # fixture is ASCII
        commands = []
        for i in range(1, 641):
            commands.extend((f'commit refs/heads/main\nmark :{i}\n',
                             f'committer Test <test@example.invalid> {1767225600 + i} +0000\n',
                             data(f'entry {i}\n'), f'from :{i - 1}\n' if i > 1 else '',
                             'M 100644 inline history.txt\n', data(f'line {i}\n')))
        git('fast-import', '--quiet', stdin=''.join(commands).encode())
        git('reset', '-q', '--hard', 'main')
    return 'history.txt'


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('family', choices=('status', 'blame', 'log', 'apply'))
    parser.add_argument('repo', type=Path)
    args = parser.parse_args()
    repo = args.repo.absolute()
    if repo.is_symlink() or repo.exists() and (not repo.is_dir() or any(repo.iterdir())):
        parser.error('REPO must be absent or an empty directory')
    repo.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=repo.parent, prefix='native-worktree-') as tmp:
        work, home = Path(tmp) / 'work', Path(tmp) / 'home'
        work.mkdir(); home.mkdir()
        name = fixture(args.family, work, home)
        work.replace(repo)
    print((repo / name).resolve())


if __name__ == '__main__':
    main()
