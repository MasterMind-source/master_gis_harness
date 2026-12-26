"""Stage artifacts and evaluate them in the pinned, offline CPU images."""
from contextlib import ExitStack
from hashlib import sha256
import json
from pathlib import Path
import re
import subprocess
import tempfile
import uuid

from files import Directory
from gpu_device import GPU_IMAGE, MIB, Stop, limits
from gpu_inputs import LINEAR_SHA, copy_file, snapshot_tiles, static_reader
from gpu_quality import check_holdout, checked_file

EVAL_IMAGE = "sha256:3ee10cccd4e38f97aa7d2e931e436d7df59a7cb5eafcc1b333cc6b616ac601c3"
EVAL_SHA = "deb724494212cae1f37b3aae5ae9f1816ff0b107fa0a2817f8205c2e22e037c2"


def evaluate_yolo(model, model_sha256, test, test_sha256, confidence, *, scene_id=None,
                  ram, cancelled, docker, run_container, static_container_output, remove_evaluator):
    """Use independently retained publication and test hashes, never a digest supplied by a test scene."""
    if (model.name != ("model.onnx" if scene_id is not None else "best.onnx") or
            type(confidence) not in (int, float) or not 0.001 <= confidence <= 1):
        raise Stop("CONFIG")
    with tempfile.TemporaryDirectory(prefix="gis-eval-") as stage, ExitStack() as stack:
        root = Path(stage)
        weights = root / "best.onnx"
        directory = Directory(stack, model.parent, test.parent if scene_id is not None else model.parent)
        data = copy_file(directory, model.name, weights, 32 * MIB)
        directory.check()
        if sha256(data).hexdigest() != model_sha256:
            raise Stop("INPUT_CHANGED")
        snapshot_tiles(test, root / "test", test_sha256, test=True)
        if scene_id is not None:
            from static_eval import load_json

            scene_path = root / "test/scene.json"
            scene = load_json(scene_path.read_bytes())
            if not isinstance(scene, dict) or scene.get("id") != scene_id:
                raise Stop("SPLIT_MISMATCH")
            for tile in scene["tiles"]:
                if not isinstance(tile, dict):
                    raise Stop("INVALID_ARTIFACT")
                if "padding" in tile:
                    if "padding_trbl" in tile:
                        raise Stop("INVALID_ARTIFACT")
                    left, top, right, bottom = tile.pop("padding")
                    tile["padding_trbl"] = [top, right, bottom, left]
            scene_path.write_text(json.dumps(scene, allow_nan=False))
        name = "gis-eval-" + uuid.uuid4().hex
        args = [*limits(ram), f"--volume={root}/test:/test:ro,Z",
                f"--volume={weights}:/best.onnx:ro,Z", EVAL_IMAGE, EVAL_SHA, model_sha256, str(confidence)]
        try:
            if cancelled is None:
                data = run_container(name, args)
            else:
                if cancelled():
                    raise Stop("CANCELLED")
                docker("create", "--name", name, *args)
                if cancelled():
                    raise Stop("CANCELLED")
                data = static_container_output(name, cancelled, timeout=600)
            if len(data) > 64 * MIB:
                raise Stop("OUTPUT_QC_FAILED")
            result = json.loads(data)
            if result["modelSha256"] != model_sha256 or result["status"] not in ("PASS", "BLOCKED"):
                raise Stop("OUTPUT_QC_FAILED")
            return dict(result, testSha256=test_sha256, confidence=confidence)
        except subprocess.TimeoutExpired as exc:
            raise Stop("TIMEOUT") from exc
        except subprocess.CalledProcessError as exc:
            raise Stop("PROCESS_FAILED") from exc
        except OSError as exc:
            raise Stop("BACKEND_UNAVAILABLE") from exc
        except (ValueError, KeyError, TypeError) as exc:
            raise Stop("OUTPUT_QC_FAILED") from exc
        finally:
            remove_evaluator(name)


def remove_evaluator(name, *, docker):
    try:
        if docker("ps", "-aq", "--filter", f"name=^/{name}$"):
            docker("rm", "-fv", name)
    except (OSError, subprocess.SubprocessError) as exc:
        raise Stop("CLEANUP_FAILED") from exc


def evaluation_reference(value):
    if (not isinstance(value, dict) or value.keys() != {"path", "sha256"} or
            not isinstance(value["path"], str) or len(value["path"]) > 240 or
            not re.fullmatch(r"(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*", value["path"]) or
            not isinstance(value["sha256"], str) or not re.fullmatch(r"[a-f0-9]{64}", value["sha256"])):
        raise Stop("PATH_DENIED")
    return Path(value["path"]), value["sha256"]


