"""Climatology and exact trend statistics for a single timestamped observation series."""
import csv
from datetime import datetime, timezone
import json
from math import erfc, fsum, isfinite, log, sqrt
from pathlib import Path
from statistics import median


def observations(data):
    rows = data["observations"]
    if not isinstance(rows, list) or not 4 <= len(rows) <= 2000:
        raise ValueError("Expected 4 to 2000 observations")
    parsed = []
    for row in rows:
        time = datetime.fromisoformat(row["timestamp"])
        value = row["value"]
        if time.utcoffset() is None or type(value) not in (int, float) or not isfinite(value):
            raise ValueError("Observations require a timestamp with offset and a finite numeric value")
        parsed.append((time.astimezone(timezone.utc), value))
    parsed.sort()
    if any(a[0] == b[0] for a, b in zip(parsed, parsed[1:])):
        raise ValueError("Observation timestamps must be unique")
    return parsed


def climatology(rows, period):
    """Group by UTC month or by zero-based position within a fixed observation cycle."""
    groups = {}
    keys = []
    for index, (time, value) in enumerate(rows):
        key = time.month if period is None else index % period
        keys.append(key)
        groups.setdefault(key, []).append(value)
    climate = {}
    for key, values in sorted(groups.items()):
        mean = fsum(values) / len(values)
        std = sqrt(fsum((value - mean) ** 2 for value in values) / len(values))
        climate[key] = {"period": key, "n": len(values), "mean": mean, "std": std}

    series = []
    for (time, value), key in zip(rows, keys):
        mean, std = climate[key]["mean"], climate[key]["std"]
        anomaly = value - mean
        series.append({"timestamp": time.isoformat(), "value": value, "period": key, "climatology_mean": mean,
                       "anomaly": anomaly, "z_anomaly": anomaly / std if std else None})
    return list(climate.values()), series


def sen_mann_kendall(x, y, alpha):
    """Return Sen's slope, median residual intercept and the normal-approximation MK test."""
    slopes = []
    score = 0
    for j, (end_x, end_y) in enumerate(zip(x, y)):
        for i in range(j):
            delta = end_y - y[i]
            slopes.append(delta / (end_x - x[i]))
            score += (delta > 0) - (delta < 0)
    slope = median(slopes)
    counts = {}
    for value in y:
        counts[value] = counts.get(value, 0) + 1
    n = len(y)
    correction = sum(t * (t - 1) * (2 * t + 5) for t in counts.values())
    variance = (n * (n - 1) * (2 * n + 5) - correction) / 18
    z = (score - ((score > 0) - (score < 0))) / sqrt(variance) if variance else 0.0
    p = erfc(abs(z) / sqrt(2))
    trend = "no_trend"
    if p < alpha:
        trend = "increasing" if z > 0 else "decreasing"
    return {"slope": slope, "intercept": median([yi - slope * xi for xi, yi in zip(x, y)]),
            "S": score, "variance": variance, "Z": z, "p_value": p, "trend": trend}


def fits(points):
    """Return slope and SSE for every prefix using centered online least squares."""
    mean_x = mean_y = xx = xy = sse = 0.0
    results = []
    for n, (x, y) in enumerate(points, 1):
        dx, dy = x - mean_x, y - mean_y
        if n > 2:
            residual = dy - xy / xx * dx
            sse += residual ** 2 / (1 + 1 / (n - 1) + dx ** 2 / xx)
        mean_x += dx / n
        mean_y += dy / n
        xx += dx * (x - mean_x)
        xy += dx * (y - mean_y)
        results.append((xy / xx if n > 1 else 0.0, sse))
    return results


def segmented(x, y, rows, minimum):
    """Fit independent lines on either side of the earliest minimum-SSE split."""
    points = list(zip(x, y))
    n = len(points)
    left = fits(points)
    right = fits(reversed(points))[::-1]
    split = min(range(minimum, n - minimum + 1), key=lambda i: left[i - 1][1] + right[i][1])
    pre, left_sse = left[split - 1]
    post, right_sse = right[split]
    combined = left_sse + right_sse
    single = left[-1][1]
    delta_bic = n * (log(single) - log(combined)) - 3 * log(n) if single > 0 and combined > 0 else None
    return {"breakpoint_index": split, "breakpoint_timestamp": rows[split][0].isoformat(),
            "pre_slope": pre, "post_slope": post, "slope_delta": post - pre, "single_sse": single,
            "segmented_sse": combined, "sse_improvement": max(0.0, single - combined), "delta_bic": delta_bic}


def run(request):
    """Read observations.json and return metrics with an optional series artifact."""
    if request["protocol"] != "gis.extension.invoke.v1" or request["kind"] != "operator":
        raise ValueError("Expected a v1 operator invocation")
    params = request["params"]
    source = request["inputs"].get("observations.json") or request["inputs"]["source"]
    rows = observations(json.loads(Path(source).read_text(encoding="utf-8")))
    period = params.get("period")
    minimum = params.get("min_segment_length", 3)
    alpha = params.get("alpha", 0.05)
    if (period is not None and (type(period) is not int or not 1 <= period <= len(rows))
            or type(minimum) is not int or not 2 <= minimum <= len(rows) // 2
            or not 0 < alpha < 1):
        raise ValueError("Invalid period, minimum segment length or significance level")
    climate, series = climatology(rows, period)
    x = [(time - rows[0][0]).total_seconds() / 86400 for time, _ in rows]
    y = [value for _, value in rows]
    value = {"n": len(rows), "origin_timestamp": rows[0][0].isoformat(), "slope_unit": "value_per_day",
             "climatology_basis": "utc_month" if period is None else "observation_cycle", "climatology": climate,
             "theil_sen_mann_kendall": sen_mann_kendall(x, y, alpha), "segmented": segmented(x, y, rows, minimum)}
    files = []
    artifact = params.get("artifact")
    if artifact:
        name = "series." + artifact
        with (Path(request["output_dir"]) / name).open("x", encoding="utf-8", newline="") as output:
            if artifact == "json":
                json.dump(series, output, allow_nan=False)
            else:
                writer = csv.DictWriter(output, fieldnames=list(series[0]))
                writer.writeheader()
                writer.writerows(series)
        files.append(name)
    return {"value": value, "files": files}
