"""Exercise the renderer and inspect actual PNG, SVG and PDF files in the offline scientific image."""

import hashlib
import importlib.util
import json
import tempfile
import unittest
import warnings
import xml.etree.ElementTree as ET
from pathlib import Path

from PIL import Image

HERE = Path(__file__).parent
SPEC = importlib.util.spec_from_file_location("chart_worker", HERE.parent / "src/chart-worker.py")
worker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(worker)
FORMATS = ("png", "svg", "pdf")


class ChartTests(unittest.TestCase):
    def render(self, case, formats=FORMATS):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        folder = Path(scratch.name)
        request = folder / "chart-request.json"
        request.write_text(json.dumps(dict(case, formats=formats)))
        worker.render(request, folder)
        metadata = json.loads((folder / "chart.json").read_bytes())
        self.assertEqual(metadata["inputSha256"], hashlib.sha256(request.read_bytes()).hexdigest())
        self.assertEqual(metadata["chartType"], case["chart"]["type"])
        self.assertEqual(metadata.get("sourceArtifact"), case.get("sourceArtifact"))
        for key in ("title", "xLabel", "yLabel"):
            self.assertEqual(metadata[key], case[key])
        self.assertEqual(metadata["renderer"], {"matplotlib": "3.10.8", "backend": "Agg", "dpi": 300})
        self.assertEqual([file["format"] for file in metadata["files"]], list(formats))
        text = []
        for entry in metadata["files"]:
            fmt = entry["format"]
            path = folder / f"chart.{fmt}"
            data = path.read_bytes()
            self.assertGreater(len(data), 8)
            self.assertEqual(entry["sizeBytes"], len(data))
            self.assertEqual(entry["sha256"], hashlib.sha256(data).hexdigest())
            if fmt == "png":
                self.assertTrue(data.startswith(b"\x89PNG\r\n\x1a\n"))
                with Image.open(path) as image:
                    self.assertAlmostEqual(image.info["dpi"][0], 300, places=1)
                    self.assertAlmostEqual(image.info["dpi"][1], 300, places=1)
                    self.assertEqual(image.size, (2580, 1500))
                    image.verify()
            elif fmt == "svg":
                self.assertIn(b"<svg ", data[:1024])
                xml = ET.fromstring(data)
                text = [element.text for element in xml.findall(".//{http://www.w3.org/2000/svg}text")]
                self.assertIn(case["title"], text)
                self.assertIn(case["xLabel"], text)
                self.assertIn(case["yLabel"], text)
            elif fmt == "pdf":
                self.assertTrue(data.startswith(b"%PDF-"))
                self.assertIn(b"/FontFile2", data)
        return metadata["summary"], text

    def test_chinese_title_and_axes_render_without_missing_glyphs(self):
        case = json.loads((HERE / "chart-cases.json").read_bytes())[0]
        case.update(title="月降水量分布", xLabel="观测值", yLabel="模拟值")
        with warnings.catch_warnings():
            warnings.filterwarnings("error", message=r"Glyph .*missing from.*font")
            summary, _ = self.render(case, ("png", "pdf"))
        self.assertEqual(summary["n"], 5)

    def test_base_charts(self):
        self.assertEqual({path.name for path in Path("/sys/class/net").iterdir()}, {"lo"})
        cases = json.loads((HERE / "chart-cases.json").read_bytes())
        scatter, labels = self.render(cases[0])
        self.assertEqual(scatter["n"], 5)
        for key, value in {"R": 1, "R2": 1, "Bias": 1, "RMSE": 1, "ubRMSE": 0}.items():
            self.assertAlmostEqual(scatter["metrics"][key], value)
        self.assertIn("1:1 reference", labels)
        self.assertIn("Least-squares fit", labels)
        self.assertTrue(any(label.startswith("R²") for label in labels if label))

        time_series, labels = self.render(cases[1])
        self.assertEqual(time_series["groups"], [{"name": "Observed", "n": 3}, {"name": "Modeled", "n": 2}])
        for label in ("Observed band", "Observed climatology", "Observed trend", "Instrument change"):
            self.assertIn(label, labels)

        boxes, labels = self.render(cases[2])
        self.assertEqual(boxes["n"], 7)
        for label in ("(n=3)", "(n=4)", "Mean"):
            self.assertIn(label, labels)

        distribution, labels = self.render(cases[3])
        self.assertEqual(distribution["n"], 5)
        for key, value in {"Bias": 0, "RMSE": 2 ** 0.5, "ubRMSE": 2 ** 0.5, "MAE": 1.2, "P5": -1.8, "P50": 0, "P95": 1.8}.items():
            self.assertAlmostEqual(distribution["metrics"][key], value)
        for label in ("Gaussian KDE", "Fitted normal", "Zero residual", "Mean ± 1σ"):
            self.assertIn(label, labels)

    def test_constant_observations(self):
        labels = {"title": "Constant observations", "xLabel": "Reference", "yLabel": "Estimate"}
        summary, text = self.render(dict(labels, chart={"type": "density_scatter", "x": [7, 7], "y": [7, 7]}), ("svg",))
        self.assertIsNone(summary["metrics"]["R"])
        self.assertIsNone(summary["metrics"]["R2"])
        self.assertNotIn("Least-squares fit", text)
        summary, text = self.render(dict(labels, chart={"type": "error_distribution", "residuals": [3]}), ("svg",))
        self.assertEqual(summary["metrics"]["ubRMSE"], 0)
        self.assertEqual(summary["metrics"]["P95"], 3)
        self.assertIn("Mean", text)
        self.assertNotIn("Gaussian KDE", text)

    def test_explanation_charts(self):
        cases = json.loads((HERE / "chart-cases.json").read_bytes())
        summary, text = self.render(cases[4])
        self.assertEqual(summary, {"n": 3, "method": "Permutation", "metrics": {"displayedFeatures": 2}})
        self.assertLess(text.index("Distance to coast"), text.index("Latitude"))
        self.assertNotIn("Elevation", text)
        for label in ("-0.75", "0.5", "Method: Permutation", "Negative", "Nonnegative"):
            self.assertIn(label, text)
        summary, text = self.render(dict(cases[5], sourceArtifact={
            "path": "runs/attribution/pdp.json", "sha256": "a" * 64, "sizeBytes": 123,
        }))
        self.assertEqual(summary, {"n": 4, "metrics": {"iceCurves": 2, "rugSamples": 7}})
        for label in ("Partial dependence", "ICE curves", "Mean ± 1 SD", "Observed feature values"):
            self.assertIn(label, text)


if __name__ == "__main__":
    unittest.main()
