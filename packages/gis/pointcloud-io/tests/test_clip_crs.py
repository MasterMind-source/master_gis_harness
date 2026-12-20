"""Crop bounds use the staged point-cloud CRS."""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
from backend import Refusal, main


class ClipCrsTest(unittest.TestCase):
    def test_matching_crs_clips_and_mismatched_crs_publishes_nothing(self):
        with tempfile.TemporaryDirectory(prefix='pointcloud-clip-crs-') as directory:
            root = Path(directory)
            pipeline = [
                {'type': 'readers.faux', 'count': 2, 'mode': 'ramp', 'bounds': '([0,10],[0,10],[0,5])'},
                {'type': 'writers.las', 'filename': str(root / 'cloud.las'), 'a_srs': 'EPSG:4326'},
            ]
            subprocess.run(['/usr/bin/pdal', 'pipeline', '--stdin'], input=json.dumps(pipeline),
                           text=True, capture_output=True, check=True)
            request = {'operation': 'clip', 'input': 'cloud.las', 'output_dir': 'clip',
                       'bounds': [-1, -1, 5, 5], 'bounds_crs': 'EPSG:32618'}
            job = {'request': request, 'root': directory, 'pdalBinary': '/usr/bin/pdal',
                   'sessionId': 'session', 'callId': 'call',
                   'limits': {'maxFileBytes': 1 << 20, 'maxPoints': 10, 'maxOutputBytes': 1 << 20}}
            with self.assertRaises(Refusal) as error:
                main(job)
            self.assertEqual(error.exception.code, 'CRS_MISMATCH')
            self.assertFalse((root / 'clip').exists())

            request['bounds_crs'] = 'EPSG:4326'
            result = main(job)
            self.assertEqual(result['outputs'][0]['point_count'], 1)
            manifest = json.loads((root / 'clip' / 'manifest.json').read_text())
            self.assertEqual(manifest['outputs'], result['outputs'])


if __name__ == '__main__':
    unittest.main()
