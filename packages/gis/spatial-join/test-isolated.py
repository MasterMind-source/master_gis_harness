#!/usr/bin/env python3
"""Build and exercise only gis-vector-spatial-join with a task-local, read-only Host peer projection."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import tarfile


def verify_packed_backend(packed, source):
    """Reject an absent or changed worker before running the packed artifact."""
    name = 'package/lib/backend.py'
    if name not in packed.getnames():
        raise RuntimeError('Packed artifact is missing lib/backend.py')
    worker = packed.extractfile(name)
    if worker is None:
        raise RuntimeError('Packed lib/backend.py is not a file')
    with worker:
        packed_hash = hashlib.sha256(worker.read()).hexdigest()
    source_hash = hashlib.sha256((source/'src/backend.py').read_bytes()).hexdigest()
    if packed_hash != source_hash:
        raise RuntimeError('Packed lib/backend.py differs from src/backend.py')
    return {'sourceSha256': source_hash, 'packedSha256': packed_hash}


def main():
    parser=argparse.ArgumentParser(); parser.add_argument('--host',type=Path,required=True); parser.add_argument('--output',type=Path,required=True); args=parser.parse_args()
    host,output=args.host.resolve(),args.output.resolve(); output.mkdir(parents=True,exist_ok=True); report={'runs':[],'instanceRemoved':False,'host':str(host),'pythonLauncher':sys.executable}; path=output/'spatial-join-results.json'
    try:
        report['hostRevision']=subprocess.check_output(['git','-C',str(host),'rev-parse','HEAD'],text=True).strip()
        common=Path(subprocess.check_output(['git','-C',str(host),'rev-parse','--path-format=absolute','--git-common-dir'],text=True).strip()).parent
        peerhost=host if (host/'packages/core/tools/lib/types/index.d.ts').is_file() else next((ancestor for ancestor in (host/'node_modules').resolve().parents if (ancestor/'packages/core/tools/lib/types/index.d.ts').is_file()), common); report['peerArtifactHost']=str(peerhost); report['peerArtifactRevision']=subprocess.check_output(['git','-C',str(peerhost),'rev-parse','HEAD'],text=True).strip()
        report['installation']='task-local copy, package-only tsc/tsdown and native Cordis execution; task-local symlinks point only to read-only built peers; no package-manager install'
        manifests=list((peerhost/'packages').glob('*/*/package.json'))+list((peerhost/'vendor').glob('*/package.json')); packages={json.loads(m.read_text())['name']:m.parent for m in manifests}; pnpm=peerhost/'node_modules/.pnpm'
        tsdown=peerhost/'node_modules/tsdown'; tsc=next(pnpm.glob('typescript@6.0.3'))/'node_modules/typescript/bin/tsc'; source=Path(__file__).resolve().parent
        with tempfile.TemporaryDirectory(prefix='gis-vector-spatial-join-host-',dir=output) as directory:
            package=Path(directory)/'plugin'; shutil.copytree(source,package,ignore=shutil.ignore_patterns('node_modules','lib','__pycache__','.pytest_cache')); modules=package/'node_modules'; modules.mkdir()
            for name,location in packages.items():
                link=modules/name; link.parent.mkdir(parents=True,exist_ok=True); link.symlink_to(location,target_is_directory=True)
            (modules/'tsdown').symlink_to(tsdown,target_is_directory=True)
            (modules/'@types').symlink_to(peerhost/'node_modules/@types',target_is_directory=True)
            required=['@deepseek-ai/cordis','@deepseek-ai/dsh-tools','@deepseek-ai/dsh-subprocess','@deepseek-ai/dsh-subprocess-local','@deepseek-ai/dsh-system-prompt','@deepseek-ai/dsh-tool-executor-native','@deepseek-ai/cordis-plugin-loader','@deepseek-ai/cordis-plugin-include']
            report['peerVersions']={name:json.loads((packages[name]/'package.json').read_text())['version'] for name in required}
            report['pythonBackend']={'path':sys.executable,'probe':json.loads(subprocess.check_output([sys.executable,'-I','-B',str(package/'src/backend.py')],input='{"action":"probe"}',text=True,env=dict(os.environ,QT_QPA_PLATFORM='offscreen')))}
            (package/'tsconfig.isolated.json').write_text(json.dumps({'compilerOptions':{'target':'es2024','module':'nodenext','moduleResolution':'nodenext','strict':True,'noUncheckedIndexedAccess':True,'exactOptionalPropertyTypes':True,'skipLibCheck':True,'noUnusedLocals':True,'noUnusedParameters':True,'noImplicitOverride':True,'types':['node'],'declaration':True,'outDir':'lib/types','rootDir':'src','rewriteRelativeImportExtensions':True},'include':['src/**/*.ts']}))
            commands=[['node',str(tsc),'--project','tsconfig.isolated.json'],['node',str(tsdown/'dist/run.mjs'),'--config-loader','native','--tsconfig','tsconfig.isolated.json'],['npm','pack','--ignore-scripts','--json','--pack-destination',str(output)],['node','--test','--test-concurrency=1','tests/native.test.mjs']]
            env=dict(os.environ,TMPDIR=str(Path(directory)),npm_config_cache=str(Path(directory)/'npm-cache'),npm_config_update_notifier='false',GIS_SPATIAL_PYTHON=sys.executable,QT_QPA_PLATFORM='offscreen',GIS_SPATIAL_EVIDENCE=str(output))
            for ordinal,cmd in enumerate(commands):
                if ordinal==3:
                    archive=output/f"deepseek-ai-dsh-gis-vector-spatial-join-{json.loads((package/'package.json').read_text())['version']}.tgz"
                    with tarfile.open(archive) as packed:
                        names=packed.getnames()
                        report['backendArtifact']=verify_packed_backend(packed,source)
                        required_files=['package/lib/index.js','package/lib/backend.py','package/lib/types/index.d.ts','package/README.md','package/cordis.patch.yml']
                        if any(name not in names for name in required_files):raise RuntimeError('Packed artifact is missing runtime files')
                        artifact=Path(directory)/'artifact';artifact.mkdir();packed.extractall(artifact,filter='data')
                    report['artifact']={'path':str(archive),'sha256':hashlib.sha256(archive.read_bytes()).hexdigest(),'files':names}
                    barrier = artifact / 'sandbox-runner/tests/barrier.mjs'
                    barrier.parent.mkdir(parents=True)
                    shutil.copyfile(packages['@deepseek-ai/dsh-gis-sandbox-runner'] / 'tests/barrier.mjs', barrier)
                    executable=artifact/'package'
                    unpacked_hash=hashlib.sha256((executable/'lib/backend.py').read_bytes()).hexdigest()
                    if unpacked_hash != report['backendArtifact']['sourceSha256']:raise RuntimeError('Unpacked lib/backend.py differs from src/backend.py')
                    report['backendArtifact']['unpackedSha256']=unpacked_hash
                    report['nativeArtifactPath']=str(executable)
                    (executable/'node_modules').symlink_to(modules,target_is_directory=True);shutil.copytree(package/'tests',executable/'tests');package=executable
                run=subprocess.run(cmd,cwd=package,env=env,text=True,capture_output=True,timeout=180); report['runs'].append({'command':cmd,'returncode':run.returncode,'stdout':run.stdout,'stderr':run.stderr});print(run.stdout,end='');print(run.stderr,end='',file=sys.stderr)
                if run.returncode: return run.returncode
            report['sourceHashes']={str(p.relative_to(source)):hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(source.rglob('*')) if p.is_file() and not any(part in ('lib','node_modules','__pycache__','.pytest_cache') for part in p.relative_to(source).parts)}
        report['instanceRemoved']=True; return 0
    except Exception as error:
        report['failure']=repr(error);print(str(error),file=sys.stderr);return 1
    finally:
        report['instanceRemoved']=('directory' in locals() and not Path(directory).exists())
        path.write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')

if __name__=='__main__':raise SystemExit(main())
