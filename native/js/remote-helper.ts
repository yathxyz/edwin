/* One invocation per operation. Requests are JSON in one shell-quoted argv word; stdin is raw
   file text, stdout is one JSON header followed by raw text for read. No remote installation. */
const edwinRemoteHelper = String.raw`
import ctypes, errno, fcntl, json, os, re, secrets, select, shutil, signal, stat, sys, time
from contextlib import contextmanager

DIR = os.O_RDONLY | os.O_DIRECTORY
REG = os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW
PREVIEW_BYTES = 64 * 1024
PROJECT_LIMIT = 5000
PROJECT_WORK = 50000

def main_args():
    global request_id, op, path, args, length
    request_id, op, path, *args = json.loads(sys.argv[1])
    length = int(sys.argv[2])

def reply(value):
    print(json.dumps([request_id, op, value]), flush=True)

def inode(st):
    return st.st_dev, st.st_ino

class Entry:
    def __init__(self, fd, name):
        self.fd, self.name = fd, name
        self.key = inode(os.fstat(fd)) + (name,)

    def info(self):
        try:
            return os.stat(self.name, dir_fd=self.fd, follow_symlinks=False)
        except FileNotFoundError:
            return None

    def token(self, st):
        if st is None:
            return None
        return json.dumps([self.key, inode(st), st.st_size, st.st_mode,
                           st.st_uid, st.st_gid, st.st_mtime_ns, st.st_ctime_ns])

    def regular(self, buffering=-1):
        fd = os.open(self.name, REG, dir_fd=self.fd)
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            os.close(fd)
            raise ValueError('Not a regular file: ' + repr(self.name))
        return os.fdopen(fd, 'rb', buffering=buffering)

@contextmanager
def locate(path, follow=True):
    # Open the path as spelled; realpath() would erase a missing component before '..'.
    parent, name = os.path.split(path)
    fd = os.open(parent or '.', DIR)
    try:
        name = name or '.'
        for _ in range(41):
            if not follow:
                break
            try:
                link = os.readlink(name, dir_fd=fd)
            except OSError as e:
                if e.errno in (errno.ENOENT, errno.EINVAL):
                    break
                raise
            if link.endswith('/'):
                next_fd = os.open(link, DIR, dir_fd=fd)
                os.close(fd)
                fd, name = next_fd, '.'
                break
            parent, name = os.path.split(link)
            if parent:
                next_fd = os.open(parent, DIR, dir_fd=fd)
                os.close(fd)
                fd = next_fd
            name = name or '.'
        else:
            raise OSError(errno.ELOOP, 'Too many symbolic links', path)
        yield Entry(fd, name)
    finally:
        os.close(fd)

def version(path, follow=True):
    with locate(path, follow) as entry:
        return entry.token(entry.info())

def regular(path):
    with locate(path) as entry:
        return entry.regular()

def preview(path):
    try:
        with locate(path) as target:
            st = target.info()
            if st is None or not stat.S_ISREG(st.st_mode):
                return None
            # Unbuffered reads keep even read-ahead within the excerpt limit.
            with target.regular(buffering=0) as f:
                data = memoryview(bytearray(PREVIEW_BYTES))
                size = 0
                while size < PREVIEW_BYTES:
                    count = f.readinto(data[size:])
                    if not count:
                        break
                    size += count
    except (OSError, ValueError):
        return None
    try:
        text = str(data[:size], 'utf-8')
    except UnicodeDecodeError as e:
        if size != PREVIEW_BYTES or e.reason != 'unexpected end of data':
            return None
        # Keep the valid prefix when the byte cap cuts a character short.
        text = str(data[:e.start], 'utf-8')
    if '\0' in text:
        return None
    if text.startswith('\ufeff'):
        text = text[1:]
    if '\r\n' in text and not re.search(r'(?<!\r)\n', text):
        text = text.replace('\r\n', '\n')
    return text

def entry(path, name):
    st = os.lstat(path)
    mode = st.st_mode
    e = dict(name=name, size=st.st_size, mtime=st.st_mtime * 1000, mode=mode & 0o7777)
    if stat.S_ISLNK(mode):
        e.update(kind='link', target=os.readlink(path), dir=os.path.isdir(path))
    else:
        e['kind'] = 'dir' if stat.S_ISDIR(mode) else 'file' if stat.S_ISREG(mode) else 'other'
    return e

def empty_dir(fd):
    for name in os.listdir(fd):
        if stat.S_ISDIR(os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode):
            child = os.open(name, DIR | os.O_NOFOLLOW, dir_fd=fd)
            try:
                os.fchmod(child, 0o700)
                empty_dir(child)
            finally:
                os.close(child)
            os.rmdir(name, dir_fd=fd)
        else:
            os.unlink(name, dir_fd=fd)

@contextmanager
def staging(entry):
    # The parent may be shared and its entries movable. Only use the pinned private dirfd
    # after opening it, and don't clean up a different entry at its original name.
    name = '.edwin-' + secrets.token_hex(16)
    os.mkdir(name, 0o700, dir_fd=entry.fd)
    fd = os.open(name, DIR | os.O_NOFOLLOW, dir_fd=entry.fd)
    try:
        st = os.fstat(fd)
        if st.st_uid != os.geteuid() or st.st_mode & 0o077:
            raise ValueError('SSH staging directory is not private')
        try:
            yield fd
        finally:
            empty_dir(fd)
            leftover = Entry(entry.fd, name).info()
            if leftover is not None and inode(leftover) == inode(st):
                os.rmdir(name, dir_fd=entry.fd)
    finally:
        os.close(fd)

def staging_file(fd, name):
    return os.fdopen(os.open(name, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                             0o600, dir_fd=fd), 'w+b')

def access_metadata(fd):
    try:
        return {key: os.getxattr(fd, key) for key in os.listxattr(fd)
                if key.startswith(('system.', 'security.', 'trusted.'))}
    except (AttributeError, OSError) as e:
        raise ValueError('Cannot verify SSH file ACLs or security attributes: ' + str(e)) from e

def preserve_access(src, dst, original):
    wanted = (original.st_uid, original.st_gid)
    current = os.fstat(dst)
    if (current.st_uid, current.st_gid) != wanted:
        try:
            os.fchown(dst, *wanted)
        except OSError as e:
            raise ValueError('Cannot preserve SSH file owner or group: ' + str(e)) from e
    mode = stat.S_IMODE(original.st_mode)
    os.fchmod(dst, mode)
    current = os.fstat(dst)
    if (current.st_uid, current.st_gid, stat.S_IMODE(current.st_mode)) != (*wanted, mode):
        raise ValueError('Cannot preserve SSH file owner, group or mode')
    if access_metadata(src) != access_metadata(dst):
        raise ValueError('Cannot preserve SSH file ACLs or security attributes')

def publish_backup(staged, target):
    # Hard-link publication is atomic and never replaces an existing backup, even a dangling link.
    for i in range(10000):
        leaf = target.name + ('~' if not i else '.~' + str(i) + '~')
        if len(os.fsencode(leaf)) > os.fpathconf(target.fd, 'PC_NAME_MAX'):
            leaf = '.edwin-backup-' + secrets.token_hex(16) + '~'
        try:
            os.link('backup', leaf, src_dir_fd=staged, dst_dir_fd=target.fd, follow_symlinks=False)
        except FileExistsError:
            continue
        os.fsync(target.fd)
        return
    raise ValueError('No unused SSH backup name')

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
    with locate(path, not auto) as target:
        before = target.info()
        if before is not None and not stat.S_ISREG(before.st_mode):
            raise ValueError('Cannot replace a non-regular file: ' + repr(path))
        current = target.token(before)
        if current != expected:
            return dict(conflict=current)
        with staging(target) as staged, staging_file(staged, 'data') as payload:
            upload(payload)
            payload.flush()
            # Serialize cooperating Edwin saves, not unrelated writers. Hold the lock only
            # after receiving the upload, then validate again just before publication.
            fcntl.flock(target.fd, fcntl.LOCK_EX)
            latest = version(path, not auto)
            if latest != current:
                return dict(conflict=latest)
            if before is not None and not auto:
                with target.regular() as original:
                    if target.token(os.fstat(original.fileno())) != current:
                        return dict(conflict=version(path))
                    preserve_access(original.fileno(), payload.fileno(), before)
                    if backup:
                        with staging_file(staged, 'backup') as saved:
                            shutil.copyfileobj(original, saved, 65536)
                            saved.flush()
                            os.fsync(saved.fileno())
                        publish_backup(staged, target)
            elif not auto:
                mask = os.umask(0o077)
                os.umask(mask)
                os.fchmod(payload.fileno(), 0o666 & ~mask)
            os.fsync(payload.fileno())
            with locate(path, not auto) as latest:
                rev = latest.token(latest.info())
                if rev != current:
                    return dict(conflict=rev)
                if latest.key != target.key:
                    raise ValueError('SSH save target changed during upload; file not replaced')
            if before is None:
                try:
                    os.link('data', target.name, src_dir_fd=staged, dst_dir_fd=target.fd, follow_symlinks=False)
                except FileExistsError:
                    return dict(conflict=version(path, not auto))
                os.unlink('data', dir_fd=staged)
            else:
                os.replace('data', target.name, src_dir_fd=staged, dst_dir_fd=target.fd)
            os.fsync(target.fd)
            return dict(token=target.token(os.fstat(payload.fileno())))

def no_replace(src, dst):
    # POSIX rename() is not no-clobber. Fail closed when the remote kernel has no such primitive.
    libc = ctypes.CDLL(None, use_errno=True)
    rename = getattr(libc, 'renameat2', None)
    if rename is None:
        raise ValueError('Atomic no-clobber rename is unavailable on this SSH host')
    if rename(src.fd, os.fsencode(src.name), dst.fd, os.fsencode(dst.name), 1):
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err), dst.name)

def copy_private(src, dst):
    # Build under a private directory; publish only when all bytes and access checks are done.
    st = src.info()
    if st is None:
        raise FileNotFoundError(src.name)
    if stat.S_ISLNK(st.st_mode):
        os.symlink(os.readlink(src.name, dir_fd=src.fd), dst.name, dir_fd=dst.fd)
    elif stat.S_ISDIR(st.st_mode):
        os.mkdir(dst.name, 0o700, dir_fd=dst.fd)
        source = os.open(src.name, DIR | os.O_NOFOLLOW, dir_fd=src.fd)
        try:
            target = os.open(dst.name, DIR | os.O_NOFOLLOW, dir_fd=dst.fd)
            try:
                for name in os.listdir(source):
                    copy_private(Entry(source, name), Entry(target, name))
                preserve_access(source, target, os.fstat(source))
                os.fsync(target)
            finally:
                os.close(target)
        finally:
            os.close(source)
    else:
        with src.regular() as original, staging_file(dst.fd, dst.name) as payload:
            shutil.copyfileobj(original, payload, 65536)
            payload.flush()
            preserve_access(original.fileno(), payload.fileno(), os.fstat(original.fileno()))
            os.fsync(payload.fileno())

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

def project_files(path):
    rows = []
    dirs_left, entries_left = PROJECT_LIMIT - 1, PROJECT_WORK
    # Reserve space for the reply envelope; the transport caps output at 64 MiB.
    wire_left = (64 << 20) - 256

    def walk(fd, root, depth):
        nonlocal dirs_left, entries_left, wire_left
        with os.scandir(fd) as listing:
            while entries_left and len(rows) < PROJECT_LIMIT:
                e = next(listing, None)
                if e is None:
                    break
                entries_left -= 1
                name = e.name
                if name.startswith('.') or re.search(r'[\udc80-\udcff]', name):
                    continue
                try:
                    if e.is_dir(follow_symlinks=False):
                        # Keep the number of open directory descriptors bounded too.
                        if dirs_left and depth < 64:
                            dirs_left -= 1
                            child = os.open(name, DIR | os.O_NOFOLLOW, dir_fd=fd)
                            try:
                                walk(child, os.path.join(root, name), depth + 1)
                            finally:
                                os.close(child)
                    elif e.is_file(follow_symlinks=False):
                        full = os.path.join(root, name)
                        cost = 6 * len(os.fsencode(full)) + 4  # worst-case ASCII JSON escaping
                        if cost <= wire_left:
                            wire_left -= cost
                            rows.append(full)
                except OSError:
                    continue  # ignore inaccessible or concurrently removed children

    fd = os.open(path, DIR)
    try:
        walk(fd, path, 0)
    finally:
        os.close(fd)
    return sorted(rows)

def supervise_search(fn, seconds=30):
    # The client intentionally leaves stdin open. EOF means that its channel went away.
    # The supervisor can kill a child stuck in regex evaluation or filesystem traversal.
    pid = os.fork()
    if pid == 0:
        try:
            fn()
            sys.stdout.flush()
        except BaseException as e:
            print(str(e), file=sys.stderr, flush=True)
            os._exit(1)
        os._exit(0)
    poller = select.poll()
    poller.register(sys.stdin.fileno(), select.POLLIN | select.POLLHUP | select.POLLERR)
    end = time.monotonic() + seconds
    reaped = False
    try:
        while True:
            done, status = os.waitpid(pid, os.WNOHANG)
            if done:
                reaped = True
                if status:
                    raise ValueError('SSH search failed')
                return
            left = end - time.monotonic()
            if left <= 0:
                raise ValueError('SSH search exceeded its remote deadline')
            if poller.poll(min(50, max(1, int(left * 1000)))):
                raise ValueError('SSH search channel closed')
    finally:
        if not reaped:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            os.waitpid(pid, 0)

def interrupted(_signum, _frame):
    raise ValueError('SSH channel interrupted')

signal.signal(signal.SIGHUP, interrupted)
signal.signal(signal.SIGTERM, interrupted)

def main():
    if op == 'read':
        limit = args[0] if args else None
        if args and (len(args) != 1 or type(limit) is not int or not 0 < limit <= 16 * 1024 * 1024):
            raise ValueError('Invalid layout read limit')
        with locate(path) as target:
            try:
                f = target.regular()
            except FileNotFoundError:
                reply(dict(token=None, size=0))
                return
            with f:
                st = os.fstat(f.fileno())
                if limit is not None and st.st_size > limit:
                    raise ValueError('Remote file exceeds the layout read limit')
                before = target.token(st)
                reply(dict(token=before, size=st.st_size))
                if limit is None:
                    shutil.copyfileobj(f, sys.stdout.buffer, 65536)
                else:
                    remaining = st.st_size
                    while remaining:
                        chunk = f.read(min(remaining, 65536))
                        if not chunk:
                            raise ValueError('Remote file changed while being read; try again')
                        sys.stdout.buffer.write(chunk)
                        remaining -= len(chunk)
                    if f.read(1):
                        raise ValueError('Remote file changed while being read; try again')
                if version(path) != before:
                    raise ValueError('Remote file changed while being read; try again')
    elif op == 'preview':
        reply(preview(path))
    elif op == 'stat':
        try:
            with locate(path) as target:
                st = target.info()
                reply(dict(token=target.token(st), dir=st is not None and stat.S_ISDIR(st.st_mode)))
        except FileNotFoundError:
            reply(dict(token=None, dir=False))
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
        result = replace(path, args[0], False, auto=True)
        if 'conflict' in result:
            raise ValueError('SSH recovery name is already in use or changed on disk')
        reply(result)
    elif op == 'remove-recovery':
        with locate(path, False) as target:
            fcntl.flock(target.fd, fcntl.LOCK_EX)
            st = target.info()
            if st is not None:
                if target.token(st) != args[0]:
                    raise ValueError('SSH recovery file changed on disk')
                os.unlink(target.name, dir_fd=target.fd)
                os.fsync(target.fd)
        reply(True)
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
        with locate(path, False) as src, locate(dst, False) as target:
            if op == 'rename':
                no_replace(src, target)
                os.fsync(src.fd)
            else:
                if os.path.isdir(path) and os.path.commonpath((os.path.realpath(dst), os.path.realpath(path))) == os.path.realpath(path):
                    raise ValueError('Cannot copy a directory into itself')
                with staging(target) as work:
                    staged = Entry(work, 'data')
                    copy_private(src, staged)
                    no_replace(staged, target)
            os.fsync(target.fd)
        reply(dst)
    elif op == 'grep':
        os.chdir(path)
        supervise_search(lambda: reply(grep(os.getcwd(), args[0])))
    elif op == 'project-files':
        supervise_search(lambda: reply(project_files(path)))
    else:
        raise ValueError('Unknown remote file operation')

if __name__ == '__main__':
    try:
        main_args()
        main()
        sys.stdout.flush()
    except (OSError, ValueError) as e:
        print(str(e), file=sys.stderr)
        sys.exit(1)
`;
