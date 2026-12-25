"""Stage offline GPU wheels with GIS_GPU_PYTHON_ROOT and repo-local GIS_GPU_SPATIAL."""
import argparse
from email.parser import Parser
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import platform
import re
import shutil
import subprocess
import sys
import zipfile

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here))
from wheel_lock import read_lock


def spatial_sources(repo):
    """Validate the approved pyproj and Shapely trees before writing the build context."""
    value = os.environ.get("GIS_GPU_SPATIAL")
    if not value:
        sys.exit("Set GIS_GPU_SPATIAL to an approved dependency directory inside the repository")
    candidate = Path(value).absolute()
    if repo not in Path(os.path.abspath(candidate)).parents:
        sys.exit("GIS_GPU_SPATIAL must point inside the repository")
    try:
        spatial = candidate.resolve(strict=True)
    except (OSError, RuntimeError, ValueError) as error:
        sys.exit(f"Invalid GIS_GPU_SPATIAL directory: {error}")
    if repo not in spatial.parents or not spatial.is_dir():
        sys.exit("GIS_GPU_SPATIAL must resolve to a directory inside the repository")

    sources = {}
    for module, pin in (("pyproj", "pyproj-3.7.1"), ("shapely", "shapely-2.1.1")):
        metadata = spatial / (pin + ".dist-info")
        directories = (metadata, spatial / module, spatial / (module + ".libs"))
        for directory in directories:
            if directory.is_symlink() or not directory.is_dir():
                sys.exit(f"GIS_GPU_SPATIAL requires a real directory at {directory.name}")
            for item in directory.rglob("*"):
                if item.is_symlink() or not (item.is_file() or item.is_dir()):
                    sys.exit(f"GIS_GPU_SPATIAL entries must be regular files or directories: {item.relative_to(spatial)}")
        if not (metadata / "RECORD").is_file():
            sys.exit(f"GIS_GPU_SPATIAL is missing {metadata.name}/RECORD")
        sources[pin] = directories
    return sources

ARCHES = {"amd64": ("x86_64", 62), "arm64": ("aarch64", 183)}
PYTHON_ABI = "cp312"
PROBE = """
import json, platform, sys, sysconfig
print(json.dumps(dict(
    implementation=sys.implementation.name, version=list(sys.version_info[:2]),
    machine=platform.machine(), soabi=sysconfig.get_config_var("SOABI"),
    extensionSuffix=sysconfig.get_config_var("EXT_SUFFIX"), prefix=sys.prefix,
    platform=sysconfig.get_platform())))
"""
IGNORE = shutil.ignore_patterns("__pycache__", "*.pyc", "*.a", "site-packages")


def setuptools_ignore(directory, names):
    ignored = IGNORE(directory, names)
    if Path(directory).name == "setuptools":
        # These launchers are shipped in the universal wheel for Windows script generation.
        ignored.update(name for name in names if re.fullmatch(r"(?:cli|gui)(?:-32|-64|-arm64)?\.exe", name))
    return ignored


def wheel_tags(content, machine, source, *, pure=False):
    """Require a wheel tag supported by the Linux GNU CPython 3.12 target."""
    fields = Parser().parsestr(content)
    for value in fields.get_all("Tag", []):
        tag = re.fullmatch(r"([\w.]+)-([\w.]+)-([\w.]+)", value)
        if not tag:
            raise SystemExit(f"Invalid wheel Tag in {source}: {value}")
        pythons, abis, systems = (part.split(".") for part in tag.groups())
        for system in systems:
            native = system == f"linux_{machine}" or re.fullmatch(
                rf"manylinux(?:1|2010|2014|_[0-9]+_[0-9]+)_{machine}", system)
            if system != "any" and (pure or not native):
                continue
            for python in pythons:
                older = re.fullmatch(r"cp3([0-9]+)", python)
                if (("none" in abis and python in ("py3", "py312", PYTHON_ABI))
                        or (native and python == PYTHON_ABI and PYTHON_ABI in abis)
                        or (native and older and 2 <= int(older[1]) <= 12 and "abi3" in abis)):
                    return
    raise SystemExit(f"Wheel architecture or CPython ABI mismatch in {source}: {fields.get_all('Tag', [])}")


def check_libpython(name, path):
    library = re.fullmatch(r"libpython(.*?)\.so(?:\..*)?", name)
    if library and library[1] not in ("3", "3.12"):
        raise SystemExit(f"CPython ABI mismatch in shared library {name}: {path}")


