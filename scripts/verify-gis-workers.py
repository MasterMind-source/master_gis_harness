"""AST checks for GIS workers. Only reviewed command sites in packaged backends are allowed."""
import ast
import json
from pathlib import Path
import re
import sys

# Any new secondary process requires review, even in an existing worker.
reviewed = {
    '3d-conversion': 1, 'ext-grass-gis': 1, 'ext-opendronemap': 1, 'ext-otb': 2,
    'ext-pdal': 2, 'ext-qgis-processing': 1, 'ext-rtklib': 2, 'ext-saga-gis': 3,
    'ext-whitebox': 3, 'hydro-flood': 2, 'photo-camera': 1, 'pointcloud-io': 1,
    'pointcloud-processing': 2, 'pointcloud-surface': 2, 'survey-adjustment': 2,
}


def scan(file, source, adopted):
    tree = ast.parse(source, filename=file)
    pkg = file.split('/')[0]
    aliases = {}
    issues, commands = [], []
    allowed = reviewed.get(pkg, 0) if adopted and file == pkg + '/src/backend.py' else 0
    for node in ast.walk(tree):
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            for item in node.names:
                aliases[item.asname or item.name] = ((node.module or '') + '.' if isinstance(node, ast.ImportFrom) else '') + item.name

    def resolve(expr):
        if isinstance(expr, ast.Name):
            return aliases.get(expr.id, expr.id)
        if isinstance(expr, ast.Attribute):
            return resolve(expr.value) + '.' + expr.attr
        return ''

    for node in ast.walk(tree):
        if isinstance(node, ast.Assign):
            for target in node.targets:
                if isinstance(target, ast.Name) and resolve(node.value):
                    aliases[target.id] = resolve(node.value)
    for node in ast.walk(tree):
        def deny(kind):
            issues.append(dict(file=file, line=node.lineno, kind=kind))
        if isinstance(node, ast.Constant) and isinstance(node.value, str):
            if re.search(r'(?:^|[\s/])bwrap(?:\s|$)|--unshare-all', node.value):
                deny('bwrap')
        if not isinstance(node, ast.Call):
            continue
        name = resolve(node.func)
        if name.startswith('subprocess.') and name != 'subprocess.CalledProcessError':
            if (name not in ('subprocess.run', 'subprocess.check_output') or len(commands) >= allowed
                    or any(kw.arg in (None, 'executable', 'shell') for kw in node.keywords)):
                deny('process')
            commands.append(dict(file=file, line=node.lineno, method=name))
        elif re.match(r'os\.(?:system|popen|spawn|exec|posix_spawn|fork)', name) or name in (
                'pty.spawn', 'asyncio.create_subprocess_exec', 'asyncio.create_subprocess_shell', 'exec'):
            deny('process')
    return issues, commands


if __name__ == '__main__':
    for example in ('import subprocess as p;p.run(["x"])', 'from os import system as s;s("x")',
                    'import subprocess;subprocess.run(["/usr/bin/bwrap"])', 'import os;os.execv("x",[])'):
        assert scan('bad/src/backend.py', example, False)[0]
    assert scan('ext-pdal/src/backend.py', 'import subprocess; subprocess.run("x", shell=True)', True)[0]
    result = dict(issues=[], secondary=[])
    for path, adopted in json.load(sys.stdin):
        issues, secondary = scan(path, Path(path).read_bytes(), adopted)
        result['issues'].extend(issues)
        result['secondary'].extend(secondary)
    print(json.dumps(result))
