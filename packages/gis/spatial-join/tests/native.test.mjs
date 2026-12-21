import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp,readFile,writeFile,rm,readdir,symlink,mkdir,rename,chmod } from 'node:fs/promises'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as Native from '@deepseek-ai/dsh-tool-executor-native'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import * as Plugin from '../lib/index.js'
const python=process.env.GIS_SPATIAL_PYTHON
const digest=b=>createHash('sha256').update(b).digest('hex')
const args={a:{input:'a.gpkg',layer:'features'},b:{input:'b.gpkg',layer:'features'},mode:'relation_join',predicate:'intersects',join_type:'left',b_fields:['amount'],b_prefix:'right_',output:'out.gpkg'}
async function setup(overrides={},loader=false) {
 const root=await mkdtemp(join(tmpdir(),'spatial-native-')),ctx=new Context()
 try{
 await ctx.plugin(SystemPrompt);await ctx.plugin(Tools);await ctx.plugin(Native);await ctx.plugin(LocalSubprocessRuntime)
 const config={python,workspaceRoot:await fsPromises.realpath(join(root,'..')),maxFileBytes:16777216,maxOutputBytes:16777216,maxFeatures:1000,maxFields:128,maxPairs:10000,maxCandidates:100000,maxOutputRows:10000,timeoutMs:30000,...overrides}
 let fiber,entryId
 if(loader){
  await writeFile(join(root,'package.json'),JSON.stringify({type:'module'}))
  await writeFile(join(root,'cordis.yml'),JSON.stringify([{id:'relations',name:pathToFileURL(join(process.cwd(),'lib/index.js')).href,config}]))
  ctx.baseUrl=pathToFileURL(root).href+'/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include=Include
  const id=await ctx.loader.create({id:'configuration',name:'cordis:include',config:{path:pathToFileURL(join(root,'cordis.yml')).href}})
  await ctx.loader.await();entryId=id+':relations';fiber=ctx.loader.resolve(id).fiber
 }else{fiber=ctx.plugin(Plugin,config);await fiber}
 const agent={id:'spatial-session',session:{id:'spatial-session',header:{cwd:root}}};let ordinal=0
 const call=async(a=args,signal=new AbortController().signal,name='spatial.relate')=>(await ctx.tools.execute({calls:[{type:'tool-call',id:`spatial-${++ordinal}`,name,arguments:JSON.stringify(a)}],signal,agent})).results[0].result
 return {root,ctx,fiber,entryId,call,fixture(){execFileSync(python,['-I','-B','tests/fixture.py',root],{env:{...process.env,QT_QPA_PLATFORM:'offscreen'},timeout:30000})},async cleanup(){await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})}}
 }catch(error){await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});throw error}
}
async function expectClean(s){assert.equal((await readdir(s.root)).some(n=>n.startsWith('.gis-spatial-join-')),false)}
test('spatial.relate explains how to resolve a CRS mismatch reported through the sandbox', async () => {
  const s = await setup()
  try {
    s.fixture()
    execFileSync(python, ['-I', '-B', '-c', `
import runpy, sys
make = runpy.run_path('tests/fixture.py')['make']
make(sys.argv[1], ['POINT(500000 4000000)'], epsg=32654)
`, join(s.root, 'projected.gpkg')])
    const result = await s.call({ ...args, b: { ...args.b, input: 'projected.gpkg' } })
    assert.equal(result.isError, true)
    assert.match(result.content[0].text, /CRS_MISMATCH.*Reproject both inputs to a common CRS before running the spatial join/)
    assert.ok(!(await readdir(s.root)).includes(args.output))
  } finally { await s.cleanup() }
})
test('packed native Tools.execute: three modes, source identity, exact readback and unique registration',async()=>{
 const s=await setup();try{
 s.fixture();const before=await readFile(join(s.root,'a.gpkg'));assert.deepEqual(s.ctx.tools.schemas().map(x=>x.name),['spatial.relate']);assert.equal('default' in Plugin,false)
 const joinResult=await s.call();assert.equal(joinResult.isError,false,JSON.stringify(joinResult));const r=joinResult.value
 const rendered=JSON.parse(joinResult.content[0].text)
 assert.deepEqual(rendered,{
  success:true,tool:'spatial.relate',plugin:'gis-vector-spatial-join',schemaVersion:1,
  pluginVersion:'1.0.0',toolVersion:'1.0.0',sessionId:'spatial-session',callId:'spatial-1',
  status:'SUCCEEDED',mode:args.mode,predicate:args.predicate,metrics:r.metrics,
  output:{path:'out.gpkg',layer:'relations',sha256:r.output.sha256,featureCount:6},
  qc:{readbackPassed:true,fieldSchemaMatches:true,featureCountMatches:true,geometryPreserved:true,rows:6},
 })
 assert.equal(r.metrics.pairs,3);assert.equal(r.metrics.output_rows,6);assert.equal(r.qc.readbackPassed,true);assert.equal(r.output.sha256,digest(await readFile(join(s.root,'out.gpkg'))));assert.equal(r.inputs[0].sha256,digest(before));assert.equal(r.pluginVersion,'1.0.0');assert.equal(r.variant,'qgis');assert.equal(r.engine.index,'QgsSpatialIndex');assert.equal(r.engine.qgis,'3.44.12-Solothurn');assert.equal(r.execution.taskId,process.env.GIS_TASK_ID??null);assert.equal(r.execution.runId,process.env.GIS_TASK_RUN_ID??null);assert.equal(Object.hasOwn(r.execution,'taskId'),true);assert.equal(Object.hasOwn(r.execution,'runId'),true);assert.deepEqual(JSON.parse(JSON.stringify(r.execution)),r.execution)
 const count={...args,mode:'relation_count',output:'count.gpkg'};for(const k of ['join_type','b_fields','b_prefix'])delete count[k]
 const c=await s.call(count);assert.equal(c.isError,false,JSON.stringify(c));assert.equal(c.value.metrics.output_rows,5)
 const aggregate={...count,mode:'relation_aggregate',group_by:['category'],aggregates:[{b_field:'amount',reducer:'sum',output_field:'total'}],output:'aggregate.gpkg'}
 const a=await s.call(aggregate);assert.equal(a.isError,false,JSON.stringify(a));assert.equal(a.value.metrics.output_rows,2)
 execFileSync(python,['-I','-B','-c',`from osgeo import ogr;d=ogr.Open(${JSON.stringify(join(s.root,'count.gpkg'))});assert [f.GetField('match_count') for f in d.GetLayerByName('relations')]==[2,1,0,0,0];g=ogr.Open(${JSON.stringify(join(s.root,'aggregate.gpkg'))});l=g.GetLayerByName('relations');assert l.GetGeomType()==ogr.wkbNone;assert [f.GetField('match_count') for f in l]==[3,0]`])
 assert.deepEqual(await readFile(join(s.root,'a.gpkg')),before);await expectClean(s)
 if(process.env.GIS_SPATIAL_EVIDENCE)for(const [n,v]of [['join',r],['count',c.value],['aggregate',a.value]])await writeFile(join(process.env.GIS_SPATIAL_EVIDENCE,n+'-receipt.json'),JSON.stringify(v,null,2)+'\n')
 await s.fiber.dispose();assert.deepEqual(s.ctx.tools.schemas(),[]);assert.equal((await s.call()).isError,true)
 }finally{await s.cleanup()}
})
test('real cordis.yml Loader normalization, config validation, disable/reload disposes registration',async()=>{
 const s=await setup({},true);try{s.fixture();assert.deepEqual(s.ctx.tools.schemas().map(x=>x.name),['spatial.relate']);assert.equal(s.ctx.loader.unwrapExports(Plugin).name,Plugin.name);const r=await s.call();assert.equal(r.isError,false,JSON.stringify(r));await s.ctx.loader.update(s.entryId,{disabled:true});await s.ctx.loader.await();assert.deepEqual(s.ctx.tools.schemas(),[]);await s.ctx.loader.update(s.entryId,{disabled:false});await s.ctx.loader.await();assert.equal(s.ctx.tools.schemas().length,1);assert.equal((await s.call({...args,output:'reload.gpkg'})).isError,false)}finally{await s.cleanup()}
 const invalid=await setup({maxPairs:-1},true);try{assert.deepEqual(invalid.ctx.tools.schemas(),[])}finally{await invalid.cleanup()}
})
test('strict native failures: input protection, authorization, budgets, no-clobber and unavailable backend',async()=>{
 const s=await setup();try{s.fixture();const before=digest(await readFile(join(s.root,'a.gpkg')))
 await symlink(join(s.root,'a.gpkg'),join(s.root,'alias.gpkg'));await mkdir(join(s.root,'real'));await symlink(join(s.root,'real'),join(s.root,'aliasdir'));await writeFile(join(s.root,'occupied.gpkg'),'other')
 const bad=[{...args,extra:true},{...args,a:{...args.a,input:'../a.gpkg'}},{...args,a:{...args.a,input:'https://example/a.gpkg'}},{...args,a:{...args.a,input:'alias.gpkg'}},{...args,a:{...args.a,input:'aliasdir/a.gpkg'}},{...args,a:{...args.a,input:'a.gpkg|layername=features'}},{...args,output:'a.gpkg'},{...args,output:'occupied.gpkg'},{...args,limits:{max_pairs:10001}},{...args,limits:{max_pairs:1}},{...args,limits:{max_candidates:1}},{...args,limits:{max_output_rows:1}},{...args,mode:'relation_count'},{...args,b_fields:['not_here']},{...args,b_prefix:'bad;prefix'}]
 for(const a of bad){const r=await s.call(a);assert.equal(r.isError,true,JSON.stringify({a,r}))}
 assert.equal(digest(await readFile(join(s.root,'a.gpkg'))),before);assert.equal(await readFile(join(s.root,'occupied.gpkg'),'utf8'),'other');await expectClean(s)
 assert.equal((await s.call(args,undefined,'spatial.count_intersections')).isError,true);assert.equal((await s.call(args,undefined,'vector.clip')).isError,true)
 }finally{await s.cleanup()}
 const missing=await setup({python:'/not/installed/python'});try{missing.fixture();assert.equal((await missing.call()).isError,true);await expectClean(missing)}finally{await missing.cleanup()}
})
async function gated(action='relate',timeoutMs=30000){
 const dir=await mkdtemp(join(tmpdir(),'spatial-gate-')),launcher=join(dir,'python'),ready=join(dir,'ready'),release=join(dir,'release')
 await writeFile(launcher,`#!${python}\nimport json,os,pathlib,subprocess,sys,time\nr=sys.stdin.read();p=subprocess.run([${JSON.stringify(python)},*sys.argv[1:]],input=r,text=True,capture_output=True)\nif json.loads(r).get('action')==${JSON.stringify(action)}:\n pathlib.Path(${JSON.stringify(ready)}).write_text(json.dumps({'pid':os.getpid(),'returncode':p.returncode}))\n while not pathlib.Path(${JSON.stringify(release)}).exists():time.sleep(.01)\nsys.stdout.write(p.stdout);sys.stderr.write(p.stderr);sys.exit(p.returncode)\n`);await chmod(launcher,0o700)
 const s=await setup({python:launcher,timeoutMs});return {...s,ready,release:()=>writeFile(release,'ok'),async cleanup(){try{await s.cleanup()}finally{await rm(dir,{recursive:true,force:true})}}}
}
async function barrier(s){const until=Date.now()+20000;while(Date.now()<until){try{return JSON.parse(await readFile(s.ready,'utf8'))}catch(e){if(e.code!=='ENOENT')throw e}await new Promise(r=>setTimeout(r,10))}throw Error('missing process barrier')}
function dead(pid){assert.throws(()=>process.kill(pid,0),{code:'ESRCH'})}
test('real in-flight cancellation and dispose join managed child and preserve sources',async()=>{
 for(const dispose of [false,true]){const s=await gated();try{s.fixture();const ac=new AbortController(),pending=s.call(args,ac.signal),ready=await barrier(s);assert.equal(ready.returncode,0);if(dispose)await s.fiber.dispose();else ac.abort();assert.equal((await pending).isError,true);dead(ready.pid);assert.equal((await readdir(s.root)).includes('out.gpkg'),false);await expectClean(s)}finally{await s.cleanup()}}
})
test('deadline terminates a real waiting child',async()=>{
 const s=await gated('relate',5000);try{s.fixture();const pending=s.call(),ready=await barrier(s),r=await pending;assert.equal(r.isError,true);dead(ready.pid);assert.match(JSON.stringify(r),/TIMEOUT|CANCELLED/);await expectClean(s)}finally{await s.cleanup()}
})
test('source mutation after independent QC prevents publication',async()=>{
 const s=await gated('qc');try{s.fixture();const pending=s.call();assert.equal((await barrier(s)).returncode,0);const p=join(s.root,'b.gpkg'),bytes=await readFile(p);bytes[bytes.length-1]^=1;await writeFile(p,bytes);await s.release();const r=await pending;assert.equal(r.isError,true);assert.match(JSON.stringify(r),/INPUT_CHANGED/);assert.equal((await readdir(s.root)).includes('out.gpkg'),false);await expectClean(s)}finally{await s.cleanup()}
})
test('concurrent output creation and parent replacement never overwrite competing files',async()=>{
 for(const parent of [false,true]){const s=await gated();try{s.fixture();await mkdir(join(s.root,'target'));const pending=s.call({...args,output:parent?'target/out.gpkg':'out.gpkg'});await barrier(s);if(parent){await rename(join(s.root,'target'),join(s.root,'old-target'));await mkdir(join(s.root,'target'))}else await writeFile(join(s.root,'out.gpkg'),'other',{flag:'wx'});await s.release();const r=await pending;assert.equal(r.isError,true);assert.match(JSON.stringify(r),parent?/PATH_CHANGED/:/OUTPUT_EXISTS/);if(parent)assert.deepEqual(await readdir(join(s.root,'target')),[]);else assert.equal(await readFile(join(s.root,'out.gpkg'),'utf8'),'other');await expectClean(s)}finally{await s.cleanup()}}
})
test('post-publication mutation returns OUTCOME_UNKNOWN and retains verifiable published hash',async()=>{
 const s=await setup(),original=fsPromises.link;try{s.fixture();let outputHash='';fsPromises.link=async(...a)=>{await original(...a);outputHash=digest(await readFile(join(s.root,'out.gpkg')));const p=join(s.root,'a.gpkg'),b=await readFile(p);b[b.length-1]^=1;await writeFile(p,b)};syncBuiltinESMExports();const r=await s.call();assert.equal(r.isError,true);assert.match(JSON.stringify(r),/OUTCOME_UNKNOWN/);assert.ok(JSON.stringify(r).includes(outputHash));assert.equal(digest(await readFile(join(s.root,'out.gpkg'))),outputHash);await expectClean(s)}finally{fsPromises.link=original;syncBuiltinESMExports();await s.cleanup()}
})
test('Natural Earth real-data country/place join, count and pair-weighted continent aggregates', {skip:!process.env.GIS_SPATIAL_REAL_DATA_DIR},async()=>{
 const s=await setup();try{
 execFileSync(python,['-I','-B','tests/real_data.py',process.env.GIS_SPATIAL_REAL_DATA_DIR,s.root],{timeout:30000})
 const oracle=JSON.parse(await readFile(join(s.root,'business-oracle.json'),'utf8'))
 const base={a:{input:'countries.gpkg',layer:'features'},b:{input:'places.gpkg',layer:'features'},predicate:'intersects',mode:'relation_join',join_type:'left',b_fields:['place','population'],b_prefix:'city_',output:'business-join.gpkg'}
 const j=await s.call(base);assert.equal(j.isError,false,JSON.stringify(j));assert.equal(j.value.metrics.a,Object.keys(oracle).length);assert.equal(j.value.metrics.a,175);assert.equal(j.value.metrics.b,243)
 const total=Object.values(oracle).reduce((s,r)=>s+r.pairs.length,0);assert.equal(j.value.metrics.pairs,total)
 const count={...base,mode:'relation_count',output:'business-count.gpkg'};for(const k of ['join_type','b_fields','b_prefix'])delete count[k]
 const c=await s.call(count);assert.equal(c.isError,false,JSON.stringify(c))
 const a=await s.call({...count,mode:'relation_aggregate',group_by:['continent'],aggregates:[{b_field:'population',reducer:'sum',output_field:'population'}],output:'business-aggregate.gpkg'});assert.equal(a.isError,false,JSON.stringify(a))
 execFileSync(python,['-I','-B','-c',`import json;from osgeo import ogr;o=json.load(open(${JSON.stringify(join(s.root,'business-oracle.json'))}));d=ogr.Open(${JSON.stringify(join(s.root,'business-count.gpkg'))});assert all(f.GetField('match_count')==len(o[str(f.GetField('a_fid'))]['pairs']) for f in d.GetLayerByName('relations'));g=ogr.Open(${JSON.stringify(join(s.root,'business-aggregate.gpkg'))});expected={};counts={};valid={};\nfor r in o.values():\n key=r['continent'];expected.setdefault(key,0);counts[key]=counts.get(key,0)+len(r['pairs']);valid[key]=valid.get(key,0)+sum(p['population'] is not None for p in r['pairs']);expected[key]+=sum(p['population'] for p in r['pairs'] if p['population'] is not None)\nfor f in g.GetLayerByName('relations'):\n key=f.GetField('continent');assert f.GetField('match_count')==counts[key];assert f.GetField('population')==(expected[key] if valid[key] else None);assert f.GetField('population_valid_value_count')==valid[key]`],{timeout:30000})
 assert.ok(Object.values(oracle).find(r=>r.country==='Brazil').pairs.some(p=>p.place==='Brasília'))
 const evidence=process.env.GIS_SPATIAL_EVIDENCE
 if(evidence){await writeFile(join(evidence,'business-receipts.json'),JSON.stringify({join:j.value,count:c.value,aggregate:a.value,oraclePairCount:total},null,2)+'\n');for(const name of ['business-join.gpkg','business-count.gpkg','business-aggregate.gpkg','business-oracle.json','selection.json'])await writeFile(join(evidence,name),await readFile(join(s.root,name)))}
 await expectClean(s)
 }finally{await s.cleanup()}
})
test('private inode replacement refuses cleanup; foreign entries remain intact',async()=>{
 const s=await gated();try{s.fixture();const pending=s.call();await barrier(s);const name=(await readdir(s.root)).find(n=>n.startsWith('.gis-spatial-join-'));assert.ok(name);const target=join(s.root,name,'relations.gpkg');await rename(target,join(s.root,'preserved-result.gpkg'));await writeFile(target,'foreign');await s.release();const r=await pending;assert.equal(r.isError,true);assert.match(JSON.stringify(r),/CLEANUP_OWNERSHIP/);assert.equal(await readFile(target,'utf8'),'foreign');assert.equal((await readdir(s.root)).includes('out.gpkg'),false)}finally{await s.cleanup()}
})
test('final atomic publish conflict preserves competing inode and no early source overwrite',async()=>{
 const s=await setup(),original=fsPromises.link;try{s.fixture();const before=digest(await readFile(join(s.root,'a.gpkg')));let intercepted=false
 fsPromises.link=async(...a)=>{intercepted=true;await writeFile(join(s.root,'out.gpkg'),'competitor',{flag:'wx'});return original(...a)};syncBuiltinESMExports();const r=await s.call();assert.equal(r.isError,true);assert.match(JSON.stringify(r),/OUTPUT_EXISTS/);assert.equal(intercepted,true);assert.equal(await readFile(join(s.root,'out.gpkg'),'utf8'),'competitor');assert.equal(digest(await readFile(join(s.root,'a.gpkg'))),before);await expectClean(s)}finally{fsPromises.link=original;syncBuiltinESMExports();await s.cleanup()}
})
test('source replacement with identical bytes fails stable file identity check',async()=>{
 const s=await gated('qc');try{s.fixture();const pending=s.call();await barrier(s);const path=join(s.root,'a.gpkg'),bytes=await readFile(path);await rename(path,join(s.root,'old-a.gpkg'));await writeFile(path,bytes);await s.release();const r=await pending;assert.equal(r.isError,true);assert.match(JSON.stringify(r),/INPUT_CHANGED/);assert.equal((await readdir(s.root)).includes('out.gpkg'),false);await expectClean(s)}finally{await s.cleanup()}
})

