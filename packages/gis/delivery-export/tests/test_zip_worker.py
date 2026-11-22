"""Read back the actual ZIP bytes written by the delivery worker."""

import base64
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import unittest
import zipfile


WORKER = Path(__file__).resolve().parents[1] / 'src' / 'zip-worker.py'
PNG = base64.b64decode(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jDt0AAAAASUVORK5CYII='
)


class ZipWorkerTest(unittest.TestCase):
    def run_worker(self, member, payload, digest=None):
        manifest = json.dumps({'entries': [{'packagePath': member}]})
        request = {
            'packagePath': member,
            'payload': base64.b64encode(payload).decode('ascii'),
            'sourceHash': digest if digest is not None else hashlib.sha256(payload).hexdigest(),
            'manifest': manifest,
        }
        result = subprocess.run(
            [sys.executable, '-I', '-B', str(WORKER)],
            input=json.dumps(request), capture_output=True, text=True, timeout=10,
        )
        return result, manifest

    def test_fixed_members_preserve_payload_and_manifest_bytes(self):
        for member, payload in [('data/source.gpkg', b'SQLite format 3\0payload'), ('map/map.png', PNG)]:
            with self.subTest(member=member):
                result, manifest = self.run_worker(member, payload)
                self.assertEqual(result.returncode, 0, result.stderr)
                response = json.loads(result.stdout)
                archive = bytes.fromhex(response['zip'])
                self.assertEqual(hashlib.sha256(archive).hexdigest(), response['sha256'])
                with zipfile.ZipFile(io.BytesIO(archive)) as readback:
                    self.assertEqual(readback.namelist(), [member, 'manifest.json'])
                    self.assertEqual(readback.read(member), payload)
                    self.assertEqual(readback.read('manifest.json'), manifest.encode('utf-8'))
                    self.assertIsNone(readback.testzip())

    def test_refuses_unlisted_members(self):
        for member in ('../map.png', '/map/map.png', 'map/other.png', 'manifest.json'):
            with self.subTest(member=member):
                result, _ = self.run_worker(member, PNG)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn('unexpected payload member', result.stderr)
                self.assertEqual(result.stdout, '')

    def test_refuses_changed_payload(self):
        result, _ = self.run_worker('map/map.png', PNG, digest=hashlib.sha256(b'other').hexdigest())
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('source SHA-256 mismatch', result.stderr)
        self.assertEqual(result.stdout, '')

class MultiZipWorkerTest(ZipWorkerTest):
    def test_png_multi_has_fixed_order_and_all_receipts(self):
        entries = [
            ('map/map.png', PNG),
            ('data/zones.gpkg', b'SQLite format 3\0' + b'x' * 100),
            ('data/zonal-statistics.json', b'{"values":[1]}'),
            ('map/style.json', b'{"schemaVersion":1}'),
        ]
        manifest = '{}'
        request = {'mode': 'png-multi', 'entries': [
            {'packagePath': path, 'payload': base64.b64encode(data).decode(),
             'sha256': hashlib.sha256(data).hexdigest(), 'sizeBytes': len(data)}
            for path, data in entries], 'manifest': manifest}
        result = subprocess.run([sys.executable, '-I', '-B', str(WORKER)], input=json.dumps(request), capture_output=True, text=True)
        self.assertEqual(result.returncode, 0, result.stderr)
        archive = zipfile.ZipFile(io.BytesIO(bytes.fromhex(json.loads(result.stdout)['zip'])))
        self.assertEqual(archive.namelist(), ['map/map.png', 'data/zones.gpkg', 'data/zonal-statistics.json', 'map/style.json', 'manifest.json'])

    def test_png_multi_rejects_missing_style(self):
        request = {'mode': 'png-multi', 'entries': [{'packagePath': 'map/map.png', 'payload': base64.b64encode(PNG).decode(), 'sha256': hashlib.sha256(PNG).hexdigest()}], 'manifest': '{}'}
        result = subprocess.run([sys.executable, '-I', '-B', str(WORKER)], input=json.dumps(request), capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('unexpected payload member set', result.stderr)
