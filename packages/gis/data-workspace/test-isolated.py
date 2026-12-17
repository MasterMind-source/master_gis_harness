#!/usr/bin/env python3
"""Build, pack and exercise this candidate against read-only native Host artifacts."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    host, output = args.host.resolve(), args.output.resolve()
    output.mkdir(parents=True, exist_ok=True)
    source = Path(__file__).resolve().parent
    report = {'commandsRun': [], 'host': str(host), 'python': sys.executable, 'platform': sys.platform, 'cleanup': False}
    try:
        report['hostRevision'] = subprocess.check_output(['git', '-C', str(host), 'rev-parse', 'HEAD'], text=True).strip()
        manifests = [p for group in (host/'packages').iterdir() if group.name != 'gis' for p in group.glob('*/package.json')] + list((host/'vendor').glob('*/package.json'))
        packages = {json.loads(p.read_text())['name']: p.parent for p in manifests}
        report['peerVersions'] = {n: json.loads((packages[n]/'package.json').read_text())['version'] for n in ['@deepseek-ai/cordis', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-fs-sandbox', '@deepseek-ai/dsh-session']}
        report['sourceHashes'] = {str(p.relative_to(source)): hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(source.rglob('*')) if p.is_file() and not any(x in p.relative_to(source).parts for x in ('node_modules', 'lib', '__pycache__'))}
        with tempfile.TemporaryDirectory(prefix='workspace-native-', dir=output) as temporary:
            work = Path(temporary); package = work/'plugin'
            shutil.copytree(source, package, ignore=shutil.ignore_patterns('lib', 'node_modules', '__pycache__'))
            modules = package/'node_modules'; modules.mkdir()
            for name, location in packages.items():
                link = modules/name; link.parent.mkdir(parents=True, exist_ok=True); link.symlink_to(location, target_is_directory=True)
            for name in ['@types', 'tsdown', 'typescript']:
                (modules/name).symlink_to(host/'node_modules'/name, target_is_directory=True)
            (package/'tsconfig.isolated.json').write_text(json.dumps({'compilerOptions': {'target': 'es2024', 'module': 'nodenext', 'moduleResolution': 'nodenext', 'strict': True, 'noUncheckedIndexedAccess': True, 'exactOptionalPropertyTypes': True, 'noUnusedLocals': True, 'noUnusedParameters': True, 'skipLibCheck': True, 'types': ['node'], 'declaration': True, 'outDir': 'lib/types', 'rootDir': 'src', 'rewriteRelativeImportExtensions': True}, 'include': ['src/**/*.ts']}))
            env = dict(os.environ, TMPDIR=str(work), npm_config_cache=str(work/'npm-cache'), npm_config_update_notifier='false', WORKSPACE_EVIDENCE=str(output))
            commands = [['node', str(host/'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.isolated.json'], ['node', str(host/'node_modules/tsdown/dist/run.mjs'), '--config', 'tsdown.config.ts', '--tsconfig', 'tsconfig.isolated.json'], ['node', '--test', '--test-concurrency=1', 'tests/poc.test.mjs'], ['node', '--test', '--test-concurrency=1', 'tests/functional.test.mjs'], ['npm', 'pack', '--ignore-scripts', '--json', '--pack-destination', str(output)], ['node', '--test', '--test-concurrency=1', 'tests/packed.test.mjs']]
            for index, command in enumerate(commands):
                if index == 5:
                    archive = output/'deepseek-ai-dsh-gis-data-workspace-0.2.2-rc.1.tgz'
                    artifact = work/'unpacked'; artifact.mkdir()
                    with tarfile.open(archive) as tar:
                        names = tar.getnames()
                        for required in ['package/lib/index.js', 'package/lib/types/index.d.ts', 'package/cordis.patch.yml', 'package/README.md']:
                            if required not in names: raise RuntimeError('Missing packed file '+required)
                        tar.extractall(artifact, filter='data')
                    report['artifact'] = {'file': str(archive), 'sha256': hashlib.sha256(archive.read_bytes()).hexdigest(), 'files': names}
                    shutil.copytree(package/'tests', artifact/'package/tests')
                    (artifact/'package/node_modules').symlink_to(modules, target_is_directory=True)
                    package = artifact/'package'
                run = subprocess.run(command, cwd=package, env=env, text=True, capture_output=True, timeout=150)
                (output/f'{index}-stdout.log').write_text(run.stdout); (output/f'{index}-stderr.log').write_text(run.stderr)
                report['commandsRun'].append({'command': ' '.join(command), 'result': 'passed' if run.returncode == 0 else 'failed', 'summary': f'exit {run.returncode}; logs {index}-stdout.log / {index}-stderr.log'})
                print(run.stdout, end=''); print(run.stderr, end='', file=sys.stderr)
                if run.returncode: return run.returncode
            report['ABC'] = {'A': 'poc.test.mjs native FS + Session authority and initialized directory', 'B': 'functional.test.mjs functional and safety cases', 'C': 'packed.test.mjs unpacked npm artifact native Tools.execute and bytes consumer'}
            report['dataProvenance'] = json.loads((source/'tests/data/sources.json').read_text())
            report['residualRisks'] = ['Native directory order is version-bound. Large offsets require scanning skipped positions.', 'Trusted single-user local Host threat model; native canonicalization TOCTOU remains.', 'Linux only; Windows, full profile install/HMR, recorded model Session and repository-wide gates not verified.', 'Directory initialization may leave empty parents if native atomic create fails after parent creation.']
        report['validationOutput'] = ['Strict standalone TypeScript passed', 'Installed tsdown build passed', 'A: 1 native POC passed', 'B: native functional/safety tests passed', 'C: unpacked artifact native execution tests passed']
        report['cleanup'] = not work.exists()
        return 0
    except Exception as error:
        report['failure'] = repr(error); print(str(error), file=sys.stderr); return 1
    finally:
        report['cleanup'] = 'work' in locals() and not work.exists()
        report['noStagedFiles'] = not subprocess.check_output(['git', '-C', str(source), 'diff', '--cached', '--name-only'], text=True).strip()
        report['changedFiles'] = [str(p.relative_to(source.parent.parent.parent)) for p in source.rglob('*') if p.is_file() and not any(x in p.relative_to(source).parts for x in ('node_modules', 'lib', '__pycache__'))]
        report['testsAddedOrUpdated'] = [path for path in report['changedFiles'] if '/tests/' in path or path.endswith('test-isolated.py')]
        (output/'development-report.json').write_text(json.dumps(report, indent=2, ensure_ascii=False)+chr(10))


if __name__ == '__main__':
    raise SystemExit(main())
