"""Compute threshold-bounded directed node access on a verified read-only graph."""
from collections import defaultdict
from contextlib import closing
from hashlib import sha256
import json
import math
from pathlib import Path
import platform
import re
import resource
import sqlite3
import sys

INPUT = Path("/input")
IDENTITY_FIELDS = ("schema_id", "schema_version", "crs", "graph_model", "topology", "cost_model",
                   "turn_policy", "backend", "rules_sha256", "counts")
FILE_NAMES = {"graph": "graph.gpkg", "qc": "qc.json"}
COST_MODELS = {"m": ("length", "planar_length"), "s": ("time", "planar_time")}


class Rejected(ValueError):
    pass


def check(condition, code="GRAPH_SCHEMA_UNSUPPORTED"):
    if not condition:
        raise Rejected(code)


def unique_object(items):
    obj = dict(items)
    check(len(obj) == len(items))
    return obj


def reject_constant(_value):
    raise Rejected("GRAPH_SCHEMA_UNSUPPORTED")


def read(name):
    with (INPUT / name).open(encoding="utf-8") as stream:
        return json.load(stream, object_pairs_hook=unique_object, parse_constant=reject_constant)


def digest(value):
    wire = json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
    return sha256(wire.encode()).hexdigest()


def identifier(value):
    return type(value) is str and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,127}", value)


def hex_digest(value):
    return type(value) is str and re.fullmatch("[0-9a-f]{64}", value)


def bounded(value):
    return type(value) is str and 0 < len(value) <= 512 and value.isprintable()


def manifest_info(req, limits):
    doc = read("manifest.json")
    check(doc["schema_id"] == "gis-harness/network-graph" and doc["schema_version"] == "1.0"
          and doc["graph_model"] == "DIRECTED_MULTIGRAPH_ARCS" and doc["topology"]["mode"] == "PRENODED"
          and type(doc["topology"]["snap_tolerance_m"]) in (int, float)
          and doc["topology"]["snap_tolerance_m"] == 0)
    files = doc["files"]
    check(files.keys() == FILE_NAMES.keys())
    for role, name in FILE_NAMES.items():
        file = files[role]
        check(file.keys() == {"path", "bytes", "sha256"} and file["path"] == name
              and type(file["bytes"]) is int and hex_digest(file["sha256"]))
        check(req["files"][role] == file, "GRAPH_HASH_MISMATCH")
    source = doc["source"]
    check(hex_digest(source["sha256"]) and bounded(source["license_ref"]) and bounded(source["source_url"]))
    check(digest(doc["rules"]) == doc["rules_sha256"], "GRAPH_HASH_MISMATCH")
    identity = {key: doc[key] for key in IDENTITY_FIELDS}
    identity["source_sha256"] = source["sha256"]
    identity["files"] = {role: {k: spec[k] for k in ("sha256", "bytes")} for role, spec in files.items()}
    check(doc["graph_id"] == "sha256:" + digest(identity), "GRAPH_HASH_MISMATCH")
    counts = doc["counts"]
    check(all(type(counts[key]) is int and counts[key] >= 0 for key in ("nodes", "arcs", "turns")))
    check(type(req["max_visited_nodes"]) is int and 1 <= req["max_visited_nodes"] <= limits["nodes"],
          "LIMIT_EXCEEDED")
    check(counts["nodes"] <= min(req["max_visited_nodes"], limits["nodes"])
          and counts["arcs"] <= limits["arcs"], "LIMIT_EXCEEDED")
    check(counts["nodes"] > 0)
    qc = read("qc.json")
    check(qc["counts"] == counts and qc["readback"] is True and qc["structural"] == "PASS"
          and doc["validation"]["structural"] == "PASS", "GRAPH_QC_FAILED")
    turn = doc["turn_policy"]
    if turn["status"] == "UNKNOWN":
        raise Rejected("TURN_RULES_UNKNOWN")
    check(turn["status"] == "EXPLICIT_NONE_DECLARED" and turn["u_turn"] == "ALLOW"
          and turn["restriction_count"] == counts["turns"] == 0
          and turn["table_hash"] == digest([])
          and doc["rules"]["turns"]["status"] == "EXPLICIT_NONE_DECLARED", "TURN_RESTRICTIONS_UNSUPPORTED")
    cost_model = doc["cost_model"]
    unit = cost_model["unit"]
    check(unit in COST_MODELS, "UNIT_MISMATCH")
    metric, profile_id = COST_MODELS[unit]
    check(cost_model["metric"] == metric and cost_model["id"] == profile_id
          and all(item["unit"] == unit for item in req["thresholds"]), "UNIT_MISMATCH")
    crs = doc["crs"]
    authority = re.fullmatch(r"EPSG:([1-9][0-9]{1,7})", crs["authority"])
    check(authority and crs["axis_order"] == "xy" and crs["linear_unit"] == "m"
          and crs["measurement"] == "projected_planar" and hex_digest(crs["wkt_sha256"]), "UNIT_MISMATCH")
    return doc, int(authority[1]), unit


