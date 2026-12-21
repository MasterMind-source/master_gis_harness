#!/usr/bin/env python3
"""Package-only offline build/install and native integration; never writes candidate or host."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tempfile


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', required=True, type=Path)
    parser.add_argument('--output', required=True, type=Path)
    parser.add_argument('--python', default=os.environ.get('PYTHON', sys.executable))
    args = parser.parse_args()
    host, out, source = args.host.resolve(), args.output.resolve(), Path(__file__).resolve().parent
    out.mkdir(parents=True, exist_ok=True)
    report = {'runs': [], 'instanceRemoved': False, 'host': str(host), 'platform': platform.platform(), 'python': args.python}
    try:
        report['hostRevision'] = subprocess.check_output(['git', '-C', str(host), 'rev-parse', 'HEAD'], text=True).strip()
        manifests = list((host/'packages').glob('*/*/package.json')) + list((host/'vendor').glob('*/package.json'))
        packages = {json.loads(p.read_text())['name']: p.parent for p in manifests}
        pnpm = host/'node_modules/.pnpm'
        tsc = next(pnpm.glob('typescript@6.0.3/node_modules/typescript/bin/tsc'))
        esbuild = next(pnpm.glob('esbuild@0.28.2/node_modules/esbuild/bin/esbuild'))
        zod = next(pnpm.glob('zod@4.4.3/node_modules/zod'))
        yaml = next(pnpm.glob('js-yaml@*/node_modules/js-yaml'))
        report['node'] = subprocess.check_output(['node', '--version'], text=True).strip()
        report['gdal'] = subprocess.check_output([args.python, '-B', '-c', 'from osgeo import gdal; print(gdal.VersionInfo("RELEASE_NAME"))'], text=True).strip()
        report['candidateRevision'] = subprocess.check_output(['git', '-C', str(source), 'rev-parse', 'HEAD'], text=True).strip()
        report['sourceHashes'] = {str(p.relative_to(source)): hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(source.rglob('*')) if p.is_file() and not any(part in ('lib', 'node_modules', '__pycache__', '.pytest_cache') for part in p.relative_to(source).parts)}
        with tempfile.TemporaryDirectory(prefix='metadata-isolated-', dir=out) as directory:
            root = Path(directory)
            package = root/'plugin'
            shutil.copytree(source, package, ignore=shutil.ignore_patterns('lib', 'node_modules', '__pycache__', '.pytest_cache'))
            modules = package/'node_modules'
            modules.mkdir()
            for name, location in packages.items():
                link = modules/name
                link.parent.mkdir(parents=True, exist_ok=True)
                link.symlink_to(location, target_is_directory=True)
            (modules/'zod').symlink_to(zod, target_is_directory=True)
            (modules/'@types').symlink_to(host/'node_modules/@types', target_is_directory=True)
            config = {'compilerOptions': {'target': 'es2024', 'module': 'nodenext', 'moduleResolution': 'nodenext', 'strict': True, 'noUncheckedIndexedAccess': True, 'exactOptionalPropertyTypes': True, 'noUnusedLocals': True, 'noUnusedParameters': True, 'noImplicitOverride': True, 'skipLibCheck': True, 'types': ['node'], 'declaration': True, 'outDir': 'lib/types', 'rootDir': 'src', 'rewriteRelativeImportExtensions': True}, 'include': ['src/**/*.ts']}
            (package/'tsconfig.isolated.json').write_text(json.dumps(config))
            env = dict(os.environ, TMPDIR=str(root), npm_config_cache=str(root/'npm-cache'), npm_config_update_notifier='false', PYTHONDONTWRITEBYTECODE='1', METADATA_PYTHON=args.python, METADATA_EVIDENCE=str(out))

            def run(command, cwd=package):
                result = subprocess.run([str(x) for x in command], cwd=cwd, env=env, text=True, capture_output=True, timeout=150)
                report['runs'].append({'command': [str(x) for x in command], 'returncode': result.returncode, 'stdout': result.stdout, 'stderr': result.stderr})
                if command[0:2] != ['npm', 'pack']: print(result.stdout, end='')
                print(result.stderr, end='', file=sys.stderr)
                if result.returncode:
                    raise RuntimeError('command failed: ' + str(command))
                return result.stdout

            run(['node', tsc, '-p', 'tsconfig.isolated.json'])
            run([esbuild, 'src/index.ts', '--bundle', '--platform=node', '--format=esm', '--packages=external', '--outfile=lib/index.js', '--tsconfig=tsconfig.isolated.json'])
            run(['node', tsc, '-p', 'tsconfig.isolated.json', '--noEmit'])
            manifest = json.loads((package/'package.json').read_text())
            report['resolvedPeers'] = {}
            for section in ['dependencies', 'peerDependencies', 'devDependencies']:
                for name, version in manifest.get(section, {}).items():
                    if version.startswith('workspace:'):
                        resolved = json.loads((packages[name]/'package.json').read_text())['version']
                        manifest[section][name] = resolved
                        if section != 'dependencies':
                            report['resolvedPeers'][name] = resolved
            (package/'package.json').write_text(json.dumps(manifest, indent=2)+'\n')
            run(['npm', 'pack', '--offline', '--ignore-scripts', '--json', '--pack-destination', out])
            zod_pack = json.loads(run(['npm', 'pack', zod, '--offline', '--ignore-scripts', '--json', '--pack-destination', root]))[0]['filename']
            archive = out/f"deepseek-ai-dsh-gis-metadata-index-{manifest['version']}.tgz"
            installed = root/'installed'
            installed.mkdir(); (installed/'package.json').write_text('{"private":true,"type":"module"}\n')
            local_dependencies = [packages[name] for name in manifest['dependencies'] if name in packages]
            run(['npm', 'install', '--offline', '--ignore-scripts', '--legacy-peer-deps', '--omit=dev', '--no-audit', '--no-fund',
                 '--install-links=false', archive, root/zod_pack, *local_dependencies], installed)
            for name, location in packages.items():
                link = installed/'node_modules'/name
                link.parent.mkdir(parents=True, exist_ok=True)
                if not link.exists(): link.symlink_to(location, target_is_directory=True)
            (installed/'node_modules/js-yaml').symlink_to(yaml, target_is_directory=True)
            executable = installed/'node_modules/@deepseek-ai/dsh-gis-metadata-index'
            shutil.copytree(package/'tests', executable/'tests')
            fixtures = executable/'tests/data'
            fixtures.mkdir(exist_ok=True)
            candidate = source.parents[2]
            report['fixtures'] = []
            for filename, original in [('byte.tif', candidate/'packages/gis/io-convert/tests/data/public/byte.tif'), ('D2-luxembourg.geojson', candidate/'packages/gis/vector-geometry/tests/data/D2-luxembourg.geojson')]:
                shutil.copy2(original, fixtures/filename)
                report['fixtures'].append({'file': str(original.relative_to(candidate)), 'sha256': hashlib.sha256(original.read_bytes()).hexdigest(), 'bytes': original.stat().st_size})
            report['fixtureSources'] = [json.loads((candidate/'packages/gis/io-convert/tests/data/public/sources.json').read_text()), json.loads((candidate/'packages/gis/vector-geometry/tests/data/sources.json').read_text())]
            helpers = root/'helpers'; helpers.mkdir(); (helpers/'package.json').write_text('{"type":"module"}\n')
            (helpers/'node_modules').symlink_to(installed/'node_modules', target_is_directory=True)
            for entry, dest in [('data-preview/src/index.ts', 'data-preview.js'), ('schema-clean/src/index.ts', 'schema-clean.js')]:
                run([esbuild, candidate/'packages/gis'/entry, '--bundle', '--platform=node', '--format=esm', '--target=es2022', '--packages=external', '--tsconfig='+str(package/'tsconfig.isolated.json'), '--outfile='+str(helpers/dest)], package)
            shutil.copy2(candidate/'packages/gis/schema-clean/src/backend.py', helpers/'backend.py')
            shutil.copytree(candidate/'packages/gis/data-preview/workers', root/'workers')
            env['METADATA_HELPERS'] = str(helpers)
            env['GIS_RESOURCE_BROKER_DB'] = str(root/'resource-broker.sqlite')
            report['producerSourceHashes'] = {str(p.relative_to(candidate)): hashlib.sha256(p.read_bytes()).hexdigest() for p in [candidate/'packages/gis/data-preview/src/index.ts', candidate/'packages/gis/data-preview/src/preview.ts', candidate/'packages/gis/schema-clean/src/index.ts', candidate/'packages/gis/schema-clean/src/backend.py']}
            run(['node', '--test', '--test-concurrency=1', 'tests/native.test.mjs'], executable)
            report['artifact'] = {'path': str(archive), 'sha256': hashlib.sha256(archive.read_bytes()).hexdigest()}
            report['installation'] = 'npm offline tarball install with local zod tarball; local workspace dependencies and native peer links'
        report['instanceRemoved'] = True
        report['ABC'] = {'A': 'verified real public raster/vector native producer ingestion and query', 'B': 'verified standalone metadata index implementation and deterministic negative cases; not independent scientific certification', 'C': 'verified offline tarball installation and native Cordis ToolRuntime invocation/disposal'}
        report['unverified'] = ['Windows/macOS', 'PluginManager/Registry integration', 'persistent index recovery', 'global raster statistics/scientific truth', 'feature pagination and large-layer inspection', 'public fixture redistribution license review']
        report['status'] = 'passed'
        return 0
    except Exception as error:
        report['failure'] = str(error)
        report['status'] = 'failed'
        print(str(error), file=sys.stderr)
        return 1
    finally:
        if 'directory' in locals(): report['instanceRemoved'] = not Path(directory).exists()
        (out/'metadata-index-results.json').write_text(json.dumps(report, ensure_ascii=False, indent=2)+'\n')


if __name__ == '__main__':
    raise SystemExit(main())
