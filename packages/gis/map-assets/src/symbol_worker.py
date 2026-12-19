"""Verify the pinned snapshot and publish only static SVG geometry."""

from hashlib import sha256
import json
from pathlib import Path
import re
from xml.parsers import expat


SVG = "http://www.w3.org/2000/svg "
SHAPES = {"path", "rect", "circle", "ellipse", "line", "polyline", "polygon"}
ELEMENTS = SHAPES | {"svg", "g", "title", "desc"}
COMMON = {"id", "fill", "stroke", "stroke-width", "fill-rule", "clip-rule",
          "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "stroke-dasharray",
          "stroke-dashoffset", "opacity", "fill-opacity", "stroke-opacity", "transform",
          "vector-effect", "color"}
ATTRIBUTES = {
    "svg": {"width", "height", "viewBox", "version", "preserveAspectRatio"},
    "path": {"d", "pathLength"}, "rect": {"x", "y", "width", "height", "rx", "ry"},
    "circle": {"cx", "cy", "r"}, "ellipse": {"cx", "cy", "rx", "ry"},
    "line": {"x1", "x2", "y1", "y2"}, "polyline": {"points"}, "polygon": {"points"},
}
PAINT = re.compile(r"#[a-fA-F0-9]{3,8}|[a-zA-Z]+|(?:rgb|rgba|hsl|hsla)\([0-9.,%+\-\s]+\)")
DIGEST = re.compile(r"[a-f0-9]{64}")
MAX_SYMBOLS = 256
MAX_INDEX_BYTES = 32 * 2**20


class SymbolError(ValueError):
    """Bounded error code returned to the tool host."""


def static_svg(data):
    """Check bytes with Expat before they enter the publishable directory."""
    parser = expat.ParserCreate("UTF-8", " ")
    stack = []

    def reject(*_):
        raise SymbolError("UNSAFE_SVG")

    def start(name, attributes):
        local = name.removeprefix(SVG)
        if (local not in ELEMENTS or len(stack) >= 64
                or (not stack and local != "svg") or (stack and stack[-1] not in {"svg", "g"})):
            reject()
        stack.append(local)
        for key, value in attributes.items():
            if key not in COMMON and key not in ATTRIBUTES.get(local, ()):
                reject()
            if key in {"fill", "stroke", "color"} and not PAINT.fullmatch(value.strip()):
                reject()

    def text(value):
        if value.strip() and (not stack or stack[-1] not in {"title", "desc"}):
            reject()

    def declaration(version, encoding, _standalone):
        if version != "1.0" or (encoding is not None and encoding.lower() != "utf-8"):
            reject()

    parser.StartElementHandler = start
    parser.EndElementHandler = lambda _: stack.pop()
    parser.CharacterDataHandler = text
    parser.XmlDeclHandler = declaration
    parser.StartDoctypeDeclHandler = reject
    parser.EntityDeclHandler = reject
    parser.ExternalEntityRefHandler = reject
    parser.ProcessingInstructionHandler = reject
    try:
        data.decode("utf-8")
        parser.Parse(data, True)
    except (UnicodeError, expat.ExpatError):
        reject()


def encode(value):
    return (json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False) + "\n").encode()


def prepare_symbols(config, profile, incoming, output):
    """Recompute namespace selection and verify all bytes before returning a digest-bound result."""
    digest = config.get("assetSnapshotDigest")
    selection = config.get("symbols")
    if (not isinstance(digest, str) or not DIGEST.fullmatch(digest)
            or not isinstance(selection, list) or not 0 < len(selection) <= MAX_SYMBOLS
            or not all(isinstance(item, str) and 0 < len(item) <= 305 for item in selection)
            or selection != sorted(set(selection))):
        raise SymbolError("INPUT_FORMAT")
    with (incoming / "snapshot.json").open("rb") as handle:
        index = handle.read(MAX_INDEX_BYTES + 1)
    try:
        manifest = json.loads(index)
        packs = manifest["activePacks"]
        if (len(index) > MAX_INDEX_BYTES or manifest["schemaVersion"] != 1
                or manifest["assetSnapshotDigest"] != digest or encode(manifest) != index
                or sha256(encode(dict(schemaVersion=1, activePacks=packs))).hexdigest() != digest):
            raise SymbolError("ASSET_SNAPSHOT_DRIFT")
    except (KeyError, TypeError, ValueError, RecursionError):
        raise SymbolError("ASSET_SNAPSHOT_DRIFT") from None

    catalog = {}
    for pack in packs:
        if pack["kind"] != "symbol-pack":
            continue
        for entry in pack["files"]:
            path = entry["path"]
            if not path.lower().endswith(".svg"):
                continue
            key = path[:-4]
            candidate = dict(packId=pack["packId"], packDigest=pack["packDigest"],
                             path=path, sha256=entry["sha256"], bytes=entry["size"])
            catalog[pack["packId"] + ":" + key] = candidate
            catalog.setdefault(key, candidate)
    for key, builtin in profile["builtinSymbols"].items():
        data = builtin.encode()
        candidate = dict(packId=None, packDigest=None, path=key + ".svg",
                         sha256=sha256(data).hexdigest(), bytes=len(data))
        catalog["@builtin:" + key] = candidate
        catalog.setdefault(key, candidate)

    rows = []
    limit = profile["limits"]["maxSvgBytes"]
    pending = []
    for i, key in enumerate(selection):
        candidate = catalog.get(key)
        if candidate is None:
            raise SymbolError("UNKNOWN_SYMBOL")
        filename = f"symbol-{i}.svg"
        if candidate["packId"] is None:
            data = profile["builtinSymbols"][candidate["path"][:-4]].encode()
        else:
            with (incoming / filename).open("rb") as handle:
                data = handle.read(limit + 1)
        if not 0 < len(data) <= limit:
            raise SymbolError("BUDGET_EXCEEDED")
        if len(data) != candidate["bytes"] or sha256(data).hexdigest() != candidate["sha256"]:
            raise SymbolError("ASSET_SNAPSHOT_DRIFT")
        static_svg(data)
        rows.append(dict(id=key, **candidate))
        pending.append((filename, data))
    for filename, data in pending:
        with (output / filename).open("xb") as file:
            file.write(data)
    with (output / "records.json").open("xb") as file:
        file.write(encode(dict(assetSnapshotDigest=digest, rows=rows)))
    return dict(status="ok", matched=len(rows), assetSnapshotDigest=digest)
