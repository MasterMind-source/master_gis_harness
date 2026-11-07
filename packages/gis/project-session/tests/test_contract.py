"""Run the standalone packed-artifact native contract with task-local output."""
import os
from pathlib import Path
import subprocess
import sys


def test_native_project_contract():
    package = Path(__file__).resolve().parents[1]
    command = [sys.executable, str(package / 'scripts/verify.py'), '--host', os.environ['GIS_PROJECT_HOST'], '--output', os.environ['GIS_PROJECT_OUTPUT']]
    result = subprocess.run(command, text=True, capture_output=True, timeout=240)
    assert result.returncode == 0, result.stdout + result.stderr
