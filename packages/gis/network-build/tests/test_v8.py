"""Verify topology reconstructed from an actual GeoPackage."""
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from backend import (Part, Refusal, graph_rows, normalized_crs, ogr, osr, read_graph, store_graph,
                     validate_topology, QgsGeometry, QgsPointXY)


def road(source, coordinates, direction="BOTH"):
    geometry = QgsGeometry.fromPolylineXY([QgsPointXY(*xy) for xy in coordinates])
    return Part(source, 0, coordinates, geometry, geometry.length(), "0", direction, geometry.length())


class NetworkBuildTest(unittest.TestCase):
    def test_reopened_geopackage_counts_and_rejects_changed_geometry(self):
        rules = {"topology": {"coordinatePrecisionM": 0.001}, "cost": {"unit": "m"},
                 "limits": {"maxNodes": 8, "maxArcs": 8}}
        parts = [road("main", [(500000, 1), (500002, 1)]),
                 road("branch", [(500002, 1), (500002, 3)], "FWD")]
        self.assertEqual(validate_topology(parts, 8), 1)
        tables, expected, _ = graph_rows(parts, rules)
        self.assertEqual((expected["nodes"], expected["arcs"], expected["strong_components"]), (3, 3, 2))
        ref = osr.SpatialReference()
        ref.ImportFromEPSG(32618)
        ref.SetAxisMappingStrategy(osr.OAMS_TRADITIONAL_GIS_ORDER)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "graph.gpkg"
            store_graph(path, ref, tables)
            with ogr.Open(str(path)) as db:
                _, crs = normalized_crs(db.GetLayerByName("nodes"))
            self.assertEqual(read_graph(path, tables, crs), expected)
            with ogr.Open(str(path), 1) as db:
                layer = db.GetLayerByName("arcs")
                feature = layer.GetNextFeature()
                feature.SetGeometry(ogr.CreateGeometryFromWkt("LINESTRING(500000 1,500002 2)"))
                layer.SetFeature(feature)
            with self.assertRaisesRegex(Refusal, "QC_FAILED"):
                read_graph(path, tables, crs)

    def test_unnoded_same_level_crossing_is_refused(self):
        parts = [road("east", [(0, 0), (4, 0)]), road("north", [(2, -2), (2, 2)])]
        with self.assertRaisesRegex(Refusal, "AMBIGUOUS_TOPOLOGY"):
            validate_topology(parts, 8)
