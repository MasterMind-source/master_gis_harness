"""Exercise quantitative PNG readback and bounded round selection."""

import hashlib
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import Mock, patch

from test_pipeline import pipeline, Refusal


def metrics(edge=0, **overrides):
    component = dict(required=False, present=False, valid=False, clipped=False)
    return dict(blankRatio=0.5, edgeClipRatio=edge, clippedEdges=["left"] if edge else [],
                contrastRatio=5, labelOverlapRate=0, placedLabelCount=4, unplacedLabelCount=0,
                labelRetentionRatio=1, legend=component, scaleBar=component,
                mapExtents=[[0, 0, 10, 10]], mapExtentClipped=False) | overrides


def mock_atlas(total):
    atlas, layout, main, index = Mock(), Mock(), Mock(), Mock()
    atlas.beginRender.return_value = True
    atlas.count.return_value = total
    index.extent.return_value.contains.return_value = True
    layout.atlas.return_value = atlas
    visited = []
    atlas.seekTo.side_effect = lambda i: visited.append(i) or True
    atlas.createExpressionContext.return_value.feature.return_value.id.side_effect = lambda: visited[-1] + 100
    return atlas, (layout, main, index, None), visited


class VisualQaTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from qgis.core import QgsApplication

        with patch.dict(os.environ, {"QT_QPA_PLATFORM": "offscreen"}):
            cls.app = QgsApplication([], False)
            cls.app.initQgis()
        cls.addClassCleanup(cls.app.exitQgis)

    def test_qpt_reload_binds_original_uuid_and_moves_only_the_target_by_two_mm(self):
        from qgis.PyQt.QtCore import QPointF
        from qgis.core import QgsLayoutItemLabel, QgsLayoutPoint, QgsLayoutSize, QgsPrintLayout, QgsProject

        project = QgsProject()
        layout = QgsPrintLayout(project)
        layout.initializeDefaults()
        for name, x in (("title", 10), ("other", 80)):
            item = QgsLayoutItemLabel(layout)
            item.setId(name)
            item.setCustomProperty(pipeline.BASELINE_UUID, "untrusted")
            layout.addLayoutItem(item)
            item.attemptResize(QgsLayoutSize(50, 10))
            item.attemptMove(QgsLayoutPoint(x, 15))
        original = layout.itemById("title").uuid()
        key = original.strip("{}").lower()
        with TemporaryDirectory() as folder:
            path = Path(folder) / pipeline.BASELINE_LAYOUT_NAME
            path.write_bytes(pipeline.export_baseline(layout, None))
            ids = pipeline.revision_item_ids(path)
            self.assertIn(key, ids)
            fresh = pipeline.checked_template(project, path.parent, path.name)
            title = fresh.itemById("title")
            self.assertNotEqual(title.uuid(), original)
            self.assertIsNone(fresh.itemByUuid(original))
            binding = dict(baseDigest=pipeline.sha(path), revision=1, layoutId="layout")
            revision = dict(baseline=dict(binding, itemIds=ids),
                            delta=dict(binding, operations=[dict(itemId=key, dxMm=2)]))
            pipeline.revise_layout(fresh, path.parent, revision)
            self.assertEqual(title.scenePos(), layout.itemById("title").scenePos() + QPointF(2, 0))
            self.assertEqual(title.rect(), layout.itemById("title").rect())
            other = fresh.itemById("other")
            self.assertEqual(other.scenePos(), layout.itemById("other").scenePos())
            other.setCustomProperty(pipeline.BASELINE_UUID, key)
            with self.assertRaises(Refusal):
                pipeline.revise_layout(fresh, path.parent, revision)

    def test_candidate_export_reloads_the_selected_print_qpt_and_retains_the_map_extent(self):
        from qgis.core import QgsProject, QgsVectorLayer

        project = QgsProject()
        layer = QgsVectorLayer("Point?crs=EPSG:3857", "Points", "memory")
        project.addMapLayer(layer)
        layers = {"points": layer}
        spec = dict(page=dict(width=100, height=100, dpi=100),
                    frames=[dict(id="main", role="primary", x=5, y=25, width=65, height=65,
                                 layers=["points"], crs="EPSG:3857", extent=[0, 0, 1000, 1000])],
                    title=dict(x=5, y=5, width=70, height=15, text="Points", fontSize=12))
        with TemporaryDirectory() as folder:
            root = Path(folder)
            candidate = root / "candidate"
            candidate.mkdir()
            _, _, before = pipeline.print_layout(project, layers, spec, root, bind_items=True)
            baseline = (root / pipeline.LAYOUT_NAME).rename(root / pipeline.BASELINE_LAYOUT_NAME)
            name = pipeline.ITEM_PREFIX + "title"
            selected = pipeline.checked_template(project, root, baseline.name)
            key = selected.itemById(name).customProperty(pipeline.BASELINE_UUID)
            binding = dict(baseDigest=pipeline.sha(baseline), revision=1, layoutId="layout")
            revision = dict(baseline=dict(binding, itemIds=pipeline.revision_item_ids(baseline)),
                            delta=dict(binding, operations=[dict(itemId=key, dxMm=2)]))
            _, _, after = pipeline.print_layout(project, layers, spec, candidate, root, revision=revision)
            revised = pipeline.checked_template(project, candidate, pipeline.LAYOUT_NAME)
            self.assertEqual(revised.itemById(name).scenePos().x(), 7)
            self.assertEqual(revised.itemById(name).scenePos().y(), 5)
            self.assertEqual(before["mapExtents"], after["mapExtents"])
            self.assertNotEqual(pipeline.sha(root / "layout.png"), pipeline.sha(candidate / "layout.png"))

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

    def test_layout_export_collects_dropped_labels_and_checks_native_item_integrity(self):
        from qgis.core import (Qgis, QgsFeature, QgsGeometry, QgsLabelingEngineSettings, QgsLayoutPoint,
                               QgsPalLayerSettings, QgsProject, QgsRectangle, QgsVectorLayer, QgsVectorLayerSimpleLabeling)

        with TemporaryDirectory() as folder:
            project = QgsProject()
            engine = QgsLabelingEngineSettings()
            engine.setFlag(Qgis.LabelingFlag.CollectUnplacedLabels, True)
            project.setLabelingEngineSettings(engine)
            layer = QgsVectorLayer("Point?crs=EPSG:3857&field=name:string", "Points", "memory")
            for name in ("Alpha", "Beta", "Gamma"):
                feature = QgsFeature(layer.fields())
                feature.setAttributes([name])
                feature.setGeometry(QgsGeometry.fromWkt("POINT (500 500)"))
                layer.dataProvider().addFeatures([feature])
            layer.updateExtents()
            labels = QgsPalLayerSettings()
            labels.fieldName = "name"
            labels.placement = Qgis.LabelPlacement.OverPoint
            layer.setLabeling(QgsVectorLayerSimpleLabeling(labels))
            layer.setLabelsEnabled(True)
            project.addMapLayer(layer)
            page = dict(width=110, height=85, dpi=100)
            box = dict(x=73, y=5, width=35, height=25)
            spec = dict(page=page, frames=[dict(id="main", x=5, y=5, width=65, height=65,
                        layers=["points"], crs="EPSG:3857", extent=[0, 0, 1000, 1000])],
                        legend=dict(**box, title="Legend"), scaleBar=dict(box, y=50))
            layout, fitted = pipeline.compose(project, spec, {"points": layer})
            placed, measured = pipeline.layout_png(layout, page, Path(folder) / "layout.png", fitted)
            self.assertEqual(placed, 1)
            self.assertEqual(measured["unplacedLabelCount"], 2)
            self.assertEqual(measured["labelRetentionRatio"], 1 / 3)
            valid_component = dict(required=True, present=True, valid=True, clipped=False)
            self.assertEqual(measured["legend"], valid_component)
            self.assertTrue(measured["scaleBar"]["valid"])
            self.assertTrue(measured["mapExtents"][0])
            self.assertFalse(measured["mapExtentClipped"])

            legend, scale = (item for item, _ in fitted)
            scale.setNumberOfSegments(0)
            scale.setNumberOfSegmentsLeft(0)
            self.assertFalse(pipeline.layout_integrity(layout)["scaleBar"]["valid"])
            legend.model().rootGroup().removeAllChildren()
            legend.attemptMove(QgsLayoutPoint(109, 15))
            scale.setLinkedMap(None)
            frame, = pipeline.native_frames(layout)
            frame.setExtent(QgsRectangle(2, 2, 2, 2))
            frame.attemptMove(QgsLayoutPoint(-5, 5))
            broken = pipeline.layout_integrity(layout)
            self.assertEqual(broken["legend"], dict(valid_component, valid=False, clipped=True))
            self.assertFalse(broken["scaleBar"]["valid"])
            self.assertEqual(broken["mapExtents"], [[]])
            self.assertTrue(broken["mapExtentClipped"])
            scale.setVisibility(False)
            self.assertEqual(pipeline.layout_integrity(layout)["scaleBar"],
                             dict(required=True, present=False, valid=False, clipped=False))
            del layout, fitted, legend, scale, frame
            project.clear()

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
                return 4, 1, metrics(edge)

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

    def test_lower_overlap_cannot_win_after_labels_disappear(self):
        original = metrics(0.25, labelOverlapRate=1)
        for after in (metrics(placedLabelCount=0), metrics(placedLabelCount=0, unplacedLabelCount=4, labelRetentionRatio=0)):
            with self.subTest(after=after), TemporaryDirectory() as folder:
                root = Path(folder)
                calls = iter((original, after))

                def draw(_current, candidate):
                    current = next(calls)
                    (candidate / "layout.png").write_text(str(current["placedLabelCount"]))
                    return current["placedLabelCount"], 1, current

                spec = dict(page=dict(width=60, height=70, dpi=100))
                result, _, placed, _ = pipeline.visual_qa(draw, spec, True, 3, root, root, "layout.png")
                self.assertEqual((result["selectedRound"], result["stopReason"], placed), (1, "no_improvement", 4))
                self.assertEqual((root / "layout.png").read_text(), "4")

    def test_each_integrity_failure_blocks_a_passing_verdict(self):
        for override in (dict(legend=dict(required=True, present=False, valid=False, clipped=False)),
                         dict(legend=dict(required=True, present=True, valid=False, clipped=False)),
                         dict(legend=dict(required=True, present=True, valid=True, clipped=True)),
                         dict(scaleBar=dict(required=True, present=True, valid=False, clipped=False)),
                         dict(mapExtents=[[]]), dict(mapExtentClipped=True)):
            with self.subTest(override=override), TemporaryDirectory() as folder:
                root = Path(folder)

                def draw(_current, candidate):
                    (candidate / "layout.png").write_bytes(b"rendered")
                    return 4, 1, metrics(**override)

                result, _, _, _ = pipeline.visual_qa(draw, {}, False, 3, root, root, "layout.png")
                self.assertEqual(result["stopReason"], "no_whitelisted_adjustment")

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

    def test_atlas_preview_measures_every_page_and_retains_only_requested_previews(self):
        with TemporaryDirectory() as folder:
            scratch = Path(folder)
            output = scratch / "publish"
            output.mkdir()
            template = scratch / "atlas.qpt"
            template.write_bytes(b"approved template")
            atlas, native_layout, visited = mock_atlas(7)

            def read_page(_layout, _page, png):
                page = visited[-1]
                png.write_bytes(f"page {page}".encode())
                return 4, metrics(0.1, labelOverlapRate=page / 10)

            with (
                patch.object(pipeline, "atlas_layout", return_value=native_layout),
                patch.object(pipeline, "layout_png", side_effect=read_page) as readback,
                patch.object(pipeline, "padded_spec") as padding,
            ):
                preview, evidence, spec = pipeline.atlas_visual_qa(
                    None, [], {}, {"page": {}}, scratch, template.name, pipeline.atlas_qa_policy({}), 3, scratch, output)
                padding.assert_not_called()
                self.assertEqual(readback.call_count, 7)
            self.assertEqual(template.read_bytes(), b"approved template")
            self.assertEqual(spec, {"page": {}})
            atlas.endRender.assert_called_once()
            self.assertEqual(visited, list(range(7)))
            self.assertEqual(preview["stopReason"], "no_whitelisted_adjustment")
            self.assertEqual(evidence["totalPageCount"], 7)
            self.assertEqual(evidence["coverage"], {"inspectedPageCount": 3, "ratio": 3 / 7, "complete": False})
            self.assertFalse(evidence["passed"])
            self.assertEqual(len(evidence["rounds"][0]["pages"]), 7)
            self.assertEqual(len(list(output.iterdir())), 3)
            for page, index in zip(evidence["pages"], [0, 3, 6], strict=True):
                self.assertEqual((page["pageIndex"], page["pageNumber"]), (index, index + 1))
                self.assertEqual(page["featureId"], str(index + 100))
                self.assertEqual(page["metrics"]["labelOverlapRate"], index / 10)
                png = output / page["artifact"]["file"]
                self.assertEqual(png.read_bytes(), f"page {index}".encode())
                self.assertEqual(page["artifact"]["sha256"], hashlib.sha256(png.read_bytes()).hexdigest())

    def test_all_atlas_qa_has_full_coverage_or_a_structured_refusal(self):
        policy = {"mode": "all", "maxPages": 1}
        atlas, native_layout, visited = mock_atlas(24)
        with (
            TemporaryDirectory() as folder,
            patch.object(pipeline, "atlas_layout", return_value=native_layout),
        ):
            output = Path(folder)

            def preview(size):
                def read(_layout, _page, png):
                    png.write_bytes(b"x" * size)
                    return 4, metrics()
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

    def test_atlas_rejects_a_page_regression_even_when_the_average_improves(self):
        policy = {"mode": "all", "maxPages": 1}
        healthy = dict(required=True, present=True, valid=True, clipped=False)
        failed = dict(healthy, valid=False)
        first = [metrics(0.8, labelOverlapRate=0.7, legend=healthy, scaleBar=healthy),
                 metrics(0.6, legend=healthy, scaleBar=healthy)]
        improved = [dict(first[0], edgeClipRatio=0, clippedEdges=[], labelOverlapRate=0),
                    dict(first[1], edgeClipRatio=0, clippedEdges=[])]
        for replacement, fids in (
            (dict(first[1], edgeClipRatio=0.7), [100, 101]),
            (dict(improved[1], labelOverlapRate=0.1), [100, 101]),
            (dict(improved[1], placedLabelCount=0), [100, 101]),
            (dict(improved[1], legend=failed), [100, 101]),
            (dict(improved[1], scaleBar=failed), [100, 101]),
            (dict(improved[1], mapExtents=[[1, 1, 9, 9]]), [100, 101]),
            (dict(improved[1], mapExtentClipped=True), [100, 101]),
            (improved[1], [101, 100]),
            (improved[1], [100, 102]),
        ):
            with self.subTest(replacement=replacement, feature_ids=fids), TemporaryDirectory() as folder:
                root = Path(folder)
                atlas, native_layout, visited = mock_atlas(2)
                atlas.createExpressionContext.return_value.feature.return_value.id.side_effect = iter([100, 101, *fids])
                second = [improved[0], replacement]
                self.assertLess(sum(map(pipeline.qa_penalty, second)), sum(map(pipeline.qa_penalty, first)))
                readbacks = iter(first + second)

                def draw(_layout, _page, path):
                    path.write_bytes(str(len(visited)).encode())
                    current = next(readbacks)
                    return current["placedLabelCount"], current

                with (patch.object(pipeline, "atlas_layout", return_value=native_layout),
                      patch.object(pipeline, "layout_png", side_effect=draw)):
                    preview, evidence, _ = pipeline.atlas_visual_qa(
                        None, [], {}, dict(page=dict(width=40, height=40, dpi=100)),
                        None, None, policy, 3, root, root)
                self.assertEqual((preview["selectedRound"], preview["stopReason"]), (1, "no_improvement"))
                self.assertEqual(visited, [0, 1, 0, 1])
                self.assertEqual([page["featureId"] for page in evidence["pages"]], ["100", "101"])
                self.assertEqual(evidence["rounds"][1]["pages"][1]["metrics"], replacement)
                self.assertEqual((root / "atlas-qa-002.png").read_bytes(), b"2")

    def test_atlas_adjusts_for_a_later_page_when_the_first_already_passes(self):
        atlas, native_layout, visited = mock_atlas(2)
        readbacks = iter([metrics(), metrics(0.3), metrics(), metrics()])
        with TemporaryDirectory() as folder:
            root = Path(folder)

            def draw(_layout, _page, path):
                path.write_bytes(str(len(visited)).encode())
                return 4, next(readbacks)

            with (patch.object(pipeline, "atlas_layout", return_value=native_layout),
                  patch.object(pipeline, "layout_png", side_effect=draw)):
                preview, evidence, _ = pipeline.atlas_visual_qa(
                    None, [], {}, dict(page=dict(width=40, height=40, dpi=100)),
                    None, None, pipeline.atlas_qa_policy({"atlasQaPolicy": {"maxPages": 1}}), 3, root, root)
            self.assertEqual((preview["selectedRound"], preview["stopReason"]), (2, "passed"))
            self.assertEqual(visited, [0, 1, 0, 1])
            self.assertTrue(evidence["passed"])
            self.assertEqual(len(evidence["pages"]), 1)
            self.assertFalse((root / "atlas-qa-002.png").exists())
            atlas.endRender.assert_called()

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
