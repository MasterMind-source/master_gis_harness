"""Fit and score CPU baselines or linear estimators on disjoint spatial blocks."""
from collections import Counter
from hashlib import file_digest, sha256
import json
from math import fsum, isfinite, sqrt
from random import Random
from statistics import fmean

from pyproj import CRS
from shapely import get_coordinates
from shapely.geometry import Point, mapping, shape

from .scaffold import asset, encode_document, read_json, roots, sample_id, write_results
from .split import assert_isolated, require_spatial_blocks, spatial_block_split


def _numeric(value):
    return type(value) in (int, float) and isfinite(value)


def _footprints(data, grid):
    samples, seen = [], set()
    for row in data["samples"]:
        key = sample_id(row["id"])
        geom = shape(row["geometry"])
        if (key in seen or geom.is_empty or not geom.is_valid or geom.has_z or geom.has_m or
                geom.geom_type == "GeometryCollection" or
                not all(isfinite(value) for point in get_coordinates(geom) for value in point) or
                CRS.from_user_input(row.get("crs", grid)) != grid):
            raise ValueError("Use unique IDs and valid finite 2D geometries in the common projected metre CRS")
        seen.add(key)
        samples.append(dict(id=key, image_id="table", geometry=mapping(geom)))
    return sorted(samples, key=lambda row: row["id"])


def _development_values(data, config, plan):
    ids = {row["id"] for group in ("train", "val") for row in plan[group]}
    values, target_type = {}, None
    if config.get("artifactKind"):
        from pyarrow.parquet import read_table

        columns = list(dict.fromkeys(["id", *config["features"], config["target"]]))
        keys = [row["sourceId"] for row in data["samples"] if row["id"] in ids]
        table = read_table(data["path"], columns=columns, filters=[("id", "in", keys)])
        records = ((str(row["id"]), row) for row in table.to_pylist())
    else:
        records = ((row["id"], row["properties"]) for row in data["samples"] if row["id"] in ids)
    for key, props in records:
        features = [props.get(name) for name in config["features"]]
        target = props.get(config["target"])
        if not features or not all(map(_numeric, features)):
            raise ValueError(f"Sample {key} needs a finite number for every feature column")
        if config["task"] == "regression":
            if not _numeric(target):
                raise ValueError(f"Sample {key} needs a finite numeric target")
        elif not (type(target) is int or isinstance(target, str) and target.strip()) or (
                target_type is not None and type(target) is not target_type):
            raise ValueError(f"Sample {key} needs a nonempty string or integer target of a consistent type")
        target_type = type(target)
        values[key] = features, target
    if values.keys() != ids:
        raise ValueError("Development rows differ from the spatial split")
    return values


def _fit(config, rows, values):
    x, y = zip(*(values[row["id"]] for row in rows))
    classification = config["task"] == "classification"
    if classification and len(set(y)) < 2:
        raise ValueError("Each classification training partition needs at least two classes")
    constant = min(Counter(y).items(), key=lambda pair: (-pair[1], pair[0]))[0] if classification else fmean(y)

    def baseline(rows):
        return [constant] * len(rows)

    if config["estimator"] == "baseline":
        return dict(kind="constant", value=constant), baseline, baseline

    from sklearn.linear_model import LogisticRegression, Ridge
    from sklearn.preprocessing import StandardScaler

    scaler = StandardScaler()
    scaled = scaler.fit_transform(x)
    estimator = LogisticRegression(random_state=config["seed"], max_iter=1000) if classification else Ridge(solver="svd")
    estimator.fit(scaled, y)
    model = dict(kind="logistic-regression" if classification else "ridge-regression",
                 mean=scaler.mean_.tolist(), scale=scaler.scale_.tolist(),
                 coefficients=estimator.coef_.tolist(), intercept=estimator.intercept_.tolist())
    if classification:
        model["classes"] = estimator.classes_.tolist()

    def predict(rows):
        return estimator.predict(scaler.transform(rows)).tolist()

    return model, predict, baseline


def _score(config, rows, values, predict, labels):
    x, actual = zip(*(values[row["id"]] for row in rows))
    predicted = predict(x)
    if config["task"] == "regression":
        residuals = [p - y for p, y in zip(predicted, actual)]
        return dict(count=len(rows), mae=fmean(map(abs, residuals)),
                    rmse=sqrt(fmean(r * r for r in residuals)), meanBias=fmean(residuals))
    if set(actual).difference(labels):
        raise ValueError("Evaluation contains a class missing from the training partition")
    counts = Counter(zip(actual, predicted))
    confusion = [[counts[a, p] for p in labels] for a in labels]
    support = [sum(row) for row in confusion]
    positives = [sum(col) for col in zip(*confusion)]
    hits = [row[i] for i, row in enumerate(confusion)]
    f1 = [2 * hit / (total + pred) for hit, total, pred in zip(hits, support, positives) if total + pred]
    return dict(count=len(rows), labels=labels, confusion=confusion, macroF1=fsum(f1) / len(f1),
                recall=[hit / total if total else None for hit, total in zip(hits, support)])


def _evaluate(config, train, val, values):
    model, predict, baseline = _fit(config, train, values)
    labels = sorted({values[row["id"]][1] for row in train}) if config["task"] == "classification" else []
    return model, dict(model=_score(config, val, values, predict, labels),
                       baseline=_score(config, val, values, baseline, labels))


