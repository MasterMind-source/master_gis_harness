#!/usr/bin/env python3
"""Compatibility entry point; the reproducible runner lives with the tests."""
from pathlib import Path
import runpy
runpy.run_path(str(Path(__file__).parent/'tests/test-isolated.py'), run_name='__main__')
