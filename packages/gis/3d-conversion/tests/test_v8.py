import hashlib
from pathlib import Path
import runpy
import tempfile
import unittest

worker = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'src/backend.py'))


class SurfaceReadback(unittest.TestCase):
    def test_decode_emitted_glb_and_reject_geometry_mismatch(self):
        from osgeo import gdal, osr
        import numpy as np

        osr.UseExceptions()
        old_cwd = Path.cwd()
        with tempfile.TemporaryDirectory() as directory:
            import os
            os.chdir(directory)
            try:
                Path('input').mkdir()
                Path('out').mkdir()
                path = Path('input/surface.tif')
                srs = osr.SpatialReference()
                srs.ImportFromEPSG(32618)
                with gdal.GetDriverByName('GTiff').Create(str(path), 2, 2, 1, gdal.GDT_Float64) as surface:
                    surface.SetSpatialRef(srs)
                    surface.SetGeoTransform((500000, 1.1, 0, 4500000, 0, -2))
                    band = surface.GetRasterBand(1)
                    band.SetUnitType('m')
                    band.WriteArray(np.array([[8, 9], [10, 11]]))
                job = dict(surface=dict(id='grid', revision=hashlib.sha256(path.read_bytes()).hexdigest(),
                                        heightReference='NAVD88'),
                           receipt=dict(call_id='c', session_id='s'),
                           limits=dict(maxOutputBytes=50000, maxVertices=20, maxTriangles=20))
                points, faces, origin, crs, stride, coordinate_error, unit_source = worker['surface_mesh'](job)
                self.assertEqual((origin, crs, stride), ([500000.55, 4499999, 8], 'EPSG:32618', 1))
                self.assertEqual((len(points), len(faces)), (4, 2))
                self.assertGreater(coordinate_error, 0)
                self.assertEqual(unit_source, 'band')
                with gdal.Open(str(path), gdal.GA_Update) as surface:
                    surface.GetRasterBand(1).SetUnitType('ft')
                job['surface']['revision'] = hashlib.sha256(path.read_bytes()).hexdigest()
                with self.assertRaisesRegex(worker['Refusal'], '^UNSUPPORTED_SCHEMA$'):
                    worker['surface_mesh'](job)
            finally:
                os.chdir(old_cwd)

    def test_glb_readback_checks_every_coordinate_and_index(self):
        import json
        import struct

        doc = {'asset': {'version': '2.0'}}
        descriptor = json.dumps(doc).encode()
        descriptor += b' ' * (-len(descriptor) % 4)
        geom = struct.pack('<3f3I', 1, 2, 3, 0, 0, 0)
        chunks = (struct.pack('<I4s', len(descriptor), b'JSON') + descriptor
                  + struct.pack('<I4s', len(geom), b'BIN\0') + geom)
        glb = struct.pack('<4sII', b'glTF', 2, len(chunks) + 12) + chunks
        worker['check_surface_glb'](glb, doc, [(1, 2, 3)], [(0, 0, 0)])
        with self.assertRaisesRegex(worker['Refusal'], '^QC_FAILED$'):
            worker['check_surface_glb'](glb, doc, [(1, 2, 3)], [(0, 1, 2)])


class PackageReceiptCompatibility(unittest.TestCase):
    def test_accepts_legacy_and_checked_receipts_and_refuses_changed_fact(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            mesh = worker['Mesh']([(0, 0, 0), (1, 0, 0), (0, 1, 0)], [(0, 1, 2)], 'double', {}, [])
            frame = dict(frame_kind='LOCAL_UNREFERENCED', horizontal_crs=None,
                         vertical_reference=dict(kind='UNKNOWN', datum=None))
            for member in ('model.json', 'geometry.bin', 'mapping.json'):
                (path / member).write_text('fixture')
            worker['write_json'](path / 'losses.json', worker['loss_doc'](mesh, frame, 'three_d_model_1'))
            worker['write_json'](path / 'qc.json', dict(schema='PASS', geometry_readback='PASS',
                scientific='UNVERIFIED', coordinate_error_m=0, codec_error_m=0, package_error_m=0,
                limitations=[], counts=dict(vertices=3, triangles=1, objects=1)))
            files = [worker['identity'](path / name) for name in worker['ARTIFACTS'] if name != 'receipt.json']
            hashes = {entry['name']: entry['sha256'] for entry in files}
            revision = hashes['model.json']
            receipt = dict(schema_version='1', tool_id='three_d.convert', plugin_version='0.1.0',
                           call_id='call', session_id='session', created_at='', source={}, target_format='three_d_model_1',
                           limits={}, backend={}, model_revision=revision, artifacts=files)
            worker['write_json'](path / 'receipt.json', receipt)
            worker['check_input_package'](path, mesh, frame, hashes, revision)
            facts = [dict(name=name, value=value, unit=name, definition='Round-trip model ' + name,
                          formulaVersion='1', sourceField='counts.' + name, readbackHash=revision)
                     for name, value in [('vertices', 3), ('triangles', 1)]]
            receipt.update(receiptVersion='gis.receipt.v2', verifiedFacts=facts,
                           output=dict(path='runs/model/model.json', sha256=revision, sizeBytes=7),
                           deliveryCard='vertices=3 vertices (Round-trip model vertices)\n'
                                        'triangles=1 triangles (Round-trip model triangles)')
            worker['write_json'](path / 'receipt.json', receipt)
            worker['check_input_package'](path, mesh, frame, hashes, revision)
            facts[0]['value'] = 4
            worker['write_json'](path / 'receipt.json', receipt)
            with self.assertRaisesRegex(worker['Refusal'], '^QC_FAILED$'):
                worker['check_input_package'](path, mesh, frame, hashes, revision)
