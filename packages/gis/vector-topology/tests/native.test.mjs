import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as Native from '@deepseek-ai/dsh-tool-executor-native'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import * as Plugin from '@deepseek-ai/dsh-gis-vector-topology'
import { chmod } from 'node:fs/promises'
const python=process.env.TOPOLOGY_PYTHON
const digest=b=>createHash('sha256').update(b).digest('hex')
async function setup(options={}) {
 const root=await mkdtemp(join(tmpdir(),'gis-topology-')),ctx=new Context()
 try {
  await ctx.plugin(SystemPrompt);await ctx.plugin(Tools);await ctx.plugin(Native);await ctx.plugin(LocalSubprocessRuntime)
  const fiber=ctx.plugin(Plugin,{python,workspaceRoot:root,maxFileBytes:16777216,maxOutputBytes:2097152,maxFeatures:100,maxPairs:1000,maxVertices:10000,maxIssues:100,timeoutMs:30000,...options});await fiber
  const agent={id:'topology-session',session:{id:'topology-session',header:{cwd:root}}};let n=0
  const call=async(args,signal=new AbortController().signal)=> (await ctx.tools.execute({calls:[{type:'tool-call',id:`topology-${++n}`,name:'vector.topology.validate',arguments:JSON.stringify(args)}],signal,agent})).results[0].result
  return {root,ctx,fiber,call,async cleanup(){await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})}}
 } catch(e) {await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});throw e}
}
const arg=(input,rules,domain,more={})=>({input,layer:'features',rules,ruleSetVersion:'topology-v1',maxIssues:100,...(domain?{domain:{input:'domain.gpkg',layer:'coverage'}}:{}),...more})
test('real native Tool schema, execution, snapshots, refusals and disposal',async()=>{
 const s=await setup();try {
  execFileSync(python,['-B','tests/fixture.py',s.root],{timeout:30000});
  assert.deepEqual(s.ctx.tools.schemas().map(x=>x.name),['vector.topology.validate'])
  const before=digest(await readFile(join(s.root,'overlap.gpkg')))
  const overlap=await s.call(arg('overlap.gpkg',['must_not_overlap'],true));assert.equal(overlap.isError,false,JSON.stringify(overlap));assert.deepEqual(overlap.value.issues[0].featureFids,['21','22']);assert.equal(overlap.value.issues[0].area,2);assert.equal(overlap.value.inputUnchanged,true);assert.equal(overlap.value.engine.geos,'3.14.1');assert.equal(overlap.value.callId,'topology-1');assert.equal(overlap.value.origins.taskId,process.env.GIS_TASK_ID);assert.equal(digest(await readFile(join(s.root,'overlap.gpkg'))),before)
  for(const bad of [arg('overlap.gpkg',['must_not_have_gaps'],false),arg('../overlap.gpkg',['geometry_validity']),{...arg('overlap.gpkg',['geometry_validity']),rules:['other']},arg('missing.gpkg',['geometry_validity'])]) assert.equal((await s.call(bad)).isError,true)
  await symlink(join(s.root,'overlap.gpkg'),join(s.root,'link.gpkg'));assert.equal((await s.call(arg('link.gpkg',['geometry_validity']))).isError,true)
  assert.equal((await readdir(s.root)).some(x=>x.startsWith('.gis-vector-topology-')),false)
  await s.fiber.dispose();assert.equal(s.ctx.tools.schemas().length,0);assert.equal((await s.call(arg('overlap.gpkg',['geometry_validity']))).isError,true)
 } finally {await s.cleanup()}
})
test('missing runtime is explicit and does not fall back',async()=>{const s=await setup({python:'/no/such/python'});try{execFileSync(python,['-B','tests/fixture.py',s.root],{timeout:30000});const r=await s.call(arg('bowtie.gpkg',['geometry_validity']));assert.equal(r.isError,true);assert.match(JSON.stringify(r),/BACKEND_UNAVAILABLE/)}finally{await s.cleanup()}})

