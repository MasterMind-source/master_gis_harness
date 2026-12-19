"""Export real multi-feature QGIS atlases and verify every reported file."""

import hashlib
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from xml.etree import ElementTree as ET

GIS = Path(__file__).resolve().parents[2]
for directory in (GIS / "map-atlas/src", GIS / "map-labeling/src", GIS / "map-layout/src", GIS / "map-styling/src"):
    sys.path.insert(0, str(directory))

from atlas_worker import create_layout, run_with_qgis
from label_worker import export_labels
from print_worker import load_layers
from safe_xml import Refusal, configure_qgis


class AtlasTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from qgis.core import Qgis
        cls.profile = TemporaryDirectory(prefix="gis-atlas-test-", dir="/tmp")
        cls.app = configure_qgis(Path(cls.profile.name), "/usr", Qgis.QGIS_VERSION)

    @classmethod
    def tearDownClass(cls):
        cls.app.exitQgis()
        cls.profile.cleanup()

    def setUp(self):
        self.scratch = TemporaryDirectory(prefix="gis-atlas-data-", dir="/tmp")
        self.addCleanup(self.scratch.cleanup)
        self.root = Path(self.scratch.name)
        self.out = self.root / "out"
        self.out.mkdir()
        shapes = []
        for fid, (x, rank, name) in enumerate(((0, 3, "One"), (3, 2, "Two"), (6, 1, "Three"))):
            ring = [[x, 0], [x + 1, 0], [x + 1, 1], [x, 1], [x, 0]]
            shapes.append({"type": "Feature", "id": fid, "geometry": {"type": "Polygon", "coordinates": [ring]},
                           "properties": {"rank": rank, "title": name}})
        (self.root / "coverage.geojson").write_text(json.dumps({"type": "FeatureCollection", "features": shapes}))
        self.layers = [{"id": "coverage", "title": "Coverage", "alias": "coverage.geojson"}]
        self.spec = {
            "coverageLayer": "coverage", "sortField": "rank", "filter": '"rank" < 3', "pageName": "'Page ' || \"title\"",
            "crs": "EPSG:3857", "page": {"width": 110, "height": 85, "dpi": 300},
            "main": {"x": 3, "y": 12, "width": 103, "height": 69, "layers": ["coverage"]},
            "index": {"x": 74, "y": 14, "width": 29, "height": 22, "layers": ["coverage"],
                      "extent": [-300000, -250000, 1200000, 350000]},
            "nameFrame": {"x": 3, "y": 2, "width": 59, "height": 10, "fontSize": 12},
            "scale": {"mode": "margin", "percent": 12}, "formats": ["png", "tiff", "geotiff", "pdf", "svg", "geopdf"],
        }

    def run_atlas(self, operation):
        return run_with_qgis({"operation": operation, "spec": self.spec, "layers": self.layers, "outputBytes": 48 * 2 ** 20},
                             self.root, self.out, self.root)

    def test_all_formats_polygon_pages_and_index(self):
        from osgeo import gdal
        from qgis.core import QgsProject
        project = QgsProject()
        layers = load_layers(self.layers, self.root, project)
        layout, primary, index, _ = create_layout(project, layers, self.spec)
        self.assertEqual(index.overviews().asList()[0].linkedMap().id(), primary.id())
        del layout, primary, index, layers
        project.clear()

        # Atlas pages can consume labeling QML emitted by map-labeling.
        layers = load_layers(self.layers, self.root, project)
        export_labels([{**self.layers[0], "obstacleWeight": 0,
                        "labels": {"field": "title", "placement": "polygon", "priority": 5, "spacingMm": 1,
                                   "sizePt": 10, "color": "#16213a"}}], layers, self.root, self.root)
        project.clear()
        self.layers[0]["labelingAlias"] = "labels-coverage.qml"

        planned = self.run_atlas("plan")["pages"]
        self.assertEqual(list(self.out.iterdir()), [])
        self.assertEqual([(r["featureId"], r["pageName"]) for r in planned], [("2", "Page Three"), ("1", "Page Two")])
        if not (driver := gdal.GetDriverByName("PDF")) or not driver.GetMetadataItem("DMD_OPENOPTIONLIST"):
            with self.assertRaises(Refusal) as failure:
                self.run_atlas("export")
            self.assertEqual(failure.exception.code, "GEOPDF_UNAVAILABLE")
            self.spec["formats"].remove("geopdf")

        reply = self.run_atlas("export")
        manifest = json.loads(reply["manifest"])
        self.assertEqual(reply["manifest"], (self.out / "atlas.json").read_text())
        self.assertEqual([(r["pageIndex"], r["featureId"]) for r in manifest["pages"]], [(1, "2"), (2, "1")])
        self.assertTrue(manifest["overview"])
        self.assertEqual(len(list(self.out.iterdir())), 1 + 2 * len(self.spec["formats"]))
        magic = {"png": b"\x89PNG\r\n\x1a\n", "tiff": b"II*\x00", "geotiff": b"II*\x00",
                 "pdf": b"%PDF-", "geopdf": b"%PDF-"}
        for row in manifest["pages"]:
            for entry in row["files"]:
                content = (self.out / entry["file"]).read_bytes()
                kind = entry["format"]
                self.assertGreater(entry["bytes"], 100)
                self.assertEqual(entry["bytes"], len(content))
                self.assertEqual(entry["sha256"], hashlib.sha256(content).hexdigest())
                if kind in magic:
                    self.assertTrue(content.startswith(magic[kind]))
                if kind == "svg":
                    root = ET.fromstring(content)
                    ns = "{http://www.w3.org/2000/svg}"
                    self.assertTrue(list(root.iter(ns + "path")))
                    self.assertIn(row["pageName"], "".join(root.itertext()))
                if kind in {"png", "tiff", "geotiff"}:
                    raster = gdal.Open(str(self.out / entry["file"]))
                    self.assertAlmostEqual(raster.RasterXSize, 110 * 300 / 25.4, delta=1)
                    self.assertAlmostEqual(raster.RasterYSize, 85 * 300 / 25.4, delta=1)
                if kind in {"geotiff", "geopdf"}:
                    raster = gdal.Open(str(self.out / entry["file"]))
                    self.assertEqual(raster.GetSpatialRef().GetAuthorityCode(None), "3857")
                    self.assertIsNotNone(raster.GetGeoTransform(can_return_null=True))
                if kind == "tiff":
                    raster = gdal.Open(str(self.out / entry["file"]))
                    self.assertIsNone(raster.GetGeoTransform(can_return_null=True))

    def test_fixed_scale_and_unsafe_expression(self):
        self.spec["scale"] = {"mode": "fixed", "denominator": 2500000}
        self.spec["descending"] = True
        self.spec["formats"] = ["png"]
        planned = self.run_atlas("plan")["pages"]
        self.assertEqual([row["pageName"] for row in planned], ["Page Two", "Page Three"])
        self.spec["pageName"] = "file_exists('/tmp/example')"
        with self.assertRaises(Refusal) as failure:
            self.run_atlas("plan")
        self.assertEqual(failure.exception.code, "INVALID_EXPRESSION")

    def test_filter_selects_no_pages(self):
        self.spec["filter"] = '"rank" < 0'
        with self.assertRaises(Refusal) as failure:
            self.run_atlas("plan")
        self.assertEqual(failure.exception.code, "EMPTY_ATLAS")
        self.assertEqual(list(self.out.iterdir()), [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
