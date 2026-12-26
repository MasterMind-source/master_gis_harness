"""UUID-scoped supervisor for the reviewed, digest-pinned CUDA worker on Linux."""
from contextlib import ExitStack
import ctypes as c
import fcntl
from functools import cache
from hashlib import sha256
import json
from math import isfinite
import os
from pathlib import Path
import re
import select
import signal
import subprocess
import sys
import tempfile
import time
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parent))
from thread_env import thread_env
from files import Directory, Refusal, version

GPU_IMAGE = "sha256:e8ab97403b837b832909c288346683ab458e6dbfbc443724ade346129f28f2b8"
LINEAR_SHA = "423d4c34bfaa59185f962b96d3861d9f72fea1bc7ed53c254bb0d4fdbc532146"
YOLO_SHA = "8307a6ceb880e0a633f060e230cb3193228f253f28dff7c76ce00955ec0d5508"
EVAL_IMAGE = "sha256:3ee10cccd4e38f97aa7d2e931e436d7df59a7cb5eafcc1b333cc6b616ac601c3"
STATIC_EVAL_SHA = "513b574a10337bd4968d6ed75025cc20cc5212936b1d524e20b1b44790bde9b6"
EVAL_SHA = "deb724494212cae1f37b3aae5ae9f1816ff0b107fa0a2817f8205c2e22e037c2"
VISION_SHA = "57123f4e2b6333c26c86c14d4b2cffbf04f8d1f3e992bf6cd803231871d3a69b"
VISION = {
    "pytorch_pixel_regression": ("continuous_regression", "pytorch", "small_fcn_v1"),
    "yolo11": ("object_detection", "ultralytics", "yolo11n"),
    "pytorch_segmentation": ("semantic_segmentation", "torchvision", "lraspp_mobilenet_v3_large"),
    "pytorch_change_detection": ("change_detection", "pytorch", "siamese_unet_resnet18"),
}
MIB = 1 << 20
# Keep the existing operator allowlist root. Locks and markers live under each UUID.
STATE = Path("/var/tmp/gis-oci-gpu-0")
POLICY = "APPROVED_TRAINER_SOFT_BUDGET"


class Stop(Exception):
    """Failure code returned without forwarding container output to the caller."""


class Memory(c.Structure):
    _fields_ = [("version", c.c_uint)] + [(k, c.c_ulonglong) for k in ("total", "reserved", "free", "used")]


class Process(c.Structure):
    _fields_ = [("pid", c.c_uint), ("used", c.c_ulonglong), ("gpu", c.c_uint), ("compute", c.c_uint)]


def device_uuid(selected=None):
    if selected is None:
        selected = os.environ.get("CUDA_VISIBLE_DEVICES")
    if selected is None:
        # An unconfigured standalone supervisor can only infer an unambiguous UUID.
        rows = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=uuid", "--format=csv,noheader"], text=True, timeout=5).splitlines()
        if len(rows) != 1:
            raise Stop("CONFIG")
        selected = rows[0].strip()
    if not re.fullmatch(r"GPU-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", selected):
        raise Stop("CONFIG")
    return selected


class Nvidia:
    def __init__(self, selected=None):
        self.uuid = device_uuid(selected)
        self.lib = c.CDLL("libnvidia-ml.so.1")
        self.device = c.c_void_p()
        identity = c.create_string_buffer(96)
        minor = c.c_uint()
        if (self.lib.nvmlInit_v2() or
                self.lib.nvmlDeviceGetHandleByUUID(self.uuid.encode(), c.byref(self.device)) or
                self.lib.nvmlDeviceGetUUID(self.device, identity, len(identity)) or
                identity.value != self.uuid.encode() or
                self.lib.nvmlDeviceGetMinorNumber(self.device, c.byref(minor))):
            raise Stop("MONITOR_LOST")
        self.minor = minor.value

    def sample(self):
        mem = Memory(version=c.sizeof(Memory) | (2 << 24))
        count = c.c_uint(64)
        processes = (Process * count.value)()
        if (self.lib.nvmlDeviceGetMemoryInfo_v2(self.device, c.byref(mem)) or
                self.lib.nvmlDeviceGetComputeRunningProcesses_v3(self.device, c.byref(count), processes)):
            raise Stop("MONITOR_LOST")
        if not mem.total or mem.used > mem.total or mem.free > mem.total:
            raise Stop("MONITOR_LOST")
        # Like nvidia-smi, NVML v2 reports used memory separately from driver-reserved memory.
        return dict(uuid=self.uuid, total=mem.total, free=mem.free, used=mem.used,
                    pids=[p.pid for p in processes[:count.value]])


