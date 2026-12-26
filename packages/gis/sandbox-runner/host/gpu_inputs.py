"""Validate and stage bounded, digest-checked inputs for the pinned workers."""
from contextlib import ExitStack
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import uuid

from files import Directory, version
from gpu_device import MIB, Stop

LINEAR_SHA = "423d4c34bfaa59185f962b96d3861d9f72fea1bc7ed53c254bb0d4fdbc532146"
YOLO_SHA = "8307a6ceb880e0a633f060e230cb3193228f253f28dff7c76ce00955ec0d5508"
STATIC_EVAL_SHA = "513b574a10337bd4968d6ed75025cc20cc5212936b1d524e20b1b44790bde9b6"
VISION_SHA = "57123f4e2b6333c26c86c14d4b2cffbf04f8d1f3e992bf6cd803231871d3a69b"
VISION = {
    "pytorch_pixel_regression": ("continuous_regression", "pytorch", "small_fcn_v1"),
    "yolo11": ("object_detection", "ultralytics", "yolo11n"),
    "pytorch_segmentation": ("semantic_segmentation", "torchvision", "lraspp_mobilenet_v3_large"),
    "pytorch_change_detection": ("change_detection", "pytorch", "siamese_unet_resnet18"),
}


def copy_file(directory, name, target, limit):
    source, before = directory.open(name)
    if before.st_size > limit:
        raise Stop("BUDGET_EXCEEDED")
    data = source.read(limit + 1)
    if len(data) != before.st_size or version(before) != version(os.fstat(source.fileno())):
        raise Stop("INPUT_CHANGED")
    if target:
        target.write_bytes(data)
    return data


def snapshot_tiles(source, dest, expected, *, test=False):
    """Hash the exact flat, bounded tile set copied into a fresh, private mount."""
    with ExitStack() as stack:
        directory = Directory(stack, source, source.parent)
        names = set()
        for file in directory.held.iterdir():
            if len(names) >= 512:
                raise Stop("BUDGET_EXCEEDED")
            names.add(file.name)
        images = {n for n in names if re.fullmatch(r"[a-zA-Z0-9_-]{1,96}\.png", n)}
        other = {"truth.json", "scene.json"} if test else {n[:-4] + ".txt" for n in images}
        if not images or len(images) > 256 or names != images | other:
            raise Stop("PATH_DENIED")
        dest.mkdir()
        digest = sha256()
        remaining = 512 * MIB
        for name in sorted(names):
            limit = 128 * 1024 if name.endswith(".txt") else 8 * MIB
            data = copy_file(directory, name, dest / name, min(remaining, limit))
            remaining -= len(data)
            digest.update(f"{name}\0{sha256(data).hexdigest()}\n".encode())
        directory.check()
        if digest.hexdigest() != expected:
            raise Stop("INPUT_CHANGED")


def backbone(cache, target, digest, *, state):
    """Only the operator allowlist can authorize a cache entry, independently of the experiment."""
    with ExitStack() as stack:
        policy = Directory(stack, state)
        if not (state / "backbones.json").exists():
            raise Stop("UNAPPROVED_WEIGHTS")
        approved = json.loads(copy_file(policy, "backbones.json", None, 65536))
        directory = Directory(stack, cache, cache.parent)
        manifests = directory.held.glob("*.json")
        manifest = next(manifests, None)
        if manifest is None or next(manifests, None) is not None:
            raise Stop("UNAPPROVED_WEIGHTS")
        record = json.loads(copy_file(directory, manifest.name, None, 4096))
        if (not isinstance(record, dict) or set(record) != {"sha256", "url", "license"} or
                record["sha256"] != digest or not isinstance(record["url"], str) or
                not record["url"].startswith("https://") or not isinstance(record["license"], str) or
                not record["license"].strip() or not isinstance(approved, list) or record not in approved):
            raise Stop("UNAPPROVED_WEIGHTS")
        data = copy_file(directory, "yolo11n.safetensors", target, 32 * MIB)
        if sha256(data).hexdigest() != digest:
            raise Stop("INPUT_CHANGED")


