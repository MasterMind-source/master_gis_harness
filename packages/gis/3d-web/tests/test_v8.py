import json
from pathlib import Path
import runpy
import struct
import tempfile
import unittest

worker = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'src/backend.py'))


def triangle_glb(translation):
    model = {
        'asset': {'version': '2.0'}, 'scene': 0, 'scenes': [{'nodes': [0]}],
        'nodes': [{'translation': [translation, 0, 0], 'children': [1]},
                  {'mesh': 0, 'translation': [4, -7, 8]}],
        'meshes': [{'primitives': [{'attributes': {'POSITION': 0}}]}],
        'buffers': [{'byteLength': 36}], 'bufferViews': [{'buffer': 0, 'byteLength': 36}],
        'accessors': [{'bufferView': 0, 'componentType': 5126, 'count': 3, 'type': 'VEC3'}],
    }
    doc = json.dumps(model).encode()
    doc += b' ' * (-len(doc) % 4)
    positions = struct.pack('<9f', 0, 0, 0, 2, 0, 0, 0, 0, 3)
    chunks = struct.pack('<I4s', len(doc), b'JSON') + doc + struct.pack('<I4s', 36, b'BIN\0') + positions
    return struct.pack('<4sII', b'glTF', 2, 12 + len(chunks)) + chunks


class ViewerBounds(unittest.TestCase):
    def test_applies_ancestral_translation_before_checking_bounds(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'model.glb'
            path.write_bytes(triangle_glb(10))
            counts, bounds = worker['inspect'](path)
            self.assertEqual(counts, {'primitives': 1, 'vertices': 3, 'triangles': 1})
            self.assertEqual(bounds, {'minM': [14, -7, 8], 'maxM': [16, -7, 11]})
            path.write_bytes(triangle_glb(worker['LIMITS']['maxLocalPositionM'] - 4))
            with self.assertRaisesRegex(worker['Rejection'], '^BUDGET_EXCEEDED$'):
                worker['inspect'](path)
