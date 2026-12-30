"""Exercise native QGIS QML and multi-layer SLD on private fixture files."""

from contextlib import redirect_stdout
import hashlib
from io import StringIO
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from safe_xml import Refusal, read_xml, parse_xml
from style_worker import inspect_style, main, run


class Styles(unittest.TestCase):
    def test_worker_emits_only_closed_diagnostics(self):
        private = "/host/private/style"
        for error, code, phase, reason in (
            (Refusal("UNSAFE_XML", private), "INVALID_STYLE", "input", "INVALID"),
            (Refusal("ASSET_SNAPSHOT_DRIFT", private), "INVALID_INPUT", "input", "MISMATCH"),
            (Refusal(private, private), "STYLE_FAILED", "execute", "FAILED"),
            (ImportError(private), "BACKEND_UNAVAILABLE", "preflight", "UNAVAILABLE"),
            (RuntimeError(private), "STYLE_FAILED", "execute", "FAILED"),
        ):
            stdout = StringIO()
            with self.subTest(code=code), patch.object(Path, "read_bytes", return_value=b"{}"), \
                    patch("style_worker.run", side_effect=error), redirect_stdout(stdout):
                main()
                self.assertEqual(json.loads(stdout.getvalue()), {
                    "success": False, "error": {"code": code, "phase": phase, "reason": reason},
                })

    def test_native_multi_layer_export_and_inspection(self):
        from qgis.core import Qgis

        with TemporaryDirectory(prefix="test-style-", dir="/tmp") as folder:
            root = Path(folder)
            inputs = root / "input"
            inputs.mkdir()
            svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="4"/></svg>'
            sha = hashlib.sha256(svg.encode()).hexdigest()
            color = {"color": "#e30000"}
            marker = {**color, "svg": "point"}
            request = {
                "operation": "export", "qgisPrefix": "/usr", "qgisVersion": Qgis.QGIS_VERSION,
                "assetSnapshotDigest": "a" * 64, "builtins": {"symbol-0.svg": svg},
                "assets": [{"filename": "symbol-0.svg", "sha256": sha, "bytes": len(svg), "id": "point"}],
                "layers": [
                    {"id": "point", "kind": "single", "geometry": "point", "symbol": marker},
                    {"id": "zones", "kind": "categorized", "geometry": "polygon", "field": "class",
                     "categories": [{"value": 3, "label": "港湾", "symbol": color}]},
                    {"id": "graduated", "kind": "graduated", "geometry": "polygon", "field": "score", "method": "jenks",
                     "classes": [{"lower": 0, "upper": 2, "upperInclusive": False, "label": "Low", "symbol": color},
                                 {"lower": 2, "upper": 2, "upperInclusive": True, "label": "High", "symbol": color}]},
                    {"id": "roads", "kind": "rules", "geometry": "line", "rules": [
                        {"label": "Major", "filter": {"field": "type", "operator": "eq", "value": "A & B"}, "symbol": color}]},
                    {"id": "temp", "kind": "pseudocolor", "band": 1, "mode": "linear", "stops": [
                        {"value": 0, "label": "Cold", "color": "#112233"}, {"value": 25, "label": "Hot", "color": "#ffaa00"}]},
                    {"id": "relief", "kind": "hillshade", "band": 2, "azimuth": 315, "altitude": 45, "zFactor": 2},
                    {"id": "image", "kind": "rgb", "red": 3, "green": 2, "blue": 1},
                ],
            }
            output = root / "output"
            output.mkdir()
            old = os.environ.copy()
            try:
                result = run(request, inputs, output)
            finally:
                os.environ.clear()
                os.environ.update(old)
            self.assertEqual(result["layerCount"], 7)
            self.assertEqual(result["assetSnapshotDigest"], "a" * 64)
            self.assertEqual(len(list(output.glob("*.qml"))), 7)
            for filename, renderer in (("point", "singleSymbol"), ("zones", "categorizedSymbol"),
                                       ("graduated", "RuleRenderer"), ("roads", "RuleRenderer"),
                                       ("temp", "singlebandpseudocolor"), ("relief", "hillshade"), ("image", "multibandcolor")):
                self.assertEqual(inspect_style(read_xml(output / (filename + ".qml"), "qml"), "qml")["renderers"], [renderer])
            self.assertIn("base64:", (output / "point.qml").read_text())
            self.assertIn("&lt; 2", (output / "graduated.qml").read_text())
            self.assertIn("PropertyIsLessThan", (output / "style.sld").read_text())
            self.assertIn("symbol-0.svg", (output / "style.sld").read_text())
            self.assertEqual((output / "symbol-0.svg").read_text(), svg)

    def test_rejects_declarations_and_active_content(self):
        for payload, kind in (
            (b'<!DOCTYPE qgis><qgis/>', "qml"),
            (b'<!DOCTYPE qgis [<!ENTITY sample SYSTEM "file:///nonexistent">]><qgis>&sample;</qgis>', "qml"),
            (b'<qgis><script/></qgis>', "qml"),
            (b'<qgis><x value="&lt;script&gt;"/></qgis>', "qml"),
            (b'<qgis><img href="/tmp/local"/></qgis>', "qml"),
            (b'<?xml-stylesheet href="test.xsl"?><qgis/>', "qml"),
            (b'<qgis/>'.decode().encode("utf-16"), "qml"),
            (b'<StyledLayerDescriptor xmlns="http://www.opengis.net/sld"><x onClick="x"/></StyledLayerDescriptor>', "sld"),
            (b'<StyledLayerDescriptor xmlns="http://www.opengis.net/sld" xmlns:xlink="http://www.w3.org/1999/xlink">'
             b'<OnlineResource xlink:href="https://example.invalid/symbol.svg"/></StyledLayerDescriptor>', "sld"),
        ):
            with self.subTest(kind=kind, payload=payload), self.assertRaisesRegex(Refusal, "XML"):
                parse_xml(payload, kind)

    def test_rejects_wrong_style_structure(self):
        for content, kind in (
            (b'<qgis><renderer-v2 type="unrecognized"/></qgis>', "qml"),
            (b'<StyledLayerDescriptor xmlns="http://www.opengis.net/sld" version="1.0.0"/>', "sld"),
        ):
            with self.subTest(kind=kind), self.assertRaises(Refusal):
                inspect_style(parse_xml(content, kind), kind)


if __name__ == "__main__":
    unittest.main()
