"""Pinned admission and fixed OCI invocation, independent of installed images."""
from contextlib import ExitStack, closing
import fcntl
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import socket
import sqlite3
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'host'))
from files import Directory, Refusal, Snapshot, regular
from scratch import Scratch, check_limits
from runner import WorkerRefusal, command, execute, parse_worker_diagnostic, peer_volume, pin_bytecode_cache, worker_python


class WorkerDiagnostics(unittest.TestCase):
    diagnostic = dict(code='INVALID_GEOMETRY', phase='preflight', reason='SELF_INTERSECTION',
                      fieldRole='geometry', actual='Polygon', featureOrdinal=0)

    def run_worker(self, payload, status=1):
        worker = """import json, sys
print('Traceback: /private/path secret', file=sys.stderr)
print(json.dumps(json.load(sys.stdin)))
sys.exit(int(sys.argv[1]))
"""
        return execute([sys.executable, '-IB', '-c', worker, str(status)], payload, 4096, lambda: None)

    def test_only_closed_stdout_diagnostic_survives_worker_exit(self):
        with self.assertRaises(WorkerRefusal) as caught:
            self.run_worker(dict(error=self.diagnostic))
        self.assertEqual(caught.exception.diagnostic, self.diagnostic)
        self.assertEqual(str(caught.exception), 'INVALID_GEOMETRY')
        self.assertIsNone(caught.exception.__context__)
        self.assertEqual(json.loads(self.run_worker({'success': True}, 0)), {'success': True})

    def test_forged_states_and_raw_details_collapse_to_process_failure(self):
        for patch in [dict(code='RESOURCE_BUSY'), dict(code='PUBLICATION_UNKNOWN'), dict(code='CLEANUP_FAILED'),
                      dict(message='Traceback /private/key'), dict(retryPolicy='correct-input')]:
            with self.subTest(patch=patch), self.assertRaisesRegex(Refusal, '^PROCESS_FAILED$') as caught:
                self.run_worker(dict(error={**self.diagnostic, **patch}))
            self.assertNotIsInstance(caught.exception, WorkerRefusal)
        for status, code in [(120, 'DISK_FULL'), (121, 'INPUT_CHANGED')]:
            with self.assertRaisesRegex(Refusal, '^' + code + '$'):
                self.run_worker({}, status)

    def test_reject_malformed_envelopes_and_unbounded_fields(self):
        for raw in [b'Traceback /private/key', b'\xff', b'[]', b'{"error":"RESOURCE_BUSY"}',
                    b'{"error":{"code":"INVALID_GEOMETRY"}}', b'{"error":null}',
                    b'{"error":{"code":"INVALID_GEOMETRY","phase":"input","reason":"SECRET","reason":"INVALID"}}',
                    json.dumps(dict(error=self.diagnostic, stderr='/private')).encode(),
                    b' ' * 4096 + json.dumps(dict(error=self.diagnostic)).encode()]:
            self.assertIsNone(parse_worker_diagnostic(raw))
        for patch in [
            dict(code='OUTCOME_UNKNOWN'), dict(code='SECRET'), dict(reason='RAW_DATA'), dict(fieldRole='name'),
            dict(expected='/private/feature'), dict(actual='user value'), dict(actual=['Point']),
            dict(stderr='secret'), dict(traceback='raw'), dict(denial={}), dict(retryable=True),
            dict(phase='admission'), dict(phase='cleanup'), dict(phase='publish'), dict(phase='commit'),
            dict(featureOrdinal=True), dict(featureOrdinal=2**31), dict(exitCode=256), dict(exitCode=-1),
            dict(actualMm=0.5), dict(availableMm=1_000_001), dict(actualMm='100'),
        ]:
            with self.subTest(patch=patch):
                raw = json.dumps(dict(error={**self.diagnostic, **patch})).encode()
                self.assertIsNone(parse_worker_diagnostic(raw))


