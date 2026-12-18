"""GDAL pixel/line coordinates, with optional axis-stable reprojection."""
from dataclasses import dataclass
from math import isfinite

from pyproj import Transformer
from shapely import box, transform


@dataclass(frozen=True)
class Affine:
    """GDAL order. Integer corner (0, 0) is the outer upper left of the raster."""
    x0: float
    a: float
    b: float
    y0: float
    d: float
    e: float

    def __post_init__(self):
        if not all(map(isfinite, (*self.gdal, self.det))) or self.det == 0:
            raise ValueError("Expected a finite invertible affine transform")

    @property
    def gdal(self):
        return self.x0, self.a, self.b, self.y0, self.d, self.e

    @property
    def det(self):
        return self.a * self.e - self.b * self.d

    def to_map(self, col, row, *, center=False):
        """Use the same center flag on both legs of a round trip."""
        col, row = col + 0.5 * center, row + 0.5 * center
        return self.x0 + self.a * col + self.b * row, self.y0 + self.d * col + self.e * row

    def to_pixel(self, x, y, *, center=False):
        u, v = x - self.x0, y - self.y0
        return ((self.e * u - self.b * v) / self.det - 0.5 * center,
                (self.a * v - self.d * u) / self.det - 0.5 * center)

    def shifted(self, col, row):
        x, y = self.to_map(col, row)
        return Affine(x, self.a, self.b, y, self.d, self.e)


class Projection:
    """Project shapely points and polygons, including interior rings, vertex by vertex."""

    def __init__(self, affine: Affine, source_crs, target_crs):
        self.affine = affine
        self.crs = Transformer.from_crs(source_crs, target_crs, always_xy=True, allow_ballpark=False)

    def forward(self, geometry, *, center=False):
        def project(x, y):
            return self.crs.transform(*self.affine.to_map(x, y, center=center), errcheck=True)
        return transform(geometry, project, interleaved=False)

    def inverse(self, geometry, *, center=False):
        def unproject(x, y):
            point = self.crs.transform(x, y, direction="INVERSE", errcheck=True)
            return self.affine.to_pixel(*point, center=center)
        return transform(geometry, unproject, interleaved=False)

    def project_box(self, left, top, right, bottom):
        """Preserve all four corners instead of returning an axis-aligned envelope."""
        return self.forward(box(left, top, right, bottom))
