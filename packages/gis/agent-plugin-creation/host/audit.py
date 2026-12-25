"""Inspect UTF-8 sources in a private, measured payload without importing them."""
import ast
import hashlib
import json
from pathlib import Path
import re
import resource
import sys


MODULES = {
    'NETWORK': {'socket', '_socket', 'urllib', 'urllib3', 'requests', 'http', 'ftplib', 'aiohttp', 'httpx'},
    'PROCESS': {'subprocess', '_posixsubprocess', 'pty', 'multiprocessing'},
    'DYNAMIC_CODE': {'importlib', 'runpy', 'builtins'},
    'DESERIALIZATION': {'pickle', '_pickle', 'shelve', 'marshal', 'cloudpickle', 'dill'},
    'NATIVE': {'ctypes', '_ctypes', 'cffi', '_cffi_backend'},
}
DYNAMIC = {'eval', 'exec', 'compile', '__import__', '__builtins__', 'getattr', '__getattribute__',
           'globals', 'locals', 'vars', '__dict__', 'import_module', '__globals__', '__subclasses__',
           '__loader__', 'exec_module', 'load_module'}
SECRET = re.compile(
    r'(?:^|[/\\])(?:\.env(?:[._-].*)?|\.envrc|\.ssh|\.gnupg|identity|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|'
    r'(?:private|signing)[_-]?keys?)(?:[/\\]|$)|\.(?:env|key|pem|der|p12|pfx|ppk|pkcs8|pkcs12|jks|keystore)$|'
    r'/proc/[^/]+/environ', re.I)
CODING = re.compile(br'^[ \t\f]*#.*?coding[:=][ \t]*([-\w.]+)')
result = dict(findings=[], security=False, truncated=False)


def report(rule, line, detail):
    if rule not in {'SYNTAX', 'ENTRYPOINT'}:
        result['security'] = True
    if len(result['findings']) < 128:
        result['findings'].append(dict(rule=rule, severity='error', file=relative, line=line, detail=detail))
    else:
        result['truncated'] = True


def check_module(name, line):
    root = name.split('.')[0]
    for rule, modules in MODULES.items():
        if root in modules:
            report(rule, line, 'Forbidden module: ' + root)


def check_member(name, line):
    if name in DYNAMIC:
        report('DYNAMIC_CODE', line, 'Dynamic evaluation or reflection is forbidden')
    elif name in {'system', 'popen', 'fork', 'forkpty', 'startfile', 'posix_spawn', 'posix_spawnp',
                  'create_subprocess_exec', 'create_subprocess_shell'} or name.startswith(('exec', 'spawn')):
        report('PROCESS', line, 'Process creation is forbidden')
    elif name in {'environ', 'environb', 'getenv', 'getenvb', 'expandvars'}:
        report('SECRET', line, 'Environment access is forbidden')


def inspect(tree):
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                check_module(alias.name, node.lineno)
        elif isinstance(node, ast.ImportFrom):
            check_module(node.module or '', node.lineno)
            for alias in node.names:
                if not node.module:
                    check_module(alias.name, node.lineno)
                if alias.name == '*':
                    report('DYNAMIC_CODE', node.lineno, 'Wildcard import is forbidden')
                check_member(alias.name, node.lineno)
        elif isinstance(node, ast.Attribute):
            check_member(node.attr, node.lineno)
            if isinstance(node.value, ast.Name):
                check_module(node.value.id, node.lineno)
        elif isinstance(node, ast.Name) and node.id in DYNAMIC:
            check_member(node.id, node.lineno)
        elif isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
            if (isinstance(node.left, ast.Constant) and isinstance(node.left.value, str)
                    and isinstance(node.right, ast.Constant) and isinstance(node.right.value, str)
                    and SECRET.search(node.left.value + node.right.value)):
                report('SECRET', node.lineno, 'Sensitive path is forbidden')
        elif isinstance(node, ast.Constant) and isinstance(node.value, (str, bytes)):
            text = node.value if isinstance(node.value, str) else node.value.decode('latin1')
            if SECRET.search(text):
                report('SECRET', node.lineno, 'Sensitive path is forbidden')


def check_entry(tree, name):
    functions = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == name]
    if len(functions) == 1:
        function = functions[0]
        args = function.args
        if (not function.decorator_list and len(args.posonlyargs + args.args) == 1
                and not (args.kwonlyargs or args.vararg or args.kwarg or args.defaults)):
            return
    report('ENTRYPOINT', functions[0].lineno if functions else 1, 'Expected one synchronous function taking one request')


resource.setrlimit(resource.RLIMIT_AS, (256 << 20, 256 << 20))
root, entry, callable_name = sys.argv[1:]
manifest = json.loads((Path(root) / 'manifest.json').read_bytes())
for record in manifest['files']:
    relative = record['path']
    file = Path(root) / 'payload' / relative
    if SECRET.search(relative):
        report('SECRET', 1, 'Sensitive path is forbidden')
    if file.suffix.lower() in {'.pyc', '.pyo', '.pyd', '.so', '.dll', '.dylib', '.pyz', '.pth'}:
        report('NATIVE', 1, 'Precompiled or executable payload is forbidden')
    if file.suffix.lower() != '.py':
        continue
    try:
        source = file.read_bytes()
        if hashlib.sha256(source).hexdigest() != record['sha256']:
            raise ValueError()
        for line in source.split(b'\n', 2)[:2]:
            coding = CODING.match(line.removeprefix(b'\xef\xbb\xbf'))
            if coding and coding[1].lower() not in {b'utf-8', b'utf8'}:
                raise ValueError()
        tree = ast.parse(source.decode('utf-8-sig'))
    except (ValueError, SyntaxError, RecursionError) as error:
        report('SYNTAX', getattr(error, 'lineno', None) or 1, 'Expected valid UTF-8 Python source')
        continue
    if relative == entry:
        check_entry(tree, callable_name)
    inspect(tree)
print(json.dumps(result))
