"""Ordinary kriging and deterministic spatially blocked tabular attribution."""
from collections import defaultdict
from hashlib import sha256
import json
from math import floor, fsum, sqrt
from pathlib import Path

import numpy as np
from scipy.linalg import solve
from scipy.optimize import least_squares
from scipy.spatial import ConvexHull
from scipy.spatial.distance import cdist, pdist, squareform


def samples(data, minimum, maximum):
    """Accept finite planar coordinates and one response for each observation."""
    xy = np.asarray(data["coordinates"], dtype=float)
    y = np.asarray(data["values"], dtype=float)
    if xy.ndim != 2 or xy.shape[1] != 2 or y.shape != (len(xy),) or not minimum <= len(y) <= maximum:
        raise ValueError("Coordinates and observations must align within the sample count limit")
    if not np.all(np.isfinite(xy)) or not np.all(np.isfinite(y)):
        raise ValueError("Samples must be finite")
    return xy, y


def variogram(distance, scale, model):
    """Return unit-sill semivariance for a spherical or exponential model with zero nugget."""
    ratio = distance / scale
    if model == "spherical":
        ratio = np.minimum(ratio, 1)
        return 1.5 * ratio - 0.5 * ratio ** 3
    if model == "exponential":
        return -np.expm1(-ratio)
    raise ValueError("Expected spherical or exponential variogram")


def kriging(data, model):
    """Fit binned pair semivariances and solve the ordinary-kriging system."""
    xy, y = samples(data, 3, 400)
    targets = np.asarray(data["targets"], dtype=float)
    if targets.ndim != 2 or targets.shape[1] != 2 or not 1 <= len(targets) <= 2000 or not np.all(np.isfinite(targets)):
        raise ValueError("Expected 1–2,000 finite target coordinate pairs")
    distances = pdist(xy)
    if distances.min() == 0:
        raise ValueError("Kriging sample coordinates must be unique")
    diameter = distances.max()
    distances /= diameter
    differences = pdist(y[:, None])
    bins = np.minimum((distances * 10).astype(int), 9)
    counts = np.bincount(bins, minlength=10)
    occupied = counts > 0
    counts = counts[occupied]
    lags = np.bincount(bins, weights=distances, minlength=10)[occupied] / counts
    gamma = np.bincount(bins, weights=0.5 * differences ** 2, minlength=10)[occupied] / counts
    empirical = [{"lag": float(lag * diameter), "semivariance": float(g), "pairs": int(n)}
                 for lag, g, n in zip(lags, gamma, counts)]
    peak = gamma.max()
    if peak == 0:
        predicted, variance = np.full(len(targets), y[0]), np.zeros(len(targets))
        scale, sill = 1.0, 0.0
    else:
        fit = least_squares(lambda p: np.sqrt(counts) * (p[1] * variogram(lags, p[0], model) - gamma / peak),
                            x0=(0.5, 1.0), bounds=([max(1e-8, distances.min() / 10), 1e-8], [10.0, 100.0]))
        if not fit.success:
            raise ValueError("Variogram fit did not converge")
        scale, sill = fit.x[0], fit.x[1] * peak
        system = np.ones((len(y) + 1, len(y) + 1))
        system[:-1, :-1] = variogram(squareform(distances), scale, model)
        system[-1, -1] = 0
        delta = cdist(xy, targets) / diameter
        target_gamma = variogram(delta, scale, model)
        weights = solve(system, np.vstack([target_gamma, np.ones(len(targets))]), assume_a="sym")
        predicted = y @ weights[:-1]
        variance = sill * (np.einsum("ij,ij->j", weights[:-1], target_gamma) + weights[-1])
        if np.any(variance < -1e-10 * sill):
            raise ValueError("Kriging produced a negative variance beyond numerical tolerance")
        variance = np.maximum(variance, 0)
        sample, target = np.nonzero(delta == 0)
        predicted[target], variance[target] = y[sample], 0
    return {
        "mode": "kriging", "variogram": {"model": model, "range": float(scale * diameter), "sill": float(sill),
                                         "nugget": 0, "empirical": empirical},
        "predictions": [{"coordinates": point, "prediction": value, "variance": var}
                        for point, value, var in zip(targets.tolist(), predicted.tolist(), variance.tolist())],
    }


