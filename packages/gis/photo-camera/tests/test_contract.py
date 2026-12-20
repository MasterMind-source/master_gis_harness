"""Check stored JPEG dimensions and EXIF coordinate evidence."""
import importlib.util
from hashlib import file_digest
from pathlib import Path
import shutil
import subprocess
import sys
import json
from tempfile import TemporaryDirectory
import unittest

from PIL import Image


spec = importlib.util.spec_from_file_location('camera_worker', Path(__file__).resolve().parents[1] / 'src/backend.py')
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class CameraContractTests(unittest.TestCase):
    def test_rejects_marker_only_file(self):
        with self.assertRaisesRegex(worker.Refusal, 'frame dimensions'):
            worker.jpeg_dimensions(b'\xff\xd8\xff\xd9')

    def test_requires_a_consistent_hemisphere(self):
        self.assertEqual(worker.signed_coordinate({'GPSLatitude': 31, 'GPSLatitudeRef': 'S'},
                                                  'GPSLatitude', 90, 'N', 'S'), -31)
        for row in ({'GPSLatitude': 31}, {'GPSLatitude': -31, 'GPSLatitudeRef': 'N'}):
            self.assertIsNone(worker.signed_coordinate(row, 'GPSLatitude', 90, 'N', 'S'))

    @unittest.skipUnless(shutil.which('exiftool'), 'ExifTool is required')
    def test_real_jpeg_exif_readback(self):
        exiftool = shutil.which('exiftool')
        with TemporaryDirectory() as folder:
            root = Path(folder)
            path = root / 'input.jpg'
            Image.new('RGB', (20, 14)).save(path)
            subprocess.run([exiftool, '-overwrite_original', '-GPSLatitude=31.5', '-GPSLatitudeRef=S',
                            '-GPSLongitude=16.25', '-GPSLongitudeRef=W', '-FocalLength=35', str(path)],
                           check=True, capture_output=True)
            with path.open('rb') as source, Path(exiftool).open('rb') as executable:
                source_digest = file_digest(source, 'sha256').hexdigest()
                executable_digest = file_digest(executable, 'sha256').hexdigest()
            version = subprocess.check_output([exiftool, '-ver'], text=True).strip()
            args = dict(images=[dict(path=path.name, imageId='fixture')], cameraModelRef=None, controlDatasetRef=None,
                        limits=dict(maxBytes=2**20, timeoutMs=20000))
            job = dict(args=args, root=str(root), executable=exiftool, executableSha256=executable_digest,
                       sessionId='s', callId='c', version=version)
            job_path = root / 'request.json'
            job_path.write_text(json.dumps(job))
            reply = subprocess.check_output([sys.executable, '-IB', spec.origin, str(job_path)], cwd=root, text=True)
            inspection = json.loads(reply)
            self.assertEqual(inspection['status'], 'SUCCEEDED', inspection)
            self.assertEqual(inspection['images'][0]['source']['sha256'], source_digest)
            self.assertIsNone(inspection['images'][0]['camera_model']['parameters'])
            result = inspection['images'][0]['metadata']
            self.assertEqual(worker.jpeg_dimensions(path.read_bytes()), (20, 14))
            self.assertEqual((result['width_px'], result['height_px']), (20, 14))
            self.assertEqual(result['focal_length_mm'], 35)
            self.assertEqual(result['gps_raw']['latitude'], -31.5)
            self.assertEqual(result['gps_raw']['longitude'], -16.25)
            self.assertIsNone(result['gps_raw']['map_datum'])
            with path.open('rb') as source:
                self.assertEqual(file_digest(source, 'sha256').hexdigest(), source_digest)
