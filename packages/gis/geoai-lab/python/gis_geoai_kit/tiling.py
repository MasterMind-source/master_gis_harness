"""Clip source windows without losing skew, rotation or the padded origin."""
from dataclasses import dataclass

import numpy as np
from shapely import box

from .projection import Affine


@dataclass(frozen=True)
class Tile:
    """Source window dimensions exclude padding. The affine includes it."""
    col: int
    row: int
    width: int
    height: int
    padding: tuple[int, int, int, int]
    affine: Affine

    @property
    def valid(self):
        left, top, _, _ = self.padding
        return box(left, top, left + self.width, top + self.height)

    @property
    def offset(self):
        return self.col - self.padding[0], self.row - self.padding[1]

    def extract(self, array, fill=0):
        """Slice the last two axes (row, column) of a raster."""
        left, top, right, bottom = self.padding
        cut = array[..., self.row:self.row + self.height, self.col:self.col + self.width]
        if cut.shape[-2:] != (self.height, self.width):
            raise ValueError("Window outside raster")
        return np.pad(cut, [(0, 0)] * (cut.ndim - 2) + [(top, bottom), (left, right)],
                      constant_values=fill)


def window(affine, col, row, width, height, padding=(0, 0, 0, 0)):
    """Describe an in-bounds source window and left, top, right, bottom padding."""
    if (len(padding) != 4 or min(width, height) < 1 or
            any(type(v) is not int or v < 0 for v in (col, row, width, height, *padding))):
        raise ValueError("Invalid raster window or padding")
    return Tile(col, row, width, height, tuple(padding),
                affine.shifted(col - padding[0], row - padding[1]))


def tiles(affine, width, height, size, overlap=0):
    """Yield square padded windows, stopping when each axis reaches the last pixel."""
    if not 0 <= overlap < size or min(width, height) < 1:
        raise ValueError("Invalid overlap or dimensions")
    step = size - overlap
    for y in range(0, max(1, height - overlap), step):
        for x in range(0, max(1, width - overlap), step):
            w, h = min(size, width - x), min(size, height - y)
            yield window(affine, x, y, w, h, (0, 0, size - w, size - h))
