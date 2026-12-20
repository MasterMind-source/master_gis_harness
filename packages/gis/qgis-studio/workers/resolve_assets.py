"""Read XML from the committed registry chain and recheck the exact bytes before Qt sees them."""

import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
from xml.etree import ElementTree as ET

HOST = Path(sys.argv[2])
sys.path.insert(0, str(HOST))
from resolver import AssetRegistryError, _directory, _encode, _read, _snapshot

DIGEST = re.compile(r"[a-f0-9]{64}")
PART = r"[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,95}"
SELECTOR = re.compile(rf"(?:(?P<pack>[a-z0-9][a-z0-9_-]{{0,63}}):)?(?P<path>{PART}(?:/{PART})*)")
REVISION_FIELDS = ("generation", "assetSnapshotDigest", "previousSnapshotDigest", "previousRevisionDigest")
DOCUMENT_LIMIT = 1024 * 1024
BATCH_LIMIT = 8 * DOCUMENT_LIMIT


def revision(path, digest=None):
    data = _read(path, 1024)
    digest_observed = hashlib.sha256(data).hexdigest()
    value = json.loads(data)
    if (not isinstance(value, dict) or tuple(value) != REVISION_FIELDS or _encode(value) != data
            or digest is not None and digest_observed != digest):
        raise ValueError("Invalid activation record")
    generation, snapshot, previous, predecessor = value.values()
    if (type(generation) is not int or not 0 <= generation < 2**53
            or not isinstance(snapshot, str) or not DIGEST.fullmatch(snapshot)
            or (generation == 0 and (previous is not None or predecessor is not None))
            or (generation > 0 and not all(isinstance(key, str) and DIGEST.fullmatch(key)
                                          for key in (previous, predecessor)))):
        raise ValueError("Invalid activation predecessor")
    return value, digest_observed


def committed(root):
    _directory(root)
    if root.resolve(strict=True) != root:
        raise ValueError("Registry path contains a link")
    history = root / "history"
    _directory(history)
    first, digest = revision(root / "active.json")
    expected_generation = first["generation"]
    expected_snapshot = first["assetSnapshotDigest"]
    while digest is not None:
        record, _ = revision(history / (digest + ".json"), digest)
        if record["generation"] != expected_generation or record["assetSnapshotDigest"] != expected_snapshot:
            raise ValueError("Discontinuous activation history")
        yield expected_snapshot
        expected_generation -= 1
        expected_snapshot = record["previousSnapshotDigest"]
        digest = record["previousRevisionDigest"]


def candidates(packs, request):
    selection = SELECTOR.fullmatch(request["id"])
    if not selection:
        raise ValueError("Invalid asset ID")
    pack_id, path = selection.groups()
    extension = "." + request["format"]
    version = request.get("version")
    for pack in packs:
        if ((pack_id and pack["packId"] != pack_id) or (version and pack["version"] != version)
                or pack["kind"] not in ({"symbol-pack", "template"} if request["format"] == "qml" else {"template"})):
            continue
        for file in pack["files"]:
            relative = Path(file["path"])
            if relative.suffix.lower() == extension and (str(relative.with_suffix("")) == path
                    or (not pack_id and "/" not in path and relative.stem == path)):
                yield pack, file


def checked_xml(data, fmt):
    # This is the registry's installed checker and the input is data on stdin.
    text = data.decode("utf-8", errors="strict")
    subprocess.run([sys.executable, "-IB", str(HOST / "sanitize_xml.py"), "." + fmt],
                   input=data, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=10)
    root = ET.fromstring(text)
    if root.tag != ("qgis" if fmt == "qml" else "Layout"):
        raise ValueError("Incorrect XML document type")
    # QGIS uses paths and expressions in format-specific attributes beyond XML links.
    for element in root.iter():
        if element.tag.lower() in {"attributeactions", "expressionfields", "pythoncode", "composereffect"}:
            raise ValueError("Unsupported active QGIS content")
        if (element.tag == "layer" and "class" in element.attrib
                and element.get("class") not in {"SimpleMarker", "SimpleLine", "SimpleFill"}):
            raise ValueError("Unsupported symbol resource")
        if (element.tag == "Option" and element.get("name") == "active"
                and element.get("value", "").lower() in {"true", "1"}):
            raise ValueError("Active data-defined property")
        for value in (*element.attrib.values(), element.text or ""):
            compact = re.sub(r"\s+", "", value)
            if re.search(r"(?:https?|ftp|file|smb|qrc|data):|\[%", compact, re.I) or compact.startswith(("//", "\\\\")):
                raise ValueError("External resource or embedded expression")
    return text


def resolve(root, requests):
    pending = dict(enumerate(requests))
    if not 1 <= len(pending) <= 34:
        raise ValueError("Invalid document batch")
    results = [None] * len(requests)
    cache = {}
    size = 0
    visited = set()
    for i, digest in enumerate(committed(root)):
        selected = {key: request for key, request in pending.items()
                    if request.get("snapshot") == digest
                    or (not request.get("snapshot") and (i == 0 or request.get("version")))}
        if selected and digest not in visited:
            directory, packs = _snapshot(root, digest)
            for key, request in selected.items():
                rows = list(candidates(packs, request))
                if len(rows) > 1:
                    raise ValueError("Ambiguous asset ID")
                if not rows:
                    if request.get("snapshot") or not request.get("version"):
                        raise FileNotFoundError
                    continue
                pack, entry = rows[0]
                if not 0 < entry["size"] <= DOCUMENT_LIMIT or size + entry["size"] > BATCH_LIMIT:
                    raise ValueError("Document budget exceeded")
                cache_key = (digest, pack["packId"], entry["path"])
                if cache_key not in cache:
                    path = directory / pack["packId"] / entry["path"]
                    for parent in reversed(path.parents):
                        if parent.is_relative_to(directory):
                            _directory(parent)
                    data = _read(path, entry["size"])
                    if len(data) != entry["size"] or hashlib.sha256(data).hexdigest() != entry["sha256"]:
                        raise ValueError("Asset bytes differ from the approved index")
                    cache[cache_key] = checked_xml(data, request["format"])
                text = cache[cache_key]
                results[key] = dict(asset_id=request["id"], snapshot_digest=digest, version=pack["version"],
                                    sha256=entry["sha256"], document=text)
                size += entry["size"]
                del pending[key]
        visited.add(digest)
        if not pending:
            return results
    raise FileNotFoundError


if __name__ == "__main__":
    try:
        print(json.dumps(dict(ok=True, documents=resolve(Path(sys.argv[1]), json.load(sys.stdin))), ensure_ascii=False))
    except FileNotFoundError:
        print('{"ok":false,"code":"ASSET_NOT_FOUND"}')
    except (OSError, ValueError, subprocess.SubprocessError, ET.ParseError, RecursionError) as error:
        code = "ASSET_NOT_FOUND" if isinstance(error, AssetRegistryError) and error.code == "NOT_FOUND" else "ASSET_REFUSED"
        print(json.dumps(dict(ok=False, code=code)))
