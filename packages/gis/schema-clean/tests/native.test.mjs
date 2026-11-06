import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp,readFile,writeFile,rm,readdir,symlink,chmod,rename,mkdir } from 'node:fs/promises'
import { join } from 'node:path'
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
const python=process.env.SCHEMA_CLEAN_BACKEND_PYTHON
const digest=b=>createHash('sha256').update(b).digest('hex')
const validation={input:'Point.gpkg',layer:'features',schema:{geometryType:'Point',crs:'EPSG:4326',requiredFields:[{name:'number',type:'integer',nullable:false}],valueRules:[{field:'number',kind:'range',min:1,max:3}]}}
const cleaning={input:'Point.gpkg',layer:'features',output:'result.gpkg',fieldMap:[{source:'label',target:'text',type:'string',nullable:true},{source:'number',target:'id',type:'integer',nullable:false},{source:'flag',target:'flag',type:'boolean',nullable:false},{source:'day',target:'day',type:'date',nullable:false}],valueRules:[{field:'text',operation:'trim',trim:true},{field:'text',operation:'change_case',caseMode:'lower'},{field:'text',operation:'replace_value',from:'a',to:'alpha'},{field:'text',operation:'map_null',nullTokens:['na']}],onInvalid:'fail'}
async function setup(options={}) {
 const root=await mkdtemp(join(tmpdir(),'schema-clean-test-')),ctx=new Context()
 try {
  await ctx.plugin(SystemPrompt);await ctx.plugin(Tools);await ctx.plugin(Native);await ctx.plugin(LocalSubprocessRuntime)
  const fiber=ctx.plugin(Plugin,{python,workspaceRoot:join(root,'..'),maxFileBytes:16777216,maxOutputBytes:16777216,maxFields:32,maxFeatures:1000,timeoutMs:30000,...options});await fiber
  const exec={workspaceRoot:root,sessionId:'schema-native-session',callId:'service-call',signal:new AbortController().signal}
  const agent={id:exec.sessionId,session:{id:exec.sessionId,header:{cwd:root}}};let ordinal=0
  const call=async(name,args,signal=exec.signal)=>(await ctx.tools.execute({calls:[{type:'tool-call',id:`native-${++ordinal}`,name,arguments:JSON.stringify(args)}],signal,agent})).results[0].result
  return {root,ctx,fiber,exec,call,service:ctx.gisSchemaClean,fixtures(){execFileSync(python,['-I','-B','tests/fixture.py',root],{timeout:30000})},async cleanup(){await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})}}
 } catch(error){await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});throw error}
}
test('native ToolsService validation, cleaning, full readback, immutable source and receipts',async()=>{
 const s=await setup();try {
 s.fixtures();assert.deepEqual(s.ctx.tools.schemas().map(x=>x.name).sort(),['dataset.attributes.clean','dataset.schema_validate'])
 const before=digest(await readFile(join(s.root,'Point.gpkg')))
 const v=await s.call('dataset.schema_validate',validation);assert.equal(v.isError,false,JSON.stringify(v));assert.equal(v.value.validationStatus,'passed');assert.equal(v.value.source.sha256,before)
 assert.deepEqual(v.value.parameters,validation);assert.equal(v.value.pluginVersion,'0.2.2-rc.1');assert.equal(v.value.toolVersion,'0.2.2-rc.1');assert.equal(v.value.schemaVersion,1);assert.equal(v.value.callId,'native-1');assert.equal(v.value.sessionId,s.exec.sessionId);assert.deepEqual(v.value.source,{path:validation.input,layer:validation.layer,sha256:before});assert.equal(v.value.engine.gdal,'3.11.5');assert.match(v.value.engine.proj,/^\d+\.\d+\.\d+$/);assert.equal(v.value.engine.networkEnabled,false);assert.match(v.value.engine.helperSha256,/^[a-f0-9]{64}$/);assert.ok(Date.parse(v.value.execution.completed)>=Date.parse(v.value.execution.started));assert.equal(v.value.execution.taskId,process.env.GIS_TASK_ID);assert.equal(v.value.execution.runId,process.env.GIS_TASK_RUN_ID)
 for(const family of ['Point','LineString','Polygon']) {const r=await s.call('dataset.attributes.clean',{...cleaning,input:family+'.gpkg',output:family+'-out.gpkg'});assert.equal(r.isError,false,JSON.stringify(r));assert.equal(r.value.qc.readbackPassed,true);assert.equal(r.value.qc.geometryPreserved,true);assert.equal(r.value.output.featureCount,3);assert.equal(r.value.sessionId,s.exec.sessionId);assert.equal(r.value.report.nullified,1);assert.equal(r.value.output.sha256,digest(await readFile(join(s.root,family+'-out.gpkg'))));if(family==='Point'&&process.env.SCHEMA_CLEAN_EVIDENCE)await writeFile(join(process.env.SCHEMA_CLEAN_EVIDENCE,'clean-receipt.json'),JSON.stringify(r.value,null,2)+String.fromCharCode(10))}
 assert.equal(digest(await readFile(join(s.root,'Point.gpkg'))),before)
 const bad=await s.call('dataset.schema_validate',{...validation,schema:{requiredFields:[{name:'missing',type:'real'},{name:'label',type:'string',nullable:false}],geometryType:'Polygon',crs:'EPSG:3857',valueRules:[{field:'number',kind:'allowed_values',allowed:[1]}]}});assert.equal(bad.isError,false);assert.equal(bad.value.validationStatus,'failed');assert.ok(bad.value.schemaReport.fieldFindings.length>=3);assert.deepEqual(bad.value.parameters.schema.valueRules,[{field:'number',kind:'allowed_values',allowed:[1]}])
 if(process.env.SCHEMA_CLEAN_EVIDENCE)await writeFile(join(process.env.SCHEMA_CLEAN_EVIDENCE,'validation-receipt.json'),JSON.stringify(v.value,null,2)+String.fromCharCode(10))
 assert.equal((await readdir(s.root)).some(n=>n.startsWith('.gis-schema-clean-')),false)
 await s.fiber.dispose();assert.equal(s.ctx.tools.schemas().length,0);await assert.rejects(s.service.schemaValidate(validation,s.exec))
 }finally{await s.cleanup()}
})
test('fail and quarantine preserve every source record with independent native readback',async()=>{
 const s=await setup();try{s.fixtures();const args={...cleaning,fieldMap:[{source:'numeric',target:'number',type:'integer',nullable:false}],valueRules:[]};const bad=await s.call('dataset.attributes.clean',args);assert.equal(bad.isError,true,JSON.stringify(bad));assert.equal((await readdir(s.root)).includes('result.gpkg'),false)
 const q=await s.call('dataset.attributes.clean',{...args,onInvalid:'quarantine'});assert.equal(q.isError,false,JSON.stringify(q));assert.equal(q.value.report.quarantined,1);assert.equal(q.value.output.featureCount,2);assert.equal(q.value.qc.quarantinedFeatures,1)
 execFileSync(python,['-I','-B','-c',`from osgeo import ogr;d=ogr.Open(${JSON.stringify(join(s.root,'result.gpkg'))});l=d.GetLayerByName('quarantine');assert l.GetFeatureCount()==1;f=l.GetNextFeature();assert f.GetField('numeric')=='bad';assert f.GetFID()==2;assert f.GetGeometryRef().ExportToWkt()=='POINT (141 35)'`])
 }finally{await s.cleanup()}
})
test('strict rejection: rule types/ranges, injection, paths, links, overwrite and backend conflicts',async()=>{
 const s=await setup();try{s.fixtures();const before=digest(await readFile(join(s.root,'Point.gpkg')))
 for(const args of [{...validation,layer:'features;DROP TABLE features'},{...validation,input:'../Point.gpkg'},{...validation,input:join(s.root,'Point.gpkg')},{...validation,schema:{pattern:'a*'}},{...validation,schema:{valueRules:[{field:'number',kind:'pattern',pattern:'(a+)+$'}]}},{...validation,schema:{valueRules:[{field:'number',kind:'range',min:Infinity}]}},{...validation,schema:{valueRules:[{field:'number',kind:'allowed_values',allowed:['bad']}]}}])assert.equal((await s.call('dataset.schema_validate',args)).isError,true,JSON.stringify(args))
 await writeFile(join(s.root,'occupied.gpkg'),'owner');await symlink(join(s.root,'Point.gpkg'),join(s.root,'link.gpkg'))
 for(const args of [{...cleaning,output:'Point.gpkg'},{...cleaning,output:'occupied.gpkg'},{...cleaning,input:'link.gpkg'},{...cleaning,valueRules:[{field:'text',operation:'trim',trim:true,unused:true}]},{...cleaning,valueRules:[{field:'missing',operation:'trim',trim:true}]},{...cleaning,fieldMap:[{source:'number',target:'fid',type:'integer',nullable:false}]},{...cleaning,fieldMap:[{source:'number',target:'id',type:'integer',nullable:false}],valueRules:[],onInvalid:'guess'}])assert.equal((await s.call('dataset.attributes.clean',args)).isError,true,JSON.stringify(args))
 assert.equal(await readFile(join(s.root,'occupied.gpkg'),'utf8'),'owner');assert.equal(digest(await readFile(join(s.root,'Point.gpkg'))),before)
 assert.equal((await readdir(s.root)).filter(n=>n.endsWith('.gpkg')).length,5)
 }finally{await s.cleanup()}
})
test('bounded arguments, input bytes, same target reservation, missing dependency and unauthorized root fail closed',async()=>{
 const s=await setup();try{s.fixtures();const big={...validation,untrusted:'x'.repeat(140000)};assert.equal((await s.call('dataset.schema_validate',big)).isError,true)
 const tooBig=await setup({maxFileBytes:16});try{tooBig.fixtures();assert.equal((await tooBig.call('dataset.schema_validate',validation)).isError,true)}finally{await tooBig.cleanup()}
 await assert.rejects(s.service.schemaValidate(validation,{...s.exec,workspaceRoot:'/'}),{code:'WORKSPACE'})
 const missing=await setup({python:'/does/not/exist'});try{execFileSync(python,['-I','-B','tests/fixture.py',missing.root]);await assert.rejects(missing.service.schemaValidate(validation,missing.exec),e=>e.code==='NOT_READY'&&!e.message.includes('/does/not/exist'))}finally{await missing.cleanup()}
 await mkdir(join(s.root,'linkdir'));await symlink(join(s.root,'linkdir'),join(s.root,'alias'));assert.equal((await s.call('dataset.schema_validate',{...validation,input:'alias/Point.gpkg'})).isError,true)
 }finally{await s.cleanup()}
})
async function gatedSetup(timeoutMs=30000, mode='clean') {
 const directory=await mkdtemp(join(tmpdir(),'schema-launcher-')),launcher=join(directory,'python-gate'),ready=join(directory,'ready'),release=join(directory,'release')
 await writeFile(launcher,`#!${python}\nimport json,pathlib,subprocess,sys,time,os\nrequest=sys.stdin.read();mode=json.loads(request)['mode']\nr=subprocess.run([${JSON.stringify(python)},*sys.argv[1:]],input=request,text=True,capture_output=True)\nif mode == ${JSON.stringify(mode)}:\n pathlib.Path(${JSON.stringify(ready)}).write_text(json.dumps({'pid':os.getpid(),'returncode':r.returncode,'mode':mode}))\n while not pathlib.Path(${JSON.stringify(release)}).exists():time.sleep(.01)\nsys.stdout.write(r.stdout);sys.stderr.write(r.stderr);sys.exit(r.returncode)\n`);await chmod(launcher,0o700)
 const s=await setup({python:launcher,timeoutMs});return {...s,ready,release:()=>writeFile(release,'done'),async cleanup(){try{await s.cleanup()}finally{await rm(directory,{recursive:true,force:true})}}}
}
async function barrier(s){const until=Date.now()+10000;while(Date.now()<until){try{return JSON.parse(await readFile(s.ready,'utf8'))}catch(e){if(e.code!=='ENOENT')throw e}await new Promise(r=>setTimeout(r,10))}throw Error('backend process barrier missing')}
function dead(pid){assert.throws(()=>process.kill(pid,0),{code:'ESRCH'})}
test('real in-flight cancellation kills and joins managed child, removes private files, preserves source',async()=>{
 const s=await gatedSetup();try{s.fixtures();const before=digest(await readFile(join(s.root,'Point.gpkg'))),ac=new AbortController(),pending=s.call('dataset.attributes.clean',cleaning,ac.signal),ready=await barrier(s);process.kill(ready.pid,0);ac.abort();const result=await pending;assert.equal(result.isError,true);dead(ready.pid);assert.equal(digest(await readFile(join(s.root,'Point.gpkg'))),before);assert.equal((await readdir(s.root)).includes('result.gpkg'),false);assert.equal((await readdir(s.root)).some(x=>x.startsWith('.gis-schema-clean-')),false)}finally{await s.cleanup()}
})
test('deadline and Cordis disposal reach process quiescence and unregister both tools',async()=>{
 const s=await gatedSetup(1000,'validate');try{s.fixtures();const pending=s.call('dataset.schema_validate',validation),ready=await barrier(s),r=await pending;assert.equal(r.isError,true);dead(ready.pid);assert.equal(JSON.stringify(r).includes('TIMEOUT'),true);await s.fiber.dispose();assert.equal(s.ctx.tools.schemas().length,0)}finally{await s.cleanup()}
 const t=await setup();t.fixtures();const pending=t.call('dataset.schema_validate',validation);await t.fiber.dispose();assert.equal((await pending).isError,true);assert.equal(t.ctx.tools.schemas().length,0);await t.cleanup()
})