# Fixed entry point for the isolated CPU interpreter. Only the pinned reader and
# digest-checked data are mounted. The supervisor never imports NumPy or parses arrays.
HOLDOUT_ENTRY = r"""
import io
import json
import sys
from pathlib import Path
import numpy as np

sys.path.insert(0, str(Path(sys.argv[1]).parent))
import static_eval as worker


def numeric(data, fmt, role):
    if fmt == "npy":
        stream = io.BytesIO(data)
        worker.require(data.startswith(b"\x93NUMPY"), "UNSUPPORTED_DTYPE")
        try:
            values = np.load(stream, allow_pickle=False)
        except ValueError as exc:
            raise worker.Invalid("UNSUPPORTED_DTYPE") from exc
        worker.require(stream.tell() == len(data))
    else:
        rows = worker.load_json(data)
        worker.require(type(rows) is list)
        if role == "labels" and rows and type(rows[0]) is str:
            return [worker.text(item) for item in rows]
        for row in rows:
            for item in row if type(row) is list else [row]:
                worker.number(item)
        values = np.asarray(rows, dtype=np.float64)
    return values


def run():
    root = Path(sys.argv[2])
    request = worker.load_json(worker.bound(root / "request.json", sys.argv[3]))
    worker.require(request["format"] != "safetensors", "VISION_GRAPH_REQUIRED")
    model = worker.bound(root / "model", request["modelSha256"])
    if request["format"] == "json":
        model = worker.load_json(model)
    assets = {}
    if request["format"] == "onnx":
        assets["manifest"] = worker.load_json(worker.bound(root / "manifest", request["manifestSha256"]))
    for name, digest in request["holdoutSha256"].items():
        data = worker.bound(root / name, digest)
        if name in ("split", "metrics", "windows"):
            assets[name] = worker.load_json(data)
        else:
            assets[name] = numeric(data, request["formats"][name], name)
    worker.require(hasattr(worker, "score_holdout"), "HOLDOUT_UNAVAILABLE")
    return worker.score_holdout(request, model, assets)


try:
    output = json.dumps(run(), allow_nan=False, separators=(",", ":"))
    worker.require(len(output) < 16384, "BUDGET_EXCEEDED")
    print(output)
except worker.Invalid as error:
    print(json.dumps(dict(status="REJECTED", code=str(error))))
except (ArithmeticError, EOFError, ValueError, TypeError, RecursionError):
    print(json.dumps(dict(status="REJECTED", code="INVALID_ARTIFACT")))
"""


def holdout_request(records, task, objective, unit, holdout, manifest):
    """Bind fixed asset roles to flat private copies. Only metadata crosses as JSON."""
    table = task == "tabular_spatial_ml"
    if not table and task not in ("object_detection", "semantic_segmentation", "change_detection", "continuous_regression"):
        raise Stop("CONFIG")
    if (not isinstance(holdout, dict) or not isinstance(unit, str) or not 1 <= len(unit) <= 64 or
            unit != unit.strip() or not unit.isprintable()):
        raise Stop("CONFIG")
    model, model_sha, _, _ = records[0]
    fmt = model.suffix[1:]
    if not table and fmt == "safetensors":
        raise Stop("VISION_GRAPH_REQUIRED")
    if fmt != ("json" if table else "onnx"):
        raise Stop("UNSUPPORTED_ARTIFACT")
    if table:
        if (manifest is not None or objective not in ("classification", "regression") or
                (objective == "classification" and unit != "1")):
            raise Stop("CONFIG")
        roles = {"split", "features", "labels"}
        if "metrics" in holdout:
            roles.add("metrics")
    else:
        if objective is not None or (task != "continuous_regression" and unit != "1"):
            raise Stop("CONFIG")
        if manifest is None:
            raise Stop("SPLIT_MISMATCH")
        path, manifest_sha = evaluation_reference(manifest)
        if path.suffix != ".json":
            raise Stop("UNSUPPORTED_ARTIFACT")
        records.append((path, manifest_sha, "manifest", MIB))
        roles = ({"split", "test"} if task == "object_detection" else
                 {"split", "rasters", "labels", "mask", "windows"})
    if "split" not in holdout:
        raise Stop("SPLIT_MISMATCH")
    if holdout.keys() != roles:
        raise Stop("CONFIG")
    hashes, formats = {}, {}
    for role in sorted(roles):
        path, expected = evaluation_reference(holdout[role])
        if role == "test":
            if path != Path("test") or model.name != "model.onnx":
                raise Stop("UNSUPPORTED_ARTIFACT")
            hashes[role] = expected
            continue
        metadata = role in ("split", "windows", "metrics")
        allowed = (".json",) if metadata else (".npy", ".json") if table else (".npy",)
        if path.suffix not in allowed or any(path == item[0] for item in records):
            raise Stop("UNSUPPORTED_ARTIFACT")
        records.append((path, expected, role, (8 if path.suffix == ".json" else 96) * MIB))
        hashes[role], formats[role] = expected, path.suffix[1:]
    return dict(operation="scoreHoldout", task=task, unit=unit, format=fmt, modelSha256=model_sha,
                holdoutSha256=hashes, formats=formats, **(dict(objective=objective) if table else dict(manifestSha256=manifest_sha)))


