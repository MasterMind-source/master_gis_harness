"""Freeze four synthetic geographic blocks with overlap and one empty window per block."""
import json
from pathlib import Path

import numpy as np

from gis_geoai_kit import vision

assets = Path("/input/assets")
assets.mkdir()
row, col = np.indices((640, 640))
x, y = col / 640, row / 640
mask = ((row % 320 < 225) | (col % 320 < 225)).astype(np.uint8)
np.save(assets / "features.npy", np.stack([x, y]).astype("<f4"), allow_pickle=False)
np.save(assets / "labels.npy", (x + 2*y).astype("<f4"), allow_pickle=False)
np.save(assets / "mask.npy", mask, allow_pickle=False)
grid = [0, 1, 0, 640, 0, -1]
scene = dict(id="terrain", affine=grid, width=640, height=640, mask="assets/mask.npy",
             rasters=[dict(path="assets/features.npy", affine=grid)],
             labels=dict(path="assets/labels.npy", affine=grid))
(assets / "vision.json").write_text(json.dumps(dict(crs="EPSG:32650", scenes=[scene])))
vision.run(dict(task="continuous_regression", unit="m", inputPath="assets/vision.json",
                blockSize=320, buffer=2, seed=13, tileSize=256, tileOverlap=32))
