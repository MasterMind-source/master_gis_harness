"""Exercise the worker directly against offscreen QGIS layout items."""

import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from qgis.core import (
    Qgis, QgsApplication, QgsLayoutItem, QgsLayoutItemLabel, QgsLayoutItemPage, QgsLayoutItemShape,
    QgsLayoutObject, QgsLayoutPoint, QgsLayoutSize, QgsPrintLayout, QgsProject, QgsProperty,
)

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "workers"))
from layout_revision import LayoutRevisionError, apply_layout_revision, validate_layout_revision


BINDING = {"base_digest": "a" * 64, "revision": 1, "layout_id": "layout_1"}
ITEM_ID = "68b3768a-2553-4589-a555-701f074f6800"
READBACK = "LAYOUT_REVISION_READBACK_FAILED"
TARGET = "LAYOUT_REVISION_TARGET_REFUSED"


def payload(*operations, **extra):
    return {"baseDigest": BINDING["base_digest"], "revision": BINDING["revision"],
            "layoutId": BINDING["layout_id"], "operations": list(operations), **extra}


def edit(item, **deltas):
    return {"itemId": item.uuid().strip("{}"), **deltas}


class LayoutRevisionSchemaTests(unittest.TestCase):
    def test_bounded_schema_and_batch_size(self):
        edge = {"itemId": ITEM_ID, "dxMm": -20, "dyMm": 20, "dwMm": -10, "dhMm": 10, "fontSizeDeltaPt": 4}
        revision = payload(edge)
        self.assertEqual(validate_layout_revision(revision), revision)
        operations = [{"itemId": f"00000000-0000-4000-8000-{i:012x}", "fontSizeDeltaPt": -4} for i in range(32)]
        self.assertEqual(validate_layout_revision(payload(*operations))["operations"], operations)
        with self.assertRaises(LayoutRevisionError):
            validate_layout_revision(payload(*operations, edge))

    def test_rejects_unknown_fields_and_non_delta_edits(self):
        valid = {"itemId": ITEM_ID, "dxMm": 2}
        for key, value in {
            "visible": False, "visibility": True, "text": "replacement", "content": "new title",
            "expression": "$geometry", "path": "../../layout.qpt", "style": "new", "layerIds": ["roads"],
            "pageIndex": 0, "atlas": False, "rotation": 90, "unknown": 0, "__proto__": {},
        }.items():
            with self.subTest(key=key), self.assertRaises(LayoutRevisionError) as refusal:
                validate_layout_revision(payload({**valid, key: value}))
            self.assertEqual(refusal.exception.code, "INVALID_LAYOUT_REVISION")
            with self.subTest(root_key=key), self.assertRaises(LayoutRevisionError):
                validate_layout_revision(payload(valid, **{key: value}))

    def test_rejects_invalid_bindings_deltas_and_duplicates(self):
        valid = {"itemId": ITEM_ID, "dxMm": 2}
        invalid = [
            payload(), payload(valid, {**valid, "itemId": ITEM_ID.upper()}),
            payload({"itemId": ITEM_ID}), payload({"itemId": ITEM_ID, "dxMm": 0}),
            payload(valid, layoutId="../map.qpt"), payload(valid, layoutId="layout_1\n"),
            payload(valid, baseDigest="A" * 64), payload(valid, baseDigest="short"),
            *(payload(valid, revision=value) for value in (0, -1, 1.1, True, "1", 2**53)),
            *(payload({**valid, **fields}) for fields in (
                {"itemId": "{" + ITEM_ID + "}"}, {"itemId": "bad"}, {"dxMm": 21}, {"dyMm": -21},
                {"dwMm": 10.1}, {"dhMm": -10.1}, {"fontSizeDeltaPt": 4.1}, {"dxMm": "[% $x %]"},
                {"dyMm": True}, {"dwMm": None}, {"dhMm": float("nan")}, {"fontSizeDeltaPt": float("inf")},
            )),
            *({k: v for k, v in payload(valid).items() if k != key} for key in payload(valid)),
        ]
        for revision in invalid:
            with self.subTest(revision=revision), self.assertRaises(LayoutRevisionError):
                validate_layout_revision(revision)


class LayoutRevisionGeometryTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")
        profile = TemporaryDirectory(prefix="layout-revision-")
        cls.addClassCleanup(profile.cleanup)
        cls.app = QgsApplication([], False, profile.name)
        cls.app.initQgis()

    def setUp(self):
        self.layout = QgsPrintLayout(QgsProject.instance())
        self.layout.initializeDefaults()
        self.layout.pageCollection().page(0).setPageSize(QgsLayoutSize(100, 100))

    def item(self, kind=QgsLayoutItemShape, x=20, y=30, width=25, height=15):
        item = kind(self.layout)
        self.layout.addLayoutItem(item)
        item.attemptResize(QgsLayoutSize(width, height))
        item.attemptMove(QgsLayoutPoint(x, y))
        return item

    def apply(self, *operations, **options):
        apply_layout_revision(self.layout, payload(*operations), **{**BINDING, **options})

    def test_moves_and_resizes_rotated_label_and_preserves_content(self):
        label = self.item(QgsLayoutItemLabel)
        label.setText("Survey area")
        fmt = label.textFormat()
        fmt.setSizeUnit(Qgis.RenderUnit.Points)
        fmt.setSize(12)
        label.setTextFormat(fmt)
        label.setReferencePoint(QgsLayoutItem.Middle)
        label.setItemRotation(30)
        anchor = label.mapToScene(label.rect().center())

        self.apply(edit(label, dxMm=2, dyMm=-3, dwMm=-3, dhMm=4, fontSizeDeltaPt=2.5))

        actual = label.mapToScene(label.rect().center())
        self.assertAlmostEqual(actual.x(), anchor.x() + 2)
        self.assertAlmostEqual(actual.y(), anchor.y() - 3)
        self.assertAlmostEqual(label.rect().width(), 22)
        self.assertAlmostEqual(label.rect().height(), 19)
        self.assertAlmostEqual(label.textFormat().size(), 14.5)
        self.assertEqual(label.text(), "Survey area")
        self.assertEqual(label.itemRotation(), 30)
        self.assertTrue(label.isVisible())

    def test_handles_baseline_item_mapping_and_non_mm_layout_units(self):
        self.layout.setUnits(Qgis.LayoutUnit.Centimeters)
        self.layout.pageCollection().page(0).setPageSize(QgsLayoutSize(100, 100))
        item = self.item()
        self.apply({"itemId": ITEM_ID.upper(), "dyMm": 5}, items_by_id={ITEM_ID: item})
        self.assertAlmostEqual(item.scenePos().y(), 3.5)
        self.assertAlmostEqual(item.rect().width(), 2.5)

    def test_checks_every_target_before_mutation(self):
        item = self.item()
        narrow = self.item(width=5)
        near_edge = self.item(x=80, width=15)
        for operation in (edit(narrow, dwMm=-5), edit(narrow, dwMm=-6), edit(near_edge, dxMm=6),
                          edit(near_edge, fontSizeDeltaPt=1), {"itemId": ITEM_ID, "dyMm": 1}):
            with self.subTest(operation=operation), self.assertRaises(LayoutRevisionError) as refusal:
                self.apply(edit(item, dxMm=5), operation)
            self.assertEqual(refusal.exception.code, TARGET)
            self.assertAlmostEqual(item.scenePos().x(), 20)

    def test_rejects_a_rotated_item_whose_target_corners_escape(self):
        item = self.item(width=10, height=40)
        item.setReferencePoint(QgsLayoutItem.Middle)
        item.setItemRotation(45)
        item.attemptMove(QgsLayoutPoint(82, 50))
        with self.assertRaises(LayoutRevisionError) as refusal:
            self.apply(edit(item, dxMm=8))
        self.assertEqual(refusal.exception.code, TARGET)

    def test_rejects_stale_binding_page_edits_and_atlas(self):
        item = self.item()
        for stale in ({"base_digest": "b" * 64}, {"revision": 2}, {"layout_id": "another"}):
            with self.subTest(stale=stale), self.assertRaises(LayoutRevisionError) as refusal:
                self.apply(edit(item, dxMm=2), **stale)
            self.assertEqual(refusal.exception.code, "LAYOUT_REVISION_BINDING_MISMATCH")
        with self.assertRaises(LayoutRevisionError):
            self.apply(edit(self.layout.pageCollection().page(0), dwMm=1))
        self.layout.atlas().setEnabled(True)
        with self.assertRaises(LayoutRevisionError):
            self.apply(edit(item, dxMm=2))
        self.layout.atlas().setEnabled(False)
        self.layout.pageCollection().addPage(QgsLayoutItemPage(self.layout))
        with self.assertRaises(LayoutRevisionError):
            self.apply(edit(item, dxMm=2))
        self.assertAlmostEqual(item.scenePos().x(), 20)

    def test_rejects_font_targets_outside_absolute_bounds(self):
        label = self.item(QgsLayoutItemLabel)
        for base, delta in ((5, -0.01), (48, 0.01)):
            fmt = label.textFormat()
            fmt.setSizeUnit(Qgis.RenderUnit.Points)
            fmt.setSize(base)
            label.setTextFormat(fmt)
            with self.subTest(base=base), self.assertRaises(LayoutRevisionError) as refusal:
                self.apply(edit(label, fontSizeDeltaPt=delta))
            self.assertEqual(refusal.exception.code, TARGET)
            self.assertAlmostEqual(label.textFormat().size(), base)

    def test_reads_back_geometry_after_qgis_overrides_requested_move_or_resize(self):
        for property_key, delta in (
            (QgsLayoutObject.DataDefinedProperty.PositionX, {"dxMm": 3}),
            (QgsLayoutObject.DataDefinedProperty.ItemWidth, {"dwMm": 3}),
        ):
            item = self.item()
            item.dataDefinedProperties().setProperty(property_key, QgsProperty.fromValue(24))
            operation = edit(item, **delta)
            with self.subTest(delta=delta), self.assertRaises(LayoutRevisionError) as refusal:
                self.apply(operation)
            self.assertEqual(refusal.exception.code, READBACK)
            self.assertEqual(refusal.exception.item_id, operation["itemId"])

    def test_accepts_small_geometry_error_but_rejects_page_escape(self):
        for x, should_fit in ((20, True), (80, False)):
            item = self.item(x=x, width=15)
            move = item.attemptMove

            def nudge(point, move_item=move):
                move_item(QgsLayoutPoint(point.x() + 0.02, point.y()))

            with self.subTest(x=x), patch.object(item, "attemptMove", side_effect=nudge):
                if should_fit:
                    self.apply(edit(item, dxMm=5))
                else:
                    with self.assertRaises(LayoutRevisionError) as refusal:
                        self.apply(edit(item, dxMm=5))
                    self.assertEqual(refusal.exception.code, READBACK)
                self.assertAlmostEqual(item.scenePos().x(), x + 5.02)

    def test_rejects_a_page_size_change_during_application(self):
        item = self.item()
        page = self.layout.pageCollection().page(0)
        move = item.attemptMove

        def move_and_shrink_page(point):
            move(point)
            page.setPageSize(QgsLayoutSize(30, 30))

        with patch.object(item, "attemptMove", side_effect=move_and_shrink_page), self.assertRaises(LayoutRevisionError) as refusal:
            self.apply(edit(item, dxMm=5))
        self.assertEqual(refusal.exception.code, READBACK)


if __name__ == "__main__":
    unittest.main()
