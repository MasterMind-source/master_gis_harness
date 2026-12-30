"""Render the unified cartography workflow with native PyQGIS from source inputs."""

from hashlib import sha256
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from xml.etree import ElementTree as ET
import unittest
from unittest.mock import patch

GIS = Path(__file__).resolve().parents[2]
SOURCES = [str(GIS / name / "src") for name in
               ("map-layout", "map-production", "map-assets", "map-atlas", "map-labeling", "map-styling")]
SOURCES.append(str(GIS / "qgis-studio" / "workers"))
sys.path[:0] = SOURCES
import pipeline
from print_worker import SPEC_TAG, parse_qpt
from safe_xml import Refusal
from symbol_worker import encode


class ProductionPipelineTests(unittest.TestCase):
    def test_candidate_refusals_keep_integrity_and_export_limits_distinct(self):
        for code, expected in (
            ("LAYOUT_REVISION_BINDING_MISMATCH", ("OUTPUT_QC_FAILED", "layout", "MISMATCH")),
            ("LAYOUT_REVISION_TARGET_REFUSED", ("INVALID_LAYOUT", "layout", "INVALID")),
            ("BUDGET_EXCEEDED", ("RESOURCE_LIMIT", "export", "LIMIT_EXCEEDED")),
        ):
            with self.subTest(code=code):
                diagnostic = pipeline.refusal_diagnostic(Refusal(code, "private"), "CARTOGRAPHY_FAILED")
                self.assertEqual(diagnostic, dict(zip(("code", "phase", "reason"), expected)))

    def test_repaired_multipart_choropleth_and_closed_diagnostics(self):
        from osgeo import gdal, ogr
        from qgis.core import Qgis

        def ring(x, y):
            return [[x, y], [x + 1, y], [x + 1, y + 1], [x, y + 1], [x, y]]

        gdal.AllRegister()
        gdal.UseExceptions()
        with TemporaryDirectory(prefix="gis-choropleth-") as folder:
            root = Path(folder)
            source = root / "mixed.geojson"
            geometries = [
                dict(type="Polygon", coordinates=[ring(0, 0)]),
                dict(type="MultiPolygon", coordinates=[[ring(2, 0)], [ring(4, 0)]]),
            ]
            source.write_bytes(encode(dict(type="FeatureCollection", features=[
                dict(type="Feature", geometry=geometry, properties={"score": score})
                for score, geometry in enumerate(geometries, 1)
            ])))
            generic = root / "generic.gpkg"
            with gdal.VectorTranslate(str(generic), str(source), format="GPKG", layerName="zones",
                                      geometryType="GEOMETRY") as dataset:
                layer = dataset.GetLayer(0)
                self.assertEqual(layer.GetGeomType(), ogr.wkbUnknown)
                self.assertEqual([feature.GetGeometryRef().GetGeometryType() for feature in layer],
                                 [ogr.wkbPolygon, ogr.wkbMultiPolygon])
                del layer

            repaired = root / "repaired.gpkg"
            repair = dict(input=str(generic), output=str(repaired), layer="zones", operation="repair",
                          mode="process", method="make_valid", onTypeChange="preserve_multi",
                          outputLimit=2**20, maxFeatures=10, maxFields=8, maxVertices=1000,
                          maxTotalVertices=2000, maxMemoryBytes=2**31, timeoutMs=30000)
            repair_reply = subprocess.run(
                [sys.executable, "-B", str(GIS / "vector-geometry/src/backend.py")],
                input=encode(repair), capture_output=True, timeout=40,
                env=dict(os.environ, QT_QPA_PLATFORM="offscreen", PROJ_NETWORK="OFF"))
            self.assertEqual(repair_reply.returncode, 0, repair_reply.stdout.decode())
            self.assertTrue(json.loads(repair_reply.stdout)["qc"]["readbackPassed"])
            with gdal.OpenEx(str(repaired), gdal.OF_VECTOR | gdal.OF_READONLY) as dataset:
                layer = dataset.GetLayerByName("zones")
                self.assertEqual(layer.GetGeomType(), ogr.wkbMultiPolygon)
                self.assertEqual([(feature["score"], feature.GetGeometryRef().GetGeometryCount()) for feature in layer],
                                 [(1, 1), (2, 2)])
                del layer

            assets = dict(schemaVersion=1, activePacks=[])
            digest = sha256(encode(assets)).hexdigest()
            (root / "snapshot.json").write_bytes(encode(dict(**assets, assetSnapshotDigest=digest)))
            legend = dict(x=107, y=18, width=54, height=55, title="Score")
            layout = dict(page=dict(width=165, height=110, dpi=100), legend=legend,
                          title=dict(x=4, y=2, width=100, height=14, text="Choropleth", fontSize=14),
                          frames=[dict(id="main", role="primary", x=4, y=18, width=100, height=75, layers=["zones"],
                                       crs="EPSG:3857", extent=[-20000, -20000, 580000, 155000])])
            rows = [dict(id="zones", title="Zones", alias=repaired.name, layerName="zones", labelRequested=False)]
            styles = [dict(id="zones", kind="categorized", geometry="polygon", field="score", categories=[
                dict(value=1, label="Low", symbol=dict(color="#267d95")),
                dict(value=2, label="High", symbol=dict(color="#c86435")),
            ])]
            request = dict(layers=rows, styles=styles, layout=layout, qgisPrefix="/usr", qgisVersion=Qgis.QGIS_VERSION,
                           assetSnapshotDigest=digest, outputBytes=4 * 2**20, symbols=[], tweaks=[])

            def produce(name, spec):
                output = root / name
                output.mkdir()
                (root / "request.json").write_bytes(encode(dict(request, layout=spec)))
                worker = """
import json, sys
from pathlib import Path

sys.path[:0] = json.loads(sys.argv[1])
# The sandbox stages the layout package's GeoPackage validator beside the worker.
import files
import pipeline

pipeline.__file__ = sys.argv[2]
inputs, output = map(Path, sys.argv[3:])
if output.name == "file-error":
    render_png = pipeline.layout_png

    def blocked_png(layout, page, path, *args):
        path.mkdir()
        return render_png(layout, page, path, *args)

    pipeline.layout_png = blocked_png
pipeline.main(inputs, output)
"""
                result = subprocess.run(
                    [sys.executable, "-B", "-X", "faulthandler", "-c", worker, json.dumps(SOURCES),
                     str(GIS / "map-assets/src/pipeline.py"), str(root), str(output)],
                    capture_output=True, timeout=40)
                self.assertEqual(result.returncode, 0, result.stderr.decode())
                return json.loads(result.stdout), output

            success, output = produce("success", layout)
            manifest = (output / "production.json").read_bytes()
            self.assertEqual(success["manifestSha256"], sha256(manifest).hexdigest())
            self.assertEqual([json.loads(manifest)[key] for key in ("layerCount", "styledLayerCount", "frameCount")],
                             [1, 1, 1])
            with gdal.Open(str(output / "layout.png")) as png:
                pixels = set(zip(*(png.GetRasterBand(band).ReadRaster() for band in (1, 2, 3))))
                self.assertIn((0x26, 0x7D, 0x95), pixels)
                self.assertIn((0xC8, 0x64, 0x35), pixels)

            overflow_spec = dict(layout, legend=dict(legend, width=1, height=1))
            overflow, overflow_output = produce("legend-overflow", overflow_spec)
            scale_spec = dict(layout, scaleBar=dict(x=4, y=96, width=1, height=1))
            scale_overflow, scale_output = produce("scale-overflow", scale_spec)
            export, export_output = produce("file-error", layout)
            for failure, reason in ((overflow, "LEGEND_OVERFLOW"), (scale_overflow, "SCALE_BAR_OVERFLOW")):
                diagnostic = failure["error"]
                self.assertEqual(failure, dict(success=False, error=dict(
                    code="LAYOUT_OVERFLOW", phase="layout", reason=reason,
                    actualMm=diagnostic["actualMm"], availableMm=1)))
                self.assertGreater(diagnostic["actualMm"], diagnostic["availableMm"])
            self.assertEqual(export, dict(success=False, error=dict(
                code="EXPORT_FAILED", phase="export", reason="EXPORT_RESULT",
                fieldRole="output", expected="Success", actual="FileError")))
            geographic = dict(layout["frames"][0], crs="EPSG:4326", extent=[0, 0, 5, 1])
            metadata = dict(x=4, y=96, width=135, height=10, text="Public data: SF", fontSize=8)
            for name, spec, expected in (
                ("scale-crs", dict(scale_spec, frames=[geographic]),
                 dict(code="CRS_GEOGRAPHIC_UNSUPPORTED", phase="layout", reason="MISMATCH",
                      fieldRole="crs", expected="Projected", actual="Geographic")),
                ("metadata", dict(layout, metadata=metadata),
                 dict(code="INVALID_LAYOUT", phase="layout", reason="RULE_VIOLATION")),
            ):
                refusal, folder = produce(name, spec)
                self.assertEqual(refusal, dict(success=False, error=expected))
                self.assertFalse((folder / "production.json").exists())

            styles[0]["geometry"] = "point"
            mismatch, _ = produce("mismatch", layout)
            self.assertEqual(mismatch, dict(success=False, error=dict(
                code="INVALID_STYLE", phase="input", reason="TYPE_MISMATCH", fieldRole="geometry",
                expected="Point", actual="Polygon")))
            repaired.write_bytes(b"Traceback: /home/private/layer.gpkg")
            unreadable, _ = produce("unreadable", layout)
            self.assertEqual(unreadable, dict(success=False, error=dict(
                code="INVALID_LAYER", phase="input", reason="READ_FAILED", fieldRole="layer")))
            for refused in (overflow_output, scale_output, export_output):
                self.assertFalse((refused / "production.json").exists())

            host = """
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseCartographyReply } from './packages/gis/map-styling/src/cartography.ts'
import { parseSandboxDiagnostic, SandboxError } from './packages/gis/sandbox-runner/src/index.ts'

const [success, ...refusals] = JSON.parse(readFileSync(0, 'utf8'))
assert.deepEqual(parseCartographyReply(JSON.stringify(success)), success)
for (const reply of refusals) {
  const diagnostic = reply.error
  assert.deepEqual(parseSandboxDiagnostic(diagnostic), diagnostic)
  assert.throws(() => parseCartographyReply(JSON.stringify(reply)), error => {
    assert.deepEqual(error.diagnostic, diagnostic)
    assert.equal(error.code, diagnostic.code)
    assert.equal(error.retryPolicy, diagnostic.code === 'LAYOUT_OVERFLOW' ? 'correct-input' : 'no-auto-retry')
    return true
  })
  assert.equal(SandboxError.fromDiagnostic({ ...diagnostic, message: 'private detail' }).code, 'PROCESS_FAILED')
}
"""
            host_reply = subprocess.run(
                ["node", "--import", "tsx/esm", "--input-type=module", "-e", host], cwd=GIS.parents[1],
                input=encode([success, overflow, scale_overflow, export]), capture_output=True, timeout=30,
                env=dict(os.environ, TSX_TSCONFIG_PATH="tsconfig.base.json"))
            self.assertEqual(host_reply.returncode, 0, host_reply.stderr.decode())

    def test_joint_print_and_multi_page_atlas(self):
        from osgeo import gdal, osr
        from qgis.core import Qgis

        gdal.UseExceptions()
        with TemporaryDirectory(prefix="gis-cartography-test-") as folder:
            inputs = Path(folder)
            output = inputs / "output"
            output.mkdir()
            coverage = inputs / "coverage.geojson"
            shapes = []
            for fid, (x, name) in enumerate(((0, "第一图"), (3, "第二图"))):
                ring = [[x, 0], [x + 1, 0], [x + 1, 1], [x, 1], [x, 0]]
                shapes.append({"type": "Feature", "id": fid, "geometry": {"type": "Polygon", "coordinates": [ring]},
                               "properties": {"name": name}})
            coverage.write_bytes(encode({"type": "FeatureCollection", "features": shapes}))
            point = inputs / "points.geojson"
            point.write_bytes(encode({"type": "FeatureCollection", "features": [
                {"type": "Feature", "id": 1, "geometry": {"type": "Point", "coordinates": [0.5, 0.5]}, "properties": {}},
                {"type": "Feature", "id": 2, "geometry": {"type": "Point", "coordinates": [1.5, 0.5]}, "properties": {}},
            ]}))
            raster = gdal.GetDriverByName("GTiff").Create(str(inputs / "base.tif"), 4, 2, 1)
            crs = osr.SpatialReference()
            crs.ImportFromEPSG(4326)
            raster.SetProjection(crs.ExportToWkt())
            raster.SetGeoTransform((0, 1, 0, 2, 0, -1))
            raster.GetRasterBand(1).Fill(1)
            raster.Close()
            descriptor = [sha256(coverage.read_bytes()).hexdigest(), "ogr", "", "", "EPSG:4326"]
            snapshot = dict(revision=7, layerId="coverage.2026", dataDigest=sha256(json.dumps(descriptor).encode()).hexdigest())
            rows = [
                dict(id="points", title="Points", alias="points.geojson", labelRequested=False),
                dict(id="coverage", title="Coverage", alias="coverage.geojson", snapshot=snapshot, labelRequested=True,
                     obstacleWeight=0, labels=dict(field="name", placement="polygon", priority=5, spacingMm=1,
                                                  sizePt=8, color="#142133", halo=dict(color="#ffffff", widthMm=0.5))),
                dict(id="base", title="Base", alias="base.tif", labelRequested=False),
            ]
            modes = ["png", "tiff", "pdf", "svg"]
            driver = gdal.GetDriverByName("PDF")
            if driver and driver.GetMetadataItem("DCAP_CREATE") == "YES" and driver.GetMetadataItem("DMD_OPENOPTIONLIST"):
                modes.append("geopdf")
            atlas = {
                "coverageLayer": "coverage", "pageName": '"name"', "crs": "EPSG:3857",
                "page": {"width": 110, "height": 85, "dpi": 150},
                "main": {"x": 3, "y": 12, "width": 103, "height": 69, "layers": ["points", "coverage", "base"]},
                "index": {"x": 74, "y": 14, "width": 29, "height": 22, "layers": ["coverage"],
                          "extent": [-300000, -250000, 800000, 350000]},
                "scale": {"mode": "margin", "percent": 12}, "formats": modes,
            }
            layout = {
                "page": {"width": 165, "height": 110, "dpi": 100},
                "frames": [
                    dict(id="main", role="primary", x=4, y=18, width=100, height=75, layers=["points", "coverage", "base"],
                         crs="EPSG:3857", extent=[-20000, -20000, 480000, 155000]),
                    dict(id="overview", role="inset", x=108, y=18, width=53, height=35, layers=["coverage"],
                         crs="EPSG:3857", extent=[-300000, -250000, 800000, 350000]),
                ],
                "title": dict(x=4, y=2, width=100, height=14, text="Map", fontSize=14),
            }
            data = b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="4"/></svg>'
            file = dict(path="point.svg", sha256=sha256(data).hexdigest(), size=len(data))
            pack = dict(schemaVersion=1, packId="survey", version="1", kind="symbol-pack", files=[file])
            packed = dict(schemaVersion=1, packDigest=sha256(encode(pack)).hexdigest(),
                          **{key: value for key, value in pack.items() if key != "schemaVersion"})
            digest = sha256(encode(dict(schemaVersion=1, activePacks=[packed]))).hexdigest()
            (inputs / "snapshot.json").write_bytes(encode(dict(schemaVersion=1, assetSnapshotDigest=digest, activePacks=[packed])))
            (inputs / "symbol-0.svg").write_bytes(data)
            request = dict(layers=rows, layout=layout, atlas=atlas, qgisPrefix="/usr", qgisVersion=Qgis.QGIS_VERSION,
                           assetSnapshotDigest=digest, outputBytes=16 * 2**20, symbols=["survey:point"], styles=[
                               dict(id="points", kind="single", geometry="point", symbol=dict(color="#345b67", svg="survey:point")),
                               dict(id="base", kind="pseudocolor", band=1, mode="discrete", stops=[
                                   dict(value=1, label="Land", color="#d0e1d8"), dict(value=2, label="Water", color="#cde5fa")]),
                           ], tweaks=[dict(target="coverage", selection=dict(**snapshot, fid=0), fids=["0"], mode="feature",
                                           symbol=dict(color="#ee2020"))])
            plan_request = dict(operation="plan", spec=atlas, layers=rows, qgisPrefix="/usr", qgisVersion=Qgis.QGIS_VERSION)
            planner = """
import json, sys
from pathlib import Path
sys.path[:0] = json.loads(sys.argv[1])
import pipeline
from safe_xml import Refusal
pipeline.__file__ = sys.argv[4]
try:
    print(json.dumps(pipeline.run(json.load(sys.stdin), Path(sys.argv[2]), Path(sys.argv[3]))))
except Refusal as error:
    print(json.dumps({"error": error.code, "message": str(error)}))
"""
            plan = json.loads(subprocess.check_output(
                [sys.executable, "-B", "-c", planner, json.dumps(SOURCES), str(inputs), str(output),
                 str(GIS / "map-assets/src/pipeline.py")],
                input=encode(plan_request)))
            with patch.object(pipeline, "__file__", str(GIS / "map-assets/src/pipeline.py")):
                reply = pipeline.run(request, inputs, output)
            manifest_bytes = (output / "production.json").read_bytes()
            manifest = json.loads(manifest_bytes)
            self.assertEqual(reply["manifestSha256"], sha256(manifest_bytes).hexdigest())
            self.assertEqual((manifest["frameCount"], manifest["selectedFeatureCount"], manifest["labeledLayerCount"]), (2, 1, 1))
            self.assertGreater(manifest["placedLabelCount"], 0)
            self.assertEqual(plan["pages"], [{key: value for key, value in page.items() if key != "files"} for page in manifest["pages"]])
            self.assertEqual([entry["format"] for entry in manifest["pages"][1]["files"]], modes)
            self.assertEqual(parse_qpt(output / "layout.qpt", {"coverage", "points", "base"}), layout)
            self.assertIn("Labeling", (output / "labels-coverage.qml").read_text())
            self.assertIn(digest, (output / "style.sld").read_text())
            self.assertIn("$id IN (0)", (output / "tweak-coverage.qml").read_text())
            for entry in manifest["files"]:
                self.assertEqual(entry["sha256"], sha256((output / entry["file"]).read_bytes()).hexdigest())
            visual = manifest["visualQa"]
            self.assertEqual(visual["selectedArtifact"], next(row for row in manifest["files"] if row["file"] == "layout.png"))
            self.assertEqual(visual["rounds"][visual["selectedRound"] - 1]["pngSha256"], visual["selectedArtifact"]["sha256"])
            self.assertGreaterEqual(visual["rounds"][0]["metrics"]["labelOverlapRate"], 0)

            hot_output = inputs / "hot"
            hot_output.mkdir()
            template = ET.fromstring((output / "layout.qpt").read_bytes())
            template.remove(template.find(SPEC_TAG))
            for item in template.findall("LayoutItem"):
                identifier = item.get("id", "")
                if identifier.endswith("map-main"):
                    item.set("id", "main")
                elif identifier.endswith("map-overview"):
                    item.set("id", "index")
            template_bytes = ET.tostring(template, encoding="utf-8")
            qml = (output / "base.qml").read_bytes()
            (inputs / "registry-template.qpt").write_bytes(template_bytes)
            (inputs / "registry-style.qml").write_bytes(qml)
            asset_files = [dict(name=name, sha256=sha256(content).hexdigest()) for name, content in
                           (("registry-template.qpt", template_bytes), ("registry-style.qml", qml))]
            bound = [dict(target=target, format=fmt, asset_id=id_, snapshot_digest=digest, version="1", sha256=checksum)
                     for target, fmt, id_, checksum in [
                         ("base", "qml", "raster", asset_files[1]["sha256"]),
                         ("layout", "qpt", "sheet", asset_files[0]["sha256"]),
                         ("atlas", "qpt", "sheet", asset_files[0]["sha256"])]]
            hot = {**request, "layout": None, "layoutTemplate": "registry-template.qpt",
                   "atlasTemplate": "registry-template.qpt", "atlas": {**atlas, "formats": ["png"]},
                   "layers": [*rows[:2], dict(rows[2], styleAlias="registry-style.qml")],
                   "assetFiles": asset_files, "boundAssets": bound, "styles": request["styles"][:1]}
            hot_cmd = [sys.executable, "-B", "-c", planner, json.dumps(SOURCES), str(inputs), str(hot_output),
                       str(GIS / "map-assets/src/pipeline.py")]
            result = json.loads(subprocess.check_output(hot_cmd, input=encode(hot)))
            self.assertIn("manifestSha256", result, result)
            hot_manifest = json.loads((hot_output / "production.json").read_bytes())
            self.assertEqual(hot_manifest["boundAssets"], bound)
            self.assertEqual(hot_manifest["styledLayerCount"], 2)
            self.assertEqual(hot_manifest["frameCount"], 2)
            self.assertEqual([page["featureId"] for page in hot_manifest["pages"]],
                             [page["featureId"] for page in manifest["pages"]])
            self.assertTrue((hot_output / "layout.png").read_bytes().startswith(b"\x89PNG"))
            (inputs / "registry-style.qml").write_bytes(b"<qgis/>")
            refused = json.loads(subprocess.check_output(hot_cmd, input=encode(hot)))
            self.assertEqual(refused["error"], "ASSET_SNAPSHOT_DRIFT")

            qa_output = inputs / "padded"
            qa_output.mkdir()
            touching = {**layout, "frames": [{**layout["frames"][0], "x": 0}, layout["frames"][1]]}
            dark_style = {**request["styles"][1], "stops": [
                {**stop, "color": "#314139"} for stop in request["styles"][1]["stops"]]}
            qa_request = {**request, "layout": touching, "atlas": None, "visualQa": {"maxRounds": 3},
                          "styles": [request["styles"][0], dark_style]}
            qa_cmd = [*hot_cmd[:6], str(qa_output), hot_cmd[7]]
            result = json.loads(subprocess.check_output(qa_cmd, input=encode(qa_request)))
            qa_bytes = (qa_output / "production.json").read_bytes()
            self.assertEqual(result["manifestSha256"], sha256(qa_bytes).hexdigest())
            checked = json.loads(qa_bytes)
            visual = checked["visualQa"]
            self.assertEqual((len(visual["rounds"]), visual["stopReason"], visual["selectedRound"]), (2, "passed", 2))
            first, second = visual["rounds"]
            self.assertIn("left", first["metrics"]["clippedEdges"])
            self.assertEqual(second["metrics"]["edgeClipRatio"], 0)
            self.assertEqual(second["adjustments"], {"canvasPaddingMm": 1})
            self.assertNotEqual(first["pngSha256"], second["pngSha256"])
            self.assertEqual(second["pngSha256"], sha256((qa_output / "layout.png").read_bytes()).hexdigest())
            self.assertEqual(parse_qpt(qa_output / "layout.qpt", {"coverage", "points", "base"}),
                             pipeline.padded_spec(touching, 1))
            self.assertEqual({path.name for path in qa_output.iterdir()}, {"production.json", *(row["file"] for row in checked["files"])})

            atlas_output = inputs / "atlas-only"
            atlas_output.mkdir()
            atlas_cmd = [*hot_cmd[:6], str(atlas_output), hot_cmd[7]]
            atlas_only = {**request, "layout": None, "atlas": {**atlas, "formats": ["pdf"]}, "visualQa": {"maxRounds": 1}}
            result = json.loads(subprocess.check_output(atlas_cmd, input=encode(atlas_only)))
            self.assertIn("manifestSha256", result, result)
            visual = json.loads((atlas_output / "production.json").read_bytes())["visualQa"]
            preview = (atlas_output / "atlas-preview.png").read_bytes()
            self.assertEqual(visual["selectedArtifact"], dict(file="atlas-preview.png", bytes=len(preview),
                                                              sha256=sha256(preview).hexdigest()))
            self.assertEqual(len(visual["rounds"]), 1)
            self.assertEqual(sorted(path.name for path in atlas_output.glob("page-*")), ["page-001.pdf", "page-002.pdf"])

    def test_target_rejects_stale_layer_and_data_and_unknown_fid(self):
        snapshot = dict(revision=3, layerId="places", dataDigest="a" * 64)
        change = dict(selection=dict(**snapshot, fid=6), fids=["6"])
        self.assertEqual(pipeline.selected_ids(dict(snapshot=snapshot), change, "a" * 64, lambda fid: fid == 6), ["6"])
        cases = [(dict(snapshot=snapshot), "b" * 64, True, "SELECTION_DRIFT"),
                 (dict(snapshot={**snapshot, "layerId": "other"}), "a" * 64, True, "SELECTION_DRIFT"),
                 (dict(snapshot=snapshot), "a" * 64, False, "INVALID_SELECTION")]
        for binding, digest, exists, code in cases:
            with self.assertRaises(Refusal) as failure:
                pipeline.selected_ids(binding, change, digest, lambda _: exists)
            self.assertEqual(failure.exception.code, code)


if __name__ == "__main__":
    unittest.main()
