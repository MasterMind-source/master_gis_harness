"""Validate pre-noded roads and publish a readback-checked NetworkX graph."""
from dataclasses import dataclass
from hashlib import file_digest, sha256
from importlib.metadata import distributions
import json
import math
from pathlib import Path
import platform
import re
import resource
import signal
import sys

APP = Path(__file__).parent
CONTRACT = json.loads((APP / "graph-contract.json").read_text(encoding="utf-8"))
PROFILE = json.loads((APP / "backend-profile.json").read_text(encoding="utf-8"))
NETWORKX_RELEASE = re.compile(PROFILE.pop("networkxReleasePattern"))
SOURCE_ID = re.compile(r"[A-Za-z0-9_.:-]{1,100}")
MAX_COORDINATE = 100_000_000


class Refusal(Exception):
    def __init__(self, code, *feature_ids):
        super().__init__(code)
        self.code = code
        self.feature_ids = [value for value in feature_ids if SOURCE_ID.fullmatch(value)][:2]


def canonical(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode("utf-8")


def digest(value):
    return sha256(canonical(value)).hexdigest()


def hash_file(path):
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def identity(path):
    return dict(path=path.name, sha256=hash_file(path), bytes=path.stat().st_size)


def write_json(path, value):
    path.write_bytes(canonical(value) + b"\n")


DEPS = Path("/deps")
SYSTEM_PACKAGES = ("/usr/lib64/python3.14/site-packages", "/usr/lib/python3.14/site-packages")
sys.path.insert(0, str(DEPS))
sys.path.extend(SYSTEM_PACKAGES)
try:
    import networkx as nx
    from osgeo import gdal, ogr, osr
    from qgis.core import Qgis, QgsApplication, QgsFeature, QgsGeometry, QgsPointXY, QgsSpatialIndex
except ImportError:
    if __name__ != "__main__":
        raise
    print(json.dumps(dict(status="error", code="BACKEND_UNAVAILABLE", feature_ids=[])), flush=True)
    sys.exit(0)

gdal.UseExceptions()
ogr.UseExceptions()
osr.UseExceptions()


def networkx_version():
    """Check the dedicated native wheel or the distribution in the pinned OCI image."""
    release = getattr(nx, "__version__", None)
    if not isinstance(release, str) or not NETWORKX_RELEASE.fullmatch(release):
        raise Refusal("BACKEND_UNAVAILABLE")
    origin = Path(nx.__file__).resolve()
    if DEPS.exists():
        packages = list(distributions(path=[str(DEPS)]))
        root = DEPS
    else:
        root = origin.parent.parent
        if str(root) not in SYSTEM_PACKAGES:
            raise Refusal("BACKEND_UNAVAILABLE")
        packages = list(distributions(name="networkx", path=[str(root)]))
    if (len(packages) != 1 or packages[0].metadata.get("Name", "").lower() != "networkx"
            or packages[0].version != release or origin != root / "networkx/__init__.py"):
        raise Refusal("BACKEND_UNAVAILABLE")
    return release


def version():
    if (platform.system() != "Linux" or platform.machine() != "x86_64"
        or f"{sys.version_info.major}.{sys.version_info.minor}" != PROFILE["python"]):
        raise Refusal("BACKEND_UNAVAILABLE")
    geos = ".".join(str(component()) for component in (ogr.GetGEOSVersionMajor, ogr.GetGEOSVersionMinor, ogr.GetGEOSVersionMicro))
    proj = ".".join(str(component()) for component in (osr.GetPROJVersionMajor, osr.GetPROJVersionMinor, osr.GetPROJVersionMicro))
    tested = dict(python=PROFILE["python"], qgis=Qgis.QGIS_VERSION, gdal=gdal.VersionInfo("RELEASE_NAME"),
                  geos=geos, proj=proj)
    if tested != PROFILE or not ogr.GetDriverByName("GPKG"):
        raise Refusal("BACKEND_UNAVAILABLE")
    return dict(
        geometry=dict(name="QGIS", version=tested["qgis"]),
        graph=dict(name="NetworkX", version=networkx_version()),
        adapter_contract="network-build/v1",
        storage=dict(name="GDAL/OGR", version=tested["gdal"]),
        geos=geos, proj=proj, requirements_sha256=hash_file(APP / "requirements.lock"),
    )


@dataclass
class Part:
    source_id: str
    index: int
    points: list
    geom: object
    length: float
    level: str
    direction: str
    cost: float


def normalized_crs(layer):
    reference = layer.GetSpatialRef()
    if (reference is None or not reference.IsProjected() or reference.IsCompound()
            or reference.GetAxesCount() != 2 or reference.GetLinearUnits() != 1.0):
        raise Refusal("CRS_UNIT")
    if reference.GetAuthorityName(None) != "EPSG" or not reference.GetAuthorityCode(None):
        raise Refusal("CRS_UNIT")
    epsg = reference.GetAuthorityCode(None)
    official = osr.SpatialReference()
    official.ImportFromEPSG(int(epsg))
    reference.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    official.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
    if not reference.IsSame(official):
        raise Refusal("CRS_UNIT")
    wkt = reference.ExportToWkt(["FORMAT=WKT2_2019"])
    return reference, dict(authority="EPSG:" + epsg, wkt_sha256=sha256(wkt.encode()).hexdigest(),
                           axis_order="xy", linear_unit="m", measurement="projected_planar")


def sources(job):
    args = job["rules"]
    dataset = job["dataset"]
    limits = args["limits"]
    path = Path("source.gpkg")
    if hash_file(path) != job["sourceHash"]:
        raise Refusal("INPUT_CHANGED")
    source = gdal.OpenEx(str(path), gdal.OF_VECTOR | gdal.OF_READONLY, allowed_drivers=["GPKG"])
    if source is None or source.GetDriver().ShortName != "GPKG":
        raise Refusal("SCHEMA_UNSUPPORTED")
    layer = source.GetLayerByName(dataset["layer"])
    if layer is None:
        raise Refusal("SCHEMA_UNSUPPORTED")
    ref, crs = normalized_crs(layer)
    fields = layer.GetLayerDefn()
    level_rule, dir_rule, cost_rule = (args[key] for key in ("levels", "direction", "cost"))
    required = [dataset["idField"], level_rule["levelField"], dir_rule["field"],
                level_rule["bridgeField"], level_rule["tunnelField"], cost_rule["speedField"]]
    if any(fields.GetFieldIndex(name) < 0 for name in required if name is not None):
        raise Refusal("SCHEMA_UNSUPPORTED")
    if fields.GetFieldDefn(fields.GetFieldIndex(dataset["idField"])).GetType() != ogr.OFTString:
        raise Refusal("SCHEMA_UNSUPPORTED")
    rule_fields = [level_rule[key] for key in ("levelField", "bridgeField", "tunnelField")] + [dir_rule["field"]]
    for name in rule_fields:
        if name is not None and fields.GetFieldDefn(fields.GetFieldIndex(name)).GetType() not in (ogr.OFTString, ogr.OFTInteger, ogr.OFTInteger64):
            raise Refusal("SCHEMA_UNSUPPORTED")
    speed_field = cost_rule["speedField"]
    if speed_field is not None and fields.GetFieldDefn(fields.GetFieldIndex(speed_field)).GetType() not in (ogr.OFTInteger, ogr.OFTInteger64, ogr.OFTReal):
        raise Refusal("COST_INVALID")
    parts, ids = [], set()
    vertices = 0
    for feature in layer:
        if len(ids) >= limits["maxFeatures"]:
            raise Refusal("LIMIT_EXCEEDED")
        ident = feature.GetField(dataset["idField"])
        if not isinstance(ident, str) or not SOURCE_ID.fullmatch(ident) or ident in ids:
            raise Refusal("INVALID_GEOMETRY", ident if isinstance(ident, str) else "")
        ids.add(ident)
        level = level_rule["valueMap"].get(str(feature.GetField(level_rule["levelField"])))
        if level is None:
            raise Refusal("LEVEL_UNKNOWN", ident)
        for name, sign in (("bridgeField", 1), ("tunnelField", -1)):
            if (field := level_rule[name]) is None:
                continue
            flag = str(feature.GetField(field))
            if flag not in ("0", "1") or flag == "1" and int(level) * sign <= 0:
                raise Refusal("LEVEL_UNKNOWN", ident)
        direction = dir_rule["valueMap"].get(str(feature.GetField(dir_rule["field"])))
        if direction is None:
            raise Refusal("DIRECTION_UNKNOWN", ident)
        speed = 1.0
        if speed_field is not None and direction != "CLOSED":
            speed = feature.GetField(speed_field)
            if not isinstance(speed, (float, int)) or not math.isfinite(speed) or speed <= 0:
                raise Refusal("COST_INVALID", ident)
            speed = speed / 3.6 if cost_rule["speedUnit"] == "km/h" else speed
            if speed <= 0:
                raise Refusal("COST_INVALID", ident)
        geom = feature.GetGeometryRef()
        if geom is None or geom.IsEmpty() or geom.Is3D() or geom.IsMeasured():
            raise Refusal("INVALID_GEOMETRY", ident)
        geom_type = geom.GetGeometryType()
        if geom_type == ogr.wkbLineString:
            lines = [geom]
        elif geom_type == ogr.wkbMultiLineString:
            lines = [geom.GetGeometryRef(i) for i in range(geom.GetGeometryCount())]
        else:
            raise Refusal("INVALID_GEOMETRY", ident)
        for i, line in enumerate(lines):
            count = line.GetPointCount()
            vertices += count
            if vertices > limits["maxVertices"]:
                raise Refusal("LIMIT_EXCEEDED")
            points = [(x or 0.0, y or 0.0) for x, y in line.GetPoints()]
            if count < 2 or any(not math.isfinite(v) or abs(v) > MAX_COORDINATE for xy in points for v in xy):
                raise Refusal("INVALID_GEOMETRY", ident)
            if any(a == b for a, b in zip(points, points[1:])):
                raise Refusal("INVALID_GEOMETRY", ident)
            geometry = QgsGeometry.fromPolylineXY([QgsPointXY(*xy) for xy in points])
            length = geometry.length()
            if not geometry.isSimple() or not math.isfinite(length) or length <= 0:
                raise Refusal("INVALID_GEOMETRY", ident)
            cost = length / speed
            if not math.isfinite(cost) or cost <= 0:
                raise Refusal("COST_INVALID", ident)
            parts.append(Part(ident, i, points, geometry, length, level, direction, cost))
    if not parts:
        raise Refusal("INVALID_GEOMETRY")
    return sorted(parts, key=lambda part: (part.source_id, part.index)), ref, crs, len(ids)


def validate_topology(parts, cap):
    """Verify that every same-level contact is an exact endpoint of both parts."""
    indexes = {}
    checks = 0
    for i, part in enumerate(parts):
        index = indexes.get(part.level)
        if index is None:
            index = indexes[part.level] = QgsSpatialIndex()
        for previous in sorted(index.intersects(part.geom.boundingBox())):
            checks += 1
            if checks > cap:
                raise Refusal("LIMIT_EXCEEDED")
            other = parts[previous]
            if not part.geom.intersects(other.geom):
                continue
            hit = part.geom.intersection(other.geom)
            common = {part.points[0], part.points[-1]} & {other.points[0], other.points[-1]}
            if hit.lastError() or hit.isEmpty():
                raise Refusal("AMBIGUOUS_TOPOLOGY", part.source_id, other.source_id)
            if hit.wkbType() == Qgis.WkbType.Point:
                points = [hit.asPoint()]
            elif hit.wkbType() == Qgis.WkbType.MultiPoint:
                points = hit.asMultiPoint()
            else:
                raise Refusal("AMBIGUOUS_TOPOLOGY", part.source_id, other.source_id)
            if not points or any((p.x(), p.y()) not in common for p in points):
                raise Refusal("AMBIGUOUS_TOPOLOGY", part.source_id, other.source_id)
        feature = QgsFeature(i)
        feature.setGeometry(part.geom)
        if not index.addFeature(feature):
            raise Refusal("QC_FAILED")
    return checks


def graph_rows(parts, rules):
    graph = nx.MultiDiGraph()
    limits = rules["limits"]
    precision = rules["topology"]["coordinatePrecisionM"]
    unit = rules["cost"]["unit"]
    nodes, arcs, mapping = {}, [], []

    def endpoint(xy, part):
        key = (part.level, *(round(v / precision) for v in xy))
        if key not in nodes:
            if len(nodes) >= limits["maxNodes"]:
                raise Refusal("LIMIT_EXCEEDED")
            ident = "n" + digest(key)
            nodes[key] = (ident, xy)
            graph.add_node(ident, x_m=xy[0], y_m=xy[1], level_key=part.level)
        ident, saved = nodes[key]
        if xy != saved:
            raise Refusal("AMBIGUOUS_TOPOLOGY", part.source_id)
        return ident

    for part in parts:
        if part.direction == "CLOSED":
            continue
        start = endpoint(part.points[0], part)
        end = endpoint(part.points[-1], part)
        for direction in (("FWD", "REV") if part.direction == "BOTH" else (part.direction,)):
            if len(arcs) >= limits["maxArcs"]:
                raise Refusal("LIMIT_EXCEEDED")
            forward = direction == "FWD"
            u, v = (start, end) if forward else (end, start)
            arc = "a" + digest([part.source_id, part.index, 0, direction])
            lineage = dict(arc_id=arc, source_id=part.source_id, part_index=part.index, segment_index=0, direction=direction)
            row = dict(**lineage, u=u, v=v, parallel_key=arc, level_from=part.level, level_to=part.level,
                       is_connector=0, length_m=part.length, cost=part.cost, cost_unit=unit)
            points = part.points if forward else part.points[::-1]
            arcs.append((row, points))
            mapping.append((dict(**lineage, start_fraction=0.0, end_fraction=1.0, original_length_m=part.length,
                                 snap_displacement_m=0.0), None))
            graph.add_edge(u, v, key=arc)
    if not arcs:
        raise Refusal("INVALID_GEOMETRY")
    weak = sorted(sorted(group) for group in nx.weakly_connected_components(graph))
    strong = sorted(sorted(group) for group in nx.strongly_connected_components(graph))
    for name, groups in (("weak", weak), ("strong", strong)):
        for i, group in enumerate(groups, 1):
            for node in group:
                graph.nodes[node][name + "_component_id"] = f"{name}-{i}"
    point_rows = []
    for ident, attrs in sorted(graph.nodes(data=True)):
        row = dict(node_id=ident, **attrs, degree_in=graph.in_degree(ident), degree_out=graph.out_degree(ident))
        point_rows.append((row, [(attrs["x_m"], attrs["y_m"])]))
    counts = dict(nodes=len(point_rows), arcs=len(arcs), weak_components=len(weak), strong_components=len(strong), turns=0)
    pairs = {(row["u"], row["v"]) for row, points in arcs}
    qc = dict(dangling_nodes=sum(len(set(graph.predecessors(node)) | set(graph.successors(node))) == 1
                                and not graph.has_edge(node, node) for node in graph),
              disconnected=len(weak) > 1, parallel_arcs=len(arcs) - len(pairs),
              self_loop_arcs=sum(row["u"] == row["v"] for row, points in arcs),
              closed_parts=sum(part.direction == "CLOSED" for part in parts),
              open_parts=sum(part.direction != "CLOSED" for part in parts))
    return dict(nodes=point_rows, arcs=arcs, turns=[], source_map=mapping), counts, qc


def store_graph(path, ref, tables):
    storage = ogr.GetDriverByName("GPKG").CreateDataSource(str(path))
    fields = {"integer": ogr.OFTInteger, "real": ogr.OFTReal, "text": ogr.OFTString}
    shapes = {"Point": ogr.wkbPoint, "LineString": ogr.wkbLineString, None: ogr.wkbNone}
    try:
        storage.StartTransaction()
        for name, rows in tables.items():
            spec = CONTRACT["tables"][name]
            shape = shapes[spec["geometry"]]
            frame = ref if shape != ogr.wkbNone else None
            layer = storage.CreateLayer(name, frame, shape, options=["SPATIAL_INDEX=NO"] if frame else [])
            for key, kind in spec["fields"].items():
                definition = ogr.FieldDefn(key, fields[kind])
                definition.SetNullable(False)
                if key == spec["key"]:
                    definition.SetUnique(True)
                layer.CreateField(definition)
            for row, points in rows:
                feature = ogr.Feature(layer.GetLayerDefn())
                assert set(row) == set(spec["fields"])
                for key, value in row.items():
                    feature.SetField(key, value)
                if points is not None:
                    geom = ogr.Geometry(shape)
                    for point in points:
                        geom.AddPoint_2D(*point)
                    feature.SetGeometry(geom)
                layer.CreateFeature(feature)
        storage.CommitTransaction()
    finally:
        storage = None


def read_graph(path, tables, crs):
    """Check physical schema and every persisted row, endpoint and direction."""
    storage = gdal.OpenEx(str(path), gdal.OF_VECTOR | gdal.OF_READONLY, allowed_drivers=["GPKG"])
    if storage is None or {layer.GetName() for layer in storage} != set(tables):
        raise Refusal("QC_FAILED")
    field_types = {"integer": ogr.OFTInteger, "real": ogr.OFTReal, "text": ogr.OFTString}
    geometry_types = {"Point": ogr.wkbPoint, "LineString": ogr.wkbLineString, None: ogr.wkbNone}
    topology = nx.MultiDiGraph()
    node_rows = {}
    for name, expected in tables.items():
        layer = storage.GetLayerByName(name)
        spec = CONTRACT["tables"][name]
        definition = layer.GetLayerDefn()
        types = {field.GetName(): field.GetType() for field in
                 (definition.GetFieldDefn(i) for i in range(definition.GetFieldCount()))}
        if types != {key: field_types[value] for key, value in spec["fields"].items()}:
            raise Refusal("QC_FAILED")
        if layer.GetGeomType() != geometry_types[spec["geometry"]]:
            raise Refusal("QC_FAILED")
        if spec["geometry"] and normalized_crs(layer)[1] != crs:
            raise Refusal("QC_FAILED")
        if layer.GetFeatureCount() != len(expected):
            raise Refusal("QC_FAILED")
        expected_rows = {row[spec["key"]]: (row, points) for row, points in expected}
        for feature in layer:
            key = feature.GetField(spec["key"])
            saved = expected_rows.pop(key, None)
            if saved is None:
                raise Refusal("QC_FAILED")
            row, points = saved
            if any(feature.GetField(field) != value for field, value in row.items()):
                raise Refusal("QC_FAILED")
            geometry = feature.GetGeometryRef()
            if points is None and geometry is not None or points is not None and (geometry is None or geometry.GetPoints() != points):
                raise Refusal("QC_FAILED")
            if name == "nodes":
                topology.add_node(key)
                node_rows[key] = feature.GetField("degree_in"), feature.GetField("degree_out")
            elif name == "arcs":
                topology.add_edge(feature.GetField("u"), feature.GetField("v"), key=key)
        if expected_rows:
            raise Refusal("QC_FAILED")
    storage = None
    if (set(topology) != set(node_rows)
        or any((topology.in_degree(node), topology.out_degree(node)) != degrees
               for node, degrees in node_rows.items())):
        raise Refusal("QC_FAILED")
    return dict(nodes=len(topology), arcs=topology.number_of_edges(),
                weak_components=nx.number_weakly_connected_components(topology),
                strong_components=nx.number_strongly_connected_components(topology), turns=0)


def build(job, backend):
    rules = job["rules"]
    limits = rules["limits"]
    signal.signal(signal.SIGXFSZ, signal.SIG_IGN)
    resource.setrlimit(resource.RLIMIT_FSIZE, (limits["maxOutputBytes"], limits["maxOutputBytes"]))
    parts, ref, crs, features = sources(job)
    checks = validate_topology(parts, limits["maxIntersectionChecks"])
    tables, counts, graph_qc = graph_rows(parts, rules)
    graph, qc, manifest = (Path("out") / CONTRACT["files"][key] for key in ("graph", "qc", "manifest"))
    store_graph(graph, ref, tables)
    if read_graph(graph, tables, crs) != counts:
        raise Refusal("QC_FAILED")
    if graph_qc["open_parts"] + graph_qc["closed_parts"] != len(parts) or len(tables["source_map"]) != counts["arcs"]:
        raise Refusal("QC_FAILED")
    if len(tables["arcs"]) != sum(2 if p.direction == "BOTH" else int(p.direction != "CLOSED") for p in parts):
        raise Refusal("QC_FAILED")
    turns = rules["turns"]["status"]
    limitations = ["PRENODED_NO_SNAP", "STATIC_PLANAR_COST"]
    if turns == "UNKNOWN":
        limitations.append("TURN_RULES_UNKNOWN")
    qc_summary = dict(structural="PASS", scientific="UNVERIFIED", weak_components=counts["weak_components"],
                      strong_components=counts["strong_components"], dangling_nodes=graph_qc["dangling_nodes"],
                      disconnected=graph_qc["disconnected"], limitations=limitations)
    write_json(qc, dict(**qc_summary, counts=counts, readback=True, source_features=features,
                        source_parts=len(parts), intersection_checks=checks,
                        **{k:v for k,v in graph_qc.items() if k not in qc_summary}))
    source = job["dataset"]
    contents = dict(
        schema_id=CONTRACT["schema_id"], schema_version=CONTRACT["schema_version"],
        graph_model=CONTRACT["graph_model"],
        files=dict(graph=identity(graph), qc=identity(qc)),
        source=dict(path=source["path"], layer=source["layer"], id_field=source["idField"], sha256=job["sourceHash"],
                    license_ref=source["licenseRef"], acquired_at=source["acquiredAt"], source_url=source["sourceUrl"],
                    original_sha256=source.get("sourceSha256")),
        crs=crs, counts=counts,
        topology=dict(mode="PRENODED", snap_tolerance_m=0, coordinate_precision_m=rules["topology"]["coordinatePrecisionM"],
                      level_rule_hash=digest(rules["levels"]), direction_rule_hash=digest(rules["direction"]),
                      source_mapping_hash=digest([row for row, _ in tables["source_map"]])),
        cost_model=dict(id="planar_" + rules["cost"]["metric"], metric=rules["cost"]["metric"], unit=rules["cost"]["unit"],
                        interpolation="uniform_per_arc", rules_hash=digest(rules["cost"])),
        turn_policy=dict(status=turns, restriction_count=0, table_hash=digest([]), u_turn="ALLOW", supported_form="VIA_NODE_STATIC"),
        backend=backend, rules=rules, rules_sha256=digest(rules),
        validation=dict(structural="PASS", scientific="UNVERIFIED", limitations=limitations),
        receipt=job["receipt"],
    )
    key = {field: contents[field] for field in CONTRACT["graph_id_fields"] if field not in ("source_sha256", "files")}
    key.update(source_sha256=job["sourceHash"], files={name: {k:v for k,v in info.items() if k != "path"}
                                                     for name, info in contents["files"].items()})
    graph_id = "sha256:" + digest(key)
    write_json(manifest, dict(graph_id=graph_id, **contents))
    files = [identity(path) for path in (graph, qc, manifest)]
    if sum(entry["bytes"] for entry in files) > limits["maxOutputBytes"]:
        raise Refusal("LIMIT_EXCEEDED")
    return dict(status="ok", networkx=backend["graph"]["version"], graph_id=graph_id, qc=qc_summary,
                artifacts=[dict(name=entry["path"],sha256=entry["sha256"],bytes=entry["bytes"]) for entry in files])


if __name__ == "__main__":
    app = QgsApplication([], False)
    app.initQgis()
    try:
        backend = version()
        if sys.argv[1:] == ["--probe"]:
            result = dict(status="ready", networkx=backend["graph"]["version"])
        else:
            result = build(json.loads(Path("job.json").read_text()), backend)
    except Refusal as error:
        result = dict(status="error", code=error.code, feature_ids=error.feature_ids)
    except Exception:
        result = dict(status="error", code="QC_FAILED", feature_ids=[])
    print(json.dumps(result, separators=(",", ":"), allow_nan=False), flush=True)
