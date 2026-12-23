"""Check portable layouts and actual offscreen PyQGIS exports."""

from copy import deepcopy
import json
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
import unittest

GIS = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(GIS / "map-layout" / "src"), str(GIS / "map-styling" / "src")]
from print_worker import parse_qpt, validate_spec
from safe_xml import Refusal, read_xml

SPEC = {
    "page": {"width": 260, "height": 165, "dpi": 100},
    "frames": [
        {"id": "main", "role": "primary", "x": 10, "y": 25, "width": 145, "height": 115, "layers": ["areas"],
         "extent": [400000, 4800000, 402000, 4801500], "crs": "EPSG:32631",
         "grid": {"intervalX": 500, "intervalY": 500, "annotations": True}},
        {"id": "overview", "role": "inset", "x": 170, "y": 95, "width": 70, "height": 45, "layers": ["areas"],
         "extent": [399000, 4799000, 403000, 4802500], "crs": "EPSG:32631"},
    ],
    "title": {"x": 10, "y": 6, "width": 150, "height": 12, "text": "Survey areas", "fontSize": 18},
    "metadata": {"x": 150, "y": 147, "width": 100, "height": 10, "text": "UTM 31N | Local survey", "fontSize": 9},
    "legend": {"x": 175, "y": 25, "width": 70, "height": 60, "title": "Survey legend"},
    "scaleBar": {"x": 12, "y": 146, "width": 130, "height": 15},
    "northArrow": {"x": 220, "y": 5, "width": 15, "height": 15},
    "neatline": {"x": 2, "y": 2, "width": 256, "height": 161},
}


