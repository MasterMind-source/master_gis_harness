"""Single-device supervisor for the reviewed, digest-pinned CUDA worker on Linux."""
import ctypes as c
import fcntl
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

MIB = 1 << 20
STATE = Path("/var/tmp/gis-oci-gpu-0")
POLICY = "APPROVED_TRAINER_SOFT_BUDGET"


class Stop(Exception):
    """Failure code returned without forwarding container output to the caller."""


class Memory(c.Structure):
    _fields_ = [(k, c.c_ulonglong) for k in ("total", "free", "used")]


class Process(c.Structure):
    _fields_ = [("pid", c.c_uint), ("used", c.c_ulonglong), ("gpu", c.c_uint), ("compute", c.c_uint)]


class Nvidia:
    def __init__(self):
        self.lib = c.CDLL("libnvidia-ml.so.1")
        self.device = c.c_void_p()
        if self.lib.nvmlInit_v2() or self.lib.nvmlDeviceGetHandleByIndex_v2(0, c.byref(self.device)):
            raise Stop("MONITOR_LOST")

    def sample(self):
        mem = Memory()
        count = c.c_uint(64)
        processes = (Process * count.value)()
        if (self.lib.nvmlDeviceGetMemoryInfo(self.device, c.byref(mem)) or
                self.lib.nvmlDeviceGetComputeRunningProcesses_v3(self.device, c.byref(count), processes)):
            raise Stop("MONITOR_LOST")
        return dict(total=mem.total, free=mem.free, used=mem.used,
                    pids=[p.pid for p in processes[:count.value]])


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True, timeout=15).strip()


def devices():
    # Fedora runc without CDI. Only device 0 and the driver's user-mode libraries are exposed.
    args = ["--device=/dev/" + name for name in ("nvidia0", "nvidiactl", "nvidia-uvm")]
    for name in ("libcuda.so.1", "libnvidia-ml.so.1", "libnvidia-ptxjitcompiler.so.1", "libnvidia-nvvm.so.4"):
        args.append(f"--mount=type=bind,src=/usr/lib64/{name},dst=/opt/driver/{name},readonly")
    return args


def limits(ram):
    return ["--pull=never", "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges",
            f"--user={os.getuid()}:{os.getgid()}", "--tmpfs=/tmp:rw,nosuid,nodev,size=128m",
            "--cpus=1", "--pids-limit=64", f"--memory={ram}", f"--memory-swap={ram}"]


def checked_file(path, size):
    st = path.lstat()
    if path.is_symlink() or not path.is_file() or st.st_size > size or st.st_nlink != 1:
        raise Stop("PATH_DENIED")
    return path


def settled(nvml, baseline):
    deadline = time.monotonic() + 10
    while True:
        sample = nvml.sample()
        if not sample["pids"] and sample["used"] <= baseline + 16 * MIB:
            return sample
        if time.monotonic() > deadline:
            raise Stop("CONTEXT_REMAINS")
        time.sleep(.05)


