"""Exercise the actual private descriptor worker without an application host."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
import zipfile

path = Path(__file__).resolve().parents[1] / 'src' / 'zip-worker.py'
spec = importlib.util.spec_from_file_location('worker', path)
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


def request(items, version='single-v1'):
    entries = [dict(packagePath=name, sizeBytes=size, sha256='0' * 64) for name, size in items]
    manifest = dict(schemaId='gis-harness/delivery-manifest', schemaVersion=1, version=version,
                    entries=entries, qc='unverified')
    return dict(entries=entries, version=version, used=0, limit=worker.OP, manifest=json.dumps(manifest))


class ZipTest(unittest.TestCase):
    def test_boundary(self):
        names = worker.ORDER['png-multi-v1'][0]
        job = request(zip(names, [worker.FILE, worker.FILE - 2, 1, 1]), 'png-multi-v1')
        job['used'] = worker.OP
        self.assertEqual(worker.validate(job)[1], worker.OP)
        for change in [dict(limit=worker.OP - 1), dict(used=worker.OP + 1), dict(version='unknown')]:
            with self.assertRaises(ValueError):
                worker.validate({**job, **change})
        with self.assertRaisesRegex(ValueError, 'single'):
            worker.validate(request([('data/source.gpkg', worker.FILE + 1)]))

    def test_order(self):
        names = worker.ORDER['png-multi-v1'][0]
        for values in [names[::-1], names[:-1], names + ['a'], names[:3] + names[:1]]:
            with self.assertRaisesRegex(ValueError, 'member'):
                worker.validate(request([(x, 1) for x in values], 'png-multi-v1'))
        for path in ['../map.png', '/map/map.png', 'map/other.png', 'manifest.json', 'data/source.tif']:
            with self.assertRaisesRegex(ValueError, 'member'):
                worker.validate(request([(path, 1)]))

    def test_mixed(self):
        names = ['data/source.gpkg', 'map/map.png']
        for bad in [names[::-1], names + ['extra'], ['../source.gpkg', names[1]], names[:1]]:
            with self.assertRaisesRegex(ValueError, 'member'):
                worker.validate(request([(x, 1) for x in bad], 'bundle-mixed-v1'))
        with self.assertRaisesRegex(ValueError, 'single'):
            worker.validate(request([(names[0], worker.FILE + 1), (names[1], 1)], 'bundle-mixed-v1'))
        job = request([(name, 1) for name in names], 'bundle-mixed-v1')
        job['report'] = json.dumps({'schema': 'gis-delivery-report-v1'})
        meta = json.loads(job['manifest'])
        meta['entries'].append(dict(packagePath='report.json', sizeBytes=len(job['report']), sha256='0'*64))
        job['manifest'] = json.dumps(meta)
        with self.assertRaisesRegex(ValueError, 'report binding'):
            worker.validate(job)

    def test_bytes(self):
        for name in ['map/map.png', 'data/source.gpkg']:
            for changed in [True, False]:
                with tempfile.NamedTemporaryFile() as f, tempfile.TemporaryFile() as dest:
                    data = bytes(range(256)) * 257
                    f.write(data)
                    f.flush()
                    job = request([(name, len(data))])
                    m = json.loads(job['manifest'])
                    if not changed:
                        job['entries'][0]['sha256'] = m['entries'][0]['sha256'] = hashlib.sha256(data).hexdigest()
                    job['entries'][0].update(fd=f.fileno(), identity=worker.signature(os.fstat(f.fileno())))
                    job.update(action='build', manifest=json.dumps(m), archive=dest.fileno(), end=time.monotonic() + 10)
                    run = subprocess.run([sys.executable, '-I', '-B', str(path)], input=json.dumps(job),
                                         capture_output=True, text=True, timeout=10)
                    if changed:
                        self.assertNotEqual(run.returncode, 0)
                        self.assertIn('source SHA-256 mismatch', run.stderr)
                        self.assertFalse(run.stdout)
                        continue
                    self.assertEqual(run.returncode, 0, run.stderr)
                    self.assertEqual(json.loads(run.stdout)['sha256'], hashlib.file_digest(dest, 'sha256').hexdigest())
                    with zipfile.ZipFile(dest) as z:
                        self.assertEqual(z.namelist(), [name, 'manifest.json'])
                        self.assertEqual(z.read(name), data)
                        self.assertEqual(z.read('manifest.json'), job['manifest'].encode())
                        self.assertIsNone(z.testzip())


if __name__ == '__main__':
    unittest.main()
