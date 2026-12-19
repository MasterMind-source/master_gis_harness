"""Verify the selected dataset profile before running adapter code."""

from hashlib import sha256
from importlib.util import module_from_spec, spec_from_file_location
import json
import math
from pathlib import Path
import re


BUILTIN_DIGEST = "5d6f311571ab02afa980879d6bf87486c766f9efb89838089f3fce9f3e7878c0"
ASSET_ID = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")
DIGEST = re.compile(r"[a-f0-9]{64}")


class ProfileRefusal(ValueError):
    """Profile rejection reported to the host through the worker's error reply."""


def unique_fields(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate profile property")
        result[key] = value
    return result


def decode(path):
    return json.loads(path.read_text(encoding="utf-8-sig"), object_pairs_hook=unique_fields)


def scalar_matches(value, expected):
    if type(expected) in (int, float):
        return type(value) in (int, float) and value == expected
    return type(value) is type(expected) and value == expected


def valid(schema, value):
    # The host supplies the deployment-owned Zod schema as JSON Schema.
    if "const" in schema:
        return scalar_matches(value, schema["const"])
    if "enum" in schema:
        return any(scalar_matches(value, choice) for choice in schema["enum"])
    if "anyOf" in schema:
        return any(valid(choice, value) for choice in schema["anyOf"])
    kind = schema.get("type")
    if kind == "object":
        properties = schema["properties"]
        return (isinstance(value, dict) and value.keys() <= properties.keys()
                and set(schema.get("required", [])) <= value.keys()
                and all(valid(properties[key], entry) for key, entry in value.items()))
    if kind == "array":
        return (isinstance(value, list) and schema.get("minItems", 0) <= len(value) <= schema.get("maxItems", math.inf)
                and all(valid(schema["items"], entry) for entry in value))
    if kind == "string":
        return (isinstance(value, str) and schema.get("minLength", 0) <= len(value) <= schema.get("maxLength", math.inf)
                and ("pattern" not in schema or re.fullmatch(schema["pattern"], value) is not None))
    if kind == "boolean":
        return type(value) is bool
    if kind in ("number", "integer"):
        return (type(value) in (int, float) and math.isfinite(value)
                and (kind != "integer" or int(value) == value)
                and schema.get("minimum", -math.inf) <= value <= schema.get("maximum", math.inf)
                and schema.get("exclusiveMinimum", -math.inf) < value < schema.get("exclusiveMaximum", math.inf))
    return False


def select_profile(staged=Path("/input")):
    """Return validated settings from the exact digest and bytes staged by the host."""
    try:
        ticket = decode(staged / "profile-ticket.json")
        snapshot, profile_sha, asset = (ticket[key] for key in ("assetSnapshotDigest", "profileSha256", "profileId"))
        if (ticket["builtinDigest"] != BUILTIN_DIGEST or not DIGEST.fullmatch(snapshot)
                or not DIGEST.fullmatch(profile_sha) or not ASSET_ID.fullmatch(asset)):
            raise ValueError("Invalid profile ticket")
        if "profilePack" not in ticket:
            if asset != "builtin" or snapshot != BUILTIN_DIGEST or profile_sha != BUILTIN_DIGEST:
                raise ValueError("Invalid builtin identity")
            path = staged / "builtin-profile.json"
        else:
            pack = ticket["profilePack"]
            if not ASSET_ID.fullmatch(pack):
                raise ValueError("Invalid profile pack ID")
            spec = spec_from_file_location("asset_snapshot_resolver", staged / "resolver.py")
            module = module_from_spec(spec)
            spec.loader.exec_module(module)
            root = staged / "profile-registry"
            selected = module.AssetSnapshotResolver(root, snapshot).resolve_dataset_profile(asset)
            if (selected["source"] != "snapshot" or selected["assetSnapshotDigest"] != snapshot
                    or selected["sha256"] != profile_sha):
                raise ValueError("Profile resolution differs from host selection")
            path = root / "snapshots" / snapshot / "assets" / pack / (asset + ".json")
        data = path.read_bytes()
        if sha256(data).hexdigest() != profile_sha:
            raise ValueError("Profile bytes changed")
        profile = json.loads(data.decode("utf-8-sig"), object_pairs_hook=unique_fields)
    except (OSError, ValueError, TypeError, KeyError, ImportError, RecursionError) as error:
        raise ProfileRefusal("ASSET_SNAPSHOT_DRIFT") from error
    if not valid(ticket["schema"], profile):
        raise ProfileRefusal("INVALID_PROFILE")
    return profile["settings"]


if __name__ == "__main__":
    try:
        select_profile()
    except ProfileRefusal as error:
        print(json.dumps(dict(status="error", code=str(error))))
    else:
        print('{"status":"ok"}')
