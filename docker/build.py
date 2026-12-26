"""Build locked GIS images or stage the first native ARM64 CPU image for generate-lock.py."""

import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tempfile
import time

HERE = Path(__file__).resolve().parent
ARCHES = {"x86_64": "amd64", "aarch64": "arm64"}
IMAGES = ("gis-oci-cpu", "gis-oci-saga", "gis-oci-gpu", "gis-oci-eval", "gis-oci-sci")
THREAD_VARS = (
    "GOMAXPROCS", "OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "UV_CONCURRENT_BUILDS",
    "UV_CONCURRENT_INSTALLS", "UV_CONCURRENT_DOWNLOADS", "RAYON_NUM_THREADS", "ZSTD_NBTHREADS",
)
SAMPLE_INTERVAL = 0.2


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("image", choices=IMAGES)
    parser.add_argument("output", type=Path)
    parser.add_argument("--target-arch", choices=tuple(ARCHES.values()), help="defaults to the Linux host architecture")
    parser.add_argument("--bootstrap-lock", action="store_true",
                        help="build only gis-oci-cpu:bootstrap-arm64 on native Linux ARM64 before the first lock")
    parser.add_argument("--memory-gib", type=int, choices=range(1, 33), metavar="1..32",
                        help="memory cap for Docker and staging (default: 3 for sci, 5 otherwise)")
    parser.add_argument("--host-headroom-gib", type=int, choices=range(1, 17), default=1, metavar="1..16",
                        help="available host memory reserved above the cap (default: 1)")
    parser.add_argument("--cpus", type=int, choices=range(1, 9), default=1, metavar="1..8",
                        help="CPU quota for Docker and staging (default: 1)")
    parser.add_argument("--threads", type=int, choices=range(1, 17), default=1, metavar="1..16",
                        help="worker threads per staging tool (default: 1)")
    args = parser.parse_args()
    machine = platform.machine().lower()
    host_arch = ARCHES.get(machine, machine if machine in ARCHES.values() else None)
    args.requested_target_arch = args.target_arch
    args.target_arch = args.target_arch or host_arch
    if args.target_arch is None:
        parser.error("Unknown host architecture; specify --target-arch")
    args.host_arch = host_arch
    if args.bootstrap_lock and (args.image != "gis-oci-cpu" or args.target_arch != "arm64"
                                or host_arch != args.target_arch or sys.platform != "linux"):
        parser.error("--bootstrap-lock requires gis-oci-cpu on a native Linux arm64 host targeting arm64")
    args.memory_gib = args.memory_gib or (3 if args.image == "gis-oci-sci" else 5)
    return args


def load_lock(arch, sci, gpu_base):
    path = HERE / "build-locks" / f"{arch}.json"
    try:
        data = path.read_bytes()
        entry = json.loads(data)
        if not isinstance(entry, dict) or entry.get("targetArch") != arch:
            raise ValueError(f"expected targetArch={arch}")
        for key, prefix in (("scientificRequirementsSha256", ""), ("gpuWheelsSha256", ""), ("gpuBaseId", "sha256:")):
            if not isinstance(entry.get(key), str) or not re.fullmatch(prefix + "[0-9a-f]{64}", entry[key]):
                raise ValueError(f"missing or invalid {key}")
        if sci or arch != "amd64":
            name = "requirements.lock" if arch == "amd64" else f"requirements.{arch}.lock"
            requirements = (HERE / "gis-oci-sci" / name).read_bytes()
            if hashlib.sha256(requirements).hexdigest() != entry["scientificRequirementsSha256"]:
                raise ValueError(f"SHA-256 mismatch for {name}")
        else:
            requirements = None
        if gpu_base:
            wheels = HERE / "gis-oci-gpu/wheels.txt"
            if hashlib.sha256(wheels.read_bytes()).hexdigest() != entry["gpuWheelsSha256"]:
                raise ValueError(f"SHA-256 mismatch for {wheels.name}")
    except (OSError, ValueError) as error:
        status = "LIMITED: " if arch != "amd64" else ""
        sys.exit(f"{status}Missing or invalid {arch} build lock {path.name}: {error}")
    return entry, requirements, dict(file=str(path.relative_to(HERE)), sha256=hashlib.sha256(data).hexdigest())


def sample():
    mem = {
        k: int(v.split()[0])
        for k, v in (row.split(":") for row in Path("/proc/meminfo").read_text().splitlines())
    }
    return dict(
        ramKiB=mem["MemTotal"] - mem["MemAvailable"],
        availableKiB=mem["MemAvailable"],
        swapKiB=mem["SwapTotal"] - mem["SwapFree"],
    )


def inspect_image(tag, target):
    info = json.loads(subprocess.check_output(["docker", "image", "inspect", tag]))[0]
    actual = f"{info['Os']}/{info['Architecture']}"
    if actual != target:
        sys.exit(f"{tag} has platform {actual}; expected {target}")
    return info


def monitor(cmd, env, peaks):
    print(*cmd, flush=True)
    with subprocess.Popen(cmd, env=env) as proc:
        while proc.poll() is None:
            now = sample()
            for key in peaks:
                peaks[key] = (min if key == "availableKiB" else max)(peaks[key], now[key])
            time.sleep(SAMPLE_INTERVAL)
        if proc.returncode:
            sys.exit(proc.returncode)