test('missing Session paths return structured PATH without absolute diagnostics',async()=>{
 const s=await setup();try{s.fixtures();for(const args of [{...validation,input:'missing.gpkg'},{...validation,input:'missing/Point.gpkg'}])await assert.rejects(s.service.schemaValidate(args,s.exec),e=>e.code==='PATH'&&!e.message.includes(s.root));await assert.rejects(s.service.attributesClean({...cleaning,output:'missing/out.gpkg'},s.exec),e=>e.code==='PATH'&&!e.message.includes(s.root));assert.equal((await readdir(s.root)).some(x=>x.startsWith('.gis-schema-clean-')),false)}finally{await s.cleanup()}
})
test('independent output-parent replacement refuses publication into replacement directory',async()=>{
 const s=await gatedSetup();try{s.fixtures();const parent=join(s.root,'target');await mkdir(parent);const pending=s.service.attributesClean({...cleaning,output:'target/result.gpkg'},s.exec);await barrier(s);await rename(parent,join(s.root,'original-target'));await mkdir(parent);await s.release();await assert.rejects(pending,{code:'PATH_CHANGED'});assert.deepEqual(await readdir(parent),[]);assert.deepEqual(await readdir(join(s.root,'original-target')),[]);assert.equal((await readdir(s.root)).some(x=>x.startsWith('.gis-schema-clean-')),false)}finally{await s.cleanup()}
})
test('temporary replacement preserves original owned resources and replacement entries',async()=>{
 const s=await gatedSetup();try{s.fixtures();const pending=s.service.attributesClean(cleaning,s.exec);await barrier(s);const name=(await readdir(s.root)).find(x=>x.startsWith('.gis-schema-clean-'));assert.ok(name);const original=join(s.root,name),moved=join(s.root,'preserved-private');const before=await readdir(original);await rename(original,moved);await mkdir(original);await writeFile(join(original,'foreign'),'owner');await s.release();await assert.rejects(pending,e=>e.code==='CLEANUP_OWNERSHIP'&&!e.message.includes(s.root));assert.deepEqual(await readdir(moved),before);assert.equal(await readFile(join(original,'foreign'),'utf8'),'owner');assert.equal((await readdir(s.root)).includes('result.gpkg'),false)}finally{await s.cleanup()}
})
test('replaced temporary file inode is preserved instead of deleted during cleanup',async()=>{
 const s=await gatedSetup();try{s.fixtures();const pending=s.service.attributesClean(cleaning,s.exec);await barrier(s);const name=(await readdir(s.root)).find(x=>x.startsWith('.gis-schema-clean-'));assert.ok(name);const file=join(s.root,name,'cleaned.gpkg');await rename(file,join(s.root,'original-cleaned.gpkg'));await writeFile(file,'foreign inode');await s.release();await assert.rejects(pending,{code:'CLEANUP_OWNERSHIP'});assert.equal(await readFile(file,'utf8'),'foreign inode');assert.equal((await readdir(s.root)).includes('result.gpkg'),false)}finally{await s.cleanup()}
})
test('competing output creation is retained and returns OUTPUT_EXISTS',async()=>{
 const s=await gatedSetup();try{s.fixtures();const before=digest(await readFile(join(s.root,'Point.gpkg')));const pending=s.service.attributesClean(cleaning,s.exec);await barrier(s);await writeFile(join(s.root,'result.gpkg'),'other writer',{flag:'wx'});await s.release();await assert.rejects(pending,{code:'OUTPUT_EXISTS'});assert.equal(await readFile(join(s.root,'result.gpkg'),'utf8'),'other writer');assert.equal(digest(await readFile(join(s.root,'Point.gpkg'))),before);assert.equal((await readdir(s.root)).some(x=>x.startsWith('.gis-schema-clean-')),false)}finally{await s.cleanup()}
})
test('source mutation during final independent QC prevents publication',async()=>{
 const s=await gatedSetup(30000,'qc');try{s.fixtures();const pending=s.service.attributesClean(cleaning,s.exec);const observed=await barrier(s);assert.equal(observed.mode,'qc');assert.equal(observed.returncode,0);if(process.env.SCHEMA_CLEAN_EVIDENCE)await writeFile(join(process.env.SCHEMA_CLEAN_EVIDENCE,'qc-barrier.json'),JSON.stringify(observed,null,2)+'\n');const source=join(s.root,'Point.gpkg');const bytes=await readFile(source);bytes[bytes.length-1]^=1;await writeFile(source,bytes);await s.release();await assert.rejects(pending,{code:'INPUT_CHANGED'});assert.equal(digest(await readFile(source)),digest(bytes));assert.equal((await readdir(s.root)).includes('result.gpkg'),false);assert.equal((await readdir(s.root)).some(x=>x.startsWith('.gis-schema-clean-')),false)}finally{await s.cleanup()}
})