def load_graph(db, manifest, epsg, unit, limits):
    db.execute("PRAGMA trusted_schema=OFF")
    db.execute("PRAGMA query_only=ON")
    db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, limits["jsonBytes"])
    check(db.execute("PRAGMA application_id").fetchone() == (1196444487,))
    main_tables = {row[1] for row in db.execute("PRAGMA main.table_list") if row[2] == "table"}
    check({"nodes", "arcs", "turns", "source_map", "gpkg_geometry_columns", "gpkg_spatial_ref_sys"} <= main_tables)
    geometry = db.execute("""SELECT table_name, geometry_type_name, srs_id, z, m
        FROM gpkg_geometry_columns WHERE table_name IN ('arcs','nodes') ORDER BY table_name LIMIT 3""").fetchall()
    check(geometry == [("arcs", "LINESTRING", epsg, 0, 0), ("nodes", "POINT", epsg, 0, 0)])
    srs = db.execute("""SELECT organization, organization_coordsys_id, definition
        FROM gpkg_spatial_ref_sys WHERE srs_id=? LIMIT 2""", (epsg,)).fetchall()
    check(len(srs) == 1 and isinstance(srs[0][0], str) and srs[0][0].upper() == "EPSG"
          and srs[0][1] == epsg and isinstance(srs[0][2], str)
          and re.match(r"(?:PROJCS|PROJCRS|PROJECTEDCRS)\s*\[", srs[0][2]), "UNIT_MISMATCH")
    check(db.execute("SELECT 1 FROM turns LIMIT 1").fetchone() is None, "TURN_RESTRICTIONS_UNSUPPORTED")
    counts = manifest["counts"]
    nodes = {}
    for node, level, x, y in db.execute("SELECT node_id, level_key, x_m, y_m FROM nodes LIMIT ?", (counts["nodes"] + 1,)):
        check(identifier(node) and bounded(level) and node not in nodes, "GRAPH_QC_FAILED")
        check(all(type(coord) in (int, float) and math.isfinite(coord) for coord in (x, y)), "GRAPH_QC_FAILED")
        nodes[node] = level
    check(len(nodes) == counts["nodes"], "GRAPH_QC_FAILED")
    source_map = {}
    for aid, source, part, segment, direction in db.execute(
            "SELECT arc_id, source_id, part_index, segment_index, direction FROM source_map LIMIT ?", (counts["arcs"] + 1,)):
        check(identifier(aid) and aid not in source_map, "GRAPH_QC_FAILED")
        source_map[aid] = source, part, segment, direction
    check(len(source_map) == counts["arcs"], "GRAPH_QC_FAILED")
    arcs = defaultdict(dict)
    seen = set()
    for aid, u, v, key, source, part, segment, direction, lev_from, lev_to, conn, length, cost, cost_unit in db.execute(
            """SELECT arc_id,u,v,parallel_key,source_id,part_index,segment_index,direction,level_from,level_to,
               is_connector,length_m,cost,cost_unit FROM arcs LIMIT ?""", (counts["arcs"] + 1,)):
        check(identifier(aid) and identifier(key) and bounded(source) and aid not in seen, "GRAPH_QC_FAILED")
        check(u in nodes and v in nodes and key not in arcs[u, v]
              and nodes[u] == lev_from == lev_to == nodes[v] and conn == 0, "GRAPH_QC_FAILED")
        check(direction in ("FWD", "REV") and type(part) is int and type(segment) is int and 0 <= part and 0 <= segment
              and source_map.get(aid) == (source, part, segment, direction), "GRAPH_QC_FAILED")
        check(type(length) in (int, float) and 0 < length <= limits["costPerArc"], "COST_INVALID")
        check(type(cost) in (int, float) and math.isfinite(cost) and cost <= limits["costPerArc"], "COST_INVALID")
        check(cost >= 0, "NEGATIVE_WEIGHT")
        check(cost_unit == unit and (unit != "m" or cost == length), "UNIT_MISMATCH")
        arcs[u, v][key] = float(cost)
        seen.add(aid)
    check(len(seen) == counts["arcs"], "GRAPH_QC_FAILED")
    return nodes, arcs


