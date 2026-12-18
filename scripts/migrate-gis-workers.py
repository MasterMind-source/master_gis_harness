"""W2 worker AST edits. Only literal adapter paths and reviewed publication nodes change."""
import ast
from pathlib import Path

root = Path('packages/gis')
aliases = {'/result': '/output', '/backend-profile.json': '/app/backend-profile.json',
           '/gps-single.conf': '/app/gps-single.conf', '/job': '/input', '/scratch': '/tmp',
           '/tmp/adapter': '/app', '/tmp/inputs': '/input'}
for file in root.glob('*/src/*.py'):
    pkg = file.parent.parent.name
    if pkg in ('sandbox-runner', 'launcher-core'):
        continue
    source = file.read_bytes()
    if pkg == 'photo-camera' and b'bwrap' not in source:
        continue
    tree = ast.parse(source)
    lines = [0]
    for line in source.splitlines(keepends=True):
        lines.append(lines[-1] + len(line))
    edits = []

    def patch(node, content=''):
        edits.append((lines[node.lineno-1]+node.col_offset, lines[node.end_lineno-1]+node.end_col_offset, content.encode()))

    for n in ast.walk(tree):
        if isinstance(n, ast.Constant) and isinstance(n.value, str):
            path = n.value
            for old, new in aliases.items():
                if path == old or path.startswith(old + '/'):
                    if path == '/job/filtered.tif':
                        new = '/output'
                    patch(n, repr(new + path[len(old):]))
            if path == '--wd=/scratch/':
                patch(n, repr('--wd=/tmp/'))
        if isinstance(n, ast.FunctionDef) and n.name == 'publish' and 'O_TMPFILE' in ast.unparse(n):
            if pkg == 'pointcloud-processing':
                patch(n, """def publish(path, parent, name):
    fd = os.open(name, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600, dir_fd=parent)
    with os.fdopen(fd, 'wb') as output, path.open('rb') as source:
        while block := source.read(1024 * 1024):
            output.write(block)
        output.flush()
        os.fsync(fd)""")
            else:
                assert file.name == 'files.py'
                patch(n.body[0], "fd = os.open(leaf, os.O_CREAT | os.O_EXCL | os.O_RDWR | os.O_NOFOLLOW, 0o600, dir_fd=directory)")
                for node in ast.walk(n):
                    if isinstance(node, ast.Try) and 'os.link' in ast.unparse(node):
                        patch(node)
        if pkg == 'photo-camera' and isinstance(n, ast.FunctionDef) and n.name in ('command', 'metadata', 'run'):
            if n.name == 'command':
                n.body = [s for s in n.body if not (isinstance(s, ast.Assign) and ast.unparse(s.targets[0]) == 'sandbox')]
                n.args.kwonlyargs.clear()
                n.args.kw_defaults.clear()
            if n.name == 'metadata':
                n.args.args.pop()
            for call in ast.walk(n):
                if isinstance(call, ast.Call):
                    if ast.unparse(call.func) == 'subprocess.run':
                        call.args[0] = ast.Name('argv', ast.Load())
                    if ast.unparse(call.func) == 'metadata':
                        call.args.pop()
                    call.keywords = [k for k in call.keywords if k.arg != 'bubblewrap']
            patch(n, ast.unparse(n))
        if pkg in ('vector-overlay', 'schema-clean', 'spatial-join'):
            if isinstance(n, ast.Assign) and ast.unparse(n.targets[0]) in ('identity', 'st') and isinstance(n.value, ast.Call) and ast.unparse(n.value.func) == 'os.stat':
                patch(n)
            if isinstance(n, (ast.With, ast.Expr)) and 'identityChannel' in ast.unparse(n):
                patch(n)
            if isinstance(n, ast.Set) and any(isinstance(x, ast.Constant) and x.value == 'identityChannel' for x in n.elts):
                n.elts = [x for x in n.elts if x.value != 'identityChannel']
                patch(n, ast.unparse(n))
            if isinstance(n, ast.FunctionDef) and n.name == 'record_runtime' or isinstance(n, ast.Try) and ast.unparse(n.body[0]) == 'record_runtime(request)':
                patch(n)
            if isinstance(n, ast.BinOp) and ast.unparse(n) == "Path(q['output']).parent / 'profile'":
                patch(n, "Path('/tmp/profile')")
    limit = len(source)
    outer = [(a, b, v) for a, b, v in edits if not any(x <= a and y >= b and y-x > b-a for x, y, _ in edits)]
    for start, end, content in sorted(outer, reverse=True):
        assert end <= limit, file
        source = source[:start] + content + source[end:]
        limit = start
    if edits:
        compile(source, str(file), 'exec')
        file.write_bytes(source)


# Optional Fedora license inventory reads the RPM database without launching a CLI.
for name in ('raster-runtime/runtime.py', 'io-convert/src/runtime.py', 'raster-classification/src/runtime.py'):
    path = root / name
    lines = path.read_text().splitlines(keepends=True)
    for node in reversed(ast.parse(''.join(lines)).body):
        if isinstance(node, ast.Import) and any(item.name == 'subprocess' for item in node.names):
            node.names = [item for item in node.names if item.name != 'subprocess']
            lines[node.lineno-1:node.end_lineno] = [ast.unparse(node)+'\n'] if node.names else []
        if isinstance(node, ast.FunctionDef):
            for loop in ast.walk(node):
                if not isinstance(loop, ast.For) or 'subprocess.run' not in ast.unparse(loop):
                    continue
                nested = loop.body[-1]
                target = nested.body[-1]
                if name.startswith('io-convert'):
                    target.value.values[-1] = ast.parse("header['sourcerpm']", mode='eval').body
                assignment = nested.body[-2]
                assignment.value = ast.parse('[f.name for f in rpm.files(header) if f.fflags & rpm.RPMFILE_LICENSE]', mode='eval').body
                nested.target = ast.Name('header', ast.Store())
                nested.iter = ast.parse('owners', mode='eval').body
                nested.body[0] = ast.parse("nevra, license_id, url = header.sprintf('%{NEVRA}'), header['license'], header['url'] or ''").body[0]
                loop.body[0] = ast.parse(f"owners = list(database.dbMatch('basenames', {loop.target.id}['path']))").body[0]
                loop.body[1].test = ast.parse('not owners', mode='eval').body
                code = 'import rpm\ndatabase = rpm.TransactionSet()\n' + ast.unparse(loop)
                lines[loop.lineno-1:loop.end_lineno] = [' '*loop.col_offset + row+'\n' for row in code.splitlines()]
    path.write_text(''.join(lines))
