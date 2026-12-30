"""Negative generator checks use real declarations without editing the workspace."""
from pathlib import Path
import json
import sys
import unittest

root = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(root / 'scripts'))
from capabilities import audit, audit_extensions


class CapabilityTests(unittest.TestCase):
    def test_only_cartography_can_grant_single_layout_delivery(self):
        package = json.loads((root.parent / 'map-production/package.json').read_text())
        data = package['dshGis']
        sibling, production = data['capabilities']
        tools = [sibling['tool'], production['tool']]
        for grant in [None, {'mode': 'bundle-typed-v2', 'file': 'layout.png'},
                      {'mode': 'single-v1', 'file': 'production.json'}, {**production['layoutDelivery'], 'extra': True}]:
            with self.subTest(grant=grant), self.assertRaisesRegex(ValueError, 'layout delivery'):
                caps = [sibling, dict(production, layoutDelivery=grant)]
                audit(dict(package, dshGis=dict(data, capabilities=caps)), tools, {})
        with self.assertRaisesRegex(ValueError, 'layout delivery'):
            audit(dict(package, dshGis=dict(data, permissions={'delivery': tools})), tools, {})
        sibling['layoutDelivery'] = production['layoutDelivery']
        with self.assertRaisesRegex(ValueError, 'layout delivery'):
            audit(package, tools, {})

    def test_geoai_planners_and_reviewed_execution_have_distinct_grants(self):
        package = json.loads((root.parent / 'geoai-lab/package.json').read_text())
        owners = {'gis-geoai-vision-guide', 'gis-geoai-tabular-ml'}
        tools = ['geoai.plan_hardware', 'geoai.run_python', 'geoai.scaffold_tabular', 'geoai.scaffold_vision']
        rows = {}
        audit_extensions(package, tools, rows, owners, 'gis-geoai-lab')
        self.assertEqual(rows['geoai.run_python']['permissions'], [])
        self.assertEqual(rows['geoai.run_python']['receiptVersion'], 2)
        for tool in set(tools) - {'geoai.run_python'}:
            self.assertEqual(rows[tool]['permissions'], ['readOnly'])
            self.assertEqual(rows[tool]['receiptVersion'], 0)
        package['requiresExplicitFreeCodeApproval'] = False
        with self.assertRaisesRegex(ValueError, 'separate approval'):
            audit_extensions(package, tools, {}, owners, 'gis-geoai-lab')
        package['requiresExplicitFreeCodeApproval'] = True
        package['dshGisExtensions']['gis-geoai-tabular-ml']['permissions']['batchRead'] = ['geoai.scaffold_tabular']
        with self.assertRaisesRegex(ValueError, 'GeoAI planning'):
            audit_extensions(package, tools, {}, owners, 'gis-geoai-lab')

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

    def test_native_cards_require_the_reviewed_tool_owner_format_and_no_grants(self):
        package = json.loads((root.parent / 'stat-interpolation/package.json').read_text())
        tool = 'spatial.interpolate'
        data = package['dshGis']
        rows = {}
        audit(package, [tool], rows)
        self.assertEqual(rows[tool], dict(id='gis-stat-interpolation', receiptVersion=2, profile='native-v2',
                                         version=package['version'], artifactKind='tiff', permissions=[]))
        cap, = data['capabilities']
        for change in [
            dict(capabilities=[dict(tool=tool)], receiptVersion=0, artifactKinds=[]),
            dict(capabilities=[dict(cap, profile='algebra')]),
            dict(capabilities=[dict(cap, artifactKind='json')], artifactKinds=['json']),
            dict(capabilities=[dict(cap, version='future')]),
            dict(permissions={'preview': [tool]}),
        ]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                audit(dict(package, dshGis={**data, **change}), [tool], {})
        with self.assertRaisesRegex(ValueError, 'unreviewed artifact'):
            audit(package, [tool], {}, extension=('gis-other', dict(data, id='gis-other')))
        with self.assertRaisesRegex(ValueError, 'unreviewed artifact'):
            audit(dict(package, dshGis=dict(data, capabilities=[dict(cap, tool='unknown')])), ['unknown'], {})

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


class WorkflowDeclarationTests(unittest.TestCase):
    def test_shared_package_contracts_cover_a_complete_owner(self):
        from workflow_contracts import package_workflows

        tool_groups = {
            'gis-geoai-lab': ['geoai.run_python'],
            'gis-geoai-vision-guide': ['geoai.plan_hardware', 'geoai.scaffold_vision'],
        }
        tools = sum(tool_groups.values(), [])
        names = tool_groups['gis-geoai-vision-guide']
        package = {'workflowContract': {
            name: {'toolName': name, 'resourceClass': 'standard'} for name in names
        }}
        static = dict(contracts=[], budgets=[dict(workload='standard', execution='host', cpuThreads=1)])
        contracts, budgets, _ = package_workflows(package, static, tools, 'gis-geoai-lab', tool_groups)
        self.assertEqual(set(contracts), set(names))
        self.assertEqual(budgets['geoai.plan_hardware']['execution'], 'host')
        del package['workflowContract']['geoai.plan_hardware']
        with self.assertRaisesRegex(ValueError, 'static tools'):
            package_workflows(package, static, tools, 'gis-geoai-lab', tool_groups)

    def test_exact_tool_and_non_training_resources(self):
        from workflow_contracts import package_workflows

        package = json.loads((root.parent / 'coordinate/package.json').read_text())
        package['workflowContract'] = {'vector.reproject': {
            'toolName': 'vector.reproject', 'resourceClass': 'vector_heavy',
        }}
        package['resourceBudget'] = {'workload': 'vector_heavy', 'cpuThreads': 1, 'training': False}
        static = dict(contracts=[], budgets=[])
        result, budgets, _ = package_workflows(package, static, ['vector.reproject'], 'gis-coordinate')
        self.assertEqual(set(result), {'vector.reproject'})
        self.assertEqual(budgets['vector.reproject']['cpuThreads'], 1)
        with self.assertRaisesRegex(ValueError, 'static tools'):
            package_workflows(package, static, ['vector.another'], 'gis-coordinate')
        package['resourceBudget']['training'] = True
        with self.assertRaisesRegex(ValueError, 'invalid non-training'):
            package_workflows(package, static, ['vector.reproject'], 'gis-coordinate')
