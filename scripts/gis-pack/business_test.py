"""Reject structural changes and non-portable payloads in v3 business archives."""

import io
import json
import os
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

from business import (COMPILER, PREFIX, ROOT, balanced_members, build_balanced, business_closure,
                      dependencies, directory, inspect_package, tarball_path, validate)
from probe import digest, document, write_archive


def tarball(name, metadata=None, files=()):
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w:gz") as tar:
        for path, data in {
            "package.json": document(metadata or {"name": name, "version": "1.0.0"}),
            **{path.removeprefix("./"): b"fixture\n" for path in files},
        }.items():
            member = tarfile.TarInfo("package/" + path)
            member.size = len(data)
            tar.addfile(member, io.BytesIO(data))
    return stream.getvalue()


class BusinessArchive(unittest.TestCase):
    def write(self, edit=None):
        profile = "gis-core"
        diagnostic = "skill-gis-environment-diagnosis"
        packages = []
        payload = {f"overrides/{profile}/skills/{diagnostic}/SKILL.md": b"Diagnostic content\n"}
        for package in ("gis-core", "gis-data-preview"):
            name = PREFIX + package
            archive = "packages/dsh-" + package + "-1.0.0.tgz"
            data = payload[archive] = tarball(name)
            packages.append({"name": name, "version": "1.0.0", "tarball": archive, "sha256": digest(data)})
        manifest = {
            "formatVersion": 3, "manifestVersion": 5, "type": "profile", "version": "1.0.0", "id": "gis-pack-core",
            "profiles": [{"id": profile, "bundles": [PREFIX + p for p in ("base", "web-app", "gis-data-preview", profile)],
                          "skills": [diagnostic], "modelSkills": []}],
            "packages": packages, "skills": [diagnostic],
            "payload": {name: digest(data) for name, data in payload.items()},
        }
        if edit:
            edit(manifest, payload)
        payload["manifest.json"] = document(manifest)
        fixture = tempfile.TemporaryDirectory()
        self.addCleanup(fixture.cleanup)
        archive = Path(fixture.name) / "fixture.dspack"
        write_archive(archive, payload)
        return archive

    def test_round_trip(self):
        manifest, payload = validate(self.write())
        self.assertEqual(manifest["profiles"][0]["id"], "gis-core")
        self.assertEqual(json.loads(payload["manifest.json"]), manifest)

    def test_changed_payload_refused(self):
        def modify(manifest, payload):
            path = next(name for name in payload if name.endswith("SKILL.md"))
            payload[path] = b"modified"
        with self.assertRaisesRegex(ValueError, "Payload hash mismatch"):
            validate(self.write(modify))

    def test_diagnostic_admitted_to_model_refused(self):
        def modify(manifest, payload):
            profile = manifest["profiles"][0]
            profile["modelSkills"] = list(profile["skills"])
        with self.assertRaisesRegex(ValueError, "Invalid Profile Skill admissions"):
            validate(self.write(modify))

    def test_traversal_refused(self):
        def modify(manifest, payload):
            payload["../outside"] = b"not portable"
        with self.assertRaisesRegex(ValueError, "Unsafe archive entry"):
            validate(self.write(modify))

    def test_nonportable_nested_package_refused(self):
        stream = io.BytesIO()
        with tarfile.open(fileobj=stream, mode="w:gz") as archive:
            entry = tarfile.TarInfo("package/escape")
            entry.type = tarfile.SYMTYPE
            entry.linkname = "../outside"
            archive.addfile(entry)
        with self.assertRaisesRegex(ValueError, "Unsafe archive entry"):
            inspect_package(stream.getvalue())

