"""Apply a verified layout revision to a private PyQGIS candidate on its owning thread."""

from dataclasses import dataclass
import math
import re

from qgis.PyQt.QtCore import QRectF
from qgis.core import (
    Qgis, QgsLayoutItem, QgsLayoutItemGroup, QgsLayoutItemLabel, QgsLayoutItemPage,
    QgsLayoutPoint, QgsLayoutSize, QgsPalLayerSettings, QgsPrintLayout,
)


# Keep the wire limits in sync with src/layout-revision.ts.
_DELTA_LIMITS = {"dxMm": 20, "dyMm": 20, "dwMm": 10, "dhMm": 10, "fontSizeDeltaPt": 4}
_UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"
                   r"|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff", re.I)
_MM = Qgis.LayoutUnit.Millimeters
_MIN_ITEM_MM = 0.1
_MIN_FONT_PT, _MAX_FONT_PT = 5, 48
_GEOMETRY_TOLERANCE_MM = 0.05
_FONT_TOLERANCE_PT = 0.01
_ROUNDING = 1e-7
_INVALID = "INVALID_LAYOUT_REVISION"
_BINDING = "LAYOUT_REVISION_BINDING_MISMATCH"
_TARGET = "LAYOUT_REVISION_TARGET_REFUSED"
_READBACK = "LAYOUT_REVISION_READBACK_FAILED"


class LayoutRevisionError(ValueError):
    """Expected refusal, with a stable code and the affected baseline item ID when applicable."""

    def __init__(self, code, message, item_id=None):
        super().__init__(message)
        self.code = code
        self.item_id = item_id


def _matches(value, pattern):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def _bounded(value, low, high):
    return type(value) in (int, float) and low <= value <= high


