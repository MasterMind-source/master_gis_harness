"""Negative generator checks use real declarations without editing the workspace."""
from pathlib import Path
import json
import sys
import unittest

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / 'scripts'))
from capabilities import audit


class CapabilityTests(unittest.TestCase):
    def test_declaration_refusals(self):
        for change in [
            {'id': 'gis-other'}, {'capabilities': []}, {'artifactKinds': ['png']},
            {'receiptVersion': 1}, {'permissions': {'delivery': ['pointcloud.surface']}},
            {'permissions': {'preview': ['unknown']}}, {'permissions': {'batchRead': ['pointcloud.surface']}},
            {'permissions': {'admin': ['pointcloud.surface']}},
        ]:
            with self.subTest(change=change):
                package = json.loads((root.parent / 'pointcloud-surface/package.json').read_text())
                package['dshGis'].update(change)
                with self.assertRaises(ValueError):
                    audit(package, ['pointcloud.surface'], {})

    def test_duplicate_owner_and_unreviewed_version(self):
        package = json.loads((root.parent / 'pointcloud-surface/package.json').read_text())
        rows = {}
        audit(package, ['pointcloud.surface'], rows)
        with self.assertRaises(ValueError):
            audit(package, ['pointcloud.surface'], rows)
        package['version'] = 'future'
        with self.assertRaises(ValueError):
            audit(package, ['pointcloud.surface'], {})

    def test_composite_grants_and_legacy_sibling(self):
        package = json.loads((root.parent / 'raster-algebra/package.json').read_text())
        tools = ['raster.algebra', 'raster.mask_reclass']
        rows = {}
        audit(package, tools, rows)
        self.assertEqual([rows[name]['receiptVersion'] for name in tools], [2, 1])
        for invalid in ['atlas', None]:
            package['dshGis']['capabilities'][0]['composite'] = invalid
            with self.assertRaises(ValueError):
                audit(package, tools, {})
