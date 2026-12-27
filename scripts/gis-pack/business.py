#!/usr/bin/env python3
"""Build and verify business-profile DSPack archives from a built GIS checkout."""

import argparse
from functools import cache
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
COMPILER = ROOT / "packages/gis/bundle-manifest/compile.mjs"
SOURCE = json.loads(COMPILER.with_name("profiles.json").read_bytes())
PROFILES = {key for key, row in SOURCE["profiles"].items() if row.get("pack", True)}
PACKS = {"gis-pack-" + profile.removeprefix("gis-") for profile in PROFILES} | {"gis-pack-workbench-all"}
HEX = re.compile(r"[0-9a-f]{64}")
IDENTIFIER = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")


@cache
def directory():
    """Resolve the same reviewed definitions used by the launcher and profile compiler."""
    return json.loads(subprocess.check_output([os.environ.get("GIS_PACK_NODE", "node"),
                                               "--no-global-search-paths", COMPILER, "--packs"], cwd=ROOT))


def dependencies(metadata):
    """Connector payloads also include optional peers for offline use."""
    return set(metadata.get("dependencies", {})) | set(metadata.get("peerDependencies", {}))


def required_dependencies(metadata):
    """Only mandatory peers belong in the required runtime closure."""
    peers = {name for name in metadata.get("peerDependencies", {})
             if not metadata.get("peerDependenciesMeta", {}).get(name, {}).get("optional")}
    return set(metadata.get("dependencies", {})) | peers


def mcp_dependencies(metadata):
    return {dep for dep in dependencies(metadata) if dep.startswith(PREFIX + "mcp-")}


def materialized_mcp_dependency(runtime, manifest, name):
    """Match stageCheckout's nearest dependency lookup without searching above the runtime."""
    if not IDENTIFIER.fullmatch(name.removeprefix(PREFIX)):
        raise ValueError(f"Invalid MCP dependency {name}")
    for parent in manifest.parents:
        candidate = parent / "node_modules" / name / "package.json"
        if candidate.is_file():
            return candidate if candidate.resolve() == candidate else None
        if parent == runtime:
            break
    return None


def workspace_packages(runtime, group="*"):
    """Index workspace manifests and the materialized dependencies of staged MCP connectors."""
    pending = [(path, None) for path in (runtime / "packages").glob(f"{group}/*/package.json")]
    seen = set()
    while pending:
        path, expected = pending.pop()
        if path in seen:
            continue
        seen.add(path)
        metadata = json.loads(path.read_bytes())
        if expected is not None and metadata["name"] != expected:
            raise ValueError(f"MCP package name mismatch for {expected}")
        yield path, metadata
        if expected is not None or path.parent.parent == runtime / "packages/mcp":
            for name in mcp_dependencies(metadata):
                candidate = materialized_mcp_dependency(runtime, path, name)
                if candidate is not None:
                    pending.append((candidate, name))


@cache
def mcp_packages():
    """MCP workspace dependencies ship in the pack that owns the connector."""
    packages = {}
    for _, metadata in workspace_packages(ROOT, "mcp"):
        name = metadata["name"]
        entry = (metadata["version"], mcp_dependencies(metadata))
        if packages.setdefault(name, entry) != entry:
            raise ValueError(f"Conflicting MCP package {name}")
    pending = [PREFIX + connector for pack in directory()["packs"].values()
               for connector in pack.get("mcpConnectors", [])]
    result = {}
    while pending:
        name = pending.pop()
        if name in result:
            continue
        if name not in packages:
            raise ValueError(f"Missing MCP package {name}")
        _, requires = packages[name]
        result[name] = requires
        pending.extend(requires)
    return result


def balanced_members(row):
    extensions = directory()["extensionPackages"]
    plugins = row.get("plugins", []) + row.get("deferred", []) + row.get("supportPackages", [])
    names = {extensions.get(plugin, PREFIX + plugin) for plugin in plugins}
    pending = [PREFIX + connector for connector in row.get("mcpConnectors", [])]
    while pending:
        name = pending.pop()
        if name not in names:
            names.add(name)
            pending.extend(mcp_packages()[name])
    return sorted(names)


def balanced_skills(pack):
    """Return the declared extensions' Skill payload paths for this owner."""
    extensions = directory()["extensionSkills"]
    return {f"skills/{skill}/SKILL.md": skill for plugin in pack.get("plugins", [])
            for skill in extensions.get(plugin, [])}


def check_declaration(manifest, names):
    pack = directory()["packs"].get(manifest["id"])
    if (not pack or manifest.get("composition") != pack or manifest["profiles"]
            or manifest["version"] != directory()["version"]
            or names != set(balanced_members(pack))):
        raise ValueError("Invalid GIS composition or plugin ownership")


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


