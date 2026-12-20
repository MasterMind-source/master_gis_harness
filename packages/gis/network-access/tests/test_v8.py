"""Exercise bounded network isochrones on a directed multigraph."""
from contextlib import closing
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

import networkx as nx

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
import backend


class NetworkAccessTest(unittest.TestCase):
    def test_directed_arc_intervals_use_original_orientation(self):
        doc = dict(graph_id="graph", cost_model={"interpolation": "uniform_per_arc"}, counts={"arcs": 3, "weak_components": 1}, crs={"authority": "EPSG:32618"},
                   source={"sha256": "hash", "license_ref": "fixture", "source_url": "fixture"})
        arcs = {("A", "B"): {"slow": 8, "fast": 2}, ("B", "C"): {"next": 4}}
        req = dict(facility="A", direction="OUTBOUND", edges="FRACTIONS", max_output_nodes=10,
                   thresholds=[{"value": 3, "unit": "s"}])
        limits = {"nodes": 10, "thresholds": 8, "thresholdCost": 100}
        with tempfile.TemporaryDirectory() as tmp, patch.object(backend, "INPUT", Path(tmp)), \
                patch.object(backend, "manifest_info", return_value=(doc, 32618, "s")), \
                patch.object(backend, "load_graph", return_value=(dict.fromkeys("ABC"), arcs)):
            with closing(sqlite3.connect(Path(tmp) / "graph.gpkg")) as db:
                db.execute("CREATE TABLE fixture (id)")
            reply = backend.access(nx, req, limits)
            self.assertEqual([(row["node_id"], row["cost"]) for row in reply["nodes"]], [("A", 0), ("B", 2)])
            edges = reply["edge_intervals"][0]["arcs"]
            self.assertEqual([(row["parallel_key"], row["end_fraction"]) for row in edges],
                             [("fast", 1), ("slow", 3/8), ("next", 1/4)])
            inbound = backend.access(nx, dict(req, facility="C", direction="INBOUND"), limits)
            self.assertEqual(inbound["edge_intervals"][0]["arcs"], [
                {"u": "B", "v": "C", "parallel_key": "next", "start_fraction": 1/4, "end_fraction": 1}])
            self.assertNotIn("edge_intervals", backend.access(nx, dict(req, edges="NONE"), limits))
            with self.assertRaisesRegex(backend.Rejected, "LIMIT_EXCEEDED"):
                backend.access(nx, dict(req, max_output_nodes=1), limits)
            doc["cost_model"]["interpolation"] = "unknown"
            with self.assertRaisesRegex(backend.Rejected, "UNIT_MISMATCH"):
                backend.access(nx, req, limits)

    def test_readback_rejects_omission_undercost_and_unwitnessed_zero_cycle(self):
        graph = nx.MultiDiGraph()
        graph.add_weighted_edges_from([("A", "B", 2), ("C", "D", 0), ("D", "C", 0)], weight="cost")
        for distances in ({"A": 0}, {"A": 0, "B": 1}, {"A": 0, "B": 2, "C": 0, "D": 0}):
            with self.subTest(distances=distances), self.assertRaisesRegex(backend.Rejected, "GRAPH_QC_FAILED"):
                backend.verify_distances(graph, "A", distances, 3)
        backend.verify_distances(graph, "A", {"A": 0, "B": 2}, 3)
        with self.assertRaisesRegex(backend.Rejected, "LIMIT_EXCEEDED"):
            backend.reachable_fractions(graph, {"A": 0, "B": 2}, 3, False, 0)
