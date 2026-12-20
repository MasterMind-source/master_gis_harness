from pathlib import Path
import runpy
import struct
import unittest

worker = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'src/backend.py'))


class SceneGeometry(unittest.TestCase):
    def test_decodes_positions_and_checks_referenced_indices(self):
        data = struct.pack('<9f3H', 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 2)
        meshes = [{'primitives': [{'attributes': {'POSITION': 0}, 'indices': 1}]}]
        model = {
            'accessors': [{'bufferView': 0, 'componentType': 5126, 'count': 3, 'type': 'VEC3'},
                          {'bufferView': 1, 'componentType': 5123, 'count': 3, 'type': 'SCALAR'}],
            'bufferViews': [{'buffer': 0, 'byteLength': 36}, {'buffer': 0, 'byteOffset': 36, 'byteLength': 6}],
        }
        worker['check_geometry'](meshes, model, data)
        for invalid in (data[:-2] + b'\x03\x00', struct.pack('<f', float('nan')) + data[4:], data[:-1]):
            with self.assertRaisesRegex(worker['Rejection'], '^INVALID_GLB$'):
                worker['check_geometry'](meshes, model, invalid)

    def test_camera_rejects_parallel_up(self):
        pose = dict(positionM=[0, 0, 0], targetM=[0, 0, 2], upHint=[0, 1, 0], verticalFovDeg=60)
        self.assertEqual(worker['camera'](pose)['forward'], [0, 0, 1])
        pose['upHint'] = [0, 0, 1]
        with self.assertRaisesRegex(worker['Rejection'], '^INVALID_CAMERA$'):
            worker['camera'](pose)