def reserve():
    STATE.mkdir(mode=0o700, exist_ok=True)
    if STATE.is_symlink() or STATE.stat().st_uid != os.getuid() or STATE.stat().st_mode & 0o077:
        raise Stop("UNSAFE_LEASE")
    fd = os.open(STATE, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        raise Stop("GPU_BUSY")
    return fd


def unlock():
    fd = reserve()
    try:
        marker = STATE / "quarantine"
        info = json.loads(marker.read_text())
        if docker("ps", "-aq", "--filter", "label=gis.reviewed.gpu=0"):
            raise Stop("CONTAINER_REMAINS")
        settled(Nvidia(), info["baseline"])
        marker.unlink()
    finally:
        os.close(fd)


def supervise(job, notify, control, monitor=Nvidia):
    if job.get("status") != POLICY or set(job) != {
        "status", "image", "trainerSha256", "directory", "mode", "allocatorFraction",
        "nvmlLimitBytes", "nvmlPollMs", "cgroupRamBytes", "timeoutMs"
    } or job["mode"] not in ("train", "oom"):
        raise Stop("BLOCKED_NO_HW_VRAM_ISOLATION")
    if (not re.fullmatch(r"sha256:[a-f0-9]{64}", job["image"]) or
            not re.fullmatch(r"[a-f0-9]{64}", job["trainerSha256"]) or
            not 0 < job["allocatorFraction"] <= 1 or not 1 <= job["nvmlPollMs"] <= 100 or
            not 0 < job["cgroupRamBytes"] <= 5 * 1024 * MIB or
            not 0 < job["nvmlLimitBytes"] or not 0 < job["timeoutMs"] <= 86400000):
        raise Stop("CONFIG")
    root = Path(job["directory"])
    if root.resolve() != root or ":" in str(root) or root.stat().st_uid != os.getuid() or root.stat().st_mode & 0o077:
        raise Stop("PATH_DENIED")
    source = checked_file(root / "train.json", 8 * MIB)
    dest = root / "published"
    if os.path.lexists(dest):
        raise Stop("OUTPUT_EXISTS")
    fd = reserve()
    try:
        marker = STATE / "quarantine"
        if marker.exists():
            raise Stop("QUARANTINED")
        name = "gis-approved-" + uuid.uuid4().hex
        with marker.open("x") as f:
            json.dump(dict(container=name, baseline=0), f)
            f.flush()
            os.fsync(f.fileno())
        nvml = monitor()
        baseline = nvml.sample()
        marker.write_text(json.dumps(dict(container=name, baseline=baseline["used"])))
        budget = min(7680 * MIB, baseline["free"] - 512 * MIB, job["nvmlLimitBytes"])
        if baseline["pids"] or budget <= 0:
            marker.unlink()
            raise Stop("GPU_BUSY")
        fraction = min(job["allocatorFraction"], budget / baseline["total"])
        with tempfile.TemporaryDirectory(dir=root, prefix=".gpu-") as stage, \
                tempfile.TemporaryDirectory(dir=root, prefix=".gpu-input-") as inputs:
            snapshot = Path(inputs) / "rows.json"
            snapshot.write_bytes(source.read_bytes())
            output = Path(stage)
            (output / "metrics.jsonl").touch()
            args = [*limits(job["cgroupRamBytes"]), *devices(), "--label=gis.reviewed.gpu=0",
                    "--name=" + name, f"--volume={snapshot}:/train:ro,Z",
                    f"--volume={output}:/output:rw,Z", job["image"],
                    job["mode"], job["trainerSha256"], str(fraction)]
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
                    if state["OOMKilled"]:
                        failure = "OOM"
                    if state["Running"] or state["Pid"]:
                        raise Stop("CLEANUP_FAILED")
                    elapsed = (time.monotonic() - start) * 1000
                finally:
                    docker("rm", "-fv", name)
                    if wait:
                        wait.communicate(timeout=5)
            if failure == "MONITOR_LOST":
                raise Stop(failure)
            after = settled(nvml, baseline["used"])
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
            if failure != "WATCHDOG_LOST":
                marker.unlink()
            if failure:
                raise Stop(failure)
            if set(p.name for p in output.iterdir()) != {"model.safetensors", "metrics.jsonl", "result.json"}:
                raise Stop("OUTPUT_QC_FAILED")
            for p in output.iterdir():
                checked_file(p, MIB)
            if control():
                raise Stop("CANCELLED")
            if os.path.lexists(dest):
                raise Stop("OUTPUT_EXISTS")
            output.rename(dest)
    finally:
        os.close(fd)


def evaluate(image, digest, model, test, loader="safetensors"):
    """Feed one bounded tensor blob and held-out numeric rows to the pinned CPU evaluator."""
    if not re.fullmatch(r"sha256:[a-f0-9]{64}", image) or not re.fullmatch(r"[a-f0-9]{64}", digest):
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
    if sys.argv[1:] == ["--operator-unlock"]:
        unlock()
        return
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
    except Stop as exc:
        print(json.dumps({"error": str(exc)}), flush=True)
        sys.exit(1)
