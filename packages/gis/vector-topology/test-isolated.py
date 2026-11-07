#!/usr/bin/env python3
"""Build, install offline, and exercise the packed artifact using read-only current peers."""
import argparse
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
from contextlib import contextmanager

p=argparse.ArgumentParser()
p.add_argument('--host',type=Path,required=True)
p.add_argument('--output',type=Path,required=True)
a=p.parse_args()
source=Path(__file__).resolve().parent
required=('GIS_TASK_ID','GIS_TASK_WORKTREE','GIS_TASK_RUN_ID','GIS_TASK_OUTPUT')
missing=[k for k in required if not os.environ.get(k)]
if missing:p.error('Run through coordinator task environment; missing '+', '.join(missing))
worktree=Path(os.environ['GIS_TASK_WORKTREE']).resolve()
if not source.is_relative_to(worktree):p.error('GIS_TASK_WORKTREE does not contain this candidate')
host=a.host.resolve();out=a.output.resolve()
if out!=Path(os.environ['GIS_TASK_OUTPUT']).resolve():p.error('--output must equal coordinator GIS_TASK_OUTPUT')
if sys.executable!='/usr/bin/python3':p.error('Use /usr/bin/python3 -B for the verified distro runtime')
out.mkdir(parents=True,exist_ok=True)
report={'host':str(host),'python':sys.executable,'runs':[],'instanceRemoved':False}
instance=None

def run(cmd,cwd,env):
    # A timeout terminates and joins the entire owned process group before cleanup.
    child=subprocess.Popen(cmd,cwd=cwd,env=env,text=True,stdout=subprocess.PIPE,stderr=subprocess.PIPE,start_new_session=True)
    try:
        stdout,stderr=child.communicate(timeout=180)
    except subprocess.TimeoutExpired:
        os.killpg(child.pid,signal.SIGTERM)
        try:stdout,stderr=child.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            os.killpg(child.pid,signal.SIGKILL);stdout,stderr=child.communicate()
        report['runs'].append({'command':cmd,'result':'failed','summary':'timeout; owned process group terminated and joined'})
        raise RuntimeError('Isolated command timed out; process group joined') from None
    report['runs'].append({'command':cmd,'result':'passed' if child.returncode==0 else 'failed','summary':f'exit {child.returncode}','stdout':stdout,'stderr':stderr})
    print(stdout,end='');print(stderr,end='',file=sys.stderr)
    if child.returncode:raise RuntimeError('Isolated command failed: '+cmd[0])
    return stdout

@contextmanager
def owned_instance():
    directory=Path(tempfile.mkdtemp(prefix='gis-topology-',dir=out))
    try:
        yield str(directory)
    except BaseException:
        report['preservedInstance']=str(directory)
        raise
    else:
        shutil.rmtree(directory)

