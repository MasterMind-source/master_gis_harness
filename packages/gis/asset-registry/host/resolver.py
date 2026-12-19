"""Read and validate pinned GIS asset snapshots without consulting live activation."""

from hashlib import sha256
from pathlib import Path, PurePosixPath
import json
import math
import os
import re
import stat


_FILE_LIMIT = 8 * 1024 * 1024
_PACK_LIMIT = 64 * 1024 * 1024
_INDEX_LIMIT = 32 * 1024 * 1024
_SAFE_INTEGER = 2**53 - 1
_KINDS = {"symbol-pack", "rule-pack", "dataset-profile", "recipe", "template"}
_EXTENSIONS = {".json", ".yaml", ".yml", ".svg", ".xml", ".qml", ".sld", ".qpt",
               ".txt", ".md", ".csv", ".png", ".webp"}
_DEVICE = re.compile(r"^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)", re.ASCII | re.I)
_DIGEST = re.compile(r"[a-f0-9]{64}")
_ID = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")
_VERSION = re.compile(r"[a-z0-9][a-z0-9._+-]{0,47}")
_SEGMENT = re.compile(r"[a-z0-9_][a-z0-9_.-]{0,95}", re.ASCII | re.I)


class AssetRegistryError(ValueError):
    """Stable resolver diagnostic with an optional relative filename."""

    def __init__(self, code: str, message: str, path: str | None = None):
        super().__init__(message)
        self.code = code
        self.path = path


def _matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def _portable(pattern, value):
    return _matches(pattern, value) and not value.endswith(".") and not _DEVICE.match(value)


