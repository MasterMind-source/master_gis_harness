"""Windows NTFS identity and OCI command checks without a running engine."""
import ctypes as c
from contextlib import ExitStack, closing
from io import BytesIO
import json
import os
from pathlib import Path, PureWindowsPath
import sqlite3
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'host'))
import files
from files import Refusal, version
from runner import SCI_ID, check_options, command, image_reference, probe_oci


class WindowsHost(unittest.TestCase):
    def test_unlocked_scientific_arch_refuses_probe_and_launch_before_engine_access(self):
        for machine in ('ARM64', 'aarch64', 'riscv64', ''):
            with (self.subTest(machine=machine), patch('runner.platform.machine', return_value=machine),
                  patch('runner.instance_engine') as bind, patch('runner.control') as inspect):
                report = probe_oci('docker', 'sci', None)
                self.assertEqual(report['reason'], 'UNSUPPORTED_ARCH_IMAGE')
                self.assertIsNone(report['imagePresent'])
                self.assertIsNone(report['gdalProjReady'])
                with self.assertRaisesRegex(Refusal, '^UNSUPPORTED_ARCH_IMAGE$'):
                    check_options(dict(mode='L1_OCI', image='sci'))
                with self.assertRaisesRegex(Refusal, '^UNSUPPORTED_ARCH_IMAGE$'):
                    image_reference('docker', 'sci')
                self.assertEqual(image_reference('docker', 'gis-oci-cpu'), 'gis-oci-cpu:v7')
                bind.assert_not_called()
                inspect.assert_not_called()

    def test_amd64_scientific_tag_requires_locked_id_in_probe_and_launch(self):
        binding = dict(path='/usr/bin/docker')
        for machine in ('AMD64', 'x86_64', 'x64'):
            with (self.subTest(machine=machine), patch('runner.platform.machine', return_value=machine),
                  patch('runner.instance_engine', return_value=binding),
                  patch('runner.engine_command', return_value=['docker']),
                  patch('runner.probe_call') as probe, patch('runner.smoke_oci') as smoke,
                  patch('runner.control') as inspect):
                for actual in ('sha256:' + 'a' * 64, SCI_ID):
                    probe.side_effect = [SimpleNamespace(returncode=0, stdout=value)
                                         for value in (b'linux', actual.encode())]
                    inspect.return_value = json.dumps([dict(Id=actual)])
                    report = probe_oci('docker', 'sci', None)
                    if actual != SCI_ID:
                        self.assertEqual(report['reason'], 'OCI_IMAGE_MISMATCH')
                        smoke.assert_not_called()
                        with self.assertRaisesRegex(Refusal, '^IMAGE_MISMATCH$'):
                            image_reference('docker', 'sci')
                    else:
                        self.assertIsNone(report['reason'])
                        smoke.assert_called_once_with(['docker'], 'sci', SCI_ID, 'docker')
                        self.assertEqual(image_reference('docker', 'sci'), SCI_ID)

    def test_path_and_handle_ctime_can_differ_only_on_windows(self):
        fields = dict(st_dev=1, st_ino=2**56+1, st_size=8, st_mtime_ns=12, st_ctime_ns=13,
                      st_birthtime_ns=10, st_nlink=1)

        def identity(**changes):
            return version(SimpleNamespace(**(fields | changes)))

        with patch('files.WINDOWS', True):
            self.assertEqual(identity(), identity(st_ctime_ns=10))
            for field in fields.keys() - {'st_ctime_ns'}:
                self.assertNotEqual(identity(), identity(**{field: fields[field] + 1}))
        with patch('files.WINDOWS', False):
            self.assertNotEqual(identity(), identity(st_ctime_ns=10))

    def test_named_file_matches_open_handle(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / 'dataset'
            path.write_bytes(b'data')
            with path.open('rb') as file:
                self.assertEqual(version(path.lstat()), version(os.fstat(file.fileno())))

    @patch('runner.sys.platform', 'win32')
    def test_windows_cli_receives_drive_paths_and_read_only_qc_mount(self):
        folder = PureWindowsPath('D:/gis workspace/task')
        for engine in ('docker', 'podman'):
            spec = dict(mode='L1_OCI', image='gis-oci-cpu', engine=engine, python='/usr/bin/python3', memoryBytes=2**30)
            for qc in (False, True):
                args = command(spec, folder, 'job', qc, [], 'digest')
                for name in ('app', 'input', 'output'):
                    suffix = ',readonly' if qc or name != 'output' else ''
                    self.assertIn(f'--mount=type=bind,src={folder / name},dst=/{name}{suffix}', args)
                self.assertIn('--memory=1073741824', args)
                self.assertIn('--memory-swap=1073741824', args)
                self.assertIn('--pull=never', args)
                self.assertIn('--network=none', args)
                self.assertIn('--entrypoint=/usr/bin/python3', args)
            with self.assertRaises(Refusal):
                command(spec, folder / 'bad,dir', 'job', False, [], 'digest')


class WindowsPrivateStorage(unittest.TestCase):
    """Exercise ctypes structures and actual handle dispatch with deterministic DLL substitutes."""

    def setUp(self):
        self.kernel, self.adv, self.nt = Mock(), Mock(), Mock()
        self.kernel.CreateFileW.return_value = 10
        self.kernel.GetFileType.return_value = 1
        self.fs, self.flags = 'NTFS', 8
        self.links, self.reparse = 1, None
        self.owner, self.dacl, self.aces = 1, (c.c_uint16 * 4)(), [(0, 3, 0x1f01ff, 1)]
        self.control = 0x1000
        self.handles = {10: 'root'}
        self.content = {10: b''}
        self.existing = {'private': None, 'meta': b'abc'}
        self.opens, self.descriptors, self.renames = [], [], []
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.stack.enter_context(patch('files._win_api', return_value=(self.kernel, self.adv, self.nt)))

        def token(_handle, _kind, user, *_):
            c.c_void_p.from_buffer(user).value = 1
            return True

        def sid(value, out):
            number = value if value in (1, 2) else c.c_uint32.from_address(value).value
            self.text = c.create_unicode_buffer(f'S-1-5-21-{number}')
            out._obj.value = c.addressof(self.text)
            return True

        def descriptor(sddl, _version, ptr, _length):
            self.descriptors.append(sddl)
            ptr._obj.value = 123
            return True

        def security(handle, kind, fields, owner, _group, dacl, _sacl, ptr):
            self.assertEqual((kind, fields), (1, 5))
            self.assertIn(handle, self.handles)
            owner._obj.value = self.owner
            ptr._obj.value = 456
            if self.dacl is not None:
                self.dacl[2] = len(self.aces)
                dacl._obj.value = c.addressof(self.dacl)
            return 0

        def ace(_acl, index, out):
            kind, flags, mask, principal = self.aces[index]
            self.entry = (c.c_uint32 * 4)(kind | flags << 8 | 16 << 16, mask, principal, 0)
            out._obj.value = c.addressof(self.entry)
            return True

        def control(_descriptor, flags, _revision):
            flags._obj.value = self.control
            return True

        def volume(_handle, _name, _size, _serial, _limit, flags, fs, _length):
            flags._obj.value, fs.value = self.flags, self.fs
            return True

        def info(handle, ptr):
            name = self.handles[handle]
            directory = handle == 10 or self.existing.get(name) is None
            ptr._obj.attributes = (16 if directory else 0) | (1024 if self.reparse == name else 0)
            ptr._obj.nNumberOfLinks = 1 if directory else self.links
            ptr._obj.low = len(self.content[handle])
            return True

        def create(out, access, attrs, _iosb, _alloc, _flags, share, disposition, options, *_):
            obj = attrs._obj
            name = obj.name.contents.buffer
            self.assertIn(obj.root, self.handles)
            self.assertEqual(obj.name.contents.length, len(name.encode('utf-16-le')))
            self.assertTrue(options & 0x200000)
            if share & 4:
                self.assertEqual((name, disposition, share), ('meta-journal', 3, 7))
            self.assertTrue(access & (0x20 if options & 1 else 1))
            self.assertEqual(obj.security, None if disposition == 1 else 123)
            self.opens.append((obj.root, name, disposition, share, access))
            if name not in self.existing:
                if disposition == 1:
                    return -1073741772
                self.existing[name] = None if options & 1 else b''
            elif disposition == 2:
                return -1073741771
            handle = 10 + len(self.handles)
            self.handles[handle] = name
            self.content[handle] = self.existing[name] or b''
            out._obj.value = handle
            return 0

        def read(handle, buffer, length, count, _overlapped):
            self.existing['meta'] = b'changed name'
            buffer.raw = self.content[handle]
            count._obj.value = length
            return True

        def write(handle, data, length, count, _overlapped):
            self.content[handle] = data
            count._obj.value = length
            return True

        def rename(handle, _iosb, record, _size, kind):
            self.assertEqual(kind, 65)
            entry = files._RenameInfo.from_buffer(record)
            name = c.string_at(c.addressof(record) + files._RenameInfo.name.offset, entry.length).decode('utf-16-le')
            self.renames.append((handle, entry.root, name, entry.flags))
            if not entry.flags and name in self.existing:
                return -1073741771
            self.existing[name] = self.content[handle]
            return 0

        self.adv.GetTokenInformation.side_effect = token
        self.adv.ConvertSidToStringSidW.side_effect = sid
        self.adv.ConvertStringSecurityDescriptorToSecurityDescriptorW.side_effect = descriptor
        self.adv.GetSecurityInfo.side_effect = security
        self.adv.GetSecurityDescriptorControl.side_effect = control
        self.adv.GetAce.side_effect = ace
        self.kernel.GetVolumeInformationByHandleW.side_effect = volume
        self.kernel.GetFileInformationByHandle.side_effect = info
        self.kernel.ReadFile.side_effect = read
        self.kernel.WriteFile.side_effect = write
        self.nt.NtCreateFile.side_effect = create
        self.nt.NtSetInformationFile.side_effect = rename
        self.storage = files._WindowsStorage(self.stack)

    def run_op(self, op='read', path='D:/private/meta', data=b'', **kwargs):
        return self.storage.execute(dict(op=op, path=path, **kwargs), data)

    def test_ntfs_read_uses_only_verified_handle_and_closes_entire_chain(self):
        self.assertEqual(self.run_op(maxBytes=3), (True, b'abc'))
        self.assertEqual(self.storage.sid, 'S-1-5-21-1')
        self.assertEqual(self.kernel.CreateFileW.call_count, 1)
        self.assertTrue(self.kernel.CreateFileW.call_args.args[5] & 0x200000)
        self.assertEqual([entry[:4] for entry in self.opens], [(10, 'private', 1, 3), (11, 'meta', 1, 1)])
        self.assertEqual(self.kernel.ReadFile.call_args.args[0], 12)
        self.assertEqual([call.args[0] for call in self.adv.GetSecurityInfo.call_args_list], [11, 12, 12])
        self.kernel.CloseHandle.assert_not_called()
        self.stack.close()
        self.assertEqual([call.args[0] for call in self.kernel.CloseHandle.call_args_list[:3]], [12, 11, 10])

    def test_private_protocol_exposes_bytes_only_after_clean_handle_teardown(self):
        self.existing['meta'] = b'\0\xff\n'
        header = dict(op='read', path='D:/private/meta', maxBytes=3, size=0)
        source = BytesIO(json.dumps(header).encode() + b'\n')
        destination = BytesIO()
        flags = SimpleNamespace(isolated=1, no_site=1)
        with patch('files.WINDOWS', True), patch.object(files.os.path, 'isreserved', return_value=False, create=True), \
                patch.multiple(sys, argv=['files.py', '--private'], flags=flags, dont_write_bytecode=True,
                               stdin=SimpleNamespace(buffer=source), stdout=SimpleNamespace(buffer=destination)):
            files._private_main()
            self.assertEqual(self.kernel.CloseHandle.call_count, 4)
            line, payload = destination.getvalue().split(b'\n', 1)
            self.assertEqual(json.loads(line), dict(sid=self.storage.sid, present=True, size=3))
            self.assertEqual(payload, b'\0\xff\n')
            source.seek(0)
            destination.seek(0)
            destination.truncate()
            self.adv.GetSecurityInfo.side_effect = None
            self.adv.GetSecurityInfo.return_value = 5
            with self.assertRaises(Refusal):
                files._private_main()
            self.assertEqual(destination.getvalue(), b'')
            self.assertEqual(self.kernel.CloseHandle.call_count, 7)
            flags.isolated = 0
            with self.assertRaises(Refusal):
                files._private_main()

    def test_volume_requires_persistent_acls_even_for_creation(self):
        for self.fs, self.flags in [('FAT', 8), ('FAT32', 8), ('exFAT', 8), ('NTFS', 0), ('', 8)]:
            with self.subTest(fs=self.fs), self.assertRaises(Refusal):
                self.run_op('mkdir', 'C:/new')
        self.nt.NtCreateFile.assert_not_called()

    def test_null_empty_invalid_or_foreign_acl_and_unknown_ace_fail_closed(self):
        self.dacl = None
        with self.assertRaises(Refusal):
            self.run_op(maxBytes=3)
        self.dacl = (c.c_uint16 * 4)()
        self.adv.IsValidAcl.return_value = False
        with self.assertRaises(Refusal):
            self.run_op(maxBytes=3)
        self.adv.IsValidAcl.return_value = True
        owner = self.aces[0]
        for self.aces in [[], [(0, 8, 1, 1)], [(0, 0, 0, 1)], [owner, (5, 0, 1, 1)],
                          *[[owner, (0, 16, mask, 2)] for mask in (
                              1, 2, 4, 0x40, 0x10000, 0x40000, 0x80000, 0x40000000, 0x10000000)]]:
            with self.subTest(aces=self.aces), self.assertRaises(Refusal):
                self.run_op(maxBytes=3)
        self.owner, self.aces = 2, [owner]
        with self.assertRaises(Refusal):
            self.run_op(maxBytes=3)
        self.kernel.ReadFile.assert_not_called()

    def test_reparse_ancestor_leaf_and_hard_links_stop_before_io(self):
        for self.reparse, self.links in [('root', 1), ('private', 1), ('meta', 1), (None, 2), (None, 0)]:
            with self.assertRaises(Refusal):
                self.run_op(maxBytes=10)
            with self.assertRaises(Refusal):
                self.run_op('write', replace=True, data=b'unsafe')
        self.kernel.ReadFile.assert_not_called()
        self.kernel.WriteFile.assert_not_called()

    def test_exclusive_directory_and_idempotent_file_creation_use_protected_descriptors(self):
        self.run_op('mkdir', 'C:/new')
        with self.assertRaises(Refusal):
            self.run_op('mkdir', 'C:/new')
        self.run_op('ensure', kind='file')
        self.run_op('ensure', 'C:/new/child', kind='file')
        self.assertEqual(self.existing['meta'], b'abc')
        self.assertEqual(self.existing['child'], b'')
        self.assertEqual(self.descriptors[0], 'O:S-1-5-21-1D:P(A;OICI;FA;;;S-1-5-21-1)')
        self.assertEqual(self.descriptors[-1], 'O:S-1-5-21-1D:P(A;;FA;;;S-1-5-21-1)')
        self.run_op('verify', 'C:/new', kind='directory')
        with self.assertRaises(Refusal):
            self.run_op('verify', 'C:/new', kind='file')

    def test_pinned_atomic_publication_preserves_old_bytes_on_collision_and_flush_failure(self):
        with self.assertRaises(Refusal):
            self.run_op('write', data=b'cannot overwrite')
        self.assertEqual(self.existing['meta'], b'abc')
        self.assertEqual(self.renames, [(12, 11, 'meta', 0)])
        self.assertEqual(self.kernel.SetFileInformationByHandle.call_args.args[:2], (12, 4))
        self.kernel.FlushFileBuffers.return_value = 0
        with self.assertRaises(Refusal):
            self.run_op('write', replace=True, data=b'incomplete')
        self.assertEqual(self.existing['meta'], b'abc')
        self.assertEqual(len(self.renames), 1)
        self.kernel.FlushFileBuffers.return_value = 1
        self.run_op('write', replace=True, data=b'new')
        handle, parent, name, flags = self.renames[-1]
        self.assertEqual((self.handles[parent], name, flags), ('private', 'meta', 3))
        self.assertEqual(self.kernel.WriteFile.call_args.args[0], handle)
        self.assertEqual(self.kernel.FlushFileBuffers.call_args.args[0], handle)
        self.assertEqual(self.existing['meta'], b'new')
        self.run_op('write', 'C:/private/first', replace=True, data=b'first')
        self.assertEqual(self.renames[-1][-1], 0)
        self.assertEqual(self.existing['first'], b'first')

    def test_sqlite_siblings_are_pinned_and_orphans_do_not_provision_database(self):
        del self.existing['meta']
        self.assertEqual(self.run_op('sqlite'), (False, b''))
        self.existing['meta-wal'] = b'log'
        with self.assertRaises(Refusal):
            self.run_op('sqlite', create=True)
        self.assertNotIn('meta', self.existing)
        del self.existing['meta-wal']
        self.assertEqual(self.run_op('sqlite', create=True), (True, b''))
        self.assertEqual(self.existing['meta'], b'')
        for suffix in ('-wal', '-shm', '-journal'):
            self.reparse = 'meta' + suffix
            self.existing[self.reparse] = b'log'
            with self.assertRaises(Refusal):
                self.run_op('sqlite')
        self.reparse = None
        self.assertEqual(self.run_op('sqlite'), (True, b''))
        self.aces = [(0, 0, 0x1f01ff, 1)]
        with self.assertRaises(Refusal):
            self.run_op('sqlite')

    def test_sqlite_pin_retains_existing_and_new_siblings_until_release(self):
        self.existing['meta-wal'] = b'log'
        output = BytesIO()
        request = dict(path='D:/private/meta', sid=self.storage.sid, kind='sqlite')
        source = BytesIO(b'??')

        def check(_size):
            self.kernel.CloseHandle.assert_not_called()
            self.existing.update({'meta-shm': b'', 'meta-journal': b''})
            return source.read(1)

        files._pin(self.storage, request, SimpleNamespace(read=check), output)
        self.assertEqual(output.getvalue(), b'111')
        for suffix in ('-wal', '-shm', '-journal'):
            name = 'meta' + suffix
            handle, = [key for key, value in self.handles.items() if value == name]
            self.assertGreaterEqual(sum(call.args[0] == handle for call in self.adv.GetSecurityInfo.call_args_list), 2)
            self.assertTrue(all(share == 3 for _, entry, _, share, _ in self.opens if entry == name))
        self.stack.close()
        for handle in self.handles:
            self.kernel.CloseHandle.assert_any_call(handle)

    def test_broker_first_wal_switch_writes_the_verified_journal_before_unlink(self):
        self.check_wal_switch('PRAGMA busy_timeout=250')

    def test_ledger_first_wal_switch_writes_the_verified_journal_before_unlink(self):
        self.check_wal_switch('PRAGMA trusted_schema=OFF; PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL')

    def check_wal_switch(self, setup):
        self.existing['meta'] = b''
        root = self.enterContext(tempfile.TemporaryDirectory())
        path = Path(root) / 'meta'
        path.touch()
        journal = path.with_name('meta-journal')
        create = self.nt.NtCreateFile.side_effect
        pins = {}

        def open_file(*args):
            status = create(*args)
            if not status and args[2]._obj.name.contents.buffer == journal.name:
                handle = args[0]._obj.value
                if os.name == 'nt':
                    import _winapi
                    import msvcrt
                    native = _winapi.CreateFile(str(journal), 0x80000000, args[6], 0, 4, 0, 0)
                    fd = msvcrt.open_osfhandle(native, os.O_RDONLY)
                else:
                    fd = os.open(journal, os.O_RDONLY | os.O_CREAT, 0o600)
                pins[handle] = self.enterContext(os.fdopen(fd, 'rb'))
            return status

        def close(handle):
            if isinstance(handle, int) and handle in pins:
                pins[handle].close()
                if not journal.exists():
                    del self.existing[journal.name]

        self.nt.NtCreateFile.side_effect = open_file
        self.kernel.CloseHandle.side_effect = close
        output = BytesIO()

        def commands():
            with closing(sqlite3.connect(path)) as db:
                db.executescript(setup)
                self.assertEqual(db.execute('PRAGMA journal_mode').fetchone(), ('delete',))
                yield b'W'
                handle, = pins
                self.assertIn(handle, [call.args[0] for call in self.adv.GetSecurityInfo.call_args_list])
                self.assertEqual(self.descriptors[-1], 'O:S-1-5-21-1D:P(A;;FA;;;S-1-5-21-1)')
                self.assertEqual(self.opens[-1][1:4], ('meta-journal', 3, 7))
                self.assertEqual(os.fstat(pins[handle].fileno()).st_size, 0)
                self.assertEqual(db.execute('PRAGMA journal_mode=WAL').fetchone(), ('wal',))
                self.assertGreater(os.fstat(pins[handle].fileno()).st_size, 0)
                yield b'?'
                self.assertTrue(pins[handle].closed)
                self.assertFalse(journal.exists())
                db.execute('CREATE TABLE example (id INTEGER)')
                self.assertEqual(db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone(), (0, 0, 0))

        steps = self.enterContext(closing(commands()))
        files._pin(self.storage, dict(path='D:/private/meta', sid=self.storage.sid, kind='sqlite'),
                   SimpleNamespace(read=lambda _: next(steps, b'')), output)
        self.assertEqual(output.getvalue(), b'111')

    def test_sqlite_switch_rechecks_a_surviving_journal_and_rejects_replacement(self):
        self.existing['meta-journal'] = b'previous'
        output = BytesIO()
        info = self.kernel.GetFileInformationByHandle.side_effect

        def identify(handle, ptr):
            ptr._obj.index[0] = int(self.content[handle] == b'replacement')
            return info(handle, ptr)

        def commands():
            yield b'W'
            self.assertEqual(self.existing['meta-journal'], b'previous')
            self.existing['meta-journal'] = b'replacement'
            yield b'?'

        self.kernel.GetFileInformationByHandle.side_effect = identify
        steps = commands()
        with self.assertRaises(Refusal):
            files._pin(self.storage, dict(path='D:/private/meta', sid=self.storage.sid, kind='sqlite'),
                       SimpleNamespace(read=lambda _: next(steps, b'')), output)
        self.assertEqual(output.getvalue(), b'11')
        self.assertEqual([share for _, name, _, share, _ in self.opens if name == 'meta-journal'], [3, 7, 3])

    def test_sqlite_rejects_foreign_journal_or_inherited_parent_before_open(self):
        request = dict(path='D:/private/meta', sid=self.storage.sid, kind='sqlite')
        self.existing['meta-journal'] = b'foreign'
        security = self.adv.GetSecurityInfo.side_effect

        def inspect(handle, *args):
            self.owner = 2 if self.handles[handle] == 'meta-journal' else 1
            return security(handle, *args)

        self.adv.GetSecurityInfo.side_effect = inspect
        with self.assertRaises(Refusal):
            self.run_op('sqlite', create=True)
        for self.control, flags in [(0x1000, 3), (0, 3), (0x1000, 0x13)]:
            self.aces = [(0, flags, 0x1f01ff, 1)]
            output = BytesIO()
            source = Mock()
            with self.assertRaises(Refusal):
                files._pin(self.storage, request, source, output)
            self.assertEqual(output.getvalue(), b'')
            source.read.assert_not_called()
            self.assertEqual(self.handles[max(self.handles)], 'meta-journal' if flags == 3 and self.control else 'private')

    def test_sqlite_pin_refuses_new_reparse_before_acknowledging(self):
        output = BytesIO()

        def inject(_size):
            self.reparse = 'meta-journal'
            self.existing[self.reparse] = b''
            return b'?'

        with self.assertRaises(Refusal):
            files._pin(self.storage, dict(path='D:/private/meta', sid=self.storage.sid, kind='sqlite'),
                       SimpleNamespace(read=inject), output)
        self.assertEqual(output.getvalue(), b'1')

    def test_missing_is_distinct_from_access_denied_or_incomplete_read(self):
        self.kernel.ReadFile.side_effect = lambda *_: True
        with self.assertRaises(Refusal):
            self.run_op(maxBytes=3)
        create = self.nt.NtCreateFile.side_effect

        def denied(*args):
            if args[2]._obj.name.contents.buffer == 'private':
                return create(*args)
            return -1073741790  # STATUS_ACCESS_DENIED

        self.nt.NtCreateFile.side_effect = denied
        with self.assertRaises(Refusal):
            self.run_op('sqlite', create=True)
        with self.assertRaises(Refusal):
            self.run_op('write', replace=True, data=b'new')
        self.kernel.WriteFile.assert_not_called()

    def test_unsafe_names_and_oversize_reads_never_transfer_bytes(self):
        for path in ('relative', 'C:meta', '//host/share/meta', 'D:/../meta', 'D:/private/meta:ads',
                     'D:/private//meta', 'D:/private/meta.', 'D:/private/me\x00ta'):
            with self.assertRaises(Refusal):
                self.run_op(path=path, maxBytes=10)
        self.kernel.CreateFileW.assert_not_called()
        with self.assertRaises(Refusal):
            self.run_op(maxBytes=2)
        self.kernel.ReadFile.assert_not_called()


if __name__ == '__main__':
    unittest.main()
