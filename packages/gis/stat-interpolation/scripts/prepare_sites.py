"""Controlled preprocessing of a single verified observation cohort, outside the Tool."""

from collections import defaultdict
from math import fsum, isfinite
from statistics import pstdev


def prepare_sites(records, *, duplicate_policy="reject", missing_policy="reject", sentinels=()):
    """Group exact XY after filtering. Records carry x, y, value, CRS, unit, time and support."""
    if duplicate_policy not in ("mean", "reject") or missing_policy not in ("exclude", "reject"):
        raise ValueError("Unsupported policy")
    if len(sentinels) > 32 or any(type(v) not in (float, int) or not -1e100 <= v <= 1e100 for v in sentinels):
        raise ValueError("Invalid missing sentinel")
    grouped = defaultdict(list)
    cohort = None
    excluded = total = 0
    for x, y, z, crs, unit, time, support in records:
        total += 1
        if total > 8192:
            raise ValueError("Raw sample budget exceeded")
        context = crs, unit, time, support
        if not all(isinstance(v, str) and v.strip() and len(v) <= 256 for v in context):
            raise ValueError("Missing observation context")
        if cohort is not None and cohort != context:
            raise ValueError("Incompatible observation context")
        cohort = context
        if any(type(v) not in (float, int) or not -1e9 <= v <= 1e9 for v in (x, y)):
            raise ValueError("Invalid coordinates")
        if z is not None and type(z) not in (float, int):
            raise ValueError("Invalid measurement")
        if z is None or (type(z) is float and not isfinite(z)) or z in sentinels:
            if missing_policy != "exclude":
                raise ValueError("Missing measurement")
            excluded += 1
            continue
        if abs(z) > 1e100 or (type(z) is int and abs(z) > 2**53):
            raise ValueError("Unsafe measurement")
        key = (float(x) or 0.0, float(y) or 0.0)
        if key in grouped and duplicate_policy == "reject":
            raise ValueError("Duplicate XY")
        grouped[key].append(float(z))
    if len(grouped) < 3:
        raise ValueError("Insufficient unique sites")
    sites, groups = [], []
    for (x, y), values in sorted(grouped.items()):
        values.sort()
        mean = fsum(values) / len(values)
        sites.append((x, y, mean))
        groups.append(dict(x=x, y=y, count=len(values), mean=mean, population_sd=pstdev(values)))
    return sites, dict(duplicate_policy=duplicate_policy, missing_policy=missing_policy,
                       sentinels=sorted(sentinels), input_rows=total, excluded=excluded,
                       unique_sites=len(sites), duplicate_rows=total-excluded-len(sites),
                       context=dict(zip(("crs", "unit", "time", "support"), cohort)), groups=groups)
