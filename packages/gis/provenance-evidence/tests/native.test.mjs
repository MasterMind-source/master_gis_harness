import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as Native from '@deepseek-ai/dsh-tool-executor-native'
import Sessions from '@deepseek-ai/dsh-session'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { WorkspaceFiles } from '@deepseek-ai/dsh-api-workspace-files'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { createToolResultMessage, createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { boot, initProfile, loadProfileDirectory, readProfilePatches, readProfileManifest } from '@deepseek-ai/dsh-app-boot'
import PluginManager from '@deepseek-ai/dsh-plugin-manager'
import * as Plugin from '../lib/index.js'
const limits={maxSessionBytes:4194304,maxEvents:10000,maxNodes:128,maxPageSize:20,maxResultBytes:65536,maxParameterBytes:4096,maxStringBytes:512,maxHashBytes:16777216,hashChunkBytes:65536,maxDepth:8}
const signal=()=>new AbortController().signal
const hash=b=>createHash('sha256').update(b).digest('hex')
function advertisement(id,name,args){return {turn:1,step:1,message:createAssistantMessage({content:[{type:'tool-call',id,name,arguments:args}],source:{provider:'fixture',model:'fixture'}}),stream:[{type:'tool-call-chunks',time0:Date.now(),index:0,id,name,dt:[],args:[args]},{type:'chunk',time:Date.now(),chunk:{type:'finish',reason:{kind:'tool-calls'}}}]}}
const evidence=process.env.GIS_PROVENANCE_EVIDENCE

async function base(ctx,root){
 await ctx.plugin(SystemPrompt);await ctx.plugin(Tools);await ctx.plugin(Native);await ctx.plugin(Sessions)
 await ctx.plugin(Persistence,{root:join(root,'sessions'),compression:'none'})
 await ctx.plugin(LocalFileSystem,{cwd:join(root,'workspace')})
 ctx.provide('sandboxPolicy',{workspaceRoot:join(root,'workspace'),resolve:()=>({mode:'workspace-write',workspaceRoot:join(root,'workspace')})})
 new WorkspaceFiles(ctx,{maxBytes:65536,maxFileBytes:16777216,maxLines:100,maxEntries:100})
}
async function setup(config={}){
 const root=await mkdtemp(join(tmpdir(),'gis-evidence-')),ctx=new Context();await mkdir(join(root,'workspace'))
 try{
 await base(ctx,root);const fiber=ctx.plugin(Plugin,{...limits,...config});await fiber
 const session=ctx.sessions.create(undefined,{meta:{cwd:join(root,'workspace')}}),agent={id:session.id,session}
 const writer=await ctx.sessionPersistence.create(session.header);await writer.flush()
 const call=async(args,s=signal(),agentOverride=agent)=>(await ctx.tools.execute({calls:[{type:'tool-call',id:'query',name:'gis.provenance.query',arguments:JSON.stringify(args)}],signal:s,agent:agentOverride})).results[0].result
 const append=async(type,data)=>{const e=['tool/result','assistant/message'].includes(type)?session.append(type,data,{surfaceOp:'append'}):session.append(type,data);await ctx.sessions.flush(session);return e}
 let started=false
 const advertise=async(id,name,args)=>{if(!started){await append('turn/start',{turn:1});await append('step/start',{turn:1,step:1});started=true}await append('assistant/message',advertisement(id,name,args))}
 const pair=async(id,args,value,options={})=>{
  const name=options.name??'dataset.attributes.clean',argumentsText=typeof args==='string'?args:JSON.stringify(args)
  await advertise(id,name,argumentsText)
  await append('tool/call',{turn:1,step:1,callId:id,name,arguments:argumentsText})
  return append('tool/result',{turn:1,step:1,message:createToolResultMessage({callId:id,content:options.content??[{type:'text',text:JSON.stringify(value)}],isError:options.isError??false}),...(options.error?{error:options.error}:{})})
 }
 const receipt=(id,path='output.gpkg',sha=hash('bytes'))=>({success:true,tool:'dataset.attributes.clean',sessionId:session.id,callId:id,input:{path:'input.gpkg',sha256:hash('input')},output:{path,sha256:sha},schemaVersion:1,pluginVersion:'0.2.2-rc.1',toolVersion:'0.2.2-rc.1',qc:{readbackPassed:true,geometryPreserved:true,method:'producer full readback'}})
 return{root,workspace:join(root,'workspace'),ctx,session,agent,writer,fiber,call,append,pair,receipt,async close(){await writer.close();await ctx.fiber.dispose();await rm(root,{recursive:true,force:true})}}
 }catch(e){await ctx.fiber.dispose();await rm(root,{recursive:true,force:true});throw e}
}
function value(result){assert.equal(result.isError,false,JSON.stringify(result));return result.value}
function failed(result,pattern){assert.equal(result.isError,true,JSON.stringify(result));if(pattern)assert.match(JSON.stringify(result),pattern)}

test('unregistered producer names never enter evidence pages',async()=>{
 const s=await setup();try{
  await s.pair('unknown',{}, {...s.receipt('unknown'),tool:'unknown'},{name:'unknown'})
  assert.equal(value(await s.call({kind:'session'})).total,0)
 }finally{await s.close()}
})
test('unit fixtures: exact native call/result identity, stale/missing/path-only and QC separation',async()=>{
 const s=await setup();try{
 await writeFile(join(s.workspace,'input.gpkg'),'input');await writeFile(join(s.workspace,'output.gpkg'),'bytes')
 await s.pair('a',{input:'input.gpkg',secret:'top-secret',nested:{apiKey:'hidden',count:2}},s.receipt('a'))
 let r=value(await s.call({kind:'artifact',callId:'a',path:'output.gpkg'}));assert.equal(r.records.length,1);let n=r.records[0]
 assert.equal(n.outputs[0].integrity,'HASH_MATCH');assert.equal(n.inputs[0].integrity,'HASH_MATCH');assert.equal(n.parameters.secret,'[REDACTED]');assert.equal(n.parameters.nested.apiKey,'[REDACTED]');assert.equal(n.parameters.nested.count,2);assert.equal(n.independentQc,'NOT_VERIFIED');assert.equal(n.scientificCertification,'NOT_VERIFIED');assert.equal(n.claims[0].observations.readbackPassed,true);assert.equal(n.claims[0].status,'UNKNOWN');assert.equal(n.versions.toolVersion,'0.2.2-rc.1');assert.equal(n.resultSource.seq,4)
 await writeFile(join(s.workspace,'output.gpkg'),'changed');r=value(await s.call({kind:'tool',callId:'a'}));assert.equal(r.records[0].outputs[0].integrity,'STALE')
 await rm(join(s.workspace,'output.gpkg'));r=value(await s.call({kind:'tool',callId:'a'}));assert.equal(r.records[0].outputs[0].integrity,'MISSING');assert.equal(r.records[0].outputs[0].path,null)
 await writeFile(join(s.workspace,'output.gpkg'),'bytes');const nohash=s.receipt('b');delete nohash.output.sha256;await s.pair('b',{},nohash);r=value(await s.call({kind:'tool',callId:'b'}));assert.equal(r.records[0].outputs[0].integrity,'MISSING_HASH')
 const forged=s.receipt('c');forged.sessionId='other';await s.pair('c',{},forged);r=value(await s.call({kind:'tool',callId:'c'}));assert.equal(r.records[0].outputs[0].integrity,'NOT_VERIFIED');assert.equal(r.records[0].receiptBinding,'NOT_VERIFIED')
 }finally{await s.close()}
})
test('unit fixtures: repeated callId and tool name ambiguity, failed/cancelled/error receipts never verify outputs',async()=>{
 const s=await setup();try{
 await writeFile(join(s.workspace,'output.gpkg'),'bytes')
 await s.pair('same',{},s.receipt('same'));await s.pair('same',{},s.receipt('same'),{name:'vector.clip'})
 assert.equal(value(await s.call({kind:'tool',callId:'same'})).records[0].execution,'AMBIGUOUS')
 for(const [id,change,options] of [['failed',{}, {isError:true}],['cancelled',{execution:{state:'cancelled'}},{}],['error',{error:{code:'FAILED'}},{}],['unsuccessful',{success:false},{}],['wrong-tool',{tool:'vector.buffer'},{}]]){
  await s.pair(id,{}, {...s.receipt(id),...change},options);const n=value(await s.call({kind:'tool',callId:id})).records[0];assert.notEqual(n.outputs[0].integrity,'HASH_MATCH');assert.equal(n.receiptBinding,'NOT_VERIFIED')
 }
 const r=value(await s.call({kind:'session',limit:2}));assert.equal(r.total,6);assert.equal(r.returned,2);assert.equal(r.nextOffset,2);assert.equal(value(await s.call({kind:'session',offset:2,limit:2})).records[0].source.callId,'cancelled')
 }finally{await s.close()}
})
test('unit fixtures: contradictory, unknown and nonterminal execution states never bind receipts',async()=>{
 const s=await setup();try{
  await writeFile(join(s.workspace,'output.gpkg'),'bytes')
  for(const [id,receipt] of [
   ['failed-top',{status:'failed',execution:{state:'completed',exitCode:0}}],['failed-nested',{execution:{state:'completed',status:'failed',exitCode:0}}],
   ['running',{execution:{state:'running',exitCode:0}}],['queued',{execution:{state:'queued',exitCode:0}}],
   ['unknown',{execution:{state:'future-state',exitCode:0}}],['malformed-state',{execution:{state:null}}],['nested-unsuccessful',{execution:{success:false}}],['nested-error',{execution:{error:'failed'}}],['nonzero-exit',{execution:{state:'completed',exitCode:1}}],['conflicting',{state:'completed',status:'failed',execution:{state:'completed',exitCode:0}}],
  ]){
   await s.pair(id,{}, {...s.receipt(id),...receipt})
   const node=value(await s.call({kind:'tool',callId:id})).records[0]
   assert.notEqual(node.execution,'COMPLETED',id);assert.notEqual(node.receiptBinding,'RECORDED_IDENTITY_MATCH',id)
   assert.equal(node.outputs[0].integrity,'NOT_VERIFIED',id)
  }
  const absent={...s.receipt('absent')};delete absent.execution;delete absent.status;await s.pair('absent',{},absent)
  const node=value(await s.call({kind:'tool',callId:'absent'})).records[0]
  assert.equal(node.execution,'COMPLETED');assert.equal(node.outputs[0].integrity,'HASH_MATCH')
  await s.pair('qc-only',{}, {...s.receipt('qc-only'),validationStatus:'failed',qc:{status:'failed',readbackPassed:false}})
  const qc=value(await s.call({kind:'tool',callId:'qc-only'})).records[0]
  assert.equal(qc.execution,'COMPLETED');assert.equal(qc.outputs[0].integrity,'HASH_MATCH');assert.equal(qc.claims.find(c=>c.scope==='validationStatus').status,'failed');assert.equal(qc.claims[0].status,'failed')
 }finally{await s.close()}
})
test('unit fixtures: scope, missing/malformed, empty session, query limits and selector isolation',async()=>{
 const s=await setup();try{
 assert.equal(value(await s.call({kind:'session'})).status,'UNKNOWN')
 for(const args of [{kind:'session',sessionId:'unknown-uuid'},{kind:'tool'},{kind:'artifact',callId:'a'},{kind:'evidence',callId:'a'},{kind:'session',limit:21},{kind:'session',limit:0},{kind:'session',offset:-1},{kind:'future'},{kind:'session',root:'/'},{kind:'session',offset:1.5}])failed(await s.call(args))
 failed(await s.call({kind:'session'},signal(),{id:'none',session:{id:'none',header:{}}}))
 }finally{await s.close()}
})
test('unit fixtures: untrusted bytes, traversal, symlink directories, missing evidence and recursive redaction',async()=>{
 const s=await setup();try{
 await writeFile(join(s.workspace,'input.gpkg'),'input');await writeFile(join(s.root,'private.gpkg'),'bytes');await mkdir(join(s.workspace,'safe'));await symlink(s.root,join(s.workspace,'escape'));await symlink(join(s.root,'private.gpkg'),join(s.workspace,'link.gpkg'))
 for(const [id,path] of [['traversal','../private.gpkg'],['absolute',join(s.root,'private.gpkg')],['link','link.gpkg'],['parent-link','escape/private.gpkg']]){await s.pair(id,{},s.receipt(id,path));const n=value(await s.call({kind:'tool',callId:id})).records[0];assert.equal(n.outputs[0].path,null);assert.notEqual(n.outputs[0].integrity,'HASH_MATCH')}
 await s.pair('secret',{nested:[{password:'DONT_SHOW'}],note:'Bearer DONT_SHOW',long:'数'.repeat(700)},s.receipt('secret','absent'))
 const r=value(await s.call({kind:'tool',callId:'secret'}));assert.equal(JSON.stringify(r).includes('DONT_SHOW'),false);assert.equal(r.records[0].parametersTruncated,true)
 const no=await s.call({kind:'evidence',callId:'secret',field:'forged'});assert.equal(value(no).records.length,0)
 const claim=r.records[0].claims[0].pointer.field;assert.equal(value(await s.call({kind:'evidence',callId:'secret',field:claim})).records.length,1)
 }finally{await s.close()}
})
test('native lifecycle cancellation and plugin removal do not publish verified results or keep work alive',async()=>{
 const s=await setup();try{
 const ac=new AbortController();ac.abort();failed(await s.call({kind:'session'},ac.signal))
 await s.pair('pending',{},s.receipt('pending'));await writeFile(join(s.workspace,'output.gpkg'),'bytes')
 const original=s.ctx.workspaceFiles.stat.bind(s.ctx.workspaceFiles),entered=Promise.withResolvers();let released=false
 s.ctx.workspaceFiles.stat=async(...args)=>{entered.resolve();await new Promise((resolve,reject)=>{const sig=args[2];if(sig.aborted)reject(sig.reason);else sig.addEventListener('abort',()=>{released=true;reject(sig.reason)},{once:true})});return original(...args)}
 const pending=s.call({kind:'tool',callId:'pending'});await Promise.race([entered.promise,pending.then(r=>{throw new Error('read not entered: '+JSON.stringify(r))})]);await s.fiber.dispose();failed(await pending);assert.equal(released,true);assert.equal(s.ctx.tools.schemas().some(x=>x.name==='gis.provenance.query'),false)
 }finally{await s.close()}
})
test('real native schema-clean execution, Session persistence recording and packed profile PluginManager assembly',async()=>{
 const producer=await import(pathToFileURL(process.env.GIS_TEST_PRODUCER).href)
 const root=await mkdtemp(join(tmpdir(),'gis-packed-profile-')),dir=join(root,'profiles','isolated');await mkdir(join(root,'workspace'));let ctx
 try{
 const name='@deepseek-ai/dsh-gis-provenance-evidence';initProfile(dir,[name]);await mkdir(join(dir,'node_modules','@deepseek-ai'),{recursive:true});await symlink(join(import.meta.dirname,'..'),join(dir,'node_modules',name))
 const manifest=readProfileManifest('native-test',dir);manifest.dependencies={[name]:'0.1.0'};await writeFile(join(dir,'package.json'),JSON.stringify(manifest));await writeFile(join(root,'package.json'),'{}');await writeFile(join(dir,'cordis.yml'),'[]\n')
 const profile={name:'isolated',dir,patchPath:join(dir,'cordis.patch.yml'),installAnchor:join(root,'package.json'),cwd:root,home:root,startedBundles:[name],overlays:[],telemetryDisabledEnv:undefined}
 assert.equal(loadProfileDirectory('native-test',dir,profile.installAnchor).layers[0].packageName,name)
 ctx=await boot('native-test',join(dir,'cordis.yml'),readProfilePatches('native-test',profile),async c=>{await base(c,root);c.provide('profileContext',profile);await c.plugin(PluginManager);await c.plugin(LocalSubprocessRuntime);await c.plugin(producer,{python:process.env.GIS_BACKEND_PYTHON,workspaceRoot:root,maxFileBytes:16777216,maxOutputBytes:16777216,maxFields:32,maxFeatures:1000,timeoutMs:30000})})
 assert.equal(ctx.tools.schemas().filter(t=>t.name==='gis.provenance.query').length,1)
 assert.deepEqual(ctx.tools.schemas().find(t=>t.name==='gis.provenance.query'),JSON.parse(await readFile(new URL('./expected/tool-schema.json',import.meta.url),'utf8')))
 const bundles=await ctx.pluginManager.listBundles();assert.equal(bundles.find(x=>x.name===name)?.enabled,true)
 const inventory=await ctx.pluginManager.listPlugins();assert.ok(inventory.some(x=>x.moduleName===name))
 const session=ctx.sessions.create(undefined,{meta:{cwd:join(root,'workspace')}}),agent={id:session.id,session},writer=await ctx.sessionPersistence.create(session.header)
 try{
 execFileSync(process.env.GIS_BACKEND_PYTHON,['-I','-B','-c',`from osgeo import ogr,osr;ogr.UseExceptions();osr.UseExceptions(); s=osr.SpatialReference();s.ImportFromEPSG(4326);d=ogr.GetDriverByName('GPKG').CreateDataSource(${JSON.stringify(join(root,'workspace','input.gpkg'))});l=d.CreateLayer('points',s,ogr.wkbPoint);l.CreateField(ogr.FieldDefn('name',ogr.OFTString));f=ogr.Feature(l.GetLayerDefn());f.SetField('name','  Alpha  ');f.SetGeometry(ogr.CreateGeometryFromWkt('POINT (141 35)'));l.CreateFeature(f);d=None`],{timeout:30000})
 const append=async(type,data)=>{const e=['tool/result','assistant/message'].includes(type)?session.append(type,data,{surfaceOp:'append'}):session.append(type,data);await ctx.sessions.flush(session);return e}
 const args={input:'input.gpkg',layer:'points',output:'clean.gpkg',fieldMap:[{source:'name',target:'name',type:'string',nullable:false}],valueRules:[{field:'name',operation:'trim',trim:true}],onInvalid:'fail'},callId='actual-clean'
 await append('turn/start',{turn:1});await append('step/start',{turn:1,step:1});await append('assistant/message',advertisement(callId,'dataset.attributes.clean',JSON.stringify(args)))
 await append('tool/call',{turn:1,step:1,callId,name:'dataset.attributes.clean',arguments:JSON.stringify(args)})
 const r=(await ctx.tools.execute({calls:[{type:'tool-call',id:callId,name:'dataset.attributes.clean',arguments:JSON.stringify(args)}],agent,signal:signal()})).results[0].result
 assert.equal(r.isError,false,JSON.stringify(r));assert.equal(r.value.qc.readbackPassed,true)
 const event=await append('tool/result',{turn:1,step:1,message:createToolResultMessage({callId,content:r.content,isError:r.isError})});await writer.flush()
 const result=(await ctx.tools.execute({calls:[{type:'tool-call',id:'actual-query',name:'gis.provenance.query',arguments:JSON.stringify({kind:'tool',callId})}],agent,signal:signal()})).results[0].result
 const projected=value(result),node=projected.records[0];assert.equal(node.outputs[0].integrity,'HASH_MATCH');assert.equal(node.inputs[0].integrity,'HASH_MATCH');assert.equal(node.source.callId,callId);assert.equal(node.resultSource.seq,event.seq);assert.equal(node.versions.toolVersion,r.value.toolVersion);assert.equal(node.versions['engine.gdal'],r.value.engine.gdal);assert.equal(node.claims[0].observations.readbackPassed,true);assert.equal(node.independentQc,'NOT_VERIFIED');assert.equal(node.scientificCertification,'NOT_VERIFIED')
 execFileSync(process.env.GIS_BACKEND_PYTHON,['-I','-B','-c',`from osgeo import ogr;ogr.UseExceptions();d=ogr.Open(${JSON.stringify(join(root,'workspace','clean.gpkg'))});l=d.GetLayerByName('cleaned');assert l.GetFeatureCount()==1;f=l.GetNextFeature();assert f.GetField('name')=='Alpha';assert f.GetGeometryRef().ExportToWkt()=='POINT (141 35)'`],{timeout:30000})
 if(evidence){for(const file of ['input.gpkg','clean.gpkg']) await writeFile(join(evidence,file),await readFile(join(root,'workspace',file)));await writeFile(join(evidence,'tool-schema.json'),JSON.stringify(ctx.tools.schemas().find(t=>t.name==='gis.provenance.query'),null,2));await writeFile(join(evidence,'native-producer-receipt.json'),JSON.stringify(r.value,null,2));await writeFile(join(evidence,'native-projection.json'),JSON.stringify(projected,null,2));await writeFile(join(evidence,'native-assembly.json'),JSON.stringify({bundles,inventory,sessionId:session.id,producerEventSeq:event.seq,sourceHash:hash(await readFile(join(root,'workspace','input.gpkg'))),outputHash:hash(await readFile(join(root,'workspace','clean.gpkg')))},null,2))}
 assert.equal((await readdir(join(root,'workspace'))).some(x=>x.startsWith('.gis-schema-clean-')),false)
 }finally{await writer.close()}
 }finally{await ctx?.fiber.dispose();await rm(root,{recursive:true,force:true})}
})

test('bounded projection rejects malformed/unavailable storage and does not probe arbitrary Session UUIDs',async()=>{
 const s=await setup();try{
 const p=s.ctx.sessionPersistence,stat=p.stat.bind(p),open=p.open.bind(p);let probes=0
 p.stat=async(...args)=>{probes++;return stat(...args)}
 failed(await s.call({kind:'session',sessionId:'forged'}),/SCOPE/);assert.equal(probes,0)
 p.stat=async()=>undefined;failed(await s.call({kind:'session'}),/MISSING_SESSION/)
 p.stat=async(...args)=>({...await stat(...args),sizeBytes:limits.maxSessionBytes+1});failed(await s.call({kind:'session'}),/LIMIT/)
 p.stat=stat
 p.open=async()=>{throw new Error('secret raw chat /private/path token=ABC')};const r=await s.call({kind:'session'});failed(r,/SESSION_UNAVAILABLE/);assert.equal(JSON.stringify(r).includes('ABC'),false)
 p.open=async(...args)=>{const h=await open(...args);return new Proxy(h,{get(t,k){if(k==='read')return async()=>({events:[{type:'tool/call',data:{}}]});return typeof t[k]==='function'?t[k].bind(t):t[k]}})}
 failed(await s.call({kind:'session'}),/MALFORMED/);p.open=open
 }finally{await s.close()}
})
test('bounded storage, parameters, nodes, result output, files and mutable read versions fail closed',async()=>{
 for(const [config,mode] of [[{maxEvents:2},'events'],[{maxNodes:1,maxPageSize:1},'nodes'],[{maxResultBytes:400},'output'],[{maxHashBytes:4,hashChunkBytes:2},'bytes'],[{maxParameterBytes:32},'params']]){
  const s=await setup(config);try{
   await writeFile(join(s.workspace,'output.gpkg'),'bytes');await s.pair('a',{note:'a'.repeat(100)},s.receipt('a'))
   if(mode==='nodes')await s.pair('b',{},s.receipt('b'))
   const r=await s.call({kind:'session'})
   if(['events','nodes','output'].includes(mode))failed(r,/LIMIT/)
   else if(mode==='bytes')assert.equal(value(r).records[0].outputs[0].integrity,'LIMIT')
   else{assert.equal(value(r).records[0].parameters,null);assert.equal(value(r).records[0].parametersTruncated,true)}
  }finally{await s.close()}
 }
 const s=await setup();try{
  await writeFile(join(s.workspace,'output.gpkg'),'bytes');await s.pair('a',{},s.receipt('a'))
  const original=s.ctx.workspaceFiles.stat.bind(s.ctx.workspaceFiles)
  let count=0; s.ctx.workspaceFiles.stat=async(...args)=>({...await original(...args),version:String(++count)})
  assert.equal(value(await s.call({kind:'tool',callId:'a'})).records[0].outputs[0].integrity,'STALE')
  s.ctx.workspaceFiles.stat=async()=>{throw Object.assign(new Error('permission denied /sensitive'),{code:'EACCES'})}
  const r=value(await s.call({kind:'tool',callId:'a'}));assert.equal(r.records[0].outputs[0].path,null);assert.equal(JSON.stringify(r).includes('/sensitive'),false)
 }finally{await s.close()}
})
test('native evidence locator and recorded hash cannot be replaced by a forged or path-only selector',async()=>{
 const s=await setup();try{
 await writeFile(join(s.workspace,'output.gpkg'),'bytes');await writeFile(join(s.workspace,'qc.json'),'qc-receipt')
 const receipt={...s.receipt('a'),evidence:{path:'qc.json',sha256:hash('qc-receipt')}};await s.pair('a',{},receipt)
 const r=value(await s.call({kind:'tool',callId:'a'})),n=r.records[0],field=n.evidence[0].pointer.field
 assert.equal(n.evidence[0].integrity,'HASH_MATCH');assert.equal(n.resultSha256,hash(JSON.stringify(receipt)));assert.equal(n.evidence[0].pointer.field,'data.message.content[0].text.evidence')
 assert.equal(value(await s.call({kind:'evidence',callId:'a',field,sha256:hash('qc-receipt')})).records.length,1)
 assert.equal(value(await s.call({kind:'evidence',callId:'a',field,sha256:'0'.repeat(64)})).records.length,0)
 assert.equal(value(await s.call({kind:'artifact',callId:'wrong-call',path:'output.gpkg'})).records.length,0)
 await s.pair('b',{},s.receipt('b'));const page=value(await s.call({kind:'session',limit:1}));assert.equal(page.nextOffset,1);assert.equal(value(await s.call({kind:'session',offset:1,limit:1,revision:page.revision})).records[0].source.callId,'b')
 await s.pair('q',{kind:'session'},{records:[]},{name:'gis.provenance.query'});assert.equal(value(await s.call({kind:'session',offset:1,limit:1,revision:page.revision})).records[0].source.callId,'b')
 await s.pair('c',{},s.receipt('c'));failed(await s.call({kind:'session',offset:1,limit:1,revision:page.revision}),/STALE_PAGE/)
 }finally{await s.close()}
})
test('path parameters redact recursively and output, source and report path families remain authorized-only',async()=>{
 const s=await setup();try{
  const denied='../restricted-client/medical.gpkg', nested={inputs:[denied],nested:[{files:[denied]}],input:{path:denied},output:denied,source:[denied],outputs:[{path:denied}],sources:{report:{path:denied}},report:{path:denied},reports:[{path:denied}]}
  const receipt={...s.receipt('paths'),inputs:[{path:denied,sha256:hash('outside')}],outputs:[{path:denied}],sources:{input:{path:denied,beforeSha256:hash('x'),afterSha256:hash('x')}},reports:[{path:denied}],report:{path:denied}}
  await s.pair('paths',nested,receipt)
  const node=value(await s.call({kind:'tool',callId:'paths'})).records[0]
  assert.equal(JSON.stringify(node).includes('restricted-client'),false)
  assert.ok(JSON.stringify(node.parameters).includes('[PATH: see authorized links]'))
 }finally{await s.close()}
})
test('non-JSON, oversized/multiple JSON bodies, absent recorded version and incomplete calls remain unknown',async()=>{
 const s=await setup();try{
 await s.pair('plain','{malformed',{}, {content:[{type:'text',text:'human output'}]})
 let n=value(await s.call({kind:'tool',callId:'plain'})).records[0];assert.equal(n.receiptBinding,'NOT_VERIFIED');assert.equal(n.versions.toolVersion,'UNKNOWN');assert.equal(n.parameters,null);assert.equal(n.resultSha256,null)
 await s.pair('oversized',{},s.receipt('oversized'),{content:[{type:'text',text:JSON.stringify({...s.receipt('oversized'),chat:'sensitive'.repeat(10000)})}]});assert.equal(value(await s.call({kind:'tool',callId:'oversized'})).records[0].outputs.length,0)
 await s.pair('oversized-mixed',{},s.receipt('oversized-mixed'),{content:[{type:'text',text:JSON.stringify(s.receipt('oversized-mixed'))},{type:'text',text:'x'.repeat(70000)}]});assert.equal(value(await s.call({kind:'tool',callId:'oversized-mixed'})).records[0].receiptBinding,'NOT_VERIFIED')
 await s.pair('multiple',{},s.receipt('multiple'),{content:[{type:'text',text:JSON.stringify(s.receipt('multiple'))},{type:'text',text:'{"fake":true}'}]});n=value(await s.call({kind:'tool',callId:'multiple'})).records[0];assert.equal(n.outputs.length,0);assert.equal(n.receiptBinding,'NOT_VERIFIED')
 await s.append('assistant/message',advertisement('incomplete','dataset.attributes.clean','{}'));await s.append('tool/call',{turn:1,step:1,callId:'incomplete',name:'dataset.attributes.clean',arguments:'{}'});n=value(await s.call({kind:'tool',callId:'incomplete'})).records[0];assert.equal(n.execution,'UNKNOWN');assert.equal(n.outputs.length,0)
 }finally{await s.close()}
})

test('map layout artifact verification requires an exact recorded identity and matching file bytes', async () => {
  const s = await setup()
  try {
    const tool = 'map.export_layout', callId = 'layout', path = 'layout.png', sha256 = hash('layout')
    await writeFile(join(s.workspace, 'input.gpkg'), 'input')
    await writeFile(join(s.workspace, path), 'layout')
    const receipt = {
      success: true, tool, sessionId: s.session.id, callId,
      inputs: [{ path: 'input.gpkg', sha256: hash('input') }, { path: 'style.json', sha256: hash('style') }],
      backend: { name: 'PyQGIS', version: '3.44.12-Solothurn' }, layout: { width: 1260, height: 840 },
      execution: { state: 'completed' }, output: { path, sha256, mediaType: 'image/png' }, qc: { status: 'PASSED', sourceMatch: true, readbackPassed: true },
    }
    await s.pair(callId, {}, receipt, { name: tool })
    const query = { kind: 'artifact', callId, path, sha256 }
    const { records } = value(await s.call(query))
    assert.equal(records.length, 1)
    const [node] = records
    assert.equal(node.tool, tool)
    assert.equal(node.execution, 'COMPLETED')
    assert.equal(node.receiptBinding, 'RECORDED_IDENTITY_MATCH')
    assert.equal(node.inputs[0].integrity, 'HASH_MATCH')
    assert.equal(node.outputs[0].integrity, 'HASH_MATCH')
    assert.equal(node.claims[0].scope, 'PRODUCER_REPORTED_QC')
    assert.equal(node.claims[0].status, 'PASSED')
    assert.equal(node.independentQc, 'NOT_VERIFIED')

    await s.pair('wrong-binding', {}, receipt, { name: tool })
    const [unbound] = value(await s.call({ ...query, callId: 'wrong-binding' })).records
    assert.equal(unbound.receiptBinding, 'NOT_VERIFIED')
    assert.equal(unbound.outputs[0].integrity, 'NOT_VERIFIED')

    await writeFile(join(s.workspace, path), 'changed')
    assert.equal(value(await s.call(query)).records[0].outputs[0].integrity, 'STALE')
  } finally {
    await s.close()
  }
})

test('source adapters: exact style identity and zonal zones digest are projected without changing values',async()=>{
 const s=await setup();try{
  await writeFile(join(s.workspace,'raster.tif'),'raster');await writeFile(join(s.workspace,'zones.gpkg'),'zones');await writeFile(join(s.workspace,'report.json'),'report');await writeFile(join(s.workspace,'style.json'),'style')
  const style={schemaVersion:1,upperBounds:[10,20],classes:[{label:'Low',color:'#112233'},{label:'Mid',color:'#445566'},{label:'High',color:'#778899'}],noData:{label:'No data',color:'#000000'}}
  const styleReceipt={pluginVersion:"1.0.0",success:true,tool:'map.create_style',sessionId:s.session.id,callId:'style',output:{path:'style.json',sha256:hash('style')},qc:{readbackPassed:true},style, sampleValues:[-3,10,25]}
  await s.pair('style',{},styleReceipt,{name:'map.create_style'})
  const styleNode=value(await s.call({kind:'tool',callId:'style'})).records[0]
  assert.equal(styleNode.tool,'map.create_style');assert.equal(styleNode.receiptBinding,'RECORDED_IDENTITY_MATCH');assert.equal(styleNode.outputs[0].integrity,'HASH_MATCH')
  assert.equal(styleNode.resultSha256,hash(JSON.stringify(styleReceipt)));assert.deepEqual(styleNode.parameters,{})
  const zonal={plugin:"gis-raster-statistics",pluginVersion:"1.0.0",success:true,tool:'raster.zonal_statistics',sessionId:s.session.id,callId:'zonal',source:{path:'raster.tif',sha256:hash('raster')},zones:{path:'zones.gpkg',sha256:hash('zones')},output:{path:'report.json',sha256:hash('report')},results:[{zoneId:'A',band:1,mean:7}]}
  await s.pair('zonal',{},zonal,{name:'raster.zonal_statistics'})
  const zonalNode=value(await s.call({kind:'tool',callId:'zonal'})).records[0]
  assert.equal(zonalNode.tool,'raster.zonal_statistics');assert.equal(zonalNode.inputs.length,2)
  assert.deepEqual(zonalNode.inputs.map(link=>link.path),['raster.tif','zones.gpkg'].map(file=>join(s.workspace,file)))
  assert.deepEqual(zonalNode.inputs.map(link=>link.recordedHash),[hash('raster'),hash('zones')])
  assert.deepEqual(zonalNode.inputs.map(link=>link.integrity),['HASH_MATCH','HASH_MATCH'])
  assert.equal(zonalNode.outputs[0].integrity,'HASH_MATCH');assert.equal(zonalNode.resultSha256,hash(JSON.stringify(zonal)))
 }finally{await s.close()}
})

test('source adapters: current overlay arrays, topology before/after sources and actual tool names',async()=>{
 const s=await setup();try{
 await writeFile(join(s.workspace,'input.gpkg'),'input');await writeFile(join(s.workspace,'output.gpkg'),'bytes')
 const overlay={...s.receipt('overlay'),tool:'vector.overlay.intersection',plugin:'gis-vector-overlay',inputs:[{path:'input.gpkg',sha256:hash('input')},{path:'output.gpkg',sha256:hash('bytes')}],input:undefined}
 // JSON.stringify models the producer's durable JSON, removing absent optional fields.
 await s.pair('overlay',{},overlay,{name:overlay.tool});let n=value(await s.call({kind:'tool',callId:'overlay'})).records[0];assert.equal(n.inputs.length,2);assert.equal(n.inputs[0].integrity,'HASH_MATCH')
 const topology={plugin:"gis-vector-topology",pluginVersion:"0.2.2-rc.1",success:true,sessionId:s.session.id,callId:'topology',tool:'vector.topology.validate',ruleSetVersion:'topology-v1',validationStatus:'failed',sources:{input:{path:'input.gpkg',beforeSha256:hash('input'),afterSha256:hash('input')}},qc:{fullReadCountMatches:true},engine:{qgis:'recorded-qgis',geos:'recorded-geos'}}
 await s.pair('topology',{},topology,{name:topology.tool});n=value(await s.call({kind:'tool',callId:'topology'})).records[0];assert.equal(n.inputs[0].integrity,'HASH_MATCH');assert.equal(n.outputs.length,0);assert.equal(n.execution,'COMPLETED');assert.equal(n.claims.find(c=>c.scope==='validationStatus').status,'failed');assert.equal(n.independentQc,'NOT_VERIFIED');assert.equal(n.versions.ruleSetVersion,'topology-v1')
 }finally{await s.close()}
})

test('version binding, cumulative pages, timeout and reload', async () => {
 const s = await setup({maxHashBytes: 9, hashChunkBytes: 4})
 try {
  await writeFile(join(s.workspace, 'output.gpkg'), 'bytes')
  for (const id of ['first','second']) await s.pair(id, {}, s.receipt(id))
  const page = value(await s.call({kind:'session',limit:1}))
  const next = value(await s.call({kind:'session',limit:1,offset:1,revision:page.revision}))
  assert.equal(next.records[0].outputs[0].integrity, 'LIMIT')
  assert.equal(next.sessionHashBytes,5)
  for (const [id,change] of [['old',{schemaVersion:0}],['future',{pluginVersion:'unknown'}],['missing',{toolVersion:undefined}]]) {
   await s.pair(id,{}, {...s.receipt(id),...change})
   assert.equal(value(await s.call({kind:'tool',callId:id})).records[0].receiptBinding,'NOT_VERIFIED')
  }
  await assert.rejects(async()=>{await s.ctx.plugin(Plugin,limits)})
  assert.equal(s.ctx.tools.schemas().filter(t=>t.name==='gis.provenance.query').length,1)
  await s.fiber.dispose()
  assert.equal(s.ctx.tools.schemas().some(t=>t.name==='gis.provenance.query'),false)
  const reload = s.ctx.plugin(Plugin,limits)
  await reload
  const refreshed=value(await s.call({kind:'tool',callId:'second'}))
  assert.equal(refreshed.sessionHashBytes,10)
  assert.equal(refreshed.records[0].outputs[0].integrity,'HASH_MATCH')
  if(evidence) await writeFile(join(evidence,'pages.json'),JSON.stringify({page,next,refreshed}))
  await reload.dispose()
  await s.ctx.plugin(Plugin,{...limits,timeoutMs:1})
  const original = s.ctx.sessionPersistence.stat.bind(s.ctx.sessionPersistence)
  s.ctx.sessionPersistence.stat=async(...args)=>{await new Promise(resolve=>setTimeout(resolve,10));return original(...args)}
  failed(await s.call({kind:'session'}))
 } finally {await s.close()}
})

test('recorded map.produce PNG passes source and delivery checks with standalone style inputs', async () => {
  const s = await setup()
  try {
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jDt0AAAAASUVORK5CYII=', 'base64')
    const inputs = [{ path: 'input.tif', sha256: hash('raster') }, { path: 'style.json', sha256: hash('{}') }]
    await writeFile(join(s.workspace, 'input.tif'), 'raster')
    await writeFile(join(s.workspace, 'style.json'), '{}')
    await writeFile(join(s.workspace, 'map.png'), png)
    const args = { raster: 'input.tif', style: 'style.json', output: 'map.png' }
    const receipt = {
      backend: { name: 'PyQGIS', version: '3.44.12-Solothurn' }, map: { width: 1260, height: 840 },
      success: true, tool: 'map.produce', callId: 'map', sessionId: s.session.id, inputs,
      output: { path: 'map.png', sha256: hash(png), mediaType: 'image/png', sizeBytes: png.length },
      execution: { state: 'completed' }, qc: { status: 'PASSED', readbackPassed: true, sourceMatch: true },
    }
    await s.pair('map', args, receipt, { name: 'map.produce' })
    await s.pair('future-map', args, { ...receipt, callId: 'future-map',
      backend: { ...receipt.backend, version: 'unknown' } }, { name: 'map.produce' })
    const future = value(await s.call({ kind: 'tool', callId: 'future-map' }))
    assert.equal(future.records[0].receiptBinding, 'NOT_VERIFIED')
    const view = value(await s.call({ kind: 'artifact', callId: 'map', path: 'map.png' }))
    assert.equal(view.records[0].receiptBinding, 'RECORDED_IDENTITY_MATCH')
    assert.equal(view.records[0].outputs[0].integrity, 'HASH_MATCH')
    assert.deepEqual(view.records[0].inputs.map(input => input.integrity), ['HASH_MATCH', 'HASH_MATCH'])
    const delivery = await import('@deepseek-ai/dsh-gis-delivery-export')
    await s.ctx.plugin(LocalSubprocessRuntime)
    await s.ctx.plugin(delivery, { python: process.env.GIS_BACKEND_PYTHON ?? '/usr/bin/python3',
      workspaceRoot: s.workspace, maxSourceBytes: 65536, timeoutMs: 10000 })
    const deliver = async (callId, output) => (await s.ctx.tools.execute({ agent: s.agent, signal: signal(), calls: [{
      type: 'tool-call', id: 'export-' + callId, name: 'gis.delivery.export',
      arguments: JSON.stringify({ path: 'map.png', callId, output }),
    }] })).results[0].result
    failed(await deliver('future-map', 'unknown.zip'), /GIS_DELIVERY_PRODUCER/)
    value(await deliver('map', 'map.zip'))
    await s.pair('thematic', args, { ...receipt, callId: 'thematic',
      map: { width: 1600, height: 1000, thematic: { layoutVersion: 2 } } }, { name: 'map.produce' })
    const thematic = value(await s.call({ kind: 'tool', callId: 'thematic' }))
    assert.equal(thematic.records[0].receiptBinding, 'RECORDED_IDENTITY_MATCH')
    value(await deliver('thematic', 'thematic.zip'))
    assert.equal((await readFile(join(s.workspace, 'map.zip'))).subarray(0, 4).toString('hex'), '504b0304')
  } finally { await s.close() }
})

test('only bound reproject input and output paths below the exact Session root may use absolute paths',async()=>{
 const s=await setup()
 try{
  const name='vector.reproject', input=join(s.workspace,'in.gpkg'), output=join(s.workspace,'out.gpkg')
  await writeFile(input,'source');await writeFile(output,'bytes')
  const pair=(id,path,extra={})=>s.pair(id,{},{
   success:true,sessionId:s.session.id,callId:id,tool:name,plugin:'gis-coordinate',pluginVersion:'0.2.2-rc.1',
   output:{path,sha256:hash('bytes')},...extra,
  },{name})
  const read=async callId=>value(await s.call({kind:'tool',callId}))
  await pair('valid',output,{input:{path:input,sha256:hash('source')},report:{path:output,sha256:hash('bytes')}})
  const result=value(await s.call({kind:'artifact',callId:'valid',path:output}))
  assert.equal(result.hashBytes,11)
  const [node]=result.records
  assert.equal(node.inputs[0].integrity,'HASH_MATCH')
  assert.equal(node.outputs[0].integrity,'HASH_MATCH')
  assert.equal(node.evidence[0].integrity,'UNAUTHORIZED')
  await symlink(output,join(s.workspace,'link'))
  await symlink(s.workspace,join(s.workspace,'dir'))
  await writeFile(s.workspace+'-sibling','bytes')
  for(const [i,path] of [s.workspace+'-sibling',join(s.root,'other'),s.workspace+'/../workspace/out.gpkg',
    s.workspace+'//out.gpkg',s.workspace+'/./out.gpkg',join(s.workspace,'link'),join(s.workspace,'dir','out.gpkg')].entries()){
   const id='outside-'+i
   await pair(id,path)
   const denied=await read(id)
   assert.equal(denied.hashBytes,0)
   assert.equal(denied.records[0].outputs[0].path,null)
   assert.equal(denied.records[0].outputs[0].integrity,'UNAUTHORIZED')
  }
  await pair('mismatch',output,{sessionId:'other'})
  await s.pair('other',{},s.receipt('other',output))
  for(const id of ['mismatch','other']){
   const denied=await read(id)
   assert.equal(denied.hashBytes,0)
   assert.equal(denied.records[0].outputs[0].integrity,'UNAUTHORIZED')
  }
  await writeFile(output,'stale')
  assert.equal((await read('valid')).records[0].outputs[0].integrity,'STALE')
 }finally{await s.close()}
})

test('context-bound raster.algebra needs an exact project output for foreign access',async()=>{
 const s=await setup()
 try{
  const path='image.tif', callId='algebra', tool='raster.algebra', sha256=hash('pixels')
  await writeFile(join(s.workspace,path),'pixels')
  await s.pair(callId,{}, {tool,success:true,plugin:'gis-raster-algebra',context:{sessionId:s.session.id,callId},executionId:'run',
    backend:{network:'disabled'},qc:{readbackVerified:true,inputHashesVerified:true},output:{path,sha256}}, {name:tool})
  const query={kind:'artifact',callId,path,sessionId:s.session.id}
  assert.equal(value(await s.call(query)).records[0].outputs[0].integrity,'HASH_MATCH')
  const other=s.ctx.sessions.create(undefined,{meta:{cwd:s.workspace}})
  const ask=patch=>s.call({...query,...patch},signal(),{session:other,id:other.id})
  failed(await ask({}))
  const sourceRevision=hash((await s.ctx.sessionPersistence.stat(s.session.id)).revision)
  const auth={project:'one',projectRevision:1,sourceRevision}
  failed(await ask(auth))
  s.ctx.on('gis/authorize-receipt-v1',async()=>({path,sha256}))
  assert.equal(value(await ask(auth)).records[0].outputs[0].integrity,'HASH_MATCH')
  failed(await ask({...auth,sourceRevision:'stale'}))
  await writeFile(join(s.workspace,path),'forged')
  failed(await ask(auth))
 }finally{await s.close()}
})
