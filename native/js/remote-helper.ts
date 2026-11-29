/* One invocation per operation. Requests are JSON in one shell-quoted argv word; stdin is raw
   file text, stdout is one JSON header followed by raw text for read. No remote installation. */
const edwinRemoteHelper = String.raw`
import errno, json, os, re, shutil, stat, sys, tempfile

op, path, *args = json.loads(sys.argv[1])
length = int(sys.argv[2])

def reply(value):
    print(json.dumps(value), flush=True)

def info(path):
    try:
        return os.stat(path)
    except FileNotFoundError:
        return None

def token(path, st):
    if st is None:
        return None
    return identity(os.path.realpath(path), st)

def identity(target, st):
    return json.dumps([target, st.st_dev, st.st_ino, st.st_size,
                       st.st_mode, st.st_mtime_ns, st.st_ctime_ns])

def regular(path):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
    f = os.fdopen(fd, 'rb')
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        f.close()
        raise ValueError('Not a regular file: ' + repr(path))
    return f

def entry(path, name):
    st = os.lstat(path)
    mode = st.st_mode
    e = dict(name=name, size=st.st_size, mtime=st.st_mtime * 1000, mode=mode & 0o7777)
    if stat.S_ISLNK(mode):
        e.update(kind='link', target=os.readlink(path), dir=os.path.isdir(path))
    else:
        e['kind'] = 'dir' if stat.S_ISDIR(mode) else 'file' if stat.S_ISREG(mode) else 'other'
    return e

def stage(fn, path, mode):
    fd, tmp = tempfile.mkstemp(prefix='.edwin-', dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, 'wb') as f:
            fn(f)
            f.flush()
            os.fchmod(fd, mode)
            os.fsync(fd)
        return tmp
    except BaseException:
        os.unlink(tmp)
        raise

def upload(f):
    left = length
    while left:
        part = sys.stdin.buffer.read(min(left, 65536))
        if not part:
            raise ValueError('Incomplete SSH upload; file not replaced')
        f.write(part)
        left -= len(part)
    if sys.stdin.buffer.read(1):
        raise ValueError('Unexpected data after SSH upload')

def replace(path, expected, backup, auto=False):
    # Keep a final symlink and replace its referent; detect a retargeted link too.
    target = path if auto else os.path.realpath(path)
    before = info(path)
    if before is not None and not stat.S_ISREG(before.st_mode) and not auto:
        raise ValueError('Cannot replace a non-regular file: ' + repr(path))
    current = token(path, before)
    if not auto and current != expected:
        return dict(conflict=current)
    mode = (stat.S_IMODE(before.st_mode) if before is not None else 0o644) if not auto else 0o600
    if before is None and not auto:
        mask = os.umask(0o077)
        os.umask(mask)
        mode = 0o666 & ~mask
    tmp = stage(upload, target, mode)
    saved = None
    try:
        if backup and before is not None:
            with regular(target) as original:
                if token(path, os.fstat(original.fileno())) != current:
                    return dict(conflict=token(path, info(path)))
                saved = stage(lambda f: shutil.copyfileobj(original, f, 65536), path, mode)
        if not auto:
            latest = token(path, info(path))
            if latest != current or os.path.realpath(path) != target:
                return dict(conflict=latest)
        if saved is not None:
            os.replace(saved, path + '~')
            saved = None
        # No truncate in place. A broken channel before a complete upload never gets here.
        # Get the committed inode's token, not a subsequent writer's replacement.
        fd = os.open(tmp, os.O_RDONLY)
        try:
            os.replace(tmp, target)
            tmp = None
            return dict(token=identity(target, os.fstat(fd)))
        finally:
            os.close(fd)
    finally:
        for leftover in (tmp, saved):
            if leftover is not None:
                os.unlink(leftover)

def grep(path, pattern):
    try:
        rx = re.compile(pattern, re.I if pattern == pattern.lower() else 0)
    except re.error:
        rx = re.compile(re.escape(pattern), re.I if pattern == pattern.lower() else 0)
    rows = []
    for root, dirs, names in os.walk(path):
        dirs[:] = sorted(d for d in dirs if not d.startswith('.'))
        for name in sorted(names):
            if name.startswith('.'):
                continue
            full = os.path.join(root, name)
            try:
                with regular(full) as f:
                    if b'\0' in f.peek(8192)[:8192]:
                        continue
                    for line, raw in enumerate(f, 1):
                        text = raw.decode('utf-8', 'replace').rstrip('\r\n')
                        m = rx.search(text)
                        if m:
                            col = len(text[:m.start()].encode('utf-16-le')) // 2
                            rows.append(dict(name=full, line=line, col=col, text=text[:200]))
                            if len(rows) == 5000:
                                return rows
            except (OSError, ValueError):
                continue
    return rows

def main():
    if op == 'read':
        try:
            f = regular(path)
        except FileNotFoundError:
            # Distinguish a missing directory from a new file in it.
            if not os.path.isdir(os.path.dirname(path)):
                raise
            reply(dict(token=None))
            return
        with f:
            st = os.fstat(f.fileno())
            before = token(path, st)
            reply(dict(token=before, size=st.st_size))
            shutil.copyfileobj(f, sys.stdout.buffer, 65536)
            if token(path, info(path)) != before:
                raise ValueError('Remote file changed while being read; try again')
    elif op == 'stat':
        st = info(path)
        reply(dict(token=token(path, st), dir=st is not None and stat.S_ISDIR(st.st_mode)))
    elif op == 'list':
        rows = []
        truncated = False
        with os.scandir(path) as listing:
            for e in listing:
                if len(rows) == 10000:
                    truncated = True
                    break
                try:
                    rows.append(entry(e.path, e.name))
                except FileNotFoundError:
                    pass
        reply(dict(entries=rows, truncated=truncated))
    elif op == 'write':
        reply(replace(path, *args))
    elif op == 'auto-save':
        reply(replace(path, None, False, auto=True))
    elif op == 'remove':
        if os.path.islink(path) or not os.path.isdir(path):
            try:
                os.unlink(path)
            except FileNotFoundError:
                if args[0] is not None:
                    raise
        elif args[0]:
            shutil.rmtree(path)
        else:
            try:
                os.rmdir(path)
            except OSError as e:
                if e.errno in (errno.ENOTEMPTY, errno.EEXIST):
                    reply(False)
                    return
                raise
        reply(True)
    elif op == 'mkdir':
        os.makedirs(path)
        reply(True)
    elif op in ('rename', 'copy'):
        dst = args[0]
        if os.path.isdir(dst):
            dst = os.path.join(dst, os.path.basename(path))
        if os.path.lexists(dst):
            raise FileExistsError('Destination exists: ' + repr(dst))
        if op == 'rename':
            os.rename(path, dst)
        elif os.path.islink(path):
            os.symlink(os.readlink(path), dst)
        elif os.path.isdir(path):
            if os.path.commonpath((os.path.realpath(dst), os.path.realpath(path))) == os.path.realpath(path):
                raise ValueError('Cannot copy a directory into itself')
            shutil.copytree(path, dst, symlinks=True)
        else:
            with regular(path) as src, open(dst, 'xb') as f:
                shutil.copyfileobj(src, f)
            shutil.copystat(path, dst)
        reply(dst)
    elif op == 'grep':
        os.chdir(path)
        reply(grep(os.getcwd(), args[0]))
    else:
        raise ValueError('Unknown remote file operation')

try:
    main()
    sys.stdout.flush()
except (OSError, ValueError) as e:
    print(str(e), file=sys.stderr)
    sys.exit(1)
`;