def _encode(value):
    return (json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n").encode("utf-8")


def _hash(data):
    return sha256(data).hexdigest()


def _directory(path):
    if not stat.S_ISDIR(path.lstat().st_mode):
        raise ValueError("Expected a real directory.")


def _read(path, limit):
    initial = path.lstat()
    if not stat.S_ISREG(initial.st_mode) or initial.st_nlink != 1:
        raise ValueError("Expected a regular file without links.")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as handle:
        before = os.fstat(handle.fileno())
        if (initial.st_dev, initial.st_ino) != (before.st_dev, before.st_ino) or before.st_nlink != 1:
            raise ValueError("Asset changed while opening it.")
        if before.st_size > limit:
            raise ValueError("File exceeds its byte limit.")
        data = handle.read(before.st_size + 1)
        after = os.fstat(handle.fileno())
        if (len(data) != before.st_size
                or (before.st_mtime_ns, before.st_ctime_ns) != (after.st_mtime_ns, after.st_ctime_ns)):
            raise ValueError("Asset changed while reading it.")
        return data


def _check_pack(pack):
    if (not isinstance(pack, dict) or tuple(pack) != ("schemaVersion", "packDigest", "packId", "version", "kind", "files")
            or type(pack["schemaVersion"]) is not int or pack["schemaVersion"] != 1
            or not _matches(_DIGEST, pack["packDigest"]) or not _portable(_ID, pack["packId"])
            or not _portable(_VERSION, pack["version"]) or not isinstance(pack["kind"], str) or pack["kind"] not in _KINDS
            or not isinstance(pack["files"], list) or not 1 <= len(pack["files"]) <= 512):
        raise ValueError("Invalid pack index.")
    previous = ""
    prefixes = {}
    total = 0
    for file in pack["files"]:
        if (not isinstance(file, dict) or tuple(file) != ("path", "sha256", "size")
                or not isinstance(file["path"], str) or not _matches(_DIGEST, file["sha256"])
                or type(file["size"]) is not int or not 0 <= file["size"] <= _FILE_LIMIT):
            raise ValueError("Invalid file index entry.")
        path = file["path"]
        parts = path.split("/")
        if (not previous < path or len(path) > 240 or not all(_portable(_SEGMENT, part) for part in parts)
                or PurePosixPath(path).suffix.lower() not in _EXTENSIONS):
            raise ValueError("Invalid file path or order.")
        total += file["size"]
        previous = path
        prefix = ""
        for part in parts:
            prefix = f"{prefix}/{part}" if prefix else part
            existing = prefixes.get(prefix.lower())
            is_file = prefix == path
            if existing is not None and (existing != (prefix, False) or is_file):
                raise ValueError("Asset paths collide.")
            prefixes[prefix.lower()] = (prefix, is_file)
    body = {key: value for key, value in pack.items() if key != "packDigest"}
    if total > _PACK_LIMIT or _hash(_encode(body)) != pack["packDigest"]:
        raise ValueError("Pack digest or payload size differs.")


def _snapshot(root, digest):
    if not _matches(_DIGEST, digest):
        raise AssetRegistryError("INVALID_PACK", "Use a full snapshot SHA-256.")
    snapshots = root / "snapshots"
    directory = snapshots / digest
    try:
        for path in (root, snapshots, directory):
            _directory(path)
    except FileNotFoundError as error:
        raise AssetRegistryError("NOT_FOUND", "Snapshot was not found.") from error
    except (OSError, ValueError) as error:
        raise AssetRegistryError("INTEGRITY_ERROR", "Invalid snapshot directory.") from error
    try:
        _directory(directory / "assets")
        data = _read(directory / "snapshot.json", _INDEX_LIMIT)
        manifest = json.loads(data.decode("utf-8"))
        if (not isinstance(manifest, dict) or tuple(manifest) != ("schemaVersion", "assetSnapshotDigest", "activePacks")
                or type(manifest["schemaVersion"]) is not int or manifest["schemaVersion"] != 1
                or manifest["assetSnapshotDigest"] != digest or not isinstance(manifest["activePacks"], list)
                or len(manifest["activePacks"]) > 128):
            raise ValueError("Invalid snapshot index.")
        packs = manifest["activePacks"]
        previous = ""
        for pack in packs:
            _check_pack(pack)
            if pack["packId"] <= previous:
                raise ValueError("Invalid order or duplicate active pack.")
            previous = pack["packId"]
        if _hash(_encode({"schemaVersion": 1, "activePacks": packs})) != digest or _encode(manifest) != data:
            raise ValueError("Invalid snapshot digest or encoding.")
        return directory / "assets", packs
    except (OSError, ValueError, RecursionError) as error:
        raise AssetRegistryError("INTEGRITY_ERROR", "Registry metadata failed verification.", "snapshot.json") from error


def _index_assets(packs):
    catalog = {"dataset-profile": {}, "recipe": {}}
    for pack in packs:
        assets = catalog.get(pack["kind"])
        if assets is None:
            continue
        for file in pack["files"]:
            path = file["path"]
            if "/" in path or not path.lower().endswith(".json"):
                continue
            asset_id = path[:-5]
            if not path.endswith(".json") or not _portable(_ID, asset_id):
                raise AssetRegistryError("INVALID_SCHEMA", "Use a lowercase asset ID as the JSON filename.", path)
            if asset_id in assets:
                raise AssetRegistryError("INVALID_SCHEMA", "Active packs declare the same asset ID.", path)
            assets[asset_id] = (pack["packId"], file)
    return catalog


def _number(value):
    return type(value) in (int, float) and -math.inf < value < math.inf


def _integer(value):
    return _number(value) and -_SAFE_INTEGER <= value <= _SAFE_INTEGER and int(value) == value


def _string(value):
    return isinstance(value, str) and not re.search(r"[\ud800-\udfff]", value)


def _json(value, depth=0):
    if depth > 32:
        return False
    if isinstance(value, str):
        return _string(value)
    if value is None or type(value) is bool or _number(value):
        return True
    if isinstance(value, list):
        return all(_json(item, depth + 1) for item in value)
    return isinstance(value, dict) and all(_string(key) and _json(item, depth + 1) for key, item in value.items())


def _profile(value):
    def text(key):
        field = value.get(key)
        return _string(field) and bool(field)

    return (isinstance(value, dict) and text("variant") and text("python") and _json(value)
            and isinstance(value.get("limits"), dict) and bool(value["limits"])
            and all(re.fullmatch(r"[A-Za-z][A-Za-z0-9_]*", key) and _integer(item) and item > 0
                    for key, item in value["limits"].items())
            and all(key not in value or text(key) for key in ("gdal", "proj", "geos", "numpy", "algorithm"))
            and ("projDatabaseSha256" not in value or _matches(_DIGEST, value["projDatabaseSha256"])))


def _parameter_value(spec, value):
    kind = spec["type"]
    if kind == "boolean":
        return type(value) is bool
    if kind == "string":
        return _string(value) and spec["minLength"] <= len(value) <= spec["maxLength"]
    return (_number(value) and (kind != "integer" or _integer(value)) and spec["min"] <= value <= spec["max"])


def _parameter(spec):
    if not isinstance(spec, dict) or ("required" in spec and type(spec["required"]) is not bool):
        return False
    keys = {"type"} | ({"default", "required"} & spec.keys())
    kind = spec.get("type")
    if kind in ("number", "integer"):
        check = _integer if kind == "integer" else _number
        valid = spec.keys() == keys | {"min", "max"} and check(spec["min"]) and check(spec["max"]) and spec["min"] <= spec["max"]
    elif kind == "string":
        valid = (spec.keys() == keys | {"minLength", "maxLength"} and _integer(spec["minLength"])
                 and _integer(spec["maxLength"]) and 0 <= spec["minLength"] <= spec["maxLength"])
    else:
        valid = kind == "boolean" and spec.keys() == keys
    return valid and ("default" not in spec or _parameter_value(spec, spec["default"]))


def _recipe(value):
    return (isinstance(value, dict) and value.keys() == {"schemaVersion", "engine", "algorithm", "parameters"}
            and _integer(value["schemaVersion"]) and value["schemaVersion"] == 1 and _portable(_ID, value["engine"])
            and isinstance(value["algorithm"], str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}", value["algorithm"])
            and isinstance(value["parameters"], dict)
            and all(re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,63}", key) and _parameter(spec)
                    for key, spec in value["parameters"].items()))


