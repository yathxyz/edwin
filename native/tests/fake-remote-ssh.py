# This fake never opens a socket. It checks the actual SSH argv and runs the remote shell in its fixture.
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import time

root = Path(os.environ['EDWIN_FAKE_REMOTE']).resolve()
assert Path.cwd() == root
os.environ['SSH_CONNECTION'] = '127.0.0.1 49152 127.0.0.1 22'
argv = sys.argv[1:]
socket = Path(argv[argv.index('-S') + 1])
if '-O' in argv:
    assert argv[argv.index('-O') + 1] == 'exit' and argv[-2] == '--'
    socket.unlink()
    with (root / '.control').open('a') as log:
        log.write(f'exit {socket}\n')
    sys.exit(0)
a, dest, cmd = argv[-3:]
assert a == '--' and dest in ('fake', 'some-user@fake', 'noagent'), argv[:-1]
assert argv[argv.index('-S') - 2:argv.index('-S')] == ['-o', 'ControlPersist=60']
assert 'ControlMaster=auto' in argv and 'BatchMode=yes' in argv and '-T' in argv
if dest == 'some-user@fake':
    assert argv[argv.index('-p') + 1] == '2222'
if dest == 'noagent':
    print('Permission denied (publickey,password).', file=sys.stderr)
    sys.exit(255)
words = shlex.split(cmd)
assert words[:5] == ['exec', 'python3', '-X', 'utf8', '-c'] and len(words) == 8
request, op, path, *_ = json.loads(words[-2])
assert Path(path).resolve().is_relative_to(root) or (op in ('list', 'list-index', 'list-rows') and path == '/'), path
socket.touch(exist_ok=True)
with (root / '.calls').open('a') as log:
    log.write(f'{op} {dest} {socket}\n')

def publish_pid(marker):
    tmp = root / f'.pid-{os.getpid()}.tmp'
    tmp.write_text(str(os.getpid()))
    tmp.replace(root / marker)


if op in ('project-files', 'preview'):
    stall = root / f'.stall-{op}'
    if stall.exists() and Path(stall.read_text()) == Path(path):
        frame = root / f'.frame-{op}'
        if frame.exists():
            print(json.dumps([request, op, [frame.read_text()]]), flush=True)
        publish_pid(f'.{op}-pid')
        deadline = time.monotonic() + 60
        while stall.exists() and time.monotonic() < deadline:
            time.sleep(0.05)
        sys.exit(1)
if op == 'write' and (root / '.banner').exists():
    print('{"token":"bogus startup banner"}', flush=True)
if op == 'write' and (root / '.extra').exists():
    print(json.dumps([request, 'write', {'token': 'not saved'}]), flush=True)
    print('unexpected trailing bytes', flush=True)
    sys.exit(0)
if op == 'read' and Path(path).name == 'short.txt':
    print(json.dumps([request, op, {'token': 'fake', 'size': 3}]), flush=True)
    os.write(1, b'\xc3\xa9')
    sys.exit(0)
if op == 'read' and Path(path).name == 'gated.txt':
    publish_pid('.gated-pid')
    deadline = time.monotonic() + 15
    while not (root / '.gated-release').exists():
        if time.monotonic() >= deadline:
            sys.exit(1)
        time.sleep(0.02)
if op == 'read' and Path(path).name == 'slow.txt':
    publish_pid('.slow-pid')
    print(json.dumps([request, op, {'token': 'slow', 'size': 2000000}]), flush=True)
    # Keep delivering input until cancellation. Two fixed writes can land in the same
    # editor tick under load and both miss its progress-reporting interval.
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        os.write(1, b'a' * 4096)
        time.sleep(0.2)
    sys.exit(1)
if op == 'write' and (root / '.drops').exists():
    remaining = int((root / '.drops').read_text())
    if remaining:
        data = sys.stdin.buffer.read(int(words[-1]))
        r = subprocess.run(['/bin/sh', '-c', cmd], input=data[:len(data)//2], capture_output=True)
        if r.returncode == 0:
            sys.stdout.buffer.write(r.stdout)  # conflict detected before reading the upload
            sys.exit(0)
        assert b'Incomplete SSH upload' in r.stderr, r.stderr
        (root / '.drops').write_text(str(remaining - 1))
        print('Connection reset by peer', file=sys.stderr)
        sys.exit(255)
if op == 'write':
    hold_ack = root / '.hold-write-ack'
    lose_ack = (root / '.lose-write-ack').exists()
    if hold_ack.exists() or lose_ack or (root / '.observe-write').exists():
        # A remote helper is in a different process group. Local SSH death closes
        # its channel rather than killing it before it can clean up staged data.
        with subprocess.Popen(['/bin/sh', '-c', cmd], stdout=subprocess.PIPE,
                              start_new_session=True) as child:
            publish_pid('.write-pid')
            first = child.stdout.readline()
            if first:
                sys.stdout.buffer.write(first)
                sys.stdout.buffer.flush()
            ack, _ = child.communicate()
            if child.returncode:
                sys.exit(child.returncode)
            if first and json.loads(first)[2] == {'ready': True}:
                assert isinstance(json.loads(ack)[2]['receipt']['token'], str), ack
                if lose_ack:
                    print('Connection reset after commit', file=sys.stderr)
                    sys.exit(255)
                publish_pid('.write-ack-pid')
                deadline = time.monotonic() + 15
                while hold_ack.exists():
                    if time.monotonic() >= deadline:
                        sys.exit(1)
                    time.sleep(0.02)
            sys.stdout.buffer.write(ack)
            sys.exit(0)

os.execv('/bin/sh', ['/bin/sh', '-c', cmd])
