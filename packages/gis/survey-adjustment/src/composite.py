"""Check one ordered closed traverse from observed increments and interior angles."""
import json
import math
from pathlib import Path
import sys

job = json.load(sys.stdin)
source, = job['inputs']
path = Path(job['output'])
legs = json.loads(Path(source).read_bytes())['legs']
limits = job['options']
fields = {'eastM', 'northM', 'interiorDeg', 'riseM'}


def number(value):
    return type(value) in (float, int) and math.isfinite(value)


if (path.suffix != '.json' or not 3 <= len(legs) <= 4096
        or set(limits) != {'linearToleranceM', 'angularToleranceArcsec', 'elevationToleranceM'}
        or not all(number(t) and t >= 0 for t in limits.values())
        or not all(set(row) == fields and all(map(number, row.values())) and 0 < row['interiorDeg'] < 360
                   and math.hypot(row['eastM'], row['northM']) > 0 for row in legs)):
    raise ValueError('Invalid closed traverse')
sums = {key: math.fsum(row[key] for row in legs) for key in fields}
stats = dict(legs=len(legs), linearM=math.hypot(sums['eastM'], sums['northM']),
             angularArcsec=3600*(sums['interiorDeg']-(len(legs)-2)*180), elevationM=sums['riseM'], **limits)
if job.get('verify'):
    saved = json.loads(path.read_bytes())
    if saved != stats:
        raise ValueError('Misclosure readback mismatch')
    print(json.dumps(saved, allow_nan=False))
else:
    path.write_text(json.dumps(stats, allow_nan=False), encoding='utf-8')