def static_reader():
    data = Path(__file__).with_name("static_eval.py").read_bytes()
    if sha256(data).hexdigest() != STATIC_EVAL_SHA:
        raise Stop("CONFIG")
    return data


def regression_paths(cfg, fit):
    groups = {group: {role: f"eval/{group}-{role}.npy" for role in ("rasters", "labels", "mask")}
              for group in ("train", "val")}
    groups["val"]["windows"] = "eval/val-windows.json"
    if (not isinstance(fit, dict) or
            fit.keys() != {"task", "crs", "unit", "tileSize", "tileOverlap", "assetSha256", "splitSha256", "train", "val"} or
            any(fit[key] != cfg[key] for key in ("task", "unit", "tileSize", "assetSha256")) or
            type(fit["tileSize"]) is not int or not isinstance(fit["crs"], str) or not fit["crs"].strip() or
            type(fit["tileOverlap"]) is not int or not 0 <= fit["tileOverlap"] < cfg["tileSize"] or
            any(fit[group] != paths for group, paths in groups.items())):
        raise Stop("INVALID_INPUT")
    return [path for paths in groups.values() for path in paths.values()]


def scene_paths(cfg, fit):
    if (fit["task"] != cfg["task"] or fit["tileSize"] != cfg["tileSize"] or not isinstance(fit["scenes"], list)
            or len(fit["scenes"]) > 64 or {s["split"] for s in fit["scenes"]} != {"train", "val"}):
        raise Stop("INVALID_INPUT")
    paths = []
    acquisitions = 2 if cfg["id"] == "pytorch_change_detection" else 1
    for scene in fit["scenes"]:
        if not isinstance(scene["rasters"], list) or len(scene["rasters"]) != acquisitions:
            raise Stop("INVALID_INPUT")
        paths.extend(scene["rasters"])
        if cfg["id"] != "yolo11":
            paths.append(scene["mask"])
        elif scene["mask"] is not None:
            raise Stop("INVALID_INPUT")
    if any(len(path) > 240 or not re.fullmatch(r"assets/(?:[\w-][\w.-]*/)*[\w-][\w.-]*\.npy", path, re.ASCII)
           for path in paths):
        raise Stop("PATH_DENIED")
    return paths