test('post-publication source mutation reports relative path and hash and retains output',async()=>{
 const s=await setup(),originalLink=fsPromises.link;try{s.fixtures();const source=join(s.root,'Point.gpkg'),before=await readFile(source);let intercepted=false,outputHash='';
 fsPromises.link=async(...args)=>{await originalLink(...args);intercepted=true;outputHash=digest(await readFile(join(s.root,'result.gpkg')));const changed=Buffer.from(before);changed[changed.length-1]^=1;await writeFile(source,changed)};syncBuiltinESMExports();
 await assert.rejects(s.service.attributesClean(cleaning,s.exec),e=>e.code==='PUBLICATION_UNKNOWN'&&e.message.includes('result.gpkg')&&e.message.includes('sha256 '+outputHash)&&!e.message.includes(s.root));
 assert.equal(intercepted,true);assert.equal(digest(await readFile(join(s.root,'result.gpkg'))),outputHash);assert.notEqual(digest(await readFile(source)),digest(before));assert.equal((await readdir(s.root)).some(x=>x.startsWith('.gis-schema-clean-')),false);
 }finally{fsPromises.link=originalLink;syncBuiltinESMExports();await s.cleanup()}
})

test('exclusive publication conflict after final path check preserves competing inode',async()=>{
 const s=await setup(),originalLink=fsPromises.link;try{s.fixtures();const before=digest(await readFile(join(s.root,'Point.gpkg')));let intercepted=false;
 fsPromises.link=async(...args)=>{intercepted=true;await writeFile(join(s.root,'result.gpkg'),'competing owner',{flag:'wx'});return originalLink(...args)};syncBuiltinESMExports();
 await assert.rejects(s.service.attributesClean(cleaning,s.exec),e=>e.code==='OUTPUT_EXISTS'&&!e.message.includes(s.root));assert.equal(intercepted,true);assert.equal(await readFile(join(s.root,'result.gpkg'),'utf8'),'competing owner');assert.equal(digest(await readFile(join(s.root,'Point.gpkg'))),before);assert.equal((await readdir(s.root)).some(x=>x.startsWith('.gis-schema-clean-')),false);
 }finally{fsPromises.link=originalLink;syncBuiltinESMExports();await s.cleanup()}
})

