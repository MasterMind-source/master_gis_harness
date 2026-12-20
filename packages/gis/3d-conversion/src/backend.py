"""Validate a bounded PLY profile and round-trip a versioned triangle model package."""
from dataclasses import dataclass
from hashlib import file_digest, sha256
import json
import math
from pathlib import Path
import platform
import re
import resource
import signal
import struct
import subprocess
import sys

APP = Path(__file__).parent
CONTRACT = json.loads((APP / "model-contract.json").read_text())
PROFILE = json.loads((APP / "backend-profile.json").read_text())
SOURCE_FIELDS = ("confidence", "intensity")
NUMBER = re.compile(rb"[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?")
INTEGER = re.compile(rb"[0-9]{1,10}")
ARTIFACTS = CONTRACT["required_files"]
ASSIMP = "/usr/bin/assimp"
LIBASSIMP = "/usr/lib64/libassimp.so.6"
VERTEX = struct.Struct("<3d")
TRIANGLE = struct.Struct("<3I")
FLOAT32 = struct.Struct("<f")
HDR_LIMIT = 8192
LIMITATIONS = ["STATIC_TRIANGLE_SURFACE", "FORMAT_ONLY", "SOLID_VALIDITY_UNVERIFIED"]


class Refusal(Exception):
    def __init__(self, code):
        super().__init__(code)
        self.code = code


def canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False) + "\n").encode()


def hash_file(path):
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def identity(path):
    return dict(name=path.name, sha256=hash_file(path), bytes=path.stat().st_size)


