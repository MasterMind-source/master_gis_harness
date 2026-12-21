"""Fixed GDAL conversion profiles with snapshot isolation and no-replace publication.

Only run_batch and the fixed CLI are supported. The caller supplies authenticated
workspace/session identity; no model-supplied executable, option or CRS is used.
"""
from __future__ import annotations

import argparse
import ctypes
import errno
import hashlib
import importlib.util
import json
import math
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import struct
import sqlite3
import sys
import tempfile

if __name__ == "__main__":
    runtime_spec = importlib.util.spec_from_file_location("converter_runtime", Path(__file__).with_name("runtime.py"))
    runtime_module = importlib.util.module_from_spec(runtime_spec)
    runtime_spec.loader.exec_module(runtime_module)

from osgeo import gdal, ogr, osr

gdal.UseExceptions()
ogr.UseExceptions()
osr.UseExceptions()

REMOTE = "raster_envi_remote_to_gtiff"
SHP = "vector_shp_to_gpkg"
PROFILES = {
    REMOTE: ("ENVI", "GTiff", ".dat", ".tif"),
    SHP: ("ESRI Shapefile", "GPKG", ".shp", ".gpkg"),
    "vector_geojson_to_gpkg": ("GeoJSON", "GPKG", ".geojson", ".gpkg"),
    "vector_gpkg_to_geojson": ("GPKG", "GeoJSON", ".gpkg", ".geojson"),
    "raster_envi_to_gtiff": ("ENVI", "GTiff", ".dat", ".tif"),
    "raster_gtiff_to_envi": ("GTiff", "ENVI", ".tif", ".dat"),
}
IDENTIFIER = re.compile(r"[A-Za-z][A-Za-z0-9_-]{0,62}\Z")
LAYER = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,62}\Z")
ITEM_ID = re.compile(r"[A-Za-z][A-Za-z0-9_-]{0,31}\Z")
DEFAULT_LIMITS = {"maxFileBytes": 268435456, "maxBatchBytes": 536870912,
                  "maxFeatures": 10000, "maxCells": 64000000, "maxOutputBytes": 536870912}