test('expanded output uses its own budget through delivery and publication',async()=>{
 const s=await setup();try{
 s.fixtures();const inputBytes=(await readFile(join(s.root,'Point.gpkg'))).length
 const args={...cleaning,valueRules:[{field:'text',operation:'replace_value',from:' A ',to:'x'.repeat(4000)}]}
 await s.fiber.dispose();const f=s.ctx.plugin(Plugin,{python,workspaceRoot:join(s.root,'..'),maxFileBytes:inputBytes,maxOutputBytes:inputBytes*4,maxFields:32,maxFeatures:1000,timeoutMs:30000});await f
 const r=await s.call('dataset.attributes.clean',args);assert.equal(r.isError,false,JSON.stringify(r));assert.ok((await readFile(join(s.root,'result.gpkg'))).length>inputBytes);assert.equal(r.value.qc.readbackPassed,true);assert.equal(r.value.output.sha256,digest(await readFile(join(s.root,'result.gpkg'))))
 await f.dispose();const small=s.ctx.plugin(Plugin,{python,workspaceRoot:join(s.root,'..'),maxFileBytes:inputBytes,maxOutputBytes:inputBytes-1,maxFields:32,maxFeatures:1000,timeoutMs:30000});await small
 await assert.rejects(s.ctx.gisSchemaClean.attributesClean({...args,output:'too-small.gpkg'},s.exec),{code:'LIMIT'});assert.equal((await readdir(s.root)).includes('too-small.gpkg'),false);assert.equal((await readdir(s.root)).some(x=>x.startsWith('.gis-schema-clean-')),false)
 }finally{await s.cleanup()}
})