def verify_distances(graph, facility, distances, cutoff):
    """Check closure under every affordable arc and a cost witness from the facility."""
    check(distances.get(facility) == 0 and all(0 <= cost <= cutoff for cost in distances.values()),
          "GRAPH_QC_FAILED")
    witnessed = {facility}
    pending = [facility]
    while pending:
        node = pending.pop()
        for other, arcs in graph[node].items():
            for arc in arcs.values():
                proposal = distances[node] + arc["cost"]
                if proposal > cutoff:
                    continue
                status = distances.get(other)
                check(status is not None and status <= proposal, "GRAPH_QC_FAILED")
                if status == proposal and other not in witnessed:
                    witnessed.add(other)
                    pending.append(other)
    check(len(witnessed) == len(distances), "GRAPH_QC_FAILED")


def reachable_fractions(graph, distances, cutoff, inbound, max_rows):
    """Return one interval per directed arc in original orientation."""
    rows = []
    for start, end, key, cost in graph.edges(keys=True, data="cost"):
        if start not in distances or distances[start] > cutoff:
            continue
        remaining = cutoff - distances[start]
        if cost == 0 or remaining >= cost:
            fraction = 1.0
        else:
            fraction = remaining / cost
        if fraction > 0 and (not inbound or 1 - fraction < 1):
            check(len(rows) < max_rows, "LIMIT_EXCEEDED")
            rows.append(dict(u=end if inbound else start, v=start if inbound else end, parallel_key=key,
                             start_fraction=1 - fraction if inbound else 0,
                             end_fraction=1 if inbound else fraction))
    return sorted(rows, key=lambda row: (row["u"], row["v"], row["parallel_key"]))


def access(nx, req, limits):
    check(type(req["max_output_nodes"]) is int and 1 <= req["max_output_nodes"] <= limits["nodes"],
          "LIMIT_EXCEEDED")
    thresholds = [item["value"] for item in req["thresholds"]]
    check(0 < len(thresholds) <= limits["thresholds"]
          and all(type(cost) in (int, float) and 0 < cost <= limits["thresholdCost"] for cost in thresholds)
          and len(set(thresholds)) == len(thresholds), "THRESHOLD_INVALID")
    doc, epsg, unit = manifest_info(req, limits)
    with closing(sqlite3.connect((INPUT / "graph.gpkg").as_uri() + "?mode=ro&immutable=1", uri=True)) as con:
        nodes, arcs = load_graph(con, doc, epsg, unit, limits)
    facility = req["facility"]
    check(facility in nodes, "FACILITY_UNKNOWN")
    graph = nx.MultiDiGraph()
    graph.add_nodes_from(sorted(nodes))
    for (u, v), parallel in sorted(arcs.items()):
        for key, cost in sorted(parallel.items()):
            graph.add_edge(u, v, key=key, cost=cost)
    components = nx.number_weakly_connected_components(graph)
    check(type(doc["counts"]["weak_components"]) is int and components == doc["counts"]["weak_components"],
          "GRAPH_QC_FAILED")
    direction = req["direction"]
    check(direction in ("OUTBOUND", "INBOUND"))
    traversal = graph if direction == "OUTBOUND" else graph.reverse(copy=False)
    cutoff = max(thresholds)
    distances = nx.single_source_dijkstra_path_length(traversal, facility, cutoff=cutoff, weight="cost")
    check(len(distances) <= req["max_output_nodes"], "LIMIT_EXCEEDED")
    verify_distances(traversal, facility, distances, cutoff)
    reachable = [dict(node_id=node_id, cost=cost) for node_id, cost in
                 sorted(distances.items(), key=lambda item: (item[1], item[0]))]
    edges = {}
    mode = req.get("edges", "NONE")
    check(mode in ("NONE", "FRACTIONS"))
    if mode == "FRACTIONS":
        check(doc.get("cost_model", {}).get("interpolation") == "uniform_per_arc", "UNIT_MISMATCH")
        max_rows = limits["nodes"]
        # Bound the complete set across all thresholds.
        bands = []
        for threshold in thresholds:
            rows = reachable_fractions(traversal, distances, threshold, direction == "INBOUND", max_rows)
            max_rows -= len(rows)
            bands.append(dict(value=threshold, arcs=rows))
        edges["edge_intervals"] = bands
    return dict(status="ok", graph_id=doc["graph_id"], source_sha256=doc["source"]["sha256"],
                source_license=doc["source"]["license_ref"], source_url=doc["source"]["source_url"],
                crs=doc["crs"]["authority"], nodes=reachable, weak_components=components,
                graph_nodes=len(nodes), graph_arcs=doc["counts"]["arcs"], unit=unit, **edges)


