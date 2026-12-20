"""GIS format decode over extension invocation v1. Only the sandbox imports the signed Python module."""
import importlib
import json
from pathlib import Path
import sys


message = json.load(sys.stdin)
entry = message['entrypoint']
module = importlib.import_module(entry['module'])
base = Path('/extension').joinpath(*entry['module'].split('.'))
if Path(module.__file__).resolve() not in (base.with_suffix('.py'), base / '__init__.py'):
    raise ImportError('Extension module resolved outside its payload')
result = getattr(module, entry['callable'])(message['request'])
with Path('/output/result.json').open('x', encoding='utf-8') as output:
    json.dump(result, output, allow_nan=False, ensure_ascii=False, separators=(',', ':'))