def native_file(path, machine, elf_machine, *, check_dependencies=False):
    """Reject incompatible ELF machine, data model and named Python ABIs."""
    with path.open("rb") as stream:
        header = stream.read(20)
    elf = header.startswith(b"\x7fELF")
    name = path.name
    shared = re.search(r"\.so(?:\.|$)", name)
    if elf:
        if header[4:7] != bytes((2, 1, 1)) or header[18:20] != elf_machine.to_bytes(2, "little"):
            raise SystemExit(f"ELF architecture mismatch for {machine}: {path}")
    elif shared or path.suffix.lower() in (".pyd", ".dll", ".dylib", ".exe"):
        raise SystemExit(f"Expected a Linux ELF binary: {path}")
    check_libpython(name, path)
    if shared and (".cpython-" in name or ".pypy" in name) and not name.endswith(f".cpython-312-{machine}-linux-gnu.so"):
        raise SystemExit(f"CPython ABI mismatch in extension: {path}")
    if elf and check_dependencies and not path.is_symlink():
        try:
            dynamic = subprocess.check_output(["readelf", "-dW", "--", str(path)], text=True,
                                              stderr=subprocess.PIPE, timeout=10,
                                              env=dict(LC_ALL="C", PATH="/usr/bin:/bin"))
        except (OSError, subprocess.SubprocessError) as error:
            raise SystemExit(f"Cannot inspect ELF dependencies in {path}: {error}") from error
        for name in re.findall(r"\(NEEDED\).+Shared library: \[([^\]]+)\]", dynamic):
            check_libpython(PurePosixPath(name).name, path)
    return elf


def verify_tree(root, machine, elf_machine, *, ignore=None, check_dependencies=False):
    """Check staged files and refuse links outside the self-contained runtime or wheel."""
    for current, dirs, files in os.walk(root):
        parent = Path(current)
        if ignore:
            ignored = ignore(current, dirs + files)
            dirs[:] = [name for name in dirs if name not in ignored]
            files = [name for name in files if name not in ignored]
        for name in dirs + files:
            path = parent / name
            if path.is_symlink():
                try:
                    resolved = path.resolve(strict=True)
                except (OSError, RuntimeError) as error:
                    raise SystemExit(f"Invalid staging symlink {path}: {error}") from error
                if root not in resolved.parents or os.path.isabs(path.readlink()):
                    raise SystemExit(f"Staging symlink must stay inside its copied tree: {path}")
            if not path.is_dir():
                if not path.is_file():
                    raise SystemExit(f"Expected a regular staging file: {path}")
                native_file(path, machine, elf_machine, check_dependencies=check_dependencies)


def python_runtime(machine, elf_machine):
    """Resolve and probe the exact interpreter that the GPU images will launch."""
    value = os.environ.get("GIS_GPU_PYTHON_ROOT")
    if not value or not os.path.isabs(value) or os.path.normpath(value) != value or value == "/":
        raise SystemExit("Set GIS_GPU_PYTHON_ROOT to an absolute, normalized standalone CPython 3.12 installation")
    try:
        root = Path(value).resolve(strict=True)
        executable = root / "bin/python3.12"
        if root not in executable.resolve(strict=True).parents or not os.access(executable, os.X_OK):
            raise ValueError("bin/python3.12 must be executable and inside the Python root")
        if not native_file(executable, machine, elf_machine):
            raise ValueError("bin/python3.12 must be a Linux ELF executable")
        if not (root / "lib/python3.12").is_dir():
            raise ValueError("missing lib/python3.12")
        verify_tree(root, machine, elf_machine, ignore=IGNORE)
        result = subprocess.check_output(
            [str(executable), "-ISB", "-c", PROBE], text=True, timeout=10,
            stderr=subprocess.PIPE, env=dict(LC_ALL="C", PATH="/usr/bin:/bin", LD_LIBRARY_PATH=str(root / "lib")),
        )
        observed = json.loads(result)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        raise SystemExit(f"Invalid GIS_GPU_PYTHON_ROOT: {error}") from error
    expected = dict(implementation="cpython", version=[3, 12], machine=machine, prefix=str(root),
                    soabi=f"cpython-312-{machine}-linux-gnu",
                    extensionSuffix=f".cpython-312-{machine}-linux-gnu.so", platform=f"linux-{machine}")
    if observed != expected:
        raise SystemExit(f"GPU Python architecture or CPython ABI mismatch: expected {expected}, got {observed}")
    return root, observed


def uv_wheel(cache, pin, expected, machine):
    """Select a compatible uv wheel with the locked RECORD when a digest is present."""
    for wheel in sorted(cache.glob("*/" + pin + ".dist-info")):
        try:
            wheel_tags((wheel / "WHEEL").read_text(), machine, pin)
        except SystemExit:
            continue
        digest = hashlib.sha256((wheel / "RECORD").read_bytes()).hexdigest()
        if expected is None or digest == expected:
            return wheel, digest
    raise SystemExit(f"No uv wheel matches the architecture, CPython ABI and RECORD pin for {pin}")


