#!/usr/bin/env python3
"""Build and verify business-profile DSPack archives from a built GIS checkout."""

import argparse
import io
import json
import os
import re
import shutil
import subprocess
import tarfile
from pathlib import Path, PurePosixPath

from probe import digest, document, experiments_dir, write_archive


ROOT = Path(__file__).resolve().parents[2]
PREFIX = "@deepseek-ai/dsh-"
PROFILES = {"gis-core", "gis-terrain-hydro", "gis-remote-sensing", "gis-3d-survey"}
PACKS = {"gis-pack-" + profile.removeprefix("gis-") for profile in PROFILES} | {"gis-pack-workbench-all"}
HEX = re.compile(r"[0-9a-f]{64}")
IDENTIFIER = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")


def safe(name):
    path = PurePosixPath(name)
    return (bool(path.parts) and not path.is_absolute() and ".." not in path.parts
            and path.as_posix() == name and "\\" not in name)


def members(archive):
    payload = {}
    for entry in archive:
        if not safe(entry.name) or entry.name in payload or not entry.isfile():
            raise ValueError(f"Unsafe archive entry: {entry.name}")
        payload[entry.name] = archive.extractfile(entry).read()
    return payload


def inspect_package(raw):
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as archive:
        payload = members(archive)
    if any(not name.startswith("package/") for name in payload):
        raise ValueError("Package tarball contains an unexpected prefix")
    metadata = json.loads(payload["package/package.json"])
    for entry in (metadata.get("main"), metadata.get("types"), metadata.get("dsh", {}).get("bundle", {}).get("patch")):
        if entry and "package/" + entry.removeprefix("./") not in payload:
            raise ValueError(f"{metadata['name']} missing {entry}")
    return metadata, payload


def validate(archive_path):
    with tarfile.open(archive_path, "r:") as archive:
        payload = members(archive)
    raw = payload.pop("manifest.json")
    manifest = json.loads(raw)
    if raw != document(manifest) or set(manifest) != {
        "formatVersion", "manifestVersion", "id", "version", "type", "profiles", "packages", "skills", "payload",
    }:
        raise ValueError("Invalid manifest fields or encoding")
    if (manifest["formatVersion"], manifest["manifestVersion"], manifest["id"] in PACKS) != (3, 5, True):
        raise ValueError("Unsupported DSPack identity or version")
    if not re.fullmatch(r"\d+\.\d+\.\d+", manifest["version"]):
        raise ValueError("Invalid pack version")
    if {name: digest(data) for name, data in payload.items()} != manifest["payload"]:
        raise ValueError("Payload hash mismatch")
    listed = set()
    names = set()
    for row in manifest["packages"]:
        name, version, path, sha = (row[key] for key in ("name", "version", "tarball", "sha256"))
        if (set(row) != {"name", "version", "tarball", "sha256"} or name in names or path in listed
                or not HEX.fullmatch(sha) or path != tarball_path(name, version) or sha != digest(payload[path])):
            raise ValueError("Invalid package entry")
        metadata, _ = inspect_package(payload[path])
        if (name, version) != (metadata["name"], metadata["version"]):
            raise ValueError("Package coordinate mismatch")
        names.add(name)
        listed.add(path)
    profile_names = set()
    skill_names = set()
    for profile in manifest["profiles"]:
        if set(profile) != {"id", "bundles", "skills", "modelSkills"}:
            raise ValueError("Invalid profile entry")
        name = profile["id"]
        skills = profile["skills"]
        model_skills = profile["modelSkills"]
        if (name not in PROFILES or name in profile_names or profile["bundles"] !=
                [PREFIX + item for item in ("base", "web-app", "gis-data-preview", name)]
                or not {PREFIX + name, PREFIX + "gis-data-preview"} <= names):
            raise ValueError("Invalid Profile identity or composition")
        if (not isinstance(skills, list) or not isinstance(model_skills, list)
                or len(skills) != len(set(skills)) or len(model_skills) != len(set(model_skills))
                or len(model_skills) > 10 or not set(model_skills) <= set(skills)
                or "skill-gis-environment-diagnosis" not in set(skills) - set(model_skills)):
            raise ValueError("Invalid Profile Skill admissions")
        profile_names.add(name)
        for skill in skills:
            if not IDENTIFIER.fullmatch(skill):
                raise ValueError("Invalid Skill identity")
            path = f"overrides/{name}/skills/{skill}/SKILL.md"
            if path not in payload:
                raise ValueError("Missing Profile Skill override")
            listed.add(path)
            skill_names.add(skill)
    if manifest["skills"] != sorted(skill_names) or listed != set(payload):
        raise ValueError("Unclaimed DSPack payload")
    if manifest["type"] == "profile":
        if {"gis-" + manifest["id"].removeprefix("gis-pack-")} != profile_names:
            raise ValueError("Profile pack identity mismatch")
    elif (manifest["type"], manifest["id"], profile_names) != ("dshhome", "gis-pack-workbench-all", PROFILES):
        raise ValueError("Invalid multi-Profile pack")
    payload["manifest.json"] = raw
    return manifest, payload


def tarball_path(name, version):
    filename = name.split("/")[-1] + "-" + version + ".tgz"
    if not (name.startswith("@deepseek-ai/") and IDENTIFIER.fullmatch(name.split("/")[-1])
            and re.fullmatch(r"[0-9A-Za-z][0-9A-Za-z.+-]*", version)):
        raise ValueError("Invalid GIS package coordinate")
    return "packages/" + filename


