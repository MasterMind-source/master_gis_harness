"""Exercise quantitative PNG readback and bounded round selection."""

import hashlib
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from test_pipeline import pipeline, Refusal


class VisualQaTests(unittest.TestCase):
    def test_deterministic_blank_clipped_and_low_contrast_pngs(self):
        from qgis.PyQt.QtGui import QColor, QImage, QImageReader

        with TemporaryDirectory() as folder:
            path = Path(folder) / "canvas.png"
            image = QImage(8, 8, QImage.Format.Format_RGBA8888)
            image.fill(QColor("transparent"))

            def diagnose():
                self.assertTrue(image.save(str(path), "PNG"))
                return pipeline.png_metrics(QImageReader(str(path), b"png").read(), (255, 255, 255))

            self.assertEqual(diagnose(), dict(blankRatio=1, edgeClipRatio=0, clippedEdges=[], contrastRatio=1))
            image.setPixelColor(0, 0, QColor("black"))
            clipped = diagnose()
            self.assertEqual(clipped, dict(blankRatio=63 / 64, edgeClipRatio=1 / 28,
                                           clippedEdges=["top", "left"], contrastRatio=21))
            self.assertEqual(diagnose(), clipped)
            image.fill(QColor("white"))
            image.setPixelColor(4, 4, QColor("#eeeeee"))
            dim = diagnose()
            self.assertEqual(dim["blankRatio"], 63 / 64)
            self.assertEqual(dim["edgeClipRatio"], 0)
            self.assertGreater(dim["contrastRatio"], 1)
            self.assertLess(dim["contrastRatio"], 1.5)

    def run_rounds(self, values, limit=3, allow_padding=True):
        spec = dict(page=dict(width=60, height=70, dpi=100), frames=[])
        with TemporaryDirectory() as folder:
            scratch = Path(folder)
            output = scratch / "publish"
            output.mkdir()
            calls = []

            def draw(current, candidate):
                edge = values[len(calls)]
                calls.append(current)
                payload = str(len(calls)).encode()
                (candidate / "layout.png").write_bytes(payload)
                (candidate / "layout.qpt").write_bytes(payload)
                return 4, 1, dict(blankRatio=0.5, edgeClipRatio=edge, clippedEdges=["left"] if edge else [],
                                  contrastRatio=5, labelOverlapRate=0.)

            receipt, selected_spec, placed, frames = pipeline.visual_qa(
                draw, spec, allow_padding, limit, scratch, output, "layout.png")
            self.assertEqual((placed, frames), (4, 1))
            self.assertEqual(len(receipt["rounds"]), len(calls))
            self.assertEqual(selected_spec, calls[receipt["selectedRound"] - 1])
            self.assertEqual({path.name for path in output.iterdir()}, {"layout.png", "layout.qpt"})
            selected = str(receipt["selectedRound"]).encode()
            self.assertEqual((output / "layout.png").read_bytes(), selected)
            self.assertEqual((output / "layout.qpt").read_bytes(), selected)
            for i, entry in enumerate(receipt["rounds"], 1):
                self.assertEqual(entry["pngSha256"], hashlib.sha256(str(i).encode()).hexdigest())
                self.assertEqual(entry["metrics"]["edgeClipRatio"], values[i - 1])
                self.assertEqual(entry["adjustments"], {"canvasPaddingMm": i - 1} if i > 1 else {})
            return receipt["stopReason"], receipt["selectedRound"], len(calls)

    def test_passes_as_soon_as_all_thresholds_pass(self):
        self.assertEqual(self.run_rounds([0]), ("passed", 1, 1))
        self.assertEqual(self.run_rounds([0.3, 0.1, 0]), ("passed", 3, 3))

    def test_stops_after_first_equal_or_worse_round(self):
        self.assertEqual(self.run_rounds([0.3, 0.3]), ("no_improvement", 1, 2))
        self.assertEqual(self.run_rounds([0.3, 0.1, 0.2]), ("no_improvement", 2, 3))

    def test_caps_rounds_and_requires_an_applicable_adjustment(self):
        self.assertEqual(self.run_rounds([0.3, 0.2, 0.1]), ("max_rounds_reached", 3, 3))
        self.assertEqual(self.run_rounds([0.3], limit=1), ("max_rounds_reached", 1, 1))
        self.assertEqual(self.run_rounds([0.3], allow_padding=False), ("no_whitelisted_adjustment", 1, 1))

    def test_rejects_unapproved_parameters_and_values(self):
        self.assertEqual(pipeline.qa_round_limit({}), 3)
        self.assertEqual(pipeline.qa_round_limit({"visualQa": {"maxRounds": 2}}), 2)
        for request in (None, {"maxRounds": 4}, {"maxRounds": True}, {"canvasPaddingMm": 1}, {"contrast": 3}):
            with self.subTest(request=request), self.assertRaises(Refusal) as failure:
                pipeline.qa_round_limit({"visualQa": request})
            self.assertEqual(failure.exception.code, "INVALID_VISUAL_QA")
        with self.assertRaises(Refusal):
            pipeline.padded_spec({}, 3)
