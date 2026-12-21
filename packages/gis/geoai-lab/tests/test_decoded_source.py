"""Read digest-bound GeoParquet and XY Parquet inputs for a tabular scaffold."""
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

import geopandas as gpd
import pyarrow as pa
from pyarrow.parquet import write_table
from shapely.geometry import Point

from gis_geoai_kit.tabular import _development_values, _load_table


class DecodedSourceTests(unittest.TestCase):
    def test_tables_resolve_to_spatial_samples(self):
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'assets').mkdir()
            source = root / 'assets/table.parquet'
            values = dict(id=['a', 'b'], slope=[0.5, 1.0], label=[0, 1])
            frame = gpd.GeoDataFrame(values, geometry=[Point(1, 3), Point(2, 4)], crs='EPSG:32610')
            frame.to_parquet(source)
            config = dict(inputPath='assets/table.parquet', artifactKind='geoparquet',
                          inputSha256=sha256(source.read_bytes()).hexdigest(), features=['slope'], target='label')
            geo = _load_table(root, config)
            self.assertEqual(geo['samples'][0]['geometry']['coordinates'], (1, 3))
            write_table(pa.table(dict(values, x=[1, 2], y=[3, 4])), source)
            with self.assertRaisesRegex(ValueError, 'SHA-256 differs'):
                _load_table(root, config)
            pin = sha256(source.read_bytes()).hexdigest()
            with self.assertRaisesRegex(ValueError, 'kind differs'):
                _load_table(root, dict(config, inputSha256=pin))
            plain = _load_table(root, dict(config, inputSha256=pin, artifactKind='parquet',
                                coordinates=dict(x='x', y='y', crs='EPSG:32610')))
            self.assertEqual(plain['samples'][1]['geometry']['coordinates'], geo['samples'][1]['geometry']['coordinates'])
            self.assertNotIn("properties", plain["samples"][1])
            plan = dict(train=[dict(id="b")], val=[], test=[dict(id="a")])
            self.assertEqual(_development_values(plain, dict(config, task="classification"), plan),
                             {"b": ([1.0], 1)})