def digest(fields):
    return sha256(json.dumps(fields, separators=(",", ":"), allow_nan=False).encode()).hexdigest()


def evaluated_kriging(data, model):
    """Use the same sorted observations, block assignment and scored sites as spatial.interpolate."""
    result = kriging(data, model)
    xy, y = samples(data, 3, 400)
    rows = sorted((x, y, z) for (x, y), z in zip(xy.tolist(), y.tolist()))
    dataset = digest([data.get("crs"), data.get("valueField"), data.get("observationSupport"), rows])
    unit = data.get("valueUnit", "input unit")
    if not isinstance(unit, str) or not unit.strip():
        raise ValueError("Expected a measurement unit")
    if "validation" not in data:
        predictions = result["predictions"]
        result["meanPrediction"] = fsum(item["prediction"] for item in predictions) / len(predictions)
        result["metricFacts"] = [{
            "dataset": dataset, "split": digest(["targets", sorted(item["coordinates"] for item in predictions)]),
            "name": "meanPrediction", "definition": "Mean prediction at requested targets", "unit": unit,
            "formulaVersion": "1", "sourceField": "meanPrediction",
        }]
        return result

    cv = data["validation"]
    folds, size, seed = cv["folds"], cv["blockSize"], cv["seed"]
    xmin, ymin = cv["origin"]
    if (cv["scheme"] != "spatial_block" or type(folds) is not int or not 3 <= folds <= 20
            or type(seed) is not int or not 0 <= seed < 2**32 or not 1e-4 <= size <= 1e9
            or not all(isinstance(data.get(key), str) and data[key].strip()
                       for key in ("crs", "valueField", "observationSupport", "valueUnit"))):
        raise ValueError("Expected spatial block settings and explicit observation metadata")
    blocks = defaultdict(list)
    for row in rows:
        blocks[floor((row[0] - xmin) / size), floor((row[1] - ymin) / size)].append(row)
    if len(blocks) < folds:
        raise ValueError("Not enough occupied validation blocks")
    ordered = sorted(blocks, key=lambda b: (sha256(f"{seed}:{b[0]}:{b[1]}".encode()).digest(), b))
    errors, evaluated = [], []
    for fold in range(folds):
        held = set(ordered[fold::folds])
        train = sorted(row for b in ordered if b not in held for row in blocks[b])
        test = sorted(row for b in held for row in blocks[b])
        if len(train) < 3:
            raise ValueError("Too few training sites")
        points = np.array([row[:2] for row in train])
        ring = points[ConvexHull(points).vertices]
        edges = list(zip(ring, np.roll(ring, -1, axis=0)))
        inside = [(x, y, z) for x, y, z in test
                  if all((bx-ax)*(y-ay) >= (by-ay)*(x-ax) for (ax, ay), (bx, by) in edges)]
        if not inside:
            continue
        fitted = kriging({"coordinates": points, "values": [row[2] for row in train],
                          "targets": [row[:2] for row in inside]}, model)
        for (x, y, z), point in zip(inside, fitted["predictions"]):
            evaluated.append((fold, x, y))
            errors.append(point["prediction"] - z)
    if not errors:
        raise ValueError("No held-out predictions inside training hulls")
    split = digest([folds, float(size), seed, float(xmin), float(ymin), evaluated])
    n = len(errors)
    result["metrics"] = {"rmse": sqrt(fsum(e * e for e in errors) / n), "mae": fsum(map(abs, errors)) / n,
                         "bias": fsum(errors) / n, "predicted_count": n, "test_count": len(rows)}
    result["metricFacts"] = [
        {"dataset": dataset, "split": split, "name": name, "definition": definition, "unit": unit,
         "formulaVersion": "1", "sourceField": "metrics." + name}
        for name, definition in [
            ("rmse", "Root mean squared error on predicted spatial holdouts"),
            ("mae", "Mean absolute error on predicted spatial holdouts"),
            ("bias", "Mean prediction minus observation on predicted spatial holdouts"),
        ]
    ]
    return result


