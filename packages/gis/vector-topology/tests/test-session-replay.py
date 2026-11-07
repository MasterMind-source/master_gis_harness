#!/usr/bin/env python3
"""Reproduce the shipped SDK Session replay with task-owned builds and dependency links."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import signal
import tempfile


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--host', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    repo = Path(__file__).resolve().parents[4]
    host, output = args.host.resolve(), args.output.resolve()
    if os.environ.get('GIS_TASK_WORKTREE') is None or Path(os.environ['GIS_TASK_WORKTREE']).resolve() != repo:
        raise RuntimeError('Assigned task worktree marker required')
    if not os.environ.get('GIS_TASK_ID') or not os.environ.get('GIS_TASK_RUN_ID'):
        raise RuntimeError('Task/run markers required')
    task_root = repo.parent
    if not os.environ.get('GIS_TASK_OUTPUT') or not output.is_relative_to(Path(os.environ['GIS_TASK_OUTPUT']).resolve()):
        raise RuntimeError('Replay evidence must stay in the assigned task output')
    output.mkdir(parents=True, exist_ok=True)
    evidence_root = output
    output = Path(tempfile.mkdtemp(prefix='run-', dir=evidence_root))
    if sys.executable != '/usr/bin/python3':
        raise RuntimeError('Use /usr/bin/python3 -B')
    report = {'runs': [], 'dependencyProjectionRemoved': False, 'candidateRevision': subprocess.check_output(['git', '-C', str(repo), 'rev-parse', 'HEAD'], text=True).strip()}
    modules = output / 'node_modules'
    modules.mkdir()
    root_link = repo / 'node_modules'
    link_created = False
    env = dict(os.environ, TMPDIR=str(task_root / 'tmp'), npm_config_cache=str(output / 'npm-cache'))
    try:
        # This is a read-only projection of existing dependencies, never a package-manager install.
        for dependency in (host / 'node_modules').iterdir():
            if dependency.name != '@deepseek-ai':
                (modules / dependency.name).symlink_to(dependency, target_is_directory=True)
        # These SDK/profile dependencies are package-local in pnpm, absent at the root.
        for name in ('@agentclientprotocol/sdk', '@js-temporal/polyfill', 'rrule'):
            target = modules / name
            if not target.exists():
                source = host / 'node_modules/.pnpm/node_modules' / name
                if not source.is_dir():
                    raise RuntimeError('Missing preinstalled SDK dependency: ' + name)
                target.parent.mkdir(parents=True, exist_ok=True)
                target.symlink_to(source, target_is_directory=True)
        (modules / '@deepseek-ai').mkdir()
        manifests = list((host / 'packages').glob('*/*/package.json')) + list((host / 'vendor').glob('*/package.json')) + [host / 'apps/cli/package.json']
        for manifest in manifests:
            name = json.loads(manifest.read_text())['name']
            if name.startswith('@deepseek-ai/'):
                link = modules / name
                if not link.exists():
                    link.symlink_to(manifest.parent, target_is_directory=True)
        if root_link.exists() or root_link.is_symlink():
            if not root_link.is_symlink() or not root_link.resolve().is_relative_to(task_root / 'output'):
                raise RuntimeError('Refuse to replace unmanaged node_modules')
            report['dependencyProjection'] = str(root_link.resolve())
        else:
            root_link.symlink_to(modules, target_is_directory=True)
            link_created = True
            report['dependencyProjection'] = str(modules)
        def run(command, name, timeout=240):
            child = subprocess.Popen(command, cwd=repo, env=env, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
            try:
                stdout, stderr = child.communicate(timeout=timeout)
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGTERM)
                try: stdout, stderr = child.communicate(timeout=5)
                except subprocess.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGKILL); stdout, stderr = child.communicate()
                (output / (name + '.log')).write_text(stdout + stderr)
                report['runs'].append({'command': ' '.join(command), 'result': 'failed', 'summary': 'timeout; owned process group terminated and joined'})
                raise RuntimeError(name + ' timed out; evidence preserved') from None
            (output / (name + '.log')).write_text(stdout + stderr)
            report['runs'].append({'command': ' '.join(command), 'result': 'passed' if child.returncode == 0 else 'failed', 'summary': f'exit {child.returncode}; {name}.log'})
            print(stdout, end='')
            print(stderr, end='', file=sys.stderr)
            if child.returncode:
                raise RuntimeError(name + ' failed')
        run([sys.executable, '-B', str(Path(__file__).parents[1] / 'test-isolated.py'), '--host', str(host), '--output', os.environ['GIS_TASK_OUTPUT']], 'isolated-build-pack-native', 300)
        native = json.loads((Path(os.environ['GIS_TASK_OUTPUT']) / 'topology-isolated.json').read_text())
        archive = Path(native['artifactPath'])
        # Only generated package-local build outputs are replaced, never source or shared peers.
        lib = repo / 'packages/gis/vector-topology/lib'
        lib.mkdir(exist_ok=True)
        with tarfile.open(archive) as packed:
            for member in packed.getmembers():
                path = Path(member.name)
                if path.parts[:2] != ('package', 'lib') or not member.isfile():
                    continue
                relative = path.relative_to('package/lib')
                if '..' in relative.parts:
                    raise RuntimeError('Unsafe generated artifact path')
                dest = lib / relative
                dest.parent.mkdir(parents=True, exist_ok=True)
                stream = packed.extractfile(member)
                if stream is None:
                    raise RuntimeError('Missing packed member')
                dest.write_bytes(stream.read())
        report['packedArtifact'] = {'path': str(archive), 'sha256': native['artifactSha256']}
        check_config = output / 'assertion-check.json'
        check_config.write_text(json.dumps({'compilerOptions': {'target':'es2024','module':'nodenext','moduleResolution':'nodenext','strict':True,'noUncheckedIndexedAccess':True,'exactOptionalPropertyTypes':True,'noUnusedLocals':True,'noUnusedParameters':True,'skipLibCheck':True,'allowImportingTsExtensions':True,'types':['node'],'typeRoots':[str(host/'node_modules/@types')],'noEmit':True}, 'files': [str(repo/'snapshots/sdk/gis-vector-topology/assertions.ts')]}))
        tsc = next((host/'node_modules/.pnpm').glob('typescript@6.0.3'))/'node_modules/typescript/bin/tsc'
        run(['node',str(tsc),'-p',str(check_config)], 'assertion-typecheck')
        vitest = ['node', str(root_link / 'vitest/vitest.mjs'), 'run', '--config', 'vitest.snapshot.config.ts']
        if os.environ.get('TOPOLOGY_REFRESH') == '1':
            env['DSH_SNAPSHOT'] = 'refresh'
            run(vitest + ['snapshots/sdk/sdk.snapshot.ts', '-t', 'gis-vector-topology'], 'sdk-session-refresh', 180)
            env.pop('DSH_SNAPSHOT')
        run(vitest + ['snapshots/sdk/sdk.snapshot.ts', '-t', 'gis-vector-topology'], 'sdk-session-replay', 150)
        run(vitest + ['scripts/session-snapshot-corpus.corpus.ts'], 'session-corpus', 150)
        fixture = repo / 'snapshots/sdk/gis-vector-topology'
        report['sourceHashes'] = {str(p.relative_to(repo)): hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted((repo / 'packages/gis/vector-topology').rglob('*')) if p.is_file() and not any(x in p.relative_to(repo / 'packages/gis/vector-topology').parts for x in ('lib','node_modules','__pycache__','.pytest_cache'))}
        report['fixtureHashes'] = {str(p.relative_to(fixture)): hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(fixture.rglob('*')) if p.is_file()}
        report['noStagedFiles'] = not subprocess.check_output(['git', '-C', str(repo), 'diff', '--cached', '--name-only'], text=True).strip()
        return 0
    except Exception as error:
        report['failure'] = repr(error)
        print(str(error), file=sys.stderr)
        return 1
    finally:
        if link_created:
            if root_link.is_symlink() and root_link.resolve() == modules:
                root_link.unlink()
            else:
                report['cleanupWarning'] = 'Root dependency link changed; preserved for inspection'
        shutil.rmtree(modules)
        report['dependencyProjectionRemoved'] = not modules.exists() and (not link_created or not root_link.is_symlink())
        report['evidenceDirectory'] = str(output)
        (output / 'session-replay-results.json').write_text(json.dumps(report, indent=2) + '\n')
        (evidence_root / 'session-replay-results.json').write_text(json.dumps(report, indent=2) + '\n')


if __name__ == '__main__':
    raise SystemExit(main())
