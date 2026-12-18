"""Offline checks on independent GeoJSON and rotated, world-referenced GeoTIFFs."""
import copy
import hashlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import numpy as np
import rasterio
from rasterio import Affine
from shapely.geometry import mapping

from validate_contract import corners, validate, verify


class SpatialContract(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.plan = dict(crs='EPSG:3857', guard_pixels=4, halo_pixels=2,
                         blocks=[], sources=[], tiles=[])
        for i, part in enumerate(('train', 'val', 'test')):
            self.plan['blocks'].append(dict(block_id=part, partition=part))
            self.plan['sources'].append(self.source(part, i*100))
            self.plan['tiles'].append(dict(tile_id=str(i), block_id=part, partition=part,
                                           source_id=part, window=[0, 0, 64, 64], padding=[3, 1, 2, 4]))

    def source(self, sid, offset, shift=0, epsg=3857):
        affine = Affine.translation(1000, 1000) * Affine.rotation(30) * Affine.scale(1, -1)
        affine *= Affine.translation(offset, 0)
        path = self.root / (sid + '.tif')
        labels = self.root / (sid + '.geojson')
        with rasterio.open(path, 'w', driver='GTiff', count=1, width=64, height=64,
                           crs=f'EPSG:{epsg}', transform=affine, dtype='uint8') as raster:
            raster.write(np.ones((1, 64, 64), dtype='uint8'))
        features = [dict(type='Feature', properties={},
                         geometry=mapping(corners(affine, (x+shift, 4, 4, 4)))) for x in (1, 20)]
        labels.write_text(json.dumps(dict(type='FeatureCollection', features=features,
                                          crs=dict(type='name', properties=dict(name='EPSG:3857')))))

        def spec(file):
            return dict(path=file.name, sha256=hashlib.sha256(file.read_bytes()).hexdigest())

        return dict(id=sid, image=spec(path), labels=dict(**spec(labels), crs='EPSG:3857'))

    def test_rotated_windows_same_local_origin_and_disjoint_global_locations(self):
        report = validate(self.root, self.plan)
        self.assertLess(report['roundtrip_max_px'], .5)
        self.assertEqual(report['split']['quarantined_objects'], ['test:0', 'train:0', 'val:0'])
        verify(report, copy.deepcopy(report))
        frozen = copy.deepcopy(report)
        frozen['split']['quarantined_objects'].pop()
        with self.assertRaisesRegex(ValueError, 'QUARANTINE'):
            verify(report, frozen)
        frozen = copy.deepcopy(report)
        frozen['split']['tiles'][0]['partition'] = 'test'
        with self.assertRaisesRegex(ValueError, 'FROZEN_SPLIT'):
            verify(report, frozen)

    def test_cross_image_overlap_and_guard(self):
        for offset, code in [(50, 'SPATIAL_OVERLAP'), (66, 'SPATIAL_LEAK')]:
            self.plan['sources'][1] = self.source('val', offset)
            with self.assertRaisesRegex(ValueError, code):
                validate(self.root, self.plan)

    def test_unaligned_and_misdeclared_labels(self):
        self.plan['sources'][1]['labels']['crs'] = 'EPSG:4326'
        with self.assertRaisesRegex(ValueError, 'LABEL_CRS'):
            validate(self.root, self.plan)
        self.plan['sources'][1] = self.source('val', 100, shift=70)
        with self.assertRaisesRegex(ValueError, 'LABEL_ALIGNMENT'):
            validate(self.root, self.plan)
        self.plan['sources'][1] = self.source('val', 100, epsg=32630)
        with self.assertRaisesRegex(ValueError, 'CRS_MISMATCH'):
            validate(self.root, self.plan)

    def test_invalid_links_blocks_and_windows(self):
        for code, target, key, value in [
            ('IMAGE_LINK', self.plan['sources'][0]['image'], 'sha256', '0'*64),
            ('BLOCK_GUARD', self.plan, 'guard_pixels', 1),
            ('BLOCK_SPLIT', self.plan['tiles'][1], 'block_id', 'train'),
            ('WINDOW', self.plan['tiles'][1], 'window', [1, 1, 64, 64]),
        ]:
            previous, target[key] = target[key], value
            with self.assertRaisesRegex(ValueError, code):
                validate(self.root, self.plan)
            target[key] = previous


if __name__ == '__main__':
    unittest.main()
