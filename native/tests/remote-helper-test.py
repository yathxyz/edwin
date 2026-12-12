"""Fault-injection regressions for the Python sent over SSH, on a local temporary filesystem."""
from contextlib import nullcontext, redirect_stdout
import errno
import fcntl
import io
import json
import os
from pathlib import Path
import re
import select
import stat
import struct
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch

source = (Path(__file__).parent.parent / 'js' / 'remote-helper.ts').read_text().split('String.raw`', 1)[1].rsplit('`', 1)[0]
codec_cases = json.loads((Path(__file__).resolve().parents[2] / 'test/fixtures/file-codec.json').read_text(encoding='utf-8'))


class RemoteHelper(unittest.TestCase):
    def setUp(self):
        connection = patch.dict(os.environ, SSH_CONNECTION='127.0.0.1 49152 127.0.0.1 22')
        connection.start()
        self.addCleanup(connection.stop)
        self.directory = tempfile.TemporaryDirectory()
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.helper = dict(__name__='fixture')
        exec(compile(source, 'remote-helper', 'exec'), self.helper)
        self.helper['upload'] = lambda f: f.write(b'new')
        self.helper['check_write_channel'] = lambda timeout=0: None
        self.helper['authorize_write'] = lambda: None
        self.path = self.root / 'data'

    def version(self):
        return self.helper['version'](str(self.path))

    def save(self, expected=None, backup=False, path=None):
        return self.helper['replace'](str(self.path if path is None else path), expected, backup)

    def write_process(self, wait_seconds=4):
        code = "__name__ = 'test'\n" + source + f"\nWRITE_WAIT_SECONDS = {wait_seconds}\nmain_args()\nmain()\n"
        permit = self.helper['probe'](str(self.path), [])
        args = json.dumps(['test', 'write', str(self.path), permit['token'], True, permit])
        return subprocess.Popen([sys.executable, '-c', code, args, '3'],
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)

    def project_inventory(self, path):
        self.helper.update(request_id='test', op='project-files')
        output = io.StringIO()
        with redirect_stdout(output):
            self.helper['write_search'](str(path))
        lines = output.getvalue().splitlines(keepends=True)
        self.assertTrue(all(len(line) <= self.helper['SEARCH_FRAME'] for line in lines))
        frames = [json.loads(line) for line in lines]
        self.assertTrue(all(frame[:2] == ['test', 'project-files'] for frame in frames))
        status = frames.pop()[2]
        self.assertTrue(all(0 < len(frame[2]) <= self.helper['SEARCH_BATCH'] for frame in frames))
        return [name for frame in frames for name in frame[2]], status

    def test_directory_scan_counts_raw_entries_not_just_successful_stats(self):
        # A disappearing entry still consumes enumeration work.
        observed = []
        def listing(_fd):
            def entries():
                for n in range(10003):
                    observed.append(n)
                    yield SimpleNamespace(name=str(n))
            return nullcontext(entries())
        self.helper.update(request_id='test', op='list', path=str(self.root), args=[],
                           listed_entry=lambda *_: (_ for _ in ()).throw(FileNotFoundError()))
        output = io.StringIO()
        with patch.object(os, 'scandir', listing), redirect_stdout(output):
            self.helper['main']()
        self.assertTrue(json.loads(output.getvalue())[2]['truncated'])
        self.assertEqual(len(observed), 10001)

    def test_directory_stream_only_stats_the_requested_page(self):
        for name in ('alpha', 'beta', 'gamma'):
            (self.root / name).write_bytes(b'abc')
        self.helper.update(request_id='test', path=str(self.root), supervise_search=lambda fn: fn())
        def request(op, args):
            output = io.StringIO()
            self.helper.update(op=op, args=args)
            with redirect_stdout(output):
                self.helper['main']()
            frames = [json.loads(line) for line in output.getvalue().splitlines()]
            self.assertTrue(all(f[:2] == ['test', op] for f in frames))
            return [r for f in frames[:-1] for r in f[2]], frames[-1][2]
        with patch.dict(self.helper, listed_entry=lambda *_: self.fail('materialized metadata past the page')):
            keys, status = request('list-index', [])
        self.assertEqual(sorted(k[0] for k in keys), ['alpha', 'beta', 'gamma'])
        with patch.object(os, 'scandir', side_effect=AssertionError('re-enumerated directory to read one row')):
            rows, final = request('list-rows', [status['identity'], ['beta']])
        self.assertEqual([(r['name'], r['size']) for r in rows], [('beta', 3)])
        self.assertEqual(status['identity'], final['identity'])
        (self.root / 'new').touch()
        with self.assertRaisesRegex(ValueError, 'directory changed'):
            request('list-rows', [status['identity'], ['beta']])

    def test_listed_read_refuses_other_referent_before_header(self):
        self.path.write_bytes(b'fixture')
        st = self.path.stat()
        parent = self.root.stat()
        guard = dict(parentIdentity=f'{parent.st_dev}:{parent.st_ino}:{parent.st_ctime_ns}',
                     entryRevision=f'{st.st_dev}:{st.st_ino}:{st.st_ctime_ns}', referent='other-object')
        self.helper.update(request_id='test', op='read', path=str(self.path), args=[guard])
        output = io.StringIO()
        with redirect_stdout(output), self.assertRaisesRegex(ValueError, 'Listed directory changed'):
            self.helper['main']()
        self.assertEqual(output.getvalue(), '')

    def test_staged_upload_waits_for_commit_and_rejects_extra_bytes(self):
        backup = self.root / 'data~'
        for marker in (b'', b'!extra', b'!'):
            with self.subTest(marker=marker), self.write_process() as proc:
                proc.stdin.write(b'new')
                proc.stdin.flush()
                self.assertTrue(select.select([proc.stdout], [], [], 4)[0])
                self.assertEqual(json.loads(proc.stdout.readline()), ['test', 'write', {'ready': True}])
                self.assertFalse(backup.exists())
                self.assertFalse(self.path.exists())
                proc.stdin.write(marker)
                proc.stdin.close()
                result = proc.wait(timeout=4)
                if marker == b'!':
                    self.assertEqual(result, 0, proc.stderr.read())
                    self.assertEqual(json.loads(proc.stdout.readline()), ['test', 'write', {'receipt': self.helper['probe'](str(self.path), [])}])
                    self.assertEqual(self.path.read_bytes(), b'new')
                else:
                    self.assertNotEqual(result, 0)
                    self.assertIn(b'closed before commit' if not marker else b'Unexpected data', proc.stderr.read())
                    self.assertFalse(self.path.exists())
                self.assertEqual(list(self.root.glob('.edwin-*')), [])

    def test_awaiting_commit_does_not_allow_a_racing_writer_to_be_overwritten(self):
        self.path.write_bytes(b'old')
        with self.write_process() as proc:
            proc.stdin.write(b'new')
            proc.stdin.flush()
            self.assertTrue(select.select([proc.stdout], [], [], 4)[0])
            self.assertEqual(json.loads(proc.stdout.readline())[2], {'ready': True})
            self.path.write_bytes(b'other writer')
            proc.stdin.write(b'!')
            proc.stdin.close()
            self.assertEqual(proc.wait(timeout=4), 0, proc.stderr.read())
            self.assertEqual(json.loads(proc.stdout.readline())[2], {'conflict': self.version()})
        self.assertEqual(self.path.read_bytes(), b'other writer')
        self.assertEqual(list(self.root.iterdir()), [self.path])

    def test_held_lock_times_out_without_authorizing_publication(self):
        self.path.write_bytes(b'old')
        lock = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY)
        try:
            fcntl.flock(lock, fcntl.LOCK_EX)
            with self.write_process(0.1) as proc:
                proc.stdin.write(b'new')
                proc.stdin.flush()
                self.assertNotEqual(proc.wait(timeout=4), 0)
                self.assertEqual(proc.stdout.read(), b'')
                self.assertIn(b'SSH write lock timed out', proc.stderr.read())
        finally:
            os.close(lock)
        self.assertEqual(self.path.read_bytes(), b'old')
        self.assertEqual(list(self.root.iterdir()), [self.path])

    def test_1_missing_component_is_not_normalized_away(self):
        self.path.write_bytes(b'old')
        with self.assertRaises(NotADirectoryError):
            self.save(path=str(self.path) + '/')
        with self.assertRaises(FileNotFoundError):
            self.save(path=self.root / 'missing' / '..' / 'data')
        self.assertEqual(self.path.read_bytes(), b'old')
        self.assertEqual(list(self.root.iterdir()), [self.path])

    def test_2_renamed_staging_directory_cannot_redirect_publication(self):
        self.path.write_bytes(b'old')
        decoy = self.root / 'decoy'
        decoy.mkdir()
        (decoy / 'data').symlink_to(self.path)

        def upload(f):
            stage, = self.root.glob('.edwin-*')
            self.assertEqual(stat.S_IMODE(stage.stat().st_mode) & 0o777, 0o700)
            stage.rename(self.root / 'moved-stage')
            stage.symlink_to(decoy, target_is_directory=True)
            f.write(b'new')

        self.helper['upload'] = upload
        self.save(self.version())
        self.assertFalse(self.path.is_symlink())
        self.assertEqual(self.path.read_bytes(), b'new')
        self.assertTrue((decoy / 'data').is_symlink())
        self.assertEqual(list((self.root / 'moved-stage').iterdir()), [])

    def test_3_new_file_and_dired_rename_never_clobber(self):
        real_link = os.link

        def racing_link(*args, **kwargs):
            self.path.write_bytes(b'other writer')
            return real_link(*args, **kwargs)

        with patch.object(os, 'link', racing_link):
            self.assertIn('conflict', self.save())
        self.assertEqual(self.path.read_bytes(), b'other writer')
        other = self.root / 'directory'
        other.mkdir()
        locate = self.helper['locate']
        with locate(str(other), False) as src, locate(str(self.root / 'landing'), False) as dst:
            (self.root / 'landing').mkdir()
            with self.assertRaises(FileExistsError):
                self.helper['no_replace'](src, dst)
        self.assertTrue(other.is_dir())

    def test_listed_rename_rechecks_source_before_calling_renameat(self):
        self.path.write_bytes(b'approved')
        dst = self.root / 'landing'
        race = self.root / 'retired'
        listed = self.listed()
        rename = self.helper['exclusive_rename']()

        def resolver():
            self.path.rename(race)
            self.path.write_bytes(b'unapproved')
            return rename

        self.helper.update(op='rename', path=str(self.path), args=[str(dst), listed, True],
                           exclusive_rename=resolver, reply=lambda _: None)
        with self.assertRaisesRegex(ValueError, 'directory changed'):
            self.helper['main']()
        self.assertFalse(dst.exists())
        self.assertEqual(self.path.read_bytes(), b'unapproved')
        self.assertEqual(race.read_bytes(), b'approved')

    def test_listed_rename_that_moves_the_wrong_inode_is_not_acknowledged(self):
        self.path.write_bytes(b'approved')
        dst = self.root / 'landing'
        race = self.root / 'retired'
        listed = self.listed()
        rename = self.helper['exclusive_rename']()
        replies = []

        def raced_rename(*args):
            self.path.rename(race)
            self.path.write_bytes(b'unapproved')
            return rename(*args)

        self.helper.update(op='rename', path=str(self.path), args=[str(dst), listed, True],
                           exclusive_rename=lambda: raced_rename, reply=replies.append)
        self.helper['main']()
        self.assertEqual(len(replies), 1)
        self.assertIsInstance(replies[0], dict)
        self.assertIn('binding changed', replies[0]['uncertain'])
        self.assertEqual(race.read_bytes(), b'approved')

    def listed(self):
        stamp = self.helper['listed_stamp']
        return dict(parentIdentity=stamp(self.root.stat()), entryRevision=stamp(self.path.lstat()))

    def test_3_existing_version_rechecked_after_upload(self):
        self.path.write_bytes(b'old')
        token = self.version()

        def change(f):
            self.path.write_bytes(b'concurrent edit')
            f.write(b'new')

        self.helper['upload'] = change
        self.assertEqual(self.save(token), dict(conflict=self.version()))
        self.assertEqual(self.path.read_bytes(), b'concurrent edit')

    def test_4_refuses_to_drop_acl_and_publishes_no_bytes(self):
        self.path.write_bytes(b'old')
        acl = struct.pack('<I', 2) + b''.join(struct.pack('<HHI', *e) for e in (
            (1, 6, 0xffffffff), (2, 4, os.geteuid() + 1), (4, 0, 0xffffffff),
            (16, 4, 0xffffffff), (32, 0, 0xffffffff)))
        try:
            os.setxattr(self.path, 'system.posix_acl_access', acl)
        except OSError as e:
            if e.errno != errno.EOPNOTSUPP:
                raise
            self.skipTest('test filesystem does not support POSIX ACLs')
        with self.assertRaisesRegex(ValueError, 'Cannot preserve SSH file ACLs'):
            self.save(self.version(), True)
        self.assertEqual(self.path.read_bytes(), b'old')
        self.assertEqual(os.getxattr(self.path, 'system.posix_acl_access'), acl)
        self.assertEqual(list(self.root.iterdir()), [self.path])

    def test_4_copy_is_private_until_publication(self):
        self.path.write_bytes(b'private')
        self.path.chmod(0o600)
        dst = self.root / 'copy'
        real_preserve = self.helper['preserve_access']

        def check(src, staged, original):
            self.assertFalse(dst.exists())
            self.assertEqual(stat.S_IMODE(os.fstat(staged).st_mode), 0o600)
            return real_preserve(src, staged, original)

        self.helper.update(op='copy', path=str(self.path), args=[str(dst)], preserve_access=check, reply=lambda _: None)
        self.helper['main']()
        self.assertEqual(dst.read_bytes(), b'private')
        self.assertEqual(stat.S_IMODE(dst.stat().st_mode), 0o600)

    def test_7_existing_backup_survives_failed_rename(self):
        self.path.write_bytes(b'old')
        occupied = self.root / 'data~'
        occupied.write_bytes(b'do not overwrite')
        revision = self.version()
        with patch.object(os, 'replace', side_effect=PermissionError(errno.EACCES, 'test failure')):
            with self.assertRaises(PermissionError):
                self.save(revision, True)
        self.assertEqual(self.path.read_bytes(), b'old')
        self.assertEqual(occupied.read_bytes(), b'do not overwrite')
        backup = self.root / 'data.~1~'
        self.assertEqual(backup.read_bytes(), b'old')
        self.assertEqual(stat.S_IMODE(backup.stat().st_mode), 0o600)

    def test_9_backup_and_target_directory_entries_are_synced(self):
        self.path.write_bytes(b'old')
        dirsyncs = []
        real_fsync = os.fsync

        def observe(fd):
            if stat.S_ISDIR(os.fstat(fd).st_mode):
                dirsyncs.append((self.path.read_bytes(), (self.root / 'data~').read_bytes()))
            return real_fsync(fd)

        with patch.object(os, 'fsync', observe):
            self.save(self.version(), True)
        self.assertEqual(dirsyncs, [(b'old', b'old'), (b'new', b'old')])

    def test_backup_publication_does_not_hide_a_later_revision(self):
        self.path.write_bytes(b'old')
        revision = self.version()
        publish = self.helper['publish_backup']

        def race(staged, target):
            publish(staged, target)
            self.path.write_bytes(b'other writer')

        with patch.dict(self.helper, publish_backup=race):
            self.assertEqual(self.save(revision, True), {'conflict': self.version()})
        self.assertEqual(self.path.read_bytes(), b'other writer')
        self.assertEqual((self.root / 'data~').read_bytes(), b'old')

    def test_11_search_worker_is_reaped_on_disconnect_and_deadline(self):
        for disconnect in (True, False):
            with self.subTest(disconnect=disconnect):
                code = source + '\n' + '''
def busy():
    print(os.getpid(), flush=True)
    while True:
        pass

supervise_search(busy, 0.5)
'''
                # Suppress the command-line helper entry point; call the supervisor directly.
                proc = subprocess.Popen([sys.executable, '-c', "__name__ = 'test'\n" + code],
                                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                with proc:
                    pid = int(proc.stdout.readline())
                    if disconnect:
                        proc.stdin.close()
                    self.assertNotEqual(proc.wait(timeout=4), 0)
                    err = proc.stderr.read()
                    self.assertIn(b'channel closed' if disconnect else b'remote deadline', err)
                    with self.assertRaises(ProcessLookupError):
                        os.kill(pid, 0)

    def test_12_preview_bounds_raw_reads_and_marks_a_clipped_excerpt(self):
        limit = 64 * 1024
        header = b'\xef\xbb\xbffirst\r\n'
        padding = b'x' * (limit - len(header) - 1)
        self.path.write_bytes(header + padding + '€'.encode() + b'\xff')
        preview = self.helper['preview']
        expected = (header + padding + b'\xe2', True)
        self.assertEqual(preview(str(self.path)), expected)
        with self.path.open('rb', buffering=0) as f:
            with patch.object(self.helper['Entry'], 'regular', return_value=nullcontext(f)) as opened:
                self.assertEqual(preview(str(self.path)), expected)
            opened.assert_called_once_with(buffering=0)
            self.assertEqual(f.tell(), limit)

    def test_13_preview_skips_nonregular_entries_but_carries_raw_bytes(self):
        preview = self.helper['preview']
        self.assertEqual(preview(str(self.path)), (None, False))
        os.mkfifo(self.path)
        self.assertEqual(preview(str(self.path)), (None, False))
        self.assertEqual(preview(str(self.root)), (None, False))
        self.path.unlink()
        for data in (b'binary\0text', b'invalid\xff', b'incomplete\xe2'):
            with self.subTest(data=data):
                self.path.write_bytes(data)
                self.assertEqual(preview(str(self.path)), (data, False))
        self.path.write_bytes(b'mixed\r\nlines\n')
        self.assertEqual(preview(str(self.path)), (b'mixed\r\nlines\n', False))

    def test_14_project_inventory_recurses_only_into_visible_directories(self):
        project = self.root / 'project'
        (project / 'sub').mkdir(parents=True)
        (project / '.hidden-dir').mkdir()
        outside = self.root / 'outside'
        outside.mkdir()
        top, nested = project / 'top.txt', project / 'sub' / 'é file.txt'
        odd = os.fsdecode(os.fsencode(project) + b"/a'\\\n\xff ")
        with open(odd, 'wb'):
            pass
        (project / 'node_modules').mkdir()
        (project / 'build').mkdir()
        for file in (top, nested, project / '.hidden', project / 'sub' / '.dot',
                     project / '.hidden-dir' / 'hidden.txt', outside / 'outside.txt',
                     project / 'node_modules' / 'dependency', project / 'build' / 'output'):
            file.touch()
        (project / 'dir-link').symlink_to(outside, target_is_directory=True)
        (project / 'file-link').symlink_to(top)
        os.mkfifo(project / 'fifo')
        names, status = self.project_inventory(str(project) + '/')
        self.assertCountEqual(names, [str(top), str(nested), odd])
        self.assertEqual(status, dict(truncated=False, skippedNames=0, skippedDirs=0))

    def test_15_project_inventory_caps_directory_and_entry_work(self):
        for name in ('one', 'two', 'three', 'four'):
            subdir = self.root / name
            subdir.mkdir()
            (subdir / 'visible').touch()
        with patch.dict(self.helper, PROJECT_DIRS=3):
            names, status = self.project_inventory(self.root)
            self.assertEqual(len(names), 2)
            self.assertTrue(status['truncated'])
        with patch.dict(self.helper, PROJECT_LIMIT=4, PROJECT_WORK=8):
            names, status = self.project_inventory(self.root)
            self.assertEqual(len(names), 4)
            self.assertFalse(status['truncated'])
        with patch.dict(self.helper, PROJECT_LIMIT=3):
            names, status = self.project_inventory(self.root)
            self.assertEqual(len(names), 3)
            self.assertTrue(status['truncated'])

        calls = 0

        def huge_directory():
            nonlocal calls
            for i in range(200_000):
                calls += 1
                yield SimpleNamespace(name=f'.hidden-{i}')

        with patch.object(os, 'scandir', return_value=nullcontext(huge_directory())):
            names, status = self.project_inventory(self.root)
        self.assertEqual(names, [])
        self.assertTrue(status['truncated'])
        self.assertEqual(calls, self.helper['PROJECT_WORK'] + 1)

    def test_project_inventory_honors_git_ignores_from_a_subdirectory(self):
        subprocess.run(['git', 'init', '-q', str(self.root)], check=True)
        (self.root / '.gitignore').write_text('*.tmp\n!keep.tmp\nignored-dir/\n')
        (self.root / '.git/info/exclude').write_text('local-output\n')
        nested = self.root / 'nested'
        nested.mkdir()
        (nested / '.gitignore').write_text('nested-output\n')
        ignored_dir = nested / 'ignored-dir'
        ignored_dir.mkdir()
        for p in (nested / 'keep.tmp', nested / 'skip.tmp', nested / ':(glob)*.tmp', nested / 'local-output',
                  nested / 'nested-output', ignored_dir / 'hidden'):
            p.touch()
        names, status = self.project_inventory(nested)
        self.assertEqual(names, [str(nested / 'keep.tmp')])
        self.assertFalse(status['truncated'])

    def test_project_frames_batch_and_report_a_wire_cap(self):
        for i in range(300):
            (self.root / f'entry-{i}').touch()
        names, status = self.project_inventory(self.root)
        self.assertEqual(len(names), 300)
        self.assertFalse(status['truncated'])
        with patch.dict(self.helper, SEARCH_WIRE=500):
            names, status = self.project_inventory(self.root)
        self.assertTrue(0 < len(names) < 300)
        self.assertTrue(status['truncated'])

    def test_search_decoding_matches_shared_disk_codec_cases(self):
        for case in codec_cases:
            with self.subTest(case=case['name']):
                self.assertEqual(self.helper['search_text'](bytes.fromhex(case['hex'])), case['text'])

    def test_grep_uses_decoded_lines_and_utf16_columns_and_skips_binary_files(self):
        examples = {case['name']: bytes.fromhex(case['hex']) for case in codec_cases}
        for name in ('UTF-8 BOM', 'UTF-16LE BOM', 'UTF-16BE BOM', 'ISO Latin-1',
                     'Mixed newlines', 'GIF version in prose', 'PDF header and object',
                     'NUL in UTF-16 text'):
            (self.root / name).write_bytes(examples[name])
        (self.root / 'late NUL').write_bytes(b'caf\xe9\n' + b'x' * 16384 + b'\0')
        status = dict(truncated=False, skippedDirs=0)
        rows = self.helper['grep'](str(self.root), r'café$|\r$|obj$|^\ufeffStart$', status)
        self.assertEqual(sorted((Path(r['name']).name, r['line'], r['col'], r['text']) for r in rows), [
            ('GIF version in prose', 1, 29, 'GIF89a is a format version — café'),
            ('ISO Latin-1', 2, 1, '\x80café'),
            ('Mixed newlines', 1, 3, 'one\r'),
            ('Mixed newlines', 2, 2, '🐈café'),
            ('Mixed newlines', 3, 5, 'three\r'),
            ('UTF-16BE BOM', 2, 2, '🐈café'),
            ('UTF-16LE BOM', 2, 2, '🐈café'),
            ('UTF-8 BOM', 1, 0, '\ufeffStart'),
            ('UTF-8 BOM', 2, 2, '🐈café'),
        ])

    def test_grep_alias_receipt_checks_open_file_before_sending_bytes(self):
        project = self.root / 'project'
        project.mkdir()
        alias = self.root / 'alias'
        alias.symlink_to(project, target_is_directory=True)
        item = project / 'item'
        item.write_text('fixture needle')
        def run(op, path, *args):
            cmd = json.dumps(['test', op, str(path), *args])
            # Run the worker directly: a subprocess owns its cwd; no SSH connection.
            script = "__name__ = 'test'\n" + source + "\nsupervise_search = lambda fn: fn()\nmain_args()\nmain()\n"
            return subprocess.run([sys.executable, '-c', script, cmd, '0'], capture_output=True)
        search = run('grep', alias, 'needle')
        self.assertEqual(search.returncode, 0, search.stderr)
        hit, = json.loads(search.stdout.splitlines()[0])[2]
        self.assertEqual(hit['name'], 'item')
        args = (str(alias), hit['root'], hit['revision'])
        visit = run('read', alias / hit['name'], *args)
        self.assertEqual(visit.returncode, 0, visit.stderr)
        self.assertEqual(visit.stdout.split(b'\n', 1)[1], b'fixture needle')
        # Refuse synthetic obsolete root and file identities before sending any header or payload.
        for key, token in [('obsolete', hit['revision']), (hit['root'], 'obsolete')]:
            stale = run('read', alias / 'item', str(alias), key, token)
            self.assertNotEqual(stale.returncode, 0)
            self.assertEqual(stale.stdout, b'')

    def test_editable_grep_checks_searched_bytes_and_project_route_before_read_or_write(self):
        project = self.root / 'project'
        project.mkdir()
        alias = self.root / 'alias'
        alias.symlink_to(project, target_is_directory=True)
        item = project / 'item'
        item.write_bytes(b'needle original\r\n')
        name = str(alias / item.name)
        script = "__name__ = 'test'\n" + source + "\nsupervise_search = lambda fn: fn()\nmain_args()\nmain()\n"

        def run(op, path, *args, data=b''):
            cmd = json.dumps(['test', op, str(path), *args])
            return subprocess.run([sys.executable, '-c', script, cmd, str(len(data))], input=data, capture_output=True)

        search = run('grep', alias, 'needle', True)
        self.assertEqual(search.returncode, 0, search.stderr)
        hit, = json.loads(search.stdout.splitlines()[0])[2]
        guard = dict(root=str(alias), key=hit['root'], token=hit['revision'], **hit['edit'])
        accepted = run('file-receipt', name, guard)
        self.assertEqual(accepted.returncode, 0, accepted.stderr)
        permit = json.loads(accepted.stdout)[2]
        for field in ('digest', 'route'):
            wrong = dict(guard, **{field: '0' * 64})
            refused = run('read', name, wrong)
            self.assertNotEqual(refused.returncode, 0)
            self.assertEqual(refused.stdout, b'')
            rejected = run('write', name, permit['token'], False, permit, wrong, data=b'new')
            self.assertNotEqual(rejected.returncode, 0)
            self.assertEqual(rejected.stdout, b'')
            self.assertEqual(item.read_bytes(), b'needle original\r\n')
        # A fresh symlink to the very same root still changed the route.
        alias.unlink()
        alias.symlink_to('./project', target_is_directory=True)
        refused = run('file-receipt', name, guard)
        self.assertNotEqual(refused.returncode, 0)
        self.assertEqual(refused.stdout, b'')
        self.assertEqual(item.read_bytes(), b'needle original\r\n')

    def test_editable_grep_write_does_not_authorize_protected_or_linked_files(self):
        self.path.write_bytes(b'needle')
        root = str(self.root)
        name = str(self.path)
        for protected in ('read-only', 'hardlink', 'symlink'):
            with self.subTest(protected=protected):
                if protected == 'read-only':
                    self.path.chmod(0o444)
                elif protected == 'hardlink':
                    os.link(self.path, self.root / 'link')
                hit = next(self.helper['grep'](root, 'needle', {}, root))
                guard = dict(root=root, key=hit['root'], token=hit['revision'], **hit['edit'])
                permit = self.helper['probe'](name, [])
                if protected == 'symlink':
                    self.path.rename(self.root / 'moved')
                    self.path.symlink_to('moved')
                with patch.dict(self.helper, upload=lambda _: self.fail('uploaded a refused replacement')):
                    with self.assertRaises((ValueError, OSError)):
                        self.helper['replace'](name, permit['token'], False, permit=permit, match=guard)
                self.assertEqual(self.path.read_bytes(), b'needle')
                if protected == 'read-only':
                    self.path.chmod(0o644)
                elif protected == 'hardlink':
                    (self.root / 'link').unlink()

    def test_editable_grep_rechecks_root_when_save_authorization_arrives(self):
        project = self.root / 'project'
        project.mkdir()
        item = project / 'item'
        item.write_bytes(b'needle original')
        alias = self.root / 'alias'
        alias.symlink_to(project, target_is_directory=True)
        name, root = str(alias / item.name), str(alias)
        hit = next(self.helper['grep'](root, 'needle', {}, root))
        guard = dict(root=root, key=hit['root'], token=hit['revision'], **hit['edit'])
        permit = self.helper['probe'](name, [guard])

        def rebind():
            alias.unlink()
            alias.symlink_to('./project', target_is_directory=True)

        with patch.dict(self.helper, authorize_write=rebind):
            rejected = self.helper['replace'](name, permit['token'], True, permit=permit, match=guard)
        self.assertIn('conflict', rejected)
        self.assertEqual(item.read_bytes(), b'needle original')
        self.assertEqual(list(project.iterdir()), [item])

    def test_inventory_identity_is_checked_before_search_reads(self):
        self.path.write_bytes(b'fixture needle')
        fstat = os.fstat
        def opened_stat(fd):
            st = fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                return st
            return SimpleNamespace(**{key: getattr(st, key) for key in dir(st) if key.startswith('st_') and key != 'st_ino'},
                                   st_ino=st.st_ino + 1)
        with patch.object(os, 'fstat', side_effect=opened_stat), self.path.open('rb', buffering=0) as f:
            with patch.object(self.helper['Entry'], 'regular', lambda *a, **k: nullcontext(f)):
                hits = list(self.helper['grep'](str(self.root), 'needle', {}))
            self.assertEqual(f.tell(), 0, 'a different opened incarnation must not be read')
            self.assertEqual(hits, [])

    def test_grep_limits_reads_even_when_a_file_grows(self):
        status = dict(truncated=False, skippedDirs=0)
        grep = self.helper['grep']
        self.path.write_bytes(b'needle!\n')
        too_big = self.root / 'large'
        too_big.write_bytes(b'needle!\n' + b'a' * 100)
        os.mkfifo(self.root / 'pipe')
        with patch.dict(self.helper, GREP_FILE_BYTES=8):
            hit, = grep(str(self.root), 'needle', status)
            self.assertEqual((hit['name'], hit['text'], hit['revision']), (self.path.name, 'needle!', self.version()))
            # Expose only a bounded extra byte if the file grows after fstat.
            too_big.write_bytes(b'needle!\n')
            real_fstat = os.fstat
            with too_big.open('rb', buffering=0) as f:
                def grow_after_stat(fd):
                    st = real_fstat(fd)
                    if fd == f.fileno():
                        with too_big.open('ab') as out:
                            out.write(b'a' * 100)
                    return st

                entry = SimpleNamespace(regular=lambda **_: nullcontext(f), token=lambda _: 'expected', info=lambda: None)
                with patch.object(os, 'fstat', side_effect=grow_after_stat):
                    self.assertEqual(list(self.helper['grep_file'](entry, too_big.name, re.compile('needle'),
                                                                 'expected', 'root', nullcontext(entry))), [])
                self.assertEqual(f.tell(), 9)

    def test_16_filesystem_without_extended_attributes_still_saves(self):
        self.path.write_bytes(b'old')
        with patch.object(os, 'listxattr', side_effect=OSError(errno.ENOTSUP, 'Operation not supported')):
            self.save(self.version())
        self.assertEqual(self.path.read_bytes(), b'new')
        with patch.object(os, 'listxattr', side_effect=OSError(errno.EIO, 'Input/output error')):
            with self.assertRaises(ValueError):
                self.save(self.version())
        self.assertEqual(self.path.read_bytes(), b'new')

if __name__ == '__main__':
    unittest.main()