const fixtures=s=>execFileSync(python,['-B','tests/fixture.py',s.root],{timeout:30000})
const clean=async s=>assert.equal((await readdir(s.root)).some(x=>x.startsWith('.gis-vector-topology-')),false)
test('caller issue cap preserves exact totals and a complete feature scan',async()=>{
 const s=await setup();try{fixtures(s);const r=await s.call(arg('bowtie.gpkg',['geometry_validity','self_intersection'],false,{maxIssues:1}));assert.equal(r.isError,false,JSON.stringify(r));assert.equal(r.value.validationStatus,'incomplete');assert.deepEqual(r.value.summary,{issueTotal:2,returned:1,truncated:true,byRule:{geometry_validity:1,self_intersection:1},invalidFeatures:1});assert.equal(r.value.execution.featureScanComplete,true);assert.equal(r.value.execution.checkedFeatures,1);await clean(s)}finally{await s.cleanup()}
})
test('actual rendered model output matches the owner-local deterministic expectation',async()=>{
 const s=await setup();try{fixtures(s);const r=await s.call(arg('gap.gpkg',['must_not_have_gaps'],true));assert.equal(r.isError,false,JSON.stringify(r));assert.equal(r.content.length,1);assert.equal(r.content[0].type,'text');const v=JSON.parse(r.content[0].text);assert.deepEqual(v,r.value);const stable={tool:v.tool,ruleSetVersion:v.ruleSetVersion,validationStatus:v.validationStatus,rules:v.rules,execution:v.execution,issues:v.issues,summary:v.summary};assert.deepEqual(stable,JSON.parse(await readFile(new URL('./expected/gap.json',import.meta.url),'utf8')))}finally{await s.cleanup()}
})
test('source hash is stable across repeated diagnostics and both inputs remain unchanged',async()=>{
 const s=await setup();try{fixtures(s);const domain=digest(await readFile(join(s.root,'domain.gpkg')));const a=await s.call(arg('overlap.gpkg',['must_not_overlap'],true)),b=await s.call(arg('overlap.gpkg',['must_not_overlap'],true));assert.equal(a.isError,false);assert.equal(b.isError,false);assert.deepEqual(a.value.sources,b.value.sources);assert.equal(b.value.sources.domain.beforeSha256,domain);assert.equal(b.value.sources.domain.afterSha256,domain);assert.deepEqual(a.value.issues,b.value.issues)}finally{await s.cleanup()}
})
test('domain authorization, aliases, live sidecars, foreign layer and output cap fail closed',async()=>{
 const s=await setup();try{fixtures(s);await symlink(join(s.root,'domain.gpkg'),join(s.root,'domain-link.gpkg'));for(const d of ['../domain.gpkg','domain-link.gpkg',join(s.root,'domain.gpkg')]){const a=arg('overlap.gpkg',['must_not_overlap'],true);a.domain.input=d;assert.equal((await s.call(a)).isError,true)}assert.equal((await s.call({...arg('bowtie.gpkg',['geometry_validity']),layer:'foreign'})).isError,true);await writeFile(join(s.root,'bowtie.gpkg-wal'),'live');const r=await s.call(arg('bowtie.gpkg',['geometry_validity']));assert.equal(r.isError,true);assert.match(JSON.stringify(r),/INPUT_BUSY/);assert.equal(await readFile(join(s.root,'bowtie.gpkg-wal'),'utf8'),'live');await clean(s)}finally{await s.cleanup()}
 const small=await setup({maxOutputBytes:64});try{fixtures(small);const r=await small.call(arg('bowtie.gpkg',['geometry_validity']));assert.equal(r.isError,true);assert.match(JSON.stringify(r),/OUTPUT_LIMIT/);await clean(small)}finally{await small.cleanup()}
})
async function gated(timeoutMs=30000){
 const dir=await mkdtemp(join(tmpdir(),'topology-gate-')),ready=join(dir,'ready'),launcher=join(dir,'python')
 await writeFile(launcher,`#!${python}
import json,os,pathlib,time,sys
sys.stdin.read()
p=pathlib.Path(${JSON.stringify(ready)})
t=p.with_suffix('.tmp');t.write_text(json.dumps({'pid':os.getpid()}));t.replace(p)
while True:time.sleep(.01)
`);await chmod(launcher,0o700)
 try{const s=await setup({python:launcher,timeoutMs});return {...s,ready,async cleanup(){try{await s.cleanup()}finally{await rm(dir,{recursive:true,force:true})}}}}catch(e){await rm(dir,{recursive:true,force:true});throw e}
}
async function barrier(s){const deadline=Date.now()+10000;while(Date.now()<deadline){try{return JSON.parse(await readFile(s.ready,'utf8'))}catch(e){if(e.code!=='ENOENT')throw e}await new Promise(r=>setTimeout(r,10))}throw Error('Managed backend readiness barrier missing')}
const dead=pid=>assert.throws(()=>process.kill(pid,0),{code:'ESRCH'})
test('in-flight cancellation joins the native process and removes private snapshots',async()=>{
 const s=await gated();try{fixtures(s);const before=digest(await readFile(join(s.root,'bowtie.gpkg'))),ac=new AbortController(),pending=s.call(arg('bowtie.gpkg',['geometry_validity']),ac.signal),observed=await barrier(s);process.kill(observed.pid,0);ac.abort();const r=await pending;assert.equal(r.isError,true);dead(observed.pid);await clean(s);assert.equal(digest(await readFile(join(s.root,'bowtie.gpkg'))),before)}finally{await s.cleanup()}
})
test('deadline joins the native process before returning TIMEOUT',async()=>{
 const s=await gated(1500);try{fixtures(s);const pending=s.call(arg('bowtie.gpkg',['geometry_validity'])),observed=await barrier(s),r=await pending;assert.equal(r.isError,true);assert.match(JSON.stringify(r),/TIMEOUT/);dead(observed.pid);await clean(s)}finally{await s.cleanup()}
})
test('Cordis disposal aborts active execution and waits for process and snapshot cleanup',async()=>{
 const s=await gated();try{fixtures(s);const pending=s.call(arg('bowtie.gpkg',['geometry_validity'])),observed=await barrier(s);await s.fiber.dispose();const r=await pending;assert.equal(r.isError,true);dead(observed.pid);await clean(s);assert.equal(s.ctx.tools.schemas().length,0)}finally{await s.cleanup()}
})
test('real Loader imports the installed artifact by shipped plugin name and native execution succeeds',async()=>{
 const root=await mkdtemp(join(tmpdir(),'topology-loader-')),ctx=new Context()
 try{
  execFileSync(python,['-B','tests/fixture.py',root],{timeout:30000});await ctx.plugin(Loader,{baseUrl:new URL('../package.json',import.meta.url).href})
  for(const name of ['@deepseek-ai/dsh-system-prompt','@deepseek-ai/dsh-tools','@deepseek-ai/dsh-tool-executor-native','@deepseek-ai/dsh-subprocess-local'])await ctx.loader.create({name})
  const config={python,workspaceRoot:root,maxFileBytes:16777216,maxOutputBytes:2097152,maxFeatures:100,maxPairs:1000,maxVertices:10000,maxIssues:100,timeoutMs:30000}
  const id=await ctx.loader.create({name:'@deepseek-ai/dsh-gis-vector-topology',config});await ctx.loader.await()
  assert.deepEqual(ctx.tools.schemas().map(s=>s.name),['vector.topology.validate']);const agent={id:'loader-session',session:{id:'loader-session',header:{cwd:root}}}
  const r=(await ctx.tools.execute({calls:[{type:'tool-call',id:'loader-call',name:'vector.topology.validate',arguments:JSON.stringify(arg('overlap.gpkg',['must_not_overlap'],true))}],signal:new AbortController().signal,agent})).results[0].result
  assert.equal(r.isError,false,JSON.stringify(r));assert.equal(r.value.issues[0].area,2);assert.equal(r.value.validationStatus,'failed');ctx.loader.remove(id);await ctx.loader.await();assert.equal(ctx.tools.schemas().length,0)
 }finally{await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})}
})

