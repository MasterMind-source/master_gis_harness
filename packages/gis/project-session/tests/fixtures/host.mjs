/** Test-only real Loader composition; never a production application entry. */
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { createToolResultMessage, createMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createHash } from 'node:crypto'
import { readFile,writeFile,mkdir,rm,symlink,rename,appendFile } from 'node:fs/promises'
import { constants, zstdCompressSync } from 'node:zlib'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as Plugin from '../../lib/index.js'

const expectedOutputs=JSON.parse(await readFile(new URL('../expected/states.json',import.meta.url),'utf8'))
const [root,phase,compression]=process.argv.slice(2), data=join(root,'data'),state=join(root,'state')
const sid=SessionId('project-source-one'),second=SessionId('project-source-two')
const digest=x=>createHash('sha256').update(x).digest('hex')
const artifact=Buffer.alloc(2*1024*1024+19,0x51)
artifact[0]=0x50;artifact[65536]=0x4b;artifact[artifact.length-1]=0x47
const options={roots:{data},grants:[{initiator:sid,sessions:[sid,second],workspaces:[],roots:['data']}],maxResultBytes:32768,maxSessionBytes:4194304,maxEvents:2000,maxFileBytes:16777216,maxAssociations:32,maxProjects:16,pageSize:2}
await symlink(new URL('../../node_modules',import.meta.url).pathname,join(root,'node_modules')).catch(e=>{if(e.code!=='EEXIST')throw e})
const ctx=new Context();ctx.baseUrl=pathToFileURL(root).href+'/'
const configPath=join(root,'cordis.yml')
const rows=[
 ['sessions','@deepseek-ai/dsh-session'],['prompt','@deepseek-ai/dsh-system-prompt'],['tools','@deepseek-ai/dsh-tools'],['native','@deepseek-ai/dsh-tool-executor-native'],
 ['storage','@deepseek-ai/dsh-storage'],['json','@deepseek-ai/dsh-storage-json',{root:state}],['domain','@deepseek-ai/dsh-storage-domain',{backend:'json'}],
 ['persistence','@deepseek-ai/dsh-session-persistence-jsonl',{root:join(root,'sessions'),...(compression==='none'?{compression}:{})}],['workspace','@deepseek-ai/dsh-workspace'],
 ['projections','@deepseek-ai/dsh-session-projection'],['typert','@deepseek-ai/dsh-typert-registry'],['fs','@deepseek-ai/dsh-fs-local',{cwd:data} ],['policy','@deepseek-ai/dsh-sandbox-policy',{workspaceRoot:data,mode:'read-only'}],
 ['files','@deepseek-ai/dsh-api-workspace-files'],
]
await writeFile(configPath,rows.map(([id,name,config])=>`- id: ${id}\n  name: '${name}'${config?'\n  config: '+JSON.stringify(config):''}`).join('\n')+'\n')
let fiber
try {
 await ctx.plugin(Loader);ctx.loader.builtins.include=Include
 await ctx.loader.create({name:'cordis:include',config:{path:pathToFileURL(configPath).href}});await ctx.loader.await()
 for (const entry of ctx.loader.entries()) if(entry.fiber) await entry.fiber.await()
 for(const key of ['sessions','tools','workspaceRegistry','sessionPersistence','workspaceFiles'])assert.ok(ctx.get(key),key)
 let one,two
 if(phase==='seed') {
  one=ctx.sessions.create(sid,{meta:{cwd:data}} );two=ctx.sessions.create(second,{meta:{cwd:data}} )
  for(const session of [one,two]) {await ctx.sessionPersistence.create(session.header)}
  await writeFile(join(data,'input.gpkg'),'existing dataset');await writeFile(join(data,'map.qgz'),artifact);await writeFile(join(data,'unverified.txt'),'no hash')
  for(const [session,name,tool,turn] of [[one,'source.call','vector.reproject',1],[two,'other.call','vector.reproject',1],[one,'forged.call','unknown',2]]) {
   session.append('turn/start',{turn});session.append('step/start',{turn,step:1})
   session.append('assistant/message',{turn,step:1,stream:[],message:createMessage({role:'assistant',source:{kind:'model',provider:'fixture',model:'fixture'},content:[{type:'tool-call',id:name,name:tool,arguments:'{}'}]})},{surfaceOp:'append'})
   session.append('tool/call',{turn,step:1,callId:name,name:tool,arguments:'{}'})
   const value={success:true,plugin:'gis-coordinate',pluginVersion:'0.2.2-rc.1',tool,sessionId:session.id,callId:name,input:{path:'input.gpkg',sha256:digest('existing dataset')},output:{path:'map.qgz',sha256:digest(artifact)},unverified:{path:'unverified.txt'},escape:{path:'../private'},link:{path:'alias/map.qgz'},versioned:{path:'map.qgz',sha256:digest(artifact),version:'old-version'}}
   session.append('tool/result',{turn,step:1,message:createToolResultMessage({callId:name,content:[{type:'text',text:JSON.stringify(value)}],isError:false})},{surfaceOp:'append'})
   session.append('step/end',{turn,step:1});session.append('turn/end',{turn,reason:{kind:'completed'}})
   await ctx.sessions.flush(session)
  }
 } else {
  const h=await ctx.sessionPersistence.open(sid,'read');try{one=ctx.sessions.create(sid,{meta:h.header,seed:(await h.read()).events})}finally{await h.close()}
 }
 const project=await ctx.workspaceRegistry.create(data,'GIS project')
 options.grants[0].workspaces=[project.id]
 options.grants[0].sessions.push('unknown')
 if(phase==='denied')options.grants[0].sessions=[sid]
 const mounted=ctx.loader.resolve(await ctx.loader.create({id:'project',name:new URL('../../lib/index.js',import.meta.url).href,config:options}));await ctx.loader.await();fiber=mounted.fiber;assert.ok(fiber);await fiber.await()
 const sourceBefore=await ctx.sessionPersistence.open(sid,'read');let originalEvents;try{originalEvents=(await sourceBefore.read()).events}finally{await sourceBefore.close()}
 const agent={id:one.id,session:one}
 const logBefore=await ctx.sessionPersistence.stat(sid)
 assert.ok(logBefore.location.path.endsWith(compression==='none'?'.jsonl':'.jsonl.zstd'))
 let ordinal=0
 async function call(name,args,signal=new AbortController().signal,caller=agent) {return (await ctx.tools.execute({calls:[{type:'tool-call',id:`test-${++ordinal}`,name,arguments:JSON.stringify(args)}],agent:caller,signal})).results[0].result}
 async function ok(name,args){const r=await call(name,args);assert.equal(r.isError,false,JSON.stringify(r));return r.value}
 async function denied(name,args,code){const r=await call(name,args);assert.equal(r.isError,true,JSON.stringify(r));if(code){assert.match(JSON.stringify(r),new RegExp(code));if(code.startsWith('GIS_'))assert.equal(r.error.info.code,code)}return r}
 const base={project:project.id}
 if(phase==='seed') {
  assert.equal((await ok('project.create',{root:'data',title:'Existing title stays'})).workspaceId,project.id)
  await ok('project.session',{...base,session:sid,action:'attach'});await ok('project.session',{...base,session:second,action:'attach'})
  assert.equal((await ok('project.update',{...base,description:'durable metadata',revision:0})).revision,1)
  const requests=[['dataset','/input',sid,'source.call'],['artifact','/output',second,'other.call'],['result','',second,'other.call'],['artifact','/unverified',sid,'source.call'],['artifact','/versioned',sid,'source.call']]
  for(const [i,[kind,pointer,session,callId]] of requests.entries()) {
   assert.equal((await ok('project.associate',{...base,session,call:callId,kind,pointer})).state,expectedOutputs.recover[i])
  }
  const continuation=await ok('project.associate',{...base,session:second,call:'other.call',kind:'artifact',pointer:'/output'})
  const authorize=(patch={})=>ctx.serial('gis/authorize-receipt-v1',{agent,signal:new AbortController().signal},
    {...base,sessionId:second,callId:'other.call',sourceRevision:continuation.sourceRevision,projectRevision:continuation.projectRevision,...patch})
  assert.equal((await authorize()).sha256,digest(artifact))
  for(const patch of [{projectRevision:0},{project:'unauthorized'},{sourceRevision:'wrong'},{callId:'forged'}])await assert.rejects(authorize(patch))
  await writeFile(join(data,'map.qgz'),'tampered')
  await assert.rejects(authorize())
  await writeFile(join(data,'map.qgz'),artifact)
  const readBytes=ctx.workspaceFiles.readBytes
  const cancelRead=new AbortController()
  let ranges=0
  ctx.workspaceFiles.readBytes=async function(scope,path,options,signal) {
   assert.ok(options.range.length<=65536)
   const reply=await readBytes.call(this,scope,path,options,signal)
   if (++ranges===2) cancelRead.abort()
   return reply
  }
  try { assert.equal((await call('project.query',base,cancelRead.signal)).isError,true);assert.equal(ranges,2) }
  finally {ctx.workspaceFiles.readBytes=readBytes}
  await denied('project.update',{...base,description:'你'.repeat(1024),revision:6},'INPUT')
  await denied('project.query',{...base,offset:-1},'INPUT')
  await denied('project.create',{root:'/etc',title:'no'},'UNAUTHORIZED')
  for(const [kind,pointer] of [['artifact','/output'],['result','']]) {
   await denied('project.associate',{...base,session:sid,call:'forged.call',kind,pointer},'INVALID_LINK')
  }
  await denied('project.associate',{...base,session:sid,call:'absent',kind:'result',pointer:''},'INVALID_LINK')
  await denied('project.associate',{...base,session:sid,call:'source.call',kind:'artifact',pointer:'/escape'},'UNAUTHORIZED')
  await symlink(data,join(data,'alias'))
  await denied('project.associate',{...base,session:sid,call:'source.call',kind:'artifact',pointer:'/link'},'UNAUTHORIZED')
  await denied('project.query',{project:'unknown'},'GIS_PROJECT_UNAUTHORIZED')
  await denied('project.session',{...base,session:'unknown',action:'attach'},'UNKNOWN_SESSION')
  await denied('project.associate',{...base,session:sid,call:'source.call',kind:'artifact',pointer:'/absent'},'INVALID_LINK')
  const pre=await call('project.update',{...base,description:'cancelled',revision:6},AbortSignal.abort());assert.equal(pre.isError,true)
  const race=await Promise.all([call('project.update',{...base,description:'winner A',revision:6}),call('project.update',{...base,description:'winner B',revision:6})]);assert.equal(race.filter(r=>!r.isError).length,1)
  const medium=join(state,'gis_project_session.json');await rename(medium,medium+'.saved');await mkdir(medium)
  try{await denied('project.update',{...base,description:'must not commit',revision:7},'UNAVAILABLE')}finally{await rm(medium,{recursive:true});await rename(medium+'.saved',medium)}
  const aborter=new AbortController();aborter.abort();assert.equal((await call('project.query',base,aborter.signal)).isError,true)
  const fake={id:sid,session:{id:sid,header:one.header}};assert.equal((await call('project.query',base,new AbortController().signal,fake)).isError,true)
  const snap=await ok('project.query',base);
  const emitted=await call('project.query',base);assert.ok(Buffer.byteLength(JSON.stringify(emitted))<=options.maxResultBytes);assert.equal(emitted.content[0].text,JSON.stringify(emitted.value));assert.equal(snap.scientificStatus,expectedOutputs.scientificStatus);assert.equal(snap.revision,7);assert.equal(snap.sessions.length,2)
  await writeFile(join(root,'expected.json'),JSON.stringify({project:project.id,revision:snap.revision,description:snap.description,events:one.snapshotEvents().filter(e=>e.type!=='session/end-seed').length}))
  if(process.env.PROJECT_EVIDENCE)await writeFile(join(process.env.PROJECT_EVIDENCE,'model-output.json'),JSON.stringify(snap,null,2)+'\n')
  await denied('project.session',{...base,session:second,action:'detach'},'LINKS_EXIST')
  await project.detachSession(SessionId(second))
  const detached=await ok('project.query',base)
  assert.equal(detached.associations.find(link=>link.sessionId===second).state,'detached')
  await denied('project.associate',{...base,session:second,call:'other.call',kind:'artifact',pointer:'/output'},'SESSION_DETACHED')
  await project.attachSession(SessionId(second))
  assert.equal((await ok('project.query',base)).associations.find(link=>link.sessionId===second).state,'available')
  await fiber.dispose();assert.equal(ctx.tools.schemas().filter(t=>t.name.startsWith('project.')).length,0)
  const mounted=ctx.loader.resolve(await ctx.loader.create({id:'project',name:new URL('../../lib/index.js',import.meta.url).href,config:options}));await ctx.loader.await();fiber=mounted.fiber;assert.ok(fiber);await fiber.await();assert.equal(ctx.tools.schemas().filter(t=>t.name.startsWith('project.')).length,5)
 } else if(phase==='limits') {
  if (compression==='default') {
   const source=(await ctx.sessionPersistence.stat(second)).location.path
   const original=await readFile(source)
   const frame=zstdCompressSync(Buffer.alloc(options.maxSessionBytes,0x61),{params:{[constants.ZSTD_c_checksumFlag]:1}})
   const request={...base,session:second,action:'attach'}
   try {
    assert.ok(original.length+frame.length<options.maxSessionBytes)
    await appendFile(source,frame)
    await denied('project.session',request,'GIS_PROJECT_SESSION_LIMIT')
    await writeFile(source,Buffer.concat([original,frame.subarray(0,-1)]))
    await denied('project.session',request,'GIS_PROJECT_CORRUPT_SESSION')
    const corrupt=zstdCompressSync(Buffer.from('{}\n'),{params:{[constants.ZSTD_c_checksumFlag]:1}})
    corrupt[corrupt.length-1]^=1
    await writeFile(source,Buffer.concat([original,corrupt]))
    await denied('project.session',request,'GIS_PROJECT_CORRUPT_SESSION')
   } finally {await writeFile(source,original)}
  }
  await fiber.dispose()
  for(const [field,value,tool,args,code] of [
   ['maxSessionBytes',1,'project.query',base,'SESSION_LIMIT'],
   ['maxEvents',1,'project.query',base,'SESSION_LIMIT'],
   ['maxResultBytes',1024,'project.query',base,'RESULT_LIMIT'],
   ['maxFileBytes',1,'project.query',base,null],
   ['maxAssociations',1,'project.query',base,'ASSOCIATION_LIMIT'],
  ]) {
   const next={...options,[field]:value};fiber=ctx.plugin(Plugin.Plugin,next);await fiber
   if(code)await denied(tool,args,code);else assert.equal((await ok(tool,args)).associations[0].state,'unknown')
   await fiber.dispose()
  }
 } else if(phase==='corrupt') {
  // Corrupt storage is tested after unloading, so no live owner sees an out-of-band write.
  await fiber.dispose()
  await writeFile(join(state,'gis_project_session.json'),'not json')
  const bad=ctx.plugin(Plugin,options)
  await assert.rejects(()=>bad.await());await bad.dispose()
 } else {
  const expected=JSON.parse(await readFile(join(root,'expected.json'),'utf8'))
  assert.equal(project.id,expected.project)
  let associations=[]
  for(let offset=0;;){const result=await ok('project.query',{...base,offset});assert.equal(result.revision,expected.revision);assert.equal(result.description,expected.description);associations.push(...result.associations);if(result.nextOffset===null)break;offset=result.nextOffset}
  assert.equal(associations.length,5)
  if(phase==='recover') {
   assert.deepEqual(associations.map(a=>a.state),expectedOutputs.recover)
   await rm(join(data,'map.qgz'));await writeFile(join(data,'input.gpkg'),'replacement dataset')
  } else if(phase==='changed') {
   assert.deepEqual(associations.map(a=>a.state),expectedOutputs.changed)
   await project.detachSession(second)
  } else if(phase==='detached') {
   assert.equal(associations[1].state,'detached');assert.equal(associations[2].state,'detached')
   await ok('project.session',{...base,session:second,action:'attach'})
   assert.equal((await ok('project.query',base)).associations[1].state,'missing')
  } else {assert.equal(associations[1].state,'unauthorized');assert.deepEqual(Object.keys(associations[1]),['state'])}
  assert.equal(one.snapshotEvents().filter(e=>e.type!=='session/end-seed').length,expected.events,'no history duplication or replay')
 }
 assert.equal((await ctx.sessionPersistence.stat(sid)).revision,logBefore.revision,'source revision unchanged')
 const finalReader=await ctx.sessionPersistence.open(sid,'read');try{assert.deepEqual((await finalReader.read()).events,originalEvents,'native persisted history unchanged')}finally{await finalReader.close()}
} finally {if(fiber)await fiber.dispose();await ctx.fiber.dispose()}
