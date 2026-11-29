#!/usr/bin/env python3
"""Compare native first-open and palette latency: python3 tools/native-files-latency.py BEFORE [AFTER].

Requires Xvfb, xdotool, a GUI-enabled Edwin, and a GPU adapter (lavapipe works).
Uses one fixture for all binaries; reports the existing key-arrival-to-present trace
and external dispatch-to-present, which also counts time queued before delivery.
"""
import argparse
import os
from pathlib import Path
import subprocess
import tempfile
import time


def until(action, check):
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        check()
        result = action()
        if result:
            return result
        time.sleep(.003)
    raise RuntimeError('timed out waiting for Edwin')


def fixture(root):
    (root / 'origin.txt').write_text('origin\n' * 100)
    # 16 MiB, genuine mixed-width UTF-8 text with a BOM and CRLF.
    line = ('UTF-8 — opening file with many lines ' + 'x' * 89 + '\r\n').encode()
    block = line * 1024
    with (root / 'big.txt').open('wb') as stream:
        stream.write(b'\xef\xbb\xbf')
        for _ in range(128):
            stream.write(block)
    project = root / 'project'
    for i in range(64):
        for j in range(8):
            directory = project / f'd-{i:02}' / f'sub-{j:02}'
            directory.mkdir(parents=True)
            for k in range(8):
                (directory / f'entry-{k}').touch()
    (directory / 'unique-palette-target.txt').write_text('indexed through a deep directory\n')


def run(binary, root, state, display):
    state.mkdir()
    config = state / 'config/edwin'
    config.mkdir(parents=True)
    (config / 'init.scm').write_text('(set! project-root "project")\n')
    log = state / 'latency-us'
    env = os.environ | dict(DISPLAY=display, HOME=str(state), PWD=str(root),
                            XDG_CONFIG_HOME=str(config.parent), XDG_STATE_HOME=str(state),
                            EDWIN_GUI_LATENCY_LOG=str(log), EDWIN_TRACE='1')
    for name in ('WAYLAND_DISPLAY', 'EDWIN_SOCKET'):
        env.pop(name, None)

    def xdo(*args):
        return subprocess.run(['xdotool', *args], env=env, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, text=True).stdout.strip()

    with (state / 'stderr').open('w') as err:
        editor = subprocess.Popen([binary, '--gui', '--geometry=100x30', 'origin.txt'],
                                  cwd=root, env=env, stdin=subprocess.DEVNULL, stderr=err)
        try:
            def check():
                if editor.poll() is not None:
                    raise RuntimeError((state / 'stderr').read_text())

            win = until(lambda: xdo('search', '--name', 'origin.txt - Edwin$'), check).splitlines()[-1]
            xdo('windowfocus', '--sync', win)
            def samples():
                return [int(line) for line in log.read_text().splitlines() if line] if log.exists() else []

            def key(*names):
                xdo('key', '--delay', '0', *names)

            def title(name):
                try:
                    until(lambda: name in xdo('getwindowname', win), check)
                except RuntimeError as error:
                    raise RuntimeError(f'Expected window title {name!r}, got {xdo("getwindowname", win)!r}\n'
                                       + (state / 'stderr').read_text()) from error

            def measure(name, keys):
                time.sleep(.1)
                before = len(samples())
                started = time.monotonic()
                key(*keys)
                saw = until(lambda: samples()[before:], check)
                elapsed = (time.monotonic() - started) * 1000
                print(f'{name}: dispatch-to-first-present {elapsed:.1f} ms; native {saw[0]/1000:.3f} ms', flush=True)
                return started

            xdo('type', ':e big.txt')
            began = measure('large file, first open', ('Return',))
            title('big.txt')
            print(f'  visiting buffer selected after {(time.monotonic() - began) * 1000:.1f} ms', flush=True)
            for name in ('large tree, first palette', 'large tree, repeated palette'):
                key('space')  # Arm the leader before timing the key which opens the palette.
                measure(name, ('space', 'f', 'colon'))
                xdo('type', 'unique-palette-target.txt')
                time.sleep(.8)
                key('Return')
                title('unique-palette-target.txt')
                xdo('type', ':b big.txt')
                key('Return')
                title('big.txt')
        finally:
            editor.terminate()
            editor.wait(timeout=10)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('binary', nargs='+', type=lambda p: str(Path(p).resolve()))
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='edwin-native-latency-') as tmp:
        data = Path(tmp)
        root = data / 'fixture'
        root.mkdir()
        fixture(root)
        with subprocess.Popen(['Xvfb', '-displayfd', '1', '-screen', '0', '1600x1000x24', '-nolisten', 'tcp'],
                              stdout=subprocess.PIPE, text=True) as xvfb:
            try:
                display = xvfb.stdout.readline().strip()
                if not display:
                    raise RuntimeError('Xvfb did not start')
                for index, binary in enumerate(args.binary):
                    print(binary, flush=True)
                    run(binary, root, data / str(index), ':' + display)
            finally:
                xvfb.terminate()


if __name__ == '__main__':
    main()
