"""Collocate target observations with station footprints and quantify measurement error."""
from bisect import bisect_left
import csv
from datetime import datetime, timezone
import json
from math import asin, cos, exp, fsum, hypot, isfinite, radians, sin, sqrt
from pathlib import Path


def number(value):
    if type(value) not in (int, float) or not isfinite(value):
        raise ValueError("Expected a finite numeric value")
    return value


def observation(row):
    time = datetime.fromisoformat(row["timestamp"])
    lat, lon = number(row["lat"]), number(row["lon"])
    if time.utcoffset() is None or abs(lat) > 90 or abs(lon) > 180:
        raise ValueError("Expected a timestamp with offset and WGS84 latitude/longitude")
    return time.astimezone(timezone.utc), lat, lon, number(row["value"])


def distance_metres(lat_a, lon_a, lat_b, lon_b):
    lat_a, lat_b = radians(lat_a), radians(lat_b)
    lon_delta = (lon_b - lon_a + 180) % 360 - 180
    a = sin((lat_b - lat_a) / 2) ** 2 + cos(lat_a) * cos(lat_b) * sin(radians(lon_delta) / 2) ** 2
    return 2 * 6371008.8 * asin(sqrt(min(1, a)))


def stations(reference):
    grouped = {}
    for row in reference:
        station = row["station_id"]
        if not isinstance(station, str) or not station:
            raise ValueError("Reference observations require a station_id")
        grouped.setdefault(station, []).append(observation(row))
    indexed = {}
    for station, rows in sorted(grouped.items()):
        rows.sort()
        times = [row[0] for row in rows]
        if len(set(times)) != len(times):
            raise ValueError("Reference timestamps must be unique within a station")
        indexed[station] = (times, rows)
    return indexed


def candidates(target, indexed, tolerance, radius):
    """Pick the closest eligible time per station, breaking time ties toward the earlier reading."""
    time, lat, lon, _ = target
    selected = []
    for station, (times, rows) in indexed.items():
        split = bisect_left(times, time)
        before, after = split - 1, split
        while before >= 0 or after < len(rows):
            earlier = (time - times[before]).total_seconds() if before >= 0 else float("inf")
            later = (times[after] - time).total_seconds() if after < len(rows) else float("inf")
            offset = min(earlier, later)
            if offset > tolerance:
                break
            if earlier <= later:
                reading = rows[before]
                before -= 1
            else:
                reading = rows[after]
                after += 1
            ref_time, ref_lat, ref_lon, value = reading
            distance = distance_metres(lat, lon, ref_lat, ref_lon)
            if distance <= radius:
                selected.append((distance, offset, station, ref_time, value))
                break
    return sorted(selected)


def weighted(matches, method, weights, sigma):
    if not matches:
        return []
    if method == "nearest":
        return [(matches[0], 1.0)]
    closest = matches[0][0]
    if method == "inverse_distance":
        raw = [closest / m[0] if closest else float(m[0] == 0) for m in matches]
    elif method == "gaussian":
        raw = [1.0 if m[0] == closest else exp(-0.5 * ((m[0] - closest) / sigma) * ((m[0] + closest) / sigma))
               for m in matches]
    else:
        peak = max(weights.get(m[2], 0) for m in matches)
        raw = [weights.get(m[2], 0) / peak for m in matches] if peak else []
    total = fsum(raw)
    return [(match, weight / total) for match, weight in zip(matches, raw) if weight > 0]


def matched_pairs(data, params):
    time_tolerance = number(params["time_tolerance_seconds"])
    radius = number(params["radius_m"])
    method = params["weighting"]
    weights, sigma = params.get("weights", {}), number(params.get("gaussian_sigma_m", 0))
    if (time_tolerance < 0 or radius < 0 or method not in ("nearest", "inverse_distance", "gaussian", "weights")
            or method == "gaussian" and sigma <= 0 or any(number(weight) < 0 for weight in weights.values())
            or method == "weights" and not any(weights.values())):
        raise ValueError("Invalid temporal tolerance, footprint radius or weighting parameters")
    indexed = stations(data["reference"])
    if set(weights) - indexed.keys():
        raise ValueError("Footprint weights reference an unknown station")
    pairs = []
    for row in data["target"]:
        target = observation(row)
        time, lat, lon, value = target
        matches = weighted(candidates(target, indexed, time_tolerance, radius), method, weights, sigma)
        if not matches:
            continue
        reference = fsum(match[4] * weight for match, weight in matches)
        pairs.append({"timestamp": time.isoformat(), "lat": lat, "lon": lon, "target": value, "reference": reference,
                      "error": value - reference, "stations": [
                          {"station_id": station, "timestamp": ref_time.isoformat(), "distance_m": distance,
                           "time_offset_seconds": offset, "weight": weight}
                          for (distance, offset, station, ref_time, _), weight in matches]})
    return pairs