class Layouts(unittest.TestCase):
    def test_deterministic_spec(self):
        self.assertEqual(validate_spec(SPEC, {"areas"}), SPEC)
        for mutate in (
            lambda spec: spec["frames"][1].update(layers=["unbound"]),
            lambda spec: spec["frames"][1].update(id="main"),
            lambda spec: spec["frames"][0].update(extent=[0, 1, 0, 4]),
            lambda spec: spec["frames"][0]["grid"].update(intervalX=0.0001),
            lambda spec: spec["page"].update(dpi=500),
            lambda spec: spec["legend"].update(x=250),
        ):
            spec = deepcopy(SPEC)
            mutate(spec)
            with self.assertRaises(Refusal):
                validate_spec(spec, {"areas"})

    def test_rejects_xml_before_qpt_import(self):
        with TemporaryDirectory(prefix="test-qpt-", dir="/tmp") as scratch:
            path = Path(scratch) / "template.qpt"
            for data in (
                '<!DOCTYPE Layout [<!ENTITY probe SYSTEM "file:///nonexistent">]><Layout>&probe;</Layout>',
                '<Layout><script/></Layout>',
                '<Layout/>',
            ):
                path.write_text(data)
                with self.subTest(data=data), self.assertRaises(Refusal):
                    parse_qpt(path, {"areas"})

    def test_metadata_accepts_printable_chinese_on_one_line(self):
        spec = deepcopy(SPEC)
        spec["metadata"]["text"] = "资料来源：公开地理数据"
        self.assertEqual(validate_spec(spec, {"areas"}), spec)
        spec["metadata"]["text"] += "\n坐标系：米制投影"
        with self.assertRaisesRegex(Refusal, "one printable line") as failure:
            validate_spec(spec, {"areas"})
        self.assertEqual(failure.exception.code, "INVALID_LAYOUT")

    def test_real_offscreen_render_and_qpt_import(self):
        from qgis.core import Qgis
        from qgis.PyQt.QtGui import QImage

        with TemporaryDirectory(prefix="test-print-", dir="/tmp") as folder:
            root = Path(folder)
            inputs, first, second = (root / leaf for leaf in ("input", "first", "second"))
            for path in (inputs, first, second):
                path.mkdir()
            shape = {"type": "FeatureCollection", "name": "areas", "crs": {"type": "name", "properties": {"name": "EPSG:32631"}},
                     "features": [{"type": "Feature", "properties": {"zone": "A"},
                                   "geometry": {"type": "Polygon", "coordinates": [[[400100, 4800100], [401700, 4800100],
                                       [401700, 4801300], [400100, 4801300], [400100, 4800100]]]}}]}
            (inputs / "areas.geojson").write_text(json.dumps(shape))
            request = {"layers": [{"id": "areas", "title": "Survey zones", "alias": "areas.geojson", "styleAlias": "areas.qml"}],
                       "spec": SPEC, "import": False, "qgisPrefix": "/usr", "qgisVersion": Qgis.QGIS_VERSION}
            (inputs / "areas.qml").write_text('''<qgis styleCategories="Symbology">
              <renderer-v2 type="categorizedSymbol" attr="zone"><categories>
                <category label="Survey A" render="true" symbol="0" type="QString" value="A"/>
              </categories><symbols><symbol name="0" type="fill" alpha="1">
                <layer class="SimpleFill" enabled="1"><Option type="Map">
                  <Option name="color" type="QString" value="227,0,0,255"/>
                  <Option name="outline_style" type="QString" value="no"/>
                </Option></layer></symbol></symbols></renderer-v2><layerGeometryType>2</layerGeometryType></qgis>''')
            def invoke(job, output):
                code = """
import json
from pathlib import Path
import sys
sys.path[:0] = sys.argv[1:3]
from print_worker import render
print(json.dumps(render(json.load(sys.stdin), Path(sys.argv[3]), Path(sys.argv[4]))))
"""
                child = subprocess.run([sys.executable, "-I", "-B", "-c", code,
                                        str(GIS / "map-layout" / "src"), str(GIS / "map-styling" / "src"),
                                        str(inputs), str(output)], input=json.dumps(job), cwd=root,
                                       text=True, capture_output=True, timeout=30)
                self.assertEqual(child.returncode, 0, child.stderr)
                return json.loads(child.stdout)

            result = invoke(request, first)
            self.assertEqual(result, {"width": 1023, "height": 649, "frameCount": 2, "insetCount": 1})
            png = first / "layout.png"
            image = QImage(str(png))
            self.assertTrue(any(image.pixelColor(x, y).name() == "#e30000"
                                for x in range(80, 590, 15) for y in range(130, 535, 15)))
            template = first / "layout.qpt"
            self.assertEqual(parse_qpt(template, {"areas"}), SPEC)
            qpt = read_xml(template, "qpt")
            observed = {item.get("id") for item in qpt.findall("LayoutItem")}
            self.assertTrue({"dsh-map-main", "dsh-map-overview", "dsh-legend", "dsh-scaleBar",
                             "dsh-northArrow", "dsh-neatline"} <= observed)
            self.assertNotIn(str(inputs), template.read_text())
            native = """
from pathlib import Path
import sys
sys.path.insert(0, sys.argv[1])
from safe_xml import configure_qgis
from qgis.PyQt.QtXml import QDomDocument
from qgis.core import Qgis, QgsLayoutItemMap, QgsPrintLayout, QgsProject, QgsReadWriteContext
scratch = Path(sys.argv[2])
app = configure_qgis(scratch, "/usr", Qgis.QGIS_VERSION)
project = QgsProject()
layout = QgsPrintLayout(project)
document = QDomDocument()
assert document.setContent(Path(sys.argv[3]).read_bytes())[0]
items, valid = layout.loadFromTemplate(document, QgsReadWriteContext())
assert valid
maps = {item.id(): item for item in items if isinstance(item, QgsLayoutItemMap)}
assert maps.keys() == {"dsh-map-main", "dsh-map-overview"}
assert maps["dsh-map-overview"].overviews().asList()[0].linkedMap() == maps["dsh-map-main"]
"""
            with TemporaryDirectory(prefix="test-native-qpt-", dir=root) as profile:
                native_result = subprocess.run([sys.executable, "-I", "-B", "-c", native, str(GIS / "map-styling" / "src"),
                                                profile, str(template)], cwd=root, text=True, capture_output=True, timeout=30)
                self.assertEqual(native_result.returncode, 0, native_result.stderr)
            (inputs / "template.qpt").write_bytes(template.read_bytes())
            self.assertEqual(invoke({**request, "spec": None, "import": True}, second), result)
            self.assertEqual((second / "layout.png").read_bytes(), png.read_bytes())
            self.assertEqual(sorted(path.name for path in first.iterdir()), ["layout.png", "layout.qpt"])


if __name__ == "__main__":
    unittest.main()
