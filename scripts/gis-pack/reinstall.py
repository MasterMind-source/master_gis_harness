#!/usr/bin/env python3
"""Reinstall the packed workbench in a fresh rootless, disconnected deployment."""

import argparse
import json
import os
import shutil
import subprocess
import tarfile
from pathlib import Path

from business import PROFILES, ROOT, inspect_package, validate
from probe import document


def file_hash(path):
    import hashlib
    with path.open("rb") as data:
        return hashlib.file_digest(data, "sha256").hexdigest()


def runtime_files():
    python = Path("/usr/bin/python3")
    database = Path(os.environ.get("GIS_PROJ_DATABASE", "/usr/share/proj/proj.db"))
    node = Path(subprocess.check_output(["node", "-p", "process.execPath"], text=True).strip())
    return {**{str(path): file_hash(path) for path in (python, database, Path("/usr/bin/bwrap"))},
            "node": file_hash(node)}


def seal(bundle):
    references = {"platform": os.uname().machine, "release": os.uname().sysname, "platformFiles": runtime_files()}
    (bundle / "platform.json").write_bytes(document(references))
    (bundle / "sha256sums.json").write_bytes(document({
        file.relative_to(bundle).as_posix(): file_hash(file)
        for file in sorted(bundle.rglob("*")) if file.is_file() and file.name != "sha256sums.json"
    }))


def stage_bundle(bundle, host):
    bundle.mkdir()
    shutil.copytree(ROOT / "scripts/gis-doctor", host / "gis-doctor", dirs_exist_ok=True,
                    ignore=shutil.ignore_patterns("*.test.mjs", "README*"))
    shutil.copyfile(bundle.parent / "packs/gis-pack-workbench-all.dspack", bundle / "gis-pack-workbench-all.dspack")
    subprocess.run(["tar", "-C", host, "--exclude=node_modules/.modules.yaml", "--exclude=node_modules/.pnpm",
                    "-czf", bundle / "host.tar.gz", "."], check=True)
    seal(bundle)


def verify(bundle):
    expected = json.loads((bundle / "sha256sums.json").read_bytes())
    observed = {file.relative_to(bundle).as_posix(): file_hash(file)
                for file in sorted(bundle.rglob("*")) if file.is_file() and file.name != "sha256sums.json"}
    if expected != observed:
        raise ValueError("Offline artifacts failed checksum verification")
    if json.loads((bundle / "platform.json").read_bytes())["platformFiles"] != runtime_files():
        raise ValueError("Referenced platform files have changed")


def install(archive, installation, home):
    manifest, payload = validate(archive)
    # The production deploy closure supplies package dependencies. Pack files
    # replace the corresponding distribution packages before Profile discovery.
    for row in manifest["packages"]:
        _, files = inspect_package(payload[row["tarball"]])
        package = installation / "node_modules" / row["name"]
        if package.exists():
            if not package.resolve().is_relative_to(installation):
                raise ValueError("Installation path escapes artifact root")
            if package.is_symlink():
                package.unlink()
            else:
                shutil.rmtree(package)
        for name, data in files.items():
            target = package / name.removeprefix("package/")
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
    for profile in manifest["profiles"]:
        name = profile["id"]
        directory = home / "profiles" / name
        directory.mkdir(parents=True)
        (directory / "package.json").write_bytes(document({
            "name": "dsh-profile-" + name, "private": True, "dependencies": {},
            "dsh": {"profile": {"bundles": profile["bundles"]}},
        }))
        (directory / "pack-admission.json").write_bytes(document(profile))
        for skill in profile["skills"]:
            filename = f"skills/{skill}/SKILL.md"
            target = directory / filename
            target.parent.mkdir(parents=True)
            target.write_bytes(payload[f"overrides/{name}/{filename}"])
    return manifest["profiles"]


