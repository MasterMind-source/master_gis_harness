"""Reproducible task-owned host gate: Python behavior, runtime inventory and packed native consumption."""
import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
import time


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--output',type=Path,required=True)
    parser.add_argument('--host',type=Path,required=True)
    parser.add_argument('--reuse-dependencies',action='store_true')
    args=parser.parse_args()
    root=Path(__file__).resolve().parents[4]
    output=args.output.resolve();output.mkdir(parents=True,exist_ok=True)
    tmp=output/'tmp';tmp.mkdir(exist_ok=True)
    env={**os.environ,'TMPDIR':str(tmp),'OPENBLAS_NUM_THREADS':'1','OMP_NUM_THREADS':'1','PYTHONDONTWRITEBYTECODE':'1','GDAL_DRIVER_PATH':'disable','GDAL_PYTHON_DRIVER_PATH':'disable'}
    commands=[]
    report={'sourceRevision':subprocess.check_output(['git','rev-parse','HEAD'],cwd=root,text=True).strip(),'python':sys.executable,'startedAt':time.time(),'commands':commands,'platform':{'Linux':'executed','Windows':'UNVERIFIED'},'scientific':'UNVERIFIED','formalIntegration':'NOT_RUN: Main owns integration'}
    def run(command,label):
        with (output/(label+'.log')).open('w') as log:
            result=subprocess.run(command,cwd=root,env=env,stdout=log,stderr=subprocess.STDOUT)
        commands.append({'command':' '.join(command),'result':'passed' if result.returncode==0 else 'failed','summary':f'exit {result.returncode}; raw log {label}.log'})
        (output/'acceptance.json').write_text(json.dumps(report,indent=2)+'\n')
        if result.returncode:raise SystemExit(result.returncode)
    run([sys.executable,'-m','pytest','-q','packages/gis/raster-grid/tests/test_backend.py'],'python-behavior')
    with (output/'runtime-manifest.json').open('w') as log:
        result=subprocess.run([sys.executable,'packages/gis/raster-grid/src/runtime.py'],cwd=root,env=env,stdout=log,stderr=subprocess.PIPE,text=True)
    commands.append({'command':sys.executable+' packages/gis/raster-grid/src/runtime.py','result':'passed' if result.returncode==0 else 'failed','summary':f'exit {result.returncode}; actual GDAL/PROJ, shared libraries, RPM/license/driver identities in runtime-manifest.json'})
    if result.returncode:raise SystemExit(result.returncode)
    command=[sys.executable,'packages/gis/raster-grid/test-isolated.py','--host',str(args.host.resolve()),'--output',str(output/'native')]
    if args.reuse_dependencies:command.append('--reuse-dependencies')
    run(command,'native-distribution')
    report['completedAt']=time.time();report['A']='Actual GDAL grid operations and numeric oracle tests passed';report['B']='Focused Python behavior passed';report['C']='Packed isolated native Loader/ToolsService/Session consumption passed; formal integration pending Main'
    (output/'acceptance.json').write_text(json.dumps(report,indent=2)+'\n')


if __name__=='__main__':main()
