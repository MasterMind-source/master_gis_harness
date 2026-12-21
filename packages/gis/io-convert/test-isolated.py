"""Build only actual native peer sources in an isolated task-owned host."""
import argparse
import json
import hashlib
import tarfile
import tempfile
import os
from pathlib import Path
import shutil
import subprocess


def main():
    """Stage the source closure, lock external dependencies, build and execute C tests."""
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--production-tooling', type=Path, help='Private tsdown installation; defaults to the isolated host')
    parser.add_argument('--offline-modules', type=Path, help='Preinstalled external dependencies for the private host')
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[3]
    host, output = args.host.resolve(), args.output.resolve()
    host.mkdir(parents=True, exist_ok=True)
    output.mkdir(parents=True, exist_ok=True)
    manifests = {}
    for path in list(root.glob('packages/*/*/package.json')) + list(root.glob('vendor/*/package.json')):
        data = json.loads(path.read_text())
        manifests[data['name']] = path, data
    seeds = ['@deepseek-ai/cordis-plugin-loader', '@deepseek-ai/dsh-gis-io-convert', '@deepseek-ai/dsh-tool-executor-native', '@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-session']
    selected, external = {}, {'esbuild': '0.25.12', 'typescript': '6.0.3', '@types/node': '22.20.1'}
    if not args.production_tooling:
        external['tsdown'] = '0.22.2'
    while seeds:
        name = seeds.pop()
        if name in selected:
            continue
        path, data = manifests[name]
        selected[name] = path, data
        tsconfig = path.parent / 'tsconfig.json'
        if tsconfig.exists():
            for ref in json.loads(tsconfig.read_text()).get('references', []):
                ref_path = (path.parent / ref['path'] / 'package.json').resolve()
                if ref_path.exists():
                    seeds.append(json.loads(ref_path.read_text())['name'])
        for dep, version in (data.get('dependencies', {}) | data.get('peerDependencies', {})).items():
            if data.get('peerDependenciesMeta', {}).get(dep, {}).get('optional'):
                continue
            if dep in manifests:
                seeds.append(dep)
            else:
                external[dep] = version
    revision = subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=root, text=True).strip()
    for name, (path, data) in selected.items():
        target = host / path.parent.relative_to(root)
        if target.exists():
            shutil.rmtree(target)
        shutil.copytree(path.parent, target, ignore=shutil.ignore_patterns('node_modules', 'lib', '__pycache__', '.pytest_cache'))
        # Workspace peers resolve through explicit links, without installing peer copies.
        isolated = dict(data)
        isolated.pop('scripts', None)
        isolated.pop('peerDependencies', None)
        isolated.pop('devDependencies', None)
        isolated.pop('dependencies', None)
        (target / 'package.json').write_text(json.dumps(isolated, indent=2) + '\n')
        link = host / 'node_modules' / name
        link.parent.mkdir(parents=True, exist_ok=True)
        if link.is_symlink():
            link.unlink()
        link.symlink_to(target, target_is_directory=True)
    (host / 'package.json').write_text(json.dumps({'private': True, 'type': 'module', 'dependencies': external}, indent=2) + '\n')
    private_tmp = output / 'tmp'
    private_tmp.mkdir(mode=0o700, exist_ok=True)
    os.environ['TMPDIR'] = str(private_tmp)
    os.environ['GIS_TEST_PYTHON'] = os.sys.executable
    os.environ['GIS_TEST_RUNTIME_MANIFEST'] = str(output.parent / 'runtime-manifest.json')
    commands = []
    def run(command, label, cwd=host):
        with (output / (label + '.log')).open('w') as log:
            result = subprocess.run(command, cwd=cwd, stdout=log, stderr=subprocess.STDOUT)
        commands.append({'command': command, 'returncode': result.returncode})
        (output / 'native-build-report.json').write_text(json.dumps({'sourceRevision': revision, 'packages': sorted(selected), 'external': external, 'commands': commands}, indent=2) + '\n')
        if result.returncode:
            raise SystemExit(result.returncode)
        return (output / (label + '.log')).read_text()
    if args.offline_modules:
        for name, version in external.items():
            source = (args.offline_modules / name).resolve(strict=True)
            package = json.loads((source / 'package.json').read_text())
            assert package['name'] == name
            if version[0].isdigit():
                assert version == package['version'], (name, version, package['version'])
            link = host / 'node_modules' / name
            link.parent.mkdir(parents=True, exist_ok=True)
            if link.is_symlink():
                link.unlink()
            link.symlink_to(source, target_is_directory=True)
            external[name] = package['version']
    else:
        run(['npm', 'install', '--ignore-scripts', '--no-audit', '--no-fund', '--cache', str(host.parent / 'npm-cache')], 'native-install')
    # npm prunes unmanaged links; restore the exact selected source peers.
    for name, (path, _) in selected.items():
        link = host / 'node_modules' / name
        link.parent.mkdir(parents=True, exist_ok=True)
        if not link.exists():
            link.symlink_to(host / path.parent.relative_to(root), target_is_directory=True)
    shutil.copyfile(root / 'tsconfig.base.json', host / 'tsconfig.base.json')
    shared_runtime = Path('packages/gis/raster-runtime/runtime.py')
    (host / shared_runtime).parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(root / shared_runtime, host / shared_runtime)
    codec = Path('lib/codecs/scientific')
    shutil.copytree(root / codec, host / codec, dirs_exist_ok=True, ignore=shutil.ignore_patterns('__pycache__'))
    entries = {}
    for name, (path, data) in selected.items():
        relative = str(path.parent.relative_to(root))
        entries[relative] = data
    (host / 'build-input.json').write_text(json.dumps(entries) + '\n')
    run(['node', 'node_modules/typescript/bin/tsc', '-b', 'packages/gis/io-convert'], 'native-declarations')
    run(['node', str(root / 'packages/gis/io-convert/tests/build-host.mjs')], 'native-build')
    run(['node', 'node_modules/typescript/bin/tsc', '-p', 'packages/gis/io-convert', '--noEmit', '--incremental', 'false', '--composite', 'false'], 'native-typecheck')
    production_pack(root, host, output, args.production_tooling or host, run)
    run(['node', '--test', 'packages/gis/io-convert/tests/native.test.mjs'], 'native-c')
    proof = json.loads((output / 'production-payload.json').read_text())
    payload_entry = Path(proof['entry'])
    assert hashlib.sha256(payload_entry.read_bytes()).hexdigest() == proof['entrySha256']
    assert hashlib.sha256(Path(proof['payloadEntry']).read_bytes()).hexdigest() == proof['entrySha256']
    proof['nativePassed'] = True
    proof['entryUnchangedAfterNative'] = True
    (output / 'production-payload.json').write_text(json.dumps(proof, indent=2) + '\n')


