#!/usr/bin/env python3
"""Build, relocate, verify and re-export the offline GIS core probe archive."""

import argparse
import hashlib
import io
import json
import os
import shutil
import subprocess
import tarfile
from pathlib import Path, PurePosixPath
from tempfile import mkdtemp


def digest(data):
    return hashlib.sha256(data).hexdigest()


def document(value):
    return (json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n").encode()


def write_archive(path, payload):
    with tarfile.open(path, "w", format=tarfile.USTAR_FORMAT) as archive:
        for name, data in sorted(payload.items()):
            entry = tarfile.TarInfo(name)
            entry.size = len(data)
            entry.mode = 0o644
            archive.addfile(entry, io.BytesIO(data))


def validate(archive_path):
    payload = {}
    with tarfile.open(archive_path, "r:") as archive:
        for entry in archive:
            path = PurePosixPath(entry.name)
            if (not entry.isfile() or path.is_absolute() or ".." in path.parts
                    or path.as_posix() != entry.name or "\\" in entry.name or entry.name in payload):
                raise ValueError(f"Unsafe member: {entry.name}")
            payload[entry.name] = archive.extractfile(entry).read()
    raw = payload["manifest.json"]
    manifest = json.loads(raw)
    if (manifest["formatVersion"], manifest["manifestVersion"], manifest["id"]) != (3, 5, "gis-pack-core"):
        raise ValueError("Archive version or identity mismatch")
    hashes = {path: digest(data) for path, data in payload.items() if path != "manifest.json"}
    if raw != document(manifest) or hashes != manifest["payload"]:
        raise ValueError("Manifest or payload mismatch")
    for package in manifest["packages"]:
        data = payload[package["tarball"]]
        if digest(data) != package["sha256"]:
            raise ValueError("Tarball digest mismatch")
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as tarball:
            metadata = json.load(tarball.extractfile("package/package.json"))
        if (package["name"], package["version"]) != (metadata["name"], metadata["version"]):
            raise ValueError("Package coordinate mismatch")
    return payload


def experiments_dir():
    """Resolve the external experiments root from GIS_EXPERIMENTS_DIR or the checkout location."""
    default = Path(__file__).resolve().parents[3] / "master_gis_experiments"
    return Path(os.environ.get("GIS_EXPERIMENTS_DIR") or default).expanduser().resolve()


def run(out):
    repo = Path(__file__).resolve().parents[2]
    out = out.resolve()
    experiments = experiments_dir()
    if not out.is_relative_to(experiments):
        raise ValueError(f"Output must be under {experiments}")
    out.mkdir(parents=True, exist_ok=True)
    stage = Path(mkdtemp(prefix="round-trip-", dir=out))
    tarballs = stage / "tarballs"
    tarballs.mkdir()
    bundle = repo / "packages/bundle/gis-core"
    descriptor = json.loads((bundle / "bundle.json").read_bytes())
    payload = {"overrides/bundle.json": document(descriptor)}
    profiles = [bundle, *(repo / "packages/gis" / ("spatial-join" if name == "gis-vector-spatial-join" else name.removeprefix("gis-")) for name in descriptor["includes_plugins"])]
    packages = []
    for directory in profiles:
        metadata = json.loads((directory / "package.json").read_bytes())
        filename = metadata["name"].split("/")[-1] + "-" + metadata["version"] + ".tgz"
        target = tarballs / filename
        subprocess.run(["pnpm", "pack", "--out", str(target)], cwd=directory, check=True,
                       env={**os.environ, "npm_config_ignore_scripts": "true"})
        data = target.read_bytes()
        path = "packages/" + filename
        payload[path] = data
        packages.append({"name": metadata["name"], "version": metadata["version"], "tarball": path, "sha256": digest(data)})
    skills = []
    for skill in descriptor["includes_skills"]:
        directory = repo / "skills" / skill
        if not (directory / "SKILL.md").is_file():
            continue
        skills.append(skill)
        for file in sorted(directory.rglob("*")):
            if file.is_file() and not file.is_symlink():
                payload["overrides/" + file.relative_to(repo).as_posix()] = file.read_bytes()
    if not skills:
        raise ValueError("No core MVP skills found")
    manifest = {
        "formatVersion": 3, "manifestVersion": 5, "id": "gis-pack-core", "version": descriptor["version"],
        "packages": packages, "skills": skills, "payload": {path: digest(data) for path, data in payload.items()},
    }
    payload["manifest.json"] = document(manifest)
    original = stage / "gis-pack-core.dspack"
    write_archive(original, payload)
    elsewhere = Path(mkdtemp(prefix="relocated-", dir=out))
    relocated = elsewhere / original.name
    shutil.copyfile(original, relocated)
    imported = validate(relocated)
    unpacked = elsewhere / "unpacked"
    for name, data in imported.items():
        target = unpacked / name
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    reexport = elsewhere / "reexport.dspack"
    write_archive(reexport, {name: (unpacked / name).read_bytes() for name in imported})
    if validate(reexport) != imported or digest(reexport.read_bytes()) != digest(original.read_bytes()):
        raise ValueError("Relocated round-trip changed archive bytes")
    host_tools = {tool: shutil.which(tool) or "HOST_TOOL_ABSENT" for tool in ("hdsl", "packforge")}
    report = {
        "protocolSelfCheck": "PASS", "externalInterop": "PENDING_HOST_TOOL"
        if "HOST_TOOL_ABSENT" in host_tools.values() else "PENDING_EXTERNAL_INTEROP",
        "hostTools": host_tools, "candidateRevision": subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip(),
        "archive": str(original), "relocated": str(relocated), "reexport": str(reexport),
        "sha256": digest(original.read_bytes()), "manifestSha256": digest(imported["manifest.json"]),
        "packages": packages, "skills": skills,
    }
    (out / "verification.json").write_bytes(document(report))
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="directory under GIS_EXPERIMENTS_DIR (default: sibling master_gis_experiments)")
    run(parser.parse_args().output)
