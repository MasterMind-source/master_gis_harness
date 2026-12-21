"""Windows NTFS identity and OCI command checks without a running engine."""
import os
from pathlib import Path, PureWindowsPath
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'host'))
from files import Refusal, version
from runner import command


class WindowsHost(unittest.TestCase):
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


if __name__ == '__main__':
    unittest.main()