def pack_packages(output):
    target = output / "tarballs"
    target.mkdir()
    subprocess.run(["pnpm", "--config.ignore-scripts=true", "--filter", "./packages/gis/**",
                    "--filter", "@deepseek-ai/dsh-gis-*", "--filter", "@deepseek-ai/dsh-skill-gis-bundled",
                    "--recursive", "pack", "--pack-destination", str(target)], cwd=ROOT, check=True,
                   env={**os.environ, "COREPACK_ENABLE_NETWORK": "0"})
    packages = {}
    for group in ("gis", "bundle", "skill", "preset", "guard"):
        for path in sorted((ROOT / "packages" / group).glob("*/package.json")):
            metadata = json.loads(path.read_bytes())
            name = metadata["name"]
            if group != "gis" and not name.startswith((PREFIX + "gis-", PREFIX + "skill-gis-")):
                continue
            archive_name = tarball_path(name, metadata["version"])
            file = target / ("deepseek-ai-" + Path(archive_name).name)
            release, content = inspect_package(file.read_bytes())
            assets = {}
            for pattern in metadata.get("files", []):
                for asset in path.parent.glob(pattern):
                    if asset.is_file():
                        relative = "package/" + asset.relative_to(path.parent).as_posix()
                        if relative not in content or content[relative] != asset.read_bytes():
                            raise ValueError(f"{name} absent or changed shipped asset {relative}")
                        assets[relative] = digest(content[relative])
            packages[name] = {"version": release["version"], "path": file, "tarball": archive_name,
                              "sha256": digest(file.read_bytes()), "license": release.get("license"),
                              "assets": assets,
                              "requires": sorted(set(release.get("dependencies", {})) | set(release.get("peerDependencies", {})))}
    return packages


def business_closure(profile, packages):
    bundle = profile["bundles"][-1]
    pending = [bundle, PREFIX + "gis-data-preview"]
    selected = set()
    while pending:
        name = pending.pop()
        if name in selected:
            continue
        selected.add(name)
        pending.extend(dep for dep in packages[name]["requires"] if dep in packages)
    return selected


def build(output):
    packs = output / "packs"
    packs.mkdir()
    profiles = json.loads(subprocess.check_output(["node", ROOT / "packages/gis/bundle-manifest/compile.mjs", "--pack-profiles"]))
    packages = pack_packages(output)
    (output / "package-inventory.json").write_bytes(document({
        name: {**row, "path": str(row["path"])} for name, row in packages.items()
    }))
    for selected in [[profile] for profile in profiles] + [profiles]:
        multiple = len(selected) > 1
        pack_id = "gis-pack-workbench-all" if multiple else "gis-pack-" + selected[0]["id"].removeprefix("gis-")
        names = sorted(set().union(*(business_closure(profile, packages) for profile in selected)))
        rows = [{"name": name, **{key: packages[name][key] for key in ("tarball", "sha256", "version")}} for name in names]
        payload = {packages[name]["tarball"]: packages[name]["path"].read_bytes() for name in names}
        for profile in selected:
            for name in profile["skills"]:
                payload[f"overrides/{profile['id']}/skills/{name}/SKILL.md"] = (ROOT / "skills" / name / "SKILL.md").read_bytes()
        version = json.loads((ROOT / "packages/bundle" / selected[0]["id"] / "bundle.json").read_bytes())["version"]
        manifest = {"formatVersion": 3, "manifestVersion": 5, "id": pack_id, "version": version,
                    "type": "dshhome" if multiple else "profile", "profiles": selected, "packages": rows,
                    "skills": sorted({skill for profile in selected for skill in profile["skills"]}),
                    "payload": {name: digest(data) for name, data in payload.items()}}
        payload["manifest.json"] = document(manifest)
        archive = packs / (pack_id + ".dspack")
        write_archive(archive, payload)
        validate(archive)


def round_trip(packs, target):
    target.mkdir()
    results = {}
    for archive in sorted(packs.glob("*.dspack")):
        relocated = target / archive.name
        shutil.copyfile(archive, relocated)
        manifest, payload = validate(relocated)
        exported = target / (archive.stem + "-export.dspack")
        write_archive(exported, payload)
        if validate(exported)[0] != manifest or digest(exported.read_bytes()) != digest(archive.read_bytes()):
            raise ValueError("Relocation round-trip changed archive")
        results[manifest["id"]] = {"bytes": archive.stat().st_size, "sha256": digest(archive.read_bytes()),
                                   "profiles": [profile["id"] for profile in manifest["profiles"]]}
    if set(results) != PACKS:
        raise ValueError("Incomplete pack set")
    tools = {name: shutil.which(name) or "HOST_TOOL_ABSENT" for name in ("hdsl", "packforge")}
    return {"protocol": "PASS", "externalInterop": "PENDING_HOST_TOOL" if "HOST_TOOL_ABSENT" in tools.values()
            else "PENDING_EXTERNAL_INTEROP", "hostTools": tools, "packs": results,
            "launch": "dsh --profile <gis-profile>"}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("build", "round-trip"))
    parser.add_argument("output", type=Path, help="directory under GIS_EXPERIMENTS_DIR/m4 (default: sibling master_gis_experiments/m4)")
    options = parser.parse_args()
    location = options.output.resolve()
    allowed = experiments_dir() / "m4"
    if not location.is_relative_to(allowed):
        parser.error(f"Output must be under {allowed}")
    if options.action == "build":
        build(location)
    else:
        result = round_trip(location / "packs", location / "relocated")
        (location / "matrix-3.json").write_bytes(document(result))
