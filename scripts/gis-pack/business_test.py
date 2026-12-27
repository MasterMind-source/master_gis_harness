"""Reject structural changes and non-portable payloads in v3 business archives."""

import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from business import (COMPILER, PREFIX, ROOT, balanced_members, build_balanced, business_closure,
                      dependency_closure, directory, inspect_package, installed_packages, required_dependencies,
                      tarball_path, validate)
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
    def test_hoisted_mcp_dependency_requires_its_declared_name_and_unique_coordinate(self):
        with tempfile.TemporaryDirectory() as temporary:
            runtime = Path(temporary).resolve()
            connector = runtime / "packages/mcp/mcp-qgis-desktop"
            name = PREFIX + "mcp-client"
            client = runtime / "node_modules" / name
            connector.mkdir(parents=True)
            client.mkdir(parents=True)
            (connector / "package.json").write_bytes(document({
                "name": PREFIX + "mcp-qgis-desktop", "version": "1.0.0", "dependencies": {name: "*"},
            }))
            manifest = client / "package.json"
            manifest.write_bytes(document({"name": PREFIX + "mcp-other", "version": "1.0.0"}))
            with self.assertRaisesRegex(ValueError, "MCP package name mismatch"):
                installed_packages(runtime)
            manifest.write_bytes(document({"name": name, "version": "1.0.0"}))
            self.assertEqual(installed_packages(runtime)[name, "1.0.0"], client)
            shutil.copytree(client, runtime / "packages/mcp/mcp-client")
            with self.assertRaisesRegex(ValueError, "Ambiguous installed package"):
                installed_packages(runtime)

    def test_developer_stage_refuses_missing_empty_or_linked_runner_before_writing(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            archives = root / "archives"
            archives.mkdir()
            (archives / "sha256.json").write_bytes(document({"gis-pack-geoai-dev": digest(b"developer")}))
            (archives / "gis-pack-geoai-dev.dspack").write_bytes(b"developer")
            checkout = root / "checkout"
            runner = checkout / "scripts/gis-authoring/runner.bundle.mjs"
            runner.parent.mkdir(parents=True)
            output = root / "stage"
            command = ["node", "--permission", "--allow-fs-read=*", "--allow-fs-write=*",
                       Path(__file__).with_name("sign.mjs"), "stage", checkout, archives, output, "--include-dev"]
            for kind in ("missing", "empty", "link"):
                with self.subTest(kind=kind):
                    if kind == "empty":
                        runner.touch()
                    elif kind == "link":
                        runner.symlink_to(archives / "sha256.json")
                    result = subprocess.run(command, capture_output=True)
                    self.assertNotEqual(result.returncode, 0)
                    self.assertIn(b"Missing or unsafe runner.bundle.mjs", result.stderr)
                    self.assertFalse(output.exists())
                    runner.unlink(missing_ok=True)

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
                    inventory[name] = {"requires": required_dependencies(metadata)}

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
                selected = set().union(*(members[child] for child in choice["enabledPacks"]))
                runtime = dependency_closure(selected, inventory)
                # Map production imports studio asset readers without activating the QGIS plugin.
                studio = PREFIX + "gis-qgis-studio"
                if PREFIX + "gis-map-production" in selected and studio not in selected:
                    self.assertIn(studio, members["gis-pack-qgis"])
                    self.assertNotIn("gis-qgis-studio", choice["plugins"])
                    self.assertEqual(runtime - selected, {studio})
                else:
                    self.assertEqual(runtime, selected)
                if not grant:
                    self.assertNotIn(PREFIX + "gis-agent-plugin-creation", runtime)
                assert_closed(runtime)
        for profile in json.loads(subprocess.check_output(["node", COMPILER, "--pack-profiles"])):
            with self.subTest(profile=profile["id"]):
                assert_closed(business_closure(profile, inventory))

    def test_complete_offline_archive_set_includes_mcp_and_keeps_alias_payload_empty(self):
        packs = directory()["packs"]
        owners = [name for pack in packs.values() for name in balanced_members(pack)]
        self.assertEqual(len(owners), len(set(owners)))
        manifests = {}
        locations = {}
        for group in ("gis", "mcp", "preset"):
            for path in (ROOT / "packages" / group).glob("*/package.json"):
                metadata = json.loads(path.read_bytes())
                manifests[metadata["name"]] = metadata
                locations[metadata["name"]] = path.parent.relative_to(ROOT)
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
                package = output / "runtime" / locations[name]
                package.mkdir(parents=True)
                (package / "package.json").write_bytes(document(metadata))
                for entry in files:
                    (package / entry).parent.mkdir(parents=True, exist_ok=True)
                    (package / entry).write_bytes(b"fixture\n")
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
            runtime = output / "runtime"
            for relative in ("packages/gis/sandbox-runner/hardware/release-spki.txt", "scripts/gis-pack/business.py", "scripts/gis-pack/probe.py",
                             "packages/gis/bundle-manifest/compile.mjs", "packages/gis/bundle-manifest/packs.mjs",
                             "packages/gis/bundle-manifest/profiles.json", "packages/gis/plugin-catalog/v8-extensions.json",
                             "packages/gis/plugin-catalog/src/catalog.generated.ts"):
                (runtime / relative).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(ROOT / relative, runtime / relative)
            shutil.copytree(COMPILER.parent / "packs", runtime / "packages/gis/bundle-manifest/packs")
            yaml = (ROOT / "node_modules/js-yaml").resolve()
            for package in (yaml, yaml.parent / "argparse", ROOT / "node_modules/zod"):
                shutil.copytree(package, runtime / "node_modules" / package.name)
            for relative in ("apps/cli/lib/bin.js", "packages/gis/launcher-core/lib/cli.js",
                             "packages/gis/launcher-core/lib/bridge.js", "packages/core/agent-loop/lib/index.js",
                             "packages/bundle/gis-core/cordis.patch.yml"):
                (runtime / relative).parent.mkdir(parents=True, exist_ok=True)
                (runtime / relative).write_bytes(b"fixture")
            signer = Path(__file__).with_name("sign.mjs")
            (runtime / "gis-runtime-closure.json").write_bytes(document({"format": "gis-checkout.v1"}))
            connector = runtime / "packages/mcp/mcp-qgis-desktop"
            for parent, package in ((connector, "mcp-client"), (runtime, "mcp-resources")):
                destination = parent / "node_modules" / (PREFIX + package)
                destination.parent.mkdir(parents=True, exist_ok=True)
                (runtime / "packages/mcp" / package).rename(destination)
            subprocess.run(["node", signer, "test-sign", output, "--check-runtime",
                            "--build-python", Path(sys.executable).resolve()], check=True)
            installed = subprocess.check_output(["node", signer, "test-install", output, root / "store"], text=True).strip()
            subprocess.run(["node", "--input-type=module", "-e", """
import assert from 'node:assert/strict'
import { compose, packOptions } from './packages/gis/launcher-core/src/packs.ts'
const release = { directory: process.argv[1] }
const patch = id => compose(release, [id], false, 'dev-test')
const options = packOptions(release, 'dev-test')
assert.ok(options.some(row => row.id === 'gis-pack-vector-data' && row.kind === 'core'))
assert.ok(!options.some(row => row.id === 'gis-pack-foundation'))
assert.ok(options.some(row => row.id === 'gis-pack-geoai-dev' && row.requiresSeparateAuthorization))
assert.deepEqual(options.filter(row => /^gis-pack-(?:cartography|qgis)/u.test(row.id)), [
  { id: 'gis-pack-cartography-pro', kind: 'core', requiresSeparateAuthorization: false },
  { id: 'gis-pack-cartography', kind: 'alias', requiresSeparateAuthorization: false },
  { id: 'gis-pack-qgis', kind: 'extension', requiresSeparateAuthorization: false },
])
assert.deepEqual(patch('gis-pack-cartography'), patch('gis-pack-cartography-pro'))
assert.match(patch('gis-pack-qgis').patch, /qgis-studio[/]lib[/]layout-bridge[.]js/u)
""", installed], cwd=ROOT, check=True)

            def reject_resealed():
                for path in output.glob("gis-release-manifest.v2.json*"):
                    path.unlink()
                subprocess.run(["node", signer, "test-sign", output], check=True)
                rejected = subprocess.run(["node", signer, "test-install", output, root / "store"], capture_output=True)
                self.assertNotEqual(rejected.returncode, 0)
                self.assertIn(b"CHECK_SBOM_AND_COMPILER", rejected.stderr)
                self.assertEqual(list((root / "store").iterdir()), [Path(installed)])

            for module in (runtime / "packages/gis/qgis-studio/lib/index.js",
                           runtime / "node_modules/@deepseek-ai/dsh-mcp-resources/lib/index.js"):
                original = module.read_bytes()
                module.write_bytes(b"mismatched runtime")
                reject_resealed()
                module.write_bytes(original)
            archive = target / "gis-pack-qgis.dspack"
            _, payload = validate(archive)
            meta = json.loads(payload["manifest.json"])
            meta["packages"][0]["sha256"] = "0" * 64
            payload["manifest.json"] = document(meta)
            write_archive(archive, payload)
            index = target / "sha256.json"
            index.write_bytes(document({**json.loads(index.read_bytes()), archive.stem: digest(archive.read_bytes())}))
            reject_resealed()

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