@cache
def engine():
    """One supervisor process owns one CLI and connection through cleanup."""
    from runner import ENGINE_NAMES, engine_command, worker_engine
    name = os.environ.get("GIS_OCI_ENGINE", ENGINE_NAMES[0])
    return tuple(engine_command(worker_engine(name), name))


def docker(*args):
    return subprocess.check_output([*engine(), *args], text=True, timeout=15).strip()


def devices(nvml):
    # Bind only the driver node resolved from the verified UUID on hosts without CDI.
    args = ["--device=/dev/" + name for name in (f"nvidia{nvml.minor}", "nvidiactl", "nvidia-uvm")]
    args.append("--env=CUDA_VISIBLE_DEVICES=" + nvml.uuid)
    for name in ("libcuda.so.1", "libnvidia-ml.so.1", "libnvidia-ptxjitcompiler.so.1", "libnvidia-nvvm.so.4"):
        args.append(f"--mount=type=bind,src=/usr/lib64/{name},dst=/opt/driver/{name},readonly")
    return args


def limits(ram):
    return ["--pull=never", "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
            f"--user={os.getuid()}:{os.getgid()}", "--tmpfs=/tmp:rw,nosuid,nodev,size=128m",
            *(f"--env={key}={value}" for key, value in thread_env(ram).items()),
            "--cpus=1", "--pids-limit=64", f"--memory={ram}", f"--memory-swap={ram}"]


def checked_file(path, size):
    st = path.lstat()
    if path.is_symlink() or not path.is_file() or st.st_size > size or st.st_nlink != 1:
        raise Stop("PATH_DENIED")
    return path


def used_mib(sample):
    return sample["used"] / MIB


def settled(nvml, baseline_mib):
    sample = nvml.sample()
    if sample["uuid"] != nvml.uuid:
        raise Stop("MONITOR_LOST")
    if sample["pids"] or sample["used"] > (baseline_mib + 16) * MIB:
        failure = Stop("CONTEXT_REMAINS")
        failure.evidence = dict(uuid=nvml.uuid, computePids=sample["pids"], usedVramMiB=sample["used"] / MIB,
                                totalVramMiB=sample["total"] / MIB, baselineVramMiB=baseline_mib)
        raise failure
    return sample


