import hashlib
from pathlib import Path
import runpy
import tempfile
import unittest

worker = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'src/backend.py'))


class MeshReadback(unittest.TestCase):
    def test_welding_preserves_exact_vertices_and_closed_indices(self):
        with tempfile.TemporaryDirectory() as directory:
            source, target = (Path(directory) / name for name in ('source.obj', 'mesh.obj'))
            source.write_text('v 0 0 -0.000000001\nv 1 0 0\nv 0 1 0\nv 1 0 0\nf 1 4 3\nf 1 2 4\n')
            counts, bounds, digest = worker['clean'](source, target)
            self.assertEqual(target.read_text(), 'v 0 0 -0.000000001\nv 1 0 0\nv 0 1 0\nf 1 2 3\n')
            self.assertEqual((counts['mergedVertices'], counts['removedRepeatedIndexFaces']), (1, 1))
            self.assertEqual(bounds, {'min': [0, 0, -0.000000001], 'max': [1, 1, 0]})
            self.assertEqual(digest, hashlib.sha256(target.read_bytes()).hexdigest())

    def test_collapsed_mesh_has_no_output(self):
        with tempfile.TemporaryDirectory() as directory:
            source, target = (Path(directory) / name for name in ('source.obj', 'mesh.obj'))
            source.write_text('v 0 0 0\nv 1 1 1\nv 2 2 2\nf 1 2 3\n')
            with self.assertRaisesRegex(worker['Rejection'], '^EMPTY_SURFACE$'):
                worker['clean'](source, target)
            self.assertFalse(target.exists())