def validate_layout_revision(value):
    """Return the decoded revision after validating its fields, limits and unique item IDs."""
    if not isinstance(value, dict) or value.keys() != {"baseDigest", "revision", "layoutId", "operations"}:
        raise LayoutRevisionError(_INVALID, "Supply the four layout revision fields.")
    number = value["revision"]
    if not (_matches(value["baseDigest"], r"[a-f0-9]{64}")
            and _bounded(number, 1, 2**53 - 1) and int(number) == number
            and _matches(value["layoutId"], r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}")):
        raise LayoutRevisionError(_INVALID, "Use a SHA-256 digest, positive integer revision, and layout ID.")
    operations = value["operations"]
    if not isinstance(operations, list) or not 1 <= len(operations) <= 32:
        raise LayoutRevisionError(_INVALID, "Supply 1 to 32 item revisions.")
    seen = set()
    for operation in operations:
        if (not isinstance(operation, dict) or operation.keys() - _DELTA_LIMITS.keys() != {"itemId"}
                or not _matches(operation["itemId"], _UUID)):
            raise LayoutRevisionError(_INVALID, "Use an item UUID and only position, size, and font-size deltas.")
        item_id = operation["itemId"].lower()
        deltas = [(operation[key], limit) for key, limit in _DELTA_LIMITS.items() if key in operation]
        if (item_id in seen or not all(_bounded(delta, -limit, limit) for delta, limit in deltas)
                or not any(delta != 0 for delta, _ in deltas)):
            raise LayoutRevisionError(_INVALID, "Supply bounded deltas with a nonzero change for each distinct item.", item_id)
        seen.add(item_id)
    return value


@dataclass(frozen=True)
class _ItemTarget:
    item_id: str
    item: QgsLayoutItem
    geometry: tuple[float, float, float, float]
    bounds: tuple[float, float, float, float]
    resize: bool
    move: bool
    font_pt: float | None


def _anchor(item, rect):
    # QGIS numbers reference points left-to-right across three rows, starting at the upper left.
    row, column = divmod(int(item.referencePoint()), 3)
    return item.mapToScene(rect.x() + column * rect.width() / 2, rect.y() + row * rect.height() / 2)


def _bounds(rect, mm_per_unit):
    return tuple(value * mm_per_unit for value in (rect.left(), rect.top(), rect.right(), rect.bottom()))


def _fits(bounds, page):
    left, top, right, bottom = bounds
    return (all(math.isfinite(value) for value in bounds)
            and page[0] - _ROUNDING <= left <= right <= page[2] + _ROUNDING
            and page[1] - _ROUNDING <= top <= bottom <= page[3] + _ROUNDING)


def _within(actual, expected, tolerance):
    return all(math.isfinite(value) and abs(value - target) <= tolerance for value, target in zip(actual, expected))


def _single_page(layout):
    if isinstance(layout, QgsPrintLayout) and not layout.atlas().enabled():
        pages = layout.pageCollection()
        if pages.pageCount() == 1:
            return pages.page(0)
    return None


def _font_scale(item, fmt):
    unit = fmt.sizeUnit()
    if unit == Qgis.RenderUnit.Points:
        return 1
    if unit == Qgis.RenderUnit.Millimeters:
        return 72 / 25.4
    if unit == Qgis.RenderUnit.Pixels:
        dpi = item.layout().renderContext().dpi()
        if math.isfinite(dpi) and dpi > 0:
            return 72 / dpi
    return None


def _target_font(item, operation, item_id):
    change = operation.get("fontSizeDeltaPt", 0)
    if change == 0:
        return None
    if not isinstance(item, QgsLayoutItemLabel) or item.mode() != QgsLayoutItemLabel.ModeFont:
        raise LayoutRevisionError(_TARGET, "Font-size deltas require a font-mode layout label.", item_id)
    fmt = item.textFormat()
    scale = _font_scale(item, fmt)
    properties = fmt.dataDefinedProperties()
    if (scale is None or properties.isActive(QgsPalLayerSettings.Size)
            or properties.isActive(QgsPalLayerSettings.FontSizeUnit)):
        raise LayoutRevisionError(_TARGET, "The layout label needs a fixed size in points, millimetres, or pixels.", item_id)
    target = fmt.size() * scale + change
    if not _MIN_FONT_PT <= target <= _MAX_FONT_PT:
        raise LayoutRevisionError(_TARGET, "Keep the resulting font size between 5 and 48 points.", item_id)
    return target


def _plan(item, item_id, operation, page_bounds, mm_per_unit):
    rect = item.rect()
    anchor = _anchor(item, rect)
    dx, dy, dw, dh = (operation.get(key, 0) for key in ("dxMm", "dyMm", "dwMm", "dhMm"))
    x, y = anchor.x() * mm_per_unit + dx, anchor.y() * mm_per_unit + dy
    width, height = rect.width() * mm_per_unit + dw, rect.height() * mm_per_unit + dh
    if not (all(math.isfinite(value) for value in (x, y, width, height))
            and width >= _MIN_ITEM_MM and height >= _MIN_ITEM_MM):
        raise LayoutRevisionError(_TARGET, "Keep the resulting item width and height at least 0.1 mm.", item_id)

    # Project the resized, rotated rectangle about the same reference point used by attemptMove.
    resized = QRectF(rect.x(), rect.y(), width / mm_per_unit, height / mm_per_unit)
    resized_anchor = _anchor(item, resized)
    scene = item.mapRectToScene(resized)
    scene.translate(x / mm_per_unit - resized_anchor.x(), y / mm_per_unit - resized_anchor.y())
    target_bounds = _bounds(scene, mm_per_unit)
    if not _fits(target_bounds, page_bounds):
        raise LayoutRevisionError(_TARGET, "Keep the entire revised item inside the page.", item_id)
    return _ItemTarget(item_id, item, (x, y, width, height), target_bounds,
                       resize=dw != 0 or dh != 0, move=dx != 0 or dy != 0,
                       font_pt=_target_font(item, operation, item_id))


def _apply(target):
    item = target.item
    x, y, width, height = target.geometry
    if target.font_pt is not None:
        fmt = item.textFormat()
        fmt.setSize(target.font_pt / _font_scale(item, fmt))
        item.setTextFormat(fmt)
    if target.resize:
        item.attemptResize(QgsLayoutSize(width, height, _MM))
    if target.move:
        item.attemptMove(QgsLayoutPoint(x, y, _MM))
    item.refresh()
    item.update()


def _verify(target, page_bounds, mm_per_unit):
    item = target.item
    rect = item.rect()
    anchor = _anchor(item, rect)
    actual = tuple(value * mm_per_unit for value in (anchor.x(), anchor.y(), rect.width(), rect.height()))
    bounds = _bounds(item.mapRectToScene(rect), mm_per_unit)
    if not _fits(bounds, page_bounds):
        raise LayoutRevisionError(_READBACK, "QGIS placed the revised item outside the page.", target.item_id)
    if (min(actual[2:]) < _MIN_ITEM_MM - _ROUNDING
            or not _within(actual, target.geometry, _GEOMETRY_TOLERANCE_MM)
            or not _within(bounds, target.bounds, _GEOMETRY_TOLERANCE_MM)):
        raise LayoutRevisionError(_READBACK, "QGIS item geometry differs from the target by more than the allowed error.", target.item_id)
    if target.font_pt is not None:
        fmt = item.textFormat()
        scale = _font_scale(item, fmt)
        if scale is not None:
            actual_pt = fmt.size() * scale
            if (_MIN_FONT_PT - _ROUNDING <= actual_pt <= _MAX_FONT_PT + _ROUNDING
                    and abs(actual_pt - target.font_pt) <= _FONT_TOLERANCE_PT):
                return
        raise LayoutRevisionError(_READBACK, "QGIS did not apply the requested font size.", target.item_id)


def apply_layout_revision(layout, value, *, base_digest, revision, layout_id, items_by_id=None):
    """Apply deltas to a private QgsPrintLayout built from the verified baseline.

    Pass the trusted baseline digest, revision and layout ID independently of value.
    By default item UUIDs resolve in the layout. For a regenerated layout, supply a
    trusted mapping from lowercase baseline UUIDs to live items in that layout.
    All targets are checked before editing. A read-back failure can leave partial
    edits in the candidate; discard it before rendering or publishing any output.
    """
    payload = validate_layout_revision(value)
    if (payload["baseDigest"], payload["revision"], payload["layoutId"]) != (base_digest, revision, layout_id):
        raise LayoutRevisionError(_BINDING, "The revision refers to a different baseline layout.")
    page = _single_page(layout)
    if page is None:
        raise LayoutRevisionError(_TARGET, "Revise a single-page print layout with Atlas disabled.")
    mm_per_unit = layout.convertFromLayoutUnits(1.0, _MM).length()
    page_bounds = _bounds(page.mapRectToScene(page.rect()), mm_per_unit)
    if (not math.isfinite(mm_per_unit) or mm_per_unit <= 0 or not all(map(math.isfinite, page_bounds))
            or page_bounds[0] >= page_bounds[2] or page_bounds[1] >= page_bounds[3]):
        raise LayoutRevisionError(_TARGET, "The layout page needs finite, positive dimensions.")

    targets, seen = [], set()
    for operation in payload["operations"]:
        item_id = operation["itemId"].lower()
        item = layout.itemByUuid("{" + item_id + "}") if items_by_id is None else items_by_id.get(item_id)
        if (not isinstance(item, QgsLayoutItem) or isinstance(item, (QgsLayoutItemPage, QgsLayoutItemGroup))
                or item.scene() != layout or item.isGroupMember() or item.uuid() in seen):
            raise LayoutRevisionError(_TARGET, "Use a distinct, ungrouped item from the candidate layout.", item_id)
        seen.add(item.uuid())
        targets.append(_plan(item, item_id, operation, page_bounds, mm_per_unit))

    try:
        for target in targets:
            _apply(target)
        actual_page = _single_page(layout)
        if (actual_page is None or actual_page != page
                or not _within(_bounds(actual_page.mapRectToScene(actual_page.rect()), mm_per_unit), page_bounds, _ROUNDING)):
            raise LayoutRevisionError(_READBACK, "The candidate's page changed during the revision.")
        for target in targets:
            _verify(target, page_bounds, mm_per_unit)
    except LayoutRevisionError:
        raise
    except Exception as cause:
        raise LayoutRevisionError(_READBACK, "QGIS could not apply and verify the candidate revision.", target.item_id) from cause
