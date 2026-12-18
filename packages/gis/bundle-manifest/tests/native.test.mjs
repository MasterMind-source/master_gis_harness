import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { compileProfiles } from '../compile.mjs'

const pkg='@deepseek-ai/dsh-gis-bundle-manifest'
const report={status:'FAIL',entry:import.meta.resolve(pkg),checks:[]}
const write=(file,data)=>writeFileSync(file,JSON.stringify(data,null,2)+'\n')
const hash=value=>createHash('sha256').update(value).digest('hex')
const selection={provider:'unused-keyless',model:'unused-keyless'}
const document={
  schema_id:'gis-harness/bundle',schema_version:'1.0',id:'bundle-release-check',version:'0.1.0',
  name:'Project handover',includes_plugins:['qc'],optional_plugins:[],includes_skills:['qc'],
  includes_pipeline_templates:['handover'],optional_mcp_connectors:[],
  version_constraints:[{type:'plugin',id:'qc',version:'0.1.0+workbench'}],
  activation:{mode:'explicit',scope:'profile'},status:'REVIEWED_METADATA',
}
const input={
  schemaVersion:1,
  sources:['plugin','skill','pipeline','mcp'].map(type=>({
    type,revision:hash('test local source '+type),readAt:new Date().toISOString(),coverage:'complete',
  })),
  members:[
    {type:'plugin',id:'qc',version:'0.1.0+workbench',state:'available',requires:[{type:'pipeline',id:'handover'}],
      limitations:{engineering:'PASS',scientific:'UNVERIFIED',alignment:'UNVERIFIED'}},
    {type:'pipeline',id:'handover',state:'available',requires:[{type:'plugin',id:'storage',version:'1.0.0'}]},
    {type:'plugin',id:'storage',version:'1.0.0',state:'available'},
    {type:'skill',id:'qc',version:'0.1.0',state:'available'},
    {type:'mcp',id:'draft-link',state:'planned'},
  ],
}
const edit=(value,fn)=>{const copy=structuredClone(value);fn(copy);return copy}

