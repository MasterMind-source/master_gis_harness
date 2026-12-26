"""Check training artifacts and evaluation results before they leave the private stage."""
from hashlib import sha256
import json
from math import isfinite

from gpu_device import GPU_IMAGE, MIB, Stop
from gpu_inputs import VISION_SHA


def checked_file(path, size):
    st = path.lstat()
    if path.is_symlink() or not path.is_file() or st.st_size > size or st.st_nlink != 1:
        raise Stop("PATH_DENIED")
    return path


def metrics_bytes(job):
    """Only metrics.jsonl may consume this operator-selected allowance."""
    limit = job.get("metricsMiB", 4)
    if type(limit) is not int or not 1 <= limit <= 64:
        raise Stop("CONFIG")
    return limit * MIB


def verify_vision(output, job):
    cfg = job["driver"]
    files = {"metrics.jsonl": metrics_bytes(job), "result.json": MIB}
    if cfg["exportFormat"] != "json":
        files["model." + cfg["exportFormat"]] = 96 * MIB
    if {item.name for item in output.iterdir()} != files.keys():
        raise Stop("OUTPUT_QC_FAILED")
    artifacts = []
    for name, limit in files.items():
        path = checked_file(output / name, limit)
        if not path.stat().st_size:
            raise Stop("OUTPUT_QC_FAILED")
        artifacts.append(dict(path=name, sizeBytes=path.stat().st_size, sha256=sha256(path.read_bytes()).hexdigest()))
    result = json.loads((output / "result.json").read_bytes())
    rows = [json.loads(line) for line in (output / "metrics.jsonl").read_bytes().splitlines()]
    rates, counts, losses = {
        "continuous_regression": (set(), {"batch_size", "tile_size"}, {"val_rmse", "val_ubrmse", "val_loss", "mae"}),
        "object_detection": ({"mAP50", "mAP50_95", "recall"}, {"batch_size"}, {"box_loss", "cls_loss", "dfl_loss"}),
        "semantic_segmentation": ({"miou", "dice", "foreground_fraction"}, {"batch_size", "tile_size"}, set()),
        "change_detection": ({"f1", "iou", "false_alarm_rate", "no_change_fraction"}, set(), set()),
    }[cfg["task"]]
    signed_scores = set()
    if cfg["task"] == "continuous_regression":
        if cfg["loss"] == "huber":
            losses.add("huber")
        if rows and isinstance(rows[0], dict) and "r2" in rows[0]:
            signed_scores.add("r2")
        if (cfg["exportFormat"] != "onnx" or result.get("opset") != 17 or result.get("unit") != cfg["unit"] or
                type(result.get("steps")) is not int or not rows or not isinstance(rows[-1], dict) or
                result.get("validation") != {key: rows[-1].get(key) for key in losses | signed_scores}):
            raise Stop("OUTPUT_QC_FAILED")
    else:
        rates.add("mAP")
    losses.add("loss")
    if result.get("splitSha256") != cfg["splitSha256"]:
        raise Stop("SPLIT_MISMATCH")
    if (result["sha256"] != {a["path"]: a["sha256"] for a in artifacts if a["path"] != "result.json"} or
            result["driver"] != cfg["id"] or result["uuid"] != cfg["uuid"] or result["testVisible"] is not False or
            not 1 <= result["steps"] <= cfg["maxSteps"] or not 1 <= len(rows) <= cfg["epochs"] or
            any(row.keys() != {"epoch"} | rates | counts | losses | signed_scores or type(row["epoch"]) is not int or row["epoch"] != i or
                any(type(row[key]) not in (int, float) or not 0 <= row[key] <= 1 for key in rates) or
                any(type(row[key]) not in (int, float) or not isfinite(row[key]) or row[key] < 0 for key in losses) or
                any(type(row[key]) not in (int, float) or not isfinite(row[key]) or row[key] > 1 for key in signed_scores) or
                ("huber" in row and row["huber"] != row["val_loss"]) or
                any(type(row[key]) is not int or row[key] != cfg["batchSize" if key == "batch_size" else "tileSize"]
                    for key in counts) or
                ("mAP50_95" in row and row["mAP50_95"] != row["mAP"]) for i, row in enumerate(rows, 1))):
        raise Stop("OUTPUT_QC_FAILED")
    manifest = json.dumps(dict(driver=cfg, trainerSha256=VISION_SHA, image=GPU_IMAGE,
                               splitSha256=result["splitSha256"], files=artifacts),
                          allow_nan=False, sort_keys=True).encode() + b"\n"
    (output / "manifest.json").write_bytes(manifest)
    digest = sha256(manifest).hexdigest()
    fact = dict(name="experimentFiles", value=len(files), unit="files", definition="Hashed experiment files",
                sourceField="files.length", formulaVersion="1", readbackHash=digest)
    receipt = dict(receiptVersion="gis.receipt.v2", driver=cfg["id"], success=True, verifiedFacts=[fact],
                   output=dict(path="manifest.json", sha256=digest, sizeBytes=len(manifest)),
                   deliveryCard=f"experimentFiles={len(files)} files (Hashed experiment files)")
    (output / "receipt.json").write_text(json.dumps(receipt) + "\n")