def offline(bundle, stage):
    interfaces = [line.split(":", 1)[0].strip() for line in Path("/proc/net/dev").read_text().splitlines()[2:]]
    if interfaces != ["lo"] or os.geteuid() == 0:
        raise ValueError(f"Expected rootless, loopback-only deployment: {interfaces}, uid={os.geteuid()}")
    user_namespace = os.readlink("/proc/self/ns/user")
    if user_namespace == os.environ.get("GIS_VERIFY_PARENT_USER_NS"):
        raise ValueError("Expected a separate user namespace")
    verify(bundle)
    home = stage / "home"
    cache = stage / "npm-cache"
    store = stage / "pnpm-store"
    xdg = stage / "cache"
    for path in (home, cache, store, xdg):
        path.mkdir(mode=0o700)
        if list(path.iterdir()):
            raise ValueError(f"Expected an empty installation directory: {path}")
    env = {**os.environ, "DSH_HOME": str(home), "HOME": str(stage), "XDG_CACHE_HOME": str(xdg),
           "npm_config_cache": str(cache), "npm_config_store_dir": str(store), "npm_config_offline": "true",
           "COREPACK_ENABLE_NETWORK": "0", "DSH_TELEMETRY_DISABLED": "1"}
    host = stage / "dsh"
    host.mkdir()
    with tarfile.open(bundle / "host.tar.gz") as archive:
        archive.extractall(host, filter="data")
    profiles = install(bundle / "gis-pack-workbench-all.dspack", host, home)
    if {profile["id"] for profile in profiles} != PROFILES:
        raise ValueError("Incomplete offline Profiles")
    workspace = stage / "workspace"
    workspace.mkdir(mode=0o700)
    permissions = workspace.stat()
    if permissions.st_uid != os.geteuid() or permissions.st_mode & 0o777 != 0o700:
        raise ValueError("Unexpected rootless workspace ownership or mode")
    native = {}
    for profile in profiles:
        name = profile["id"]
        env.pop("GIS_SKILLS_ROOT", None)
        env["GIS_WORKSPACE_ROOT"] = str(workspace)
        doctor = subprocess.run(["node", host / "gis-doctor/cli.mjs", "--profile", name, "--json"],
                                cwd=workspace, env=env, capture_output=True, check=False)
        (stage / f"doctor-{name}.json").write_bytes(doctor.stdout)
        if doctor.returncode:
            raise RuntimeError(f"gis-doctor failed for {name} (exit {doctor.returncode}): {doctor.stderr.decode()}")
        mounted = subprocess.run(["node", host / "lib/bin.js", "--profile", name, "--dump-config"],
                                 cwd=workspace, env=env, capture_output=True, check=True, text=True)
        if f"preset-{name}" not in mounted.stdout:
            raise ValueError(f"Missing mounted preset: {name}")
        smoke = stage / f"native-{name}.json"
        subprocess.run(["node", Path(__file__).with_name("smoke.mjs"), host, name, workspace, smoke],
                       cwd=workspace, env=env, check=True)
        native[name] = json.loads(smoke.read_bytes())
    if any(cache.iterdir()) or any(store.iterdir()):
        raise ValueError("Reinstallation populated an npm or pnpm cache")
    (stage / "offline-report.json").write_bytes(document({
        "checksum": "PASS", "networkInterfaces": interfaces, "uid": os.geteuid(),
        "userNamespaceIsolated": True, "npmCacheEmpty": True, "pnpmStoreEmpty": True,
        "profiles": [profile["id"] for profile in profiles], "projDatabase": runtime_files(),
        "profileMount": "PASS", "volume": {"mode": "0700", "uid": permissions.st_uid}, "native": native,
    }))


def run(bundle, stage):
    stage.mkdir(mode=0o700)
    # Bind only platform paths, the stage, the artifact and the verifier.
    # A new home prevents the host checkout, cache and existing Profiles from resolving.
    script = Path(__file__).resolve()
    node = Path(subprocess.check_output(["node", "-p", "process.execPath"], text=True).strip()).resolve()
    command = ["/usr/bin/bwrap", "--unshare-net", "--unshare-user", "--unshare-pid", "--die-with-parent",
               "--new-session", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
               "--ro-bind", "/usr", "/usr", "--ro-bind", "/etc", "/etc",
               "--ro-bind", str(node), "/opt/gis/bin/node", "--ro-bind", str(bundle), "/opt/gis/bundle",
               "--ro-bind", str(script.parent), "/opt/gis/verifier", "--bind", str(stage), "/run/gis-verify",
               "--clearenv", "--setenv", "PATH", "/opt/gis/bin:/usr/bin", "--setenv", "LANG", "C.UTF-8",
               "--setenv", "GIS_VERIFY_PARENT_USER_NS", os.readlink("/proc/self/ns/user"),
               "--chdir", "/run/gis-verify"]
    for directory in ("/bin", "/lib", "/lib64", "/sbin"):
        if Path(directory).is_symlink():
            command.extend(("--symlink", os.readlink(directory), directory))
        elif Path(directory).is_dir():
            command.extend(("--ro-bind", directory, directory))
    subprocess.run([*command, "/usr/bin/python3", "-B", "/opt/gis/verifier/reinstall.py",
                    "inside", "/opt/gis/bundle", "/run/gis-verify"], check=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("stage", "seal", "verify", "run", "inside"))
    parser.add_argument("bundle", type=Path)
    parser.add_argument("stage", nargs="?", type=Path)
    args = parser.parse_args()
    bundle = args.bundle.resolve()
    if args.command == "inside":
        offline(bundle, args.stage.resolve())
    elif args.command == "run":
        run(bundle, args.stage.resolve())
    elif args.command == "stage":
        stage_bundle(bundle, args.stage.resolve())
    elif args.command == "seal":
        seal(bundle)
    else:
        verify(bundle)