def center(values):
    mean = fsum(values) / len(values)
    return [value - mean for value in values]


def dot(a, b):
    return fsum(x * y for x, y in zip(a, b))


def validation(pairs):
    """Use population moments and target-minus-reference residuals; R2 is squared Pearson R."""
    n = len(pairs)
    if not n:
        return dict(n=0, R=None, R2=None, Bias=None, RMSE=None, ubRMSE=None, MAE=None)
    errors = [pair["error"] for pair in pairs]
    bias = fsum(errors) / n
    centered_errors = [error - bias for error in errors]
    ubrmse = sqrt(dot(centered_errors, centered_errors) / n)
    x, y = (center([pair[field] for pair in pairs]) for field in ("target", "reference"))
    norm_x, norm_y = sqrt(dot(x, x)), sqrt(dot(y, y))
    r = max(-1.0, min(1.0, dot(x, y) / norm_x / norm_y)) if norm_x and norm_y else None
    return dict(n=n, R=r, R2=r * r if r is not None else None, Bias=bias, RMSE=hypot(bias, ubrmse),
                ubRMSE=ubrmse, MAE=fsum(map(abs, errors)) / n)


def triple_collocation(data):
    """Estimate source-scale error SD and linear SNR under the independent-error TC model."""
    labels = ("x", "y", "z")
    series = [[number(value) for value in data[key]] for key in labels]
    n = len(series[0])
    if n < 3 or any(len(values) != n for values in series):
        raise ValueError("Triple collocation requires at least three aligned x/y/z observations")
    centered = [center(values) for values in series]
    result = {"n": n, "sigma_x": None, "sigma_y": None, "sigma_z": None, "snr_x": None, "snr_y": None, "snr_z": None}
    xy, yz, zx = (dot(centered[i], centered[(i + 1) % 3]) / n for i in range(3))
    if not all((xy, yz, zx)) or sum(c < 0 for c in (xy, yz, zx)) % 2:
        return result
    for label, values, (a, b, other) in zip(labels, centered, ((xy, zx, yz), (xy, yz, zx), (yz, zx, xy))):
        signal = a / other * b
        variance = dot(values, values) / n
        noise = variance - signal
        if noise < -1e-12 * variance:
            continue
        result["sigma_" + label] = sqrt(max(0.0, noise))
        result["snr_" + label] = signal / noise if noise > 0 else None
    return result


def run(request):
    """Read observations.json and return validation metrics with optional matched-pair rows."""
    if request["protocol"] != "gis.extension.invoke.v1" or request["kind"] != "operator":
        raise ValueError("Expected a v1 operator invocation")
    params = request["params"]
    source = request["inputs"].get("observations.json") or request["inputs"]["source"]
    data = json.loads(Path(source).read_text(encoding="utf-8"))
    pairs = matched_pairs(data, params)
    value = validation(pairs)
    value["metricFacts"] = [{"scope": "batch", "name": "matched_pairs", "sourceField": "n", "unit": "pairs",
                             "definition": "Target observations with a matched reference", "formulaVersion": "1"}]
    if value["R2"] is not None:
        value["metricFacts"].append({"scope": "batch", "name": "R2", "sourceField": "R2", "unit": "1",
                                     "definition": "Squared Pearson correlation of matched pairs", "formulaVersion": "1"})
    value["TC"] = triple_collocation(data["triple_collocation"]) if "triple_collocation" in data else None
    files = []
    artifact = params.get("artifact")
    if artifact:
        name = "matched-pairs." + artifact
        with (Path(request["output_dir"]) / name).open("x", encoding="utf-8", newline="") as output:
            if artifact == "json":
                json.dump(pairs, output, allow_nan=False)
            else:
                writer = csv.DictWriter(output, fieldnames=["timestamp", "lat", "lon", "target", "reference", "error"],
                                        extrasaction="ignore")
                writer.writeheader()
                writer.writerows(pairs)
        files.append(name)
    return {"value": value, "files": files}
