"""Exercise directed route selection and reopened graph admission."""
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

import networkx as nx

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import backend


class NetworkRouteTest(unittest.TestCase):
    def test_route_cost_resolves_parallel_arcs_deterministically(self):
        def arc(identifier, u, v, cost):
            return dict(arc_id=identifier, parallel_key=identifier, u=u, v=v, cost=cost)
        arcs = {("A", "B"): {"late": arc("late", "A", "B", 2), "early": arc("early", "A", "B", 2)},
                ("B", "C"): {"on": arc("on", "B", "C", 1)}, ("A", "C"): {"slow": arc("slow", "A", "C", 12)}}
        doc = dict(graph_id="graph", counts={"arcs": 4}, crs={"authority": "EPSG:32618"},
                   source={"sha256": "hash", "license_ref": "fixture", "source_url": "fixture"})
        with tempfile.TemporaryDirectory() as tmp, patch.object(backend, "INPUT", Path(tmp)), \
                patch.object(backend, "manifest_info", return_value=(doc, 32618, "s")), \
                patch.object(backend, "load_graph", return_value=(dict.fromkeys("ABC"), arcs)):
            with closing(sqlite3.connect(Path(tmp) / "graph.gpkg")) as db:
                db.execute("CREATE TABLE fixture (id)")
            req = {"origin": "A", "destination": "C"}
            reply = backend.route(nx, req, {"routeArcs": 8})
            self.assertEqual(reply["nodes"], ["A", "B", "C"])
            self.assertEqual([row["arc_id"] for row in reply["arcs"]], ["early", "on"])
            self.assertEqual(json.loads(json.dumps(reply))["total_cost"], 3)
            with self.assertRaisesRegex(backend.Rejected, "NO_PATH"):
                backend.route(nx, {"origin": "C", "destination": "A"}, {"routeArcs": 8})

    def test_geographic_definition_cannot_claim_projected_metres(self):
        with closing(sqlite3.connect(":memory:")) as db:
            db.executescript("""
                PRAGMA application_id=1196444487;
                CREATE TABLE nodes (node_id, level_key, x_m, y_m);
                CREATE TABLE arcs (arc_id);
                CREATE TABLE turns (id);
                CREATE TABLE source_map (arc_id);
                CREATE TABLE gpkg_geometry_columns (table_name, geometry_type_name, srs_id, z, m);
                INSERT INTO gpkg_geometry_columns VALUES ('arcs','LINESTRING',4326,0,0), ('nodes','POINT',4326,0,0);
                CREATE TABLE gpkg_spatial_ref_sys (srs_id, organization, organization_coordsys_id, definition);
                INSERT INTO gpkg_spatial_ref_sys VALUES (4326,'EPSG',4326,'GEOGCS["WGS 84"]');
            """)
            with self.assertRaisesRegex(backend.Rejected, "UNIT_MISMATCH"):
                backend.load_graph(db, {}, 4326, "m", {"jsonBytes": 65536})

    def test_nonfinite_manifest_json_is_refused(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(backend, "INPUT", Path(tmp)):
            (Path(tmp) / "manifest.json").write_text('{"weight": NaN}')
            with self.assertRaisesRegex(backend.Rejected, "GRAPH_SCHEMA_UNSUPPORTED"):
                backend.read("manifest.json")