def read_archive(archive_path):
    """Read and check the archive envelope without resolving composition declarations."""
    with tarfile.open(archive_path, "r:") as archive:
        payload = members(archive)
    raw = payload.pop("manifest.json")
    manifest = json.loads(raw)
    balanced = manifest.get("type") == "gis-composition"
    if raw != document(manifest) or set(manifest) != ({"composition"} if balanced else set()) | {
        "formatVersion", "manifestVersion", "id", "version", "type", "profiles", "packages", "skills", "payload",
    }:
        raise ValueError("Invalid manifest fields or encoding")
    if (manifest["formatVersion"], manifest["manifestVersion"]) != (3, 5) or (not balanced and manifest["id"] not in PACKS):
        raise ValueError("Unsupported DSPack identity or version")
    if not re.fullmatch(r"\d+\.\d+\.\d+", manifest["version"]):
        raise ValueError("Invalid pack version")
    if {name: digest(data) for name, data in payload.items()} != manifest["payload"]:
        raise ValueError("Payload hash mismatch")
    return raw, manifest, payload


def read_package(row, payload, installed):
    """Verify package coordinates and compare shipped runtime files when an inventory is provided."""
    name, version, path, sha = (row[key] for key in ("name", "version", "tarball", "sha256"))
    if (set(row) != {"name", "version", "tarball", "sha256"} or not HEX.fullmatch(sha)
            or path != tarball_path(name, version) or sha != digest(payload[path])):
        raise ValueError(f"Invalid package entry for {name} {path}")
    metadata, files = inspect_package(payload[path])
    if (name, version) != (metadata["name"], metadata["version"]):
        raise ValueError(f"Package coordinate mismatch for {name} {path}")
    if installed is not None:
        package = installed.get((name, version))
        if package is None:
            raise ValueError(f"Missing installed package {name}@{version}")
        for entry, content in files.items():
            if entry.startswith("package/lib/") and not entry.endswith((".tsbuildinfo", ".map", ".d.ts", ".pyc")):
                target = package / entry.removeprefix("package/")
                if not target.is_file() or target.read_bytes() != content:
                    raise ValueError(f"Installed package mismatch for {name} {entry}")
    return metadata, files


def validate(archive_path, installed=None):
    raw, manifest, payload = read_archive(archive_path)
    balanced = manifest["type"] == "gis-composition"
    listed = set()
    names = set()
    pack = directory()["packs"].get(manifest["id"]) if balanced else None
    if balanced and (pack is None or manifest.get("composition") != pack):
        raise ValueError("Invalid GIS composition or plugin ownership")
    for row in manifest["packages"]:
        name, path = row["name"], row["tarball"]
        if name in names or path in listed:
            raise ValueError("Invalid package entry")
        metadata, files = read_package(row, payload, installed)
        if pack is not None:
            if name in mcp_packages():
                if mcp_dependencies(metadata) != mcp_packages()[name]:
                    raise ValueError("MCP package dependency mismatch")
            elif (name.removeprefix(PREFIX) not in pack.get("supportPackages", [])
                  and metadata.get("dshGis", {}).get("id") != name.removeprefix(PREFIX)):
                raise ValueError("Plugin ownership mismatch")
            for plugin in pack.get("plugins", []):
                module = directory()["extensionModules"].get(plugin)
                if module is None or directory()["extensionPackages"][plugin] != name:
                    continue
                secondary = module["specifier"].removeprefix(name)
                declaration = metadata.get("dshGisExtensions", {}).get(plugin) if secondary else metadata.get("dshGis")
                entry = "./lib/" + module["file"].split("/lib/", 1)[-1]
                target = metadata.get("exports", {}).get("." + secondary)
                if isinstance(target, dict):
                    target = target.get("default", target.get("import"))
                if (not isinstance(declaration, dict) or declaration.get("id") != plugin
                        or target != entry or "package/" + entry[2:] not in files):
                    raise ValueError("Missing GIS extension export")
        names.add(name)
        listed.add(path)
    profile_names = set()
    skill_names = set()
    if pack is not None:
        skill_paths = balanced_skills(pack)
        if not skill_paths.keys() <= payload.keys():
            raise ValueError("Missing GIS composition Skill")
        listed.update(skill_paths)
        skill_names.update(skill_paths.values())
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
    if manifest["id"] == "gis-pack-workbench-all" and names.intersection({
            PREFIX + item for item in ("gis-agent-plugin-creation", "gis-geoai-lab", "gis-dev-authoring")}):
        raise ValueError("Developer package in flagship")
    if balanced:
        check_declaration(manifest, names)
    elif manifest["type"] == "profile":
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
                    *(arg for name in sorted(mcp_packages()) for arg in ("--filter", name)),
                    "--recursive", "pack", "--pack-destination", str(target)], cwd=ROOT, check=True,
                   env={**os.environ, "COREPACK_ENABLE_NETWORK": "0", "npm_config_offline": "true"})
    packages = {}
    for group in ("gis", "bundle", "skill", "preset", "guard", "mcp"):
        for path in sorted((ROOT / "packages" / group).glob("*/package.json")):
            metadata = json.loads(path.read_bytes())
            name = metadata["name"]
            if group != "gis" and name not in mcp_packages() and not name.startswith((PREFIX + "gis-", PREFIX + "skill-gis-")):
                continue
            archive_name = tarball_path(name, metadata["version"])
            file = target / ("deepseek-ai-" + Path(archive_name).name)
            release, content = inspect_package(file.read_bytes())
            assets = {}
            for pattern in metadata.get("files", []):
                if pattern.startswith("lib/") and "*" not in pattern and not (path.parent / pattern).is_file():
                    raise ValueError(f"{name} missing built runtime file {pattern}")
                for asset in path.parent.glob(pattern):
                    if asset.is_file():
                        relative = "package/" + asset.relative_to(path.parent).as_posix()
                        if relative not in content or content[relative] != asset.read_bytes():
                            raise ValueError(f"{name} absent or changed shipped asset {relative}")
                        assets[relative] = digest(content[relative])
            packages[name] = {"version": release["version"], "path": file, "tarball": archive_name,
                              "sha256": digest(file.read_bytes()), "license": release.get("license"),
                              "assets": assets,
                              "requires": sorted(required_dependencies(release))}
    return packages


