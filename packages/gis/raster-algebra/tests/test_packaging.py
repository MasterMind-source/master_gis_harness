"""Exercise pnpm's official workspace pack transformation without changing the workspace manifest."""
import json
import os
from pathlib import Path
import subprocess
import tarfile

import shutil
import tempfile
import unittest

PNPM = os.environ.get('PNPM') or shutil.which('pnpm')


def check_pack(tmp_path):
    package = tmp_path / 'package'
    dist = tmp_path / 'dist'
    package.mkdir()
    dist.mkdir()
    manifest = {
        'name': '@fixture/algebra', 'version': '1.0.0',
        'files': ['lib', 'cordis.patch.yml'],
        'dependencies': {'@fixture/runtime': 'workspace:*'},
        'peerDependencies': {'@fixture/api': 'workspace:~'},
    }
    (package / 'package.json').write_text(json.dumps(manifest))
    (package / 'cordis.patch.yml').write_text('[]\n')
    (package / 'lib').mkdir()
    (package / 'lib' / 'index.js').write_text('export {}\n')
    (tmp_path / 'runtime').mkdir()
    (tmp_path / 'runtime' / 'package.json').write_text(json.dumps({'name': '@fixture/runtime', 'version': '2.4.1'}))
    (tmp_path / 'api').mkdir()
    (tmp_path / 'api' / 'package.json').write_text(json.dumps({'name': '@fixture/api', 'version': '3.2.0'}))
    (tmp_path / 'pnpm-workspace.yaml').write_text('packages:\n  - package\n  - runtime\n  - api\n')
    (tmp_path / '.npmrc').write_text('link-workspace-packages=true\n')

    installed = subprocess.run([PNPM, 'install', '--offline', '--ignore-scripts'], cwd=tmp_path,
                               capture_output=True, text=True, timeout=60)
    assert installed.returncode == 0, installed.stdout + installed.stderr
    result = subprocess.run([PNPM, 'pack', '--pack-destination', str(dist)], cwd=package,
                            check=False, capture_output=True, text=True, timeout=60)
    assert result.returncode == 0, result.stdout + result.stderr
    archives = list(dist.glob('*.tgz'))
    assert len(archives) == 1
    with tarfile.open(archives[0], 'r:gz') as archive:
        packed = json.load(archive.extractfile('package/package.json'))
        names = archive.getnames()

    assert packed['dependencies']['@fixture/runtime'] == '2.4.1'
    assert packed['peerDependencies']['@fixture/api'] == '~3.2.0'
    assert not any('workspace:' in spec for group in ('dependencies', 'peerDependencies')
                   for spec in packed.get(group, {}).values())
    assert 'package/lib/index.js' in names
    assert 'package/cordis.patch.yml' in names


class PackagingTest(unittest.TestCase):
    @unittest.skipUnless(PNPM, 'pnpm must be available')
    def test_workspace_pack(self):
        with tempfile.TemporaryDirectory() as directory:
            check_pack(Path(directory))


if __name__ == '__main__':
    unittest.main(verbosity=2)