class Refusal(Exception):
    """Stable, actionable conversion failure without silent degradation."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def refuse(code, message):
    """Raise a stable domain failure."""
    raise Refusal(code, message)


def canonical(value):
    """Encode receipt data without non-JSON numbers."""
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def digest(data):
    """Return SHA-256 for bytes."""
    return hashlib.sha256(data).hexdigest()


def safe_parts(value):
    """Validate a workspace-relative POSIX file path before opening it."""
    if not isinstance(value, str) or not value or len(value.encode("utf-16-le", "surrogatepass")) > 2048 or any(c in value for c in ("\\", "\0", ":")):
        refuse("PATH_DENIED", "Use a bounded workspace-relative POSIX path")
    parts = value.split("/")
    if any(p in ("", ".", "..") or p.startswith(".gis-convert-") for p in parts):
        refuse("PATH_DENIED", "Empty, dot, parent and private staging components are forbidden")
    return parts


def directory(root_fd, parts):
    """Open a pinned directory chain, refusing symlinks at every component."""
    fd = os.dup(root_fd)
    try:
        for part in parts:
            nxt = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = nxt
        return fd
    except OSError as error:
        os.close(fd)
        raise Refusal("PATH_DENIED", "Parent must be an existing nonsymlink directory") from error


def validate(request):
    """Check the closed batch and profile-specific item input contract."""
    if not isinstance(request, dict) or set(request) != {"items", "outputDir", "lossPolicy", "failurePolicy"}:
        refuse("INVALID_ARGUMENT", "Expected items, outputDir, lossPolicy and failurePolicy only")
    if request["lossPolicy"] != "reject" or request["failurePolicy"] != "atomic_batch":
        refuse("INVALID_ARGUMENT", "Only reject and atomic_batch are supported")
    safe_parts(request["outputDir"])
    if not isinstance(request["items"], list) or not 1 <= len(request["items"]) <= 32:
        refuse("INVALID_ARGUMENT", "A batch contains 1–32 items")
    ids, stems = set(), set()
    for item in request["items"]:
        if not isinstance(item, dict) or set(item) - {"id", "profile", "input", "outputStem", "layer"} or not {"id", "profile", "input", "outputStem"} <= set(item):
            refuse("INVALID_ARGUMENT", "Unknown or missing item property")
        for key, seen in (("id", ids), ("outputStem", stems)):
            value = item[key]
            if not isinstance(value, str) or not (ITEM_ID if key == "id" else IDENTIFIER).fullmatch(value) or value.casefold() in seen:
                refuse("INVALID_ARGUMENT", "Item IDs and output stems must be unique ASCII identifiers")
            seen.add(value.casefold())
        if not isinstance(item["profile"], str) or item["profile"] not in PROFILES:
            refuse("FORMAT_UNSUPPORTED", "Profile is not enabled")
        vector = item["profile"].startswith("vector_")
        if vector and (not isinstance(item.get("layer"), str) or not LAYER.fullmatch(item["layer"])):
            refuse("LAYER_REQUIRED", "Vector profiles require an exact simple layer name")
        if not vector and "layer" in item:
            refuse("INVALID_ARGUMENT", "Raster profiles do not accept layer")
        parts = safe_parts(item["input"])
        if not parts[-1].endswith(PROFILES[item["profile"]][2]):
            refuse("FORMAT_UNSUPPORTED", "Input suffix does not match the fixed profile")
        if parts[:len(safe_parts(request["outputDir"]))] == safe_parts(request["outputDir"]):
            refuse("PATH_DENIED", "Output directory cannot contain an input")


def identity(fd, relative, role):
    """Hash a bounded regular file from its pinned open descriptor."""
    os.lseek(fd, 0, os.SEEK_SET)
    h = hashlib.sha256()
    while data := os.read(fd, 1048576):
        h.update(data)
    return {"path": relative, "sha256": h.hexdigest(), "sizeBytes": os.fstat(fd).st_size, "role": role}


def snapshot(root_fd, item, destination, limits, total):
    """Copy a complete input group from pinned descriptors and retain its identity."""
    parts = safe_parts(item["input"])
    parent = directory(root_fd, parts[:-1])
    handles = []
    try:
        names = os.listdir(parent)
        name = parts[-1]
        group = [(name, "main")]
        if PROFILES[item["profile"]][0] == "ENVI":
            header = str(Path(name).with_suffix(".hdr"))
            if header not in names:
                refuse("INPUT_GROUP_INCOMPLETE", "ENVI requires the same-stem .hdr sidecar")
            group.append((header, "header"))
        if item["profile"] == SHP:
            for ext, role in [(".shx", "index"), (".dbf", "attributes"), (".prj", "projection"), (".cpg", "encoding")]:
                sidecar = str(Path(name).with_suffix(ext))
                if sidecar not in names and ext != ".cpg":
                    refuse("INPUT_GROUP_INCOMPLETE", f"Shapefile requires the same-stem {ext} sidecar")
                if sidecar in names:
                    group.append((sidecar, role))
        # Additional driver state cannot be omitted from a supposedly lossless snapshot.
        allowed = {entry[0] for entry in group}
        # Same-stem files are one input group. Unknown companions cannot be ignored.
        stem = Path(name).stem
        if any(n not in allowed and (n.startswith(name + ".") or n.casefold().startswith(stem.casefold() + ".")) for n in names):
            refuse("LOSS_NOT_ALLOWED", "Unknown same-stem sidecar is unsupported")
        companions = {name + suffix for suffix in ("-wal", "-shm", "-journal", ".aux.xml", ".ovr", ".msk", ".hdr", ".xml")}
        companions |= {str(Path(name).with_suffix(suffix)) for suffix in (".prj", ".wld", ".tfw", ".stx", ".clr", ".sta", ".aux", ".xml")}
        if any(n in names and n not in allowed for n in companions):
            refuse("LOSS_NOT_ALLOWED", "External sidecars, statistics or active database journals are unsupported")
        records = []
        for source, role in group:
            fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
            before = os.fstat(fd)
            handles.append((fd, before, source, parent))
            if not stat.S_ISREG(before.st_mode):
                refuse("PATH_DENIED", "Only regular input files are supported")
            total[0] += before.st_size
            if role == "header" and item["profile"] == REMOTE and before.st_size > 1048576:
                refuse("BUDGET_EXCEEDED", "ENVI header exceeds 1 MiB")
            if before.st_size > limits["maxFileBytes"] or total[0] > min(limits["maxBatchBytes"], limits["maxOutputBytes"]):
                refuse("BUDGET_EXCEEDED", "Input byte budget exceeded")
            record = identity(fd, "/".join(parts[:-1] + [source]), role)
            os.lseek(fd, 0, os.SEEK_SET)
            with open(destination / source, "xb") as output:
                copied = 0
                while data := os.read(fd, 1048576):
                    copied += len(data)
                    if copied > limits["maxFileBytes"] or copied > before.st_size:
                        refuse("INPUT_CHANGED", "Input grew while being snapshotted")
                    output.write(data)
            with (destination / source).open("rb") as copied_file:
                copied_hash = hashlib.file_digest(copied_file, "sha256").hexdigest()
            if copied_hash != record["sha256"]:
                refuse("INPUT_CHANGED", "Input changed while being snapshotted")
            records.append(record)
        # Keep the parent open for final path/descriptor checks.
        return records, handles, parent
    except BaseException:
        for fd, *_ in handles:
            os.close(fd)
        os.close(parent)
        raise


def verify_sources(records, handles):
    """Reject replaced paths, modified descriptors and changed bytes before commit."""
    for record, (fd, before, name, parent) in zip(records, handles):
        after = os.fstat(fd)
        named = os.stat(name, dir_fd=parent, follow_symlinks=False)
        keys = ("st_dev", "st_ino", "st_size", "st_mtime_ns", "st_ctime_ns")
        if any(getattr(before, k) != getattr(after, k) or getattr(before, k) != getattr(named, k) for k in keys):
            refuse("INPUT_CHANGED", "Input identity changed before publication")
        if identity(fd, record["path"], record["role"]) != record:
            refuse("INPUT_CHANGED", "Input content changed before publication")


def srs_equal(left, right):
    """Compare CRS semantics without assigning or transforming coordinates."""
    if not left or not right:
        return False
    a, b = osr.SpatialReference(), osr.SpatialReference()
    a.ImportFromWkt(left)
    b.ImportFromWkt(right)
    a.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    b.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    return bool(a.IsSame(b, ["CRITERION=EQUIVALENT_EXCEPT_AXIS_ORDER_GEOGCRS",
                             "IGNORE_DATA_AXIS_TO_SRS_AXIS_MAPPING=YES"]))


def metadata_domains(obj, allowed):
    """Refuse nonempty metadata domains not covered by the common subset."""
    for domain in obj.GetMetadataDomainList() or []:
        if domain not in allowed and obj.GetMetadata(domain):
            refuse("LOSS_NOT_ALLOWED", "Unsupported metadata domain: " + domain)


def vector_container(path, driver):
    """Reject container content that OGR would omit from feature read-back."""
    if driver == "GeoJSON":
        def unique_object(pairs):
            result = {}
            for key, value in pairs:
                if key in result:
                    refuse("LOSS_NOT_ALLOWED", "Duplicate JSON object members are unsupported")
                result[key] = value
            return result
        raw = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_object,
                         parse_constant=lambda _: refuse("LOSS_NOT_ALLOWED", "Nonfinite JSON numbers are unsupported"))
        if not isinstance(raw, dict) or set(raw) - {"type", "name", "crs", "features", "bbox"} or raw.get("type") != "FeatureCollection":
            refuse("LOSS_NOT_ALLOWED", "Only a plain GeoJSON FeatureCollection is supported")
        if "crs" not in raw:
            refuse("CRS_REQUIRED", "This profile requires an explicit source CRS")
        crs = raw["crs"]
        if not isinstance(crs, dict) or set(crs) != {"type", "properties"} or crs.get("type") != "name" or not isinstance(crs.get("properties"), dict) or set(crs["properties"]) != {"name"} or not isinstance(crs["properties"]["name"], str):
            refuse("LOSS_NOT_ALLOWED", "GeoJSON requires an explicit named WGS84 CRS")
        ref = osr.SpatialReference()
        if ref.SetFromUserInput(crs["properties"]["name"]) != 0 or not srs_equal(ref.ExportToWkt(), osr.SpatialReference("EPSG:4326").ExportToWkt()):
            refuse("LOSS_NOT_ALLOWED", "GeoJSON requires WGS84 without reprojection")
        if not isinstance(raw.get("features"), list):
            refuse("LOSS_NOT_ALLOWED", "GeoJSON features must be an array")
        for feature in raw["features"]:
            if not isinstance(feature, dict) or set(feature) - {"type", "id", "properties", "geometry", "bbox"}:
                refuse("LOSS_NOT_ALLOWED", "GeoJSON foreign feature members are unsupported")
            if feature.get("type") != "Feature" or not isinstance(feature.get("properties"), dict):
                refuse("LOSS_NOT_ALLOWED", "GeoJSON features require object properties and the Feature type")
            if "id" in feature and (type(feature["id"]) is not int or abs(feature["id"]) > 9007199254740991):
                refuse("LOSS_NOT_ALLOWED", "GeoJSON feature IDs must be safe JSON integers")
            if feature.get("geometry") is None:
                refuse("LOSS_NOT_ALLOWED", "Null GeoJSON geometries are unsupported")
            stack = [feature["geometry"]]
            while stack:
                geom = stack.pop()
                if not isinstance(geom, dict) or set(geom) - {"type", "coordinates", "geometries", "bbox"}:
                    refuse("LOSS_NOT_ALLOWED", "GeoJSON foreign geometry members are unsupported")
                stack.extend(geom.get("geometries", []))
        return raw
    else:
        with sqlite3.connect(path.as_uri() + "?mode=ro&immutable=1", uri=True) as db:
            tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            contents = list(db.execute("SELECT table_name,data_type FROM gpkg_contents"))
            if len(contents) != 1 or contents[0][1] != "features":
                refuse("LOSS_NOT_ALLOWED", "GeoPackage must contain exactly one feature table")
            for tile_table in ("gpkg_tile_matrix", "gpkg_tile_matrix_set"):
                if tile_table in tables and db.execute('SELECT count(*) FROM "' + tile_table + '"').fetchone()[0]:
                    refuse("LOSS_NOT_ALLOWED", "GeoPackage tile content is unsupported")
            layer = contents[0][0]
            allowed = {"gpkg_spatial_ref_sys", "gpkg_contents", "gpkg_geometry_columns", "gpkg_ogr_contents", "gpkg_extensions", "gpkg_tile_matrix_set", "gpkg_tile_matrix", "sqlite_sequence", layer}
            geometry_columns = list(db.execute("SELECT table_name,column_name FROM gpkg_geometry_columns"))
            if len(geometry_columns) != 1 or geometry_columns[0][0] != layer:
                refuse("LOSS_NOT_ALLOWED", "Exactly one geometry column is supported")
            column = geometry_columns[0][1]
            index_name = "rtree_" + layer + "_" + column
            spatial = {index_name + suffix for suffix in ("", "_rowid", "_node", "_parent")}
            extensions = list(db.execute("SELECT table_name,column_name,extension_name,definition,scope FROM gpkg_extensions")) if "gpkg_extensions" in tables else []
            if extensions:
                if len(extensions) != 1 or extensions[0][:3] != (layer, column, "gpkg_rtree_index") or extensions[0][4] != "write-only" or not re.fullmatch(r"https?://www\.geopackage\.org/spec(?:[0-9]+)?/\#extension_rtree", extensions[0][3]):
                    refuse("LOSS_NOT_ALLOWED", "Unsupported GeoPackage extension declaration")
                kinds = {row[1]: row[2] for row in db.execute("PRAGMA table_list")}
                sql = db.execute("SELECT sql FROM sqlite_master WHERE name=?", (index_name,)).fetchone()
                columns = [row[1] for row in db.execute('PRAGMA table_info("' + index_name.replace('"', '""') + '")')]
                if not spatial <= tables or kinds.get(index_name) != "virtual" or any(kinds.get(index_name + suffix) != "shadow" for suffix in ("_rowid", "_node", "_parent")) or not sql or not re.search(r"\bUSING\s+rtree\s*\(", sql[0], re.I) or columns != ["id", "minx", "maxx", "miny", "maxy"]:
                    refuse("LOSS_NOT_ALLOWED", "GeoPackage spatial index is not the supported SQLite RTree")
            else:
                spatial = set()
            if tables - allowed - spatial:
                refuse("LOSS_NOT_ALLOWED", "GeoPackage contains ancillary tables not representable in GeoJSON")
            if "gpkg_extensions" in tables and any(row[0] != "gpkg_rtree_index" for row in db.execute("SELECT extension_name FROM gpkg_extensions")):
                refuse("LOSS_NOT_ALLOWED", "Unsupported GeoPackage extension")
            if list(db.execute("SELECT name FROM sqlite_master WHERE type='view'")):
                refuse("LOSS_NOT_ALLOWED", "GeoPackage views are unsupported")


def shape_group(path, limits):
    """Cross-check index offsets, physical record counts and DBF values before OGR conversion."""
    def invalid():
        refuse("FORMAT_UNSUPPORTED", "Check SHP/SHX records, DBF values and declared encoding")

    with path.open("rb") as shp, path.with_suffix(".shx").open("rb") as shx:
        headers = []
        for stream in (shp, shx):
            header = stream.read(100)
            if (len(header) != 100 or struct.unpack_from(">I", header)[0] != 9994
                    or struct.unpack_from(">I", header, 24)[0] * 2 != os.fstat(stream.fileno()).st_size
                    or struct.unpack_from("<I", header, 28)[0] != 1000):
                invalid()
            headers.append(header[28:])
        if headers[0] != headers[1]:
            invalid()
        count = 0
        while index := shx.read(8):
            count += 1
            if count > limits["maxFeatures"]:
                refuse("BUDGET_EXCEEDED", "Shapefile feature budget exceeded")
            offset, length = struct.unpack(">II", index)
            if (length < 2 or offset * 2 != shp.tell() or struct.unpack(">II", shp.read(8)) != (count, length)
                    or shp.read(4) != headers[0][4:8]):
                invalid()
            shape_type = struct.unpack_from("<I", headers[0], 4)[0]
            if shape_type == 1:
                expected = 20
            elif shape_type in (3, 5, 8):
                if length * 2 < 40:
                    invalid()
                shp.seek(32, os.SEEK_CUR)
                parts = 0 if shape_type == 8 else struct.unpack("<I", shp.read(4))[0]
                points = struct.unpack("<I", shp.read(4))[0]
                expected = (40 if shape_type == 8 else 44) + 4 * parts + 16 * points
            else:
                refuse("LOSS_NOT_ALLOWED", "Only 2D Shapefile points, lines and polygons are supported")
            if length * 2 != expected:
                invalid()
            shp.seek(offset * 2 + 8 + expected)
        if shp.tell() != path.stat().st_size or not count:
            invalid()

    cpg = path.with_suffix(".cpg")
    with path.with_suffix(".dbf").open("rb") as dbf:
        header = dbf.read(32)
        records, start, size = struct.unpack_from("<IHH", header, 4)
        if len(header) != 32 or header[0] != 3 or records != count or start < 33 or (start - 33) % 32:
            invalid()
        encoding = {0: "ASCII", 87: "ISO-8859-1"}.get(header[29])
        if cpg.exists():
            if cpg.stat().st_size > 64:
                invalid()
            encoding = {"UTF-8": "UTF-8", "UTF8": "UTF-8", "65001": "UTF-8", "GB18030": "GB18030",
                        "GBK": "GBK", "936": "GBK", "1252": "CP1252", "ISO-8859-1": "ISO-8859-1"}.get(
                            cpg.read_text(encoding="ascii").strip().upper())
        if not encoding:
            invalid()
        fields = []
        for _ in range((start - 33) // 32):
            field = dbf.read(32)
            if len(field) != 32 or field[11:12] not in (b"C", b"N", b"F") or not field[16]:
                invalid()
            fields.append((field[:11].split(b"\0")[0].decode(encoding), field[11:12], field[16]))
        if dbf.read(1) != b"\r" or sum(f[2] for f in fields) + 1 != size:
            invalid()
        rows = []
        for _ in range(records):
            if dbf.read(1) != b" ":
                invalid()
            values = []
            for _, kind, width in fields:
                raw = dbf.read(width)
                if len(raw) != width or b"\0" in raw:
                    invalid()
                text = raw.decode(encoding).strip(" ")
                if kind == b"C":
                    values.append(text or None)
                elif not text or text == "*" * width:
                    values.append(None)
                else:
                    values.append(int(text) if re.fullmatch(r"[+-]?[0-9]+", text) else float(text))
            rows.append(values)
        if dbf.read(2) not in (b"", b"\x1a"):
            invalid()
    return encoding, [f[0] for f in fields], rows


def import_shape(state, target):
    """Write verified attributes, original FIDs and 2D WKB into a single GeoPackage layer."""
    with gdal.GetDriverByName("GPKG").Create(str(target), 0, 0, 0, gdal.GDT_Unknown) as ds:
        layer = ds.CreateLayer(state["layer"], osr.SpatialReference(state["crs"]), state["geometryType"])
        types = {"String": ogr.OFTString, "Integer": ogr.OFTInteger, "Integer64": ogr.OFTInteger64, "Real": ogr.OFTReal}
        for field in state["fields"]:
            layer.CreateField(ogr.FieldDefn(field["name"], types[field["type"]]))
        layer.StartTransaction()
        for row in state["rows"]:
            feature = ogr.Feature(layer.GetLayerDefn())
            feature.SetFID(row["fid"])
            feature.SetGeometry(ogr.CreateGeometryFromWkb(bytes.fromhex(row["geometry"])))
            for i, value in enumerate(row["values"]):
                if value is None:
                    feature.SetFieldNull(i)
                else:
                    feature.SetField(i, value)
            layer.CreateFeature(feature)
        layer.CommitTransaction()


def vector_state(path, driver, layer_name, limits, shp=False):
    """Read every attribute and geometry; reject unrepresentable rich layer state."""
    shape_input = driver == "ESRI Shapefile"
    options = []
    if shape_input:
        if layer_name != path.stem:
            refuse("LAYER_REQUIRED", "Use the exact .shp filename stem as layer")
        encoding, names, attributes = shape_group(path, limits)
        options.append("ENCODING=" + encoding)
        raw = None
    else:
        raw = vector_container(path, driver)
    ds = gdal.OpenEx(str(path), gdal.OF_VECTOR | gdal.OF_READONLY, allowed_drivers=[driver], open_options=options)
    if ds is None or ds.GetDriver().ShortName != driver:
        refuse("FORMAT_UNSUPPORTED", "Input driver does not match profile")
    if ds.GetLayerCount() != 1:
        refuse("LOSS_NOT_ALLOWED", "Only a single explicitly selected layer is lossless in these profiles")
    layer = ds.GetLayerByName(layer_name)
    if layer is None:
        refuse("LAYER_REQUIRED", "The exact requested layer does not exist")
    if hasattr(ds, "GetFieldDomainNames") and ds.GetFieldDomainNames():
        refuse("LOSS_NOT_ALLOWED", "Field domains are unsupported")
    if hasattr(ds, "GetRelationshipNames") and ds.GetRelationshipNames():
        refuse("LOSS_NOT_ALLOWED", "Relationships are unsupported")
    metadata_domains(ds, {"", "DERIVED_SUBDATASETS"})
    metadata_domains(layer, {"", "SHAPEFILE"} if shape_input else {""})
    layer_metadata = layer.GetMetadata()
    if shape_input:
        layer_metadata.pop("DBF_DATE_LAST_UPDATE", None)
    if ds.GetMetadata() or layer_metadata:
        refuse("LOSS_NOT_ALLOWED", "Dataset/layer user metadata is unsupported")
    definition = layer.GetLayerDefn()
    if definition.GetGeomFieldCount() != 1:
        refuse("LOSS_NOT_ALLOWED", "Exactly one geometry column is required")
    ref = layer.GetSpatialRef()
    if ref is None:
        refuse("CRS_REQUIRED", "Vector CRS is required")
    if shp and (not (ref.IsProjected() or ref.IsGeographic()) or ref.Validate() != 0):
        refuse("CRS_REQUIRED", "Shapefile import requires a valid projected or geographic CRS")
    if driver == "GeoJSON" and not srs_equal(ref.ExportToWkt(), osr.SpatialReference("EPSG:4326").ExportToWkt()):
        refuse("LOSS_NOT_ALLOWED", "GeoJSON profile requires explicit WGS84 longitude/latitude semantics")
    fields = []
    for i in range(definition.GetFieldCount()):
        f = definition.GetFieldDefn(i)
        if f.GetType() not in (ogr.OFTInteger, ogr.OFTInteger64, ogr.OFTReal, ogr.OFTString) or f.GetSubType() not in (ogr.OFSTNone, ogr.OFSTBoolean):
            refuse("LOSS_NOT_ALLOWED", "Field type/subtype cannot be preserved by both formats")
        if (not shape_input and (f.GetWidth() or f.GetPrecision())) or f.GetDefault() is not None or not f.IsNullable() or f.IsUnique() or f.GetDomainName():
            refuse("LOSS_NOT_ALLOWED", "Field constraints, width, precision and domains are unsupported")
        if f.GetName().casefold() in ("fid", "geom", "geometry"):
            refuse("LOSS_NOT_ALLOWED", "Field collides with fixed output identifiers")
        fields.append({"name": f.GetName(), "type": f.GetTypeName(), "subtype": f.GetSubType()})
    if shape_input and (not all(names) or names != [f["name"] for f in fields] or len(set(n.casefold() for n in names)) != len(names)):
        refuse("LOSS_NOT_ALLOWED", "Ambiguous DBF field mapping")
    rows = []
    geometry_type = definition.GetGeomType()
    if ogr.GT_HasZ(definition.GetGeomType()) or ogr.GT_HasM(definition.GetGeomType()):
        refuse("LOSS_NOT_ALLOWED", "Only 2D geometry is supported")
    for row_index, feature in enumerate(layer):
        if len(rows) >= limits["maxFeatures"]:
            refuse("BUDGET_EXCEEDED", "Feature budget exceeded")
        geometry = feature.GetGeometryRef()
        if geometry is None or geometry.IsEmpty() or not geometry.IsValid() or ogr.GT_HasZ(geometry.GetGeometryType()) or ogr.GT_HasM(geometry.GetGeometryType()) or ogr.GT_IsNonLinear(geometry.GetGeometryType()):
            refuse("LOSS_NOT_ALLOWED", "Null, empty, invalid, measured and curved geometries are unsupported")
        values = []
        for i in range(len(fields)):
            if not feature.IsFieldSet(i):
                refuse("LOSS_NOT_ALLOWED", "Unset attributes cannot be distinguished from null in both formats")
            value = feature.GetField(i)
            if isinstance(value, float) and not math.isfinite(value):
                refuse("LOSS_NOT_ALLOWED", "Nonfinite attribute values are unsupported")
            if isinstance(value, int) and abs(value) > 9007199254740991:
                refuse("LOSS_NOT_ALLOWED", "Integer cannot be represented exactly in JSON")
            if raw is not None:
                properties = raw["features"][row_index]["properties"]
                if fields[i]["name"] not in properties:
                    refuse("LOSS_NOT_ALLOWED", "Missing and null properties cannot be conflated")
                original = properties[fields[i]["name"]]
                if original != value or (isinstance(original, bool) and fields[i]["subtype"] != ogr.OFSTBoolean):
                    refuse("LOSS_NOT_ALLOWED", "OGR changed an original JSON property value or type")
            values.append(value)
        if shape_input:
            if row_index >= len(attributes) or values != attributes[row_index] or feature.GetFID() != row_index:
                refuse("LOSS_NOT_ALLOWED", "OGR changed DBF attributes, encoding or record identity")
            if not row_index:
                geometry_type = geometry.GetGeometryType()
            if geometry.GetGeometryType() != geometry_type or geometry_type not in range(1, 7):
                refuse("LOSS_NOT_ALLOWED", "Use a single supported 2D geometry type")

        def check_coordinates(geom):
            for j in range(geom.GetPointCount()):
                x, y, *_ = geom.GetPoint(j)
                if not math.isfinite(x) or not math.isfinite(y) or (not (shp and ref.IsProjected()) and not (-180 <= x <= 180 and -90 <= y <= 90)):
                    refuse("LOSS_NOT_ALLOWED", "Coordinates must be finite WGS84 longitude/latitude")
            for j in range(geom.GetGeometryCount()):
                check_coordinates(geom.GetGeometryRef(j))
        check_coordinates(geometry)
        if abs(feature.GetFID()) > 9007199254740991:
            refuse("LOSS_NOT_ALLOWED", "Feature IDs must fit the JSON safe integer range")
        # FIDs are deliberately checked: the adapter never silently renumbers them.
        rows.append({"fid": feature.GetFID(), "values": values,
                     "geometry": bytes(geometry.ExportToIsoWkb(ogr.wkbNDR)).hex()})
    if not rows:
        refuse("LOSS_NOT_ALLOWED", "Empty-layer geometry and field declarations cannot be preserved by both profiles")
    if shape_input and len(rows) != len(attributes):
        refuse("LOSS_NOT_ALLOWED", "Incomplete Shapefile record readback")
    state = {"kind": "vector", "driver": driver, "layer": layer_name, "crs": ref.ExportToWkt(),
             "geometryType": geometry_type, "fields": fields, "rows": rows}
    ds = None
    return state


def envi_manifest(path, state, header_hash):
    """Parse the pinned header directly. GDAL omits some descriptions containing '='."""
    header = path.with_suffix(".hdr")
    lines = iter(header.read_text(encoding="utf-8-sig").splitlines())
    if next(lines, "").strip() != "ENVI":
        refuse("FORMAT_UNSUPPORTED", "Expected an ENVI header")
    fields = {}
    for line in lines:
        if not line.strip():
            continue
        key, sep, value = line.partition("=")
        key = key.strip().lower()
        value = value.strip()
        if not sep or not value or key in fields:
            refuse("LOSS_NOT_ALLOWED", "Invalid or duplicate ENVI field")
        if value.startswith("{"):
            parts = [value]
            while not parts[-1].endswith("}"):
                part = next(lines, None)
                if part is None:
                    refuse("LOSS_NOT_ALLOWED", "Unclosed ENVI field")
                parts.append(part.rstrip())
            value = "\n".join(parts)[1:-1].strip()
        fields[key] = value
    structural = {"samples", "lines", "bands", "header offset", "file type", "data type",
                  "interleave", "byte order", "map info", "coordinate system string", "data ignore value"}
    companion = {"wavelength", "fwhm", "bbl", "band names", "wavelength units", "sensor type",
                 "x start", "y start", "description", "reflectance scale factor"}
    if set(fields) - structural - companion or fields.get("file type") != "ENVI Standard":
        refuse("LOSS_NOT_ALLOWED", "Only standard ENVI grids and declared spectral fields are supported")
    count = len(state["bands"])
    offset = int(fields.get("header offset", "0"))
    sample_bytes = {"Byte": 1, "UInt16": 2, "Int16": 2, "Float32": 4}[state["bands"][0]["type"]]
    if (offset < 0 or path.stat().st_size != offset + state["width"] * state["height"] * count * sample_bytes
            or int(fields["samples"]) != state["width"] or int(fields["lines"]) != state["height"]
            or int(fields["bands"]) != count):
        refuse("FORMAT_UNSUPPORTED", "ENVI dimensions and data length must agree")

    def number(text):
        value = float(text)
        if not math.isfinite(value):
            refuse("LOSS_NOT_ALLOWED", "ENVI spectral numbers must be finite")
        return value

    def per_band(key, parse):
        if key not in fields:
            return None
        parts = [part.strip() for part in fields[key].split(",")]
        if len(parts) != count or not all(parts):
            refuse("LOSS_NOT_ALLOWED", "Expected one ENVI value per band for " + key)
        return [parse(part) for part in parts]

    scale = number(fields["reflectance scale factor"]) if "reflectance scale factor" in fields else None
    bbl = per_band("bbl", int)
    if (scale is not None and scale <= 0) or (bbl and set(bbl) - {0, 1}):
        refuse("LOSS_NOT_ALLOWED", "Expected positive reflectance scale and binary bbl")
    return {"schemaVersion": "envi-metadata/1", "sampleEncoding": "raw_dn", "headerSha256": header_hash,
            "reflectanceScaleFactor": scale, "wavelength": per_band("wavelength", number),
            "wavelengthUnits": fields.get("wavelength units"), "fwhm": per_band("fwhm", number),
            "bbl": bbl, "bandNames": per_band("band names", str), "description": fields.get("description"),
            "fieldsOutsideGeoTiff": sorted(companion.intersection(fields)), "headerFields": fields}


def raster_windows(ds, band):
    """Bound each read/write buffer to 1 MiB including very wide single rows."""
    width = ds.RasterXSize
    capacity = 1048576 // (gdal.GetDataTypeSize(band.DataType) // 8)
    step = max(1, min(128, capacity // width))
    for y in range(0, ds.RasterYSize, step):
        for x in range(0, width, capacity):
            yield x, y, min(capacity, width - x), min(step, ds.RasterYSize - y)


def import_envi(source, target, before, manifest):
    """Write raw samples and grid only. Spectral interpretation lives in the companion."""
    with gdal.OpenEx(str(source), gdal.OF_RASTER, allowed_drivers=["ENVI"]) as src:
        with gdal.GetDriverByName("GTiff").Create(
                str(target), before["width"], before["height"], len(before["bands"]),
                src.GetRasterBand(1).DataType, options=["INTERLEAVE=BAND", "PHOTOMETRIC=MINISBLACK"]) as dst:
            dst.SetGeoTransform(before["transform"])
            dst.SetProjection(before["crs"])
            for i, info in enumerate(before["bands"], 1):
                band, output = src.GetRasterBand(i), dst.GetRasterBand(i)
                if info["nodata"] is not None:
                    output.SetNoDataValue(info["nodata"])
                for window in raster_windows(src, band):
                    output.WriteRaster(*window, band.ReadRaster(*window))
    companion = target.with_suffix(".envi.json")
    companion.write_text(canonical(manifest) + "\n", encoding="utf-8")
    if json.loads(companion.read_text(encoding="utf-8")) != manifest:
        refuse("OUTPUT_QC_FAILED", "ENVI companion readback failed")


def raster_state(path, driver, limits, description_path=None, remote=False):
    """Read all raster samples, masks and supported scientific metadata in bounded rows."""
    ds = gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=[driver])
    if ds is None or ds.GetDriver().ShortName != driver:
        refuse("FORMAT_UNSUPPORTED", "Input driver does not match profile")
    metadata_domains(ds, {"", "ENVI", "IMAGE_STRUCTURE", "DERIVED_SUBDATASETS"})
    if ds.RasterXSize * ds.RasterYSize * ds.RasterCount > limits["maxCells"]:
        refuse("BUDGET_EXCEEDED", "Raster cell budget exceeded")
    if ds.RasterCount > 32:
        refuse("LOSS_NOT_ALLOWED", "The fixed raster subset permits at most 32 bands")
    if not ds.RasterCount or not ds.GetProjectionRef() or ds.GetGeoTransform(can_return_null=True) is None:
        refuse("CRS_REQUIRED", "Raster CRS and affine geotransform are required")
    transform = ds.GetGeoTransform()
    if not all(math.isfinite(v) for v in transform) or transform[1] <= 0 or transform[5] >= 0 or transform[2] != 0 or transform[4] != 0:
        refuse("LOSS_NOT_ALLOWED", "Only finite north-up affine grids are supported")
    if ds.GetGCPCount() or ds.GetMetadata("RPC") or ds.GetMetadata("GEOLOCATION") or ds.GetMetadata("SUBDATASETS"):
        refuse("LOSS_NOT_ALLOWED", "GCP, RPC, geolocation and subdataset state are unsupported")
    # ENVI structural header keys are driver serialization, not user metadata.
    structural = {"samples", "lines", "bands", "header_offset", "file_type", "data_type", "interleave", "byte_order", "map_info", "coordinate_system_string", "band_names", "description", "data_ignore_value", "default_bands"}
    envi = ds.GetMetadata("ENVI")
    description = envi.get("description")
    if not remote and description is not None and description.strip().removeprefix("{").removesuffix("}").strip() != str(description_path or path):
        refuse("LOSS_NOT_ALLOWED", "Custom ENVI dataset descriptions cannot be preserved")
    if "default_bands" in envi and envi["default_bands"].replace(" ", "") not in ("{1}",):
        refuse("LOSS_NOT_ALLOWED", "ENVI custom display bands are unsupported")
    if remote:
        structural.update({"sensor_type", "x_start", "y_start", "wavelength_units", "reflectance_scale_factor",
                           "wavelength", "fwhm", "bbl"})
    if set(envi) - structural:
        refuse("LOSS_NOT_ALLOWED", "ENVI spectral or custom metadata cannot be preserved")
    if ds.GetMetadata():
        metadata = dict(ds.GetMetadata())
        metadata.pop("AREA_OR_POINT", None)
        if remote:
            metadata.pop("wavelength_units", None)
        for i in range(1, ds.RasterCount + 1):
            if metadata.get(f"Band_{i}") == f"Band {i}" or remote:
                metadata.pop(f"Band_{i}", None)
        if metadata:
            refuse("LOSS_NOT_ALLOWED", "Raster user metadata cannot be preserved")
    if ds.GetMetadata().get("AREA_OR_POINT", "Area") != "Area":
        refuse("LOSS_NOT_ALLOWED", "Pixel-is-point cannot be preserved by ENVI")
    bands = []
    for i in range(1, ds.RasterCount + 1):
        band = ds.GetRasterBand(i)
        metadata_domains(band, {"", "IMAGERY"} if remote else {""})
        if not remote and band.GetDescription() not in ("", f"Band {i}"):
            refuse("LOSS_NOT_ALLOWED", "Custom band descriptions cannot be preserved")
        if band.DataType not in (gdal.GDT_Byte, gdal.GDT_Int16, gdal.GDT_UInt16, gdal.GDT_Float32):
            refuse("LOSS_NOT_ALLOWED", "Raster sample type is outside the fixed common subset")
        extra = set(band.GetMetadata())
        if remote:
            extra -= {"wavelength", "wavelength_units"}
            extra |= set(band.GetMetadata("IMAGERY")) - {"CENTRAL_WAVELENGTH_UM", "FWHM_UM"}
        if band.GetOverviewCount() or band.GetColorTable() or band.GetCategoryNames() or extra or band.GetUnitType() or band.GetScale() not in (None, 1.0) or band.GetOffset() not in (None, 0.0):
            refuse("LOSS_NOT_ALLOWED", "Overviews, palettes, categories, metadata, units and scaled samples are unsupported")
        if band.GetMaskFlags() not in (gdal.GMF_ALL_VALID, gdal.GMF_NODATA):
            refuse("LOSS_NOT_ALLOWED", "Explicit or alpha masks cannot be preserved")
        if band.GetColorInterpretation() not in (gdal.GCI_Undefined, gdal.GCI_GrayIndex):
            refuse("LOSS_NOT_ALLOWED", "Color interpretation cannot be preserved by ENVI")
        nodata = band.GetNoDataValue()
        if nodata is not None and not math.isfinite(nodata):
            refuse("LOSS_NOT_ALLOWED", "Nonfinite NoData is unsupported")
        h, mask_hash = hashlib.sha256(), hashlib.sha256()
        for window in raster_windows(ds, band):
            data = band.ReadRaster(*window)
            if data is None:
                refuse("OUTPUT_QC_FAILED", "Raster sample read failed")
            h.update(data)
            mask_hash.update(band.GetMaskBand().ReadRaster(*window))
        bands.append({"type": gdal.GetDataTypeName(band.DataType), "nodata": 0 if nodata == 0 else nodata,
                      "sampleHash": h.hexdigest(), "maskHash": mask_hash.hexdigest(),
                      "colorInterpretation": gdal.GetColorInterpretationName(band.GetColorInterpretation())})
    if len({(b["type"], b["nodata"]) for b in bands}) != 1:
        refuse("LOSS_NOT_ALLOWED", "ENVI requires a single common sample type and NoData value")
    state = {"kind": "raster", "driver": driver, "width": ds.RasterXSize, "height": ds.RasterYSize,
             "crs": ds.GetProjectionRef(), "transform": [0 if v == 0 else v for v in ds.GetGeoTransform()], "bands": bands}
    ds = None
    return state


def compare(source, output):
    """Compare complete samples/features and CRS; serialization alone may differ."""
    left, right = dict(source), dict(output)
    a, b = left.pop("crs"), right.pop("crs")
    left.pop("driver")
    right.pop("driver")
    if left["kind"] == "raster" and right["kind"] == "raster":
        left["bands"] = [{k: v for k, v in band.items() if k != "colorInterpretation"} for band in left["bands"]]
        right["bands"] = [{k: v for k, v in band.items() if k != "colorInterpretation"} for band in right["bands"]]
    if not srs_equal(a, b) or left != right:
        refuse("OUTPUT_QC_FAILED", "Read-back content or metadata differs; nothing was published")


def summary(state):
    """Keep receipts bounded while retaining hashes of the complete QC input."""
    result = {key: value for key, value in state.items() if key != "rows"}
    if "rows" in state:
        result["featureCount"] = len(state["rows"])
        result["featuresHash"] = digest(canonical(state["rows"]).encode())
    return result


def convert(item, source, target, limits, source_origin=None, target_origin=None, records=None):
    """Convert the validated snapshot and reopen the staged output for full comparison."""
    input_driver, output_driver, _, _ = PROFILES[item["profile"]]
    if not gdal.GetDriverByName(input_driver) or not gdal.GetDriverByName(output_driver):
        refuse("DRIVER_UNAVAILABLE", "A required fixed-profile GDAL driver is missing")
    if item["profile"] == REMOTE:
        before = raster_state(source, input_driver, limits, source_origin, remote=True)
        manifest = envi_manifest(source, before, records[1]["sha256"])
        import_envi(source, target, before, manifest)
        after = raster_state(target, output_driver, limits)
    elif item["profile"] == SHP:
        before = vector_state(source, input_driver, item["layer"], limits, shp=True)
        import_shape(before, target)
        after = vector_state(target, output_driver, item["layer"], limits, shp=True)
    elif item["profile"].startswith("vector_"):
        before = vector_state(source, input_driver, item["layer"], limits)
        if output_driver == "GeoJSON" and not srs_equal(before["crs"], osr.SpatialReference("EPSG:4326").ExportToWkt()):
            refuse("LOSS_NOT_ALLOWED", "GeoJSON output requires WGS84 without reprojection")
        options = gdal.VectorTranslateOptions(format=output_driver, layers=[item["layer"]], layerName=item["layer"],
                    options=["-preserve_fid"], layerCreationOptions=["FID=fid", "GEOMETRY_NAME=geom"] if output_driver == "GPKG" else ["SIGNIFICANT_FIGURES=17", "WRITE_NAME=YES"])
        ds = gdal.VectorTranslate(str(target), str(source), options=options)
        if ds is None:
            refuse("PROCESS_FAILED", "GDAL vector translation failed")
        ds.Close()
        after = vector_state(target, output_driver, item["layer"], limits)
    else:
        before = raster_state(source, input_driver, limits, source_origin)
        options = gdal.TranslateOptions(format=output_driver, creationOptions=["INTERLEAVE=BSQ"] if output_driver == "ENVI" else ["COMPRESS=NONE", "PROFILE=GDALGeoTIFF"])
        ds = gdal.Translate(str(target), str(source), options=options)
        if ds is None:
            refuse("PROCESS_FAILED", "GDAL raster translation failed")
        if output_driver == "ENVI":
            ds.SetDescription(str(target_origin or target))
        ds.Close()
        after = raster_state(target, output_driver, limits, target_origin)
    compare(before, after)
    return summary(before), summary(after)


def publish(source_fd, parent_fd, output_name):
    """Publish exclusively with the Linux atomic no-replace directory primitive."""
    libc = ctypes.CDLL(None, use_errno=True)
    rename = getattr(libc, "renameat2", None)
    if rename is None or sys.platform != "linux":
        refuse("PUBLISH_UNSUPPORTED", "Atomic publication requires Linux renameat2")
    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    rename.restype = ctypes.c_int
    if rename(source_fd, b"published", parent_fd, os.fsencode(output_name), 1):
        code = ctypes.get_errno()
        if code in (errno.EEXIST, errno.ENOTEMPTY):
            refuse("OUTPUT_EXISTS", "Output directory already exists")
        if code in (errno.ENOSYS, errno.EINVAL, errno.EOPNOTSUPP):
            refuse("PUBLISH_UNSUPPORTED", "Filesystem lacks no-replace publication")
        raise OSError(code, "Publication failed")


def run_batch(request, root, session_id, call_id, limits=None, runtime_hash="D0_DIRECT_TEST_ONLY"):
    """Convert one authenticated batch; return only after closing all GDAL/filesystem resources."""
    validate(request)
    limits = dict(DEFAULT_LIMITS if limits is None else limits)
    if set(limits) != set(DEFAULT_LIMITS) or any(type(v) is not int or v <= 0 or v > DEFAULT_LIMITS[k] for k, v in limits.items()):
        refuse("INVALID_ARGUMENT", "Deployment budgets must be positive integers at or below the fixed design caps")
    if not isinstance(session_id, str) or not session_id or not isinstance(call_id, str) or not call_id:
        refuse("WORKSPACE_REQUIRED", "Authenticated session and call identities are required")
    version = gdal.VersionInfo("RELEASE_NAME")
    if version != "3.11.5":
        refuse("VERSION_UNSUPPORTED", "This profile revision is validated only with GDAL 3.11.5")
    for key, value in {"GDAL_PAM_ENABLED": "NO", "PROJ_NETWORK": "OFF", "OGR_GPKG_FOREIGN_KEY_CHECK": "YES", "GDAL_DISABLE_READDIR_ON_OPEN": "FALSE"}.items():
        gdal.SetConfigOption(key, value)
    gdal.SetCacheMax(min(32, int(os.getenv('GDAL_CACHEMAX', '32'))) << 20)
    gdal.SetConfigOption("GDAL_NUM_THREADS", "1")
    driver_names = sorted(gdal.GetDriver(i).ShortName for i in range(gdal.GetDriverCount()))
    root_path = Path(root)
    if not root_path.is_absolute() or root_path.resolve() != root_path:
        refuse("PATH_DENIED", "Authenticated root must be absolute and nonsymlink")
    root_fd = os.open(root_path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    parts = safe_parts(request["outputDir"])
    parent_fd = None
    stage = None
    sources = []
    committed = False
    publishing = False
    try:
        parent_fd = directory(root_fd, parts[:-1])
        if parts[-1] in os.listdir(parent_fd):
            refuse("OUTPUT_EXISTS", "Output directory already exists")
        anchor = Path(f"/proc/self/fd/{parent_fd}")
        stage = Path(tempfile.mkdtemp(prefix=".gis-convert-", dir=anchor))
        publish_dir = stage / "published"
        publish_dir.mkdir(mode=0o700)
        # Snapshot all inputs before running any converter; enforce aggregate source/output
        # reservation using the deployment maximum, before GDAL can allocate outputs.
        space = os.fstatvfs(parent_fd)
        if space.f_bavail * space.f_frsize < limits["maxBatchBytes"] + limits["maxOutputBytes"]:
            refuse("BUDGET_EXCEEDED", "Insufficient free staging space for the configured batch reservation")
        total = [0]
        snapshots = []
        for index, item in enumerate(request["items"]):
            snap = stage / f"input-{index}"
            snap.mkdir(mode=0o700)
            records, handles, source_parent = snapshot(root_fd, item, snap, limits, total)
            sources.append((records, handles, source_parent))
            snapshots.append(snap)
        items = []
        for index, item in enumerate(request["items"]):
            snap = snapshots[index]
            records, handles, source_parent = sources[index]
            target = publish_dir / (item["outputStem"] + PROFILES[item["profile"]][3])
            try:
                before, after = convert(item, snap / Path(item["input"]).name, target, limits,
                                        root_path / item["input"], root_path / request["outputDir"] / target.name, records)
            except (ValueError, RuntimeError, struct.error, OverflowError, KeyError) as error:
                raise Refusal("PROCESS_FAILED", "Check the dataset, companion files and encoding") from error
            # Each item has its own namespace of complete generated files.
            generated = [(target, "main")]
            if item["profile"] == "raster_gtiff_to_envi":
                generated.append((target.with_suffix(".hdr"), "header"))
            if item["profile"] == REMOTE:
                generated.append((target.with_suffix(".envi.json"), "metadata"))
            identities = []
            for output, role in generated:
                fd = os.open(output, os.O_RDONLY | os.O_NOFOLLOW)
                try:
                    info = identity(fd, request["outputDir"] + "/" + output.name, role)
                    safe_parts(info["path"])
                    if info["sizeBytes"] > limits["maxOutputBytes"]:
                        refuse("BUDGET_EXCEEDED", "Output file budget exceeded")
                    os.fsync(fd)
                    identities.append(info)
                finally:
                    os.close(fd)
            normalized = before["kind"] == "raster" and any(a["colorInterpretation"] != b["colorInterpretation"] for a, b in zip(before["bands"], after["bands"]))
            changes = ["container", "driver", "physical_layout"] + (["grayscale_interpretation_normalization"] if normalized else [])
            checks = ["full_readback", "file_identity", "crs", "common_subset_metadata"] + (["color_interpretation"] if before["kind"] == "raster" else [])
            if item["profile"] == REMOTE:
                changes.append("envi_metadata_companion")
                checks.extend(["raw_dn", "default_scale_offset", "envi_manifest"])
            if item["profile"] == SHP:
                changes.append("dbf_to_sqlite")
                checks.extend(["shp_group", "field_mapping", "encoding", "geometry_wkb"])
            items.append({"id": item["id"], "profile": item["profile"], "inputFiles": records,
                          "outputFiles": identities, "sourceMetadata": before, "outputMetadata": after,
                          "changesAllowed": changes, "losses": [], "qc": {"status": "PASS", "checks": checks}})
            if sum(f["sizeBytes"] for it in items for f in it["outputFiles"]) + total[0] > min(limits["maxOutputBytes"], limits["maxBatchBytes"]):
                refuse("BUDGET_EXCEEDED", "Source and output batch byte budget exceeded")
        expected = {Path(f["path"]).name for it in items for f in it["outputFiles"]}
        if set(os.listdir(publish_dir)) != expected:
            refuse("LOSS_NOT_ALLOWED", "GDAL created an untracked sidecar")
        for records, handles, _ in sources:
            verify_sources(records, handles)
        check = directory(root_fd, parts[:-1])
        try:
            if (os.fstat(check).st_dev, os.fstat(check).st_ino) != (os.fstat(parent_fd).st_dev, os.fstat(parent_fd).st_ino):
                refuse("INPUT_CHANGED", "Output parent was replaced before publication")
            for item, (_, _, source_parent) in zip(request["items"], sources):
                current = directory(root_fd, safe_parts(item["input"])[:-1])
                try:
                    if (os.fstat(current).st_dev, os.fstat(current).st_ino) != (os.fstat(source_parent).st_dev, os.fstat(source_parent).st_ino):
                        refuse("INPUT_CHANGED", "Input parent was replaced before publication")
                finally:
                    os.close(current)
        finally:
            os.close(check)
        result = {"success": True, "tool": "gis_io_convert.batch", "schemaVersion": "1",
                  "sessionId": session_id, "callId": call_id,
                  "backend": {"identity": "GDAL/OGR:" + runtime_hash, "version": version, "driversHash": digest(canonical(driver_names).encode())},
                  "outputDir": request["outputDir"], "items": items,
                  "qc": {"status": "PASS", "manifestHash": digest(canonical(items).encode())},
                  "scientificValidation": "UNVERIFIED", "cleanupWarnings": []}
        if len(canonical(result).encode()) + 256 > 4194304:
            refuse("BUDGET_EXCEEDED", "Receipt exceeds the worker output budget")
        receipt = publish_dir / "receipt.json"
        with receipt.open("x", encoding="utf-8") as f:
            f.write(canonical(result) + "\n")
            f.flush()
            os.fsync(f.fileno())
        dfd = os.open(publish_dir, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(dfd)
            sfd = os.open(stage, os.O_RDONLY | os.O_DIRECTORY)
            try:
                publishing = True
                publish(sfd, parent_fd, parts[-1])
                committed = True
                publishing = False
                # Descriptor publication cannot freeze names against another OS writer.
                # A changed advertised path after commit is an uncertain outcome.
                root_now = os.stat(root_path, follow_symlinks=False)
                root_pinned = os.fstat(root_fd)
                if root_path.resolve() != root_path or (root_now.st_dev, root_now.st_ino) != (root_pinned.st_dev, root_pinned.st_ino):
                    refuse("RECOVERY_REQUIRED", "Workspace path changed during publication; inspect the pinned output before retry")
                visible = directory(root_fd, parts)
                try:
                    if (os.fstat(visible).st_dev, os.fstat(visible).st_ino) != (os.fstat(dfd).st_dev, os.fstat(dfd).st_ino):
                        refuse("RECOVERY_REQUIRED", "Published output path was replaced; inspect output before retry")
                finally:
                    os.close(visible)
                for records, handles, _ in sources:
                    verify_sources(records, handles)
            finally:
                os.close(sfd)
            try:
                os.fsync(parent_fd)
            except OSError:
                result["cleanupWarnings"].append("Publication succeeded; parent durability requires verification")
        finally:
            os.close(dfd)
        return result
    except Refusal as error:
        if committed or (error.code == "CANCELLED" and publishing):
            raise Refusal("RECOVERY_REQUIRED", "Publication may have completed; inspect outputDir/receipt.json before retry") from error
        raise
    except FileNotFoundError as error:
        raise Refusal("INPUT_GROUP_INCOMPLETE", "A required input or sidecar is missing") from error
    except OSError as error:
        raise Refusal("RECOVERY_REQUIRED" if committed else "PATH_DENIED", "Filesystem operation failed; inspect outputDir before retry") from error
    finally:
        for _, handles, source_parent in sources:
            for fd, *_ in handles:
                os.close(fd)
            os.close(source_parent)
        if stage is not None:
            try:
                shutil.rmtree(stage)
            except OSError as cleanup_error:
                raise Refusal("RECOVERY_REQUIRED", "Private staging cleanup failed; inspect .gis-convert directories before retry") from cleanup_error
        if parent_fd is not None:
            os.close(parent_fd)
        os.close(root_fd)


def main():
    """Consume only the fixed private job envelope and emit one bounded JSON result."""
    parser = argparse.ArgumentParser()
    parser.add_argument("--job", required=True)
    options = parser.parse_args()
    try:
        envelope = json.loads(Path(options.job).read_text(encoding="utf-8"))
        try:
            manifest_hash = runtime_module.verify(envelope["runtimeManifest"])
        except (ValueError, OSError, KeyError) as error:
            raise Refusal("VERSION_UNSUPPORTED", "Pinned runtime identity or resource verification failed") from error
        signal.signal(signal.SIGTERM, lambda *_: refuse("CANCELLED", "Conversion cancelled; inspect outputDir if publication was interrupted"))
        result = run_batch(envelope["request"], envelope["root"], envelope["sessionId"], envelope["callId"], envelope["limits"], manifest_hash)
    except Refusal as error:
        result = {"success": False, "code": error.code, "message": str(error)}
    except (RuntimeError, ValueError, KeyError, TypeError) as error:
        result = {"success": False, "code": "PROCESS_FAILED", "message": "GDAL conversion or job validation failed"}
        print(type(error).__name__ + ": " + str(error)[:1000], file=sys.stderr)
    print(canonical(result), flush=True)


if __name__ == "__main__":
    main()
