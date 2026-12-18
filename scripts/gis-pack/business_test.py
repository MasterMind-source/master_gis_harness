"""Reject structural changes and non-portable payloads in v3 business archives."""

import io
import json
import tarfile
import tempfile
import unittest
from pathlib import Path

from business import PREFIX, inspect_package, validate
from probe import digest, document, write_archive


def tarball(name):
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w:gz") as tar:
        data = document({"name": name, "version": "1.0.0"})
        member = tarfile.TarInfo("package/package.json")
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
    def test_flagship_cannot_grant_code_execution_even_with_recomputed_payload(self):
        from business import directory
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
        import subprocess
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
