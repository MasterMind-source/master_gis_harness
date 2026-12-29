#!/usr/bin/env python3
"""Build and exercise only gis-vector-geometry with a task-local, read-only Host peer projection. It uses the invoking Python for every backend call."""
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


def main():
    parser=argparse.ArgumentParser(); parser.add_argument('--host',type=Path,required=True); parser.add_argument('--output',type=Path,required=True); args=parser.parse_args()
    host,output=args.host.resolve(),args.output.resolve(); output.mkdir(parents=True,exist_ok=True); report={'runs':[],'instanceRemoved':False,'host':str(host),'pythonLauncher':sys.executable}; path=output/'vector-geometry-results.json'
    try:
        report['hostRevision']=subprocess.check_output(['git','-C',str(host),'rev-parse','HEAD'],text=True).strip()
        common=Path(subprocess.check_output(['git','-C',str(host),'rev-parse','--path-format=absolute','--git-common-dir'],text=True).strip()).parent
        peerhost=host if (host/'packages/core/tools/lib/types/index.d.ts').is_file() else next((ancestor for ancestor in (host/'node_modules').resolve().parents if (ancestor/'packages/core/tools/lib/types/index.d.ts').is_file()), common); report['peerArtifactHost']=str(peerhost); report['peerArtifactRevision']=subprocess.check_output(['git','-C',str(peerhost),'rev-parse','HEAD'],text=True).strip()
        report['installation']='npm-packed artifact extraction, package-only tsc/tsdown and native Cordis execution; task-local symlinks point only to read-only built peers; no package-manager install'
        manifests=list((peerhost/'packages').glob('*/*/package.json'))+list((peerhost/'vendor').glob('*/package.json')); packages={json.loads(m.read_text())['name']:m.parent for m in manifests}; pnpm=peerhost/'node_modules/.pnpm'
        tsdown=next(pnpm.glob('tsdown@0.22.2_*'))/'node_modules/tsdown/dist/run.mjs'; tsc=next(pnpm.glob('typescript@6.0.3'))/'node_modules/typescript/bin/tsc'; source=Path(__file__).resolve().parent
        with tempfile.TemporaryDirectory(prefix='gis-vector-geometry-host-',dir=os.environ['GIS_TASK_OUTPUT']) as directory:
            package=Path(directory)/'plugin'; shutil.copytree(source,package,ignore=shutil.ignore_patterns('node_modules','lib','__pycache__','.pytest_cache')); modules=package/'node_modules'; modules.mkdir()
            for name,location in packages.items():
                link=modules/name; link.parent.mkdir(parents=True,exist_ok=True); link.symlink_to(location,target_is_directory=True)
            (modules/'tsdown').symlink_to(tsdown.parent.parent,target_is_directory=True)
            (modules/'@types').symlink_to(peerhost/'node_modules/@types',target_is_directory=True)
            required=['@deepseek-ai/cordis','@deepseek-ai/dsh-tools','@deepseek-ai/dsh-gis-sandbox-runner','@deepseek-ai/dsh-system-prompt','@deepseek-ai/dsh-tool-executor-native','@deepseek-ai/dsh-app-boot']
            report['peerVersions']={name:json.loads((packages[name]/'package.json').read_text())['version'] for name in required}
            report['pythonBackend']={'path':sys.executable,'version':subprocess.check_output([sys.executable,'--version'],text=True).strip(),'gdal':subprocess.check_output([sys.executable,'-c','from osgeo import gdal;print(gdal.VersionInfo("RELEASE_NAME"))'],text=True).strip(),'proj':subprocess.check_output([sys.executable,'-c','from osgeo import osr;print(str(osr.GetPROJVersionMajor())+"."+str(osr.GetPROJVersionMinor())+"."+str(osr.GetPROJVersionMicro()))'],text=True).strip(),'projDatabase':'/usr/share/proj/proj.db','projDatabaseSha256':hashlib.sha256(Path('/usr/share/proj/proj.db').read_bytes()).hexdigest()}
            inventory=subprocess.run([sys.executable,'-I','-B',str(source/'tests/runtime_inventory.py'),str(output/'runtime-inventory.json')],capture_output=True,text=True,timeout=90)
            report['runtimeInventory']={'returncode':inventory.returncode,'path':str(output/'runtime-inventory.json'),'stderr':inventory.stderr}
            if inventory.returncode: raise RuntimeError('Runtime inventory failed')
            (package/'lib').mkdir(); shutil.copy2(package/'src/backend.py',package/'lib/backend.py')
            (package/'tsconfig.isolated.json').write_text(json.dumps({'compilerOptions':{'target':'es2024','module':'nodenext','moduleResolution':'nodenext','strict':True,'noUnusedLocals':True,'noUnusedParameters':True,'noImplicitOverride':True,'noFallthroughCasesInSwitch':True,'noUncheckedIndexedAccess':True,'exactOptionalPropertyTypes':True,'skipLibCheck':True,'types':['node'],'declaration':True,'outDir':'lib/types','rootDir':'src','rewriteRelativeImportExtensions':True},'include':['src/**/*.ts']}))
            commands=[['node',str(tsc),'--project','tsconfig.isolated.json'],['node',str(tsdown),'--config','tsdown.config.ts','--tsconfig','tsconfig.isolated.json'],['npm','pack','--ignore-scripts','--json','--pack-destination',str(output)],['node','--test','--test-concurrency=1','tests/native.test.mjs'],['node','tests/composition.mjs']]
            env=dict(os.environ,TMPDIR=str(Path(directory)),npm_config_cache=str(Path(directory)/'npm-cache'),npm_config_update_notifier='false',GEOMETRY_BACKEND_PYTHON=sys.executable,GEOMETRY_PROJ_DATABASE='/usr/share/proj/proj.db',GEOMETRY_EVIDENCE=str(output))
            for ordinal,cmd in enumerate(commands):
                if ordinal==2:
                    manifest=json.loads((package/'package.json').read_text())
                    for section in ['dependencies','peerDependencies','devDependencies']:
                        for name,version in manifest.get(section,{}).items():
                            if version.startswith('workspace:'):
                                manifest[section][name]=json.loads((packages[name]/'package.json').read_text())['version']
                    (package/'package.json').write_text(json.dumps(manifest,indent=2)+'\n')
                if ordinal==3:
                    archive=output/f"deepseek-ai-dsh-gis-vector-geometry-{json.loads((package/'package.json').read_text())['version']}.tgz"
                    with tarfile.open(archive) as packed:
                        names=packed.getnames()
                        required_files=['package/lib/index.js','package/lib/backend.py','package/lib/types/index.d.ts','package/README.md','package/cordis.patch.yml','package/LICENSE','package/runtime-requirements.json','package/licenses/QGIS-COPYING','package/lib/types/schema.d.ts','package/README.zh.md','package/licenses/GEOS-COPYING','package/licenses/GDAL-LICENSE.TXT']
                        if any(name not in names for name in required_files):raise RuntimeError('Packed artifact is missing runtime files')
                        artifact=Path(directory)/'artifact';artifact.mkdir();packed.extractall(artifact,filter='data')
                    if any('/src/' in name for name in names): raise RuntimeError('Artifact contains source import path')
                    report['artifact']={'path':str(archive),'sha256':hashlib.sha256(archive.read_bytes()).hexdigest(),'files':names,'manifestWorkspaceRangesResolved':True}
                    helpers=artifact/'sandbox-runner/tests'
                    helpers.mkdir(parents=True)
                    for filename in ('barrier.mjs', 'isolated-broker.mjs'):
                        shutil.copy2(peerhost/'packages/gis/sandbox-runner/tests'/filename,helpers/filename)
                    executable=artifact/'package';(executable/'node_modules').symlink_to(modules,target_is_directory=True);shutil.copytree(package/'tests',executable/'tests');package=executable
                run=subprocess.run(cmd,cwd=package,env=env,text=True,capture_output=True,timeout=180); report['runs'].append({'command':cmd,'returncode':run.returncode,'stdout':run.stdout,'stderr':run.stderr});print(run.stdout,end='');print(run.stderr,end='',file=sys.stderr)
                if run.returncode: return run.returncode
            if not report['artifact']['manifestWorkspaceRangesResolved']:raise RuntimeError('Unresolved workspace range')
            report['sourceHashes']={str(p.relative_to(source)):hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(source.rglob('*')) if p.is_file() and not any(part in ('lib','node_modules','__pycache__','.pytest_cache') for part in p.relative_to(source).parts)}
        report['instanceRemoved']=True; return 0
    except Exception as error:
        report['failure']=repr(error);print(str(error),file=sys.stderr);return 1
    finally:
        report['instanceRemoved']=('directory' in locals() and not Path(directory).exists())
        path.write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')

if __name__=='__main__':raise SystemExit(main())
