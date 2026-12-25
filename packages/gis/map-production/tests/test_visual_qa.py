"""Exercise quantitative PNG readback and bounded round selection."""

import hashlib
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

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

    def test_smart_even_and_all_atlas_page_selection(self):
        smart = pipeline.atlas_qa_policy({})
        self.assertEqual(smart, {"mode": "smart", "maxPages": 3})
        for total, indices in ((1, [0]), (2, [0, 1]), (3, [0, 1, 2]), (10, [0, 4, 9])):
            with self.subTest(total=total):
                self.assertEqual(pipeline.atlas_qa_indices(total, smart), indices)
        self.assertEqual(pipeline.atlas_qa_indices(10, {**smart, "maxPages": 2}), [0, 9])
        self.assertEqual(pipeline.atlas_qa_indices(10, {**smart, "maxPages": 1}), [0])
        even = {"mode": "even", "maxPages": 4}
        self.assertEqual(pipeline.atlas_qa_indices(9, even), [0, 2, 5, 8])
        self.assertEqual(pipeline.atlas_qa_indices(2, even), [0, 1])
        self.assertEqual(pipeline.atlas_qa_indices(24, {"mode": "all", "maxPages": 1}), list(range(24)))
        for policy in (None, {"mode": "first"}, {"maxPages": 0}, {"maxPages": 25}, {"maxPages": True}, {"maxPages": 1.5}):
            with self.subTest(policy=policy), self.assertRaises(Refusal) as failure:
                pipeline.atlas_qa_policy({"atlasQaPolicy": policy})
            self.assertEqual(failure.exception.code, "INVALID_ATLAS_QA_POLICY")

    def test_atlas_preview_reads_each_selected_page_and_preserves_the_template(self):
        with TemporaryDirectory() as folder:
            scratch = Path(folder)
            output = scratch / "publish"
            output.mkdir()
            template = scratch / "atlas.qpt"
            template.write_bytes(b"approved template")
            atlas = Mock()
            atlas.beginRender.return_value = True
            atlas.count.return_value = 7
            visited = []
            atlas.seekTo.side_effect = lambda i: visited.append(i) or True
            layout = Mock()
            layout.atlas.return_value = atlas

            def read_page(_layout, _page, png):
                page = visited[-1]
                png.write_bytes(f"page {page}".encode())
                return 0, dict(blankRatio=0.5, edgeClipRatio=0.1, clippedEdges=["left"],
                               contrastRatio=5, labelOverlapRate=page / 10)

            with (
                patch.object(pipeline, "atlas_layout", return_value=(layout, None, None, None)),
                patch.object(pipeline, "layout_png", side_effect=read_page) as readback,
                patch.object(pipeline, "padded_spec") as padding,
            ):
                preview, evidence, spec = pipeline.atlas_visual_qa(
                    None, [], {}, {"page": {}}, scratch, template.name, pipeline.atlas_qa_policy({}), 3, scratch, output)
                padding.assert_not_called()
                self.assertEqual(readback.call_count, 3)
            self.assertEqual(template.read_bytes(), b"approved template")
            self.assertEqual(spec, {"page": {}})
            atlas.endRender.assert_called_once()
            self.assertEqual(visited, [0, 3, 6])
            self.assertEqual(preview["stopReason"], "no_whitelisted_adjustment")
            self.assertEqual(evidence["totalPageCount"], 7)
            self.assertEqual(evidence["coverage"], {"inspectedPageCount": 3, "ratio": 3 / 7, "complete": False})
            self.assertFalse(evidence["passed"])
            for page, index in zip(evidence["pages"], visited, strict=True):
                self.assertEqual((page["pageIndex"], page["pageNumber"]), (index, index + 1))
                self.assertEqual(page["metrics"]["labelOverlapRate"], index / 10)
                png = output / page["artifact"]["file"]
                self.assertEqual(png.read_bytes(), f"page {index}".encode())
                self.assertEqual(page["artifact"]["sha256"], hashlib.sha256(png.read_bytes()).hexdigest())

    def test_all_atlas_qa_has_full_coverage_or_a_structured_refusal(self):
        policy = {"mode": "all", "maxPages": 1}
        atlas, layout = Mock(), Mock()
        atlas.beginRender.return_value = True
        layout.atlas.return_value = atlas
        visited = []
        atlas.seekTo.side_effect = lambda i: visited.append(i) or True
        metrics = dict(blankRatio=0.5, edgeClipRatio=0, clippedEdges=[], contrastRatio=5, labelOverlapRate=0)
        with (
            TemporaryDirectory() as folder,
            patch.object(pipeline, "atlas_layout", return_value=(layout, None, None, None)),
        ):
            output = Path(folder)

            def preview(size):
                def read(_layout, _page, png):
                    png.write_bytes(b"x" * size)
                    return 0, metrics
                with patch.object(pipeline, "layout_png", side_effect=read):
                    return pipeline.atlas_preview(None, [], {}, {"page": {}}, output, None, None, policy)

            atlas.count.return_value = 24
            evidence = preview(10)
            self.assertEqual(visited, list(range(24)))
            self.assertEqual(evidence["coverage"], {"inspectedPageCount": 24, "ratio": 1, "complete": True})
            self.assertTrue(evidence["passed"])
            visited.clear()
            atlas.count.return_value = 25
            with self.assertRaises(Refusal) as failure:
                preview(10)
            self.assertEqual(failure.exception.code, "ATLAS_QA_PAGE_LIMIT")
            self.assertEqual(visited, [])
            atlas.count.return_value = 2
            with self.assertRaises(Refusal) as failure:
                preview(64 * 1024)
            self.assertEqual(failure.exception.code, "ATLAS_QA_BUDGET_EXCEEDED")
            self.assertEqual(visited, [0, 1])
            self.assertEqual(atlas.endRender.call_count, 3)

    def test_all_atlas_plan_rejects_over_limit_before_reading_pages(self):
        atlas, layout = Mock(), Mock()
        atlas.beginRender.return_value = True
        atlas.count.return_value = 25
        layout.atlas.return_value = atlas
        request = {"operation": "plan", "spec": {}, "layers": [], "atlasQaPolicy": {"mode": "all"},
                   "qgisPrefix": "", "qgisVersion": ""}
        with (
            patch.object(pipeline, "configure_qgis"),
            patch("qgis.core.QgsProject"),
            patch.object(pipeline, "load_layers"),
            patch.object(pipeline.atlas_worker, "validate"),
            patch.object(pipeline.atlas_worker, "apply_labels"),
            patch.object(pipeline.atlas_worker, "create_layout", return_value=(layout, None, None, None)),
            patch.object(pipeline.atlas_worker, "page_manifest") as read,
        ):
            with self.assertRaises(Refusal) as failure:
                pipeline.run(request, None, None)
        self.assertEqual(failure.exception.code, "ATLAS_QA_PAGE_LIMIT")
        atlas.endRender.assert_called_once()
        read.assert_not_called()