def score_yolo(root, model, request, inputs, confidence, ram, cancelled, *, evaluate_yolo):
    """Bind the single-scene evaluator to the same receipt and geographic split as pixel scoring."""
    static_reader()
    import static_eval as worker

    try:
        manifest = worker.load_json((inputs / "manifest").read_bytes())
        split = worker.training_split(request, None, {"manifest": manifest})
        worker.require(manifest["driver"].get("id") == "yolo11")
        ids = worker.test_ids(worker.load_json((inputs / "split").read_bytes()), False)
        worker.require(len(ids) == 1, "INVALID_SPLIT")
        result = evaluate_yolo(root / model, request["modelSha256"], root / "test", request["holdoutSha256"]["test"],
                               confidence, scene_id=ids.pop(), ram=ram, cancelled=cancelled)
    except worker.Invalid as exc:
        raise Stop(str(exc)) from exc
    except (KeyError, ValueError, TypeError, RecursionError) as exc:
        raise Stop("INVALID_ARTIFACT") from exc
    try:
        fields = {key: request[key] for key in ("task", "format", "unit", "manifestSha256", "modelSha256", "holdoutSha256")}
        if result["provider"] != ["CPUExecutionProvider"]:
            raise Stop("OUTPUT_QC_FAILED")
        return dict(fields, evaluationMode="holdout_scored", splitSha256=split, status=result["status"],
                    provider=result["provider"], confidence=confidence, matched=result["matched"], missed=result["missed"],
                    metrics=dict(mAP50=result["mAP@0.50"], mAP50_95=result["mAP@0.50:0.95"],
                                 centerP95Px=result["center_px"]["P95"]))
    except (KeyError, TypeError) as exc:
        raise Stop("OUTPUT_QC_FAILED") from exc


