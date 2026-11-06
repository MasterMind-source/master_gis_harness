"""The Session workspace oracle rejects wrong geometry, attributes and lineage."""
from pathlib import Path
import shutil
import subprocess

import pytest


@pytest.mark.parametrize('mutation', ['geometry', 'attribute', 'lineage', 'missing-output'])
def test_session_oracle_rejects_tampering(tmp_path, mutation):
    repo = Path(__file__).resolve().parents[4]
    oracle = Path(__file__).with_name('session-oracle.py')
    expected = repo / 'snapshots/sdk/gis-vector-overlay/workspace.expected'
    for name in ('intersection.gpkg', 'union.gpkg'):
        shutil.copyfile(expected / name, tmp_path / name)
    baseline = subprocess.run(['/usr/bin/python3', '-I', '-B', str(oracle), 'verify', str(tmp_path)], capture_output=True, text=True, timeout=30)
    assert baseline.returncode == 0, baseline.stderr
    if mutation == 'missing-output':
        (tmp_path / 'union.gpkg').unlink()
    else:
        script = '''from osgeo import ogr
import sys
ogr.UseExceptions()
ds=ogr.Open(sys.argv[1],1)
l=ds.GetLayerByName('overlay'); f=l.GetFeature(1)
if sys.argv[2]=='geometry': f.SetGeometry(None)
else: f.SetField('overlay_name' if sys.argv[2]=='attribute' else 'source_a_fid','wrong')
l.SetFeature(f)
f=l=ds=None
'''
        child = subprocess.run(['/usr/bin/python3', '-I', '-B', '-c', script, str(tmp_path / 'union.gpkg'), mutation], capture_output=True, text=True, timeout=30)
        assert child.returncode == 0, child.stderr
    rejected = subprocess.run(['/usr/bin/python3', '-I', '-B', str(oracle), 'verify', str(tmp_path)], capture_output=True, text=True, timeout=30)
    assert rejected.returncode != 0, 'Independent oracle accepted ' + mutation
