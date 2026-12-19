"""Verify the selected profile against the host pin before loading adapter data."""

from hashlib import sha256
from importlib.util import module_from_spec, spec_from_file_location
import json
import math
from pathlib import Path
import re
import sys


ASSET_ID = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")
DIGEST = re.compile(r"[a-f0-9]{64}")


class ProfileRefusal(ValueError):
    """Stable rejection reported to the host before the adapter runs."""


def unique_fields(pairs):
    result = {}
    for key, value in pairs:
        if key == "__proto__" or key in result:
            raise ValueError("Duplicate or reserved property")
        result[key] = value
    return result


def scalar_matches(value, expected):
    if type(expected) in (int, float):
        return type(value) in (int, float) and value == expected
    return type(value) is type(expected) and value == expected


def valid(schema, value):
    # Validate the subset of JSON Schema emitted by the package-owned profile spec.
    if "const" in schema:
        return scalar_matches(value, schema["const"])
    if "enum" in schema:
        return any(scalar_matches(value, option) for option in schema["enum"])
    kind = schema.get("type")
    if kind == "object":
        if not isinstance(value, dict) or not set(schema.get("required", [])) <= value.keys():
            return False
        fields = schema.get("properties", {})
        fallback = schema.get("additionalProperties", False)
        names = schema.get("propertyNames")
        patterns = schema.get("patternProperties", {})
        for key, entry in value.items():
            if names and not valid(names, key):
                return False
            spec = fields.get(key, next((rule for pattern, rule in patterns.items()
                                         if re.fullmatch(pattern, key)), fallback))
            if not isinstance(spec, dict) or not valid(spec, entry):
                return False
        return True
    if kind == "array":
        if not isinstance(value, list) or not schema.get("minItems", 0) <= len(value) <= schema.get("maxItems", math.inf):
            return False
        if "prefixItems" in schema:
            return len(value) == len(schema["prefixItems"]) and all(
                valid(rule, item) for rule, item in zip(schema["prefixItems"], value, strict=True)
            )
        return all(valid(schema["items"], item) for item in value)
    if kind == "string":
        return (isinstance(value, str) and schema.get("minLength", 0) <= len(value) <= schema.get("maxLength", math.inf)
                and ("pattern" not in schema or re.fullmatch(schema["pattern"], value) is not None))
    if kind in ("number", "integer"):
        return (type(value) in (int, float) and math.isfinite(value)
                and (kind != "integer" or int(value) == value)
                and schema.get("minimum", -math.inf) <= value <= schema.get("maximum", math.inf)
                and schema.get("exclusiveMinimum", -math.inf) < value < schema.get("exclusiveMaximum", math.inf))
    return False


def select_profile(request=sys.stdin, staged=Path("/input"), builtin_path=Path("/app/backend-profile.json")):
    """Return only the exact profile bytes accepted by the shared Python resolver."""
    try:
        ticket = json.load(request, object_pairs_hook=unique_fields)
        snapshot = ticket["assetSnapshotDigest"]
        digest = ticket["profileSha256"]
        profile_id = ticket["profileId"]
        pack = ticket["profilePack"]
        if (ticket.keys() != {"assetSnapshotDigest", "profileSha256", "profileId", "profilePack", "builtin",
                              "resolverSha256", "schema"}
                or not DIGEST.fullmatch(snapshot) or not DIGEST.fullmatch(digest)
                or not ASSET_ID.fullmatch(profile_id) or not ASSET_ID.fullmatch(pack)
                or type(ticket["builtin"]) is not bool):
            raise ValueError("Invalid profile ticket")
        if ticket["builtin"] and (profile_id != "builtin" or pack != "builtin"
                                  or sha256(builtin_path.read_bytes()).hexdigest() != digest):
            raise ValueError("Builtin profile differs from host pin")

        resolver = staged / "asset_snapshot_resolver.py"
        if sha256(resolver.read_bytes()).hexdigest() != ticket["resolverSha256"]:
            raise ValueError("Packaged resolver bytes changed")
        spec = spec_from_file_location("asset_snapshot_resolver", resolver)
        module = module_from_spec(spec)
        spec.loader.exec_module(module)
        root = staged / "profile-registry"
        selected = module.AssetSnapshotResolver(root, snapshot).resolve_dataset_profile(profile_id)
        path = root / "snapshots" / snapshot / "assets" / pack / (profile_id + ".json")
        data = path.read_bytes()
        if (selected["source"] != "snapshot" or selected["assetSnapshotDigest"] != snapshot
                or selected["sha256"] != digest or sha256(data).hexdigest() != digest):
            raise ValueError("Snapshot or profile bytes differ from host pin")
        profile = json.loads(data.decode("utf-8-sig"), object_pairs_hook=unique_fields)
    except (OSError, ValueError, KeyError, TypeError, ImportError, RecursionError) as error:
        raise ProfileRefusal("ASSET_SNAPSHOT_DRIFT") from error
    if not valid(ticket["schema"], profile):
        raise ProfileRefusal("INVALID_PROFILE")
    return selected["profile"]