def networkx_version(nx, profile):
    release = getattr(nx, "__version__", None)
    check(isinstance(release, str) and re.fullmatch(profile["networkxReleasePattern"], release),
          "BACKEND_UNAVAILABLE")
    return release


def main():
    profile = json.loads(Path(__file__).with_name("backend-profile.json").read_text())
    limits = profile["limits"]
    _, as_hard = resource.getrlimit(resource.RLIMIT_AS)
    as_limit = limits["addressSpaceBytes"]
    if as_hard != resource.RLIM_INFINITY:
        as_limit = min(as_limit, as_hard)
    for key, value in ((resource.RLIMIT_AS, as_limit), (resource.RLIMIT_CPU, limits["cpuSeconds"]),
                       (resource.RLIMIT_CORE, 0), (resource.RLIMIT_FSIZE, 0)):
        resource.setrlimit(key, (value, value))
    sys.path.insert(0, "/runtime")
    try:
        import networkx as nx
        release = networkx_version(nx, profile)
        check(platform.python_version() == profile["python"]
              and sqlite3.sqlite_version == profile["sqlite"], "BACKEND_UNAVAILABLE")
        if Path("/runtime").exists():
            check(Path(nx.__file__).resolve() == Path("/runtime/networkx/__init__.py"), "BACKEND_UNAVAILABLE")
        if sys.argv[1:] == ["--probe"]:
            graph = nx.DiGraph()
            graph.add_weighted_edges_from([("A", "B", 2), ("B", "C", 3), ("A", "C", 9)])
            cutoff = nx.single_source_dijkstra_path_length
            check(cutoff(graph, "A", cutoff=4) == {"A": 0, "B": 2}
                  and cutoff(graph, "A", cutoff=5) == {"A": 0, "B": 2, "C": 5}
                  and cutoff(graph.reverse(copy=False), "C", cutoff=3) == {"C": 0, "B": 3},
                  "BACKEND_UNAVAILABLE")
            reply = dict(status="ready", python=platform.python_version(), sqlite=sqlite3.sqlite_version)
        else:
            reply = access(nx, read("request.json"), limits)
        reply["networkx"] = release
    except Rejected as error:
        reply = dict(status="error", code=str(error))
    except ImportError:
        reply = dict(status="error", code="BACKEND_UNAVAILABLE")
    except (KeyError, ValueError, TypeError, sqlite3.Error, UnicodeError, OSError, OverflowError, RecursionError):
        reply = dict(status="error", code="GRAPH_SCHEMA_UNSUPPORTED")
    wire = json.dumps(reply, separators=(",", ":"), ensure_ascii=True, allow_nan=False)
    if len(wire) + 1 > limits["stdoutBytes"]:
        wire = json.dumps(dict(status="error", code="LIMIT_EXCEEDED"))
    print(wire)


if __name__ == "__main__":
    main()