def no_duplicates(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise Refusal("UNSUPPORTED_SCHEMA")
        result[key] = value
    return result


def invalid_constant(_value):
    raise Refusal("UNSUPPORTED_SCHEMA")


def load_json(path):
    try:
        return json.loads(path.read_bytes(), object_pairs_hook=no_duplicates, parse_constant=invalid_constant)
    except (UnicodeError, ValueError, RecursionError):
        raise Refusal("UNSUPPORTED_SCHEMA") from None


def write_json(path, value):
    path.write_bytes(canonical(value))


def check_fields(value, keys):
    if not isinstance(value, dict) or set(value) != set(keys):
        raise Refusal("UNSUPPORTED_SCHEMA")


def backend_version():
    if (platform.system() != "Linux" or platform.machine() != "x86_64"
        or f"{sys.version_info.major}.{sys.version_info.minor}" != PROFILE["python"]
        or hash_file(Path(ASSIMP)) != PROFILE["assimp_cli_sha256"]
        or hash_file(Path(LIBASSIMP)) != PROFILE["assimp_library_sha256"]):
        raise Refusal("BACKEND_CHANGED")
    sys.path.extend(["/usr/lib64/python3.14/site-packages", "/usr/lib/python3.14/site-packages"])
    from osgeo import gdal, osr

    proj = ".".join(str(f()) for f in (osr.GetPROJVersionMajor, osr.GetPROJVersionMinor, osr.GetPROJVersionMicro))
    if proj != PROFILE["proj"] or gdal.VersionInfo("RELEASE_NAME") != PROFILE["gdal"]:
        raise Refusal("BACKEND_CHANGED")
    return PROFILE


def frame_context(frame):
    from osgeo import osr

    scale = 1.0 if frame["lengthUnit"] == "m" else 0.001
    local = frame["kind"] == "LOCAL_UNREFERENCED"
    crs, matrix, vertical = None, None, dict(kind="UNKNOWN", datum=None, source=None)
    if not local:
        source = osr.SpatialReference()
        if (source.ImportFromEPSG(frame["horizontalEpsg"]) != 0 or not source.IsProjected()
            or source.GetLinearUnits() != 1.0 or source.GetAxesCount() != 2
            or [source.GetAxisOrientation(None, i) for i in range(2)] != [osr.OAO_East, osr.OAO_North]):
            raise Refusal("CRS_MISMATCH")
        east, north, height = frame["originM"]
        if not frame.get("heightReference"):
            raise Refusal("VERTICAL_REFERENCE_UNKNOWN")
        crs = dict(authority=f'EPSG:{frame["horizontalEpsg"]}', wkt=source.ExportToWkt(["FORMAT=WKT2_2019"]),
                   axis_order="east_north", horizontal_unit="m")
        vertical = dict(kind="LOCAL_HEIGHT", datum=frame["heightReference"], source=frame["source"])
        if frame["upAxis"] == "Z":
            matrix = [[scale, 0, 0, east], [0, scale, 0, north], [0, 0, scale, height], [0, 0, 0, 1]]
        else:
            matrix = [[scale, 0, 0, east], [0, 0, -scale, north], [0, scale, 0, height], [0, 0, 0, 1]]
    return dict(
        frame_id=frame["id"], frame_kind=frame["kind"], source=frame["source"],
        axis_order="XYZ", up_axis=frame["upAxis"], handedness="right", length_unit=frame["lengthUnit"],
        unit_to_m=scale, horizontal_crs=crs, vertical_reference=vertical, coordinate_epoch=None,
        local_to_crs=matrix, matrix_convention=CONTRACT["matrix_convention"],
    )


@dataclass
class Mesh:
    vertices: list
    triangles: list
    scalar: str
    attributes: dict
    header_notes: list


def ascii_number(token, scalar):
    if len(token) > 60 or not NUMBER.fullmatch(token):
        raise Refusal("UNSUPPORTED_GEOMETRY")
    point = float(token)
    if not math.isfinite(point):
        raise Refusal("UNSUPPORTED_GEOMETRY")
    if scalar == "float":
        try:
            point = FLOAT32.unpack(FLOAT32.pack(point))[0]
        except OverflowError:
            raise Refusal("PRECISION_UNSUPPORTED") from None
    if not math.isfinite(point):
        raise Refusal("PRECISION_UNSUPPORTED")
    return point


def safe_notes(kind, note):
    if (kind not in ("comment", "obj_info") or not 1 <= len(note) <= 240
        or not note.isascii() or not note.isprintable()):
        raise Refusal("UNSUPPORTED_SCHEMA")
    if re.search(r"(?:tex(?:ture)?file|material|mtllib|https?://|file:|(?:^|\s)\.\.[/\\])", note, re.IGNORECASE):
        raise Refusal("RESOURCE_REFERENCE_REJECTED")


def phy_header(stream, limits):
    if stream.readline(32).rstrip(b"\r\n") != b"ply":
        raise Refusal("UNSUPPORTED_FORMAT")
    if stream.readline(64).rstrip(b"\r\n") != b"format ascii 1.0":
        raise Refusal("UNSUPPORTED_FORMAT")
    fields, notes = [], []
    line = stream.readline(256)
    while line and line.rstrip(b"\r\n") != b"end_header":
        if len(line) >= 256 or stream.tell() > HDR_LIMIT:
            raise Refusal("UNSUPPORTED_SCHEMA")
        if line.startswith((b"comment ", b"obj_info ")):
            kind, raw = line.rstrip(b"\r\n").split(b" ", 1)
            try:
                note = raw.decode("ascii")
            except UnicodeDecodeError:
                raise Refusal("UNSUPPORTED_SCHEMA") from None
            name = kind.decode()
            safe_notes(name, note)
            notes.append(dict(kind=name, text=note))
        else:
            fields.append(line.split())
        line = stream.readline(256)
    if not line or len(notes) > 32 or not 6 <= len(fields) <= 8:
        raise Refusal("UNSUPPORTED_SCHEMA")
    start, xyz, rest = fields[0], fields[1:4], fields[4:]
    face, prop = rest[-2:]
    if (len(start) != 3 or start[:2] != [b"element", b"vertex"]
        or len(face) != 3 or face[:2] != [b"element", b"face"]
        or prop[:4] != [b"property", b"list", b"uchar", b"int"]
        or len(prop) != 5 or prop[4] not in (b"vertex_index", b"vertex_indices")):
        raise Refusal("UNSUPPORTED_SCHEMA")
    if not INTEGER.fullmatch(start[2]) or not INTEGER.fullmatch(face[2]):
        raise Refusal("UNSUPPORTED_SCHEMA")
    vertices, triangles = int(start[2]), int(face[2])
    if not vertices or not triangles:
        raise Refusal("UNSUPPORTED_GEOMETRY")
    if vertices > limits["maxVertices"] or triangles > limits["maxTriangles"]:
        raise Refusal("BUDGET_EXCEEDED")
    scalar = xyz[0][1] if len(xyz[0]) == 3 else None
    if scalar not in (b"float", b"double") or xyz != [[b"property", scalar, coord] for coord in (b"x",b"y",b"z")]:
        raise Refusal("UNSUPPORTED_SCHEMA")
    extras = rest[:-2]
    accepted = [field.decode() for field in (b"confidence", b"intensity") if [b"property", b"float", field] in extras]
    if extras != [[b"property", b"float", field.encode()] for field in accepted]:
        raise Refusal("UNSUPPORTED_SCHEMA")
    return vertices, triangles, scalar.decode(), accepted, notes


def triangle_valid(indices, count):
    return len(set(indices)) == 3 and all(type(index) is int and 0 <= index < count for index in indices)


def parse_ply(path, limits):
    with path.open("rb") as stream:
        n, m, scalar, fields, notes = phy_header(stream, limits)
        vertices, triangles = [], []
        attributes = {name: [] for name in fields}
        for _ in range(n):
            tokens = stream.readline(512).split()
            if len(tokens) != 3 + len(fields):
                raise Refusal("UNSUPPORTED_GEOMETRY")
            vertices.append(tuple(ascii_number(token, scalar) for token in tokens[:3]))
            for name, token in zip(fields,tokens[3:],strict=True):
                attributes[name].append(ascii_number(token,"float"))
        for _ in range(m):
            tokens = stream.readline(128).split()
            if len(tokens) != 4 or tokens[0] != b"3" or any(not INTEGER.fullmatch(token) for token in tokens[1:]):
                raise Refusal("UNSUPPORTED_GEOMETRY")
            indices = tuple(map(int,tokens[1:]))
            if not triangle_valid(indices,n):
                raise Refusal("UNSUPPORTED_GEOMETRY")
            triangles.append(indices)
        if stream.read().strip():
            raise Refusal("UNSUPPORTED_GEOMETRY")
    return Mesh(vertices,triangles,scalar,attributes,notes)


def write_ply(path, mesh):
    with path.open("w", encoding="ascii", newline="\n") as stream:
        stream.write("ply\nformat ascii 1.0\n")
        for note in mesh.header_notes:
            stream.write(note["kind"] + " " + note["text"] + "\n")
        stream.write(f"element vertex {len(mesh.vertices)}\n")
        for axis in ("x", "y", "z"):
            stream.write(f"property {mesh.scalar} {axis}\n")
        for field in mesh.attributes:
            stream.write(f"property float {field}\n")
        stream.write(f"element face {len(mesh.triangles)}\nproperty list uchar int vertex_indices\nend_header\n")
        for i, vertex in enumerate(mesh.vertices):
            values = (*vertex, *(field[i] for field in mesh.attributes.values()))
            stream.write(" ".join(map(repr,values)) + "\n")
        for triangle in mesh.triangles:
            stream.write("3 " + " ".join(map(str,triangle)) + "\n")


def coordinate_error(actual, expected, scale):
    if len(actual.vertices) != len(expected.vertices) or actual.triangles != expected.triangles:
        raise Refusal("QC_FAILED")
    return max(math.dist(a,b) * scale for a,b in zip(actual.vertices,expected.vertices,strict=True))


def codec_check(source, mesh, limits, scale):
    """Assimp reads the authorized profile without processing flags or external resources."""
    checked = Path("scratch/checked.ply")
    checked.unlink(missing_ok=True)
    subprocess.run([ASSIMP, "export", str(source), str(checked), "-fply"],
                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
    # Assimp emits its own comment for the diagnostic PLY. Remove it before applying the source profile.
    with checked.open("rb") as stream:
        magic, encoding, comment = (stream.readline(256) for _ in range(3))
        if not comment.startswith(b"comment Created by Open Asset Import Library"):
            raise Refusal("BACKEND_CHANGED")
        data = stream.read()
    checked.write_bytes(magic + encoding + data)
    result = coordinate_error(parse_ply(checked, limits),mesh,scale)
    if result > limits["maxCoordinateErrorM"]:
        raise Refusal("PRECISION_UNSUPPORTED")
    return result


def products(mesh, frame, object_id, geometry, mapping):
    counts = dict(objects=1, vertices=len(mesh.vertices), triangles=len(mesh.triangles))
    offsets = counts["vertices"] * VERTEX.size
    return dict(
        schema_id=CONTRACT["schema_id"], schema_version=CONTRACT["schema_version"],
        byte_order=CONTRACT["byte_order"], frame=frame, counts=counts,
        geometry=dict(
            **identity(geometry),
            vertices=dict(offset_bytes=0, length_bytes=offsets, type="float64_xyz", stride_bytes=VERTEX.size),
            triangles=dict(offset_bytes=offsets, length_bytes=counts["triangles"] * TRIANGLE.size,
                           type="uint32_triangle", stride_bytes=TRIANGLE.size),
        ),
        mapping=identity(mapping),
        objects=[dict(object_id=object_id, vertex_start=0, vertex_count=counts["vertices"],
                      triangle_start=0, triangle_count=counts["triangles"],
                      geometry_role=CONTRACT["geometry_role"], cityjson=None, solid_validity="UNVERIFIED")],
    )


def mapping_doc(mesh, object_id):
    return dict(schema_version=1, object_id=object_id, vertex_index_mapping="identity_zero_based",
                triangle_index_mapping="identity_zero_based", ply_coordinate_scalar=mesh.scalar,
                ply_header_notes=mesh.header_notes, attributes=[
                    dict(name=name, scalar="float", values=values) for name, values in mesh.attributes.items()
                ])


def loss_doc(mesh, frame, target):
    items = ["INDEXED_GEOMETRY", "OBJECT_ID"]
    items.extend("PLY_" + name.upper() for name in mesh.attributes)
    if mesh.header_notes:
        items.append("PLY_HEADER_NOTES")
    return dict(
        schema_version=1, policy="reject_loss", preserved=items, dropped=[], accepted_codes=[],
        required_sidecars=["model.json","mapping.json"] if target=="ply_triangle" else [],
        coordinate_context="projected_anchor" if frame["horizontal_crs"] else "local_unreferenced",
    )


def write_geometry(path, mesh):
    with path.open("wb") as stream:
        for coordinate in mesh.vertices:
            stream.write(VERTEX.pack(*coordinate))
        for triangle in mesh.triangles:
            stream.write(TRIANGLE.pack(*triangle))


def read_model(directory, frame, object_id, limits):
    geometry, mapping = directory/"geometry.bin", directory/"mapping.json"
    document = load_json(directory/"model.json")
    check_fields(document, ("schema_id","schema_version","byte_order","frame","counts","geometry","mapping","objects"))
    if document["frame"] != frame:
        raise Refusal("CRS_MISMATCH")
    count = document["counts"]
    check_fields(count,("objects","vertices","triangles"))
    n,m = count["vertices"],count["triangles"]
    if type(n) is not int or type(m) is not int or not 0<n<=limits["maxVertices"] or not 0<m<=limits["maxTriangles"]:
        raise Refusal("BUDGET_EXCEEDED")
    size = n * VERTEX.size
    data = geometry.read_bytes()
    if len(data) != size + m*TRIANGLE.size:
        raise Refusal("UNSUPPORTED_SCHEMA")
    vertices = list(VERTEX.iter_unpack(memoryview(data)[:size]))
    triangles = list(TRIANGLE.iter_unpack(memoryview(data)[size:]))
    if any(not math.isfinite(v) for point in vertices for v in point) or any(not triangle_valid(t,n) for t in triangles):
        raise Refusal("UNSUPPORTED_GEOMETRY")
    sidecar = load_json(mapping)
    check_fields(sidecar,("schema_version","object_id","vertex_index_mapping","triangle_index_mapping",
                          "ply_coordinate_scalar","ply_header_notes","attributes"))
    scalar = sidecar["ply_coordinate_scalar"]
    if scalar not in ("float","double") or not isinstance(sidecar["ply_header_notes"],list) or len(sidecar["ply_header_notes"])>32:
        raise Refusal("UNSUPPORTED_SCHEMA")
    if scalar=="float" and any(FLOAT32.unpack(FLOAT32.pack(v))[0]!=v for xyz in vertices for v in xyz):
        raise Refusal("UNSUPPORTED_SCHEMA")
    attrs = {}
    if not isinstance(sidecar["attributes"],list) or len(sidecar["attributes"])>2:
        raise Refusal("UNSUPPORTED_SCHEMA")
    for field in sidecar["attributes"]:
        check_fields(field,("name","scalar","values"))
        name, values = field["name"], field["values"]
        if (name not in SOURCE_FIELDS or name in attrs or field["scalar"]!="float"
            or not isinstance(values,list) or len(values)!=n):
            raise Refusal("UNSUPPORTED_SCHEMA")
        if any(type(v) not in (int,float) or not math.isfinite(v) or FLOAT32.unpack(FLOAT32.pack(v))[0]!=v for v in values):
            raise Refusal("UNSUPPORTED_SCHEMA")
        attrs[name] = values
    if list(attrs) != [name for name in SOURCE_FIELDS if name in attrs]:
        raise Refusal("UNSUPPORTED_SCHEMA")
    notes = sidecar["ply_header_notes"]
    for note in notes:
        check_fields(note,("kind","text"))
        if not isinstance(note["text"],str):
            raise Refusal("UNSUPPORTED_SCHEMA")
        safe_notes(note["kind"],note["text"])
    mesh = Mesh(vertices,triangles,scalar,attrs,notes)
    if canonical(sidecar) != canonical(mapping_doc(mesh,object_id)):
        raise Refusal("UNSUPPORTED_SCHEMA")
    if canonical(document) != canonical(products(mesh,frame,object_id,geometry,mapping)):
        raise Refusal("UNSUPPORTED_SCHEMA")
    return mesh, count


def check_input_package(directory, mesh, frame, files, revision):
    receipt = load_json(directory/"receipt.json")
    base_fields = ("schema_version", "tool_id", "plugin_version", "call_id", "session_id", "created_at",
                   "source", "target_format", "limits", "backend", "model_revision", "artifacts")
    if isinstance(receipt, dict) and receipt.get("receiptVersion") == "gis.receipt.v2":
        check_fields(receipt, (*base_fields, "receiptVersion", "output", "verifiedFacts", "deliveryCard"))
        published = receipt["output"]
        check_fields(published, ("path", "sha256", "sizeBytes"))
        if (published["sha256"] != revision or published["sizeBytes"] != (directory/"model.json").stat().st_size
            or not isinstance(published["path"], str)
            or not re.fullmatch(r"runs/[A-Za-z][A-Za-z0-9_-]{0,79}/model\.json", published["path"])):
            raise Refusal("QC_FAILED")
        facts = []
        for name, count in (("vertices", len(mesh.vertices)), ("triangles", len(mesh.triangles))):
            facts.append(dict(name=name, value=count, unit=name, definition="Round-trip model " + name,
                              formulaVersion="1", sourceField="counts." + name, readbackHash=revision))
        if receipt["verifiedFacts"] != facts or receipt["deliveryCard"] != "\n".join(
            f"{fact['name']}={fact['value']} {fact['unit']} ({fact['definition']})" for fact in facts
        ):
            raise Refusal("QC_FAILED")
    else:
        check_fields(receipt, base_fields)
    expected = [identity(directory/name) for name in ARTIFACTS if name!="receipt.json"]
    if (receipt["schema_version"]!="1" or receipt["tool_id"]!="three_d.convert"
        or receipt["target_format"]!="three_d_model_1" or receipt["model_revision"]!=revision
        or receipt["artifacts"]!=expected or files["model.json"]!=revision):
        raise Refusal("INPUT_CHANGED")
    if load_json(directory/"losses.json") != loss_doc(mesh,frame,"three_d_model_1"):
        raise Refusal("UNSUPPORTED_SCHEMA")
    upstream_qc = load_json(directory/"qc.json")
    check_fields(upstream_qc,("schema","geometry_readback","coordinate_error_m","scientific","codec_error_m",
                              "package_error_m","limitations","counts"))
    if upstream_qc["schema"]!="PASS" or upstream_qc["geometry_readback"]!="PASS" or upstream_qc["scientific"]!="UNVERIFIED":
        raise Refusal("QC_FAILED")


def surface_mesh(job):
    from osgeo import gdal, osr
    import numpy as np

    gdal.UseExceptions()
    limit = job["limits"]
    surface = job["surface"]
    path = Path("input/surface.tif")
    if hash_file(path) != surface["revision"]:
        raise Refusal("INPUT_CHANGED")
    with gdal.OpenEx(str(path), gdal.OF_RASTER | gdal.OF_READONLY, allowed_drivers=["GTiff"]) as raster:
        width, height = raster.RasterXSize, raster.RasterYSize
        if raster.RasterCount != 1 or not 2 <= min(width, height) or width * height > 4_000_000:
            raise Refusal("BUDGET_EXCEEDED")
        crs, gt = raster.GetSpatialRef(), raster.GetGeoTransform(can_return_null=True)
        if (crs is None or not crs.IsProjected() or crs.IsCompound() or crs.GetLinearUnits() != 1
            or crs.GetAxesCount() != 2
            or [crs.GetAxisOrientation(None, i) for i in range(2)] != [osr.OAO_East, osr.OAO_North]
            or gt is None or not all(map(math.isfinite, gt)) or not (gt[1] > 0 > gt[5]) or gt[2] != 0 or gt[4] != 0
            or crs.GetAuthorityName(None) != "EPSG" or not crs.GetAuthorityCode(None)):
            raise Refusal("CRS_MISMATCH")
        authority = crs.GetAuthorityCode(None)
        reference = osr.SpatialReference()
        if not authority.isascii() or not authority.isdecimal() or reference.ImportFromEPSG(int(authority)) != 0:
            raise Refusal("CRS_MISMATCH")
        if not crs.IsSame(reference, ["IGNORE_DATA_AXIS_TO_SRS_AXIS_MAPPING=YES"]):
            raise Refusal("CRS_MISMATCH")
        band = raster.GetRasterBand(1)
        height_unit_source = "band" if band.GetUnitType() else "registered_metre_surface"
        if band.GetUnitType() not in ("", "m", "metre", "meter") or band.GetScale() not in (None, 1) or band.GetOffset() not in (None, 0):
            raise Refusal("UNSUPPORTED_SCHEMA")
        elevation = band.ReadAsArray().astype(np.float64)
        valid = np.isfinite(elevation) & (band.GetMaskBand().ReadAsArray() != 0)
    if not valid.any():
        raise Refusal("UNSUPPORTED_GEOMETRY")
    origin = [gt[0] + gt[1] / 2, gt[3] + gt[5] / 2, float(elevation[valid].min())]
    if any(abs(v) > 1_000_000_000 for v in origin):
        raise Refusal("CRS_MISMATCH")
    output_limit = min(4194304, limit["maxOutputBytes"])
    # Budget for JSON and the two GLB chunk headers before choosing a grid stride.
    for stride in range(1, max(width, height)):
        cols = list(range(0, width - 1, stride)) + [width - 1]
        rows = list(range(0, height - 1, stride)) + [height - 1]
        vertices = len(cols) * len(rows)
        faces = 2 * (len(cols) - 1) * (len(rows) - 1)
        if (vertices <= min(100000, limit["maxVertices"]) and faces <= min(100000, limit["maxTriangles"])
            and 12 * (vertices + faces) + 2048 <= output_limit):
            break
    else:
        raise Refusal("BUDGET_EXCEEDED")
    points, triangles, indices = [], [], {}
    coordinate_error = 0

    def vertex(row, col):
        nonlocal coordinate_error
        key = (row, col)
        if key not in indices:
            local = (col * gt[1], row * gt[5], float(elevation[key]) - origin[2])
            if any(abs(v) > 1_000_000 for v in local):
                raise Refusal("BUDGET_EXCEEDED")
            indices[key] = len(points)
            encoded = struct.unpack("<3f", struct.pack("<3f", *local))
            coordinate_error = max(coordinate_error, math.dist(local, encoded))
            points.append(encoded)
        return indices[key]

    for top, bottom in zip(rows, rows[1:]):
        for left, right in zip(cols, cols[1:]):
            if valid[top:bottom+1, left:right+1].all():
                a, b, c, d = [vertex(r, c) for r, c in ((top, left), (bottom, left), (bottom, right), (top, right))]
                if points[a][0] == points[d][0] or points[a][1] == points[b][1]:
                    raise Refusal("PRECISION_UNSUPPORTED")
                triangles.extend(((a, b, c), (a, c, d)))
    if not triangles:
        raise Refusal("UNSUPPORTED_GEOMETRY")
    return points, triangles, origin, 'EPSG:' + authority, stride, coordinate_error, height_unit_source


def check_surface_glb(data, document, points, triangles):
    try:
        magic, version, size, json_size, json_kind = struct.unpack_from("<4sIII4s", data)
        bin_start = 20 + json_size
        bin_size, bin_kind = struct.unpack_from("<I4s", data, bin_start)
        start = bin_start + 8
        index_start = start + 12 * len(points)
        if ((magic, version, size, json_kind, bin_kind) != (b"glTF", 2, len(data), b"JSON", b"BIN\0")
            or json_size % 4 or start + bin_size != len(data) or json.loads(data[20:bin_start]) != document
            or list(struct.iter_unpack("<3f", data[start:index_start])) != points
            or list(TRIANGLE.iter_unpack(data[index_start:])) != triangles):
            raise Refusal("QC_FAILED")
    except (ValueError, struct.error):
        raise Refusal("QC_FAILED") from None


def build_surface(job):
    signal.signal(signal.SIGXFSZ, signal.SIG_IGN)
    resource.setrlimit(resource.RLIMIT_FSIZE, (4194304, 4194304))
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = 1_200_000_000
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    points, triangles, origin, crs, stride, coordinate_error, height_unit_source = surface_mesh(job)
    positions = b"".join(struct.pack("<3f", *point) for point in points)
    faces = b"".join(TRIANGLE.pack(*triangle) for triangle in triangles)
    axes = list(zip(*points))
    document = {
        "asset": {"version": "2.0"}, "scene": 0, "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0}], "meshes": [{"primitives": [{"attributes": {"POSITION": 0}, "indices": 1}]}],
        "buffers": [{"byteLength": len(positions) + len(faces)}],
        "bufferViews": [
            {"buffer": 0, "byteLength": len(positions), "target": 34962},
            {"buffer": 0, "byteOffset": len(positions), "byteLength": len(faces), "target": 34963},
        ],
        "accessors": [
            {"bufferView": 0, "componentType": 5126, "count": len(points), "type": "VEC3",
             "min": list(map(min, axes)), "max": list(map(max, axes))},
            {"bufferView": 1, "componentType": 5125, "count": len(triangles) * 3, "type": "SCALAR"},
        ],
    }
    descriptor = canonical(document)
    descriptor += b" " * (-len(descriptor) % 4)
    chunk = struct.pack("<I4s", len(descriptor), b"JSON") + descriptor
    chunk += struct.pack("<I4s", len(positions) + len(faces), b"BIN\0") + positions + faces
    out = Path("out")
    glb = out / "surface.glb"
    data = struct.pack("<4sII", b"glTF", 2, len(chunk) + 12) + chunk
    glb.write_bytes(data)
    check_surface_glb(glb.read_bytes(), document, points, triangles)
    surface = job["surface"]
    geo = dict(frameId="LOCAL:" + surface["id"], sourceCrs=crs, originM=origin, scale=1,
               sha256=hash_file(glb), bytes=len(data), vertexCount=len(points), triangleCount=len(triangles), stride=stride, coordinateErrorM=coordinate_error,
               heightUnitSource=height_unit_source)
    receipt = out / "receipt.json"
    write_json(receipt, dict(**geo, **job["receipt"], objectId=surface["id"], heightReference=surface["heightReference"],
                             sourceSha256=surface["revision"], upAxis="Z", tool="three_d.convert_surface"))
    return dict(status="surface", **geo, artifacts=[identity(glb), identity(receipt)])


def build(job, backend):
    if job["target"] == "static_glb":
        return build_surface(job)
    source, out = Path("input"), Path("out")
    dataset, limits = job["dataset"], job["limits"]
    signal.signal(signal.SIGXFSZ,signal.SIG_IGN)
    resource.setrlimit(resource.RLIMIT_FSIZE,(limits["maxOutputBytes"],limits["maxOutputBytes"]))
    memory = 1_200_000_000
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = memory
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
    for name, expected in job["checksums"].items():
        if hash_file(source/name)!=expected:
            raise Refusal("INPUT_CHANGED")
    frame = frame_context(job["frame"])
    object_id = dataset["objectId"]
    scale = frame["unit_to_m"]
    target = job["target"]
    if target=="three_d_model_1":
        mesh = parse_ply(source/"source.ply", limits)
        decoded = codec_check(source/"source.ply",mesh,limits,scale)
    else:
        mesh, _ = read_model(source,frame,object_id,limits)
        check_input_package(source,mesh,frame,job["checksums"],dataset["revision"])
        write_ply(out/"mesh.ply",mesh)
        exported = parse_ply(out/"mesh.ply",limits)
        if exported!=mesh:
            raise Refusal("QC_FAILED")
        decoded = codec_check(out/"mesh.ply",mesh,limits,scale)
    geom, mapping, model = out/"geometry.bin",out/"mapping.json",out/"model.json"
    write_geometry(geom,mesh)
    write_json(mapping,mapping_doc(mesh,object_id))
    write_json(model,products(mesh,frame,object_id,geom,mapping))
    verified, counts = read_model(out,frame,object_id,limits)
    if verified!=mesh:
        raise Refusal("QC_FAILED")
    packed = coordinate_error(verified,mesh,scale)
    qc = dict(schema="PASS",geometry_readback="PASS",coordinate_error_m=max(decoded,packed),scientific="UNVERIFIED")
    limitations = list(LIMITATIONS)
    if frame["horizontal_crs"] is None:
        limitations.append("LOCAL_UNREFERENCED")
    else:
        limitations.append("LOCAL_HEIGHT_REFERENCE")
    if target=="ply_triangle":
        limitations.append("MODEL_SIDECARS_REQUIRED")
    losses = loss_doc(mesh,frame,target)
    write_json(out/"losses.json",losses)
    write_json(out/"qc.json",dict(**qc,codec_error_m=decoded,package_error_m=packed,limitations=limitations,counts=counts))
    revision = hash_file(model)
    names = [name for name in ARTIFACTS if name!="receipt.json"]
    if target=="ply_triangle":
        names.append("mesh.ply")
    files = [identity(out/name) for name in names]
    receipt = dict(
        schema_version="1",tool_id="three_d.convert",plugin_version="0.1.0",**job["receipt"],
        source=dict(id=dataset["id"],revision=dataset["revision"],format=dataset["format"],source_note=dataset["sourceNote"],
                    files=job["checksums"]),
        target_format=target,limits=limits,backend=backend,model_revision=revision,artifacts=files,
    )
    write_json(out/"receipt.json",receipt)
    files.append(identity(out/"receipt.json"))
    if sum(entry["bytes"] for entry in files)>limits["maxOutputBytes"]:
        raise Refusal("BUDGET_EXCEEDED")
    # Geometry and object identity stay in the complete package, including PLY exports.
    summary = dict(preserved=len(losses["preserved"]),sidecar_mapped=len(losses["required_sidecars"]),
                   dropped=0,accepted_codes=[])
    return dict(status="ok",model_revision=revision,counts=counts,qc=qc,loss_summary=summary,
                limitations=limitations,artifacts=files)


if __name__ == "__main__":
    try:
        backend = backend_version()
        result = dict(status="ready") if sys.argv[1:] == ["--probe"] else build(load_json(Path("job.json")),backend)
    except Refusal as error:
        result = dict(status="error",code=error.code)
    except (ImportError, FileNotFoundError, subprocess.CalledProcessError):
        result = dict(status="error",code="BACKEND_FAILED")
    except (OSError, ValueError, TypeError, KeyError, IndexError, OverflowError, struct.error):
        result = dict(status="error",code="QC_FAILED")
    print(json.dumps(result,separators=(",",":"),allow_nan=False),flush=True)