try:
    manifests=list((host/'packages').glob('*/*/package.json'))+list((host/'vendor').glob('*/package.json'))
    packages={json.loads(x.read_text())['name']:x.parent for x in manifests}
    pnpm=host/'node_modules/.pnpm'
    tsdown=host/'node_modules/tsdown/dist/run.mjs'
    tsc=next(pnpm.glob('typescript@6.0.3'))/'node_modules/typescript/bin/tsc'
    report['hostRevision']=subprocess.check_output(['git','-C',str(host),'rev-parse','HEAD'],text=True).strip()
    report['peerVersions']={n:json.loads((packages[n]/'package.json').read_text())['version'] for n in ('@deepseek-ai/cordis','@deepseek-ai/cordis-plugin-loader','@deepseek-ai/dsh-tools','@deepseek-ai/dsh-subprocess','@deepseek-ai/dsh-subprocess-local','@deepseek-ai/dsh-system-prompt','@deepseek-ai/dsh-tool-executor-native')}
    with owned_instance() as tmp:
        instance=Path(tmp)
        package=instance/'package'
        shutil.copytree(source,package,ignore=shutil.ignore_patterns('node_modules','lib','__pycache__','.pytest_cache','.pi'))
        modules=package/'node_modules';modules.mkdir()
        for n,d in packages.items():
            q=modules/n;q.parent.mkdir(parents=True,exist_ok=True);q.symlink_to(d,target_is_directory=True)
        (modules/'@types').symlink_to(host/'node_modules/@types',target_is_directory=True)
        (package/'tsconfig.isolated.json').write_text(json.dumps({'compilerOptions':{'target':'es2024','module':'nodenext','moduleResolution':'nodenext','strict':True,'noUncheckedIndexedAccess':True,'exactOptionalPropertyTypes':True,'noUnusedLocals':True,'noUnusedParameters':True,'skipLibCheck':True,'types':['node'],'declaration':True,'outDir':'lib/types','rootDir':'src','rewriteRelativeImportExtensions':True},'include':['src/**/*.ts']}))
        (modules/'tsdown').symlink_to(host/'node_modules/tsdown',target_is_directory=True)
        env=dict(os.environ,TMPDIR=tmp,npm_config_cache=str(instance/'npm-cache'),npm_config_update_notifier='false',TOPOLOGY_PYTHON=sys.executable,QT_QPA_PLATFORM='offscreen')
        run(['node',str(tsc),'--project','tsconfig.isolated.json'],package,env)
        run(['node',str(tsdown),'--config-loader','native','--tsconfig','tsconfig.isolated.json'],package,env)
        # npm does not publish workspace protocols; resolve only the artifact's dependency versions.
        manifest=json.loads((package/'package.json').read_text())
        for group in ('dependencies','peerDependencies','devDependencies'):
            for n,v in manifest.get(group,{}).items():
                if v.startswith('workspace:'):manifest[group][n]=json.loads((packages[n]/'package.json').read_text())['version']
        (package/'package.json').write_text(json.dumps(manifest,indent=2)+'\n')
        packed=json.loads(run(['npm','pack','--ignore-scripts','--json','--pack-destination',str(out)],package,env))
        tar=out/packed[0]['filename']
        report['artifactPath']=str(tar)
        report['sourceHashes']={str(p.relative_to(source)):hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(source.rglob('*')) if p.is_file() and not any(x in p.relative_to(source).parts for x in ('lib','node_modules','__pycache__','.pytest_cache'))}
        report['artifactSha256']=hashlib.sha256(tar.read_bytes()).hexdigest()
        with tarfile.open(tar) as t:
            names=t.getnames()
            expected=['package/lib/index.js','package/lib/backend.py','package/lib/gpkg-schema.json','package/lib/types/index.d.ts','package/lib/types/engine.d.ts','package/README.md','package/cordis.patch.yml']
            if any(n not in names for n in expected):raise RuntimeError('Packed runtime or declarations missing')
            if any('/src/' in n or '/tests/' in n for n in names):raise RuntimeError('Artifact contains development runtime')
        installed=instance/'installed';installed.mkdir()
        (installed/'package.json').write_text(json.dumps({'name':'topology-isolated-instance','private':True,'type':'module'}))
        peers=installed/'node_modules';peers.mkdir()
        for n in manifest['dependencies'] | manifest['peerDependencies'] | report['peerVersions']:
            q=peers/n;q.parent.mkdir(parents=True,exist_ok=True);q.symlink_to(packages[n],target_is_directory=True)
        # npm performs real tar installation; pre-resolved peers remain read-only host links.
        run(['npm','install','--ignore-scripts','--offline','--legacy-peer-deps','--package-lock=false','--no-audit','--no-fund','--install-strategy=shallow',str(tar)],installed,env)
        # npm prunes extraneous test peers; restore only the declared read-only peer links.
        for n in manifest['dependencies'] | manifest['peerDependencies'] | report['peerVersions']:
            q=peers/n
            if not q.exists():
                q.parent.mkdir(parents=True,exist_ok=True);q.symlink_to(packages[n],target_is_directory=True)
        artifact=peers/manifest['name']
        if artifact.is_symlink() or not (artifact/'lib/backend.py').is_file():raise RuntimeError('Expected installed packed artifact')
        for name in ('backend.py','gpkg-schema.json'):
            if (artifact/'lib'/name).read_bytes() != (source/'src'/name).read_bytes():raise RuntimeError('Packed private runtime differs from source: '+name)
        report['sourceArtifactMatched']=True
        consumer=installed/'consumer.mts'
        consumer.write_text('import type { Config } from "@deepseek-ai/dsh-gis-vector-topology"\nimport { name, apply, Config as Schema } from "@deepseek-ai/dsh-gis-vector-topology"\nconst config: Config = { python:"/usr/bin/python3", workspaceRoot:"/workspace", maxFileBytes:1024, maxOutputBytes:1024, maxFeatures:10, maxPairs:10, maxVertices:100, maxIssues:10, timeoutMs:1000 }\nvoid [name, apply, Schema, config]\n')
        # Check the installed published declarations separately from source compilation.
        (peers/'@types').symlink_to(host/'node_modules/@types',target_is_directory=True)
        run(['node',str(tsc),'--strict','--skipLibCheck','--noEmit','--module','nodenext','--moduleResolution','nodenext','--target','es2024',str(consumer)],installed,env)
        shutil.copytree(source/'tests',installed/'tests')
        run(['node','--test','--test-concurrency=1','tests/native.test.mjs'],installed,env)
    rc=0
except Exception as e:
    report['failure']=str(e);print(str(e),file=sys.stderr);rc=1
finally:
    report['instanceRemoved']=instance is not None and not instance.exists()
    (out/'topology-isolated.json').write_text(json.dumps(report,indent=2)+chr(10))
sys.exit(rc)
