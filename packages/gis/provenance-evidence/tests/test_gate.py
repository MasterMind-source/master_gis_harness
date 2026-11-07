"""Required host gate: strict build, packed artifact and native execution, task-local only."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tarfile
import tempfile

HOST = Path(os.environ.get('GIS_PROVENANCE_HOST', '/home/master/data/workspace/master_gis/master_gis_harness'))
SOURCE = Path(__file__).resolve().parents[1]


def test_native_package():
    output = Path(os.environ.get('GIS_PROVENANCE_EVIDENCE', os.environ.get('GIS_TASK_OUTPUT', str(SOURCE / '.test-output'))))
    output.mkdir(parents=True, exist_ok=True)
    evidence = output / 'provenance-native-package.json'
    report = {'python': sys.executable, 'host': str(HOST), 'commandsRun': [], 'instanceRemoved': False}
    try:
        report['hostRevision'] = subprocess.check_output(['git', '-C', str(HOST), 'rev-parse', 'HEAD'], text=True).strip()
        report['candidateRevision'] = subprocess.check_output(['git', '-C', str(SOURCE), 'rev-parse', 'HEAD'], text=True).strip()
        report['sourceHashes'] = {str(p.relative_to(SOURCE)): hashlib.sha256(p.read_bytes()).hexdigest() for p in SOURCE.rglob('*') if p.is_file() and not any(x in p.parts for x in ['__pycache__', '.test-output', '.pytest_cache', 'lib', 'node_modules'])}
        packages = {json.loads(m.read_text())['name']: m.parent for m in [*HOST.glob('packages/*/*/package.json'), *HOST.glob('vendor/*/package.json')]}
        report['peerVersions'] = {name: json.loads((packages[name] / 'package.json').read_text())['version'] for name in ['@deepseek-ai/cordis', '@deepseek-ai/schemastery', '@deepseek-ai/dsh-tools', '@deepseek-ai/dsh-session-persistence-jsonl', '@deepseek-ai/dsh-api-workspace-files', '@deepseek-ai/dsh-plugin-manager', '@deepseek-ai/dsh-app-boot']}
        report['producerSourceHashes'] = {str(p.relative_to(HOST)): hashlib.sha256(p.read_bytes()).hexdigest() for p in (HOST / 'packages/gis/schema-clean/src').glob('*') if p.is_file()}
        report['node'] = subprocess.check_output(['node', '--version'], text=True).strip()
        report['pytest'] = subprocess.check_output([sys.executable, '-m', 'pytest', '--version'], text=True).strip()
        tsc = HOST / 'node_modules/.bin/tsc'
        tsdown = HOST / 'node_modules/.bin/tsdown'
        with tempfile.TemporaryDirectory(prefix='provenance-native-', dir=output) as temporary:
            root = Path(temporary)
            package = root / 'plugin'
            shutil.copytree(SOURCE, package, ignore=shutil.ignore_patterns('node_modules', 'lib', '__pycache__', '.pytest_cache', '.test-output'))
            modules = package / 'node_modules'
            modules.mkdir()
            for name, location in packages.items():
                link = modules / name
                link.parent.mkdir(parents=True, exist_ok=True)
                link.symlink_to(location, target_is_directory=True)
            (modules / '@types').symlink_to(HOST / 'node_modules/@types', target_is_directory=True)
            for name in ['tsdown', 'typescript']:
                (modules / name).symlink_to((HOST / 'node_modules' / name).resolve(), target_is_directory=True)
            # Build a local copy of the existing producer; never edit its owner package.
            producer = root / 'producer'
            shutil.copytree(HOST / 'packages/gis/schema-clean', producer, ignore=shutil.ignore_patterns('node_modules', 'lib', '__pycache__'))
            (producer / 'node_modules').symlink_to(modules, target_is_directory=True)
            (producer / 'tsdown.config.ts').write_text("import { defineConfig } from 'tsdown'; export default defineConfig({ entry: ['src/index.ts'], format:'esm', fixedExtension:false, platform:'node', outDir:'lib', clean:false, dts:false })\n")
            config = {'compilerOptions': {'target': 'es2024', 'module': 'nodenext', 'moduleResolution': 'nodenext', 'strict': True, 'noUncheckedIndexedAccess': True, 'exactOptionalPropertyTypes': True, 'noUnusedLocals': True, 'noUnusedParameters': True, 'noImplicitOverride': True, 'skipLibCheck': True, 'types': ['node'], 'declaration': True, 'outDir': 'lib/types', 'rootDir': 'src', 'rewriteRelativeImportExtensions': True}, 'include': ['src/**/*.ts']}
            (package / 'tsconfig.isolated.json').write_text(json.dumps(config))
            # The bundle-only build uses the same explicit artifact-plane compiler settings.
            (package / 'tsconfig.json').write_text(json.dumps(config))
            (producer / 'tsconfig.json').write_text(json.dumps(config))
            env = {**os.environ, 'TMPDIR': temporary, 'npm_config_cache': str(root / 'npm-cache'), 'npm_config_update_notifier': 'false', 'GIS_TEST_PRODUCER': str(producer / 'lib/index.js'), 'GIS_PROVENANCE_EVIDENCE': str(output), 'GIS_BACKEND_PYTHON': '/home/master/.local/bin/python3'}
            def run(command, cwd=package):
                process = subprocess.Popen(command, cwd=cwd, env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
                try:
                    stdout, stderr = process.communicate(timeout=90)
                except subprocess.TimeoutExpired:
                    os.killpg(process.pid, signal.SIGKILL)
                    stdout, stderr = process.communicate()
                    report['commandsRun'].append({'command': ' '.join(map(str, command)), 'result': 'failed', 'summary': f'timeout; group killed and joined; exit {process.returncode}\n{stdout}\n{stderr}'})
                    raise
                report['commandsRun'].append({'command': ' '.join(map(str, command)), 'result': 'passed' if process.returncode == 0 else 'failed', 'summary': f'exit {process.returncode}\n{stdout}\n{stderr}'})
                assert process.returncode == 0, report['commandsRun'][-1]
                return subprocess.CompletedProcess(command, process.returncode, stdout, stderr)
            run([str(tsc), '--version'])
            run([str(tsc), '--project', 'tsconfig.isolated.json'])
            run([str(tsdown), '--config', 'tsdown.config.ts'])
            run([str(tsc), '--project', 'tsconfig.isolated.json', '--noEmit'])
            run([str(tsdown), '--config', 'tsdown.config.ts'], producer)
            shutil.copy2(producer / 'src/backend.py', producer / 'lib/backend.py')
            packed = json.loads(run(['npm', 'pack', '--ignore-scripts', '--json', '--pack-destination', str(root)]).stdout)
            archive = root / packed[0]['filename']
            report['archiveHash'] = hashlib.sha256(archive.read_bytes()).hexdigest()
            shutil.copy2(archive, output / archive.name)
            artifact = root / 'artifact'
            artifact.mkdir()
            with tarfile.open(archive) as tf:
                report['archiveFiles'] = tf.getnames()
                assert {'package/lib/index.js', 'package/lib/types/index.d.ts', 'package/cordis.patch.yml', 'package/README.md'} <= set(tf.getnames())
                tf.extractall(artifact, filter='data')
            executable = artifact / 'package'
            (executable / 'node_modules').symlink_to(modules, target_is_directory=True)
            shutil.copytree(package / 'tests', executable / 'tests')
            test_run = run(['node', '--test', '--test-isolation=none', '--test-reporter=tap', '--test-timeout=30000', 'tests/native.test.mjs'], executable)
            (output / 'native-tests.tap').write_text(test_run.stdout)
        report['instanceRemoved'] = not root.exists()
    finally:
        if 'root' in locals():
            report['instanceRemoved'] = not root.exists()
        evidence.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
