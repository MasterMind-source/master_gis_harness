"""Verify the scientific worker's GeoParquet staging into the audited native table format."""
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

import geopandas as gpd
from pyarrow import parquet
from shapely.geometry import box

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
from parquet import stage


class DecodedSourceTests(unittest.TestCase):
    def test_stage_polygon_columns_for_the_registered_layer(self):
        with TemporaryDirectory() as tmp:
            source = Path(tmp) / 'polygon.parquet'
            target = Path(tmp) / 'source.gpkg'
            frame = gpd.GeoDataFrame({'key': ['first', 'second'], 'score': [5, 9]},
                                     geometry=[box(0, 0, 1, 1), box(1, 0, 2, 1)], crs='EPSG:32610')
            frame.to_parquet(source)
            request = dict(layer='areas', id='key', value='score', maxFeatures=2)
            stage(source, target, request)
            result = gpd.read_file(target, layer='areas')
            self.assertTrue(result.equals(frame))
            with self.assertRaisesRegex(ValueError, 'feature budget'):
                stage(source, target, dict(request, maxFeatures=1))
            table = parquet.read_table(source).replace_schema_metadata(None)
            parquet.write_table(table, source)
            with self.assertRaisesRegex(ValueError, 'Use GeoParquet'):
                stage(source, target, request)
