"""Weighted linear combination over the common valid domain."""
import json
import sys

import numpy as np

sys.path.insert(0, '/app')
from grid import job, options, publish, read, require, same, values

grids = [read(path, 1) for path in job['inputs']]
weights, costs = options['weights'], options['costs']
require(set(options) == {'weights', 'costs'} and len(weights) == len(costs) == len(grids) >= 2
        and all(type(w) in (int, float) and 0 < w < float('inf') for w in weights)
        and all(type(c) is bool for c in costs) and all(same(grids[0], grid) for grid in grids))
valid = np.logical_and.reduce([np.isfinite(values(grid)) for grid in grids])
require(valid.any() and np.isfinite(sum(weights)))
score = np.zeros(valid.shape)
for grid, w, cost in zip(grids, weights, costs):
    x = values(grid)[valid]
    require(x.max() > x.min())
    norm = (x - x.min()) / (x.max() - x.min())
    score[valid] += (1 - norm if cost else norm) * (w / sum(weights))
result, = publish(grids[0], {'suitability': score.clip(0, 1)}, valid)
x = result[valid]
print(json.dumps(dict(validCells=x.size, criteria=len(grids), minScore=x.min(), maxScore=x.max(),
                      meanScore=float(x.mean().clip(x.min(), x.max())))))
