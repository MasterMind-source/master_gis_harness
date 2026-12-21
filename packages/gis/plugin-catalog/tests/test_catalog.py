"""Exercise catalog placement validation with temporary copies of the design inputs."""
import json
from pathlib import Path
import runpy
import sys
from tempfile import TemporaryDirectory
import unittest

package = Path(__file__).resolve().parents[1]
worktree = package.parents[2]
sys.path.insert(0, str(package / 'scripts'))
generate = runpy.run_path(str(package / 'scripts/generate-catalog.py'))['generate']


class CatalogTests(unittest.TestCase):
    def setUp(self):
        self.baseline = json.loads((package / 'catalog-baseline.json').read_text())
        self.extensions = json.loads((package / 'v8-extensions.json').read_text())

    def generate_copy(self, baseline_text=None):
        with TemporaryDirectory() as directory:
            baseline = Path(directory) / 'catalog-baseline.json'
            baseline.write_text(json.dumps(self.baseline) if baseline_text is None else baseline_text)
            baseline.with_name('v8-extensions.json').write_text(json.dumps(self.extensions))
            return generate(baseline, worktree)

    def test_source_totals_retain_foundation_and_deferred_cloud(self):
        catalog, _, _, remote, _, workflows, _, _, _, summary = self.generate_copy()
        foundation = json.loads((package.parent / 'bundle-manifest/packs/gis-pack-foundation.pack.json').read_text())
        self.assertEqual({entry['id'] for entry in catalog['entries'] if entry['source'] == 'core'},
                         set(foundation['plugins']) | {
                             'gis-qgis-studio', 'gis-qgis-layout-bridge', 'gis-ext-qgis-processing',
                             'gis-agent-plugin-creation', 'gis-vector-geometry', 'gis-vector-overlay',
                             'gis-vector-spatial-join', 'gis-vector-topology', 'gis-raster-io', 'gis-raster-grid',
                         })
        self.assertEqual(remote, ['gis-ext-earth-engine', 'gis-ext-ogc-processes'])
        self.assertEqual(summary, {
            'core': dict(entries=30, packages=28, tools=53, workflowContracts=43),
            'lib': dict(entries=88, packages=86, tools=104, workflowContracts=67),
            'cloud': dict(entries=2, packages=2, tools=1, workflowContracts=0),
        })
        tools = [tool for row in catalog['entries'] for tool in row['tools']]
        self.assertEqual(len(tools), 158)
        self.assertEqual(len(set(tools)), 158)
        self.assertEqual(len(workflows), 110)
        self.assertLessEqual(workflows.keys(), set(tools))

    def test_missing_and_unknown_sources_are_rejected(self):
        row = self.baseline['canonicalPlugins'][0]
        row.pop('source')
        with self.assertRaisesRegex(ValueError, f'missing or invalid catalog source: {row["id"]}'):
            self.generate_copy()
        row['source'] = 'lib'
        slot = self.extensions['extensions'][0]
        slot['source'] = 'local'
        with self.assertRaisesRegex(ValueError, f'missing or invalid catalog source: {slot["id"]}'):
            self.generate_copy()

    def test_duplicate_canonical_classifications_are_rejected(self):
        row = self.baseline['canonicalPlugins'][0]
        self.baseline['canonicalPlugins'].append(dict(row, source='core'))
        with self.assertRaisesRegex(ValueError, 'duplicate canonical ID'):
            self.generate_copy()
        self.baseline['canonicalPlugins'].pop()
        self.extensions['extensions'][0]['id'] = row['id']
        with self.assertRaisesRegex(ValueError, f'duplicate canonical ID: {row["id"]}'):
            self.generate_copy()

    def test_repeated_source_keys_are_rejected(self):
        baseline = json.dumps(self.baseline).replace('"source": "lib"', '"source": "core", "source": "lib"', 1)
        with self.assertRaisesRegex(ValueError, 'duplicate design field'):
            self.generate_copy(baseline)

    def test_moving_one_entry_breaks_exact_counts(self):
        self.baseline['canonicalPlugins'][0]['source'] = 'core'
        with self.assertRaisesRegex(ValueError, 'core catalog entry count: expected 30, got 31'):
            self.generate_copy()

    def test_shared_package_cannot_span_sources_even_with_exact_entry_counts(self):
        slots = {slot['id']: slot for slot in self.extensions['extensions']}
        slots['gis-qgis-layout-bridge']['source'] = 'lib'
        slots['gis-map-atlas']['source'] = 'core'
        with self.assertRaisesRegex(ValueError, 'GIS package spans catalog sources: .*qgis-studio'):
            self.generate_copy()

    def test_shared_package_requires_consistent_developer_authorization(self):
        slot = next(slot for slot in self.extensions['extensions'] if slot['id'] == 'gis-geoai-tabular-ml')
        slot.pop('requiresSeparateAuthorization')
        with self.assertRaisesRegex(ValueError, 'inconsistent developer authorization for GIS package: .*geoai-lab'):
            self.generate_copy()
