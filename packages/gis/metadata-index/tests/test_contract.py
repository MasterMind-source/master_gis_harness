"""Stable host gate entrypoint; uses the invoking interpreter for producer subprocesses."""
import os
from pathlib import Path
import subprocess
import sys


def test_native_packed_contract(tmp_path):
    package = Path(__file__).resolve().parents[1]
    host = Path(os.environ.get('GIS_METADATA_HOST', '/home/master/data/workspace/master_gis/master_gis_harness'))
    result = subprocess.run([sys.executable, '-B', str(package/'test-isolated.py'), '--host', str(host), '--output', str(tmp_path/'native'), '--python', sys.executable], text=True, capture_output=True, timeout=300)
    assert result.returncode == 0, result.stdout + result.stderr
