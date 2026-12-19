"""UUID-scoped supervisor for the reviewed, digest-pinned CUDA worker on Linux."""
from contextlib import ExitStack
import ctypes as c
import fcntl
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import select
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
EVAL_SHA = "deb724494212cae1f37b3aae5ae9f1816ff0b107fa0a2817f8205c2e22e037c2"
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


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True, timeout=15).strip()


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


def prepare(job, root, inputs):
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
    detection = job.get("detection")
    files = {"result.json": MIB, "metrics.jsonl": MIB}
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


def evaluate_yolo(model, model_sha256, test, test_sha256, confidence):
    """Use independently retained publication and test hashes, never a digest supplied by a test scene."""
    if (model.name != "best.onnx" or type(confidence) not in (int, float) or not 0.001 <= confidence <= 1):
        raise Stop("CONFIG")
    with tempfile.TemporaryDirectory(prefix="gis-eval-") as stage, ExitStack() as stack:
        root = Path(stage)
        weights = root / "best.onnx"
        data = copy_file(Directory(stack, model.parent, model.parent), model.name, weights, 32 * MIB)
        if sha256(data).hexdigest() != model_sha256:
            raise Stop("INPUT_CHANGED")
        snapshot_tiles(test, root / "test", test_sha256, test=True)
        name = "gis-eval-" + uuid.uuid4().hex
        args = [*limits(2 * 1024 * MIB), f"--volume={root}/test:/test:ro,Z",
                f"--volume={weights}:/best.onnx:ro,Z", EVAL_IMAGE, EVAL_SHA, model_sha256, str(confidence)]
        try:
            data = subprocess.check_output(["docker", "run", "--name", name, *args],
                                           stderr=subprocess.DEVNULL, timeout=600)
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
        except (ValueError, KeyError, TypeError) as exc:
            raise Stop("OUTPUT_QC_FAILED") from exc
        finally:
            docker("rm", "-fv", name)


def supervise(job, notify, control, monitor=Nvidia):
    yolo = job.get("mode") == "yolo_detect"
    if job.get("status") != POLICY or set(job) != {
        "status", "image", "trainerSha256", "directory", "mode", "allocatorFraction",
        "nvmlLimitBytes", "nvmlPollMs", "cgroupRamBytes", "timeoutMs"
    } | ({"detection"} if yolo else set()) or job["mode"] not in ("train", "oom", "yolo_detect"):
        raise Stop("BLOCKED_NO_HW_VRAM_ISOLATION")
    if job["image"] != GPU_IMAGE or job["trainerSha256"] != (YOLO_SHA if yolo else LINEAR_SHA):
        raise Stop("BLOCKED_NO_HW_VRAM_ISOLATION")
    if (type(job["allocatorFraction"]) not in (int, float) or
            any(type(job[key]) is not int for key in ("nvmlPollMs", "cgroupRamBytes", "nvmlLimitBytes", "timeoutMs")) or
            not 0 < job["allocatorFraction"] <= 1 or not 1 <= job["nvmlPollMs"] <= 100 or
            not 0 < job["cgroupRamBytes"] <= 5 * 1024 * MIB or
            not 0 < job["nvmlLimitBytes"] or not 0 < job["timeoutMs"] <= 86400000):
        raise Stop("CONFIG")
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
        except (OSError, ValueError, TypeError, KeyError) as exc:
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
                wait = subprocess.Popen(["docker", "wait", name], stdout=subprocess.PIPE, text=True)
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
                        subprocess.run(["docker", "kill", "--signal=KILL", name], timeout=5, stdout=subprocess.DEVNULL)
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
            # After confirmed container removal the durable broker lease alone retains the UUID.
            if broker_baseline is not None:
                marker.unlink()
            if failure == "MONITOR_LOST":
                raise Stop(failure)
            after = settled(nvml, baseline_mib)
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
            if failure:
                raise Stop(failure)
            try:
                verify_output(output, job)
            except (OSError, ValueError, TypeError, KeyError) as exc:
                raise Stop("OUTPUT_QC_FAILED") from exc
            if control():
                raise Stop("CANCELLED")
            if os.path.lexists(dest):
                raise Stop("OUTPUT_EXISTS")
            parent.commit(output, dest.name)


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
    if sys.argv[1:2] == ["--operator-unlock"]:
        unlock(*sys.argv[2:])
        return
    if not os.environ.get("CUDA_VISIBLE_DEVICES") or not os.environ.get("GIS_GPU_BASELINE_MIB"):
        raise Stop("GPU_LEASE_REQUIRED")
    job = json.loads(sys.stdin.readline())
    def check():
        if not select.select([sys.stdin], [], [], 0)[0]:
            return False
        line = sys.stdin.readline().strip()
        if line != "cancel":
            raise Stop("WATCHDOG_LOST")
        return True
    def send(data):
        print(json.dumps(data), flush=True)
        if data["event"] in ("lease", "settled"):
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