test('packaged native Tool rejects hostile schema objects independently of their names',async()=>{
 const s=await setup();try{
  fixtures(s)
  const shapes=[
   'CREATE TRIGGER trigger_untrusted AFTER INSERT ON features BEGIN SELECT 1; END',
   'CREATE TRIGGER gpkg_untrusted AFTER INSERT ON features BEGIN SELECT 1; END',
   'CREATE TRIGGER audit AFTER INSERT ON features BEGIN SELECT 1; END',
   'CREATE VIRTUAL TABLE rtree_untrusted USING fts5(payload)',
   'CREATE VIRTUAL TABLE notes USING fts5(payload)',
   'CREATE VIRTUAL TABLE rtree_notes USING rtree(id,minx,maxx,miny,maxy)',
   'DROP TRIGGER rtree_features_geom_insert; CREATE TRIGGER rtree_features_geom_insert AFTER INSERT ON features BEGIN SELECT 1; END',
   'DROP TRIGGER trigger_insert_feature_count_features; CREATE TRIGGER trigger_insert_feature_count_features AFTER INSERT ON features BEGIN SELECT 1; END',
  ]
  for(const [i,sql] of shapes.entries()){
   const name=`catalog-${i}.gpkg`,path=join(s.root,name)
   await writeFile(path,await readFile(join(s.root,'shared.gpkg')))
   execFileSync(python,['-I','-B','-c','import sqlite3,sys\nwith sqlite3.connect(sys.argv[1]) as db: db.executescript(sys.argv[2])',path,sql],{timeout:10000})
   const before=digest(await readFile(path)),r=await s.call(arg(name,['geometry_validity']))
   assert.equal(r.isError,true,sql);assert.match(JSON.stringify(r),/FORMAT/,sql)
   assert.equal(digest(await readFile(path)),before);await clean(s)
  }
  const stock=await s.call(arg('shared.gpkg',['geometry_validity']))
  assert.equal(stock.isError,false,JSON.stringify(stock));assert.equal(stock.value.validationStatus,'passed')
 }finally{await s.cleanup()}
})