def build_image(args, lock, requirements, lock_report):
    image = args.image
    gpu = image == "gis-oci-gpu"
    evaluation = image == "gis-oci-eval"
    sci = image == "gis-oci-sci"
    target = f"linux/{args.target_arch}"
    tag = image + (":v9" if sci else ":v7")
    if args.bootstrap_lock:
        tag = f"{image}:bootstrap-{args.target_arch}"
    base = None
    if gpu or evaluation:
        base = inspect_image("gis-oci-cpu:v7", target)["Id"]
        if base != lock["gpuBaseId"]:
            sys.exit("Revalidate the Fedora CPU image before changing the GPU base")
    if image == "gis-oci-saga":
        # A missing FROM image can be fetched even with --pull=false.
        inspect_image("debian:bookworm-slim", target)

    start = time.time()
    initial = sample()
    minimum_gib = args.memory_gib + args.host_headroom_gib
    if initial["availableKiB"] < minimum_gib * 1024**2:
        sys.exit(f"Need {minimum_gib} GiB available before starting a {args.memory_gib} GiB build")
    peaks = initial.copy()
    env = dict(os.environ, DOCKER_BUILDKIT="0", UV_OFFLINE="1", XZ_DEFAULTS=f"-T{args.threads}")
    env.update({name: str(args.threads) for name in THREAD_VARS})
    with tempfile.TemporaryDirectory(dir="/var/tmp", prefix=image + "-") as temp:
        context = Path(temp) / "context"
        context.mkdir()
        if sci:
            (context / "requirements.lock").write_bytes(requirements)
        build = [
            "docker", "build", f"--platform={target}",
            "--network=default" if sci else "--network=none",
            "--pull=false", f"--memory={args.memory_gib}g", f"--memory-swap={args.memory_gib}g",
            "--cpu-period=100000", f"--cpu-quota={args.cpus * 100000}",
            "--force-rm", "-t", tag,
            *([] if gpu or evaluation or sci or args.bootstrap_lock else ["-t", image + ":latest"]),
            "-f", str(HERE / "gis-oci-gpu/Dockerfile.evaluate" if evaluation else HERE / image / "Dockerfile"),
            str(context),
        ]
        if not sci:
            stage_script = ([str(HERE / "gis-oci-gpu/stage.py")] if gpu or evaluation else [str(HERE / "stage.py"), image])
            stage = [
                "systemd-run", "--user", "--scope",
                "-p", f"CPUQuota={args.cpus * 100}%",
                "-p", f"MemoryMax={args.memory_gib}G", "-p", "MemorySwapMax=0",
                "python3", "-IB", *stage_script, temp,
                *(["evaluate"] if evaluation else []),
                "--target-arch", args.target_arch,
            ]
            monitor(stage, dict(env, MAKEFLAGS=f"-j{args.threads}"), peaks)
        monitor(build, env, peaks)
        info = inspect_image(tag, target)
        listing = subprocess.check_output(["docker", "images", "--format", "{{json .}}", image], text=True)
        print(listing)
        result = dict(
            image=image, id=info["Id"], tags=info["RepoTags"], bytes=info["Size"],
            dockerImages=[json.loads(row) for row in listing.splitlines()],
            startEpoch=start, seconds=round(time.time() - start, 2), command=build,
            requestedTargetArch=args.requested_target_arch, targetArch=args.target_arch, platform=target, architectureLock=lock_report,
            memoryGiB=args.memory_gib, swapGiB=0, cpuQuota=args.cpus,
            hostHeadroomGiB=args.host_headroom_gib, minimumHostAvailableGiB=minimum_gib,
            threads=args.threads, stagingThreads=None if sci else args.threads,
            hostStart=initial, hostPeak=peaks, intervalSeconds=SAMPLE_INTERVAL,
        )
        if args.bootstrap_lock:
            result["bootstrapLock"] = True
        if sci:
            smoke = [
                "docker", "run", "--rm", f"--platform={target}", "--network", "none", "--read-only",
                "--tmpfs", "/tmp:rw,noexec,nosuid,size=128m", info["Id"], "python3", "-c",
                (HERE / image / "smoke.py").read_text(),
            ]
            print(*smoke[:-1], '"$(cat docker/gis-oci-sci/smoke.py)"', flush=True)
            observed = subprocess.check_output(smoke, text=True).strip()
            print(observed, flush=True)
            result.update(repoDigests=info["RepoDigests"], smokeCommand=smoke, smoke=json.loads(observed))
        else:
            result["staging"] = json.loads((Path(temp) / "staging.json").read_text())
        if gpu or evaluation:
            result.update(base=base, repoDigests=info["RepoDigests"], digest=info["Id"], concurrency=1)
        return result


def main():
    args = parse_args()
    if args.bootstrap_lock:
        path = HERE / "build-locks" / f"{args.target_arch}.json"
        if os.path.lexists(path):
            sys.exit(f"--bootstrap-lock cannot bypass an existing {path.name}")
        lock = requirements = report = None
    else:
        lock, requirements, report = load_lock(
            args.target_arch, args.image == "gis-oci-sci", args.image in ("gis-oci-gpu", "gis-oci-eval"))
    if args.image in ("gis-oci-cpu", "gis-oci-saga") and args.target_arch != args.host_arch:
        sys.exit(f"{args.image} stages host binaries and requires a native {args.target_arch} host")
    fd = os.open(HERE, os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        result = build_image(args, lock, requirements, report)
        args.output.mkdir(exist_ok=True, parents=True)
        name = "gpu_image_build.json" if args.image == "gis-oci-gpu" else args.image + ".json"
        (args.output / name).write_text(json.dumps(result, indent=2) + "\n")
    finally:
        os.close(fd)


if __name__ == "__main__":
    main()
