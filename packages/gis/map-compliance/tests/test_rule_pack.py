"""Check packed and legacy compliance reports with the source worker."""

from hashlib import sha256
import json
from pathlib import Path
import struct
import sys
from tempfile import TemporaryDirectory
import unittest
import zlib

GIS = Path(__file__).resolve().parents[2]
sys.path[:0] = [str(GIS / "map-compliance/src"), str(GIS / "asset-registry/host")]
from backend import execute, TOOL
from files import Refusal
from rule_pack import valid_pack, verify_pack


def encode(value):
    return (json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n").encode()


def png():
    def chunk(name, data):
        return struct.pack(">I", len(data)) + name + data + struct.pack(">I", zlib.crc32(name + data))

    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 2, 1, 8, 0, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(b"\x00\x00\xff")) + chunk(b"IEND", b""))


class RulePackTests(unittest.TestCase):
    def setUp(self):
        folder = TemporaryDirectory(prefix="gis-compliance-test-")
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.workspace = self.root / "workspace"
        self.workspace.mkdir()
        self.scratch = self.root / "scratch"
        self.scratch.mkdir()
        self.inputs = self.root / "inputs"
        self.inputs.mkdir()
        (self.workspace / "map.png").write_bytes(png())
        (self.workspace / "metadata.json").write_bytes(encode({"schemaVersion": 1, "title": "Site map"}))
        self.args = {"map": "map.png", "metadata": "metadata.json"}
        self.job = {"tool": TOOL, "args": self.args, "root": str(self.workspace), "trustedRoots": [str(self.root)],
                    "limits": {"maxFileBytes": 65536, "maxOutputBytes": 65536},
                    "context": {"sessionId": "session", "callId": "call"}}

    def install(self, width=2):
        rules = {"schemaVersion": 1, "ruleSetId": "survey", "rules": [
            {"id": "size", "category": "technical", "type": "png_dimensions", "expected": {"width": width, "height": 1}},
            {"id": "author", "category": "technical", "type": "metadata_required", "field": "author", "severity": "warn"},
            {"id": "legal", "category": "legal", "type": "human_review"},
        ]}
        data = encode(rules)
        file = dict(path="map.json", sha256=sha256(data).hexdigest(), size=len(data))
        pack = dict(schemaVersion=1, packId="survey", version="1", kind="rule-pack", files=[file])
        packed = dict(schemaVersion=1, packDigest=sha256(encode(pack)).hexdigest(), **{k: v for k, v in pack.items() if k != "schemaVersion"})
        body = dict(schemaVersion=1, activePacks=[packed])
        digest = sha256(encode(body)).hexdigest()
        manifest = dict(schemaVersion=1, assetSnapshotDigest=digest, activePacks=[packed])
        (self.inputs / "rule-snapshot.json").write_bytes(encode(manifest))
        (self.inputs / "rule-pack.json").write_bytes(data)
        self.args.update(rulePack={"packId": "survey", "file": "map.json"}, assetSnapshotDigest=digest)
        self.job["rulePin"] = dict(**self.args["rulePack"], assetSnapshotDigest=digest,
                                   sha256=file["sha256"], bytes=file["size"])
        return rules

    def check_result(self, expected, author="WARN"):
        result = execute(self.job, self.scratch, self.inputs)
        summary = result["summary"]
        self.assertEqual([rule["result"] for rule in summary["checks"]], [expected, author, "UNKNOWN"])
        self.assertEqual(summary["legalStatus"], "UNKNOWN")
        self.assertTrue(summary["reviewRequired"])
        self.assertEqual(self.args["assetSnapshotDigest"], result["assetSnapshotDigest"])
        report = (self.workspace / "compliance-report.json").read_bytes()
        self.assertEqual(sha256(report).hexdigest(), result["report"]["sha256"])
        self.assertEqual(json.loads(report)["summary"]["legalStatus"], "UNKNOWN")

    def test_legal_unknown_on_technical_pass(self):
        self.install()
        (self.workspace / "metadata.json").write_bytes(encode({"schemaVersion": 1, "author": "Survey team"}))
        self.check_result("PASS", author="PASS")

    def test_legal_unknown_on_technical_failure(self):
        self.install(width=3)
        self.check_result("FAIL")

    def test_worker_rejects_hash_and_snapshot_drift(self):
        self.install()
        pin = self.job["rulePin"]
        for changed in ({"assetSnapshotDigest": "f" * 64}, {"sha256": "f" * 64}):
            scratch = self.scratch / next(iter(changed))
            scratch.mkdir()
            with self.assertRaises(Refusal) as failure:
                verify_pack({**pin, **changed}, self.inputs, scratch)
            self.assertEqual(failure.exception.code, "ASSET_SNAPSHOT_DRIFT")
        self.assertFalse((self.workspace / "compliance-report.json").exists())

    def test_legacy_local_rules_still_publish_with_unknown_legal_status(self):
        self.args["rules"] = "rules.json"
        rules = dict(schemaVersion=1, ruleSetId="legacy", rules=[dict(id="title", category="technical",
                     type="metadata_required", field="title")])
        (self.workspace / "rules.json").write_bytes(encode(rules))
        result = execute(self.job, self.scratch, self.inputs)
        self.assertEqual(result["summary"]["overall"], "PASS")
        self.assertEqual(result["summary"]["legalStatus"], "UNKNOWN")

    def test_pack_rejects_executable_fields_and_legal_claims(self):
        rules = self.install()
        self.assertTrue(valid_pack(rules))
        for extra in (dict(expression="1"), dict(result="PASS")):
            self.assertFalse(valid_pack({**rules, "rules": [{**rules["rules"][-1], **extra}]}))


if __name__ == "__main__":
    unittest.main()
