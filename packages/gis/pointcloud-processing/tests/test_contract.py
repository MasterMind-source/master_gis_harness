"""Verify point attributes and explicit unknown coordinate metadata through PDAL."""
from hashlib import sha256
import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest


PACKAGE = Path(__file__).resolve().parents[1]


@unittest.skipUnless(all(shutil.which(name) for name in ('node', 'pdal', 'setpriv', 'enosys')),
                     'Node and the pinned PDAL runtime are required')
class FilterTests(unittest.TestCase):
    def test_real_subset_preserves_records_and_coordinate_encoding(self):
        with TemporaryDirectory() as folder:
            root = Path(folder) / 'workspace'
            private = Path(folder) / 'private'
            root.mkdir()
            private.mkdir()
            source = root / 'src.las'
            subprocess.run(['node', str(PACKAGE / 'tests/fixture.mjs'), str(source)], check=True)
            source_bytes = source.read_bytes()
            args = dict(input=source.name, output='out.las', dimension='Z', minimum=2, maximum=5)
            job = dict(request=args, root=str(root), identity=dict(sessionId='session', callId='call'),
                       maxFileBytes=2**20, maxPoints=100, timeoutMs=30000)
            path = private / 'job.json'
            path.write_text(json.dumps(job))
            reply = subprocess.run([sys.executable, '-IB', str(PACKAGE / 'src/backend.py'), str(path)],
                                   cwd=private, capture_output=True, text=True, check=True, timeout=30)
            result = json.loads(reply.stdout)
            self.assertEqual(result.get('qc'), 'VERIFIED_READBACK', result)
            self.assertEqual(result['pointSchema'], {
                'format': 'LAS_1_2_FORMAT_0', 'crs': None, 'coordinateUnit': None,
                'scale': [0.01] * 3, 'offset': [0.0] * 3,
            })
            self.assertEqual((result['output']['pointCount'], result['removed']), (2, 2))
            filtered = (root / args['output']).read_bytes()
            self.assertEqual(filtered[227:], source_bytes[247:287])
            self.assertEqual(result['output']['sha256'], sha256(filtered).hexdigest())

            malformed = bytearray(source_bytes)
            malformed[100] = 1
            source.write_bytes(malformed)
            args['output'] = 'invalid.las'
            path.write_text(json.dumps(job))
            (private / 'input.las').unlink()
            reply = subprocess.run([sys.executable, '-IB', str(PACKAGE / 'src/backend.py'), str(path)],
                                   cwd=private, capture_output=True, text=True, check=True, timeout=30)
            self.assertEqual(json.loads(reply.stdout)['error'], 'FORMAT_UNSUPPORTED')
            self.assertFalse((root / args['output']).exists())
