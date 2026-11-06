#!/usr/bin/env python3
'''Build and exercise the package in a task-local host projection.'''
import argparse, hashlib, json, os, shutil, subprocess, tempfile
from pathlib import Path

def main():
 p=argparse.ArgumentParser(); p.add_argument('--host',type=Path,required=True); p.add_argument('--output',type=Path,required=True); a=p.parse_args(); host=a.host.resolve(); out=a.output.resolve(); out.mkdir(parents=True,exist_ok=True); report={'runs':[],'instanceRemoved':False,'pythonLauncher':os.environ.get('GIS_PYTHON','/usr/bin/python3'),'host':str(host)}
 package=Path(__file__).resolve().parent
 try:
  report['hostRevision']=subprocess.check_output(['git','-C',str(host),'rev-parse','HEAD'],text=True).strip()
  peerhost=host
  if not (peerhost/'node_modules/.pnpm').is_dir():
   candidates=[host.parent/'dsh', host.parent/'master_gis_harness', Path('/home/master/data/workspace/master_gis/dsh')]
   peerhost=next((p for p in candidates if (p/'node_modules/.pnpm').is_dir()), peerhost)
  manifests=list((peerhost/'packages').glob('*/*/package.json'))+list((peerhost/'vendor').glob('*/package.json')); packages={json.loads(m.read_text())['name']:m.parent for m in manifests}; pnpm=peerhost/'node_modules/.pnpm'
  tsc=next(pnpm.glob('typescript@*/node_modules/typescript/bin/tsc')); esbuild=next(pnpm.glob('esbuild@*/node_modules/esbuild/bin/esbuild'))
  with tempfile.TemporaryDirectory(prefix='gis-spatial-db-host-',dir=os.environ.get('TMPDIR')) as d:
   root=Path(d)/'plugin'; shutil.copytree(package,root,ignore=shutil.ignore_patterns('node_modules','lib','__pycache__','.pytest_cache')); modules=root/'node_modules'; modules.mkdir()
   for name,location in packages.items(): link=modules/name; link.parent.mkdir(parents=True,exist_ok=True); link.symlink_to(location,target_is_directory=True)
   (modules/'@types').symlink_to(peerhost/'node_modules/@types',target_is_directory=True)
   (root/'lib').mkdir(); shutil.copy2(root/'src/backend.py',root/'lib/backend.py')
   (root/'tsconfig.isolated.json').write_text(json.dumps({'compilerOptions':{'target':'es2024','module':'nodenext','moduleResolution':'nodenext','strict':True,'noUncheckedIndexedAccess':True,'exactOptionalPropertyTypes':True,'skipLibCheck':True,'types':['node'],'declaration':True,'outDir':'lib/types','rootDir':'src','rewriteRelativeImportExtensions':True},'include':['src/**/*.ts']}))
   cmds=[['node',str(tsc),'--project','tsconfig.isolated.json'],[str(esbuild),'src/index.ts','--bundle','--platform=node','--format=esm','--packages=external','--outfile=lib/index.js'],['npm','pack','--ignore-scripts','--json','--pack-destination',str(out)]]
   shutil.copytree(root/'tests', root/'tests-built')
   cmds.append(['node','--test','--test-concurrency=1','tests-built/native.test.mjs'])
   for cmd in cmds:
    r=subprocess.run(cmd,cwd=root,text=True,capture_output=True,timeout=120); report['runs'].append({'command':cmd,'returncode':r.returncode,'stdout':r.stdout,'stderr':r.stderr}); print(r.stdout,end=''); print(r.stderr,end='',file=__import__('sys').stderr)
    if r.returncode: return r.returncode
   archive=next(out.glob('deepseek-ai-dsh-gis-spatial-db-*.tgz')); report['artifact']={'path':str(archive),'sha256':hashlib.sha256(archive.read_bytes()).hexdigest()}
  report['instanceRemoved']=True; return 0
 except Exception as e: report['failure']=repr(e); return 1
 finally: (out/'spatial-db-results.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
if __name__=='__main__': raise SystemExit(main())
