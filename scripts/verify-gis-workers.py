"""Compile GIS Python and audit its reviewed worker and host command sites."""
import ast
import json
from pathlib import Path
import re
import sys

# Any new secondary process requires review, even in an existing worker.
reviewed = {
    '3d-conversion': 1, 'ext-grass-gis': 1, 'ext-opendronemap': 1, 'ext-otb': 2,
    'ext-pdal': 3, 'ext-qgis-processing': 1, 'ext-rtklib': 2, 'ext-saga-gis': 3,
    'ext-whitebox': 3, 'photo-camera': 1, 'pointcloud-io': 1,
    'pointcloud-processing': 2, 'survey-adjustment': 2,
}


# These command sites must stay in workers called through the sandbox runner.
adopted_calls = {
    'hydro-flood/src/backend.py': {
        ('subprocess.run', "[binary, str(location / 'PERMANENT'), '--exec', *args]"),
        ('subprocess.run', "[binary, '-c', f'EPSG:{epsg}', str(location), '--exec', 'r.in.gdal', f'input={source}', 'output=dem', '--overwrite', '--quiet']"),
        ('subprocess.run', "[job['grassBinary'], '--config', 'version']"),
    },
    'pointcloud-surface/src/backend.py': {
        ('subprocess.run', "[pdal, 'info', '--summary', str(source)]"),
        ('subprocess.run', "[pdal, 'info', '--stats', '--dimensions', 'X,Y,Z', str(source)]"),
        ('subprocess.run', "[pdal, 'pipeline', '--stdin']"),
        ('subprocess.run', "[job['pdalBinary'], '--version']"),
    },
}


desktop_file = 'sandbox-runner/host/desktop_isolation.py'
desktop_command = 'command(session, workspace, project, python, helpers)'
desktop_spawn = (f'subprocess.Popen({desktop_command}, env=LAUNCH_ENV, stdin=subprocess.PIPE, '
                 'stdout=output, pass_fds=pass_fds)')
desktop_argv = ("[*bwrap_args('/usr'), '--unshare-net', '--unshare-pid', '--unshare-ipc', *argv, "
                "'--remount-ro', '/', '--chdir', '/work', '--', "
                "python, '-I', '-B', '/app/mode_a.py', *args]")


def isolated_desktop(tree):
    """Both desktop phases must get their executable from the runner's fixed namespace prefix."""
    commands = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'command']
    imports = [item for node in tree.body if isinstance(node, ast.ImportFrom) and not node.level and node.module == 'runner'
               for item in node.names if item.name == 'bwrap_args' and not item.asname]
    if len(commands) != 1 or len(imports) != 1:
        return False
    for node in ast.walk(tree):
        if node is commands[0] or node is imports[0]:
            continue
        if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            binding = node.id
        elif isinstance(node, ast.alias):
            binding = node.asname or node.name
        elif isinstance(node, ast.arg):
            binding = node.arg
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            binding = node.name
        else:
            continue
        if binding in ('command', 'bwrap_args'):
            return False
    return [ast.unparse(node.value) if node.value else '' for node in ast.walk(commands[0])
            if isinstance(node, ast.Return)] == [desktop_argv]


# The runner and QGIS Studio own these Host commands. A new site requires review.
host_calls = {
    desktop_file: {('subprocess.Popen', desktop_command)},
    'qgis-studio/workers/mode_a.py': {('subprocess.Popen', 'args')},
    'sandbox-runner/host/runner.py': {
        ('subprocess.run', '[engine, *args]'), ('subprocess.Popen', 'argv'),
    },
    'sandbox-runner/host/consumer.py': {
        ('subprocess.run', '[*argv, str(job)]'),
        ('subprocess.check_output', "['/usr/bin/grass', '--config', 'version']"),
        ('os.execv', 'argv[0]'),
    },
    'sandbox-runner/host/gpu.py': {
        ('subprocess.check_output', "['nvidia-smi', '--query-gpu=uuid', '--format=csv,noheader']"),
        ('subprocess.check_output', "[*engine(), *args]"),
        ('subprocess.check_output', "[*engine(), 'run', '--name', name, *args]"),
        ('subprocess.Popen', "[*engine(), 'wait', name]"),
        ('subprocess.Popen', "[*engine(), 'start', '-a', name]"),
        ('subprocess.run', "[*engine(), 'kill', '--signal=KILL', name]"),
    },
}


