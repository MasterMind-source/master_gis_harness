"""Validate inert GeoAI artifacts inside the pinned offline CPU image."""
from hashlib import sha256
import json
from math import fsum, isfinite, prod, sqrt
from pathlib import Path
import re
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


def onnx(data):
    inspect_onnx(data)
    try:
        import onnxruntime as ort
        from onnxruntime.capi.onnxruntime_pybind11_state import (
            Fail, InvalidArgument, InvalidGraph, InvalidProtobuf, NotImplemented, RuntimeException,
        )
    except ModuleNotFoundError as error:
        if error.name != "onnxruntime":
            raise
        return dict(check="onnx_structure", inference="UNAVAILABLE")
    import numpy as np

    options = ort.SessionOptions()
    options.intra_op_num_threads = options.inter_op_num_threads = 1
    try:
        session = ort.InferenceSession(bytes(data), options, providers=["CPUExecutionProvider"])
        dtypes = {f"tensor({name})": name for name in ("float16", "double", "int32", "int64", "uint8", "bool")}
        dtypes["tensor(float)"] = "float32"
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
    except (TypeError, ValueError, RuntimeError, Fail, InvalidArgument,
            InvalidGraph, InvalidProtobuf, NotImplemented, RuntimeException) as error:
        if isinstance(error, Invalid):
            raise
        raise Invalid("ONNX_READBACK_FAILED") from error
    require(outputs and all(isinstance(out, np.ndarray) and out.size > 0 and out.dtype.kind in "biuf"
                            for out in outputs), "ONNX_READBACK_FAILED")
    require(sum(out.size for out in outputs) <= 4 * 1024 * 1024, "BUDGET_EXCEEDED")
    require(all(np.isfinite(out).all() for out in outputs), "NONFINITE")
    return dict(check="onnx_structure", inference="CPU_ZERO_INPUT", inputCount=len(inputs),
                outputShapes=[list(out.shape) for out in outputs], onnxruntime=ort.__version__)


def label(value):
    return integer(value, -2**53+1) if type(value) is int else text(value)


def labels(values):
    values = [label(item) for item in array(values, 1, 512)]
    require(all(type(item) is type(values[0]) for item in values) and values == sorted(set(values)))
    return values


def model_prediction(model):
    if type(model) is dict and model.keys() == {"weight"}:
        weights = [number(v) for v in array(model["weight"], 4, 4)]
        return "linear_binary", int(number(fsum(weights)) > 0)

    require(type(model) is dict)
    task, kind = model.get("task"), model.get("kind")
    require(task in ("classification", "regression"))
    common = "task target features trainingRows seed kind"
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
    if kind == "constant":
        return kind, (label if task == "classification" else number)(model["value"])
    size = len(features)
    means = [number(v) for v in array(model["mean"], size, size)]
    scales = [number(v, 0) for v in array(model["scale"], size, size)]
    require(all(scales))
    # Independently apply the exported scaler and coefficients to an all-ones feature vector.
    transformed = [number((1 - mean) / scale) for mean, scale in zip(means, scales)]

    def score(row, intercept):
        coefficients = [number(v) for v in array(row, size, size)]
        terms = [number(a*b) for a, b in zip(transformed, coefficients)]
        return number(fsum([*terms, number(intercept)]))

    if task == "regression":
        return kind, score(model["coefficients"], model["intercept"])
    classes = labels(model["classes"])
    require(len(classes) >= 2)
    count = 1 if len(classes) == 2 else len(classes)
    coeffs = array(model["coefficients"], count, count)
    intercepts = array(model["intercept"], count, count)
    scores = [score(row, intercept) for row, intercept in zip(coeffs, intercepts)]
    best = int(scores[0] > 0) if count == 1 else max(range(count), key=scores.__getitem__)
    return kind, classes[best]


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
    actual, predicted = [sum(row) for row in confusion], [sum(col) for col in zip(*confusion)]
    require(sum(actual) == count)
    recall, f1 = array(value["recall"], size, size), []
    for i, (support, prediction) in enumerate(zip(actual, predicted)):
        hit = confusion[i][i]
        require(recall[i] is None if not support else abs(number(recall[i], 0, 1) - hit/support) <= 1e-12)
        if support + prediction:
            f1.append(2*hit / (support + prediction))
    require(abs(number(value["macroF1"], 0, 1) - fsum(f1)/len(f1)) <= 1e-12)
    return count, classes


def spatial_metrics(metrics, model):
    fields(metrics, "seed crossValidation validation test")
    require(model.get("task") in ("classification", "regression") and
            integer(metrics["seed"], 0, 2**32-1) == model["seed"])
    classification = model["task"] == "classification"

    def compare(value):
        fields(value, "model baseline")
        actual = metric_set(value["model"], classification)
        require(actual == metric_set(value["baseline"], classification))
        return actual

    validation, test = compare(metrics["validation"]), compare(metrics["test"])
    require(validation[1] == test[1] and ("classes" not in model or validation[1] == model["classes"]))
    folds = array(metrics["crossValidation"], upper=64)
    ids, blocks = set(), set()
    for fold in folds:
        fields(fold, "validationBlocks validationIds validation")
        fold_ids = array(fold["validationIds"], 1)
        for key in fold_ids:
            require(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}", text(key, 64)) and key not in ids)
            ids.add(key)
        for pair in array(fold["validationBlocks"], 1):
            block = tuple(integer(value, -2**53+1) for value in array(pair, 2, 2))
            require(block not in blocks)
            blocks.add(block)
        require(len(fold_ids) == compare(fold["validation"])[0])
    require(not folds or len(folds) >= 2 and len(ids) == model["trainingRows"])
    return dict(folds=len(folds), validationRows=validation[0], testRows=test[0])


def vision_metrics(report):
    fields(report, "driver uuid steps runtime testVisible sha256 validation averagePrecision peakReservedBytes")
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
        result["spatialMetrics"] = spatial_metrics(load_json(metrics), model)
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
