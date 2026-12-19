"""Verify frozen registry rule data before evaluating its closed declarative schema."""

from hashlib import sha256
import json
import re

from files import Refusal, require


def verify_pack(pin, inputs, scratch):
    """Open the TS-selected canonical index in the Python resolver and verify selected bytes."""
    from resolver import AssetRegistryError, AssetSnapshotResolver

    try:
        digest = pin["assetSnapshotDigest"]
        require(isinstance(digest, str) and bool(re.fullmatch(r"[a-f0-9]{64}", digest)),
                "ASSET_SNAPSHOT_DRIFT", "Invalid rule snapshot digest")
        root = scratch / "rule-registry"
        snapshot = root / "snapshots" / digest
        (snapshot / "assets").mkdir(parents=True)
        index = (inputs / "rule-snapshot.json").read_bytes()
        (snapshot / "snapshot.json").write_bytes(index)
        resolver = AssetSnapshotResolver(root, digest)
        packs = json.loads(index)["activePacks"]
        pack = next(row for row in packs if row["packId"] == pin["packId"] and row["kind"] == "rule-pack")
        file = next(row for row in pack["files"] if row["path"] == pin["file"] and row["path"].endswith(".json"))
        data = (inputs / "rule-pack.json").read_bytes()
        require(resolver.asset_snapshot_digest == digest and file["sha256"] == pin["sha256"] == sha256(data).hexdigest()
                and 0 < pin["bytes"] == file["size"] == len(data) <= 65536,
                "ASSET_SNAPSHOT_DRIFT", "Rule bytes differ from the pinned snapshot")
    except (AssetRegistryError, OSError, KeyError, StopIteration, TypeError) as error:
        raise Refusal("ASSET_SNAPSHOT_DRIFT", "Could not verify the pinned rule snapshot") from error
    try:
        def constant(_token):
            raise ValueError("Non-JSON number")

        rules = json.loads(data.decode("utf-8"), parse_constant=constant)
        require(valid_pack(rules), "RULESET", "Use the supported declarative rule-pack schema")
        return rules
    except (ValueError, RecursionError) as error:
        raise Refusal("RULESET", "Use the supported declarative rule-pack schema") from error


def valid_pack(pack):
    """Match the host's closed rule grammar, with no expressions or executable fields."""
    def identifier(value):
        return isinstance(value, str) and bool(re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}", value))

    def dimension(value):
        return type(value) in (float, int) and 0 < value <= 10000 and int(value) == value

    def fields(value, required, optional=()):
        return isinstance(value, dict) and required <= value.keys() <= required | set(optional)

    if (not fields(pack, {"schemaVersion", "ruleSetId", "rules"}, {"ruleSetVersion"})
            or type(pack["schemaVersion"]) not in (int, float) or pack["schemaVersion"] != 1
            or not identifier(pack["ruleSetId"]) or not identifier(pack.get("ruleSetVersion", "1"))
            or not isinstance(pack["rules"], list) or not 1 <= len(pack["rules"]) <= 64):
        return False
    ids = set()
    common = {"id", "category", "type"}
    for rule in pack["rules"]:
        if not isinstance(rule, dict) or not identifier(rule.get("id")) or rule["id"] in ids:
            return False
        ids.add(rule["id"])
        category, kind = rule.get("category"), rule.get("type")
        if category == "legal":
            if not fields(rule, common) or kind != "human_review":
                return False
            continue
        if category != "technical" or rule.get("severity", "fail") not in ("fail", "warn"):
            return False
        if kind == "metadata_required":
            if (not fields(rule, common | {"field"}, {"severity"}) or not isinstance(rule["field"], str)
                    or not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,63}", rule["field"])):
                return False
        elif kind == "png_dimensions":
            if (not fields(rule, common | {"expected"}, {"severity"})
                    or not fields(rule["expected"], {"width", "height"})
                    or not all(map(dimension, rule["expected"].values()))):
                return False
        else:
            return False
    return True