test('packed bundle preflight in the native DSH host',async t=>{
  let ctx, agent, step, remove
  t.after(async ()=>{
    step?.dispose()
    await agent?.dispose()
    remove?.()
    await ctx?.fiber.dispose()
    write(process.env.GIS_BUNDLE_REPORT,report)
  })
  assert.deepEqual(Object.keys(networkInterfaces()),['lo'])
  const rows=['session-projection','session','system-prompt','tools','tool-executor-native','llm','agent','agent-loop']
    .map(id=>({id,name:'@deepseek-ai/dsh-'+id,required:true}))
  const profile=resolve('cordis.test.yml')
  write(profile,[...rows,{id:'gis-bundle-manifest',name:pkg,required:true}])
  ctx=await boot('gis-bundle-native',profile,undefined,undefined,pathToFileURL(process.cwd()+'/').href)
  const gis=[...ctx.loader.entries()].filter(entry=>entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry=>entry.options.name),[pkg])
  assert.deepEqual(ctx.tools.schemas(),[])
  assert.equal(ctx.get('pluginManager'),undefined)
  const service=ctx.gisBundleManifest
  const signal=new AbortController().signal
  const check=(manifest=document,snapshot=input)=>service.validateBundle(manifest,snapshot,signal)
  const options={...document,optional_mcp_connectors:['draft-link']}
  const oldInputs=JSON.stringify({document,input})
  report.results={}
  async function audit(label,expected,code,path,manifest=document,snapshot=input) {
    const result=await check(manifest,snapshot)
    assert.equal(result.status,expected,JSON.stringify(result.diagnostics))
    if (code) assert(result.diagnostics.some(row=>row.code===code&&row.path===path))
    else assert.deepEqual(result.diagnostics,[])
    report.results[label]={manifest,snapshot,result}
    return result
  }
  for (const [id, compiled] of Object.entries(compileProfiles())) {
    const checkedIn = JSON.parse(readFileSync(new URL(`../../../bundle/${id}/bundle.json`, import.meta.url)))
    assert.deepEqual(checkedIn, compiled.bundle)
    const { includes_plugins, optional_plugins, includes_skills } = checkedIn
    if (id !== 'gis-dev-authoring') {
      const rows = compiled.preset.plugins.filter(row => row.id === 'gis-project-session')
      assert.equal(rows.length, 1)
      assert.deepEqual(rows[0].config.grants, [])
      assert.ok(includes_plugins.includes('gis-project-session'))
    }
    const readAt = new Date().toISOString()
    const result = await check(checkedIn, {
      schemaVersion: 1,
      sources: ['plugin', 'skill'].map(type => ({ type, revision: hash(type), coverage: 'complete', readAt })),
      members: [
        ...[...includes_plugins, ...optional_plugins].map(id => ({ type: 'plugin', id, state: 'available' })),
        ...includes_skills.map(id => ({ type: 'skill', id, state: 'available' })),
      ],
    })
    assert.equal(result.status, 'ready', id)
  }
  const ready=await audit('ready','ready')
  assert.deepEqual(ready.members.map(row=>[row.entityType,row.entityId]),[['plugin','qc'],['skill','qc'],['pipeline','handover']])
  assert.deepEqual(ready.members[0].limitations,input.members[0].limitations)
  assert.equal(ready.sources.length,3)
  const partial=await audit('optional','partial','OPTIONAL_MEMBER_UNAVAILABLE','/optional_mcp_connectors/0',options)
  assert.equal(partial.diagnostics[0].severity,'warning')
  await audit('conflict','blocked','VERSION_CONFLICT','/includes_plugins/0',
    edit(document,d=>{d.version_constraints[0].version='0.1.0'}))
  await audit('cycle','blocked','DEPENDENCY_CYCLE','/includes_plugins/0',document,
    edit(input,s=>{s.members[2].requires=[{type:'plugin',id:'qc'}]}))
  await audit('dangling','blocked','DANGLING_REQUIRED_REFERENCE','/includes_plugins/0',document,
    edit(input,s=>{s.members.splice(2,1)}))
  await audit('stale','unknown','SOURCE_STALE','/includes_plugins/0',document,
    edit(input,s=>{s.sources[2].readAt='2020-01-01T00:00:00Z'}))
  await audit('partial-source','unknown','SOURCE_UNAVAILABLE','/includes_plugins/0',document,
    edit(input,s=>{s.sources[0].coverage='partial';s.members.splice(2,1)}))
  await audit('unresolved-version','unknown','VERSION_UNRESOLVED','/includes_plugins/0',document,
    edit(input,s=>{delete s.members[0].version}))
  const deny=await audit('denied','blocked','PERMISSION_DENIED','/includes_plugins/0',document,
    edit(input,s=>{s.sources[2].coverage='denied';s.members.splice(1,1)}))
  assert.equal(deny.sources.find(source=>source.type==='pipeline').revision,null)
  assert.equal(JSON.stringify({document,input}),oldInputs)
  report.checks.push('Direct and transitive resolution, exact versions, complete/partial/stale/denied coverage, and carried limitations')

  const rejected=[
    ['UNSUPPORTED_SCHEMA_VERSION',edit(document,d=>{d.schema_version='2.0'}),input],
    ['INVALID_MANIFEST',{...document,url:'file:///private/secret'},input],
    ['INVALID_MANIFEST',{...document,version:'v1.0.0'},input],
    ['INVALID_MANIFEST',{...document,version_constraints:[{type:'plugin',id:'qc',version:'^0.1.0'}]},input],
    ['DUPLICATE_MEMBER',{...document,optional_plugins:['qc']},input],
    ['DUPLICATE_CONSTRAINT',{...document,version_constraints:[...document.version_constraints,...document.version_constraints]},input],
    ['DANGLING_CONSTRAINT',{...document,version_constraints:[{type:'plugin',id:'unknown',version:'1.2.3'}]},input],
    ['INVALID_INVENTORY',document,{...input,members:[...input.members,input.members[0]]}],
    ['INVALID_INVENTORY',document,{...input,sources:input.sources.slice(1)}],
    ['MEMBER_LIMIT',{...document,includes_plugins:Array.from({length:1000},(_x,i)=>'g-'+i)},input],
  ]
  const longId=i=>'b'.repeat(88)+'-'+i
  const oversized=Array.from({length:1000},(_x,i)=>longId(i))
  rejected.push(['SIZE_LIMIT',{...document,includes_plugins:oversized,includes_skills:[],includes_pipeline_templates:[],
    version_constraints:oversized.map(id=>({type:'plugin',id,version:'0.1.0+'+'x'.repeat(110)}))},input])
  for (const [code,item,basis] of rejected) {
    await assert.rejects(check(item,basis),error=>error.code===code&&!error.message.includes('/private/secret'))
  }
  report.rejections=rejected.map(([code])=>code)
  report.checks.push('Closed schema, reference types, duplicates, version syntax and input ceilings')

  const bridge=defineTool({
    name:'fixture_bundle_probe',description:'Read-only native invocation of the packed preflight service',parameters:{},
    output:{schema:{type:'object',additionalProperties:true},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
    async execute(_args,exec){return service.validateBundle(options,input,exec.signal)},
  })
  remove=ctx.tools.register(bridge)
  agent=await ctx.agents.create({sessionId:SessionId('bundle-native-a'),agentOptions:selection})
  step=await ctx.tools.resolve({agent:agent.agent,modelSelection:selection,signal})
  const {results}=await ctx.tools.execute({agent:agent.agent,toolSet:step,signal,calls:[
    {type:'tool-call',name:bridge.name,id:'bundle-preflight',arguments:'{}'},
  ]})
  assert.equal(results[0].result.isError,false,JSON.stringify(results[0].result))
  assert.equal(results[0].result.value.status,'partial')
  assert.deepEqual(results[0].result.value.diagnostics,partial.diagnostics)
  report.nativeToolResult=results[0].result.value
  const alreadyAborted=new AbortController()
  alreadyAborted.abort()
  await assert.rejects(service.validateBundle(document,input,alreadyAborted.signal),{name:'AbortError'})
  const inFlight=new AbortController()
  const stopped=service.validateBundle(document,input,inFlight.signal)
  inFlight.abort()
  await assert.rejects(stopped,{name:'AbortError'})
  await gis[0].fiber.dispose()
  assert.equal(ctx.get('gisBundleManifest'),undefined)
  await assert.rejects(check(),error=>error.code==='SERVICE_UNAVAILABLE')
  report.checks.push('Native Tool execution, cancellation during preflight, and removal of the service at unload')
  report.status='PASS'
})
