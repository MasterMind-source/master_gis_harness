/** Actual built package / native provider integration. Each test owns a private root. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, writeFile, rm, readdir, symlink, chmod, rename, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as Native from '@deepseek-ai/dsh-tool-executor-native'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import * as Plugin from '../lib/index.js'

const python = process.env.COORDINATE_BACKEND_PYTHON
const database = process.env.COORDINATE_PROJ_DATABASE
const digest = data => createHash('sha256').update(data).digest('hex')
async function setup(options = {}) {
  const root = await mkdtemp(join(tmpdir(),'coordinate-test-'))
  const ctx = new Context()
  try {
    await ctx.plugin(SystemPrompt); await ctx.plugin(Tools); await ctx.plugin(Native); await ctx.plugin(LocalSubprocessRuntime)
    const fiber = ctx.plugin(Plugin,{python,projDatabase:database,workspaceRoot:root,timeoutMs:30000,...options}); await fiber
    const exec = {workspaceRoot:root,sessionId:'coordinate-native-test',callId:'point-call',signal:new AbortController().signal}
    // Native batch takes the real pipeline and its Host-issued Session context; no mocked Tools or subprocess services.
    const agent = {id:exec.sessionId, session:{id:exec.sessionId,header:{cwd:root}}}
    let ordinal = 0
    const call = async (args, signal = exec.signal) => (await ctx.tools.execute({calls:[{type:'tool-call',id:`native-${++ordinal}`,name:'vector.reproject',arguments:JSON.stringify(args)}],signal,agent})).results[0].result
    return {root,ctx,fiber,exec,call,service:ctx.gisCoordinate,async cleanup(){await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})}}
  } catch (error) {await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});throw error}
}
const request = {sourceCrs:'EPSG:4326',targetCrs:'EPSG:32654',axisOrder:'traditional_xy',points:[[141,35],[139.75,35.68]]}
const inputs = {input:'Point-4326.gpkg',layer:'features',targetCrs:'EPSG:32654',output:'result.gpkg'}
function fixtures(root) { execFileSync(python,['-I','-B','tests/fixture.py',root],{timeout:30000}) }

test('native mount, strict four-string schema, point service, controls, failures, disposal',async () => {
 const s=await setup()
 try {
  const schemas=s.ctx.tools.schemas(); assert.equal(schemas.length,1);assert.equal(schemas[0].name,'vector.reproject')
  const schema=schemas[0].parameters; assert.deepEqual([...schema.required].sort(),['input','layer','output','targetCrs']); for(const p of Object.values(schema.properties))assert.equal(p.type,'string')
  const value=await s.service.coordinateTransformPoints(request,s.exec);assert.equal(value.ok,true)
  assert.ok(Math.abs(value.points[0][0]-500000)<.001);assert.ok(Math.abs(value.points[0][1]-3873043.064534261)<.001)
  assert.ok(Math.abs(value.points[1][0]-386884.202178216)<.001);assert.ok(Math.abs(value.points[1][1]-3949176.473055915)<.001)
  assert.match(value.operation.pipeline,/utm/); assert.match(value.operation.databaseIdentity,/^sha256:[a-f0-9]{64}$/);assert.equal(value.operation.networkEnabled,false);assert.deepEqual(value.operation.grids,[]);assert.equal(value.operation.ballpark,false);assert.equal(value.scientificStatus,'UNVERIFIED');assert.equal(value.qc.numericErrorEvaluated,false);assert.equal(value.execution.taskId,process.env.GIS_TASK_ID??null);assert.equal(value.execution.runId,process.env.GIS_TASK_RUN_ID??null);assert.match(value.operation.pythonVersion,/^3\./);assert.match(value.operation.backendSha256,/^[a-f0-9]{64}$/)
  if(process.env.COORDINATE_EVIDENCE)await writeFile(join(process.env.COORDINATE_EVIDENCE,'point-receipt.json'),JSON.stringify(value,null,2)+'\n')
  const reverse=await s.service.coordinateTransformPoints({...request,sourceCrs:request.targetCrs,targetCrs:request.sourceCrs,points:value.points},s.exec);assert.equal(reverse.ok,true);assert.ok(Math.abs(reverse.points[1][0]-139.75)<1e-8)
  for (const bad of [{...request,points:[]},{...request,points:Array(1001).fill([141,35])},{...request,points:[[141,35,0]]},{...request,points:[[NaN,35]]},{...request,axisOrder:'lat_lon'},{...request,extra:true},{...request,points:[[35,141]]},{...request,sourceCrs:'EPSG:3857'},{...request,targetCrs:request.sourceCrs},{...request,points:[[141,35],[141,95]]},{...request,sourceCrs:'EPSG:32654',targetCrs:'EPSG:4326',points:[[99999,0]]}]) {
   const failure=await s.service.coordinateTransformPoints(bad,s.exec);assert.equal(failure.ok,false);assert.equal('points' in failure,false)
  }
  assert.equal((await s.call({})).isError,true)
  const saved=s.service;await s.fiber.dispose();assert.equal(s.ctx.tools.schemas().length,0);assert.equal((await saved.coordinateTransformPoints(request,s.exec)).ok,false);assert.equal((await s.call(inputs)).isError,true)
 } finally {await s.cleanup()}
})

test('actual native reproject: all six geometry families in both directions, source hashes and receipts',async () => {
 const s=await setup()
 try {
  fixtures(s.root)
  for (const family of ['Point','LineString','Polygon','MultiPoint','MultiLineString','MultiPolygon']) for(const epsg of [4326,32654]) {
   const input=`${family}-${epsg}.gpkg`, output=`out-${family}-${epsg}.gpkg`, before=digest(await readFile(join(s.root,input)))
   const result=await s.call({input,layer:'features',targetCrs:`EPSG:${epsg===4326?32654:4326}`,output})
   assert.equal(result.isError,false,JSON.stringify(result));const value=result.value
   assert.equal(value.success,true);assert.equal(value.execution.taskId,process.env.GIS_TASK_ID??null);assert.equal(value.execution.runId,process.env.GIS_TASK_RUN_ID??null);assert.match(value.engine.operation.pythonVersion,/^3\./);assert.equal(value.sessionId,s.exec.sessionId);assert.equal(value.input.sha256,before);assert.equal(digest(await readFile(join(s.root,input))),before);assert.equal(value.qc.passed,true);assert.equal(value.qc.featureCount,2);assert.equal(value.qc.fieldsPreserved,true);assert.equal(value.output.sha256,digest(await readFile(join(s.root,output))));assert.equal(value.output.layer,'reproject');if(family==='Point'&&epsg===4326&&process.env.COORDINATE_EVIDENCE)await writeFile(join(process.env.COORDINATE_EVIDENCE,'vector-receipt.json'),JSON.stringify(value,null,2)+'\n')
  }
  assert.equal((await readdir(s.root)).some(n=>n.startsWith('.gis-coordinate-')),false)
  for (const input of ['Z-4326.gpkg','M-4326.gpkg','invalid-4326.gpkg','range-4326.gpkg','axis-4326.gpkg','unknown.gpkg','empty.gpkg','many.gpkg']) {
   const result=await s.call({...inputs,input,output:'rejected.gpkg'});assert.equal(result.isError,true,input);assert.equal((await readdir(s.root)).includes('rejected.gpkg'),false)
  }
  for (const bad of [{...inputs,input:'../evil.gpkg'},{...inputs,input:'/tmp/evil.gpkg'},{...inputs,input:'http://bad/a.gpkg'},{...inputs,output:'../evil.gpkg'},{...inputs,output:inputs.input},{...inputs,layer:'features;DROP TABLE features'},{...inputs,targetCrs:'EPSG:3857'},{...inputs,layer:'missing'}])assert.equal((await s.call(bad)).isError,true)
  await symlink(join(s.root,inputs.input),join(s.root,'link.gpkg'));assert.equal((await s.call({...inputs,input:'link.gpkg'})).isError,true)
  await writeFile(join(s.root,'bad.gpkg'),'not sqlite');assert.equal((await s.call({...inputs,input:'bad.gpkg'})).isError,true)
  await writeFile(join(s.root,'occupied.gpkg'),'keep');assert.equal((await s.call({...inputs,output:'occupied.gpkg'})).isError,true);assert.equal(await readFile(join(s.root,'occupied.gpkg'),'utf8'),'keep')
  await writeFile(join(s.root,inputs.input+'-wal'),'busy');assert.equal((await s.call(inputs)).isError,true);await rm(join(s.root,inputs.input+'-wal'))
 } finally {await s.cleanup()}
})

test('overlap refuses BUSY, pre-cancel and deadline join, missing backend is explicit',async () => {
 const s=await setup()
 try {
  const first=s.service.coordinateTransformPoints(request,s.exec), second=await s.service.coordinateTransformPoints(request,s.exec)
  assert.equal(second.error.code,'BUSY');assert.equal((await first).ok,true)
  const cancelled=await s.service.coordinateTransformPoints(request,{...s.exec,signal:AbortSignal.abort()});assert.equal(cancelled.error.code,'CANCELLED')
  const running=s.service.coordinateTransformPoints(request,s.exec);await s.fiber.dispose();assert.equal((await running).error.code,'CANCELLED')
 } finally {await s.cleanup()}
 for(const options of [{timeoutMs:1},{python:'/missing-coordinate-python'}]) {
  const t=await setup(options)
  try {const result=await t.service.coordinateTransformPoints(request,t.exec);assert.equal(result.ok,false);assert.equal(result.error.code,options.timeoutMs?'TIMEOUT':'NOT_READY')}finally{await t.cleanup()}
 }
})

// A real launcher runs the unchanged backend, then holds its result at an observable
// filesystem barrier. Cancellation must stop that live process and join cleanup.
async function gatedSetup(timeoutMs=30000) {
 const directory=await mkdtemp(join(tmpdir(),'coordinate-launcher-'))
 const launcher=join(directory,'python-gate'),ready=join(directory,'ready'),release=join(directory,'release')
 await writeFile(launcher,`#!${python}
import json,os,pathlib,subprocess,sys,time
request=sys.stdin.read()
run=subprocess.run([${JSON.stringify(python)},*sys.argv[1:]],input=request,text=True,capture_output=True)
if not pathlib.Path(${JSON.stringify(release)}).exists():
 pathlib.Path(${JSON.stringify(ready)}).write_text(json.dumps({'pid':os.getpid(),'mode':json.loads(request)['mode'],'returncode':run.returncode}))
 while not pathlib.Path(${JSON.stringify(release)}).exists():time.sleep(.01)
sys.stdout.write(run.stdout);sys.stderr.write(run.stderr);sys.exit(run.returncode)
`)
 await chmod(launcher,0o700)
 let s
 try {s=await setup({python:launcher,timeoutMs})}catch(error){await rm(directory,{recursive:true,force:true});throw error}
 return {...s,ready,async release(){await writeFile(release,'release')},async cleanup(){try{await s.cleanup()}finally{await rm(directory,{recursive:true,force:true})}}}
}
async function barrier(s) {
 const limit=Date.now()+10000
 while(Date.now()<limit){
  try{return JSON.parse(await readFile(s.ready,'utf8'))}catch(error){if(error.code!=='ENOENT'&&!(error instanceof SyntaxError))throw error}
  await new Promise(resolve=>setTimeout(resolve,10))
 }
 throw new Error('Real backend result barrier not reached')
}
function dead(pid){assert.throws(()=>process.kill(pid,0),{code:'ESRCH'})}

test('real in-flight vector cancellation joins process exit and private cleanup',async()=>{
 const s=await gatedSetup()
 try{
  fixtures(s.root);const before=digest(await readFile(join(s.root,inputs.input))),controller=new AbortController()
  const pending=s.call(inputs,controller.signal),ready=await barrier(s)
  assert.equal(ready.mode,'vector');assert.equal(ready.returncode,0);process.kill(ready.pid,0)
  controller.abort();const result=await pending;assert.equal(result.isError,true);dead(ready.pid)
  assert.equal(digest(await readFile(join(s.root,inputs.input))),before)
  assert.equal((await readdir(s.root)).includes(inputs.output),false);assert.equal((await readdir(s.root)).some(n=>n.startsWith('.gis-coordinate-')),false)
 }finally{await s.cleanup()}
})

test('real in-flight deadline terminates launcher after backend completion',async()=>{
 const s=await gatedSetup(5000)
 try{
  const pending=s.service.coordinateTransformPoints(request,s.exec),ready=await barrier(s)
  assert.equal(ready.returncode,0);process.kill(ready.pid,0)
  const result=await pending;assert.equal(result.error.code,'TIMEOUT');dead(ready.pid)
 }finally{await s.cleanup()}
})

for(const change of ['destination','source'])test(`real concurrent ${change} change refuses publication`,async()=>{
 const s=await gatedSetup()
 try{
  fixtures(s.root);const before=digest(await readFile(join(s.root,inputs.input)))
  const pending=s.call(inputs),ready=await barrier(s);assert.equal(ready.returncode,0)
  const file=join(s.root,change==='source'?inputs.input:inputs.output)
  await writeFile(file,change==='source'?'changed by source owner':'concurrent owner',{flag:change==='source'?'w':'wx'})
  await s.release();const result=await pending;assert.equal(result.isError,true);dead(ready.pid)
  if(change==='destination'){assert.equal(await readFile(file,'utf8'),'concurrent owner');assert.equal(digest(await readFile(join(s.root,inputs.input))),before)}
  else assert.equal((await readdir(s.root)).includes(inputs.output),false)
  assert.equal((await readdir(s.root)).some(n=>n.startsWith('.gis-coordinate-')),false)
 }finally{await s.cleanup()}
})

test('deployment root and native Session authorization are both enforced',async()=>{
 const s=await setup(),outside=await mkdtemp(join(tmpdir(),'coordinate-outside-'))
 try{
  const result=await s.service.coordinateTransformPoints(request,{...s.exec,workspaceRoot:outside})
  assert.equal(result.ok,false);assert.equal(result.error.code,'WORKSPACE')
  const missing=await s.service.coordinateTransformPoints(request,{...s.exec,sessionId:''});assert.equal(missing.ok,false)
 }finally{await s.cleanup();await rm(outside,{recursive:true,force:true})}
})

for (const change of ['replacement', 'moved', 'unknown-file', 'unknown-directory', 'symlink']) test(`private cleanup preserves ownership anomaly: ${change}`,async()=>{
 const s=await gatedSetup()
 try {
  fixtures(s.root);const controller=new AbortController(),pending=s.call(inputs,controller.signal),ready=await barrier(s)
  const name=(await readdir(s.root)).find(n=>n.startsWith('.gis-coordinate-'));assert.ok(name)
  const path=join(s.root,name),saved=path+'-original'
  let foreign
  if(change==='replacement'||change==='moved'){
   await rename(path,saved)
   if(change==='replacement'){await mkdir(path);foreign=join(path,'foreign-owner.txt');await writeFile(foreign,'must survive')}
  }else if(change==='unknown-file'){foreign=join(path,'foreign-owner.txt');await writeFile(foreign,'must survive')}
  else if(change==='unknown-directory'){foreign=join(path,'foreign');await mkdir(foreign);await writeFile(join(foreign,'keep'),'must survive')}
  else{foreign=join(s.root,'foreign-owner.txt');await writeFile(foreign,'must survive');await symlink(foreign,join(path,'unowned-link'))}
  controller.abort();const result=await pending;assert.equal(result.isError,true);dead(ready.pid)
  assert.match(JSON.stringify(result),/CLEANUP_OWNERSHIP/)
  if(foreign)assert.equal(await readFile(change==='unknown-directory'?join(foreign,'keep'):foreign,'utf8'),'must survive')
  if(change==='replacement'||change==='moved')assert.ok((await readdir(saved)).includes('source.gpkg'))
  assert.equal((await readdir(s.root)).includes(inputs.output),false)
 }finally{await s.cleanup()}
})
test('real active fiber disposal joins backend exit and private cleanup',async()=>{
 const s=await gatedSetup()
 try{fixtures(s.root);const pending=s.call(inputs),ready=await barrier(s);process.kill(ready.pid,0);await s.fiber.dispose();dead(ready.pid);assert.equal((await pending).isError,true);assert.equal(s.ctx.tools.schemas().length,0);assert.equal((await readdir(s.root)).some(n=>n.startsWith('.gis-coordinate-')),false)}finally{await s.cleanup()}
})

for (const change of ['backend-result', 'identity-channel']) test(`creation identity preserves replaced ${change} after real backend barrier`,async()=>{
 const s=await gatedSetup()
 try{
  fixtures(s.root);const controller=new AbortController(),pending=s.call(inputs,controller.signal),ready=await barrier(s)
  assert.equal(ready.returncode,0)
  const name=(await readdir(s.root)).find(n=>n.startsWith('.gis-coordinate-'));assert.ok(name)
  const path=join(s.root,name,change==='backend-result'?'reproject.gpkg':'creation-identity.json'),moved=join(s.root,'moved')
  const original=await readFile(path);await rename(path,moved);await writeFile(path,'foreign owner')
  controller.abort();const result=await pending;dead(ready.pid)
  assert.equal(result.isError,true);assert.match(JSON.stringify(result),/CLEANUP_OWNERSHIP/)
  assert.equal(await readFile(path,'utf8'),'foreign owner');assert.deepEqual(await readFile(moved),original)
  assert.equal((await readdir(s.root)).includes(inputs.output),false)
 }finally{await s.cleanup()}
})