def verify_output(output, job):
    if job["mode"] == "vision":
        return verify_vision(output, job)
    detection = job.get("detection")
    files = {"result.json": MIB, "metrics.jsonl": metrics_bytes(job)}
    if detection:
        files.update({"best.safetensors": 32 * MIB, "best.onnx": 32 * MIB})
    else:
        files["model.safetensors"] = MIB
    if set(p.name for p in output.iterdir()) != set(files):
        raise Stop("OUTPUT_QC_FAILED")
    for name, limit in files.items():
        checked_file(output / name, limit)
    if detection:
        result = json.loads((output / "result.json").read_bytes())
        hashes = {k: sha256((output / k).read_bytes()).hexdigest() for k in files if k != "result.json"}
        lines = (output / "metrics.jsonl").read_text().splitlines()
        if (result["sha256"] != hashes or result["opset"] != 17 or result["testVisible"] is not False or
                result["size"] != detection["size"] or result["confidence"] != detection["confidence"] or
                not 1 <= result["bestEpoch"] <= detection["epochs"] or
                [json.loads(line)["epoch"] for line in lines] != list(range(1, detection["epochs"] + 1))):
            raise Stop("OUTPUT_QC_FAILED")


def check_holdout(result, request):
    """Require bound table counts or unique pixel counts and task-specific finite metrics."""
    if not isinstance(result, dict):
        raise Stop("OUTPUT_QC_FAILED")
    fields = {key: value for key, value in request.items() if key not in ("operation", "formats")}
    split = request["holdoutSha256"].get("split")
    if result.get("evaluationMode") == "holdout_scored" and (not split or result.get("splitSha256") != split):
        raise Stop("SPLIT_MISMATCH")
    fields.update(status="PASS", evaluationMode="holdout_scored", splitSha256=split)
    table = request["format"] == "json"
    count_key = "sampleCount" if table else "uniqueValidPixels"
    count = result.get(count_key)
    metrics = result.get("metrics")
    if (any(result.get(key) != value for key, value in fields.items()) or type(count) is not int or
            not 1 <= count < 2**53 or not isinstance(metrics, dict)):
        raise Stop("OUTPUT_QC_FAILED")
    keys = fields.keys() | {count_key, "metrics"}
    if "metrics" in request["holdoutSha256"]:
        keys.add("spatialLeakageDelta")
        delta = result.get("spatialLeakageDelta")
        if type(delta) not in (int, float) or not isfinite(delta):
            raise Stop("OUTPUT_QC_FAILED")
    pixels = request["task"] == "continuous_regression"
    if any(type(value) not in (int, float) or not isfinite(value)
           for name, value in metrics.items() if not (pixels and name == "r2" and value is None)):
        raise Stop("OUTPUT_QC_FAILED")
    if request.get("objective") == "regression" or request["task"] == "continuous_regression":
        keys.add("pearsonRStatus")
        status = result.get("pearsonRStatus")
        expected = {"rmse", "bias", "ubrmse"}
        if status == "ok":
            expected.add("pearsonR")
        elif status not in ("zero_variance_target", "zero_variance_prediction", "insufficient_samples"):
            raise Stop("OUTPUT_QC_FAILED")
        if pixels:
            expected.update(("mae", "r2"))
            keys.add("provider")
            r2 = metrics.get("r2")
            if (result.get("provider") != ["CPUExecutionProvider"] or metrics.get("mae", -1) < 0 or
                    (r2 is None) != (status in ("zero_variance_target", "insufficient_samples")) or
                    (r2 is not None and r2 > 1)):
                raise Stop("OUTPUT_QC_FAILED")
        if ((count == 1) != (status == "insufficient_samples") or metrics.keys() != expected or
                min(metrics["rmse"], metrics["ubrmse"]) < 0 or abs(metrics.get("pearsonR", 0)) > 1):
            raise Stop("OUTPUT_QC_FAILED")
    else:
        expected = {"accuracy", "macroF1"} if table else {"miou", "f1"}
        if metrics.keys() != expected or any(not 0 <= value <= 1 for value in metrics.values()):
            raise Stop("OUTPUT_QC_FAILED")
        if table:
            keys.add("confusion")
            check_confusion(result.get("confusion"), count, metrics["accuracy"])
    if result.keys() != keys:
        raise Stop("OUTPUT_QC_FAILED")
    return result


def check_confusion(confusion, count, accuracy):
    """Validate a classification summary against its reported count and accuracy."""
    if not isinstance(confusion, dict) or confusion.keys() != {"labels", "matrix"}:
        raise Stop("OUTPUT_QC_FAILED")
    labels, matrix = confusion["labels"], confusion["matrix"]
    if (not isinstance(labels, list) or not 1 <= len(labels) <= 512 or
            not isinstance(matrix, list) or len(matrix) != len(labels)):
        raise Stop("OUTPUT_QC_FAILED")
    if (not all(type(label) is type(labels[0]) and
                (type(label) is int and abs(label) < 2**53 or
                 type(label) is str and 0 < len(label) <= 256 and label.isprintable())
                for label in labels) or labels != sorted(set(labels))):
        raise Stop("OUTPUT_QC_FAILED")
    if (not all(isinstance(row, list) and len(row) == len(labels) and
                all(type(cell) is int and 0 <= cell <= count for cell in row) for row in matrix) or
            sum(map(sum, matrix)) != count or sum(row[i] for i, row in enumerate(matrix)) / count != accuracy):
        raise Stop("OUTPUT_QC_FAILED")
