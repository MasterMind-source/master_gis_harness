"""OLS residual diagnostics with a directed nearest-neighbour spatial weights matrix."""
import json
from pathlib import Path
import sys

import numpy as np

job = json.load(sys.stdin)
source, = job['inputs']
path = Path(job['output'])
table = json.loads(Path(source).read_bytes())
x, y, xy = [np.array(table[k], dtype=float) for k in ('x', 'y', 'coordinates')]
n, p = x.shape
if (path.suffix != '.json' or set(job['options']) != {'sha256'} or not 1 <= p <= 32 or not p+1 < n <= 2000
        or y.shape != (n,) or xy.shape != (n, 2) or not all(np.isfinite(v).all() for v in (x, y, xy))
        or len(np.unique(xy, axis=0)) != n):
    raise ValueError('Invalid observations')
design = np.column_stack([np.ones(n), x])
if np.linalg.cond(design) > 1e10:
    raise ValueError('Ill-conditioned design')
pinv = np.linalg.pinv(design)
beta = pinv @ y
residual = y - design @ beta
leverage = (design * pinv.T).sum(axis=1)
if np.min(1-leverage) < 1e-6 or np.linalg.norm(residual) <= np.linalg.norm(y)*1e-12 or not np.var(y):
    raise ValueError('Undefined diagnostics')
hc3 = np.linalg.norm(pinv * (residual / (1-leverage)), axis=1)
squared = residual**2
if not np.var(squared):
    raise ValueError('Undefined auxiliary regression')
bp = n * (1 - np.var(squared - design @ (pinv @ squared)) / np.var(squared))
centered = residual - residual.mean()
nearest = []
for i, point in enumerate(xy):
    dist = ((xy-point)**2).sum(axis=1)
    dist[i] = np.inf
    nearest.append(int(dist.argmin()))
stats = dict(observations=n, rSquared=1-squared.mean()/np.var(y), rmse=np.sqrt(squared.mean()),
             moranI=(centered @ centered[nearest])/(centered @ centered),
             breuschPaganLM=max(0., bp), hc3SE=hc3.tolist())
# Suppress sub-picounit BLAS variation in displayed statistics, retaining full residuals.
stats = {key: ([round(v, 12) for v in value] if isinstance(value, list) else round(value, 12))
         for key, value in stats.items()}
report = dict(diagnostics=stats, coefficients=beta.tolist(), residuals=residual.tolist(), neighbours=nearest)
if job.get('verify'):
    saved = json.loads(path.read_bytes())
    if saved != report:
        raise ValueError('Residual readback mismatch')
    print(json.dumps(saved['diagnostics'], allow_nan=False))
else:
    path.write_text(json.dumps(report, allow_nan=False), encoding='utf-8')