test('quarantined rows retain attempted normalization counters and complete source records',async()=>{
 const s=await setup();try{
 s.fixtures();const before=digest(await readFile(join(s.root,'Point.gpkg')))
 const args={...cleaning,onInvalid:'quarantine',fieldMap:[cleaning.fieldMap[0],{source:'numeric',target:'id',type:'integer',nullable:false},{source:'day',target:'day',type:'date',nullable:false}],valueRules:[{field:'text',operation:'trim',trim:true},{field:'text',operation:'map_null',nullTokens:['NA']},{field:'day',operation:'replace_value',from:'2024-02-29',to:'2024-02-29'}]}
 const r=await s.call('dataset.attributes.clean',args);assert.equal(r.isError,false,JSON.stringify(r));assert.equal(r.value.report.fields.text.passed,3);assert.equal(r.value.report.fields.id.failed,1);assert.equal(r.value.report.fields.day.unattempted,1);assert.equal(r.value.report.rules[1].nullified,1);assert.equal(r.value.report.rules[2].unattempted,1);assert.equal(r.value.report.nullified,1);assert.equal(r.value.qc.quarantinedFeatures,1)
 execFileSync(python,['-I','-B','-c',`from osgeo import ogr;d=ogr.Open(${JSON.stringify(join(s.root,'result.gpkg'))});s=ogr.Open(${JSON.stringify(join(s.root,'Point.gpkg'))});q=d.GetLayerByName('quarantine');assert q.GetFeatureCount()==1;f=q.GetNextFeature();original=s.GetLayerByName('features').GetFeature(f.GetFID());assert f.items()==original.items();assert bytes(f.GetGeometryRef().ExportToWkb())==bytes(original.GetGeometryRef().ExportToWkb())`]);assert.equal(digest(await readFile(join(s.root,'Point.gpkg'))),before)
 if(process.env.SCHEMA_CLEAN_EVIDENCE)await writeFile(join(process.env.SCHEMA_CLEAN_EVIDENCE,'quarantine-receipt.json'),JSON.stringify(r.value,null,2)+'\n')
 }finally{await s.cleanup()}
})
