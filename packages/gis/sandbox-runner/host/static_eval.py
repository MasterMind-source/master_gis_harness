"""Inspect inert GeoAI artifacts and score frozen holdouts in the offline CPU image."""
from contextlib import contextmanager
from hashlib import sha256
from itertools import groupby
import json
from math import fsum, isfinite, prod, sqrt
from pathlib import Path
import re
from statistics import fmean
import sys


class Invalid(ValueError):
    """Stable refusal code that can cross the worker boundary."""


def require(condition, code="INVALID_ARTIFACT"):
    if not condition:
        raise Invalid(code)


def fields(value, keys):
    require(type(value) is dict and value.keys() == set(keys.split()))


def unique(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs))
    return result


def load_json(data):
    def nonfinite(_value):
        raise Invalid("NONFINITE")

    return json.loads(bytes(data), object_pairs_hook=unique,
                      parse_constant=nonfinite, parse_float=finite_float)


def finite_float(text):
    number = float(text)
    require(isfinite(number), "NONFINITE")
    return number


def number(value, lower=-float("inf"), upper=float("inf")):
    require(type(value) in (int, float))
    require(isfinite(value), "NONFINITE")
    require(lower <= value <= upper)
    return value


def integer(value, lower=0, upper=2**53-1):
    require(type(value) is int and lower <= value <= upper)
    return value


def text(value, limit=256):
    require(type(value) is str and 0 < len(value) <= limit and value.isprintable())
    return value


def array(value, lower=0, upper=65536):
    require(type(value) is list and lower <= len(value) <= upper)
    return value


def hash_json(value):
    return sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()