def scan(file, source, adopted):
    try:
        compile(source, file, 'exec', dont_inherit=True)
        tree = ast.parse(source, filename=file)
    except SyntaxError as error:
        return [dict(file=file, line=error.lineno or 1, kind='syntax')], []
    pkg = file.split('/')[0]
    remaining = set(host_calls.get(file, ()))
    secondary = adopted_calls.get(file, ()) if adopted else ()
    remaining.update(secondary)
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
                if file != 'sandbox-runner/host/runner.py' or node.value not in ('/usr/bin/bwrap', '--unshare-all'):
                    deny('bwrap')
        if not isinstance(node, ast.Call):
            continue
        name = resolve(node.func)
        site = (name, ast.unparse(node.args[0])) if remaining and node.args else None
        if site in remaining and not any(kw.arg in (None, 'executable', 'shell') for kw in node.keywords):
            if file == desktop_file and (ast.unparse(node) != desktop_spawn or not isolated_desktop(tree)):
                deny('process')
                continue
            remaining.remove(site)
            if site in secondary:
                commands.append(dict(file=file, line=node.lineno, method=name))
            continue
        if name.startswith('subprocess.') and name != 'subprocess.CalledProcessError':
            if (name not in ('subprocess.run', 'subprocess.check_output') or len(commands) >= allowed
                    or any(kw.arg in (None, 'executable', 'shell') for kw in node.keywords)):
                deny('process')
            commands.append(dict(file=file, line=node.lineno, method=name))
        elif re.match(r'os\.(?:system|popen|spawn|exec|posix_spawn|fork)', name) or name in (
                'pty.spawn', 'asyncio.create_subprocess_exec', 'asyncio.create_subprocess_shell', 'exec'):
            deny('process')
    issues.extend(dict(file=file, line=1, kind='missing reviewed site ' + name + ' ' + arg)
                  for name, arg in sorted(remaining))
    return issues, commands


def verify_invariants():
    import unittest

    tests = Path(__file__).resolve().parent.parent / 'packages/gis/sandbox-runner/tests'
    sys.path.insert(0, str(tests))
    from test_protocol import Protocol

    names = ('test_digest_reuse_is_private_and_large_only', 'test_active_wal_is_fresh_for_each_alias_and_transaction',
             'test_prewarms_checked_hash_bytecode', 'test_bwrap_bytecode_mount_preserves_one_shot_isolation',
             'test_both_oci_argv_profiles_are_closed')
    suite = unittest.TestSuite(Protocol(name) for name in names)
    return unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful()


if __name__ == '__main__':
    if sys.argv[1:] == ['--invariants']:
        sys.exit(0 if verify_invariants() else 1)
    for example in ('import subprocess as p;p.run(["x"])', 'from os import system as s;s("x")',
                    'import subprocess;subprocess.run(["/usr/bin/bwrap"])', 'import os;os.execv("x",[])'):
        assert scan('bad/src/backend.py', example, False)[0]
    assert scan('ext-pdal/src/backend.py', 'import subprocess; subprocess.run("x", shell=True)', True)[0]
    assert scan('asset-registry/host/resolver.py', 'return 1', False)[0][0]['kind'] == 'syntax'
    assert scan('sandbox-runner/host/prewarm.py', 'import os; os.system("x")', False)[0]
    runner_examples = ('import subprocess; subprocess.run([engine, *args], shell=True)',
                       'import subprocess; subprocess.Popen(argv); subprocess.Popen(argv)')
    for example in runner_examples:
        assert any(issue['kind'] == 'process' for issue in scan('sandbox-runner/host/runner.py', example, False)[0])
    studio_examples = ('import subprocess; subprocess.Popen(args, **kwargs)',
                       'import subprocess; subprocess.Popen(args); subprocess.Popen(args)')
    for example in studio_examples:
        assert any(issue['kind'] == 'process' for issue in scan('qgis-studio/workers/mode_a.py', example, False)[0])
    desktop = Path(desktop_file).read_text()
    for example in (desktop.replace("bwrap_args('/usr')", "['/bin/sh']"),
                    desktop.replace('--unshare-net', '--share-net'),
                    desktop.replace('check_owner()\n    child', 'command = list\n    child'),
                    desktop.replace('from runner import', 'from other import'),
                    desktop.replace('subprocess.Popen(command(', 'subprocess.Popen(other('),
                    desktop.replace('env=LAUNCH_ENV', 'shell=True'),
                    desktop + '\n' + desktop_spawn):
        assert any(issue['kind'] == 'process' for issue in scan(desktop_file, example, False)[0])
    evaluator_file = 'sandbox-runner/host/gpu.py'
    evaluator = "subprocess.Popen([*engine(), 'start', '-a', name])"
    assert all(issue['kind'].startswith('missing reviewed site')
               for issue in scan(evaluator_file, evaluator, False)[0])
    assert any(issue['kind'] == 'process' for issue in scan(evaluator_file, evaluator + '\n' + evaluator, False)[0])
    assert any(issue['kind'] == 'process' for issue in
               scan(evaluator_file, evaluator.replace('*engine()', "'docker'"), False)[0])
    terrain_file = 'hydro-flood/src/backend.py'
    terrain_probe = "subprocess.run([job['grassBinary'], '--config', 'version'])"
    assert scan(terrain_file, terrain_probe, True)[1][0]['method'] == 'subprocess.run'
    assert scan(terrain_file, terrain_probe, False)[0][0]['kind'] == 'process'
    result = dict(issues=[], secondary=[])
    for path, adopted in json.load(sys.stdin):
        issues, secondary = scan(path, Path(path).read_bytes(), adopted)
        result['issues'].extend(issues)
        result['secondary'].extend(secondary)
    print(json.dumps(result))