async function alteredBackend(change){
 const dir=await mkdtemp(join(tmpdir(),'spatial-receipt-')),launcher=join(dir,'python')
 try{
 await writeFile(launcher,`#!${python}\nimport json,subprocess,sys\np=subprocess.run([${JSON.stringify(python)},*sys.argv[1:]],input=sys.stdin.read(),text=True,capture_output=True)\nif p.returncode==0:\n r=json.loads(p.stdout)\n ${change}\n sys.stdout.write(json.dumps(r))\nelse:sys.stdout.write(p.stdout)\nsys.stderr.write(p.stderr);sys.exit(p.returncode)\n`);await chmod(launcher,0o700)
 const s=await setup({python:launcher});return {...s,async cleanup(){try{await s.cleanup()}finally{await rm(dir,{recursive:true,force:true})}}}
 }catch(error){await rm(dir,{recursive:true,force:true});throw error}
}
test('untrusted backend receipt validation rejects missing, wrong, inconsistent and oversized facts before publication',async()=>{
 for(const [change,code] of [["r['plugin']='foreign'",'BACKEND_RECEIPT'],["r['tool']='vector.reproject'",'BACKEND_RECEIPT'],["del r['output']['featureCount']",'BACKEND_RECEIPT'],["r['metrics']['pairs']='3'",'BACKEND_RECEIPT'],["r['mode']='relation_count'",'BACKEND_RECEIPT'],["r['metrics']['pairs']=-1",'BACKEND_RECEIPT'],["r['qc']['readbackPassed']=False",'BACKEND_RECEIPT'],["r['limitations']=['x'*200000]",'OUTPUT_LIMIT']]){
 const s=await alteredBackend(change);try{s.fixture();const r=await s.call();assert.equal(r.isError,true,change);assert.match(JSON.stringify(r),new RegExp(code));assert.equal((await readdir(s.root)).includes('out.gpkg'),false);await expectClean(s)}finally{await s.cleanup()}
 }
})
test('complete model render excludes source fields and stays within 8 KiB',async()=>{
 const s=await setup();try{s.fixture();const r=await s.call();assert.equal(r.isError,false);assert.ok(Buffer.byteLength(JSON.stringify(r),'utf8')<196608);assert.ok(Buffer.byteLength(JSON.stringify(r.content),'utf8')<8192);assert.equal(JSON.stringify(r.content).includes('right_amount'),false)}finally{await s.cleanup()}
})
test('noncanonical authorization roots and outside Session authorization fail closed',async t=>{
 const noncanonical=await setup({workspaceRoot:tmpdir()+'/missing/..'});try{noncanonical.fixture();assert.equal((await noncanonical.call()).isError,true);await expectClean(noncanonical)}finally{await noncanonical.cleanup()}
 const authorizedRoot = await mkdtemp(join(tmpdir(), 'spatial-authorized-'))
 t.after(() => rm(authorizedRoot, { recursive: true, force: true }))
 const outside=await setup({workspaceRoot:authorizedRoot});try{outside.fixture();const r=await outside.call();assert.equal(r.isError,true);assert.match(JSON.stringify(r),/WORKSPACE/);await expectClean(outside)}finally{await outside.cleanup()}
})

test('model rendering is bounded even when backend includes large receipt-only geometry metadata',async()=>{
 const s=await alteredBackend("r['output']['geometry']='x'*100000");try{s.fixture();const r=await s.call();assert.equal(r.isError,false,JSON.stringify(r));assert.ok(Buffer.byteLength(JSON.stringify(r.content),'utf8')<8192);assert.equal(JSON.stringify(r.content).includes('x'.repeat(1000)),false);await expectClean(s)}finally{await s.cleanup()}
})

test('invalid native call identity is refused before publication',async()=>{
 const s=await setup()
 try{
  const agent={id:'local',session:{id:'local',header:{cwd:s.root}}}
  for(const id of ['x'.repeat(129),'bad\ncall']){
   const calls=[{type:'tool-call',id,name:'spatial.relate',arguments:JSON.stringify(args)}]
   const r=(await s.ctx.tools.execute({agent,calls,signal:new AbortController().signal})).results[0].result
   assert.equal(r.isError,true)
   assert.match(JSON.stringify(r.content),/Invalid native Session or call identity/)
   assert.equal((await readdir(s.root)).includes('out.gpkg'),false)
  }
 }finally{await s.cleanup()}
})