def evaluate_static(root, model, metrics, *, operation, task, objective, unit, holdout, manifest,
                    confidence, ram, cancelled, docker, static_container_output, remove_evaluator,
                    score_yolo, holdout_entry):
    """Verify retained artifact digests and run the reviewed reader in the pinned CPU image."""
    root = Path(root)
    if not root.is_absolute():
        raise Stop("PATH_DENIED")
    if type(ram) is not int or not 64 * MIB <= ram <= 2 * 1024 * MIB:
        raise Stop("CONFIG")

    model_path, model_sha = evaluation_reference(model)
    fmt = model_path.suffix[1:]
    if fmt not in ("onnx", "safetensors", "json"):
        raise Stop("UNSUPPORTED_ARTIFACT")
    records = [(model_path, model_sha, "model", 4 * MIB if fmt == "json" else 96 * MIB)]
    metrics_sha = request = None
    if operation == "scoreHoldout" and metrics is None:
        request = holdout_request(records, task, objective, unit, holdout, manifest)
        if task == "object_detection":
            # evaluate_yolo verifies and stages the graph under the image's fixed filename.
            records = records[1:]
    elif operation != "staticCheck" or any(value is not None for value in (task, objective, unit, holdout, manifest)):
        raise Stop("CONFIG")
    elif metrics is not None:
        metrics_path, metrics_sha = evaluation_reference(metrics)
        if fmt != "json" or metrics_path.suffix != ".json" or metrics_path == model_path:
            raise Stop("UNSUPPORTED_ARTIFACT")
        records.append((metrics_path, metrics_sha, "metrics", 8 * MIB))

    with tempfile.TemporaryDirectory(prefix="gis-static-eval-") as stage, ExitStack() as stack:
        private = Path(stage)
        inputs = private / "inputs"
        inputs.mkdir()
        worker = private / "static_eval.py"
        try:
            for path, expected, name, limit in records:
                directory = Directory(stack, (root / path).parent, root)
                data = copy_file(directory, path.name, inputs / name, limit)
                directory.check()
                if sha256(data).hexdigest() != expected:
                    raise Stop("SPLIT_MISMATCH" if name == "split" else "INPUT_CHANGED")
            if task == "object_detection":
                return score_yolo(root, model_path, request, inputs, confidence, ram, cancelled)
        except OSError as exc:
            raise Stop("PATH_DENIED") from exc
        worker.write_bytes(static_reader())
        name = "gis-static-eval-" + uuid.uuid4().hex
        args = [*limits(ram), "--entrypoint=/opt/python/bin/python3.12",
                f"--volume={inputs}:/eval-input:ro,Z", f"--volume={worker}:/static_eval.py:ro,Z",
                EVAL_IMAGE]
        if request is not None:
            payload = json.dumps(request, allow_nan=False).encode()
            (inputs / "request.json").write_bytes(payload)
            args.extend(["-IBc", holdout_entry, "/static_eval.py", "/eval-input", sha256(payload).hexdigest()])
        else:
            args.extend(["-IB", "/static_eval.py", fmt, model_sha])
            if metrics_sha is not None:
                args.append(metrics_sha)
        try:
            if cancelled():
                raise Stop("CANCELLED")
            docker("create", "--name", name, *args)
            if cancelled():
                raise Stop("CANCELLED")
            raw = static_container_output(name, cancelled)
            if len(raw) > 16384:
                raise Stop("OUTPUT_QC_FAILED")
            result = json.loads(raw)
            if result.get("status") == "REJECTED" and result.get("code") in {
                "INVALID_ARTIFACT", "NONFINITE", "INPUT_CHANGED", "UNSUPPORTED_ARTIFACT", "UNSUPPORTED_DTYPE",
                "BUDGET_EXCEEDED", "ONNX_READBACK_FAILED", "UNSUPPORTED_ONNX",
                "VISION_GRAPH_REQUIRED", "HOLDOUT_UNAVAILABLE", "INVALID_SPLIT", "SPLIT_MISMATCH", "NO_VALID_SAMPLES",
            }:
                raise Stop(result["code"])
            if request is not None:
                return check_holdout(result, request)
            if (result.get("status") != "PASS" or result.get("format") != fmt or
                    result.get("evaluationMode", "static_only") != "static_only" or "metrics" in result or
                    result.get("modelSha256") != model_sha or result.get("metricsSha256") != metrics_sha):
                raise Stop("OUTPUT_QC_FAILED")
            return dict(result, evaluationMode="static_only")
        except subprocess.TimeoutExpired as exc:
            raise Stop("TIMEOUT") from exc
        except (OSError, subprocess.CalledProcessError) as exc:
            raise Stop("BACKEND_UNAVAILABLE") from exc
        except (AttributeError, TypeError, ValueError, OverflowError) as exc:
            raise Stop("OUTPUT_QC_FAILED") from exc
        finally:
            remove_evaluator(name)


def evaluate(image, digest, model, test, loader, *, docker):
    """Feed one bounded tensor blob and held-out numeric rows to the pinned CPU evaluator."""
    if image != GPU_IMAGE or digest != LINEAR_SHA:
        raise Stop("CONFIG")
    with tempfile.TemporaryDirectory(prefix="gis-eval-") as stage:
        root = Path(stage)
        output = root / "output"
        output.mkdir()
        args = []
        for file, name, limit in [(model, "model.safetensors", MIB), (test, "test", 8 * MIB)]:
            path = root / name
            path.write_bytes(checked_file(file, limit).read_bytes())
            args.append(f"--volume={path}:/{name}:ro,Z")
        name = "gis-eval-" + uuid.uuid4().hex
        try:
            docker("run", "--name", name, *limits(2 * 1024 * MIB), *args,
                   f"--volume={output}:/output:rw,Z", image,
                   "safetensors" if loader == "safetensors" else "reject", digest, "0")
            if list(output.iterdir()) != [output / "result.json"]:
                raise Stop("OUTPUT_QC_FAILED")
            result = json.loads(checked_file(output / "result.json", 4096).read_bytes())
            if "code" in result:
                raise Stop(result["code"])
            return result
        finally:
            docker("rm", "-fv", name)
