"""Verify NVIDIA device identity, manage UUID-scoped leases, and build OCI limits."""
import ctypes as c
import fcntl
import os
from pathlib import Path
import re

from thread_env import thread_env

GPU_IMAGE = "sha256:e8ab97403b837b832909c288346683ab458e6dbfbc443724ade346129f28f2b8"
MIB = 1 << 20
# Keep the existing operator allowlist root. Locks and markers live under each UUID.
STATE = Path("/var/tmp/gis-oci-gpu-0")


class Stop(Exception):
    """Failure code returned without forwarding container output to the caller."""


class Memory(c.Structure):
    _fields_ = [("version", c.c_uint)] + [(k, c.c_ulonglong) for k in ("total", "reserved", "free", "used")]


class Process(c.Structure):
    _fields_ = [("pid", c.c_uint), ("used", c.c_ulonglong), ("gpu", c.c_uint), ("compute", c.c_uint)]


def device_uuid(selected, *, discover):
    if selected is None:
        selected = os.environ.get("CUDA_VISIBLE_DEVICES")
    if selected is None:
        # An unconfigured standalone supervisor can only infer an unambiguous UUID.
        rows = discover()
        if len(rows) != 1:
            raise Stop("CONFIG")
        selected = rows[0].strip()
    if not re.fullmatch(r"GPU-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", selected):
        raise Stop("CONFIG")
    return selected


class Nvidia:
    def __init__(self, selected, *, identify):
        self.uuid = identify(selected)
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


def reserve(selected, *, state, identify):
    device = state / identify(selected)
    for directory in (state, device):
        directory.mkdir(mode=0o700, exist_ok=True)
        if directory.is_symlink() or directory.stat().st_uid != os.getuid() or directory.stat().st_mode & 0o077:
            raise Stop("UNSAFE_LEASE")
    if (state / "quarantine").exists():
        # A legacy marker has no trustworthy device identity.
        raise Stop("QUARANTINED")
    fd = os.open(device, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(fd)
        raise Stop("GPU_BUSY")
    return fd