def reserve(selected=None):
    device = STATE / device_uuid(selected)
    for directory in (STATE, device):
        directory.mkdir(mode=0o700, exist_ok=True)
        if directory.is_symlink() or directory.stat().st_uid != os.getuid() or directory.stat().st_mode & 0o077:
            raise Stop("UNSAFE_LEASE")
    if (STATE / "quarantine").exists():
        # A legacy marker has no trustworthy device identity.
        raise Stop("QUARANTINED")
    fd = os.open(device, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        raise Stop("GPU_BUSY")
    return fd


def unlock(selected=None):
    identity = device_uuid(selected)
    fd = reserve(identity)
    try:
        marker = STATE / identity / "quarantine"
        info = json.loads(marker.read_text())
        if info["uuid"] != identity or docker("ps", "-aq", "--filter", f"label=gis.reviewed.gpu={identity}"):
            raise Stop("CONTAINER_REMAINS")
        settled(Nvidia(identity), info["baselineMiB"])
        marker.unlink()
    finally:
        os.close(fd)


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


def backbone(cache, target, digest):
    """Only the operator allowlist can authorize a cache entry, independently of the experiment."""
    with ExitStack() as stack:
        policy = Directory(stack, STATE)
        if not (STATE / "backbones.json").exists():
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


def prepare_vision(job, root, inputs):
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


def prepare(job, root, inputs):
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


def evaluate_yolo(model, model_sha256, test, test_sha256, confidence, *, scene_id=None,
                  ram=2 * 1024 * MIB, cancelled=None):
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
                data = subprocess.check_output([*engine(), "run", "--name", name, *args],
                                               stderr=subprocess.DEVNULL, timeout=600)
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


def supervise(job, notify, control, monitor=Nvidia):
    pins = {"train": LINEAR_SHA, "oom": LINEAR_SHA, "vision": VISION_SHA, "yolo_detect": YOLO_SHA}
    if not isinstance(job, dict) or not isinstance(job.get("mode"), str) or job["mode"] not in pins:
        raise Stop("BLOCKED_NO_HW_VRAM_ISOLATION")
    yolo = job["mode"] == "yolo_detect"
    vision = job["mode"] == "vision"
    fields = {"status", "image", "trainerSha256", "directory", "mode", "allocatorFraction",
              "nvmlLimitBytes", "nvmlPollMs", "cgroupRamBytes", "timeoutMs"}
    if "metricsMiB" in job:
        fields.add("metricsMiB")
    if vision or yolo:
        fields.add("driver" if vision else "detection")
    if (job.keys() != fields or job["status"] != POLICY or job["image"] != GPU_IMAGE or
            job["trainerSha256"] != pins[job["mode"]]):
        raise Stop("BLOCKED_NO_HW_VRAM_ISOLATION")
    metrics_bytes(job)
    if (type(job["allocatorFraction"]) not in (int, float) or
            any(type(job[key]) is not int for key in ("nvmlPollMs", "cgroupRamBytes", "nvmlLimitBytes", "timeoutMs")) or
            not 0 < job["allocatorFraction"] <= 1 or not 1 <= job["nvmlPollMs"] <= 100 or
            not 0 < job["cgroupRamBytes"] <= 5 * 1024 * MIB or
            not 0 < job["nvmlLimitBytes"] or not 0 < job["timeoutMs"] <= 86400000):
        raise Stop("CONFIG")
    if vision and (not os.environ.get("GIS_GPU_BASELINE_MIB") or not os.environ.get("CUDA_VISIBLE_DEVICES")):
        raise Stop("GPU_LEASE_REQUIRED")
    if not isinstance(job["directory"], str) or any(c in job["directory"] for c in "\x00\r\n"):
        raise Stop("PATH_DENIED")
    root = Path(job["directory"])
    if root.resolve() != root or ":" in str(root) or root.stat().st_uid != os.getuid() or root.stat().st_mode & 0o077:
        raise Stop("PATH_DENIED")
    dest = root / "published"
    if os.path.lexists(dest):
        raise Stop("OUTPUT_EXISTS")
    with ExitStack() as lease:
        parent = Directory(lease, root)
        inputs = lease.enter_context(tempfile.TemporaryDirectory(dir=root, prefix=".gpu-input-"))
        try:
            mounts, command = prepare(job, root, Path(inputs))
        except Refusal as exc:
            raise Stop(str(exc)) from exc
        except (OSError, ValueError, TypeError, KeyError, RecursionError) as exc:
            raise Stop("INVALID_INPUT") from exc
        if yolo:
            config = job["detection"]
            extra = [str(config[k]) for k in ("epochs", "size", "confidence")] + [config["pretrained"] or "none"]
        else:
            extra = []
        name = "gis-approved-" + uuid.uuid4().hex
        identity = device_uuid()
        lease.callback(os.close, reserve(identity))
        marker = STATE / identity / "quarantine"
        if marker.exists():
            raise Stop("QUARANTINED")
        nvml = monitor(identity)
        baseline = nvml.sample()
        broker_baseline = os.environ.get("GIS_GPU_BASELINE_MIB")
        baseline_mib = int(broker_baseline) if broker_baseline is not None else used_mib(baseline)
        if baseline["uuid"] != identity or baseline_mib < 0 or baseline_mib * MIB > baseline["total"]:
            raise Stop("MONITOR_LOST")
        budget = min(baseline["free"], job["nvmlLimitBytes"])
        if baseline["pids"] or budget <= 0:
            raise Stop("GPU_BUSY")
        with marker.open("x") as f:
            json.dump(dict(container=name, uuid=identity, baselineMiB=baseline_mib), f)
            f.flush()
            os.fsync(f.fileno())
        fraction = min(job["allocatorFraction"], budget / baseline["total"])
        with tempfile.TemporaryDirectory(dir=root, prefix=".gpu-") as stage:
            output = Path(stage)
            (output / "metrics.jsonl").touch()
            args = [*limits(job["cgroupRamBytes"]), *devices(nvml), f"--label=gis.reviewed.gpu={identity}",
                    "--name=" + name, *mounts,
                    f"--volume={output}:/output:rw,Z", job["image"],
                    *command, job["trainerSha256"], str(fraction), *extra]
            try:
                notify(dict(event="lease", baseline=baseline, budget=budget, fraction=fraction,
                            directory=stage, container=name))
            except Stop as exc:
                if str(exc) == "CANCELLED":
                    marker.unlink()
                raise
            cgroup = None
            failure = None
            peak = polls = 0
            pids = set()
            wait = None
            try:
                docker("create", *args)
                settings = json.loads(docker("inspect", "--format", "{{json .HostConfig}}", name))
                cgroup = {k: settings[k] for k in ("Memory", "MemorySwap", "PidsLimit")}
                if (cgroup["Memory"] != job["cgroupRamBytes"] or cgroup["MemorySwap"] != cgroup["Memory"]
                        or cgroup["PidsLimit"] != 64):
                    raise Stop("CGROUP_UNAVAILABLE")
                docker("start", name)
                wait = subprocess.Popen([*engine(), "wait", name], stdout=subprocess.PIPE, text=True)
                deadline = time.monotonic() + job["timeoutMs"] / 1000
                while True:
                    sample = nvml.sample()
                    polls += 1
                    pids.update(sample["pids"])
                    usage = max(0, sample["used"] - baseline["used"])
                    peak = max(peak, usage)
                    if (output / "oom.json").exists():
                        raise Stop("OOM")
                    if usage >= budget:
                        raise Stop("VRAM")
                    if time.monotonic() >= deadline:
                        raise Stop("TIMEOUT")
                    if control():
                        raise Stop("CANCELLED")
                    notify(dict(event="sample", used=usage))
                    if wait.poll() is not None:
                        if wait.returncode or wait.stdout.read().strip() != "0":
                            raise Stop("PROCESS_FAILED")
                        break
                    time.sleep(job["nvmlPollMs"] / 1000)
            except Stop as exc:
                failure = str(exc)
            finally:
                start = time.monotonic()
                try:
                    if wait and wait.poll() is None:
                        subprocess.run([*engine(), "kill", "--signal=KILL", name], timeout=5, stdout=subprocess.DEVNULL)
                    state = json.loads(docker("inspect", "--format", "{{json .State}}", name))
                    if state["OOMKilled"] and failure not in ("MONITOR_LOST", "WATCHDOG_LOST"):
                        failure = "OOM"
                    if state["Running"] or state["Pid"]:
                        raise Stop("CLEANUP_FAILED")
                    elapsed = (time.monotonic() - start) * 1000
                finally:
                    docker("rm", "-fv", name)
                    if wait:
                        wait.communicate(timeout=5)
            after = settled(nvml, baseline_mib)
            diagnostic = None
            if vision and failure == "PROCESS_FAILED" and (output / "diagnostic.json").exists():
                evidence = json.loads(checked_file(output / "diagnostic.json", 4096).read_bytes())
                code = evidence.get("code")
                if code in ("BACKEND_UNAVAILABLE", "INVALID_INPUT", "DRIVER_FAILED", "NONFINITE"):
                    diagnostic = Stop(code)
                    diagnostic.evidence = evidence
                    failure = code
            if failure == "MONITOR_LOST":
                raise Stop(failure)
            if broker_baseline is not None:
                marker.unlink()
            record = dict(event="settled", cgroup=cgroup, peak=peak, polls=polls, pids=sorted(pids), after=after,
                          exitCode=state["ExitCode"], terminationMs=elapsed, failure=failure)
            if failure == "OOM" and (output / "oom.json").exists():
                record["oom"] = json.loads((output / "oom.json").read_text())
            try:
                notify(record)
            except Stop as exc:
                if str(exc) != "CANCELLED":
                    raise
                failure = failure or "CANCELLED"
            if broker_baseline is None and failure != "WATCHDOG_LOST":
                marker.unlink()
            if diagnostic:
                raise diagnostic
            if failure:
                raise Stop(failure)
            try:
                verify_output(output, job)
            except (OSError, ValueError, TypeError, KeyError, RecursionError) as exc:
                raise Stop("OUTPUT_QC_FAILED") from exc
            if control():
                raise Stop("CANCELLED")
            if os.path.lexists(dest):
                raise Stop("OUTPUT_EXISTS")
            parent.commit(output, dest.name)


def remove_evaluator(name):
    try:
        if docker("ps", "-aq", "--filter", f"name=^/{name}$"):
            docker("rm", "-fv", name)
    except (OSError, subprocess.SubprocessError) as exc:
        raise Stop("CLEANUP_FAILED") from exc


def static_container_output(name, cancelled, timeout=120):
    deadline = time.monotonic() + timeout
    with subprocess.Popen([*engine(), "start", "-a", name], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as child:
        try:
            while not cancelled():
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise Stop("TIMEOUT")
                try:
                    raw, _ = child.communicate(timeout=min(remaining, 0.2))
                except subprocess.TimeoutExpired:
                    continue
                if child.returncode != 0:
                    raise Stop("PROCESS_FAILED")
                return raw
            raise Stop("CANCELLED")
        finally:
            if child.poll() is None:
                child.kill()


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


def score_yolo(root, model, request, inputs, confidence, ram, cancelled):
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


def evaluate_static(root, model, metrics=None, *, operation="staticCheck", task=None, objective=None,
                    unit=None, holdout=None, manifest=None, confidence=None, ram=2 * 1024 * MIB, cancelled=lambda: False):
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
            args.extend(["-IBc", HOLDOUT_ENTRY, "/static_eval.py", "/eval-input", sha256(payload).hexdigest()])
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


def static_eval_main():
    cancelled = False

    def cancel(_signum, _frame):
        nonlocal cancelled
        cancelled = True

    signal.signal(signal.SIGTERM, cancel)
    raw = sys.stdin.buffer.readline(16385)
    if len(raw) > 16384:
        raise Stop("CONFIG")
    try:
        request = json.loads(raw)
        if not isinstance(request, dict):
            raise Stop("CONFIG")
        required = {"root", "model"}
        optional = {"ram", "operation"}
        if request.get("operation") == "scoreHoldout":
            required.update(("task", "unit", "holdout"))
            if request.get("task") == "tabular_spatial_ml":
                required.add("objective")
            else:
                optional.add("manifest")
                if request.get("task") == "object_detection":
                    required.add("confidence")
        else:
            optional.add("metrics")
        if not required <= request.keys() <= required | optional:
            raise Stop("CONFIG")
        if not isinstance(request["root"], str) or not Path(request["root"]).is_absolute():
            raise Stop("PATH_DENIED")
        result = evaluate_static(**request, cancelled=lambda: cancelled)
    except (ValueError, TypeError) as exc:
        raise Stop("CONFIG") from exc
    print(json.dumps(result, allow_nan=False), flush=True)


def evaluate(image, digest, model, test, loader="safetensors"):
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


def main():
    if sys.argv[1:] == ["--static-eval"]:
        static_eval_main()
        return
    if sys.argv[1:2] == ["--operator-unlock"]:
        unlock(*sys.argv[2:])
        return
    if not os.environ.get("CUDA_VISIBLE_DEVICES") or not os.environ.get("GIS_GPU_BASELINE_MIB"):
        raise Stop("GPU_LEASE_REQUIRED")
    job = json.loads(sys.stdin.readline())
    cancelled = False

    def check():
        nonlocal cancelled
        if not select.select([sys.stdin], [], [], 0)[0]:
            return False
        line = sys.stdin.readline().strip()
        if line != "cancel":
            raise Stop("WATCHDOG_LOST")
        cancelled = True
        return True

    def send(data):
        print(json.dumps(data), flush=True)
        if not cancelled and data["event"] in ("lease", "settled"):
            if not select.select([sys.stdin], [], [], 5)[0]:
                raise Stop("WATCHDOG_LOST")
            answer = sys.stdin.readline().strip()
            if answer != "ack":
                raise Stop("CANCELLED" if answer == "cancel" else "WATCHDOG_LOST")
    supervise(job, send, check)


if __name__ == "__main__":
    try:
        main()
    except (Stop, Refusal) as exc:
        print(json.dumps({"error": str(exc), "evidence": getattr(exc, "evidence", None)}), flush=True)
        sys.exit(1)