def extract_pure_wheel(file, data, site, machine, elf_machine):
    with zipfile.ZipFile(io.BytesIO(data)) as wheel:
        metadata = [name for name in wheel.namelist() if name.endswith(".dist-info/WHEEL")]
        if len(metadata) != 1:
            raise SystemExit(f"Expected one WHEEL metadata file in {file}")
        wheel_tags(wheel.read(metadata[0]).decode("utf-8"), machine, file, pure=True)
        seen = set()
        for entry in wheel.infolist():
            relative = PurePosixPath(entry.filename)
            target = (site / relative).resolve()
            if (".." in relative.parts or site not in target.parents or target.suffix == ".pth" or target in seen
                    or (not entry.is_dir() and target.exists())):
                raise SystemExit("Unsafe or duplicate wheel path in " + file)
            seen.add(target)
            if not entry.is_dir():
                with wheel.open(entry) as stream:
                    if stream.read(4) == b"\x7fELF":
                        raise SystemExit(f"Unexpected native binary in pure wheel {file}: {entry.filename}")
        wheel.extractall(site)
        for target in seen:
            if target.is_file() and native_file(target, machine, elf_machine):
                raise SystemExit(f"Unexpected native binary in pure wheel {file}: {target.name}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("temp", type=Path)
    parser.add_argument("mode", nargs="?", choices=["evaluate"])
    parser.add_argument("--target-arch", choices=ARCHES)
    args = parser.parse_args()
    arch = args.target_arch or next((arch for arch, (machine, _) in ARCHES.items() if machine == platform.machine()), None)
    if arch is None:
        parser.error("Unknown host architecture; specify --target-arch")
    machine, elf_machine = ARCHES[arch]
    repo = here.parents[1]
    spatial = spatial_sources(repo)
    python, abi = python_runtime(machine, elf_machine)
    records, extras = read_lock()
    directory = Path(os.environ.get("GIS_GPU_WHEELHOUSE", Path.home() / ".cache/gis-oci-gpu/v7"))
    evaluation = args.mode == "evaluate"
    if evaluation:
        extras = {}
        packages = {"onnxruntime", "numpy", "pillow", "packaging", "certifi"}
        records = {pin: digest for pin, digest in records.items() if pin.split("-")[0] in packages}
    archives = {}
    for file, sha in extras.items():
        archives[file] = (directory / file).read_bytes()
        if hashlib.sha256(archives[file]).hexdigest() != sha:
            raise SystemExit("Wheel digest mismatch: " + file)
    temp = args.temp.resolve()
    opt = temp / "context/opt"
    site = opt / "python/lib/python3.12/site-packages"
    cache = Path(os.environ.get("UV_CACHE_DIR", Path.home() / ".cache/uv")) / "archive-v0"
    shutil.copytree(python, opt / "python", symlinks=True, ignore=IGNORE)
    site.mkdir()
    pins = {}
    for pin, expected in records.items():
        wheel, pins[pin] = uv_wheel(cache, pin, expected, machine)
        if expected and any((site / item.name).exists() for item in wheel.parent.iterdir()):
            raise SystemExit("Duplicate uv package path: " + pin)
        ignore = setuptools_ignore if pin.startswith("setuptools-") else IGNORE
        verify_tree(wheel.parent, machine, elf_machine, ignore=ignore)
        shutil.copytree(wheel.parent, site, symlinks=True, dirs_exist_ok=True, ignore=ignore)
    for name, sources in spatial.items():
        wheel_tags((sources[0] / "WHEEL").read_text(), machine, name)
        for source in sources:
            shutil.copytree(source, site / source.name, ignore=IGNORE)
        pins[name] = hashlib.sha256((site / (name + ".dist-info/RECORD")).read_bytes()).hexdigest()
    for file, data in archives.items():
        extract_pure_wheel(file, data, site, machine, elf_machine)
    shutil.copytree(repo / "packages/gis/geoai-lab/python/gis_geoai_kit", site / "gis_geoai_kit", symlinks=True, ignore=IGNORE)
    verify_tree(opt / "python", machine, elf_machine, check_dependencies=True)
    report = dict(targetArch=arch, pythonAbi=abi, wheelRecordSha256=pins)
    if evaluation:
        shutil.copyfile(here / "evaluate_yolo.py", opt / "evaluate_yolo.py")
        report["evaluatorSha256"] = hashlib.sha256((opt / "evaluate_yolo.py").read_bytes()).hexdigest()
    else:
        worker = temp / "context/yolo_detect.py"
        shutil.copyfile(here / worker.name, worker)
        shutil.copyfile(here / "approved.py", opt / "approved.py")
        report.update(trainerSha256=hashlib.sha256((opt / "approved.py").read_bytes()).hexdigest(),
                      yoloSha256=hashlib.sha256(worker.read_bytes()).hexdigest(), extraWheels=extras)
    (temp / "staging.json").write_text(json.dumps(report))


if __name__ == "__main__":
    main()
