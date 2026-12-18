"""Steepest descending D8 flow, upstream basin and connected static inundation."""
import json
import sys

import numpy as np

sys.path.insert(0, '/app')
from grid import area, job, options, publish, read, require, values

source, = job['inputs']
grid = read(source, 1)
dem = values(grid)
valid = np.isfinite(dem)
h, w = dem.shape
r, c, level = options['row'], options['column'], options['waterLevelM']
require(set(options) == {'row', 'column', 'waterLevelM'} and type(r) is type(c) is int
        and 0 <= r < h and 0 <= c < w and valid[r, c] and type(level) in (int, float))
directions = [(0, 1), (1, 1), (1, 0), (1, -1), (0, -1), (-1, -1), (-1, 0), (-1, 1)]
dx, dy = grid.GetGeoTransform()[1::4]
target = np.full(h*w, -1)
codes = np.zeros((h, w))
edge = np.zeros((h, w), bool)
slopes = np.zeros((h, w))
padded = np.pad(dem, 1, constant_values=np.nan)
for bit, (i, j) in enumerate(directions):
    z = padded[1+i:1+i+h, 1+j:1+j+w]
    edge |= ~np.isfinite(z)
    slope = (dem - z) / np.hypot(i*dy, j*dx)
    choose = np.isfinite(slope) & (slope > slopes)
    slopes[choose] = slope[choose]
    codes[choose] = 1 << bit
    keys = np.flatnonzero(choose)
    target[keys] = keys + i*w + j
# Strict descent is acyclic. Flats and pits are terminal cells.
order = np.argsort(dem.ravel())
acc = valid.ravel().astype(int)
basin = np.zeros(h*w, bool)
basin[r*w+c] = True
for k in order[::-1]:
    if target[k] >= 0:
        acc[target[k]] += acc[k]
for k in order:
    if target[k] >= 0:
        basin[k] |= basin[target[k]]
basin = basin.reshape(dem.shape)
wet = np.zeros(dem.shape, bool)
stack = [(r, c)]
while stack:
    i, j = stack.pop()
    if 0 <= i < h and 0 <= j < w and basin[i, j] and dem[i, j] < level and not wet[i, j]:
        wet[i, j] = True
        stack.extend((i+a, j+b) for a, b in directions)
_, flow, mask, depth = publish(grid, dict(d8=codes, accumulation=acc.reshape(dem.shape),
                                         basin=basin, depthM=np.where(wet, level-dem, 0)), valid)
require(flow[r, c] == np.nansum(mask))
print(json.dumps(dict(basinCells=int(flow[r, c]), floodedCells=int((depth > 0).sum()), pixelAreaM2=area(grid),
                      waterLevelM=level, maxDepthM=np.nanmax(depth), selectedBasinTruncated=bool(edge[mask == 1].any()))))
