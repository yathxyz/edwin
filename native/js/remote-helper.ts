/* One invocation per operation. Requests are JSON in one shell-quoted argv word; file bodies
   are raw bytes, separate from the ASCII JSON response header. No remote installation. */
const edwinRemoteHelper = String.raw`
import codecs, ctypes, errno, fcntl, hashlib, json, os, re, secrets, select, shutil, signal, stat, subprocess, sys, time
from collections import deque
from contextlib import ExitStack, closing, contextmanager

DIR = os.O_RDONLY | os.O_DIRECTORY
REG = os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW
PREVIEW_BYTES = 64 * 1024
PROJECT_LIMIT = 5000
PROJECT_WORK = 50000
PROJECT_DIRS = 5000
PROJECT_DEPTH = 64
SEARCH_BATCH = 64
DIRECTORY_LIMIT = 10000
SEARCH_FRAME = 16 << 10
SEARCH_WIRE = 8 << 20
PROJECT_SKIP = {'node_modules', 'target', 'result', '__pycache__', 'dist', 'build', 'vendor'}
GREP_FILE_BYTES = 64 << 20  # SSH read transport ceiling; leave larger files unsearched.
WRITE_WAIT_SECONDS = 30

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

def file_hash(stream):
    digest = hashlib.sha256()
    stream.seek(0)
    for block in iter(lambda: stream.read(1 << 20), b''):
        digest.update(block)
    stream.seek(0)
    return digest.hexdigest()

def trace_digest(trace):
    return hashlib.sha256(json.dumps(trace).encode('ascii')).hexdigest()

def way_digest(trace):
    # The names and links alone: the same after a directory was replaced by another or its access changed.
    return trace_digest([step[5] if len(step) == 6 else step for step in trace])

@contextmanager
def walk(path, permission_proof, new=False):
    # Bind every traversed directory and symlink, including links in the parent and
    # the parent of an absent leaf. Directory ctime changes when we stage a sibling;
    # bind its identity and access policy, not its unrelated children.
    # With NEW, stop at the first missing directory: the entry is then where it belongs,
    # and the last value names it and what follows it. Otherwise that list is empty.
    endpoint = os.environ.get('SSH_CONNECTION', '').split()
    if len(endpoint) != 4:
        raise ValueError('Cannot verify SSH server endpoint')
    # Bind the actual server and effective account, not the ephemeral client port:
    # platforms without connection multiplexing legitimately reconnect each request.
    trace = [(endpoint[2:], os.uname().nodename, os.geteuid(), os.getegid(), sorted(os.getgroups()))]
    parts = deque(path.split('/')[1:])
    fd = os.open('/', DIR)
    links = 0
    linked = 0  # how many of the next parts come from a symlink's text
    try:
        while parts:
            name = parts.popleft()
            from_link = linked > 0
            linked = max(0, linked - 1)
            if not name and parts:
                continue
            name = name or '.'
            directory = os.fstat(fd)
            access = sorted((key, value.hex()) for key, value in access_metadata(fd).items()) if permission_proof else None
            trace.append((inode(directory), directory.st_mode, directory.st_uid, directory.st_gid, access, name))
            entry = Entry(fd, name)
            st = entry.info()
            if st is not None and stat.S_ISLNK(st.st_mode):
                links += 1
                if links > 40:
                    raise ValueError('Too many symbolic links')
                link = os.readlink(name, dir_fd=fd)
                if entry.token(st) != entry.token(entry.info()):
                    raise ValueError('SSH file alias changed')
                trace.append((inode(st), st.st_ctime_ns, link))
                if link.startswith('/'):
                    root = os.open('/', DIR)
                    os.close(fd)
                    fd = root
                text = link.split('/')
                parts.extendleft(reversed(text))
                linked += len(text)
            elif parts:
                if st is None and new:
                    rest = [name] + [part for part in parts if part not in ('', '.')]
                    # Only what the path itself spells is made, never the target of a dangling link.
                    if from_link or '..' in rest or parts[-1] in ('', '.'):
                        raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), path)
                    yield trace, entry, rest
                    return
                child = os.open(name, DIR | os.O_NOFOLLOW, dir_fd=fd)
                os.close(fd)
                fd = child
            else:
                yield trace, entry, []
                return
        raise ValueError('Invalid SSH file path')
    finally:
        os.close(fd)

def path_proof(path, target, permission_proof):
    with walk(path, permission_proof) as (trace, entry, _):
        if target.key != entry.key:
            raise ValueError('SSH file alias changed')
        return trace_digest(trace), way_digest(trace)

def missing_directory(path):
    try:
        os.close(os.open(os.path.dirname(path), DIR))
        return False
    except FileNotFoundError:
        return True

def missing_receipt(trace, permission_proof):
    # A new file whose directory does not exist. Its route ends at the last directory that does.
    return dict(token=None, route=trace_digest(trace), way=way_digest(trace), identity=None, digest=None, links=0,
                readOnly=False, permissionProof=permission_proof, missing=len(trace))

def new_file(path, route, depth, make):
    # The receipt now of a file that had a missing_receipt, with MAKE after making its directories.
    if not isinstance(route, str) or type(depth) is not int or depth < 2 or type(make) is not bool:
        raise ValueError('Invalid receipt of a new SSH file')
    permission_proof = has_access_metadata()

    def check(trace):
        # What was missing may exist by now, but only as plain directories below the same place.
        if trace_digest(trace[:depth]) != route or any(len(step) != 6 for step in trace[depth:]):
            raise ValueError('SSH destination changed; revisit its source')

    if make:
        with walk(path, permission_proof, True) as (trace, entry, rest):
            check(trace)
            fd = os.dup(entry.fd)
            try:
                for name in rest[:-1]:
                    try:
                        os.mkdir(name, dir_fd=fd)
                        os.fsync(fd)
                    except FileExistsError:
                        pass  # the next walk looks at what it is
                    child = os.open(name, DIR | os.O_NOFOLLOW, dir_fd=fd)
                    os.close(fd)
                    fd = child
            finally:
                os.close(fd)
    with walk(path, permission_proof, True) as (trace, _, rest):
        check(trace)
        if rest:
            return missing_receipt(trace, permission_proof)
        now = trace_digest(trace)
    rev = probe(path, [])
    if rev['route'] != now:
        raise ValueError('SSH destination changed; revisit its source')
    return rev

def probe_missing(path):
    permission_proof = has_access_metadata()
    with walk(path, permission_proof, True) as (trace, _, rest):
        if not rest:
            raise ValueError('SSH file path changed while reading')
        return missing_receipt(trace, permission_proof)

def receipt(path, target, st, digest):
    permission_proof = has_access_metadata()
    route, way = path_proof(path, target, permission_proof)
    if st is not None and not stat.S_ISREG(st.st_mode):
        raise ValueError('Not a regular SSH file')
    read_only = False
    if st is not None:
        if not st.st_mode & 0o222:
            read_only = True
        elif os.access in os.supports_effective_ids:
            read_only = not os.access(target.name, os.W_OK, dir_fd=target.fd, effective_ids=True)
        else:
            read_only = not (os.getuid() == os.geteuid() and os.getgid() == os.getegid()
                             and os.access(target.name, os.W_OK, dir_fd=target.fd))
    token = target.token(st)
    if token != target.token(target.info()):
        raise ValueError('SSH file changed while checking revision')
    return dict(token=token, route=route, way=way, identity=json.dumps(inode(st)) if st else None, digest=digest if st else None,
                links=st.st_nlink if st else 0, readOnly=read_only, permissionProof=permission_proof)

def edit_match(args):
    if len(args) != 1 or not isinstance(args[0], dict) or 'root' not in args[0]:
        return None
    guard = args[0]
    if (set(guard) != {'root', 'key', 'token', 'digest', 'route'} or
            any(not isinstance(s, str) or not s for s in guard.values()) or not guard['root'].startswith('/') or
            any(not re.fullmatch(r'[0-9a-f]{64}', guard[k]) for k in ('digest', 'route'))):
        raise ValueError('Invalid editable SSH grep receipt')
    return guard

def check_match_receipt(guard, rev):
    if any(guard[k] != rev[k] for k in ('token', 'route', 'digest')):
        raise ValueError('Project match is stale; run project search again')

def file_location(path, args, edit):
    if edit:
        return locate_match(path, edit['root'], edit['key'])
    return locate_match(path, *args[:2]) if len(args) == 3 else locate(path)

def probe(path, args):
    if not args and missing_directory(path):
        return probe_missing(path)
    edit = edit_match(args)
    with file_location(path, args, edit) as target:
        st = target.info()
        if st is None:
            if args:
                raise ValueError('File changed before visit')
            return receipt(path, target, None, None)
        with target.regular() as stream:
            opened = os.fstat(stream.fileno())
            if edit and target.token(opened) != edit['token']:
                raise ValueError('Project match is stale; run project search again')
            rev = receipt(path, target, opened, file_hash(stream))
            if edit:
                check_match_receipt(edit, rev)
            elif len(args) == 3:
                if rev['token'] != args[2]:
                    raise ValueError('Project match is stale; run project search again')
            elif args:
                check_listed(path, args[0], opened)
            return rev

def preview(path):
    try:
        with locate(path) as target:
            st = target.info()
            if st is None or not stat.S_ISREG(st.st_mode):
                return None, False
            # Unbuffered reads keep even read-ahead within the excerpt limit.
            with target.regular(buffering=0) as f:
                capped = os.fstat(f.fileno()).st_size > PREVIEW_BYTES
                data = memoryview(bytearray(PREVIEW_BYTES))
                size = 0
                while size < PREVIEW_BYTES:
                    count = f.readinto(data[size:])
                    if not count:
                        break
                    size += count
    except (OSError, ValueError):
        return None, False
    return data[:size], capped

def listed_stamp(st):
    return f'{st.st_dev}:{st.st_ino}:{st.st_ctime_ns}' if st is not None else None

def check_entry(src, expected):
    if directory_identity(src.fd) != expected['parentIdentity'] or listed_stamp(src.info()) != expected['entryRevision']:
        raise ValueError('Listed directory changed; refresh Dired')

def check_listed(path, expected, opened_stat):
    with locate(path, False) as src:
        check_entry(src, expected)
        if listed_stamp(opened_stat) != expected['referent']:
            raise ValueError('Listed directory changed; refresh Dired')

def listed_entry(name, fd):
    st = os.stat(name, dir_fd=fd, follow_symlinks=False)
    mode = st.st_mode
    e = dict(name=name, size=st.st_size, mtime=st.st_mtime * 1000, mode=mode & 0o7777)
    e['revision'] = listed_stamp(st)
    if stat.S_ISLNK(mode):
        e.update(kind='link', target=os.readlink(name, dir_fd=fd), dir=False)
        try:
            target = os.stat(name, dir_fd=fd)
            e.update(referent=listed_stamp(target), dir=stat.S_ISDIR(target.st_mode))
        except FileNotFoundError:
            pass
    else:
        e['kind'] = 'dir' if stat.S_ISDIR(mode) else 'file' if stat.S_ISREG(mode) else 'other'
    return e

def directory_identity(fd):
    return listed_stamp(os.fstat(fd))

def remove_at(fd, name, recursive):
    st = os.stat(name, dir_fd=fd, follow_symlinks=False)
    if not stat.S_ISDIR(st.st_mode):
        os.unlink(name, dir_fd=fd)
        return True
    if recursive:
        child = os.open(name, DIR | os.O_NOFOLLOW, dir_fd=fd)
        try:
            if inode(os.fstat(child)) != inode(st):
                raise ValueError('Directory entry changed during deletion')
            for item in os.listdir(child):
                remove_at(child, item, True)
            if inode(os.stat(name, dir_fd=fd, follow_symlinks=False)) != inode(st):
                raise ValueError('Directory entry changed during deletion')
        finally:
            os.close(child)
    try:
        os.rmdir(name, dir_fd=fd)
    except OSError as e:
        if not recursive and e.errno in (errno.ENOTEMPTY, errno.EEXIST):
            return False
        raise
    return True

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

def has_access_metadata():
    return hasattr(os, 'listxattr') and hasattr(os, 'getxattr')

def require_access_metadata():
    if not has_access_metadata():
        raise ValueError('Cannot verify SSH file ACLs or security attributes: Python xattr APIs unavailable on the SSH host')

def access_metadata(fd):
    require_access_metadata()
    try:
        return {key: os.getxattr(fd, key) for key in os.listxattr(fd)
                if key.startswith(('system.', 'security.', 'trusted.'))}
    except OSError as e:
        # A filesystem without extended attributes has no ACLs or security attributes to keep.
        if e.errno in (errno.ENOTSUP, errno.EOPNOTSUPP):
            return {}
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
        part = os.read(sys.stdin.fileno(), min(left, 65536))
        if not part:
            raise ValueError('Incomplete SSH upload; file not replaced')
        f.write(part)
        left -= len(part)

def check_write_channel(timeout=0):
    fd = sys.stdin.fileno()
    if select.select([fd], [], [], timeout)[0]:
        if os.read(fd, 1):
            raise ValueError('Unexpected data after SSH upload')
        raise ValueError('SSH write channel closed before commit; file not replaced')

def lock_write(fd):
    deadline = time.monotonic() + WRITE_WAIT_SECONDS
    while True:
        left = deadline - time.monotonic()
        if left <= 0:
            raise ValueError('SSH write lock timed out; file not replaced')
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return
        except BlockingIOError:
            check_write_channel(min(0.05, left))

def authorize_write():
    check_write_channel()
    reply(dict(ready=True))
    fd = sys.stdin.fileno()
    deadline = time.monotonic() + WRITE_WAIT_SECONDS

    def read_byte():
        left = deadline - time.monotonic()
        if left <= 0 or not select.select([fd], [], [], left)[0]:
            raise ValueError('SSH write commit timed out; file not replaced')
        return os.read(fd, 1)

    marker = read_byte()
    if not marker:
        raise ValueError('SSH write channel closed before commit; file not replaced')
    if marker != b'!' or read_byte():
        raise ValueError('Unexpected data after SSH upload')

def recheck_write(path, target, current, auto, permit, exclude):
    with locate(path, not auto) as latest:
        st = latest.info()
        rev = latest.token(st)
        if rev != current or latest.key != target.key:
            return dict(conflict=rev)
        if exclude is not None and not missing_directory(exclude):
            with locate(exclude) as source:
                a, b = source.info(), latest.info()
                if source.key == latest.key or a and b and inode(a) == inode(b):
                    raise ValueError('Refusing to export to an alias of the visited SSH file; use save-buffer')
        if permit and receipt(path, latest, st, permit['digest']) != permit:
            return dict(conflict=latest.token(latest.info()))

def replace(path, expected, backup, auto=False, permit=None, exclude=None):
    require_access_metadata()
    if permit is not None and permit['permissionProof'] is not True:
        raise ValueError('Cannot verify SSH file ACLs or security attributes: write requires an SSH permission receipt')
    with locate(path, not auto) as target:
        before = target.info()
        if before is not None and not stat.S_ISREG(before.st_mode):
            raise ValueError('Cannot replace a non-regular file: ' + repr(path))
        current = target.token(before)
        if current != expected:
            return dict(conflict=current)
        if permit:
            if receipt(path, target, before, permit['digest']) != permit:
                raise ValueError('SSH file path or permissions changed before writing')
            if before and (before.st_nlink != 1 or permit['readOnly'] and before.st_uid != os.geteuid()):
                raise ValueError('Cannot safely replace a linked or protected SSH file')
        with staging(target) as staged, staging_file(staged, 'data') as payload, ExitStack() as opened:
            upload(payload)
            payload.flush()
            # Cooperating saves serialize from validation through commit, never during upload.
            check_write_channel()
            lock_write(target.fd)
            latest = version(path, not auto)
            if latest != current:
                return dict(conflict=latest)
            original = None
            if before is not None and not auto:
                # Keep the approved inode open across publication so we can detect a
                # swap which left it linked, even if our payload did reach the name.
                original = opened.enter_context(target.regular())
                if target.token(os.fstat(original.fileno())) != current:
                    return dict(conflict=version(path))
                if permit and file_hash(original) != permit['digest']:
                    raise ValueError('SSH file contents changed before writing')
                preserve_access(original.fileno(), payload.fileno(), before)
                if backup:
                    with staging_file(staged, 'backup') as saved:
                        shutil.copyfileobj(original, saved, 65536)
                        saved.flush()
                        os.fsync(saved.fileno())
            elif not auto:
                mask = os.umask(0o077)
                os.umask(mask)
                os.fchmod(payload.fileno(), 0o666 & ~mask)
            os.fsync(payload.fileno())
            digest = file_hash(payload) if permit else None
            conflict = recheck_write(path, target, current, auto, permit, exclude)
            if conflict is not None:
                return conflict
            authorize_write()
            # Other writers do not honor flock. Recheck after the authorization round trip.
            conflict = recheck_write(path, target, current, auto, permit, exclude)
            if conflict is not None:
                return conflict
            if before is None:
                try:
                    os.link('data', target.name, src_dir_fd=staged, dst_dir_fd=target.fd, follow_symlinks=False)
                except FileExistsError:
                    return dict(conflict=version(path, not auto))
                os.unlink('data', dir_fd=staged)
            else:
                if backup and not auto:
                    publish_backup(staged, target)
                    conflict = recheck_write(path, target, current, auto, permit, exclude)
                    if conflict is not None:
                        return conflict
                os.replace('data', target.name, src_dir_fd=staged, dst_dir_fd=target.fd)
            os.fsync(target.fd)
            if permit and original is not None and os.fstat(original.fileno()).st_nlink != 0:
                raise ValueError('SSH publication may have replaced a different file: the approved file is still linked')
            after = os.fstat(payload.fileno())
            if permit:
                return dict(receipt=receipt(path, target, after, digest))
            return dict(token=target.token(after))

def exclusive_rename():
    # POSIX rename() is not no-clobber. Fail closed when the remote kernel has no such primitive.
    libc = ctypes.CDLL(None, use_errno=True)
    rename = getattr(libc, 'renameat2', None)
    if rename is None:
        raise ValueError('Atomic no-clobber rename is unavailable on this SSH host')
    return rename

def no_replace(src, dst, check=None):
    rename = exclusive_rename()
    source, destination = os.fsencode(src.name), os.fsencode(dst.name)
    if check is not None:
        check()
    if rename(src.fd, source, dst.fd, destination, 1):
        err = ctypes.get_errno()
        if err == errno.EXDEV: raise ValueError('Cannot rename to another file system; copy it, then delete it')
        raise OSError(err, os.strerror(err), dst.name)

def move_entry(path, dst, src, target, listed):
    original = src.info()
    if original is None:
        raise FileNotFoundError(path)
    expected = src.token(original)
    changed = 'Listed directory changed; refresh Dired before renaming'

    @contextmanager
    def live_entries():
        with locate(dst, False) as to, locate(path, False) as frm:
            yield frm, to

    def check():
        # No-replace compares the destination, not the source. Keep all other
        # work out of the gap between the last check and renameat2.
        with live_entries() as (frm, to):
            if frm.key != src.key or to.key != target.key:
                raise ValueError(changed)
            if listed:
                check_entry(frm, listed)
            if frm.token(frm.info()) != expected:
                raise ValueError(changed)

    no_replace(src, target, check)
    try:
        os.fsync(target.fd)
        if src.key[:2] != target.key[:2]:
            os.fsync(src.fd)
        with live_entries() as (frm, to):
            moved = to.info()
            if (frm.key != src.key or to.key != target.key or frm.info() is not None or
                    moved is None or inode(moved) != inode(original)):
                raise ValueError('SSH rename binding changed during publication')
    except (OSError, ValueError) as e:
        # A completed rename cannot be rolled back safely. Report it as unconfirmed.
        return dict(uncertain=str(e))
    return dst

def copy_private(src, dst, expected=None):
    # Build under a private directory; publish only when all bytes and access checks are done.
    st = src.info()
    if st is None:
        raise FileNotFoundError(src.name)
    if stat.S_ISLNK(st.st_mode):
        link = os.readlink(src.name, dir_fd=src.fd)
        if expected and listed_stamp(src.info()) != expected['entryRevision']: raise ValueError('Listed link changed')
        os.symlink(link, dst.name, dir_fd=dst.fd)
    elif stat.S_ISDIR(st.st_mode):
        os.mkdir(dst.name, 0o700, dir_fd=dst.fd)
        source = os.open(src.name, DIR | os.O_NOFOLLOW, dir_fd=src.fd)
        try:
            if expected and listed_stamp(os.fstat(source)) != expected['entryRevision']:
                raise ValueError('Listed directory changed')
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
            if expected and listed_stamp(os.fstat(original.fileno())) != expected['entryRevision']:
                raise ValueError('Listed directory changed')
            shutil.copyfileobj(original, payload, 65536)
            payload.flush()
            preserve_access(original.fileno(), payload.fileno(), os.fstat(original.fileno()))
            os.fsync(payload.fileno())

def binary_magic(data):
    # Keep in sync with src/file-codec.ts; both use test/fixtures/file-codec.json.
    if data.startswith((b'\x89PNG', b'\xff\xd8\xff', b'\x7fELF', b'MZ\x90\0',
                        b'\xfe\xed\xfa\xce', b'\xfe\xed\xfa\xcf', b'\xcf\xfa\xed\xfe',
                        b'PK\x03\x04', b'\x1f\x8b\x08')):
        return True
    if (data.startswith((b'GIF87a', b'GIF89a')) and len(data) >= 14
            and any(data[6:8]) and any(data[8:10])):
        block = 13 + (6 << (data[10] & 7) if data[10] & 0x80 else 0)
        if block < len(data):
            if block > 13 and data[block] == 0x3b and block == len(data) - 1:
                return True
            if data[block] == 0x21 and block + 1 < len(data) and data[block + 1] in (0x01, 0xf9, 0xfe, 0xff):
                return True
            if data[block] == 0x2c and block + 10 < len(data):
                packed = data[block + 9]
                lzw = block + 10 + (6 << (packed & 7) if packed & 0x80 else 0)
                if lzw < len(data) and 2 <= data[lzw] <= 8:
                    return True
    if not data.startswith(b'%PDF-') or not re.match(rb'%PDF-[0-9]\.[0-9][\r\n]', data):
        return False
    return bool(re.search(rb'[\r\n][ \t]*[0-9]+[ \t]+[0-9]+[ \t]+obj\b', data[:1024])
                or re.search(rb'[\r\n]startxref[\r\n]+[0-9]+[\r\n]+%%EOF[ \t\r\n\f]*$', data[-1024:]))

def search_text(data):
    # Mirror automatic disk decoding (not an explicit buffer coding override).
    if binary_magic(data):
        return None
    if data.startswith(b'\xff\xfe'):
        coding, bom = 'utf-16-le', 2
    elif data.startswith(b'\xfe\xff'):
        coding, bom = 'utf-16-be', 2
    else:
        if b'\0' in data:
            return None
        coding, bom = 'utf-8', 3 if data.startswith(b'\xef\xbb\xbf') else 0
    try:
        text = codecs.decode(memoryview(data)[bom:], coding)
    except UnicodeDecodeError:
        if bom == 2 and b'\0' in data:
            return None
        text = data.decode('latin-1')
    if '\0' in text:
        return None
    if '\r\n' in text and not re.search(r'(?<!\r)\n', text):
        text = text.replace('\r\n', '\n')
    return text

@contextmanager
def project_child(root_fd, relative):
    parts = relative.split('/')
    if len(parts) > PROJECT_DEPTH + 1 or any(p in ('', '.', '..') for p in parts):
        raise ValueError('Invalid project match path')
    fd = root_fd
    try:
        for part in parts[:-1]:
            child = os.open(part, DIR | os.O_NOFOLLOW, dir_fd=fd)
            if fd != root_fd:
                os.close(fd)
            fd = child
        yield Entry(fd, parts[-1])
    finally:
        if fd != root_fd:
            os.close(fd)

def project_key(fd):
    return '%d:%d' % inode(os.fstat(fd))

@contextmanager
def locate_match(path, root, key):
    prefix = root.rstrip('/') + '/'
    fd = os.open(root, DIR)
    try:
        if not path.startswith(prefix) or project_key(fd) != key:
            raise ValueError('Project match is stale; run project search again')
        with project_child(fd, path[len(prefix):]) as entry:
            yield entry
    finally:
        os.close(fd)

def still_listed(location, revision):
    with location as entry:
        return entry.token(entry.info()) == revision

def grep_file(entry, relative, rx, revision, root, location, edit_path=None):
    with entry.regular(buffering=0) as f:
        before = os.fstat(f.fileno())
        size = before.st_size
        if size > GREP_FILE_BYTES or entry.token(before) != revision or not still_listed(location, revision):
            return
        data = f.read(size + 1)
        if data is None or len(data) != size:  # Skip unstable lengths rather than searching partial content.
            return
        if revision != entry.token(os.fstat(f.fileno())):
            return
    text = search_text(data)
    if text is None:
        return
    proof = None
    if not edit_path:
        data = None
    start, line = 0, 1
    while start < len(text):
        end = text.find('\n', start)
        if end < 0:
            end = len(text)
        excerpt = text[start:end]
        m = rx.search(excerpt)
        if m:
            col = m.start() if excerpt.isascii() else len(excerpt[:m.start()].encode('utf-16-le')) // 2
            hit = dict(name=relative, line=line, col=col, text=excerpt[:200], revision=revision, root=root)
            if edit_path and len(excerpt) <= 200:
                if data is not None:
                    try:
                        proof = dict(route=path_proof(edit_path, entry, has_access_metadata())[0],
                                     digest=hashlib.sha256(data).hexdigest())
                    except (OSError, ValueError):
                        pass  # Keep the navigation row without issuing editing authority.
                    data = None
                if proof is not None:
                    hit['edit'] = proof
            yield hit
        start, line = end + 1, line + 1

@contextmanager
def ignore_rules(path):
    """Ask Git its real ignore rules, including negation, nested and local excludes.

    On hosts without Git, or outside a worktree, enumerate without Git exclusions.
    Exchange one bounded record at a time; no directory-sized path list or child output.
    """
    try:
        git = subprocess.Popen(
            ('git', '-c', 'core.fsmonitor=false', 'check-ignore', '-vnz', '--stdin'), cwd=path,
            env=dict(os.environ, GIT_FLUSH='1'),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, bufsize=0,
        )
    except OSError:
        yield lambda _name: False
        return

    available = True

    def ignored(name):
        nonlocal available
        if not available:
            return False
        # A leading ./ keeps a filename beginning with ':' from being pathspec magic.
        raw = os.fsencode('./' + name)
        try:
            git.stdin.write(raw + b'\0')
            git.stdin.flush()
            record = bytearray()
            while record.count(0) < 4 and len(record) < SEARCH_FRAME:
                data = os.read(git.stdout.fileno(), min(4096, SEARCH_FRAME - len(record)))
                if not data:
                    break
                record.extend(data)
            fields = record.split(b'\0')
            if len(fields) == 5 and not fields[4] and fields[3] == raw:
                return bool(fields[2]) and not fields[2].startswith(b'!')
        except OSError:
            pass
        available = False
        return False

    try:
        yield ignored
    finally:
        try:
            git.kill()
        finally:
            git.wait()
            git.stdin.close()
            git.stdout.close()

def project_entries(path, status):
    real = os.path.realpath(path)
    if real == os.path.dirname(real) or real == os.path.realpath(os.path.expanduser('~')):
        return
    dirs_left, entries_left, exhausted = PROJECT_DIRS - 1, PROJECT_WORK, False

    def walk(fd, relative, depth, ignored):
        nonlocal dirs_left, entries_left, exhausted
        with os.scandir(fd) as listing:
            for entry in listing:
                if not entries_left:
                    status['truncated'] = True
                    exhausted = True
                    return
                entries_left -= 1
                name = entry.name
                if name.startswith('.'):
                    continue
                rel = os.path.join(relative, name)
                directory = False
                try:
                    directory = entry.is_dir(follow_symlinks=False)
                    if directory:
                        if name in PROJECT_SKIP or ignored(rel + '/'):
                            continue
                        if not dirs_left or depth >= PROJECT_DEPTH:
                            status['truncated'] = True
                            continue
                        dirs_left -= 1
                        child = os.open(name, DIR | os.O_NOFOLLOW, dir_fd=fd)
                        try:
                            if os.fstat(child).st_ino == entry.inode():
                                yield from walk(child, rel, depth + 1, ignored)
                        finally:
                            os.close(child)
                        if exhausted:
                            return
                    elif entry.is_file(follow_symlinks=False) and not ignored(rel):
                        yield root_fd, fd, entry, rel
                except OSError:
                    if directory:
                        status['skippedDirs'] += 1

    root_fd = os.open(path, DIR)
    try:
        with ignore_rules(path) as ignored:
            yield from walk(root_fd, '', 0, ignored)
    finally:
        os.close(root_fd)

class SearchFrames:
    def __init__(self, limit):
        self.limit = limit
        self.status = dict(truncated=False, skippedNames=0, skippedDirs=0)
        self.prefix = json.dumps([request_id, op])[:-1] + ',['
        self.batch = []
        self.size = len(self.prefix) + 3  # closing brackets and newline
        self.wire = 0
        self.count = 0
        self.sent_at = None

    def flush(self):
        if self.batch:
            sys.stdout.write(self.prefix + ','.join(self.batch) + ']]\n')
            sys.stdout.flush()
            self.wire += self.size
            self.batch.clear()
            self.size = len(self.prefix) + 3
            self.sent_at = time.monotonic()

    def add(self, value):
        if self.count == self.limit:
            self.status['truncated'] = True
            return False
        encoded = json.dumps(value, separators=(',', ':'))
        if len(encoded) + len(self.prefix) + 3 > SEARCH_FRAME:
            self.status['truncated'] = True
            return True
        if self.size + len(encoded) + 1 > SEARCH_FRAME:
            self.flush()
        cost = len(encoded) + bool(self.batch)
        if self.wire + self.size + cost > SEARCH_WIRE:
            self.status['truncated'] = True
            return False
        self.batch.append(encoded)
        self.size += cost
        self.count += 1
        if (len(self.batch) == SEARCH_BATCH or self.sent_at is None
                or time.monotonic() - self.sent_at >= 0.02):
            self.flush()
        return True

    def finish(self):
        self.flush()
        reply(self.status)

def directory_page():
    fd = os.open(path, DIR)
    try:
        identity = directory_identity(fd)
        frames = SearchFrames(DIRECTORY_LIMIT)
        if op == 'list-index':
            if args: check_listed(path, args[0], os.fstat(fd))
            # POSIX readdir is unordered. Inventory only sort keys, not full metadata.
            with os.scandir(fd) as listing:
                for n, ent in enumerate(listing):
                    if n == DIRECTORY_LIMIT:
                        frames.status['truncated'] = True
                        break
                    try:
                        kind = 'link' if ent.is_symlink() else 'dir' if ent.is_dir() else 'file' if ent.is_file() else 'other'
                        if not frames.add([ent.name, kind, kind == 'dir' or kind == 'link' and ent.is_dir()]):
                            break
                    except FileNotFoundError:
                        pass
        else:
            expected, names = args
            if expected is not None and expected != identity:
                raise ValueError('Listed directory changed; refresh Dired')
            if not isinstance(names, list) or not 1 <= len(names) <= SEARCH_BATCH:
                raise ValueError('Invalid directory page size')
            for name in names:
                if not isinstance(name, str) or not name or name in ('.', '..') or '/' in name or '\0' in name:
                    raise ValueError('Invalid directory component')
                frames.add(listed_entry(name, fd))
        if directory_identity(fd) != identity:
            raise ValueError('Listed directory changed; refresh Dired')
        frames.status.update(dir=path.rstrip('/') or '/', identity=identity)
        frames.finish()
    finally:
        os.close(fd)

def grep(path, pattern, status, edit_root=None):
    try:
        rx = re.compile(pattern, re.I if pattern == pattern.lower() else 0)
    except re.error:
        rx = re.compile(re.escape(pattern), re.I if pattern == pattern.lower() else 0)
    key = None
    with closing(project_entries(path, status)) as entries:
        for root_fd, fd, ent, rel in entries:
            try:
                if key is None:
                    key = project_key(root_fd)
                st = ent.stat(follow_symlinks=False)
                if ent.inode() == st.st_ino and stat.S_ISREG(st.st_mode):
                    target = Entry(fd, ent.name)
                    yield from grep_file(target, rel, rx, target.token(st), key, project_child(root_fd, rel),
                                         os.path.join(edit_root, rel) if edit_root else None)
            except (OSError, ValueError):
                continue

def write_search(path, pattern=None, editable=False):
    frames = SearchFrames(PROJECT_LIMIT)
    if pattern is None:
        with closing(project_entries(path, frames.status)) as entries:
            for _, _, _, rel in entries:
                if not frames.add(os.path.join(path, rel)):
                    break
    else:
        # Pin the aliased directory itself; emit only names relative to that directory.
        os.chdir(path)
        with closing(grep('.', pattern, frames.status, path if editable else None)) as rows:
            for hit in rows:
                if not frames.add(hit):
                    break
    frames.finish()

def supervise_search(fn, seconds=30):
    # The client intentionally leaves stdin open. EOF means that its channel went away.
    # The supervisor can kill a child stuck in regex evaluation or filesystem traversal.
    pid = os.fork()
    if pid == 0:
        os.setpgid(0, 0)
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
        try:
            os.setpgid(pid, pid)
        except ProcessLookupError:
            pass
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
                os.killpg(pid, signal.SIGKILL)
            except ProcessLookupError:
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
        if not args and missing_directory(path):
            reply(dict(receipt=probe_missing(path), size=0))
            return
        match = len(args) == 3
        edit = edit_match(args)
        listed = not edit and len(args) == 1 and isinstance(args[0], dict)
        limit = args[0] if args and not match and not listed and not edit else None
        if limit is not None and (len(args) != 1 or type(limit) is not int or not 0 < limit <= 16 * 1024 * 1024):
            raise ValueError('Invalid layout read limit')
        def location():
            return file_location(path, args, edit)
        with location() as target:
            try:
                f = target.regular()
            except FileNotFoundError:
                if match or listed or edit:
                    raise ValueError('File changed before visit')
                reply(dict(receipt=receipt(path, target, None, None), size=0))
                return
            with f:
                st = os.fstat(f.fileno())
                if limit is not None and st.st_size > limit:
                    raise ValueError('Remote file exceeds the layout read limit')
                if st.st_size > GREP_FILE_BYTES:
                    raise ValueError('Remote file exceeds the 64 MiB read limit')
                before = target.token(st)
                if (match or edit) and (before != (edit['token'] if edit else args[2]) or not still_listed(location(), before)):
                    raise ValueError('Project match is stale; run project search again')
                if listed:
                    check_listed(path, args[0], st)
                rev = receipt(path, target, st, file_hash(f))
                if edit:
                    check_match_receipt(edit, rev)
                reply(dict(receipt=rev, size=st.st_size))
                sent = hashlib.sha256()
                remaining = st.st_size
                while remaining:
                    chunk = f.read(min(remaining, 65536))
                    if not chunk:
                        raise ValueError('Remote file changed while being read; try again')
                    sent.update(chunk)
                    sys.stdout.buffer.write(chunk)
                    remaining -= len(chunk)
                if f.read(1) or sent.hexdigest() != rev['digest']:
                    raise ValueError('Remote file changed while being read; try again')
                if target.token(os.fstat(f.fileno())) != before or not still_listed(location(), before):
                    raise ValueError('Remote file changed while being read; try again')
                if listed: check_listed(path, args[0], os.fstat(f.fileno()))
                if rev != receipt(path, target, os.fstat(f.fileno()), rev['digest']):
                    raise ValueError('SSH file path changed while reading')
    elif op == 'file-receipt':
        reply(probe(path, args))
    elif op == 'new-file':
        reply(new_file(path, *args))
    elif op == 'preview':
        data, capped = preview(path)
        reply(dict(size=len(data) if data is not None else 0, capped=capped, found=data is not None))
        if data is not None:
            sys.stdout.buffer.write(data)
    elif op == 'stat':
        try:
            with locate(path) as target:
                st = target.info()
                reply(dict(token=target.token(st), dir=st is not None and stat.S_ISDIR(st.st_mode)))
        except FileNotFoundError:
            reply(dict(token=None, dir=False))
    elif op in ('list-index', 'list-rows'):
        supervise_search(directory_page)
    elif op == 'list':
        fd = os.open(path, DIR)
        try:
            if args: check_listed(path, args[0], os.fstat(fd))
            rows = []
            truncated = False
            with os.scandir(fd) as listing:
                for n, e in enumerate(listing):
                    if n == DIRECTORY_LIMIT:
                        truncated = True
                        break
                    try:
                        rows.append(listed_entry(e.name, fd))
                    except FileNotFoundError:
                        pass
            reply(dict(dir=path.rstrip('/') or '/', entries=rows, identity=directory_identity(fd), truncated=truncated))
        finally:
            os.close(fd)
    elif op == 'write':
        if (len(args) not in (3, 4) or not isinstance(args[2], dict) or
                set(args[2]) != {'token', 'route', 'way', 'identity', 'digest', 'links', 'readOnly', 'permissionProof'} or
                args[0] != args[2]['token']):
            raise ValueError('Missing or inconsistent SSH write receipt')
        exclude = args[3] if len(args) == 4 else None
        if exclude is not None and not isinstance(exclude, str):
            raise ValueError('Invalid SSH write authority')
        reply(replace(path, args[0], args[1], permit=args[2], exclude=exclude))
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
    elif op == 'remove-at':
        expected, name, recursive = args[:3]
        if not name or name in ('.', '..') or os.path.basename(name) != name:
            raise ValueError('Expected one directory entry name')
        changed = 'Listed directory changed; refresh Dired before deleting'
        try:
            fd = os.open(path, DIR | os.O_NOFOLLOW)
        except OSError as e:
            if e.errno in (errno.ENOENT, errno.ENOTDIR, errno.ELOOP):
                raise ValueError(changed) from e
            raise
        try:
            if directory_identity(fd) != expected:
                raise ValueError(changed)
            if len(args) > 3: check_entry(Entry(fd, name), args[3])
            deleted = remove_at(fd, name, recursive)
            reply(dict(deleted=deleted, identity=directory_identity(fd) if deleted else expected))
        finally:
            os.close(fd)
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
    elif op == 'preflight':
        action, dst, listed = args
        if action not in ('delete', 'rename', 'copy'):
            raise ValueError('Unknown batch operation')
        with locate(path, False) as src:
            check_entry(src, listed)
            st = src.info()
            write_dir = os.W_OK | os.X_OK
            if action != 'copy':
                directory = os.fstat(src.fd)
                if (not os.access('.', write_dir, dir_fd=src.fd) or
                    directory.st_mode & stat.S_ISVTX and os.geteuid() not in (0, directory.st_uid, st.st_uid)):
                    raise PermissionError(os.path.dirname(path))
            if action != 'delete':
                exclusive_rename()  # copies also require an exclusive publication
                with locate(dst, False) as target:
                    if target.info() is not None: raise ValueError(dst + ': destination exists')
                    if not os.access('.', write_dir, dir_fd=target.fd): raise PermissionError(os.path.dirname(dst))
                    if action == 'rename' and st.st_dev != os.fstat(target.fd).st_dev:
                        raise ValueError('Cannot rename to another file system; copy it (C), then delete it here (D)')
                    if stat.S_ISDIR(st.st_mode) and os.path.commonpath((os.path.realpath(dst), os.path.realpath(path))) == os.path.realpath(path):
                        raise ValueError('Cannot transfer a directory into itself')
                    if action == 'copy' and not stat.S_ISLNK(st.st_mode):
                        if not (stat.S_ISDIR(st.st_mode) or stat.S_ISREG(st.st_mode)): raise ValueError('Not a regular file')
                        if not os.access(src.name, os.R_OK | (os.X_OK if stat.S_ISDIR(st.st_mode) else 0), dir_fd=src.fd):
                            raise PermissionError(path)
        reply(True)
    elif op in ('rename', 'copy'):
        dst = args[0]
        if not (len(args) > 2 and args[2]) and os.path.isdir(dst):
            dst = os.path.join(dst, os.path.basename(path))
        with locate(path, False) as src, locate(dst, False) as target:
            listed = args[1] if len(args) > 1 else None
            if op == 'rename':
                reply(move_entry(path, dst, src, target, listed))
                return
            if listed: check_entry(src, listed)
            if os.path.isdir(path) and os.path.commonpath((os.path.realpath(dst), os.path.realpath(path))) == os.path.realpath(path):
                raise ValueError('Cannot copy a directory into itself')
            with staging(target) as work:
                staged = Entry(work, 'data')
                copy_private(src, staged, listed)
                no_replace(staged, target)
            os.fsync(target.fd)
        reply(dst)
    elif op == 'grep':
        supervise_search(lambda: write_search(path, args[0], len(args) == 2 and args[1] is True))
    elif op == 'project-files':
        supervise_search(lambda: write_search(path))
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