def business_closure(profile, packages):
    return dependency_closure([profile["bundles"][-1], PREFIX + "gis-data-preview"], packages)


def dependency_closure(roots, packages):
    """Include imported libraries without activating their plugins."""
    pending = list(roots)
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
    profiles = json.loads(subprocess.check_output(["node", COMPILER, "--pack-profiles"]))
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
    build_balanced(output / "balanced", packages)


def build_balanced(target, packages):
    """Physical packs own disjoint plugin tarballs. Meta manifests carry references only."""
    target.mkdir()
    for pack_id, pack in directory()["packs"].items():
        names = balanced_members(pack)
        rows = [{"name": name, **{key: packages[name][key] for key in ("tarball", "sha256", "version")}}
                for name in names]
        payload = {packages[name]["tarball"]: packages[name]["path"].read_bytes() for name in names}
        skill_paths = balanced_skills(pack)
        payload.update({path: (ROOT / path).read_bytes() for path in skill_paths})
        manifest = {"formatVersion": 3, "manifestVersion": 5, "type": "gis-composition", "id": pack_id,
                    "version": directory()["version"], "composition": pack, "profiles": [],
                    "skills": sorted(skill_paths.values()),
                    "packages": rows, "payload": {name: digest(data) for name, data in payload.items()}}
        payload["manifest.json"] = document(manifest)
        write_archive(target / (pack_id + ".dspack"), payload)
    (target / "sha256.json").write_bytes(document(balanced_digests(target)))


def balanced_digests(target, installed=None):
    """Check archive identity, complete composition and nested payloads before hashing."""
    sums = {}
    for path in sorted(target.glob("*.dspack")):
        manifest, _ = validate(path, installed)
        if manifest["type"] != "gis-composition" or path.stem != manifest["id"]:
            raise ValueError("Unexpected balanced pack")
        sums[path.stem] = digest(path.read_bytes())
    expected = set(directory()["packs"])
    if set(sums) not in (expected, expected - {"gis-pack-geoai-dev"}):
        raise ValueError("Missing balanced pack")
    return sums


def installed_packages(runtime):
    """Index staged workspace packages by exact package coordinate."""
    installed = {}
    for path, meta in workspace_packages(runtime):
        coordinate = (meta["name"], meta["version"])
        if coordinate in installed:
            raise ValueError(f"Ambiguous installed package {coordinate[0]}@{coordinate[1]}")
        installed[coordinate] = path.parent
    return installed


def check_staged_runtime(stage):
    """Compare archived runtime bytes to the stage after the signer checks its files and pack index.

    This path reads data only. Composition checks that call directory() require an authenticated runtime.
    """
    installed = installed_packages(stage / "runtime")
    for archive in sorted((stage / "balanced").glob("*.dspack")):
        _, manifest, payload = read_archive(archive)
        if manifest["type"] != "gis-composition" or manifest["id"] != archive.stem:
            raise ValueError(f"Unexpected balanced pack {archive.name}")
        for row in manifest["packages"]:
            read_package(row, payload, installed)


def verify_balanced(target, *, runtime=False):
    """Check inner archive structure and hashes. The launcher authenticates the entire runtime first."""
    installed = installed_packages(ROOT) if runtime else None
    sums = balanced_digests(target, installed)
    if document(sums) != (target / "sha256.json").read_bytes():
        raise ValueError("Balanced pack digest mismatch")
    return sums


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
    parser.add_argument("action", choices=("build", "round-trip", "verify-balanced"))
    parser.add_argument("output", type=Path, help="directory under GIS_EXPERIMENTS_DIR/m4 (default: sibling master_gis_experiments/m4)")
    options = parser.parse_args()
    location = options.output.resolve()
    allowed = experiments_dir() / "m4"
    if not location.is_relative_to(allowed):
        parser.error(f"Output must be under {allowed}")
    if options.action == "build":
        build(location)
    elif options.action == "verify-balanced":
        index = location / "balanced" / "sha256.json"
        if not index.is_file():
            parser.error("Missing balanced pack digest index")
        print(json.dumps(verify_balanced(index.parent), sort_keys=True))
    else:
        result = round_trip(location / "packs", location / "relocated")
        (location / "matrix-3.json").write_bytes(document(result))
