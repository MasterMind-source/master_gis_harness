"""Serialize offline builds and sample host pressure independently of Docker."""

import fcntl
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

here = Path(__file__).resolve().parent
if len(sys.argv) != 3:
    sys.exit("Usage: docker/gis-oci-{cpu,saga,gpu}/build.sh OUTPUT_DIRECTORY")
image, output = sys.argv[1:]
if image not in ("gis-oci-cpu", "gis-oci-saga", "gis-oci-gpu", "gis-oci-eval"):
    sys.exit("Unsupported image")
out = Path(output).resolve()
out.mkdir(exist_ok=True, parents=True)
env = dict(
    os.environ,
    DOCKER_BUILDKIT="0",
    GOMAXPROCS="1",
    MAKEFLAGS="-j1",
    OMP_NUM_THREADS="1",
    OPENBLAS_NUM_THREADS="1",
    UV_CONCURRENT_BUILDS="1",
    UV_CONCURRENT_INSTALLS="1",
    UV_CONCURRENT_DOWNLOADS="1",
    UV_OFFLINE="1",
    RAYON_NUM_THREADS="1",
    XZ_DEFAULTS="-T1",
    ZSTD_NBTHREADS="1",
)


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


lock = os.open(here, os.O_RDONLY)
fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
gpu = image == "gis-oci-gpu"
evaluation = image == "gis-oci-eval"
if gpu or evaluation:
    base = subprocess.check_output(["docker", "image", "inspect", "gis-oci-cpu:v7", "--format", "{{.Id}}"], text=True).strip()
    if base != "sha256:30aa7e485be76a0e6236fd09b258ed5e835276dd44ec8c885aeb98f41ebca717":
        sys.exit("Revalidate the Fedora CPU image before changing the GPU base")
if image == "gis-oci-saga":
    # Docker can still fetch a missing FROM image with --pull=false.
    subprocess.run(["docker", "image", "inspect", "debian:bookworm-slim"], stdout=subprocess.DEVNULL, check=True)
start = time.time()
initial = sample()
if initial["availableKiB"] < 6 * 1024**2:
    sys.exit("Need 6 GiB available before starting a 5 GiB build")
peaks = initial.copy()
with tempfile.TemporaryDirectory(dir="/var/tmp", prefix=image + "-") as temp:
    context = Path(temp) / "context"
    context.mkdir()
    build = [
        "docker",
        "build",
        "--network=none",
        "--pull=false",
        "--memory=5g",
        "--memory-swap=5g",
        "--cpu-period=100000",
        "--cpu-quota=100000",
        "--force-rm",
        "-t",
        image + ":v7",
        *([] if gpu or evaluation else ["-t", image + ":latest"]),
        "-f",
        str(here / "gis-oci-gpu/Dockerfile.evaluate" if evaluation else here / image / "Dockerfile"),
        str(context),
    ]
    for cmd in [
        [
            "systemd-run",
            "--user",
            "--scope",
            "-p",
            "CPUQuota=100%",
            "-p",
            "MemoryMax=5G",
            "-p",
            "MemorySwapMax=0",
            "python3",
            "-IB",
            *([str(here / "gis-oci-gpu/stage.py")] if gpu or evaluation else [str(here / "stage.py"), image]),
            temp,
            *(["evaluate"] if evaluation else []),
        ],
        build,
    ]:
        print(*cmd, flush=True)
        with subprocess.Popen(cmd, env=env) as proc:
            while proc.poll() is None:
                now = sample()
                for key in peaks:
                    peaks[key] = (min if key == "availableKiB" else max)(peaks[key], now[key])
                time.sleep(0.2)
            if proc.returncode:
                sys.exit(proc.returncode)
    info = json.loads(subprocess.check_output(["docker", "image", "inspect", image + ":v7"]))[0]
    listing = subprocess.check_output(["docker", "images", "--format", "{{json .}}", image], text=True)
    print(listing)
    result = dict(
        image=image,
        id=info["Id"],
        tags=info["RepoTags"],
        bytes=info["Size"],
        dockerImages=[json.loads(row) for row in listing.splitlines()],
        startEpoch=start,
        seconds=round(time.time() - start, 2),
        command=build,
        hostStart=initial,
        hostPeak=peaks,
        intervalSeconds=0.2,
        staging=json.loads((Path(temp) / "staging.json").read_text()),
    )
    if gpu or evaluation:
        result.update(base=base, repoDigests=info["RepoDigests"], digest=info["Id"], concurrency=1,
                      cpuQuota=1, memoryGiB=5, swapGiB=0)
    (out / ("gpu_image_build.json" if gpu else image + ".json")).write_text(json.dumps(result, indent=2) + "\n")