class Protocol(unittest.TestCase):
    def setUp(self):
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory(prefix='gis-snapshot-')))
        self.target = self.root / 'private'
        self.target.mkdir()
        self.source = self.root / 'source'

    def freeze(self, *names, check=lambda: None, quota=2**24):
        specs = [dict(path=name, name=Path(name).name, maxBytes=quota) for name in names]
        return Snapshot(self.stack, self.root, self.target, specs, quota, 1, check)

    def test_change_during_stream(self):
        self.source.write_bytes(b'a' * 2**21)
        def swap():
            if (self.target / 'source').exists() and not (self.root / 'old').exists():
                self.source.rename(self.root / 'old')
                self.source.write_bytes(b'b' * 2**21)
        with self.assertRaisesRegex(Refusal, 'INPUT_CHANGED'):
            self.freeze('source', check=swap)
        self.assertEqual(list(self.target.iterdir()), [])

    def test_approved_file_matches_size_and_digest_of_copied_bytes(self):
        approved = b'a' * (2**20) + b'b'
        self.source.write_bytes(approved)
        spec = dict(path='source', name='data/source', maxBytes=len(approved), sizeBytes=len(approved),
                    sha256=sha256(approved).hexdigest())
        with ExitStack() as stack:
            snapshot = Snapshot(stack, self.root, self.target, [spec], len(approved), 1, lambda: None)
            self.assertEqual(snapshot.entries['data/source']['sha256'], spec['sha256'])
            self.assertEqual((self.target / 'data/source').read_bytes(), approved)
        (self.target / 'data/source').unlink()
        (self.target / 'data').rmdir()
        (self.target / 'owned').write_text('preserve')
        for actual in (approved[:-1] + b'c', approved[:-1], approved + b'c'):
            with self.subTest(bytes=len(actual)), ExitStack() as stack:
                self.source.write_bytes(actual)
                with self.assertRaisesRegex(Refusal, '^APPROVAL_DIGEST_MISMATCH$'):
                    Snapshot(stack, self.root, self.target, [spec], len(approved), 1, lambda: None)
                self.assertEqual([p.name for p in self.target.iterdir()], ['owned'])

    def test_approved_file_truncated_after_admission(self):
        approved = b'a' * (2**21)
        self.source.write_bytes(approved)
        spec = dict(path='source', name='copy', maxBytes=len(approved), sizeBytes=len(approved),
                    sha256=sha256(approved).hexdigest())

        def truncate():
            if (self.target / 'copy').exists():
                with self.source.open('ab') as source:
                    source.truncate(2**20)

        with self.assertRaisesRegex(Refusal, '^APPROVAL_DIGEST_MISMATCH$'):
            Snapshot(self.stack, self.root, self.target, [spec], len(approved), 1, truncate)
        self.assertEqual(list(self.target.iterdir()), [])

    def test_approved_zarr_members_root_and_rollback(self):
        source = self.root / 'data.zarr'
        (source / 'array').mkdir(parents=True)
        contents = {'.zgroup': b'{}', 'array/\U00010000': b'x', 'array/\ue000': b'y', 'array/empty': b''}
        for name, data in contents.items():
            (source / name).write_bytes(data)
        members = {name: dict(sizeBytes=len(data), sha256=sha256(data).hexdigest())
                   for name, data in contents.items()}
        rows = [(name, members[name]['sizeBytes'], members[name]['sha256'])
                for name in ('.zgroup', 'array/empty', 'array/\U00010000', 'array/\ue000')]
        root = sha256(json.dumps(rows, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()
        spec = dict(path='data.zarr', name='source.zarr', maxBytes=16, sizeBytes=4, sha256=root, members=members)

        def stage(spec=spec, check=lambda: None):
            with ExitStack() as stack:
                return Snapshot(stack, self.root, self.target, [spec], 16, 1, check).entries

        entries = stage()
        self.assertEqual(set(entries), {'source.zarr/' + name for name in contents})
        for name, data in contents.items():
            self.assertEqual((self.target / 'source.zarr' / name).read_bytes(), data)
        shutil.rmtree(self.target / 'source.zarr')
        with self.assertRaisesRegex(Refusal, '^APPROVAL_DIGEST_MISMATCH$'):
            stage({**spec, 'sha256': '0' * 64})
        self.assertEqual(list(self.target.iterdir()), [])

        member = source / 'array/\U00010000'
        member.write_bytes(b'z')
        with self.assertRaisesRegex(Refusal, '^APPROVAL_DIGEST_MISMATCH$'):
            stage()
        self.assertEqual(list(self.target.iterdir()), [])
        member.unlink()
        with self.assertRaisesRegex(Refusal, '^APPROVAL_DIGEST_MISMATCH$'):
            stage()
        self.assertEqual(list(self.target.iterdir()), [])
        member.write_bytes(b'x')
        extra = source / 'array/extra'
        extra.write_bytes(b'z')
        with self.assertRaisesRegex(Refusal, '^APPROVAL_DIGEST_MISMATCH$'):
            stage()
        self.assertEqual(list(self.target.iterdir()), [])
        extra.unlink()

        def inject():
            if (self.target / 'source.zarr/.zgroup').exists():
                extra.write_bytes(b'z')

        with self.assertRaisesRegex(Refusal, '^APPROVAL_DIGEST_MISMATCH$'):
            stage(check=inject)
        self.assertEqual(list(self.target.iterdir()), [])

    def test_in_place_mutation_with_restored_mtime(self):
        self.source.write_bytes(b'abc')
        before = self.source.stat()
        snap = self.freeze('source')
        self.source.write_bytes(b'def')
        os.utime(self.source, ns=(before.st_atime_ns, before.st_mtime_ns))
        self.assertEqual((self.target / 'source').read_bytes(), b'abc')
        with self.assertRaisesRegex(Refusal, 'INPUT_CHANGED'):
            snap.verify()

    def test_parent_and_leaf_symlinks_and_non_regular_files(self):
        self.source.write_bytes(b'ok')
        (self.root / 'link').symlink_to(self.source)
        (self.root / 'dir').symlink_to(self.root)
        os.mkfifo(self.root / 'fifo')
        os.link(self.source, self.root / 'alias')
        sock = self.stack.enter_context(socket.socket(socket.AF_UNIX))
        sock.bind(str(self.root / 'socket'))
        for name in ('link', 'dir/source', 'fifo', 'socket', 'alias', '../source', '/dev/null', 'C:source'):
            with self.subTest(name=name), self.assertRaises((Refusal, OSError)):
                self.freeze(name)
        with self.assertRaises(Refusal):
            regular(Path('/dev/null').stat())

    def test_raster_histogram_sidecar_is_not_a_standalone_input(self):
        (self.root / 'flood.tif').write_bytes(b'raster')
        (self.root / 'flood.tif.aux.xml').write_text('<PAMDataset/>')
        with self.assertRaisesRegex(Refusal, 'UNSUPPORTED_SIDECAR'):
            self.freeze('flood.tif')

    def test_windows_reparse_bit(self):
        class Reparse:
            st_mode = stat.S_IFREG
            st_ino = st_nlink = 1
            st_file_attributes = stat.FILE_ATTRIBUTE_REPARSE_POINT
        with self.assertRaises(Refusal):
            regular(Reparse())

    def test_advisory_exclusive_lock(self):
        with self.source.open('wb') as writer:
            writer.write(b'locked')
            writer.flush()
            fcntl.flock(writer, fcntl.LOCK_EX)
            with self.assertRaisesRegex(Refusal, 'INPUT_BUSY'):
                self.freeze('source')

    def test_posix_record_lock_from_another_process(self):
        self.source.write_bytes(b'locked')
        code = "import fcntl,sys; f=open(sys.argv[1],'r+'); fcntl.lockf(f,fcntl.LOCK_EX); print('ready',flush=True); input()"
        with subprocess.Popen([sys.executable, '-I', '-B', '-c', code, self.source],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE) as writer:
            try:
                self.assertEqual(writer.stdout.readline(), b'ready\n')
                with self.assertRaisesRegex(Refusal, 'INPUT_BUSY'):
                    self.freeze('source')
            finally:
                writer.communicate(b'\n', timeout=3)

    def database(self):
        db = self.stack.enter_context(closing(sqlite3.connect(self.root / 'source.gpkg')))
        db.execute('CREATE TABLE items(x)')
        db.commit()
        return db

    def test_approved_geopackage_stages_exact_checkpointed_bytes(self):
        self.database().close()
        path = self.root / 'source.gpkg'
        approved = path.read_bytes()
        spec = dict(path=path.name, name='dataset', maxBytes=len(approved), sizeBytes=len(approved),
                    sha256=sha256(approved).hexdigest())
        with patch('files.backup', side_effect=AssertionError('approved database bytes require a raw copy')):
            snapshot = Snapshot(self.stack, self.root, self.target, [spec], len(approved), 1, lambda: None)
        self.assertEqual(snapshot.entries['dataset']['sha256'], spec['sha256'])
        self.assertEqual((self.target / 'dataset').read_bytes(), approved)

    def test_sqlite_exclusive_lock_fails_closed(self):
        db = self.database()
        db.execute('BEGIN EXCLUSIVE')
        with self.assertRaisesRegex(Refusal, 'INPUT_BUSY'):
            self.freeze('source.gpkg')
        self.assertFalse((self.target / 'source.gpkg').exists())

    def test_online_backup_sees_only_committed_wal_frames(self):
        db = self.database()
        db.execute('PRAGMA journal_mode=WAL')
        db.execute('INSERT INTO items VALUES(1)')
        db.commit()
        db.execute('INSERT INTO items VALUES(2)')
        snap = self.freeze('source.gpkg')
        self.assertEqual([p.name for p in self.target.iterdir()], ['source.gpkg'])
        with closing(sqlite3.connect(self.target / 'source.gpkg')) as result:
            self.assertEqual(result.execute('SELECT x FROM items').fetchall(), [(1,)])
        db.commit()
        with self.assertRaisesRegex(Refusal, 'INPUT_CHANGED'):
            snap.verify()

    def test_active_wal_is_fresh_for_each_alias_and_transaction(self):
        source = self.root / 'source.gpkg'
        self.database().close()
        main_file = source.read_bytes()
        code = """
import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute('PRAGMA journal_mode=WAL')
    db.execute('PRAGMA wal_autocheckpoint=0')
    for line in sys.stdin:
        db.execute('INSERT INTO items VALUES (?)', (int(line),))
        db.commit()
        print('committed', flush=True)
"""
        with subprocess.Popen([sys.executable, '-I', '-B', '-c', code, source],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as writer:
            try:
                for revision in (1, 2):
                    writer.stdin.write(f'{revision}\n')
                    writer.stdin.flush()
                    self.assertEqual(writer.stdout.readline(), 'committed\n')
                    self.assertEqual(source.read_bytes()[:18], main_file[:18])
                    self.assertTrue(source.with_suffix('.gpkg-wal').exists())
                    self.assertTrue(source.with_suffix('.gpkg-shm').exists())
                    if revision == 1:
                        wal_main = source.read_bytes()
                    else:
                        self.assertEqual(source.read_bytes(), wal_main)
                    target = self.target / str(revision)
                    target.mkdir()
                    specs = [dict(path=source.name, name=name, maxBytes=2**24) for name in ('a.gpkg', 'b.gpkg')]
                    with ExitStack() as stack, patch('files.LARGE', 1):
                        Snapshot(stack, self.root, target, specs, 2**24, 1, lambda: None)
                    expected = [(value,) for value in range(1, revision + 1)]
                    for spec in specs:
                        staged = target / spec['name']
                        self.assertEqual(staged.stat().st_nlink, 1)
                        self.assertFalse(staged.samefile(source))
                        with closing(sqlite3.connect(staged)) as result:
                            self.assertEqual(result.execute('SELECT x FROM items ORDER BY x').fetchall(), expected)
            finally:
                writer.communicate(timeout=3)
        self.assertEqual(writer.returncode, 0)
        with closing(sqlite3.connect(self.target / '1/a.gpkg')) as result:
            self.assertEqual(result.execute('SELECT x FROM items').fetchall(), [(1,)])

    def test_prewarms_checked_hash_bytecode(self):
        from importlib.util import MAGIC_NUMBER
        from prewarm import prewarm

        cache = self.root / 'cache'
        module = self.root / 'example.py'
        module.write_text('VALUE = 7\n')
        stdlib = self.root / 'stdlib'
        stdlib.mkdir()
        with patch('prewarm.sysconfig.get_path', return_value=str(stdlib)):
            prewarm(cache, [], [module])
        files = list(cache.rglob('*.pyc'))
        self.assertEqual(len(files), 1)
        self.assertEqual(files[0].read_bytes()[:8], MAGIC_NUMBER + b'\x03\0\0\0')
        self.assertEqual(files[0].parent, cache / 'app')
        self.assertEqual(cache.stat().st_mode & 0o077, 0)

    @unittest.skipUnless(sys.platform == 'linux', 'bubblewrap deployment')
    def test_bwrap_bytecode_mount_preserves_one_shot_isolation(self):
        workspace = self.target / 'workspace'
        workspace.mkdir()
        cache = self.target / 'bytecode'
        cache.mkdir(mode=0o700)
        config = dict(mode='L1_BWRAP', python='/usr/bin/python3', root=str(workspace), pycache=str(cache))
        pinned = pin_bytecode_cache(config, self.stack)
        renamed = cache.with_name('original-bytecode')
        cache.rename(renamed)
        cache.mkdir(mode=0o700)
        self.assertTrue(os.path.samestat(os.fstat(pinned), renamed.stat()))
        self.assertFalse(os.path.samestat(os.fstat(pinned), cache.stat()))
        argv = command(config, workspace, 'job', False, [], 'digest', cache_fd=pinned)
        self.assertEqual(argv[0], '/usr/bin/bwrap')
        self.assertTrue({'--unshare-all', '--disable-userns', '--die-with-parent', '--cap-drop',
                         '--new-session', '--clearenv', '--remount-ro'} <= set(argv))
        self.assertNotIn('--tmpfs', argv)
        self.assertEqual(argv[argv.index('/tmp') - 2:argv.index('/tmp')], ['--bind', str(workspace / 'tmp')])
        self.assertEqual(argv[argv.index('/pycache') - 2:argv.index('/pycache')], ['--ro-bind-fd', str(pinned)])
        self.assertEqual(argv[argv.index('/input') - 2], '--ro-bind')
        self.assertEqual(argv[argv.index('/app') - 2], '--ro-bind')
        self.assertEqual(argv[argv.index('--') + 1:],
                         ['/usr/bin/python3', '-I', '-B', '-X', 'pycache_prefix=/pycache', '/app/consumer.py', 'digest'])
        for invalid in (workspace, self.target):
            with self.assertRaisesRegex(Refusal, 'CONFIG'):
                pin_bytecode_cache(config | {'pycache': str(invalid)}, self.stack)

    def test_checkpointed_wal_database_creates_no_source_sidecars(self):
        db = self.database()
        db.execute('PRAGMA journal_mode=WAL')
        db.close()
        self.freeze('source.gpkg')
        self.assertFalse(list(self.root.glob('source.gpkg-*')))

    def test_incomplete_wal_is_rejected_without_changing_it(self):
        self.database()
        wal = self.root / 'source.gpkg-wal'
        wal.write_bytes(b'busy')
        with self.assertRaisesRegex(Refusal, 'INPUT_BUSY'):
            self.freeze('source.gpkg')
        self.assertEqual(wal.read_bytes(), b'busy')

    def test_invalid_geopackage_never_falls_back_to_raw_copy(self):
        (self.root / 'invalid.gpkg').write_text('invalid')
        with self.assertRaisesRegex(Refusal, 'INVALID_DATABASE'):
            self.freeze('invalid.gpkg')
        self.assertFalse((self.target / 'invalid.gpkg').exists())

    def test_shapefile_is_admitted_as_a_group(self):
        for suffix in ['shp', 'dbf', 'SHX', 'prj', 'cpg', 'shp.xml']:
            (self.root / ('map.' + suffix)).write_text(suffix)
        snap = self.freeze('map.shp')
        self.assertEqual(set(snap.entries), {'map.shp', 'map.dbf', 'map.shx', 'map.prj', 'map.cpg', 'map.shp.xml'})
        (self.root / 'map.qix').write_text('index')
        with self.assertRaisesRegex(Refusal, 'INPUT_CHANGED'):
            snap.verify()

    def test_shapefile_digest_does_not_approve_changed_companions(self):
        for suffix in ['SHP', 'shx', 'dbf', 'prj', 'cpg']:
            (self.root / ('roads.' + suffix)).write_bytes(b'old')
        spec = dict(path='roads.SHP', name='input.shp', maxBytes=32, sha256=sha256(b'old').hexdigest())
        for suffix in ['shx', 'dbf', 'prj', 'cpg']:
            companion = self.root / ('roads.' + suffix)
            with self.subTest(suffix=suffix), ExitStack() as stack:
                companion.write_bytes(b'new')
                with self.assertRaisesRegex(Refusal, '^APPROVAL_DIGEST_MISMATCH$'):
                    Snapshot(stack, self.root, self.target, [spec], 256, 1, lambda: None)
                self.assertEqual(list(self.target.iterdir()), [])
                companion.write_bytes(b'old')

    def test_missing_or_linked_sidecar(self):
        (self.root / 'a.shp').write_text('test')
        (self.root / 'a.dbf').write_text('test')
        with self.assertRaisesRegex(Refusal, 'MISSING_SIDECAR'):
            self.freeze('a.shp')
        (self.root / 'a.shx').symlink_to(self.root / 'a.dbf')
        with self.assertRaises(Refusal):
            self.freeze('a.shp')

    def test_aggregate_quota_and_disk_reserve(self):
        self.source.write_bytes(b'abc')
        (self.root / 'b').write_bytes(b'123')
        with self.assertRaisesRegex(Refusal, 'BUDGET_EXCEEDED'):
            self.freeze('source', 'b', quota=5)
        with patch('files.shutil.disk_usage') as usage:
            usage.return_value.free = 3
            with self.assertRaisesRegex(Refusal, 'DISK_FULL'):
                self.freeze('source')
        self.assertFalse(list(self.target.iterdir()))

    def test_digest_reuse_is_private_and_large_only(self):
        for name in ('a', 'b', 'c', 'd'):
            (self.root / name).write_text('same' if name in 'ab' else 'one')
        with patch('files.LARGE', 4):
            self.freeze('a', 'b', 'c', 'd')
        self.assertTrue((self.target / 'a').samefile(self.target / 'b'))
        self.assertFalse((self.target / 'c').samefile(self.target / 'd'))
        for name in ('a', 'b', 'c', 'd'):
            self.assertFalse((self.target / name).samefile(self.root / name))
            self.assertEqual((self.root / name).stat().st_nlink, 1)
        self.assertEqual((self.target / 'c').stat().st_nlink, 1)

    def test_postgis_anonymous_volume_and_separate_peer_uid(self):
        cid, name = 'c' * 64, 'a' * 64
        socket_ref = 'container:' + cid + '/.s.PGSQL.5432'
        role = dict(Id=cid, Config=dict(User='26:26', Image='gis-oci-cpu:v7'), State=dict(Running=True),
                    Mounts=[dict(Destination='/pg', Type='volume', RW=True, Name=name)])
        volume = dict(Driver='local', Options=None, Name=name)
        def inspect(engine, kind, action, key):
            self.assertEqual((engine, action), ('docker', 'inspect'))
            self.assertEqual(key, cid if kind == 'container' else name)
            return json.dumps([role if kind == 'container' else volume])
        spec = dict(mode='L1_OCI', engine='docker', python='/usr/bin/python3', memoryBytes=2**30,
                    image='gis-oci-cpu', postgis=dict(socket=socket_ref, port=5432))
        with patch('runner.control', side_effect=inspect), patch('runner.os.getuid', return_value=1000):
            args = command(spec, self.target, 'job', False, [], 'digest')
            self.assertIn('--mount=type=volume,src=' + name + ',dst=/pg,readonly,volume-nocopy', args)
            for ref, uid in [(socket_ref, '26'), (socket_ref, '0'), ('C:/shared/.s.PGSQL.5432', '1000'),
                             ('//host/share/.s.PGSQL.5432', '1000'), ('/tmp/.s.PGSQL.5432', '1000')]:
                with self.assertRaises(Refusal):
                    peer_volume('docker', ref, 5432, uid)
            volume['Options'] = {'type': 'cifs', 'device': '//host/share'}
            with self.assertRaises(Refusal):
                command(spec, self.target, 'job', False, [], 'digest')
            role['Mounts'][0]['Type'] = 'bind'
            with self.assertRaises(Refusal):
                command(spec, self.target, 'job', False, [], 'digest')

    @unittest.skipUnless(sys.platform == 'linux', 'bubblewrap deployment')
    def test_photo_mounts_use_bounded_profile_limits_and_canonical_image_paths(self):
        spec = dict(mode='L1_BWRAP', python='/usr/bin/python3')
        (self.target / 'app').mkdir()

        def args(kind, **limits):
            (self.target / 'app/backend-profile.json').write_text(json.dumps(dict(limits=limits)))
            cfg = spec | dict(deployment=dict(kind=kind, root=str(self.root)))
            return command(cfg, self.target, 'job', False, [], 'digest')

        for limit in (335544320, 384000000):
            argv = args('wheels', privateTmpBytes=limit)
            self.assertEqual(argv[argv.index('--size') + 1], str(limit))
            self.assertEqual(argv[argv.index('/wheels') - 2], '--ro-bind')
        for limit in (None, True, -1, 384000001):
            with self.assertRaisesRegex(Refusal, 'CONFIG'):
                args('wheels', privateTmpBytes=limit)
        (self.root / 'code').mkdir()
        (self.root / 'etc/alternatives').mkdir(parents=True)
        (self.root / 'etc/fonts').mkdir()
        system = self.root / 'usr'
        system.symlink_to('/usr')
        limits = dict(tmpBytes=50331648, scratchBytes=16777216)
        with self.assertRaisesRegex(Refusal, 'CONFIG'):
            args('code', **limits)
        system.unlink()
        system.mkdir()
        argv = args('code', **limits)
        for dest in ('/usr', '/code', '/etc/alternatives', '/etc/fonts'):
            index = argv.index(dest)
            self.assertEqual(argv[index - 2:index], ['--ro-bind', str(self.root / dest[1:])])
        self.assertEqual([argv[i + 1] for i, v in enumerate(argv) if v == '--size'], ['50331648', '16777216'])
        for key in limits:
            with self.assertRaisesRegex(Refusal, 'CONFIG'):
                args('code', **(limits | {key: limits[key] + 1}))

    def test_cpu_venvs_are_scoped_to_deployments(self):
        spec = dict(mode='L1_OCI', image='gis-oci-cpu', python='/usr/bin/python3')
        for name, kind in [('time-cube', 'deps'), ('stat-pattern', 'deps'), ('stat-regression', 'runtime')]:
            cfg = spec | dict(deployment=dict(kind=kind, venv=name))
            self.assertEqual(worker_python(cfg), '/opt/venvs/' + name + '/bin/python3')
            self.assertEqual(worker_python(cfg | dict(mode='L1_BWRAP')), spec['python'])
            with self.assertRaises(Refusal):
                worker_python(cfg | dict(image='gis-oci-saga'))
        for name in ('../bin', 'stat-regression'):
            with self.assertRaises(Refusal):
                worker_python(spec | dict(deployment=dict(kind='deps', venv=name)))

    def test_quota_preflight_and_cancellation_remove_private_scratch(self):
        with ExitStack() as stack:
            scratch = Scratch(stack, Directory(stack, self.target), 2 << 20)
            with patch('scratch.shutil.disk_usage') as usage:
                usage.return_value.free = 2 << 20
                with self.assertRaisesRegex(Refusal, 'DISK_FULL'):
                    with scratch.invocation(self.target, 1024, lambda: None):
                        self.fail('insufficient disk allowed a worker to start')
            self.assertEqual(list(scratch.path.iterdir()), [])

            def cancel():
                raise Refusal('CANCELLED')

            with self.assertRaisesRegex(Refusal, 'CANCELLED'):
                with scratch.invocation(self.target, 1024, cancel) as (path, monitor):
                    self.assertEqual(path.stat().st_mode & 0o777, 0o700)
                    (path / 'partial').write_bytes(b'partial')
                    (path / 'link').symlink_to(self.source)
                    monitor()
            self.assertFalse(path.exists())
        self.assertFalse(scratch.path.exists())

    def test_tiers_keep_virtual_headroom_out_of_oci_memory_and_swap(self):
        spec = dict(mode='L1_OCI', engine='docker', python='/usr/bin/python3', image='gis-oci-cpu')
        for tier in (1, 2, 4):
            memory = tier << 30
            cfg = spec | dict(memoryBytes=memory, memoryTierGiB=tier)
            self.assertEqual(check_limits(cfg), (memory + (1 << 30), memory * 2))
            args = command(cfg, self.target, 'job', False, [], 'digest')
            self.assertIn(f'--memory={memory}', args)
            self.assertIn(f'--memory-swap={memory}', args)
            self.assertFalse(any('as=' in arg for arg in args))
        for invalid in [dict(stagingBytes=0), dict(stagingBytes=True), dict(stagingBytes=2**53),
                        dict(memoryTierGiB=3), dict(memoryTierGiB=True), dict(nativeAddressSpaceBytes=1)]:
            with self.assertRaisesRegex(Refusal, 'CONFIG'):
                command(cfg | invalid, self.target, 'job', False, [], 'digest')

    def test_scientific_tier_uses_full_oci_grant_and_separate_scratch(self):
        spec = dict(mode='L1_OCI', engine='docker', python='/usr/bin/python3', image='sci',
                    memoryTierGiB=6, memoryBytes=6 << 30)
        self.assertEqual(check_limits(spec), (7 << 30, 8 << 30))
        self.assertEqual(check_limits(spec | dict(stagingBytes=1 << 30)), (7 << 30, 1 << 30))
        with patch('runner.image_reference', return_value='sha256:pinned'):
            args = command(spec, self.target, 'job', False, [], 'digest')
        self.assertIn('--memory=6442450944', args)
        self.assertIn('--memory-swap=6442450944', args)

    def test_scientific_tier_rejects_other_workers_and_clipped_grants(self):
        spec = dict(mode='L1_OCI', engine='docker', image='sci', memoryTierGiB=6, memoryBytes=6 << 30)
        for override in (dict(image='gis-oci-cpu'), dict(image='gis-oci-gpu'), dict(mode='L0_NATIVE'),
                         dict(mode='L1_BWRAP'), dict(memoryBytes=4 << 30), dict(memoryBytes=(6 << 30) - 1),
                         dict(memoryBytes=(6 << 30) + 1), dict(nativeAddressSpaceBytes=6 << 30)):
            with self.subTest(override=override), self.assertRaisesRegex(Refusal, '^CONFIG$'):
                command(spec | override, self.target, 'job', False, [], 'digest')
        untiered = {key: value for key, value in spec.items() if key != 'memoryTierGiB'}
        for invalid in (untiered, untiered | dict(image='gis-oci-cpu', memoryBytes=5 << 30)):
            with self.subTest(invalid=invalid), self.assertRaisesRegex(Refusal, '^CONFIG$'):
                command(invalid, self.target, 'job', False, [], 'digest')

    def test_both_oci_argv_profiles_are_closed(self):
        for engine in ('docker', 'podman'):
            spec = dict(mode='L1_OCI', engine=engine, python='/usr/bin/python3', memoryBytes=2**30, image='gis-oci-cpu')
            args = command(spec, self.target, 'job', False, [], 'digest')
            self.assertTrue({'--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
                             '--pids-limit=128', '--memory=1073741824', '--memory-swap=1073741824',
                             '--pull=never', '--entrypoint=/usr/bin/python3'} <= set(args))
            self.assertEqual(args[:2], [engine, 'create'])
            self.assertIn('gis-oci-cpu:v7', args)
            self.assertIn('gis-oci-saga:v7', command(spec | dict(image='gis-oci-saga'), self.target, 'job', False, [], 'digest'))
            binds = [arg for arg in args if arg.startswith(('--mount=', '--volume='))]
            self.assertEqual(len(binds), 4)
            self.assertTrue(any(':/tmp:rw,Z' in b or 'dst=/tmp' in b for b in binds))
            self.assertFalse(any('tmpfs' in arg for arg in args))
            self.assertEqual(len([b for b in binds if b.endswith((',readonly', ':ro,Z'))]), 2)
            self.assertFalse(any(flag in ' '.join(args) for flag in ('--privileged', 'docker.sock', 'bwrap')))
            for invalid in [dict(image='--privileged'), dict(python='/usr/bin/bwrap'), dict(engine='bwrap'), dict(memoryBytes='1 --privileged')]:
                with self.assertRaises(Refusal):
                    command(spec | invalid, self.target, 'job', False, [], 'digest')
            with self.assertRaises(Refusal):
                command(spec, Path('/var/run/docker.sock'), 'job', False, [], 'digest')


if __name__ == '__main__':
    unittest.main()
