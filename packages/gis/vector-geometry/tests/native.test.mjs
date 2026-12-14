import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp,readFile,writeFile,rm,readdir,symlink,link,chmod,rename,mkdir } from 'node:fs/promises'
import { join,dirname } from 'node:path'
import { tmpdir } from 'node:os'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as Native from '@deepseek-ai/dsh-tool-executor-native'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import * as Plugin from '../lib/index.js'
const python=process.env.GEOMETRY_BACKEND_PYTHON
const digest=b=>createHash('sha256').update(b).digest('hex')
const prefix='vector.geometry.'
const measure={input:'polygon.gpkg',layer:'features',output:'measured.gpkg',measures:['area','length'],measurementMode:'planar_projected',unit:'metre',includePerFeature:true}
const simplify={input:'wiggle.gpkg',layer:'features',output:'simplified.gpkg',tolerance:.2,unit:'metre',preserveTopology:true}
const repair={input:'bowtie.gpkg',layer:'features',output:'repaired.gpkg',method:'make_valid',onTypeChange:'preserve_multi'}
async function setup(options={}) {
 const root=await mkdtemp(join(tmpdir(),'geometry-native-')),ctx=new Context()
 try {
  await ctx.plugin(SystemPrompt);await ctx.plugin(Tools);await ctx.plugin(Native);await ctx.plugin(LocalSubprocessRuntime)
  const spawn=ctx.subprocess.spawn.bind(ctx.subprocess)
  ctx.subprocess.spawn=spec=>{
   for(const key of ['GIS_TASK_ID','GIS_TASK_RUN_ID']){
    assert.equal(Object.hasOwn(spec.env,key),process.env[key]!==undefined)
    if(process.env[key]!==undefined)assert.equal(spec.env[key],process.env[key])
   }
   assert.deepEqual(Object.keys(spec.env).filter(key=>key.startsWith('GIS_')).sort(),['GIS_TASK_ID','GIS_TASK_RUN_ID'].filter(key=>process.env[key]!==undefined).sort())
   return spawn(spec)
  }
  const fiber=ctx.plugin(Plugin,{python,workspaceRoot:dirname(root),maxFileBytes:16777216,maxOutputBytes:16777216,maxFields:128,maxFeatures:1000,maxVertices:100000,maxTotalVertices:200000,maxMemoryBytes:2147483648,timeoutMs:30000,...options});await fiber
  const agent={id:'geometry-native-session',session:{id:'geometry-native-session',header:{cwd:root}}};let ordinal=0
  const call=async(operation,args,signal=new AbortController().signal,session=agent)=>(await ctx.tools.execute({calls:[{type:'tool-call',id:`native-${++ordinal}`,name:operation==='buffer'?'vector.buffer':prefix+operation,arguments:JSON.stringify(args)}],signal,agent:session})).results[0].result
  return {root,ctx,fiber,call,fixtures(){execFileSync(python,['-I','-B','tests/fixture.py',root],{timeout:30000,stdio:'pipe'})},async cleanup(){await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})}}
 }catch(error){await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});throw error}
}
function checkError(r,code){assert.equal(r.isError,true,JSON.stringify(r));if(code)assert.match(JSON.stringify(r),new RegExp(code));return r}
async function noPrivate(s){assert.equal((await readdir(s.root)).some(n=>n.startsWith('.gis-vector-geometry-')),false)}
async function receipt(operation,args,s){const r=await s.call(operation,args);assert.equal(r.isError,false,JSON.stringify(r));assert.deepEqual(JSON.parse(r.content.find(item=>item.type==='text').text),r.value);return r.value}
test('metre buffer expands and dissolves a valid GeoPackage and rejects unsafe segment counts', async () => {
 const s = await setup()
 try {
  s.fixtures()
  const args = { input: 'polygon.gpkg', layer: 'features', output: 'buffered.gpkg', distance_m: 10, quad_segs: 16 }
  const data = await receipt('buffer', args, s)
  assert.equal(data.tool, 'vector.buffer')
  assert.equal(data.qc.readbackPassed, true)
  assert.equal(data.qc.attributesPreserved, true)
  assert.equal(data.output.count, data.input.count)
  assert.ok(data.report.areaM2 > 0)
  assert.deepEqual(data.report.extentExpansionM, [10, 10, 10, 10])
  assert.equal(data.output.sha256, digest(await readFile(join(s.root, args.output))))
  const dissolved = await receipt('buffer', { ...args, output: 'union.gpkg', dissolve: true }, s)
  assert.equal(dissolved.output.count, 1)
  assert.equal(dissolved.qc.attributesPreserved, false)
  checkError(await s.call('buffer', { ...args, output: 'refused.gpkg', quad_segs: 65 }), 'PARAMETER')
  await noPrivate(s)
 } finally { await s.cleanup() }
})
test('packed plugin native registration schemas all operations hashes output and scope disposal',async()=>{
 const s=await setup();try{
 s.fixtures();const schemas=s.ctx.tools.schemas();assert.deepEqual(schemas.map(x=>x.name).sort(),['vector.buffer','vector.geometry.measure','vector.geometry.repair','vector.geometry.simplify'])
 for(const schema of schemas){assert.ok(schema.parameters);assert.match(JSON.stringify(schema),/input/)}
 const hashes=Object.fromEntries(await Promise.all(['polygon','wiggle','bowtie'].map(async name=>[name,digest(await readFile(join(s.root,name+'.gpkg')))])))
 const m=await receipt('measure',measure,s);assert.deepEqual(m.report.totals,{area_m2:116,perimeter_m:72});assert.equal(m.input.sha256,hashes.polygon)
 const simplified=await receipt('simplify',simplify,s);assert.equal(simplified.report.perFeature[0].afterVertices,2)
 const repaired=await receipt('repair',repair,s);assert.equal(repaired.report.repaired,1);assert.equal(repaired.output.geometryType,'Multi Polygon')
 for(const [operation,args,r] of [['measure',measure,m],['simplify',simplify,simplified],['repair',repair,repaired]]){
 assert.equal(r.success,true);assert.equal(r.plugin,'gis-vector-geometry');assert.equal(r.variant,'qgis-ogr');assert.equal(r.schemaVersion,1);assert.equal(r.pluginVersion,'0.2.2-rc.1');assert.equal(r.toolVersion,'0.2.2-rc.1');assert.equal(r.sessionId,'geometry-native-session');assert.match(r.callId,/^native-/);assert.deepEqual(r.parameters,args);assert.equal(r.engine.gdal,'3.11.5');assert.equal(r.engine.geos,'3.14.1');assert.equal(r.engine.qgis,'3.44.12-Solothurn');assert.equal(r.engine.networkEnabled,false)
 assert.equal(r.output.sha256,digest(await readFile(join(s.root,args.output))));assert.equal(r.input.sha256,digest(await readFile(join(s.root,args.input))));assert.equal(r.qc.readbackPassed,true);assert.equal(r.qc.attributesPreserved,true);assert.equal(r.qc.operationPassed,true);assert.deepEqual(r.cleanupWarnings,[]);assert.equal(r.execution.taskId,process.env.GIS_TASK_ID);assert.equal(r.execution.runId,process.env.GIS_TASK_RUN_ID);assert.ok(Date.parse(r.execution.completed)>=Date.parse(r.execution.started))
 if(process.env.GEOMETRY_EVIDENCE)await writeFile(join(process.env.GEOMETRY_EVIDENCE,operation+'-receipt.json'),JSON.stringify(r,null,2)+'\n')
 }
 execFileSync(python,['-I','-B','-c',`from osgeo import ogr;ogr.UseExceptions();d=ogr.Open(${JSON.stringify(join(s.root,repair.output))});l=d.GetLayer(0);f=l.GetFeature(10);assert f.GetGeometryRef().GetArea()==8;assert f.GetGeometryRef().IsValid();assert f.GetField('value')==9007199254740993;assert f.GetField('nullable') is None`])
 await noPrivate(s);await s.fiber.dispose();assert.equal(s.ctx.tools.schemas().length,0);checkError(await s.call('measure',measure))
 }finally{await s.cleanup()}
})
test('public Natural Earth boundary: all three authorized native calls and independent formula',async()=>{
 const s=await setup();try{s.fixtures();const original=digest(await readFile(join(s.root,'luxembourg.gpkg')))
 const m=await receipt('measure',{...measure,input:'luxembourg.gpkg'},s);assert.ok(m.report.totals.area_m2>2e9&&m.report.totals.area_m2<3e9)
 const si=await receipt('simplify',{...simplify,input:'luxembourg.gpkg',tolerance:1000},s);assert.ok(si.report.perFeature[0].afterVertices<si.report.perFeature[0].beforeVertices)
 const r=await receipt('repair',{...repair,input:'luxembourg.gpkg'},s);assert.equal(r.report.repaired,0);assert.equal(digest(await readFile(join(s.root,'luxembourg.gpkg'))),original);await noPrivate(s)
 }finally{await s.cleanup()}
})
test('strict schema and professional CRS unit geometry dimension invalid policies through native executor',async()=>{
 const s=await setup();try{s.fixtures();for(const [name,code] of [['geographic','CRS'],['feet','UNIT'],['missingcrs','CRS'],['point','GEOMETRY'],['z','GEOMETRY'],['m','GEOMETRY'],['null','GEOMETRY'],['empty','GEOMETRY'],['mixed','GEOMETRY'],['nan','GEOMETRY'],['bowtie','GEOMETRY'],['emptylayer','LIMIT']]){
 checkError(await s.call('measure',{...measure,input:name+'.gpkg'}),code)
 }
 for(const args of [{...simplify,tolerance:0},{...simplify,tolerance:-1},{...simplify,tolerance:null},{...simplify,tolerance:'1'},{...simplify,preserveTopology:'true'}])checkError(await s.call('simplify',args))
 for(const args of [{...measure,measures:[]},{...measure,measures:['area','area']},{...measure,extra:true},{...measure,measurementMode:'geodesic'},{...measure,unit:'feet'},{...measure,input:'line.gpkg',measures:['area']},{...measure,layer:'features;DROP TABLE features'}])checkError(await s.call('measure',args))
 checkError(await s.call('repair',{...repair,onTypeChange:'reject'}),'GEOMETRY');checkError(await s.call('repair',{...repair,method:'buffer0'}));for(const name of ['collapse','collectionrepair'])checkError(await s.call('repair',{...repair,input:name+'.gpkg'}),'GEOMETRY')
 await noPrivate(s);assert.equal((await readdir(s.root)).includes(measure.output),false)
 }finally{await s.cleanup()}
})
test('paths source aliases symlinks hardlinks URI traversal in-place and overwrite fail without changing bytes',async()=>{
 const s=await setup();try{s.fixtures();const original=digest(await readFile(join(s.root,'polygon.gpkg')))
 await symlink(join(s.root,'polygon.gpkg'),join(s.root,'alias.gpkg'));await mkdir(join(s.root,'sub'));await symlink(join(s.root,'sub'),join(s.root,'aliasdir'))
 await writeFile(join(s.root,'occupied.gpkg'),'other owner')
 for(const args of [{...measure,input:'alias.gpkg'},{...measure,input:'../polygon.gpkg'},{...measure,input:join(s.root,'polygon.gpkg')},{...measure,input:'file:polygon.gpkg'},{...measure,input:'aliasdir/polygon.gpkg'},{...measure,input:'missing.gpkg'},{...measure,output:'missing/result.gpkg'},{...measure,output:'polygon.gpkg'},{...measure,output:'occupied.gpkg'},{...measure,output:'alias.gpkg'}])checkError(await s.call('measure',args))
 await link(join(s.root,'polygon.gpkg'),join(s.root,'hardlink.gpkg'));checkError(await s.call('measure',measure),'PATH');checkError(await s.call('measure',{...measure,input:'hardlink.gpkg'}),'PATH');await rm(join(s.root,'hardlink.gpkg'))
 assert.equal(await readFile(join(s.root,'occupied.gpkg'),'utf8'),'other owner');assert.equal(digest(await readFile(join(s.root,'polygon.gpkg'))),original);await noPrivate(s)
 }finally{await s.cleanup()}
})
test('native Session authorization missing dependency budgets and pre-aborted signal',async()=>{
 for(const options of [{maxFileBytes:16},{maxOutputBytes:16},{maxFeatures:1},{maxVertices:3},{maxTotalVertices:6},{maxFields:6},{python:'/does/not/exist'}]){
 const s=await setup(options);try{s.fixtures();checkError(await s.call('measure',measure));await noPrivate(s);assert.equal((await readdir(s.root)).includes(measure.output),false)}finally{await s.cleanup()}
 }
 const s=await setup();try{s.fixtures();checkError(await s.call('measure',measure,undefined,{id:'outside',session:{id:'outside',header:{cwd:'/'}}}),'WORKSPACE');const ac=new AbortController();ac.abort();checkError(await s.call('simplify',simplify,ac.signal));await noPrivate(s)}finally{await s.cleanup()}
})
async function gatedSetup(timeoutMs=30000,mode='process'){
 const directory=await mkdtemp(join(tmpdir(),'geometry-barrier-')),launcher=join(directory,'python'),ready=join(directory,'ready'),release=join(directory,'release')
 await writeFile(launcher,`#!${python}\nimport json,pathlib,subprocess,sys,time,os\nrequest=sys.stdin.read();q=json.loads(request)\nr=subprocess.run([${JSON.stringify(python)},*sys.argv[1:]],input=request,text=True,capture_output=True)\nif q['mode']==${JSON.stringify(mode)}:\n pathlib.Path(${JSON.stringify(ready)}).write_text(json.dumps({'pid':os.getpid(),'returncode':r.returncode,'mode':q['mode'],'operation':q['operation']}))\n while not pathlib.Path(${JSON.stringify(release)}).exists():time.sleep(.01)\nsys.stdout.write(r.stdout);sys.stderr.write(r.stderr);sys.exit(r.returncode)\n`);await chmod(launcher,0o700)
 try{const s=await setup({python:launcher,timeoutMs});return {...s,ready,release:()=>writeFile(release,'go'),async cleanup(){try{await s.cleanup()}finally{await rm(directory,{recursive:true,force:true})}}}}catch(error){await rm(directory,{recursive:true,force:true});throw error}
}
async function barrier(s){const deadline=Date.now()+15000;while(Date.now()<deadline){try{return JSON.parse(await readFile(s.ready,'utf8'))}catch(error){if(error.code!=='ENOENT')throw error}await new Promise(r=>setTimeout(r,10))}throw Error('Backend barrier did not appear')}
function dead(pid){assert.throws(()=>process.kill(pid,0),{code:'ESRCH'})}
for(const operation of ['measure','simplify','repair'])test(`in-flight ${operation} cancellation joins actual child, busy refusal and cleanup`,async()=>{
 const s=await gatedSetup();try{s.fixtures();const args={measure,simplify,repair}[operation],before=digest(await readFile(join(s.root,args.input))),ac=new AbortController(),pending=s.call(operation,args,ac.signal),ready=await barrier(s);assert.equal(ready.returncode,0)
 checkError(await s.call(operation,args),'BUSY');process.kill(ready.pid,0);ac.abort();checkError(await pending);dead(ready.pid);assert.equal(digest(await readFile(join(s.root,args.input))),before);assert.equal((await readdir(s.root)).includes(args.output),false);await noPrivate(s)
 }finally{await s.cleanup()}
})
test('deadline and Cordis disposal stop real process before removing contributions',async()=>{
 const s=await gatedSetup(2000);try{s.fixtures();const pending=s.call('measure',measure),ready=await barrier(s);checkError(await pending,'TIMEOUT');dead(ready.pid);await noPrivate(s)}finally{await s.cleanup()}
 const t=await gatedSetup();try{t.fixtures();const pending=t.call('repair',repair),ready=await barrier(t);await t.fiber.dispose();checkError(await pending);dead(ready.pid);assert.equal(t.ctx.tools.schemas().length,0);await noPrivate(t)}finally{await t.cleanup()}
})
test('source mutation at independent QC barrier prevents publication and retains changed source',async()=>{
 const s=await gatedSetup(30000,'qc');try{s.fixtures();const pending=s.call('simplify',simplify),ready=await barrier(s);assert.equal(ready.returncode,0);const source=join(s.root,simplify.input),changed=await readFile(source);changed[changed.length-1]^=1;await writeFile(source,changed);await s.release();checkError(await pending,'INPUT_CHANGED');assert.equal(digest(await readFile(source)),digest(changed));assert.equal((await readdir(s.root)).includes(simplify.output),false);await noPrivate(s)}finally{await s.cleanup()}
})
test('fresh independent OGR QC rejects changed delivery geometry before publication',async()=>{
 const s=await gatedSetup();try{s.fixtures();const pending=s.call('simplify',simplify);await barrier(s);const directory=(await readdir(s.root)).find(n=>n.startsWith('.gis-vector-geometry-'));const result=join(s.root,directory,'result.gpkg')
 execFileSync(python,['-I','-B','-c',`from osgeo import ogr;ogr.UseExceptions();d=ogr.Open(${JSON.stringify(result)},1);l=d.GetLayer(0);f=l.GetFeature(10);f.SetGeometry(ogr.CreateGeometryFromWkt('LINESTRING (0 1,4 1)'));l.SetFeature(f)`]);await s.release();checkError(await pending,'QC');assert.equal((await readdir(s.root)).includes(simplify.output),false);await noPrivate(s)}finally{await s.cleanup()}
})
test('competing output and output-parent substitution preserve other owners',async()=>{
 const s=await gatedSetup();try{s.fixtures();const pending=s.call('measure',measure);await barrier(s);await writeFile(join(s.root,measure.output),'other owner',{flag:'wx'});await s.release();checkError(await pending,'OUTPUT_EXISTS');assert.equal(await readFile(join(s.root,measure.output),'utf8'),'other owner');await noPrivate(s)}finally{await s.cleanup()}
 const t=await gatedSetup();try{t.fixtures();await mkdir(join(t.root,'target'));const pending=t.call('measure',{...measure,output:'target/result.gpkg'});await barrier(t);await rename(join(t.root,'target'),join(t.root,'original'));await mkdir(join(t.root,'target'));await t.release();checkError(await pending,'PATH_CHANGED');assert.deepEqual(await readdir(join(t.root,'target')),[]);assert.deepEqual(await readdir(join(t.root,'original')),[]);await noPrivate(t)}finally{await t.cleanup()}
})
test('temporary directory or file substitution refuses unsafe cleanup and preserves foreign inodes',async()=>{
 const s=await gatedSetup();try{s.fixtures();const pending=s.call('repair',repair);await barrier(s);const name=(await readdir(s.root)).find(n=>n.startsWith('.gis-vector-geometry-')),original=join(s.root,name);await rename(original,join(s.root,'preserved-private'));await mkdir(original);await writeFile(join(original,'foreign'),'owner');await s.release();checkError(await pending,'CLEANUP_OWNERSHIP');assert.equal(await readFile(join(original,'foreign'),'utf8'),'owner');assert.ok((await readdir(join(s.root,'preserved-private'))).includes('result.gpkg'));assert.equal((await readdir(s.root)).includes(repair.output),false)}finally{await s.cleanup()}
 const t=await gatedSetup();try{t.fixtures();const pending=t.call('measure',measure);await barrier(t);const name=(await readdir(t.root)).find(n=>n.startsWith('.gis-vector-geometry-')),file=join(t.root,name,'result.gpkg');await rename(file,join(t.root,'owned-result.gpkg'));await writeFile(file,'foreign inode');await t.release();checkError(await pending,'CLEANUP_OWNERSHIP');assert.equal(await readFile(file,'utf8'),'foreign inode')}finally{await t.cleanup()}
})
test('atomic exclusive link conflict and post-publication mutation report unknown with output hash',async()=>{
 const s=await setup(),original=fsPromises.link;try{s.fixtures();let intercepted=false
 fsPromises.link=async(...args)=>{intercepted=true;await writeFile(join(s.root,measure.output),'other owner',{flag:'wx'});return original(...args)};syncBuiltinESMExports();checkError(await s.call('measure',measure),'OUTPUT_EXISTS');assert.equal(intercepted,true);assert.equal(await readFile(join(s.root,measure.output),'utf8'),'other owner');await noPrivate(s)
 }finally{fsPromises.link=original;syncBuiltinESMExports();await s.cleanup()}
 const t=await setup();try{t.fixtures();let outputHash='';fsPromises.link=async(...args)=>{await original(...args);outputHash=digest(await readFile(join(t.root,measure.output)));const source=join(t.root,measure.input),bytes=await readFile(source);bytes[bytes.length-1]^=1;await writeFile(source,bytes)};syncBuiltinESMExports();const r=checkError(await t.call('measure',measure),'PUBLICATION_UNKNOWN');assert.ok(JSON.stringify(r).includes(outputHash));assert.equal(digest(await readFile(join(t.root,measure.output))),outputHash);await noPrivate(t)
 }finally{fsPromises.link=original;syncBuiltinESMExports();await t.cleanup()}
})
test('bounded stdout/stderr and read-only SQLite sidecars reject with joined cleanup',async()=>{
 for(const stream of ['stdout','stderr']){
  const directory=await mkdtemp(join(tmpdir(),'geometry-output-limit-')),launcher=join(directory,'python')
  await writeFile(launcher,`#!${python}\nimport subprocess,sys\nr=subprocess.run([${JSON.stringify(python)},*sys.argv[1:]],input=sys.stdin.read(),text=True,capture_output=True)\nsys.stdout.write(r.stdout)\nsys.stderr.write(r.stderr)\nsys.${stream}.write('x'*${stream==='stdout'?1100000:20000})\n`);await chmod(launcher,0o700)
  const s=await setup({python:launcher});try{s.fixtures();checkError(await s.call('measure',measure),'OUTPUT_LIMIT');assert.equal((await readdir(s.root)).includes(measure.output),false);await noPrivate(s)}finally{await s.cleanup();await rm(directory,{recursive:true,force:true})}
 }
 const s=await setup();try{s.fixtures();for(const suffix of ['-wal','-shm','-journal']){const sidecar=join(s.root,measure.input+suffix);await writeFile(sidecar,'live writer');checkError(await s.call('measure',measure),'INPUT_BUSY');assert.equal(await readFile(sidecar,'utf8'),'live writer');await rm(sidecar)}await noPrivate(s)}finally{await s.cleanup()}
})
test('private source snapshot modification cannot change delivered semantics',async()=>{
 const s=await gatedSetup();try{s.fixtures();const before=digest(await readFile(join(s.root,measure.input))),pending=s.call('measure',measure);await barrier(s);const name=(await readdir(s.root)).find(n=>n.startsWith('.gis-vector-geometry-')),source=join(s.root,name,'source.gpkg');await chmod(source,0o600)
 execFileSync(python,['-I','-B','-c',`from osgeo import ogr;ogr.UseExceptions();d=ogr.Open(${JSON.stringify(source)},1);l=d.GetLayer(0);f=l.GetFeature(10);f.SetField('label','changed snapshot');l.SetFeature(f)`]);await s.release();checkError(await pending);assert.equal(digest(await readFile(join(s.root,measure.input))),before);assert.equal((await readdir(s.root)).includes(measure.output),false);await noPrivate(s)
 }finally{await s.cleanup()}
})
test('byte-identical source inode replacement at independent QC is detected',async()=>{
 const s=await gatedSetup(30000,'qc');try{s.fixtures();const path=join(s.root,measure.input),before=await readFile(path),pending=s.call('measure',measure);await barrier(s);await rename(path,join(s.root,'original-source.gpkg'));await writeFile(path,before);await s.release();checkError(await pending,'INPUT_CHANGED');assert.equal(digest(await readFile(path)),digest(before));assert.equal((await readdir(s.root)).includes(measure.output),false);await noPrivate(s)}finally{await s.cleanup()}
})
