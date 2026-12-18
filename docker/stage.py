"""Materialize a minimal Fedora 43 GIS runtime, without downloading or installing host RPMs."""

from pathlib import Path
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys

repo = Path(__file__).resolve().parents[1]
runs = Path(os.environ.get("GIS_RUNS", repo.parent / "runs")).resolve()
image, temp = sys.argv[1], Path(sys.argv[2])
root = temp / "context/rootfs"
saga = image == "gis-oci-saga"
if "VERSION_ID=43" not in Path("/etc/os-release").read_text() or sys.version_info[:2] != (3, 14):
    sys.exit("Requires Fedora 43 and CPython 3.14")
lib = "/usr/lib64"
site = lib + "/python3.14/site-packages"
binaries = []
records = {}


def dest(path):
    return root / str(path).lstrip("/")


def copy(source, target=None):
    path = Path(source)
    out = dest(target or source)
    out.parent.mkdir(parents=True, exist_ok=True)
    if path.is_dir():
        shutil.copytree(
            path,
            out,
            symlinks=True,
            dirs_exist_ok=True,
            ignore=shutil.ignore_patterns(
                "__pycache__", "*.pyc", "*.a", "*.h", "*.hpp", "site-packages", "docs", "locale"
            ),
        )
    else:
        shutil.copyfile(path, out)
        out.chmod(0o755 if os.access(path, os.X_OK) else 0o644)
    return out


def link(name, target):
    p = dest(name)
    p.parent.mkdir(exist_ok=True, parents=True)
    p.symlink_to(target)


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def dependencies(files, search=""):
    # Resolve only the selected installed executables and verified binary distributions.
    files = list(files)
    for i in range(0, len(files), 80):
        result = subprocess.run(
            ["/usr/bin/ldd", *files[i : i + 80]],
            capture_output=True,
            text=True,
            env=dict(LC_ALL="C", PATH="/usr/bin", LD_LIBRARY_PATH=search),
        )
        for line in result.stdout.splitlines():
            if "not found" in line:
                sys.exit("Missing ELF dependency: " + line)
            match = re.search(r"(/(?:usr/)?lib64/[^\s]+) \(0x", line)
            if match:
                path = match[1].removeprefix("/usr")
                if path.endswith("/ld-linux-x86-64.so.2") and saga:
                    continue
                if not dest("/usr" + path).exists():
                    copy("/usr" + path)


def launcher(name, executable):
    out = dest("/usr/bin/" + name)
    out.write_text(
        "#!/bin/sh\nexec /opt/worker/ld.so --library-path /saga/lib:/usr/lib64 " + executable + ' "$@"\n'
    )
    out.chmod(0o755)


def stage_saga():
    raw = runs / "gis-ext-saga-gis-JWTRotZp/raw"
    profile = json.loads((raw.parent / "runtime.json").read_text())
    for pkg in profile["debs"]:
        archive = raw / Path(pkg["source"]).name
        if digest(archive) != pkg["sha256"]:
            sys.exit("Wrong SAGA package")
        with subprocess.Popen(["ar", "p", archive, "data.tar.xz"], stdout=subprocess.PIPE) as ar:
            subprocess.run(["tar", "-xJf", "-", "-C", temp, "--no-same-owner"], stdin=ar.stdout, check=True)
            if ar.wait():
                sys.exit("ar failed")
    for name, expected in profile["components"].items():
        path = (
            raw.parent / name if name.startswith("licenses/") else next((temp / "usr").rglob(Path(name).name))
        )
        if digest(path) != expected:
            sys.exit("Digest mismatch: " + name)
        copy(path, "/saga/" + name)
    dependencies([dest("/saga/bin/saga_cmd"), dest("/saga/tools/libgrid_filter.so")], str(dest("/saga/lib")))
    copy("/usr/lib64/ld-linux-x86-64.so.2", "/opt/worker/ld.so")
    launcher("python3", "/usr/bin/python3.14")
    launcher("saga_cmd", "/saga/bin/saga_cmd")
    link("/saga/launch", "/usr/bin/saga_cmd")
    records["packages"] = profile["debs"]


for name in (
    "/usr/bin/python3.14",
    "/usr/lib64/python3.14",
    "/usr/share/gdal",
    "/usr/share/proj/proj.db",
    "/usr/share/proj/proj.ini",
    "/usr/share/zoneinfo/UTC",
    "/usr/lib64/libpthread.so.0",
    "/usr/lib64/libdl.so.2",
    "/usr/lib64/librt.so.1",
    "/usr/lib64/libutil.so.1",
    "/usr/lib64/libnss_files.so.2",
    "/etc/flexiblasrc",
    "/etc/flexiblasrc.d",
    "/etc/flexiblas64rc",
    "/etc/flexiblas64rc.d",
):
    copy(name)
for pattern in ("flexiblas*", "libopenblas*.so.0"):
    for item in Path(lib).glob(pattern):
        copy(item)
for name in ("numpy", "osgeo", "numpy-2.3.5.dist-info"):
    copy(Path(site) / name)
if saga:
    stage_saga()
else:
    import runpy

    runpy.run_path(repo / "docker/gis-oci-cpu/stage.py")["stage"](sys.modules[__name__])
dependencies(
    [
        *dest("/usr/lib64/python3.14/lib-dynload").glob("*.so"),
        *dest(site + "/numpy").rglob("*.so"),
        *dest(site + "/osgeo").glob("*.so"),
        dest("/usr/bin/python3.14"),
        *binaries,
    ],
    "" if saga else str(dest("/approved")) + ":" + str(dest("/usr/lib64")),
)
cg = Path("/sys/fs/cgroup") / Path("/proc/self/cgroup").read_text().strip().split("::")[1].lstrip("/")
records["cgroup"] = {
    k: (cg / k).read_text().strip()
    for k in ("memory.max", "memory.peak", "memory.swap.max", "memory.swap.peak", "cpu.max")
}
(temp / "staging.json").write_text(json.dumps(records, indent=2))
print(records["cgroup"], flush=True)