def _cross_validate(config, plan, values):
    groups = {}
    for row in plan["train"]:
        groups.setdefault(tuple(row["block"]), []).append(row)
    count = config["folds"]
    require_spatial_blocks(groups)
    if not 2 <= count <= min(10, len(groups)):
        raise ValueError("Cross-validation needs 2 to 10 folds and at least one occupied training block per fold")
    shuffled = list(plan["train"])
    Random(config["seed"]).shuffle(shuffled)
    spatial, random = [], []
    offset = 0
    for i in range(count):
        held_out = list(groups)[i::count]
        val = [row for key in held_out for row in groups[key]]
        train = [row for key in groups if key not in held_out for row in groups[key]]
        assert_isolated(dict(train=train, val=val, test=[], buffer=plan["buffer"]))
        _, metrics = _evaluate(config, train, val, values)
        spatial.append(dict(validationBlocks=held_out, validationIds=[row["id"] for row in val], validation=metrics))

        end = offset + len(val)
        val = shuffled[offset:end]
        _, metrics = _evaluate(config, shuffled[:offset] + shuffled[end:], val, values)
        random.append(dict(validationIds=[row["id"] for row in val], validation=metrics))
        offset = end

    # Positive deltas measure optimism in random CV for both loss and score.
    metric = "rmse" if config["task"] == "regression" else "macroF1"

    def average(folds):
        return fmean(fold["validation"]["model"][metric] for fold in folds)

    delta = average(random) - average(spatial)
    return dict(crossValidation=spatial, randomCrossValidation=random,
                spatialLeakageDelta=-delta if metric == "rmse" else delta)


def _load_table(root, config):
    kind = config.get("artifactKind")
    if kind is None:
        return read_json(asset(root, config["inputPath"], "json"))

    path = asset(root, config["inputPath"], r"(?i:(?:geo)?parquet)")
    if config.get("inputSha256"):
        with path.open("rb") as stream:
            if file_digest(stream, "sha256").hexdigest() != config["inputSha256"]:
                raise ValueError("Decoded input SHA-256 differs")
    from pyarrow.parquet import ParquetFile

    geo = kind == "geoparquet"
    coords = config.get("coordinates", {})
    if config["target"] in ("id", coords.get("x"), coords.get("y")):
        raise ValueError("The target must be independent of split identifiers and coordinates")
    with ParquetFile(path) as table:
        if (b"geo" in (table.schema_arrow.metadata or {})) != geo:
            raise ValueError("Parquet kind differs from its geometry metadata")
        if geo:
            import geopandas as gpd

            geometry = json.loads(table.schema_arrow.metadata[b"geo"])["primary_column"]
            frame = gpd.read_parquet(path, columns=["id", geometry])
            if frame.crs is None:
                raise ValueError("Declare the GeoParquet CRS in geometry metadata")
            crs = frame.crs
            records = frame[["id"]].to_dict("records")
            geometries = frame.geometry
        else:
            crs = coords["crs"]
            records = table.read(columns=["id", coords["x"], coords["y"]]).to_pylist()
            if not all(_numeric(row[coords["x"]]) and _numeric(row[coords["y"]]) for row in records):
                raise ValueError("Provide finite numeric X/Y values")
            geometries = [Point(row[coords["x"]], row[coords["y"]]) for row in records]
    samples = [dict(id=str(row["id"]) if type(row["id"]) is int else row["id"],
                    geometry=mapping(geometry), sourceId=row["id"])
               for row, geometry in zip(records, geometries, strict=True)]
    return dict(crs=crs, path=path, samples=samples)


def run(config):
    """Fit only on training blocks and export inert model parameters and validation metrics."""
    root, output = roots()
    features = config["features"]
    if (config["task"] not in ("classification", "regression") or config["estimator"] not in ("baseline", "scikit-learn") or
            len(set(features)) != len(features) or config["target"] in features):
        raise ValueError("Use a supported task and estimator with unique features excluding the target")
    data = _load_table(root, config)
    grid = CRS.from_user_input(data["crs"])
    samples = _footprints(data, grid)
    plan = spatial_block_split(samples, crs=grid, block_size=config["blockSize"],
                               buffer=config["buffer"], seed=config["seed"])
    split_digest = sha256(encode_document(plan)).hexdigest()
    values = _development_values(data, config, plan)
    del data
    cv = _cross_validate(config, plan, values) if config["folds"] else dict(crossValidation=[])
    model, validation = _evaluate(config, plan["train"], plan["val"], values)
    write_results(output, documents={
        "eval-tabular-splits.json": plan,
        "eval-tabular-metrics.json": dict(seed=config["seed"], splitSha256=split_digest, validation=validation, **cv),
        "checkpoints-tabular-model.json": dict(task=config["task"], target=config["target"], features=features,
                                             trainingRows=len(plan["train"]), seed=config["seed"],
                                             splitSha256=split_digest, **model),
    }, metrics={
        "training_rows": len(plan["train"]), "validation_rows": len(plan["val"]),
        "test_rows": len(plan["test"]), "quarantined_rows": len(plan["quarantine"]),
        "cv_folds": len(cv["crossValidation"]),
    })