def attribution(data):
    """Use contiguous coordinate blocks for out-of-fold scores and permutation importance."""
    from sklearn.ensemble import HistGradientBoostingRegressor
    from sklearn.inspection import partial_dependence, permutation_importance
    from sklearn.metrics import r2_score, root_mean_squared_error
    from sklearn.model_selection import GroupKFold

    xy, y = samples(data, 30, 5000)
    covariates = data["covariates"]
    if not isinstance(covariates, dict) or not 1 <= len(covariates) <= 10 or {"x", "y"} & covariates.keys():
        raise ValueError("Supply 1–10 named covariate columns with names distinct from x and y")
    names = ["x", "y", *sorted(covariates)]
    matrix = np.column_stack([xy, *(covariates[name] for name in names[2:])]).astype(float)
    if matrix.shape != (len(y), len(names)) or not np.all(np.isfinite(matrix)):
        raise ValueError("Covariates must be finite observation-aligned columns")
    distinct = [np.unique(axis, return_inverse=True) for axis in xy.T]
    levels, ranks = max(distinct, key=lambda item: len(item[0]))
    if len(levels) < 3:
        raise ValueError("Spatial CV requires at least three distinct positions along one axis")
    folds = min(5, len(levels))
    blocks = ranks * folds // len(levels)
    predicted = np.empty_like(y)
    permutation = []
    model = HistGradientBoostingRegressor(random_state=42, max_iter=120, max_leaf_nodes=15,
                                          min_samples_leaf=5, early_stopping=False)
    for train, held_out in GroupKFold(n_splits=folds).split(matrix, y, blocks):
        model.fit(matrix[train], y[train])
        predicted[held_out] = model.predict(matrix[held_out])
        permuted = permutation_importance(model, matrix[held_out], y[held_out], n_repeats=5, random_state=42,
                                          scoring="neg_root_mean_squared_error", n_jobs=1)
        permutation.append(permuted.importances)
    effects = np.concatenate(permutation, axis=1)
    importance = sorted(
        [{"feature": name, "importance": float(mean), "std": float(std)}
         for name, mean, std in zip(names, effects.mean(axis=1), effects.std(axis=1))],
        key=lambda item: -item["importance"],
    )
    model.fit(matrix, y)
    fitted = model.predict(matrix)
    pdp = []
    for index, name in enumerate(names):
        effect = partial_dependence(model, matrix, [index], method="brute", grid_resolution=20)
        pdp.append({"feature": name, "grid_values": effect["grid_values"][0].tolist(),
                    "average": effect["average"][0].tolist()})
    return {
        "mode": "attribution", "n": len(y),
        "cv": {"folds": folds, "R2": r2_score(y, predicted), "RMSE": root_mean_squared_error(y, predicted)},
        "fit": {"R2": r2_score(y, fitted), "RMSE": root_mean_squared_error(y, fitted)},
        "feature_importances": importance, "pdp": pdp,
    }


def run(request):
    """Publish interpolation or attribution results from the staged observations."""
    if request["protocol"] != "gis.extension.invoke.v1" or request["kind"] != "operator":
        raise ValueError("Expected an operator invocation")
    data = json.loads(Path(request["inputs"]["observations.json"]).read_text(encoding="utf-8"))
    params = request["params"]
    if params["mode"] == "kriging":
        value = evaluated_kriging(data, params.get("variogram", "spherical"))
    elif params["mode"] == "attribution":
        value = attribution(data)
    else:
        raise ValueError("Expected kriging or attribution mode")
    name = "spatial-ml.json"
    with (Path(request["output_dir"]) / name).open("x", encoding="utf-8") as file:
        json.dump(value, file, separators=(",", ":"), allow_nan=False)
    return {"value": value, "files": [name]}