class BalancedArchive(unittest.TestCase):
    def test_every_selection_includes_its_gis_and_connector_dependencies(self):
        packs = directory()["packs"]
        members = {id: set(balanced_members(pack)) for id, pack in packs.items()}
        owned = set().union(*members.values())
        asset_registry = PREFIX + "gis-asset-registry"
        self.assertEqual([id for id in members if asset_registry in members[id]], ["gis-pack-foundation"])
        inventory = {}
        for group in ("gis", "bundle", "mcp", "preset", "skill", "guard"):
            for path in (ROOT / "packages" / group).glob("*/package.json"):
                metadata = json.loads(path.read_bytes())
                name = metadata["name"]
                if name in owned or name.startswith((PREFIX + "gis-", PREFIX + "skill-gis-")):
                    inventory[name] = {"requires": dependencies(metadata)}

        def assert_closed(names):
            self.assertIn(asset_registry, names)
            for name in sorted(names):
                for dependency in inventory[name]["requires"]:
                    if dependency in owned or dependency.startswith(PREFIX + "gis-"):
                        self.assertIn(dependency, names, f"{name} requires {dependency}")

        for id, pack in packs.items():
            with self.subTest(pack=id):
                grant = ["--authorize-geoai-dev"] if pack.get("requiresSeparateAuthorization") else []
                choice = json.loads(subprocess.check_output(["node", COMPILER, "--compose", id, *grant]))
                assert_closed(set().union(*(members[child] for child in choice["enabledPacks"])))
        for profile in json.loads(subprocess.check_output(["node", COMPILER, "--pack-profiles"])):
            with self.subTest(profile=profile["id"]):
                assert_closed(business_closure(profile, inventory))

    def test_complete_offline_archive_set_includes_mcp_and_keeps_alias_payload_empty(self):
        packs = directory()["packs"]
        owners = [name for pack in packs.values() for name in balanced_members(pack)]
        self.assertEqual(len(owners), len(set(owners)))
        manifests = {}
        for group in ("gis", "mcp", "preset"):
            for path in (ROOT / "packages" / group).glob("*/package.json"):
                metadata = json.loads(path.read_bytes())
                manifests[metadata["name"]] = metadata
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            output = root / "m4/release"
            output.mkdir(parents=True)
            target = output / "balanced"
            inventory = {}
            for name in owners:
                metadata = manifests[name]
                version = metadata["version"]
                path = root / (name.removeprefix(PREFIX) + ".tgz")
                files = [metadata[key] for key in ("main", "types") if key in metadata]
                patch = metadata.get("dsh", {}).get("bundle", {}).get("patch")
                if patch:
                    files.append(patch)
                files.extend(
                    "./lib/" + module["file"].split("/lib/", 1)[-1]
                    for plugin, module in directory()["extensionModules"].items()
                    if directory()["extensionPackages"][plugin] == name
                )
                raw = tarball(name, metadata, files)
                path.write_bytes(raw)
                inventory[name] = {"path": path, "version": version, "sha256": digest(raw), "tarball": tarball_path(name, version)}
            build_balanced(target, inventory)
            qgis = validate(target / "gis-pack-qgis.dspack")[0]
            self.assertEqual({row["name"].removeprefix(PREFIX) for row in qgis["packages"]},
                             {"gis-qgis-studio", "gis-ext-qgis-processing", "mcp-qgis-desktop",
                              "mcp-client", "mcp-resources"})
            alias = validate(target / "gis-pack-cartography.dspack")[0]
            self.assertEqual(alias["composition"]["packs"], ["gis-pack-cartography-pro"])
            self.assertEqual(alias["packages"], [])
            self.assertEqual(alias["skills"], [])
            dev, dev_payload = validate(target / "gis-pack-geoai-dev.dspack")
            self.assertEqual(dev["skills"], [
                "skill-geoai-change-detection", "skill-geoai-hardware-evaluation", "skill-geoai-object-detection",
                "skill-geoai-semantic-segmentation", "skill-geoai-spatial-machine-learning",
            ])
            for skill in dev["skills"]:
                skill_path = f"skills/{skill}/SKILL.md"
                self.assertEqual(dev_payload[skill_path], (ROOT / skill_path).read_bytes())
            missing = f"skills/{dev['skills'].pop()}/SKILL.md"
            del dev_payload[missing], dev["payload"][missing]
            dev_payload["manifest.json"] = document(dev)
            incomplete = root / "incomplete.dspack"
            write_archive(incomplete, dev_payload)
            with self.assertRaisesRegex(ValueError, "Missing GIS composition Skill"):
                validate(incomplete)
            command = [sys.executable, "-B", str(Path(__file__).with_name("business.py")), "verify-balanced", str(output)]
            verified = subprocess.check_output(command, env={**os.environ, "GIS_EXPERIMENTS_DIR": str(root)})
            self.assertEqual(json.loads(verified).keys(), packs.keys())
            signer = Path(__file__).with_name("sign.mjs")
            subprocess.run(["node", signer, "test-sign", target], check=True)
            subprocess.run(["node", signer, "verify", target, target / "sha256.json.test.pub"], check=True, capture_output=True)
            subprocess.run(["node", "--input-type=module", "-e", """
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { compose } from './packages/gis/launcher-core/src/packs.ts'
const directory = process.argv[1]
const release = { directory, checkout: process.cwd(), publicKey: join(directory, 'sha256.json.test.pub') }
assert.deepEqual(compose(release, ['gis-pack-cartography'], false), compose(release, ['gis-pack-cartography-pro'], false))
assert.match(compose(release, ['gis-pack-qgis'], false).patch, /qgis-studio[/]lib[/]layout-bridge[.]js/u)
""", target], cwd=ROOT, check=True, capture_output=True)

    def test_flagship_cannot_grant_code_execution_even_with_recomputed_payload(self):
        definition = directory()["packs"]["gis-pack-workbench-all"]
        manifest = {
            "formatVersion": 3, "manifestVersion": 5, "type": "gis-composition", "version": directory()["version"],
            "id": definition["id"], "composition": definition, "profiles": [], "packages": [], "skills": [], "payload": {},
        }
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "flagship.dspack"
            write_archive(path, {"manifest.json": document(manifest)})
            self.assertEqual(validate(path)[0], manifest)
            for grant in ({"freeCodeExecution": True}, {"packs": [*definition["packs"], "gis-pack-geoai-dev"]}):
                manifest["composition"] = {**definition, **grant}
                write_archive(path, {"manifest.json": document(manifest)})
                with self.assertRaisesRegex(ValueError, "Invalid GIS composition"):
                    validate(path)

    def test_signature_rejects_changed_index_and_tampered_archive(self):
        script = Path(__file__).with_name("sign.mjs")
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            index = root / "sha256.json"
            archive = root / "example.dspack"
            archive.write_bytes(b"example")
            index.write_bytes(document({"example": digest(archive.read_bytes())}))
            subprocess.run(["node", script, "test-sign", root], check=True)
            command = ["node", script, "verify", root, root / "sha256.json.test.pub"]
            subprocess.run(command, check=True, capture_output=True)
            archive.write_bytes(b"modified")
            self.assertIn(b"digest mismatch", subprocess.run(command, capture_output=True).stderr)
            index.write_bytes(document({"example": digest(archive.read_bytes())}))
            self.assertIn(b"Invalid pack signature", subprocess.run(command, capture_output=True).stderr)