def prepare_vision(job, root, inputs, *, device_uuid):
    """Copy only approved fit assets. No user module, checkpoint or test mount enters the container."""
    cfg = job["driver"]
    regression = isinstance(cfg, dict) and cfg.get("id") == "pytorch_pixel_regression"
    bounds = dict(batchSize=(1, 16), seed=(0, 2**32-1),
                  epochs=(1, 500), maxSteps=(1, 100000), vramBudgetMiB=(1, 2**32))
    bounds["gradAccumSteps" if regression else "gradientAccumulation"] = (1, 64)
    fields = {"id", "task", "framework", "backbone", "backend", "uuid", "precision", "exportFormat",
              "tileSize", "tileManifest", "manifestSha256", "splitSha256", "assetSha256"} | bounds.keys()
    if regression:
        fields.update(("amp", "unit", "loss"))
    if (not isinstance(cfg, dict) or cfg.keys() != fields or not isinstance(cfg["id"], str) or
            VISION.get(cfg["id"]) != (cfg["task"], cfg["framework"], cfg["backbone"]) or
            cfg["backend"] != "cuda" or cfg["uuid"] != device_uuid() or
            cfg["precision"] not in ("fp16", "bf16", "fp32") or
            cfg["exportFormat"] not in ("onnx", "safetensors", "json") or
            type(cfg["tileSize"]) is not int or cfg["tileSize"] not in (64, 128, 256, 512, 640, 768, 1024) or
            any(type(cfg[k]) is not int or not lo <= cfg[k] <= hi for k, (lo, hi) in bounds.items()) or
            cfg["vramBudgetMiB"] * MIB != job["nvmlLimitBytes"] or
            cfg["tileManifest"] != "eval/vision-fit.json" or not isinstance(cfg["assetSha256"], dict) or
            not 2 <= len(cfg["assetSha256"]) <= 64 or str(uuid.UUID(root.name, version=4)) != root.name):
        raise Stop("CONFIG")
    if regression and (cfg["amp"] is not True or cfg["precision"] == "fp32" or cfg["exportFormat"] != "onnx" or
                       cfg["loss"] not in ("l1", "mse", "huber") or not isinstance(cfg["unit"], str) or
                       not 1 <= len(cfg["unit"]) <= 64 or not cfg["unit"].isprintable() or
                       cfg["unit"] != cfg["unit"].strip()):
        raise Stop("CONFIG")
    source = Path(__file__).with_name("vision_driver.py").read_bytes()
    if sha256(source).hexdigest() != VISION_SHA:
        raise Stop("BLOCKED_NO_HW_VRAM_ISOLATION")
    (inputs / "driver.py").write_bytes(source)
    (inputs / "params.json").write_text(json.dumps(cfg, allow_nan=False))
    with ExitStack() as stack:
        manifest = copy_file(Directory(stack, root / "eval", root), "vision-fit.json", inputs / "fit.json", 8 * MIB)
    if sha256(manifest).hexdigest() != cfg["manifestSha256"]:
        raise Stop("INPUT_CHANGED")
    fit = json.loads(manifest)
    if (not isinstance(cfg["splitSha256"], str) or not re.fullmatch(r"[a-f0-9]{64}", cfg["splitSha256"]) or
            not isinstance(fit, dict) or fit.get("splitSha256") != cfg["splitSha256"]):
        raise Stop("SPLIT_MISMATCH")
    if regression:
        (inputs / "static_eval.py").write_bytes(static_reader())
    paths = regression_paths(cfg, fit) if regression else scene_paths(cfg, fit)
    if len(paths) != len(set(paths)) or set(paths) != cfg["assetSha256"].keys():
        raise Stop("INVALID_INPUT")
    remaining = 512 * MIB
    for path in paths:
        target = inputs / path
        target.parent.mkdir(parents=True, exist_ok=True)
        with ExitStack() as stack:
            directory = Directory(stack, (root / path).parent, root)
            limit = (8 if path.endswith(".json") else 96) * MIB
            data = copy_file(directory, target.name, target, min(remaining, limit) if regression else remaining)
        if sha256(data).hexdigest() != cfg["assetSha256"][path]:
            raise Stop("INPUT_CHANGED")
        remaining -= len(data)
    return ["--entrypoint=/opt/python/bin/python3.12", f"--volume={inputs}:/fit:ro,Z"], ["-IB", "/fit/driver.py"]


def prepare(job, root, inputs, *, prepare_vision, backbone):
    if job["mode"] == "vision":
        return prepare_vision(job, root, inputs)
    mounts = []
    if job["mode"] != "yolo_detect":
        with ExitStack() as stack:
            copy_file(Directory(stack, root, root), "train.json", inputs / "rows.json", 8 * MIB)
        return [f"--volume={inputs}/rows.json:/train:ro,Z"], [job["mode"]]
    config = job["detection"]
    if (set(config) != {"size", "epochs", "confidence", "trainSha256", "valSha256", "pretrained"} or
            config["size"] not in (128, 256, 512, 640, 1024) or type(config["size"]) is not int or
            type(config["epochs"]) is not int or not 1 <= config["epochs"] <= 500 or
            type(config["confidence"]) not in (int, float) or not 0.001 <= config["confidence"] <= 1 or
            config["trainSha256"] == config["valSha256"] or
            str(uuid.UUID(root.name, version=4)) != root.name):
        raise Stop("CONFIG")
    for split in ("train", "val"):
        snapshot_tiles(root / split, inputs / split, config[split + "Sha256"])
        mounts.append(f"--volume={inputs}/{split}:/{split}:ro,Z")
    if config["pretrained"] is not False:
        if not re.fullmatch("[a-f0-9]{64}", config["pretrained"]):
            raise Stop("CONFIG")
        name = "pretrained.safetensors"
        backbone(root.parent / "pretrained", inputs / name, config["pretrained"])
        mounts.append(f"--volume={inputs}/{name}:/{name}:ro,Z")
    return ["--entrypoint=/opt/python/bin/python3.12", *mounts], ["-IB", "/opt/yolo_detect.py"]
