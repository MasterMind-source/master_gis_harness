"""Entrypoint and OCI process orchestration for the pinned Linux GPU workers."""
from contextlib import ExitStack
from functools import cache
import json
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import tempfile
import time
import uuid

# Isolated Python (-I) omits the script directory from the import path.
sys.path.insert(0, str(Path(__file__).resolve().parent))

# Keep the gpu module imports used by the image verifier and other host callers.
from files import Directory, Refusal
import gpu_device
from gpu_device import GPU_IMAGE, MIB, STATE, Memory, Process, Stop, devices, limits, settled, used_mib
import gpu_evaluation
from gpu_evaluation import EVAL_IMAGE, EVAL_SHA, HOLDOUT_ENTRY, evaluation_reference, holdout_request
import gpu_inputs
from gpu_inputs import (
    LINEAR_SHA, STATIC_EVAL_SHA, VISION, VISION_SHA, YOLO_SHA,
    copy_file, regression_paths, scene_paths, snapshot_tiles, static_reader,
)
from gpu_quality import check_confusion, check_holdout, checked_file, metrics_bytes, verify_output, verify_vision

POLICY = "APPROVED_TRAINER_SOFT_BUDGET"


# Reviewed host process calls stay in this file. Pass their adapters and the
# current lease state to sibling modules so callers can replace them here.
def _discover_devices():
    return subprocess.check_output(
        ["nvidia-smi", "--query-gpu=uuid", "--format=csv,noheader"], text=True, timeout=5).splitlines()


def device_uuid(selected=None):
    return gpu_device.device_uuid(selected, discover=_discover_devices)


class Nvidia(gpu_device.Nvidia):
    def __init__(self, selected=None):
        super().__init__(selected, identify=device_uuid)


@cache
def engine():
    """One supervisor process owns one CLI and connection through cleanup."""
    from runner import ENGINE_NAMES, engine_command, worker_engine
    name = os.environ.get("GIS_OCI_ENGINE", ENGINE_NAMES[0])
    return tuple(engine_command(worker_engine(name), name))


def docker(*args):
    return subprocess.check_output([*engine(), *args], text=True, timeout=15).strip()


def reserve(selected=None):
    return gpu_device.reserve(selected, state=STATE, identify=device_uuid)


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


def backbone(cache, target, digest):
    return gpu_inputs.backbone(cache, target, digest, state=STATE)


def prepare_vision(job, root, inputs):
    return gpu_inputs.prepare_vision(job, root, inputs, device_uuid=device_uuid)


def prepare(job, root, inputs):
    return gpu_inputs.prepare(job, root, inputs, prepare_vision=prepare_vision, backbone=backbone)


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
    return gpu_evaluation.remove_evaluator(name, docker=docker)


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


def _run_yolo_container(name, args):
    return subprocess.check_output([*engine(), "run", "--name", name, *args],
                                   stderr=subprocess.DEVNULL, timeout=600)


def evaluate_yolo(model, model_sha256, test, test_sha256, confidence, *, scene_id=None,
                  ram=2 * 1024 * MIB, cancelled=None):
    """Evaluate the publication against independently retained model and test hashes."""
    return gpu_evaluation.evaluate_yolo(
        model, model_sha256, test, test_sha256, confidence, scene_id=scene_id, ram=ram, cancelled=cancelled,
        docker=docker, run_container=_run_yolo_container, static_container_output=static_container_output,
        remove_evaluator=remove_evaluator,
    )


def score_yolo(root, model, request, inputs, confidence, ram, cancelled):
    return gpu_evaluation.score_yolo(
        root, model, request, inputs, confidence, ram, cancelled, evaluate_yolo=evaluate_yolo,
    )


def evaluate_static(root, model, metrics=None, *, operation="staticCheck", task=None, objective=None,
                    unit=None, holdout=None, manifest=None, confidence=None, ram=2 * 1024 * MIB, cancelled=lambda: False):
    """Verify retained artifact digests and run the reviewed reader in the pinned CPU image."""
    return gpu_evaluation.evaluate_static(
        root, model, metrics, operation=operation, task=task, objective=objective, unit=unit, holdout=holdout,
        manifest=manifest, confidence=confidence, ram=ram, cancelled=cancelled, docker=docker,
        static_container_output=static_container_output, remove_evaluator=remove_evaluator,
        score_yolo=score_yolo, holdout_entry=HOLDOUT_ENTRY,
    )


def evaluate(image, digest, model, test, loader="safetensors"):
    """Feed one bounded tensor blob and held-out numeric rows to the pinned CPU evaluator."""
    return gpu_evaluation.evaluate(image, digest, model, test, loader, docker=docker)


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
