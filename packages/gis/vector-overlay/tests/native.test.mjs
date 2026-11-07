/** Real packed plugin, native Tools/executor/subprocess; each test owns its root. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, writeFile, rm, readdir, symlink, chmod, rename, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as Native from '@deepseek-ai/dsh-tool-executor-native'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import * as Plugin from '../lib/index.js'

const python = process.env.OVERLAY_BACKEND_PYTHON
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const args = {input:'a.gpkg',layer:'features',overlay:'b.gpkg',overlayLayer:'features',output:'out.gpkg'}
const names = ['intersection','union','difference','erase'].map(n=>'vector.overlay.'+n)
async function setup(options={}) {
 const root=await mkdtemp(join(tmpdir(),'overlay-native-')),ctx=new Context()
 try {
  await ctx.plugin(SystemPrompt);await ctx.plugin(Tools);await ctx.plugin(Native);await ctx.plugin(LocalSubprocessRuntime)
  const fiber=ctx.plugin(Plugin,{python,workspaceRoot:root,qgisPrefix:'/usr',qgisVersion:'3.44.12-Solothurn',gdalVersion:'3.11.5',geosVersion:'3.14.1',maxFileBytes:10485760,maxOutputBytes:10485760,maxFeatures:1000,maxFields:64,maxComparisons:100000,timeoutMs:30000,qcAbsoluteAreaTolerance:0,qcRelativeAreaTolerance:0,...options})
  await fiber
  const agent={id:'overlay-test',session:{id:'overlay-test',header:{cwd:root}}}
  let ordinal=0
  const call=async (parameters=args,name=names[0],signal=new AbortController().signal,caller=agent)=>(await ctx.tools.execute({calls:[{type:'tool-call',id:`overlay-${++ordinal}`,name,arguments:JSON.stringify(parameters)}],agent:caller,signal})).results[0].result
  return {root,ctx,fiber,agent,call,async cleanup(){await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})}}
 }catch(error){await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});throw error}
}
function fixtures(root){execFileSync(python,['-I','-B','tests/fixture.py',root],{timeout:30000})}
function inspect(path){return JSON.parse(execFileSync(python,['-I','-B','-c',`import sys,json
from osgeo import ogr
d=ogr.Open(sys.argv[1]);l=d.GetLayer(0)
print(json.dumps([dict(area=f.GetGeometryRef().GetArea(),attributes=f.items()) for f in l]))`,path],{encoding:'utf8'}))}
async function cleanStage(s){assert.equal((await readdir(s.root)).some(n=>n.startsWith('.gis-vector-overlay-')),false)}
function dead(pid){assert.throws(()=>process.kill(pid,0),{code:'ESRCH'})}

// Backend completion is observable before the launcher releases stdout. Tests mutate
// only their own resources at this barrier, and exercise the production engine unchanged.
async function gated(options={}) {
 const directory=await mkdtemp(join(tmpdir(),'overlay-gate-')),launcher=join(directory,'python'),ready=join(directory,'ready'),release=join(directory,'release')
 await writeFile(launcher,`#!${python}
import json,os,pathlib,subprocess,sys,time
request=sys.stdin.read();q=json.loads(request)
run=subprocess.run([${JSON.stringify(python)},*sys.argv[1:]],input=request,text=True,capture_output=True)
if q['mode']==${JSON.stringify(options.mode??'overlay')}:
 pathlib.Path(${JSON.stringify(ready)}).write_text(json.dumps({'pid':os.getpid(),'mode':q['mode'],'returncode':run.returncode,'output':q['output'],'stdout':run.stdout,'stderr':run.stderr}))
 while not pathlib.Path(${JSON.stringify(release)}).exists():time.sleep(.01)
sys.stdout.write(run.stdout);sys.stderr.write(run.stderr);sys.exit(run.returncode)
`)
 await chmod(launcher,0o700)
 let s
 try{s=await setup({...options,python:launcher});fixtures(s.root)}catch(error){await rm(directory,{recursive:true,force:true});throw error}
 return {...s,ready,async release(){await writeFile(release,'release')},async cleanup(){try{await s.cleanup()}finally{await rm(directory,{recursive:true,force:true})}}}
}
async function barrier(s){
 const deadline=Date.now()+15000
 while(Date.now()<deadline){
  try{return JSON.parse(await readFile(s.ready,'utf8'))}catch(error){if(error.code!=='ENOENT'&&!(error instanceof SyntaxError))throw error}
  await new Promise(resolve=>setTimeout(resolve,10))
 }
 throw new Error('Backend completion barrier not reached')
}

test('native schemas, exact success/rendered receipt, strict errors, unique ownership and disposal',async()=>{
 const s=await setup()
 try {
  fixtures(s.root)
  const schemas=s.ctx.tools.schemas();assert.deepEqual(schemas.map(x=>x.name).sort(),[...names].sort())
  for(const schema of schemas){assert.deepEqual([...schema.parameters.required].sort(),Object.keys(args).sort());for(const p of Object.values(schema.parameters.properties))assert.equal(p.type,'string')}
  const original={a:hash(await readFile(join(s.root,'a.gpkg'))),b:hash(await readFile(join(s.root,'b.gpkg')))}
  for(const [index,name] of names.entries()){
   const output=`out-${index}.gpkg`,r=await s.call({...args,output},name);assert.equal(r.isError,false,JSON.stringify(r))
   const v=r.value;assert.equal(v.success,true);assert.equal(v.tool,name);assert.equal(v.plugin,'gis-vector-overlay');assert.equal(v.variant,'qgis');assert.equal(v.sessionId,s.agent.session.id);assert.match(v.callId,/overlay-/)
   assert.equal(v.output.sha256,hash(await readFile(join(s.root,output))));assert.equal(v.inputs[0].sha256,original.a);assert.equal(v.inputs[1].sha256,original.b);assert.equal(v.execution.taskId,process.env.GIS_TASK_ID??null);assert.equal(v.execution.runId,process.env.GIS_TASK_RUN_ID??null)
   assert.equal(v.engine.qgisVersion,'3.44.12-Solothurn');assert.equal(v.engine.gdalVersion,'3.11.5');assert.equal(v.engine.geosVersion,'3.14.1');assert.match(v.engine.helperSha256,/^[a-f0-9]{64}$/)
   assert.equal(v.qc.inputHashesUnchanged,true);assert.equal(v.qc.operationCheck,true);assert.equal(v.qc.attributesPreserved,true);assert.equal(v.scientificStatus,'UNVERIFIED');assert.equal(v.businessStatus,'UNVERIFIED')
   const rows=inspect(join(s.root,output));assert.equal(rows.reduce((n,r)=>n+r.area,0),[4,22,12,12][index]);assert.equal(rows.length,[1,3,1,1][index]);assert.equal(r.content[0].type,'text');assert.equal(JSON.parse(r.content[0].text).tool,name)
   if(index===1&&process.env.OVERLAY_EVIDENCE)await writeFile(join(process.env.OVERLAY_EVIDENCE,'union-receipt.json'),JSON.stringify(v,null,2)+'\n')
  }
  assert.equal(hash(await readFile(join(s.root,'a.gpkg'))),original.a);assert.equal(hash(await readFile(join(s.root,'b.gpkg'))),original.b);await cleanStage(s)
  for(const bad of [{},{...args,extra:true},{...args,layer:1},{...args,input:'../escape.gpkg'},{...args,overlay:'/tmp/escape.gpkg'},{...args,layer:'features|layername=evil'},{...args,output:'a.gpkg'}])assert.equal((await s.call(bad)).isError,true)
  assert.equal((await s.call(args,'vector.clip')).isError,true)
  assert.throws(()=>s.ctx.tools.register(defineTool({name:names[0],description:'Duplicate registration test',parameters:{},output:{schema:{type:'string'},render:(_a,v)=>[{type:'text',text:v}]},async execute(){return 'duplicate'}})),/already registered/)
  await s.fiber.dispose();assert.equal(s.ctx.tools.schemas().length,0);assert.equal((await s.call(args)).isError,true)
 }finally{await s.cleanup()}
})

test('workspace authorization, symlinks, sidecars, malformed files and nooverwrite',async()=>{
 const s=await setup(),outside=await mkdtemp(join(tmpdir(),'overlay-outside-'))
 try{
  fixtures(s.root)
  for(const source of ['crs','invalid','null','emptygeom','point','z','m','reserved','collision']){const r=await s.call({...args,input:source+'.gpkg'});assert.equal(r.isError,true,source);assert.equal((await readdir(s.root)).includes(args.output),false);await cleanStage(s)}
  await symlink(join(s.root,'a.gpkg'),join(s.root,'link.gpkg'));assert.equal((await s.call({...args,input:'link.gpkg'})).isError,true)
  await symlink(outside,join(s.root,'elsewhere'));assert.equal((await s.call({...args,output:'elsewhere/out.gpkg'})).isError,true)
  await writeFile(join(s.root,'bad.gpkg'),'invalid');assert.equal((await s.call({...args,input:'bad.gpkg'})).isError,true)
  await writeFile(join(s.root,'out.gpkg'),'keep');assert.equal((await s.call(args)).isError,true);assert.equal(await readFile(join(s.root,'out.gpkg'),'utf8'),'keep');await rm(join(s.root,'out.gpkg'))
  await writeFile(join(s.root,'b.gpkg-wal'),'busy');assert.equal((await s.call(args)).isError,true);await rm(join(s.root,'b.gpkg-wal'))
  assert.equal((await s.call(args,names[0],undefined,{id:'other',session:{id:'other',header:{cwd:outside}}})).isError,true)
  assert.equal((await s.call(args,names[0],undefined,null)).isError,true)
 }finally{await s.cleanup();await rm(outside,{recursive:true,force:true})}
})

test('real empty outputs are successful and asymmetric reverse keeps B-A',async()=>{
 const s=await setup()
 try{
  fixtures(s.root)
  for(const [operation,b] of [['intersection','disjoint'],['intersection','touch'],['difference','cover'],['erase','cover']]){
   const output=`${operation}-${b}.gpkg`,r=await s.call({...args,overlay:b+'.gpkg',output},'vector.overlay.'+operation);assert.equal(r.isError,false,JSON.stringify(r));assert.equal(r.value.output.count,0);assert.equal(r.value.qc.emptyResult,true);assert.deepEqual(inspect(join(s.root,output)),[])
  }
  const r=await s.call({...args,input:'b.gpkg',overlay:'a.gpkg',output:'reverse.gpkg'},names[2]);assert.equal(r.isError,false,JSON.stringify(r));assert.equal(inspect(join(s.root,'reverse.gpkg')).reduce((a,b)=>a+b.area,0),6)
 }finally{await s.cleanup()}
})

test('real in-flight cancellation, BUSY and disposal join child exit and cleanup',async()=>{
 for(const action of ['cancel','dispose']){
  const s=await gated()
  try{
   const controller=new AbortController(),pending=s.call(args,names[1],controller.signal),ready=await barrier(s)
   assert.equal(ready.returncode,0,ready.stdout+ready.stderr);process.kill(ready.pid,0)
   const busy=await s.call({...args,output:'other.gpkg'});assert.equal(busy.isError,true);assert.match(JSON.stringify(busy),/BUSY/)
   if(action==='cancel')controller.abort();else await s.fiber.dispose()
   const r=await pending;assert.equal(r.isError,true);assert.match(JSON.stringify(r),/CANCELLED/);dead(ready.pid);assert.equal((await readdir(s.root)).includes(args.output),false);await cleanStage(s)
   if(action==='dispose')assert.equal(s.ctx.tools.schemas().length,0)
  }finally{await s.cleanup()}
 }
})

test('pre-abort, real deadline and missing backend give visible native errors',async()=>{
 const s=await setup()
 try{assert.equal((await s.call(args,names[0],AbortSignal.abort())).isError,true)}finally{await s.cleanup()}
 const timed=await gated({timeoutMs:3000})
 try{const pending=timed.call(args),ready=await barrier(timed);assert.equal(ready.returncode,0,ready.stdout);const r=await pending;assert.equal(r.isError,true);assert.match(JSON.stringify(r),/TIMEOUT/);dead(ready.pid);await cleanStage(timed)}finally{await timed.cleanup()}
 const missing=await setup({python:'/no-overlay-python'})
 try{fixtures(missing.root);const r=await missing.call(args);assert.equal(r.isError,true);assert.match(JSON.stringify(r),/NOT_READY/);await cleanStage(missing)}finally{await missing.cleanup()}
})

for(const change of ['destination','a','b'])test(`concurrent ${change} write cannot publish an unchecked output`,async()=>{
 const s=await gated()
 try{
  const pending=s.call(args),ready=await barrier(s);assert.equal(ready.returncode,0,ready.stdout)
  const path=join(s.root,change==='destination'?args.output:change+'.gpkg')
  await writeFile(path,'concurrent owner',{flag:change==='destination'?'wx':'w'});await s.release()
  const r=await pending;assert.equal(r.isError,true);dead(ready.pid)
  if(change==='destination')assert.equal(await readFile(path,'utf8'),'concurrent owner');else assert.equal((await readdir(s.root)).includes(args.output),false)
  await cleanStage(s)
 }finally{await s.cleanup()}
})

for(const corruption of ['attribute','geometry','lineage','deleted'])test(`independent QC refuses ${corruption} tampering before publication`,async()=>{
 const s=await gated()
 try{
  const pending=s.call(args),ready=await barrier(s);assert.equal(ready.returncode,0,ready.stdout)
  execFileSync(python,['-I','-B','-c',`from osgeo import ogr
import sys
d=ogr.Open(sys.argv[1],1);l=d.GetLayer(0);f=l.GetNextFeature()
if sys.argv[2]=='attribute': f.SetField('name','tamper')
elif sys.argv[2]=='lineage': f.SetField('source_a_row',99)
elif sys.argv[2]=='geometry': f.SetGeometry(ogr.CreateGeometryFromWkt('MULTIPOLYGON (((0 0,1 0,1 1,0 1,0 0)))'))
else: l.DeleteFeature(f.GetFID())
if sys.argv[2]!='deleted':l.SetFeature(f)
`,ready.output,corruption],{timeout:30000})
  await s.release();const r=await pending;assert.equal(r.isError,true);assert.match(JSON.stringify(r),/QC_FAILED/);assert.equal((await readdir(s.root)).includes(args.output),false);dead(ready.pid);await cleanStage(s)
 }finally{await s.cleanup()}
})

for(const change of ['moved','replacement','foreign-file','foreign-directory','symlink','result-identity','channel-identity'])test(`cleanup preserves ${change} ownership anomaly`,async()=>{
 const s=await gated()
 try{
  const controller=new AbortController(),pending=s.call(args,names[0],controller.signal),ready=await barrier(s);assert.equal(ready.returncode,0,ready.stdout)
  const stage=join(s.root,(await readdir(s.root)).find(n=>n.startsWith('.gis-vector-overlay-')))
  let foreign
  if(change==='moved'||change==='replacement'){
   await rename(stage,stage+'-saved')
   if(change==='replacement'){await mkdir(stage);foreign=join(stage,'keep');await writeFile(foreign,'foreign owner')}
  }else if(change==='foreign-file'){foreign=join(stage,'keep');await writeFile(foreign,'foreign owner')}
  else if(change==='foreign-directory'){await mkdir(join(stage,'foreign'));foreign=join(stage,'foreign','keep');await writeFile(foreign,'foreign owner')}
  else if(change==='symlink'){foreign=join(s.root,'keep');await writeFile(foreign,'foreign owner');await symlink(foreign,join(stage,'foreign-link'))}
  else {foreign=join(stage,change==='result-identity'?'result.gpkg':'creation-identity.json');await rename(foreign,join(s.root,'saved'));await writeFile(foreign,'foreign owner')}
  controller.abort();const r=await pending;assert.equal(r.isError,true);assert.match(JSON.stringify(r),/CLEANUP_OWNERSHIP/);dead(ready.pid)
  if(foreign)assert.equal(await readFile(foreign,'utf8'),'foreign owner')
  assert.equal((await readdir(s.root)).includes(args.output),false)
 }finally{await s.cleanup()}
})

for(const option of [{maxFileBytes:1},{maxOutputBytes:1},{maxFields:4},{maxFeatures:1},{maxComparisons:1},{qgisVersion:'wrong'}])test(`configured budget/readiness refusal ${JSON.stringify(option)}`,async()=>{
 const s=await setup(option)
 try{
  fixtures(s.root)
  const r=await s.call({...args,input:option.maxFeatures?'multi.gpkg':'a.gpkg'},names[1]);assert.equal(r.isError,true);assert.equal((await readdir(s.root)).includes(args.output),false);await cleanStage(s)
 }finally{await s.cleanup()}
})


test('real cordis.yml Loader composition loads packed artifact, calls Tool and removes ownership',async()=>{
 const root=await mkdtemp(join(tmpdir(),'overlay-loader-')),ctx=new Context()
 try{
  fixtures(root)
  const config={python,workspaceRoot:root,qgisPrefix:'/usr',qgisVersion:'3.44.12-Solothurn',gdalVersion:'3.11.5',geosVersion:'3.14.1',maxFileBytes:10485760,maxOutputBytes:10485760,maxFeatures:1000,maxFields:64,maxComparisons:10000,timeoutMs:30000,qcAbsoluteAreaTolerance:0,qcRelativeAreaTolerance:0}
  const rows=[{id:'prompt',name:import.meta.resolve('@deepseek-ai/dsh-system-prompt')},{id:'tools',name:import.meta.resolve('@deepseek-ai/dsh-tools')},{id:'native',name:import.meta.resolve('@deepseek-ai/dsh-tool-executor-native')},{id:'subprocess',name:import.meta.resolve('@deepseek-ai/dsh-subprocess-local')},{id:'overlay',name:new URL('../lib/index.js',import.meta.url).href,config}]
  const filename=join(root,'cordis.yml');await writeFile(filename,JSON.stringify(rows))
  ctx.baseUrl=pathToFileURL(root).href+'/'
  await ctx.plugin(Loader);ctx.loader.builtins.include=Include
  await ctx.loader.create({name:'cordis:include',config:{path:pathToFileURL(filename).href}});await ctx.loader.await()
  assert.deepEqual(ctx.tools.schemas().map(x=>x.name).sort(),[...names].sort())
  const agent={id:'loader-agent',session:{id:'loader-session',header:{cwd:root}}}
  const batch=await ctx.tools.execute({calls:[{type:'tool-call',id:'loader-call',name:names[1],arguments:JSON.stringify(args)}],agent,signal:new AbortController().signal})
  const r=batch.results[0].result;assert.equal(r.isError,false,JSON.stringify(r));assert.equal(r.value.output.count,3);assert.equal(r.value.sessionId,'loader-session');assert.equal(inspect(join(root,args.output)).reduce((n,f)=>n+f.area,0),22)
  await ctx.fiber.dispose();assert.equal((await readdir(root)).some(n=>n.startsWith('.gis-vector-overlay-')),false)
 }finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})}
})