def production_pack(root, host, output, tooling, run):
    """Build with the production config and bind native execution to the unchanged packed payload."""
    relative = Path('packages/gis/io-convert')
    package = host / relative
    tooling = tooling.resolve()
    source_manifest = root / relative / 'package.json'
    manifest = json.loads(source_manifest.read_text())
    (package / 'package.json').write_bytes(source_manifest.read_bytes())
    local_tool = package / 'node_modules/tsdown'
    local_tool.parent.mkdir(exist_ok=True)
    if local_tool.is_symlink():
        local_tool.unlink()
    local_tool.symlink_to(tooling / 'node_modules/tsdown', target_is_directory=True)
    # Delete only this package's runtime outputs; declarations have their own directory.
    for path in (package / 'lib').iterdir():
        if path.is_dir() and path.name != 'types':
            shutil.rmtree(path)
        elif path.is_file():
            path.unlink()
    cli = tooling / 'node_modules/tsdown/dist/run.mjs'
    run(['node', str(cli), '--config-loader', 'native', '--config', 'tsdown.config.ts'], 'production-bundle', package)
    entry = package / manifest['main']
    assert manifest['exports']['.']['default'] == './' + manifest['main']
    assert manifest['exports']['.']['types'] == './' + manifest['types']
    assert entry.is_file(), 'Production config did not emit the declared entry'
    assert (package / manifest['types']).is_file(), 'Production bundle removed declarations'
    modules = {name: root / relative / 'src' / name for name in ['backend.py', 'runtime.py', 'format-decode.py']}
    codec = Path('codecs/scientific')
    for name in ('scientific-decode.py', 'scientific_source.py', 'scientific_grid.py',
                 'scientific_cog.py', 'scientific_geoparquet.py'):
        path = (codec / name).as_posix()
        modules[path] = root / 'lib' / path
    modules['raster_mask_runtime.py'] = root / 'packages/gis/raster-runtime/runtime.py'
    for module, source in modules.items():
        assert (package / 'lib' / module).read_bytes() == source.read_bytes()
    digest = hashlib.sha256(entry.read_bytes()).hexdigest()
    packed = output / 'package'
    packed.mkdir(exist_ok=True)
    records = json.loads(run(['npm', 'pack', '--ignore-scripts', '--json', '--pack-destination', str(packed)], 'production-pack', package))
    archive = packed / records[0]['filename']
    unpacked = Path(tempfile.mkdtemp(prefix='unpacked-', dir=packed))
    with tarfile.open(archive) as tar:
        tar.extractall(unpacked, filter='data')
    payload = unpacked / 'package'
    for name in [manifest['main'], manifest['types']]:
        assert (payload / name).is_file(), 'Missing artifact payload ' + name
    for module, source in modules.items():
        assert (payload / 'lib' / module).read_bytes() == source.read_bytes()
    assert not (payload / 'lib/schema.js').exists(), 'Private validation helper must not be shipped'
    assert hashlib.sha256((payload / manifest['main']).read_bytes()).hexdigest() == digest
    # The unpacked entry resolves the already-built real peers without copying its runtime files.
    (payload / 'node_modules').symlink_to(host / 'node_modules', target_is_directory=True)
    os.environ['GIS_TEST_PACKAGE_ENTRY'] = (payload / manifest['main']).as_uri()
    (output / 'production-payload.json').write_text(json.dumps({
        'sourceRevision': subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=root, text=True).strip(),
        'entry': str(entry), 'entrySha256': digest, 'payloadEntry': str(payload / manifest['main']),
        'pythonSha256': {name: hashlib.sha256((payload / 'lib' / name).read_bytes()).hexdigest() for name in modules},
        'sourceFiles': {str(path.relative_to(root)): hashlib.sha256(path.read_bytes()).hexdigest() for path in sorted((root / relative).rglob('*')) if path.is_file() and not any(part in {'lib', '__pycache__', 'node_modules'} for part in path.relative_to(root / relative).parts)},
        'tar': str(archive), 'tarSha256': hashlib.sha256(archive.read_bytes()).hexdigest(),
        'nativeEntry': os.environ['GIS_TEST_PACKAGE_ENTRY'], 'files': records[0]['files'],
    }, indent=2) + '\n')


if __name__ == '__main__':
    main()