def _parse_asset(kind, data, path):
    def integer(token):
        # Use the same binary64 rounding as the TypeScript JSON reader.
        if len(token.lstrip("-")) <= 16:
            parsed = int(token)
            if -_SAFE_INTEGER <= parsed <= _SAFE_INTEGER:
                return parsed
        return float(token)

    def reject_constant(_token):
        raise ValueError("Invalid JSON constant.")

    try:
        value = json.loads(data.decode("utf-8-sig"), parse_int=integer, parse_constant=reject_constant)
    except (ValueError, RecursionError) as error:
        raise AssetRegistryError("INVALID_SCHEMA", "Expected a UTF-8 JSON manifest.", path) from error
    if not (_profile(value) if kind == "dataset-profile" else _recipe(value)):
        raise AssetRegistryError("INVALID_SCHEMA", f"Invalid {kind} manifest.", path)
    return value


def validate_recipe_parameters(recipe: dict, values: dict) -> dict:
    """Check a supplied value object and apply defaults from a validated recipe."""
    specs = recipe["parameters"]
    if not isinstance(values, dict) or values.keys() - specs.keys():
        raise AssetRegistryError("INVALID_PARAMETERS", "Supply an object containing only declared recipe parameters.")
    accepted = {}
    for key, spec in specs.items():
        if key not in values and "default" not in spec and not spec.get("required", False):
            continue
        value = values.get(key, spec.get("default"))
        if not _parameter_value(spec, value):
            raise AssetRegistryError("INVALID_PARAMETERS", "Recipe parameter is missing or outside its declared type and bounds.", key)
        accepted[key] = value
    return accepted


class AssetSnapshotResolver:
    """Resolve data from one snapshot digest and an optional trusted builtin manifest."""

    def __init__(self, root: str | Path, asset_snapshot_digest: str, builtins: dict | None = None):
        self._digest = asset_snapshot_digest
        self._directory, packs = _snapshot(Path(os.path.abspath(root)), asset_snapshot_digest)
        self._assets = _index_assets(packs)
        self._builtins = builtins if builtins is not None else {}

    @property
    def asset_snapshot_digest(self) -> str:
        """Return the pinned digest verified when this reader opened."""
        return self._digest

    def resolve_dataset_profile(self, profile_id: str) -> dict:
        """Return the same profile fields and verified SHA-256 as the TypeScript reader."""
        path, source, digest, data = self._read_asset("dataset-profile", profile_id)
        return {"assetSnapshotDigest": self.asset_snapshot_digest, "profileId": profile_id,
                "source": source, "sha256": digest, "profile": _parse_asset("dataset-profile", data, path)}

    def resolve_recipe(self, recipe_id: str) -> dict:
        """Return the same recipe fields and verified SHA-256 as the TypeScript reader."""
        path, source, digest, data = self._read_asset("recipe", recipe_id)
        return {"assetSnapshotDigest": self.asset_snapshot_digest, "recipeId": recipe_id,
                "source": source, "sha256": digest, "recipe": _parse_asset("recipe", data, path)}

    def _read_asset(self, kind, asset_id):
        if not _portable(_ID, asset_id):
            raise AssetRegistryError("INVALID_SCHEMA", "Use a valid asset ID.")
        asset = self._assets[kind].get(asset_id)
        entries = self._builtins.get("profiles" if kind == "dataset-profile" else "recipes", {})
        builtin = entries.get(asset_id) if asset is None else None
        if asset is None and builtin is None:
            raise AssetRegistryError("NOT_FOUND", "Asset is absent from the snapshot and builtin manifest.", asset_id)
        path = f"{asset_id}.json"
        try:
            if asset is not None:
                pack_id, file = asset
                directory = self._directory / pack_id
                _directory(directory)
                data = _read(directory / path, file["size"])
                if len(data) != file["size"]:
                    raise ValueError("Asset size differs from the snapshot index.")
                expected = file["sha256"]
                source = "snapshot"
            else:
                file = Path(builtin["path"])
                expected = builtin["sha256"]
                if not file.is_absolute() or not _matches(_DIGEST, expected):
                    raise ValueError("Invalid builtin manifest entry.")
                data = _read(file, _FILE_LIMIT)
                source = "builtin"
            digest = _hash(data)
            if digest != expected:
                raise ValueError("Asset SHA-256 differs from its manifest.")
            return path, source, digest, data
        except (OSError, ValueError, KeyError, TypeError) as error:
            raise AssetRegistryError("INTEGRITY_ERROR", "Asset bytes failed verification.", path) from error
