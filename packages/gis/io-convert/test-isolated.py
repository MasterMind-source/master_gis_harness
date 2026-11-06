"""Build only actual native peer sources in an isolated task-owned host."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess


def main():
    """Stage the source closure, lock external dependencies, build and execute C tests."""
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[3]
    host, output = args.host.resolve(), args.output.resolve()
    host.mkdir(parents=True, exist_ok=True)
    output.mkdir(parents=True, exist_ok=True)
    manifests = {}
    for path in list(root.glob('packages/*/*/package.json')) + list(root.glob('vendor/*/package.json')):
        data = json.loads(path.read_text())
        manifests[data['name']] = path, data
    seeds = ['@deepseek-ai/dsh-gis-io-convert', '@deepseek-ai/dsh-tool-executor-native', '@deepseek-ai/dsh-system-prompt', '@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-session']
    selected, external = {}, {'esbuild': '0.25.12', 'typescript': '6.0.3', '@types/node': '22.20.1'}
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
    def run(command, label):
        with (output / (label + '.log')).open('w') as log:
            result = subprocess.run(command, cwd=host, stdout=log, stderr=subprocess.STDOUT)
        commands.append({'command': command, 'returncode': result.returncode})
        (output / 'native-build-report.json').write_text(json.dumps({'sourceRevision': revision, 'packages': sorted(selected), 'external': external, 'commands': commands}, indent=2) + '\n')
        if result.returncode:
            raise SystemExit(result.returncode)
    run(['npm', 'install', '--ignore-scripts', '--no-audit', '--no-fund', '--cache', str(host.parent / 'npm-cache')], 'native-install')
    # npm prunes unmanaged links; restore the exact selected source peers.
    for name, (path, _) in selected.items():
        link = host / 'node_modules' / name
        link.parent.mkdir(parents=True, exist_ok=True)
        if not link.exists():
            link.symlink_to(host / path.parent.relative_to(root), target_is_directory=True)
    shutil.copyfile(root / 'tsconfig.base.json', host / 'tsconfig.base.json')
    entries = {}
    for name, (path, data) in selected.items():
        relative = str(path.parent.relative_to(root))
        entries[relative] = data
    (host / 'build-input.json').write_text(json.dumps(entries) + '\n')
    run(['node', 'node_modules/typescript/bin/tsc', '-b', 'packages/gis/io-convert'], 'native-declarations')
    run(['node', str(root / 'packages/gis/io-convert/tests/build-host.mjs')], 'native-build')
    run(['node', 'node_modules/typescript/bin/tsc', '-p', 'packages/gis/io-convert', '--noEmit', '--incremental', 'false', '--composite', 'false'], 'native-typecheck')
    run(['node', '--test', 'packages/gis/io-convert/tests/native.test.mjs'], 'native-c')


if __name__ == '__main__':
    main()
