"""Exercise native PAL placement, QML round trips and XML admission on local data."""

from contextlib import redirect_stdout
from io import StringIO
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

GIS = Path(__file__).resolve().parents[2]
for directory in (GIS / "map-labeling/src", GIS / "map-layout/src", GIS / "map-styling/src"):
    sys.path.insert(0, str(directory))

from labeling import literal_expression, read_label_xml, read_profile
from label_worker import LayerRefusal, export_labels, main, measure_positions, render_preview, verify_positions
from print_worker import load_layers
from safe_xml import Refusal, configure_qgis


def data(path, geometry, rows):
    path.write_text(json.dumps({
        "type": "FeatureCollection",
        "features": [{"type": "Feature", "properties": {"label": label, "rank": i + 1},
                      "geometry": {"type": geometry, "coordinates": coords}} for i, (label, coords) in enumerate(rows)],
    }, ensure_ascii=False), encoding="utf-8")


def vector(layer, path, placement, **settings):
    labels = {"field": "label", "placement": placement, "priority": 7, "spacingMm": 1.2,
              "sizePt": 10, "color": "#121212", **settings}
    return {"id": layer, "title": layer, "alias": path, "obstacleWeight": 0.5, "labels": labels}


class WorkerDiagnosticsTest(unittest.TestCase):
    def test_worker_emits_only_closed_diagnostics(self):
        private = "/host/private/layer"
        for error, code, phase, reason in (
            (Refusal("LABEL_COLLISION", private), "OUTPUT_QC_FAILED", "layout", "OVERLAP"),
            (LayerRefusal("DRIVER", private), "INVALID_LAYER", "input", "INVALID"),
            (Refusal("EXPORT_FAILED", private), "EXPORT_FAILED", "export", "WRITE_FAILED"),
            (Refusal(private, private), "LABELING_FAILED", "execute", "FAILED"),
            (OSError(private), "LABELING_FAILED", "execute", "FAILED"),
        ):
            stdout = StringIO()
            with self.subTest(code=code), patch.object(Path, "read_bytes", return_value=b"{}"), \
                    patch("label_worker.render", side_effect=error), redirect_stdout(stdout):
                main()
                self.assertEqual(json.loads(stdout.getvalue()), {
                    "success": False, "error": {"code": code, "phase": phase, "reason": reason},
                })


class LabelingTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from qgis.core import Qgis
        cls.profile = TemporaryDirectory(prefix="gis-labeling-test-", dir="/tmp")
        cls.app = configure_qgis(Path(cls.profile.name), "/usr", Qgis.QGIS_VERSION)

    @classmethod
    def tearDownClass(cls):
        cls.app.exitQgis()
        cls.profile.cleanup()

    def setUp(self):
        from qgis.core import QgsProject
        self.scratch = TemporaryDirectory(prefix="gis-labeling-data-", dir="/tmp")
        self.addCleanup(self.scratch.cleanup)
        self.root = Path(self.scratch.name)
        self.project = QgsProject()
        self.addCleanup(self.project.clear)
        self.preview = {"width": 850, "height": 600, "dpi": 150, "crs": "EPSG:4326", "extent": [0, 0, 10, 8]}
        self.output = self.root / "out"
        self.output.mkdir()

    def draw(self, rows):
        layers = load_layers(rows, self.root, self.project)
        export_labels(rows, layers, self.root, self.output)
        return layers, render_preview(self.project, layers, self.preview, self.output)

    def test_overlapping_points_and_polygons_avoid_collisions(self):
        data(self.root / "points.geojson", "Point", [(f"Long point name {i}", [3 + (i % 2) * .02, 3]) for i in range(30)])
        ring = [[2, 2], [4, 2], [4, 4], [2, 4], [2, 2]]
        data(self.root / "polygons.geojson", "Polygon", [(f"Long polygon name {i}", [ring]) for i in range(18)])
        point = vector("points", "points.geojson", "point", distanceMm=0.8, priority=10)
        polygon = vector("polygons", "polygons.geojson", "polygon", priority=2)
        _, result = self.draw([point, polygon])
        self.assertGreater(result["placedCount"], 0)
        self.assertGreater(result["unplacedCount"], 0)
        self.assertEqual(result["placedCount"] + result["unplacedCount"], 48)
        self.assertEqual(result["overlapCount"], 0)

    def test_overlap_uses_native_footprints_and_counts_grouped_labels_once(self):
        from qgis.PyQt.QtGui import QFont
        from qgis.core import QgsGeometry, QgsLabelPosition

        def label(wkt, group=0):
            footprint = QgsGeometry.fromWkt(wkt)
            position = QgsLabelPosition(1, 0, [], footprint.boundingBox(), 1, 1, "map", "Label", QFont(), False,
                                        labelGeometry=footprint)
            position.groupedLabelId = group
            return position

        triangle = label("POLYGON ((0 0, 2 0, 0 2, 0 0))", 1)
        same_label = label("POLYGON ((0 0, 2 0, 0 2, 0 0))", 1)
        other = label("POLYGON ((2 2, 0 2, 2 0, 2 2))")
        overlap = label("POLYGON ((0 0, 1 0, 0 1, 0 0))")
        self.assertEqual(measure_positions([]), (0, 0))
        self.assertEqual(measure_positions([triangle, same_label, other]), (2, 0))
        self.assertEqual(measure_positions([triangle, same_label, other, overlap]), (3, 2))
        self.assertEqual(measure_positions([overlap, other, same_label, triangle]), (3, 2))
        with self.assertRaises(Refusal) as failure:
            verify_positions([triangle, overlap])
        self.assertEqual(failure.exception.code, "LABEL_COLLISION")

    def test_curved_rules_repeat_and_cjk_halo_render(self):
        from qgis.core import Qgis
        from qgis.PyQt.QtGui import QImageReader
        data(self.root / "lines.geojson", "LineString", [("长江水系", [[.5, 2], [2, 2.3], [4, 3.2], [7, 3.5], [9.5, 4]])])
        row = vector("river", "lines.geojson", "curved", sizePt=14, repeatMm=22,
                     fonts=["Missing Test Font", "Noto Sans CJK SC"], halo={"color": "#fc02c1", "widthMm": 1.1})
        row["obstacleWeight"] = 0
        style = row.pop("labels")
        row["rules"] = [{**style, "filter": '"rank" = 1'}, {**style, "filter": "ELSE"}]
        layers, result = self.draw([row])
        layer = layers["river"]
        spec, reading = read_profile(self.output / "labels-river.qml", layer)
        self.assertEqual(reading.type(), "rule-based")
        self.assertEqual(spec["rules"][0]["halo"], style["halo"])
        for rule in layer.labeling().rootRule().children():
            settings = rule.settings()
            self.assertEqual(settings.placement, Qgis.LabelPlacement.Curved)
            self.assertEqual(settings.repeatDistance, 22)
            text_format = settings.format()
            self.assertTrue(text_format.buffer().enabled())
        self.assertGreaterEqual(result["placedCount"], 2)
        image = QImageReader(str(self.output / "labels.png"), b"png").read()
        halo_pixels = sum(image.pixelColor(x, y).name() == "#fc02c1"
                          for x in range(0, image.width(), 2) for y in range(80, 520, 2))
        self.assertGreater(halo_pixels, 50)

    def test_background_wrap_callout_and_obstacle_profile(self):
        data(self.root / "points.geojson", "Point", [("北京|西城", [4, 4]), ("东城", [4.5, 4.5])])
        point = vector("cities", "points.geojson", "point", distanceMm=2, wrap="|",
                       background={"color": "#fff6cc", "widthMm": 0.8}, callout={"color": "#931824", "widthMm": 0.4})
        obstacle = {"id": "blocks", "alias": "points.geojson", "title": "Blocks", "obstacleWeight": 2}
        layers, result = self.draw([point, obstacle])
        self.assertGreater(result["placedCount"], 0)
        settings = layers["cities"].labeling().settings()
        self.assertEqual(settings.wrapChar, "|")
        text_format = settings.format()
        self.assertTrue(text_format.background().enabled())
        self.assertTrue(settings.callout().enabled())
        self.assertAlmostEqual(settings.thinningSettings().labelMarginDistance(), 2.0)
        block = layers["blocks"].labeling().settings()
        self.assertFalse(block.drawLabels)
        self.assertAlmostEqual(block.obstacleSettings().factor(), 2.0)

    def test_xml_and_dynamic_expressions_are_rejected(self):
        for payload in (
            b'<!DOCTYPE qgis [<!ENTITY ext SYSTEM "file:///etc/passwd">]><qgis>&ext;</qgis>',
            b'<?style action?><qgis/>',
            b'<qgis><script>1</script></qgis>',
            b'<qgis><labeling x="&#x6a;avascript:1"/></qgis>',
            b'<qgis><labeling>&lt;script&gt;</labeling></qgis>',
        ):
            with self.subTest(payload=payload), self.assertRaisesRegex(Refusal, "forbidden"):
                path = self.root / "unsafe.qml"
                path.write_bytes(payload)
                read_label_xml(path)
        with self.assertRaises(Refusal) as failure:
            literal_expression("attribute('rank') = 1", ["rank"])
        self.assertEqual(failure.exception.code, "INVALID_EXPRESSION")


if __name__ == "__main__":
    unittest.main(verbosity=2)