# Float encodings used by the audited trainers. BF16 finiteness can be checked without a library-specific dtype.
DTYPES = {key: key.lower() for key in ("I8", "I16", "I32", "I64", "U8", "U16", "U32", "U64", "F16", "F32", "F64")}
DTYPES = {key: ("<" + value[0] + str(int(value[1:]) // 8)) for key, value in DTYPES.items()}
DTYPES.update(BOOL="u1", BF16="<u2")


def check_values(data, dtype):
    import numpy as np

    values = np.frombuffer(data, dtype=DTYPES[dtype])
    # Bound temporary masks while checking every element of a large tensor.
    for start in range(0, len(values), 1 << 20):
        chunk = values[start:start+(1 << 20)]
        if dtype == "BF16":
            require(not ((chunk & 0x7f80) == 0x7f80).any(), "NONFINITE")
        elif dtype.startswith("F"):
            require(np.isfinite(chunk).all(), "NONFINITE")
        elif dtype == "BOOL":
            require(not (chunk > 1).any())


def tensor_size(dtype, shape):
    import numpy as np

    require(type(dtype) is str and dtype in DTYPES, "UNSUPPORTED_DTYPE")
    return prod(shape) * np.dtype(DTYPES[dtype]).itemsize


def safetensors(data):
    length = int.from_bytes(data[:8], "little")
    require(2 <= length <= min(1 << 20, len(data)-8) and data[8] == ord("{"))
    header = load_json(data[8:8+length])
    require(type(header) is dict)
    metadata = header.pop("__metadata__", {})
    require(type(metadata) is dict and all(type(value) is str for value in metadata.values()))
    require(1 <= len(header) <= 4096)
    body = data[8+length:]
    spans, schema = [], {}
    for name, entry in header.items():
        text(name, 512)
        fields(entry, "dtype shape data_offsets")
        dtype = entry["dtype"]
        shape = [integer(dim, 0, 2**31-1) for dim in array(entry["shape"], upper=16)]
        start, end = (integer(v, upper=len(body)) for v in array(entry["data_offsets"], 2, 2))
        require(end >= start and end-start == tensor_size(dtype, shape))
        spans.append((start, end, dtype))
        schema[name] = dict(dtype=dtype, shape=shape)
    cursor = 0
    for start, end, dtype in sorted(spans):
        require(start == cursor)
        check_values(body[start:end], dtype)
        cursor = end
    require(cursor == len(body))
    return dict(check="named_tensors", tensorCount=len(schema), tensorSchemaSha256=hash_json(schema))


# Only the protobuf wire forms and ONNX fields needed to inspect inline numeric graphs.
# ONNX Runtime checks the complete model before readback. Its bytes API receives no sidecar paths.
def varint(data, cursor):
    value = 0
    for shift in range(0, 70, 7):
        require(cursor < len(data))
        byte = data[cursor]
        cursor += 1
        value |= (byte & 127) << shift
        if byte < 128:
            require(value < 2**64)
            return value, cursor
    raise Invalid("INVALID_ARTIFACT")


def wire(data):
    cursor, count = 0, 0
    while cursor < len(data):
        tag, cursor = varint(data, cursor)
        key, kind = tag >> 3, tag & 7
        count += 1
        require(0 < key < 2**29 and count <= 250000)
        if kind == 0:
            value, cursor = varint(data, cursor)
        else:
            if kind == 2:
                size, cursor = varint(data, cursor)
            else:
                require(kind in (1, 5))
                size = 8 if kind == 1 else 4
            require(cursor + size <= len(data))
            value = data[cursor:cursor+size]
            cursor += size
        yield key, kind, value


ONNX_DTYPES = {
    1: "F32", 2: "U8", 3: "I8", 4: "U16", 5: "I16", 6: "I32",
    7: "I64", 9: "BOOL", 10: "F16", 11: "F64", 12: "U32", 13: "U64", 16: "BF16",
}
TYPED_DATA = {1: 4, 7: 7, 11: 10, 12: 11, 13: 11}


def packed(kind, value):
    if kind == 0:
        yield value
    else:
        require(kind == 2)
        pos = 0
        while pos < len(value):
            item, pos = varint(value, pos)
            yield item


def fixed(kind, value, dtype):
    width = 4 if dtype == "F32" else 8
    require(kind in (2, 5 if width == 4 else 1) and len(value) % width == 0)
    check_values(value, dtype)
    return len(value) // width


def inspect_tensor(data):
    dims, contents, dtype, raw = [], [], None, None
    for key, kind, value in wire(data):
        if key == 1:
            for dim in packed(kind, value):
                dims.append(integer(dim, upper=2**31-1))
                require(len(dims) <= 16)
        elif key == 2:
            require(kind == 0 and dtype is None)
            dtype = value
        elif key == 9:
            require(kind == 2 and raw is None)
            raw = value
        elif key in (3, 13, 14):
            # Segment and external data cannot carry any tensor bytes into this worker.
            require(key == 14 and kind == 0 and value == 0, "UNSUPPORTED_ONNX")
        elif key in (4, 5, 6, 7, 10, 11):
            contents.append((key, kind, value))
    require(dtype in ONNX_DTYPES, "UNSUPPORTED_DTYPE")
    name = ONNX_DTYPES[dtype]
    count = prod(dims)
    if raw is not None:
        require(not contents and len(raw) == tensor_size(name, dims))
        check_values(raw, name)
        return
    stored = 0
    for key, kind, value in contents:
        require(key == TYPED_DATA.get(dtype, 5))
        if name in ("F32", "F64"):
            stored += fixed(kind, value, name)
        else:
            for item in packed(kind, value):
                stored += 1
                if name in ("F16", "BF16"):
                    require(item < 2**16)
                    mask = 0x7c00 if name == "F16" else 0x7f80
                    require(item & mask != mask, "NONFINITE")
    require(stored == count)


def inspect_onnx(data):
    def visit(record, role, depth=0):
        require(depth <= 48)
        items = 0
        for key, kind, value in wire(record):
            if role == "model":
                require(key not in (20, 25), "UNSUPPORTED_ONNX")  # Training graphs and local functions.
                children = {7: "graph", 8: "opset"}
            elif role == "graph":
                require(key != 15, "UNSUPPORTED_ONNX")  # Sparse initializers.
                children = {1: "node", 5: "tensor"}
            elif role == "node":
                if key == 7:
                    require(kind == 2 and bytes(value) in (b"", b"ai.onnx"), "UNSUPPORTED_ONNX")
                children = {5: "attribute"}
            elif role == "attribute":
                require(key not in (22, 23, 21), "UNSUPPORTED_ONNX")  # Sparse tensors and forwarded attributes.
                if key in (2, 7):
                    fixed(kind, value, "F32")
                children = {5: "tensor", 6: "graph", 10: "tensor", 11: "graph"}
            else:
                if key == 1:
                    require(kind == 2 and bytes(value) in (b"", b"ai.onnx"), "UNSUPPORTED_ONNX")
                children = {}
            child = children.get(key)
            if child:
                require(kind == 2)
                if child == "tensor":
                    inspect_tensor(value)
                else:
                    visit(value, child, depth+1)
            if role == "model" and key == 7:
                items += 1
        if role == "model":
            require(items == 1)

    visit(data, "model")


@contextmanager
def cpu_onnx(data):
    """Check embedded tensors and open a CPU-only session from model bytes."""
    inspect_onnx(data)
    import onnxruntime as ort
    from onnxruntime.capi.onnxruntime_pybind11_state import (
        Fail, InvalidArgument, InvalidGraph, InvalidProtobuf, NotImplemented, RuntimeException,
    )

    options = ort.SessionOptions()
    options.intra_op_num_threads = options.inter_op_num_threads = 1
    try:
        yield ort.InferenceSession(bytes(data), options, providers=["CPUExecutionProvider"]), ort.__version__
    except (TypeError, ValueError, RuntimeError, Fail, InvalidArgument,
            InvalidGraph, InvalidProtobuf, NotImplemented, RuntimeException) as error:
        if isinstance(error, Invalid):
            raise
        raise Invalid("ONNX_READBACK_FAILED") from error


ONNX_FLOATS = {"tensor(float)": "float32", "tensor(float16)": "float16", "tensor(double)": "float64"}


def onnx(data):
    import numpy as np

    try:
        with cpu_onnx(data) as (session, version):
            dtypes = {**ONNX_FLOATS, **{f"tensor({name})": name for name in ("int32", "int64", "uint8", "bool")}}
            inputs, elements = {}, 0
            for spec in session.get_inputs():
                require(len(spec.shape) <= 8 and spec.type in dtypes, "UNSUPPORTED_ONNX")
                shape = [integer(dim, 1, 2**24) if type(dim) is int else 1 for dim in spec.shape]
                elements += prod(shape)
                require(elements <= 4 * 1024 * 1024, "BUDGET_EXCEEDED")
                inputs[spec.name] = np.zeros(shape, dtype=dtypes[spec.type])
            specs = session.get_outputs()
            require(1 <= len(specs) <= 256 and all(len(spec.shape) <= 16 for spec in specs), "BUDGET_EXCEEDED")
            outputs = session.run(None, inputs)
    except ModuleNotFoundError as error:
        if error.name != "onnxruntime":
            raise
        return dict(check="onnx_structure", inference="UNAVAILABLE")
    require(outputs and all(isinstance(out, np.ndarray) and out.size > 0 and out.dtype.kind in "biuf"
                            for out in outputs), "ONNX_READBACK_FAILED")
    require(sum(out.size for out in outputs) <= 4 * 1024 * 1024, "BUDGET_EXCEEDED")
    require(all(np.isfinite(out).all() for out in outputs), "NONFINITE")
    return dict(check="onnx_structure", inference="CPU_ZERO_INPUT", inputCount=len(inputs),
                outputShapes=[list(out.shape) for out in outputs], onnxruntime=version)


def label(value):
    return integer(value, -2**53+1) if type(value) is int else text(value)


def labels(values):
    values = [label(item) for item in array(values, 1, 512)]
    require(all(type(item) is type(values[0]) for item in values) and values == sorted(set(values)))
    return values


def model_prediction(model, samples=None):
    """Validate a numeric model and apply it to supplied rows or one static probe."""
    if samples is None and type(model) is dict and model.keys() == {"weight"}:
        weights = [number(v) for v in array(model["weight"], 4, 4)]
        return "linear_binary", int(number(fsum(weights)) > 0)

    require(type(model) is dict)
    task, kind = model.get("task"), model.get("kind")
    require(task in ("classification", "regression"))
    common = "task target features trainingRows seed kind"
    if "splitSha256" in model:
        require(re.fullmatch(r"[a-f0-9]{64}", text(model["splitSha256"], 64)))
        common += " splitSha256"
    if kind == "constant":
        fields(model, common + " value")
    elif task == "regression":
        require(kind == "ridge-regression")
        fields(model, common + " mean scale coefficients intercept")
    else:
        require(kind == "logistic-regression")
        fields(model, common + " mean scale coefficients intercept classes")
    features = [text(v) for v in array(model["features"], 1, 512)]
    require(len(set(features)) == len(features) and text(model["target"]) not in features)
    integer(model["trainingRows"], 1)
    integer(model["seed"], 0, 2**32-1)
    size = len(features)
    if samples is not None:
        require(samples.ndim == 2 and samples.shape[1] == size and len(samples) > 0)
    if kind == "constant":
        value = (label if task == "classification" else number)(model["value"])
        return kind, value if samples is None else [value] * len(samples)

    means = [number(v) for v in array(model["mean"], size, size)]
    scales = [number(v, 0) for v in array(model["scale"], size, size)]
    require(all(scales))
    if task == "regression":
        classes, count = None, 1
        rows, offsets = [model["coefficients"]], [model["intercept"]]
    else:
        classes = labels(model["classes"])
        require(len(classes) >= 2)
        count = 1 if len(classes) == 2 else len(classes)
        rows = array(model["coefficients"], count, count)
        offsets = array(model["intercept"], count, count)
    coefficients = [[number(v) for v in array(row, size, size)] for row in rows]
    intercepts = [number(v) for v in offsets]

    if samples is None:
        transformed = [number((1 - mean) / scale) for mean, scale in zip(means, scales)]
        scores = []
        for row, offset in zip(coefficients, intercepts):
            terms = [number(a*b) for a, b in zip(transformed, row)]
            scores.append(number(fsum([*terms, offset])))
        if classes is None:
            return kind, scores[0]
        best = int(scores[0] > 0) if count == 1 else max(range(count), key=scores.__getitem__)
        return kind, classes[best]

    import numpy as np

    coefficients = np.asarray(coefficients, dtype=np.float64).T
    predictions = []
    # Bound temporary feature and class-score matrices.
    for start in range(0, len(samples), 1024):
        with np.errstate(over="ignore", invalid="ignore"):
            batch = samples[start:start + 1024].astype(np.float64, copy=False)
            transformed = (batch - means) / scales
            scores = transformed @ coefficients + intercepts
        require(np.isfinite(transformed).all() and np.isfinite(scores).all(), "NONFINITE")
        if classes is None:
            predictions.extend(scores[:, 0].tolist())
        else:
            best = scores[:, 0] > 0 if count == 1 else np.argmax(scores, axis=1)
            predictions.extend(classes[int(index)] for index in best)
    return kind, predictions


def confusion_totals(matrix):
    """Return support, diagonal hits and macro F1 over present classes."""
    actual = [sum(row) for row in matrix]
    predicted = [sum(col) for col in zip(*matrix)]
    hits = [row[i] for i, row in enumerate(matrix)]
    f1 = [2*hit / (support + prediction) for hit, support, prediction in zip(hits, actual, predicted)
          if support + prediction]
    require(f1)
    return actual, hits, fmean(f1)


def metric_set(value, classification):
    require(type(value) is dict)
    if not classification:
        fields(value, "count mae rmse meanBias")
        count = integer(value["count"], 1)
        mae, rmse, bias = number(value["mae"], 0), number(value["rmse"], 0), number(value["meanBias"])
        tolerance = 1e-12 * max(1, rmse)
        require(abs(bias) <= mae + tolerance and mae <= rmse + tolerance)
        return count, None
    fields(value, "count labels confusion macroF1 recall")
    classes = labels(value["labels"])
    size = len(classes)
    count = integer(value["count"], 1)
    confusion = [[integer(cell, upper=count) for cell in array(row, size, size)]
                 for row in array(value["confusion"], size, size)]
    actual, hits, f1 = confusion_totals(confusion)
    require(sum(actual) == count)
    for recall, support, hit in zip(array(value["recall"], size, size), actual, hits):
        require(recall is None if not support else abs(number(recall, 0, 1) - hit/support) <= 1e-12)
    require(abs(number(value["macroF1"], 0, 1) - f1) <= 1e-12)
    return count, classes


def spatial_metrics(metrics, model, split=None):
    """Validate development metrics and compare paired folds when supplied."""
    require(type(metrics) is dict)
    common = {"seed", "crossValidation", "validation"}
    if "splitSha256" in model or "splitSha256" in metrics:
        require(metrics.get("splitSha256") == model.get("splitSha256") and "splitSha256" in model,
                "SPLIT_MISMATCH")
        common.add("splitSha256")
    paired = {"randomCrossValidation", "spatialLeakageDelta"}
    require(metrics.keys() in (common, common | {"test"}, common | paired))
    require(model.get("task") in ("classification", "regression") and
            integer(metrics["seed"], 0, 2**32-1) == model["seed"])
    classification = model["task"] == "classification"

    def compare(value):
        fields(value, "model baseline")
        actual = metric_set(value["model"], classification)
        require(actual == metric_set(value["baseline"], classification))
        return actual

    validation = compare(metrics["validation"])
    require("classes" not in model or validation[1] == model["classes"])
    if split is not None:
        require(validation[0] == len(split["val"]), "INVALID_SPLIT")
    folds = array(metrics["crossValidation"], upper=64)
    ids, blocks = set(), set()
    paired_cv = paired <= metrics.keys()
    train = {row["id"]: tuple(row["block"]) for row in split["train"]} if split is not None else None
    for fold in folds:
        fields(fold, "validationBlocks validationIds validation")
        fold_ids = cv_ids(fold, ids)
        fold_blocks = [tuple(integer(v, 1-2**53) for v in array(pair, 2, 2))
                       for pair in array(fold["validationBlocks"], 1)]
        require(len(set(fold_blocks)) == len(fold_blocks) and blocks.isdisjoint(fold_blocks))
        blocks.update(fold_blocks)
        if train is not None:
            require(fold_ids <= train.keys() and {train[key] for key in fold_ids} == set(fold_blocks), "INVALID_SPLIT")
        require(len(fold_ids) == compare(fold["validation"])[0])
    require(not folds or len(folds) >= 2 and len(ids) == model["trainingRows"])
    result = dict(folds=len(folds), validationRows=validation[0])
    if "test" in metrics:
        test = compare(metrics["test"])
        require(validation[1] == test[1])
        result["testRows"] = test[0]
    if paired_cv:
        require(len(blocks) >= 4)
        random = array(metrics["randomCrossValidation"], len(folds), len(folds))
        random_ids = set()
        for spatial_fold, random_fold in zip(folds, random):
            fields(random_fold, "validationIds validation")
            count = len(cv_ids(random_fold, random_ids))
            require(count == len(spatial_fold["validationIds"]) == compare(random_fold["validation"])[0])
        require(ids == random_ids)
        metric = "macroF1" if classification else "rmse"
        spatial_score = fmean(fold["validation"]["model"][metric] for fold in folds)
        random_score = fmean(fold["validation"]["model"][metric] for fold in random)
        delta = random_score - spatial_score if classification else spatial_score - random_score
        reported = number(metrics["spatialLeakageDelta"])
        require(abs(delta - reported) <= 1e-12 * max(1, abs(delta)))
        result["spatialLeakageDelta"] = delta
    return result


def cv_ids(fold, seen):
    fold_ids = array(fold["validationIds"], 1)
    ids = set()
    for key in fold_ids:
        require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", text(key, 64)) and key not in seen)
        seen.add(key)
        ids.add(key)
    return ids


def regression_scores(predicted, actual, *, pixels=False):
    """Compute residual metrics and Pearson status for matching finite numeric vectors."""
    import numpy as np

    with np.errstate(over="ignore", invalid="ignore"):
        residuals = np.subtract(predicted, actual, dtype=np.float64)
    scale = float(np.max(np.abs(residuals)))
    number(scale)
    scaled = residuals / scale if scale else residuals
    metrics = dict(rmse=scale * sqrt(float(np.mean(scaled**2))),
                   bias=scale * float(np.mean(scaled)), ubrmse=scale * float(np.std(scaled)))
    if pixels:
        metrics.update(mae=scale * float(np.mean(np.abs(scaled))), r2=None)
    if len(residuals) == 1:
        return metrics, "insufficient_samples"

    def normalized(values):
        values = np.asarray(values, dtype=np.float64)
        low, high = float(values.min()), float(values.max())
        if low == high:
            return None
        span = high - low
        scaled = (values - low) / span if isfinite(span) else values / max(abs(low), abs(high))
        centered = scaled - scaled.mean()
        return centered / np.linalg.norm(centered)

    target = normalized(actual)
    if target is None:
        return metrics, "zero_variance_target"
    if pixels:
        actual = np.asarray(actual, dtype=np.float64)
        target_scale = float(np.max(np.abs(actual)))
        spread = float(np.std(actual / target_scale, dtype=np.float64))
        metrics["r2"] = number(1 - (metrics["rmse"] / target_scale / spread)**2)
    estimate = normalized(predicted)
    if estimate is None:
        return metrics, "zero_variance_prediction"
    correlation = number(float(target @ estimate))
    metrics["pearsonR"] = min(1.0, max(-1.0, correlation))
    return metrics, "ok"


def classification_scores(predicted, actual):
    """Compute accuracy and macro F1 with actual classes on the confusion rows."""
    if type(actual) is not list:
        numeric = actual.tolist()
        actual = [int(value) for value in numeric]
        require(actual == numeric)
    actual = [label(value) for value in actual]
    require(all(type(value) is type(predicted[0]) for value in actual))
    classes = labels(sorted(set(actual) | set(predicted)))
    index = {value: i for i, value in enumerate(classes)}
    matrix = [[0] * len(classes) for _ in classes]
    for target, estimate in zip(actual, predicted):
        matrix[index[target]][index[estimate]] += 1
    _, hits, f1 = confusion_totals(matrix)
    return dict(accuracy=sum(hits) / len(actual), macroF1=f1), dict(labels=classes, matrix=matrix)


def test_ids(plan, cv):
    """Check sample and block isolation across the frozen split and return test IDs."""
    require(type(plan) is dict, "INVALID_SPLIT")
    ids, blocks = set(), set()
    for group in ("train", "val", "test"):
        rows = array(plan.get(group), 1)
        current = set()
        for row in rows:
            require(type(row) is dict, "INVALID_SPLIT")
            key = text(row.get("id"), 64)
            cell = tuple(integer(v, 1-2**53) for v in array(row.get("block"), 2, 2))
            require(key not in ids and cell not in blocks, "INVALID_SPLIT")
            ids.add(key)
            current.add(cell)
        require(group != "train" or not cv or len(current) >= 4, "INVALID_SPLIT")
        blocks.update(current)
    require(len(blocks) >= 4, "INVALID_SPLIT")
    return {row["id"] for row in plan["test"]}


def numeric_array(values, kinds="iuf"):
    import numpy as np

    require(isinstance(values, np.ndarray) and values.dtype.kind in kinds, "UNSUPPORTED_DTYPE")
    require(values.size and np.isfinite(values).all(), "NONFINITE")


def score_table(result, request, model, assets, count):
    """Score digest-checked rows ordered by split.test and model.features."""
    objective = request["objective"]
    require(type(model) is dict and model.get("task") == objective)
    split = assets["split"]
    require(model.get("seed") == split.get("seed") and model.get("trainingRows") == len(split["train"]),
            "INVALID_SPLIT")
    samples, actual = assets["features"], assets["labels"]
    numeric_array(samples)
    require(samples.ndim == 2 and len(samples) == count)
    if type(actual) is list:
        require(objective == "classification" and len(actual) == count)
    else:
        numeric_array(actual)
        require(actual.shape == (count,))
    _, predicted = model_prediction(model, samples)
    result.update(objective=objective, sampleCount=count)
    if "metrics" in assets:
        summary = spatial_metrics(assets["metrics"], model, split)
        require("spatialLeakageDelta" in summary)
        result["spatialLeakageDelta"] = summary["spatialLeakageDelta"]
    if objective == "classification":
        result["metrics"], result["confusion"] = classification_scores(predicted, actual)
    else:
        result["metrics"], result["pearsonRStatus"] = regression_scores(predicted, actual)


def unique_pixels(windows, labels, mask, ids):
    """Yield first valid occurrences in scene, row, column and manifest order.

    Compare overlapping valid labels to the first occurrence. Keep only selected
    masks from windows that can still overlap the current source row.
    """
    height, width = labels.shape[1:]
    positions = []
    for index, window in enumerate(windows):
        fields(window, "id row col")
        positions.append((text(window["id"], 64), integer(window["row"], upper=2**53-height),
                          integer(window["col"], upper=2**53-width), index))
    if ids is not None:
        require({position[0] for position in positions} == ids, "INVALID_SPLIT")
    for _, scene in groupby(sorted(positions), key=lambda position: position[0]):
        active = []
        for _, row, col, index in scene:
            selected = mask[index].astype(bool, copy=True)
            active = [previous for previous in active if previous[0] + height > row]
            for top, left, previous_index, previous_mask in active:
                start, end = max(col, left), min(col + width, left + width)
                if start >= end:
                    continue
                current = (slice(0, top + height - row), slice(start - col, end - col))
                previous = (slice(row - top, height), slice(start - left, end - left))
                shared = selected[current] & previous_mask[previous]
                require((labels[index][current][shared] == labels[previous_index][previous][shared]).all())
                selected[current] &= ~shared
            if selected.any():
                active.append((row, col, index, selected))
            yield index, selected


def score_vision(result, model, assets, ids):
    """Score aligned NCHW pixels from one embedded floating-point ONNX graph."""
    import numpy as np

    rasters, labels, mask = (assets[key] for key in ("rasters", "labels", "mask"))
    numeric_array(rasters)
    numeric_array(labels)
    numeric_array(mask, "biuf")
    windows = array(assets["windows"], 1)
    require(rasters.ndim == 4 and rasters.shape[0] == len(windows))
    tiles, channels, height, width = rasters.shape
    require(labels.shape == mask.shape == (tiles, height, width))
    require(((mask == 0) | (mask == 1)).all())
    continuous = result["task"] == "continuous_regression"
    expected_input = (1, channels, height, width)
    count = 0
    class_count, counts = None, None
    targets, estimates = [], []
    try:
        with cpu_onnx(memoryview(model)) as (session, _):
            if continuous:
                result["provider"] = session.get_providers()
            inputs, outputs = session.get_inputs(), session.get_outputs()
            require(len(inputs) == len(outputs) == 1, "UNSUPPORTED_ONNX")
            spec = inputs[0]
            require(spec.type in ONNX_FLOATS and outputs[0].type in ONNX_FLOATS, "UNSUPPORTED_ONNX")
            require(len(spec.shape) == 4 and all(type(dim) is not int or dim == size
                    for dim, size in zip(spec.shape, expected_input)), "ONNX_READBACK_FAILED")
            for index, selected in unique_pixels(windows, labels, mask, ids):
                with np.errstate(over="ignore", invalid="ignore"):
                    tile = np.ascontiguousarray(rasters[index:index+1], dtype=ONNX_FLOATS[spec.type])
                require(np.isfinite(tile).all(), "NONFINITE")
                output, = session.run([outputs[0].name], {spec.name: tile})
                require(isinstance(output, np.ndarray) and output.dtype.kind == "f" and output.ndim == 4 and
                        output.shape[0] == 1 and output.shape[2:] == (height, width), "ONNX_READBACK_FAILED")
                classes = output.shape[1]
                require(classes == 1 if continuous else classes >= 2, "ONNX_READBACK_FAILED")
                require(class_count is None or classes == class_count, "ONNX_READBACK_FAILED")
                class_count = classes
                require(np.isfinite(output).all(), "NONFINITE")
                target = labels[index][selected]
                count += target.size
                if not target.size:
                    continue
                if continuous:
                    targets.append(target)
                    estimates.append(output[0, 0][selected])
                else:
                    require(((target >= 0) & (target < classes)).all())
                    actual = target.astype(np.int64)
                    require((actual == target).all())
                    predicted = np.argmax(output[0][:, selected], axis=0)
                    totals = np.stack([np.bincount(values, minlength=classes) for values in
                                       (actual, predicted, actual[actual == predicted])])
                    counts = totals if counts is None else counts + totals
    except ModuleNotFoundError as error:
        if error.name != "onnxruntime":
            raise
        raise Invalid("HOLDOUT_UNAVAILABLE") from error

    require(count > 0, "NO_VALID_SAMPLES")
    result["uniqueValidPixels"] = count
    if continuous:
        result["metrics"], result["pearsonRStatus"] = regression_scores(
            np.concatenate(estimates), np.concatenate(targets), pixels=True)
    else:
        actual, predicted, hits = counts
        support = actual + predicted
        present = support > 0
        result["metrics"] = dict(miou=float(np.mean(hits[present] / (support - hits)[present])),
                                 f1=float(np.mean(2 * hits[present] / support[present])))


def training_split(request, model, assets):
    """Read the training identity from the pinned model or the receipt-bound ONNX publication."""
    table = request["format"] == "json"
    source = model if table else assets.get("manifest")
    digest = request["holdoutSha256"].get("split")
    require(type(digest) is str and re.fullmatch(r"[a-f0-9]{64}", digest) and
            type(source) is dict and source.get("splitSha256") == digest, "SPLIT_MISMATCH")
    if not table:
        driver = source.get("driver")
        require(type(driver) is dict and driver.get("splitSha256") == digest, "SPLIT_MISMATCH")
        require(driver.get("task") == request["task"] and driver.get("exportFormat") == "onnx")
        files = array(source.get("files"), 1, 3)
        require(all(type(item) is dict for item in files))
        require([item.get("sha256") for item in files if item.get("path") == "model.onnx"] ==
                [request["modelSha256"]], "INPUT_CHANGED")
    return digest


def score_holdout(request, model, assets):
    """Score verified numeric assets without returning partial scores or sample predictions."""
    fmt = request["format"]
    require(fmt != "safetensors", "VISION_GRAPH_REQUIRED")
    require(fmt in ("json", "onnx"), "HOLDOUT_UNAVAILABLE")
    ids = test_ids(assets["split"], "metrics" in assets)
    result = {key: request[key] for key in ("format", "task", "unit", "modelSha256", "holdoutSha256")}
    result.update(status="PASS", evaluationMode="holdout_scored",
                  splitSha256=training_split(request, model, assets))
    if fmt == "json":
        score_table(result, request, model, assets, len(ids))
    else:
        result["manifestSha256"] = request["manifestSha256"]
        score_vision(result, model, assets, ids)
    return result


def vision_metrics(report):
    keys = "driver uuid steps runtime testVisible sha256 validation averagePrecision peakReservedBytes"
    if "splitSha256" in report:
        require(re.fullmatch(r"[a-f0-9]{64}", text(report["splitSha256"], 64)))
        keys += " splitSha256"
    fields(report, keys)
    tasks = {"yolo11": "object_detection", "pytorch_segmentation": "semantic_segmentation",
             "pytorch_change_detection": "change_detection"}
    task = tasks.get(text(report["driver"]))
    require(task and report["testVisible"] is False)
    require(re.fullmatch(r"GPU-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", text(report["uuid"])))
    integer(report["peakReservedBytes"])
    steps = integer(report["steps"], 1, 100000)
    runtime = report["runtime"]
    fields(runtime, "python torch torchvision ultralytics numpy onnx onnxruntime safetensors cuda")
    for value in runtime.values():
        if value is not None:
            text(value, 64)
    hashes = report["sha256"]
    require(type(hashes) is dict and hashes.keys() in (
        {"metrics.jsonl"}, {"metrics.jsonl", "model.onnx"}, {"metrics.jsonl", "model.safetensors"},
    ))
    require(all(re.fullmatch(r"[a-f0-9]{64}", text(v, 64)) for v in hashes.values()))
    validation = report["validation"]
    if task == "object_detection":
        require(report["averagePrecision"] == "box_iou_50_95")
        require(type(validation) is dict and validation.keys() in ({"map50"}, {"map50", "recall"}))
    else:
        require(report["averagePrecision"] == "foreground_pixel_256_bins")
        common = {"validPixels", "iou", "dice"}
        extras = {"miou", "foreground_fraction"} if task == "semantic_segmentation" else {
            "f1", "false_alarm_rate", "no_change_fraction",
        }
        require(type(validation) is dict and validation.keys() in (common, common | extras))
        integer(validation["validPixels"], 1)
    for key, value in validation.items():
        if key != "validPixels":
            number(value, 0, 1)
    return dict(check="vision_metrics", visionTask=task, steps=steps)


def structured(data, metrics):
    model = load_json(data)
    if type(model) is dict and "driver" in model:
        require(metrics is None)
        return vision_metrics(model)
    kind, prediction = model_prediction(model)
    result = dict(check="tabular_readback", modelKind=kind, prediction=prediction)
    if metrics is not None:
        summary = spatial_metrics(load_json(metrics), model)
        summary.pop("spatialLeakageDelta", None)
        result["spatialMetrics"] = summary
    return result


def evaluate(data, fmt, metrics=None):
    """Inspect only the supplied bytes and compute format-specific readback evidence."""
    if fmt == "onnx":
        return onnx(memoryview(data))
    if fmt == "safetensors":
        return safetensors(memoryview(data))
    if fmt == "json":
        return structured(data, metrics)
    raise Invalid("UNSUPPORTED_ARTIFACT")


def bound(path, expected):
    data = Path(path).read_bytes()
    require(sha256(data).hexdigest() == expected, "INPUT_CHANGED")
    return data


def main():
    fmt, model_sha, *metrics_sha = sys.argv[1:]
    data = bound("/eval-input/model", model_sha)
    metrics = bound("/eval-input/metrics", metrics_sha[0]) if metrics_sha else None
    result = evaluate(data, fmt, metrics)
    return dict(status="PASS", format=fmt, modelSha256=model_sha,
                **({"metricsSha256": metrics_sha[0]} if metrics_sha else {}), **result)


if __name__ == "__main__":
    try:
        result = main()
    except Invalid as error:
        result = dict(status="REJECTED", code=str(error))
    except (ArithmeticError, ValueError, RecursionError):
        result = dict(status="REJECTED", code="INVALID_ARTIFACT")
    print(json.dumps(result, allow_nan=False))
