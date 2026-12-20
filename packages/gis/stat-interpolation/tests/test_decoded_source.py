"""Exercise GDAL's GeoParquet reader with the same point and value rules as IDW."""
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest

from osgeo import gdal, ogr, osr

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'src'))
from files import Refusal
from interpolate import read_samples

gdal.UseExceptions()


class DecodedSourceTests(unittest.TestCase):
    def test_geoparquet_points_preserve_projected_coordinates_and_numeric_values(self):
        with TemporaryDirectory() as tmp:
            path = Path(tmp) / 'points.parquet'
            driver = gdal.GetDriverByName('Parquet')
            dataset = driver.Create(str(path), 0, 0, 0, gdal.GDT_Unknown)
            crs = osr.SpatialReference()
            crs.ImportFromEPSG(32610)
            layer = dataset.CreateLayer('points', crs, ogr.wkbPoint)
            layer.CreateField(ogr.FieldDefn('value', ogr.OFTReal))
            feature = ogr.Feature(layer.GetLayerDefn())
            feature.SetField('value', 2.5)
            feature.SetGeometry(ogr.CreateGeometryFromWkt('POINT (500000 5100000)'))
            layer.CreateFeature(feature)
            dataset.Close()
            request = dict(layer='points', valueField='value', crs='EPSG:32610', missingSentinels=[], missingPolicy='reject')
            rows, counts, _, evidence = read_samples(path, request, dict(maxSamples=16))
            self.assertEqual(rows, [(500000, 5100000, 2.5)])
            self.assertEqual(counts['valid'], 1)
            self.assertEqual(evidence['authority'], 'EPSG:32610')
            with self.assertRaises(Refusal):
                read_samples(path, dict(request, layer='unrelated'), dict(maxSamples=16))
