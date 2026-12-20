import json
from pathlib import Path
import runpy
import struct
import tempfile
import unittest

worker = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'src/backend.py'))


def triangle_glb():
    model = {
        'asset': {'version': '2.0'}, 'scene': 0, 'scenes': [{'nodes': [0]}],
        'nodes': [{'mesh': 0}], 'meshes': [{'primitives': [{'attributes': {'POSITION': 0}}]}],
        'buffers': [{'byteLength': 36}], 'bufferViews': [{'buffer': 0, 'byteLength': 36}],
        'accessors': [{'bufferView': 0, 'componentType': 5126, 'count': 3, 'type': 'VEC3',
                       'min': [0, 0, 0], 'max': [2, 0, 3]}],
    }
    doc = json.dumps(model).encode()
    doc += b' ' * (-len(doc) % 4)
    positions = struct.pack('<9f', 0, 0, 0, 2, 0, 0, 0, 0, 3)
    chunks = struct.pack('<I4s', len(doc), b'JSON') + doc + struct.pack('<I4s', 36, b'BIN\0') + positions
    return struct.pack('<4sII', b'glTF', 2, 12 + len(chunks)) + chunks


class TileBounds(unittest.TestCase):
    def test_tile_transform_is_included_in_content_extents(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'content').mkdir()
            uri = 'content/a.glb'
            (root / uri).write_bytes(triangle_glb())
            transform = list(worker['IDENTITY'])
            transform[12] = 15
            tile = dict(refine='REPLACE', geometricError=0, transform=transform, content={'uri': uri},
                        boundingVolume={'box': [1, -1.5, 0, 1, 0, 0, 0, 1.5, 0, 0, 0, 1]})
            manifest = dict(asset={'version': '1.1'}, geometricError=0, root=tile)
            path = root / 'tileset.json'
            path.write_text(json.dumps(manifest))
            counts, rows = worker['validate'](root, {uri})
            self.assertEqual((counts['triangles'], counts['maxBoundsOverrunM']), (1, 0))
            self.assertEqual((rows[0]['minM'], rows[0]['maxM']), ((15, -3, 0), (17, 0, 0)))
            transform[12] = worker['LIMITS']['maxAbsCoordinateM']
            path.write_text(json.dumps(manifest))
            with self.assertRaisesRegex(worker['Rejection'], '^BOUNDS_MISMATCH$'):
                worker['validate'](root, {uri})
