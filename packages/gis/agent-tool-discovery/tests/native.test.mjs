import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool, projectToolSchema } from '@deepseek-ai/dsh-tools'
import { toolSchemaSha256 } from '@deepseek-ai/dsh-gis-agent-tool-discovery'

const pkg = '@deepseek-ai/dsh-gis-agent-tool-discovery'
const write = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n')
const report = {status:'FAIL',entry:import.meta.resolve(pkg),checks:[]}
let dispatched = 0
let gateReads = 0
function fixture(name, description='Fixture tool with a declared JPEG path') {
  return defineTool({
    name, description,
    parameters: {image_path:{type:'string',required:true}},
    output: {schema:{type:'string'},render:(_args,result)=>[{type:'text',text:result}]},
    async execute() { dispatched += 1; return 'fixture-result' },
  })
}
const match = fixture('gis.fixture.match')
const secondary = fixture('gis.fixture.match_extra')
const restricted = fixture('gis.fixture.restricted')
const dormant = fixture('gis.fixture.dormant')
const scoped = fixture('gis.fixture.agent_b')
const drift = fixture('gis.fixture.schema_drift','Changed schema description')
const unlabelled = fixture('gis.fixture.unlabelled')
const label = definition => ({
  name:definition.name,schemaSha256:toolSchemaSha256(projectToolSchema(definition,true)),
  domain:'photogrammetry',capability:'match-database',inputKind:'jpeg',outputKind:'sqlite',
})
const config = {labels:[...([match,secondary,restricted,dormant,scoped].map(label)),
  label(fixture('gis.fixture.schema_drift','Original deployed description'))]}
const alternative={...label(match),capability:'export',inputKind:'sqlite',outputKind:'geojson'}
config.labels.push(alternative,alternative)
const query = {domain:'photogrammetry',capability:'match-database',inputKind:'jpeg',outputKind:'sqlite',
  inputFields:['image_path']}
const names = result => result.candidates.map(row=>row.name)
const selection = {provider:'unused-keyless',model:'unused-keyless'}

test('discovery filters real native Agent scopes and step admission without executing candidates', async t => {
  let ctx
  const steps = []
  const agents = []
  const removals = []
  t.after(async () => {
    for (const step of steps) step.dispose()
    for (const agent of agents.reverse()) await agent.dispose()
    for (const remove of removals.reverse()) remove()
    await ctx?.fiber.dispose()
    write(process.env.GIS_DISCOVERY_REPORT,report)
  })
  assert.deepEqual(Object.keys(networkInterfaces()),['lo'])
  const services = ['session-projection','session','system-prompt','tools','tool-executor-native','llm','agent','agent-loop']
  const entries = services.map(id=>({id,name:'@deepseek-ai/dsh-'+id,required:true}))
  const profile = resolve('cordis.test.yml')
  write(profile,[...entries,{id:'gis-agent-tool-discovery',name:pkg,required:true,config}])
  ctx = await boot('gis-discovery-native',profile,undefined,undefined,pathToFileURL(process.cwd()+'/').href)
  const gis = [...ctx.loader.entries()].filter(entry=>entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry=>entry.options.name),[pkg])
  assert.deepEqual(ctx.tools.schemas(),[])
  report.checks.push('Only the packaged GIS discovery service mounted, with no production tools registered')
  for (const tool of [match,restricted,drift,unlabelled]) removals.push(ctx.tools.register(tool))
  const removeSecondary = ctx.tools.register(secondary)
  removals.push(removeSecondary)
  removals.push(ctx.tools.register(dormant,{when:()=>{gateReads+=1;return false}}))

  const hostDiscovery = ctx.gisAgentToolDiscovery
  const bridge = defineTool({
    name:'fixture_discover',description:'Expose discovery to a native test invocation',
    parameters:{},
    output:{schema:{type:'object',additionalProperties:true},render:(_args,result)=>[{type:'text',text:JSON.stringify(result)}]},
    async execute(_args,exec) {return hostDiscovery.discover(exec.agent,exec.toolSet,query,exec.signal)},
  })
  removals.push(ctx.tools.register(bridge))
  const a = await ctx.agents.create({sessionId:SessionId('discovery-a'),agentOptions:selection,
    setup(agentCtx) {agentCtx.tools.restrict({deny:[restricted.name]})}})
  agents.push(a)
  const b = await ctx.agents.create({sessionId:SessionId('discovery-b'),agentOptions:selection,
    setup(agentCtx) {
      agentCtx.tools.restrict({deny:[restricted.name,secondary.name]})
      agentCtx.tools.register(scoped)
      agentCtx.tools.register(fixture(match.name,'Scoped shadow with a different declaration'))
    }})
  agents.push(b)
  const cancel = new AbortController()
  const step = async agent => {
    const admitted = await ctx.tools.resolve({agent,modelSelection:selection,signal:cancel.signal})
    steps.push(admitted)
    return admitted
  }
  const aStep = await step(a.agent)
  const bStep = await step(b.agent)
  const gatesAtAdmission = gateReads
  const find = (agent,toolSet,args=query,signal=cancel.signal)=>hostDiscovery.discover(agent,toolSet,args,signal)

  const aVisible = find(a.agent,aStep)
  const bVisible = find(b.agent,bStep)
  assert.deepEqual(names(aVisible),[match.name,secondary.name])
  assert.deepEqual(names(bVisible),[scoped.name])
  for (const forbidden of [restricted.name,dormant.name,scoped.name,drift.name,unlabelled.name]) {
    assert(!JSON.stringify(aVisible).includes(forbidden))
  }
  assert(aVisible.candidates.every(candidate=>candidate.stepAdmission==='ADMITTED' && candidate.owner===null && candidate.executable==='UNKNOWN'))
  assert.deepEqual(names(find(b.agent,aStep)),[])
  assert.throws(()=>find(b.agent,bStep,{...query,expectedSnapshotRef:aVisible.snapshotRef}),/STALE_SNAPSHOT/)
  assert.throws(()=>find(a.agent,undefined),/STEP_REQUIRED/)
  assert.throws(()=>find({...a.agent},aStep),/SCOPE_REQUIRED/)
  assert.throws(()=>find(a.agent,aStep,{...query,limit:0}),/INVALID_QUERY/)
  const scopedGap=find(a.agent,aStep,{...query,inputFields:['missing_field']})
  assert.deepEqual(scopedGap,{schemaVersion:1,snapshotRef:aVisible.snapshotRef,status:'NO_ADMITTED_MATCH',candidates:[],truncated:false})
  const bounded=find(a.agent,aStep,{...query,text:'gis.fixture.match',limit:1,expectedSnapshotRef:aVisible.snapshotRef})
  assert.deepEqual(names(bounded),[match.name])
  assert.equal(bounded.truncated,true)
  const crossQuery=find(a.agent,aStep,{...query,limit:2,expectedSnapshotRef:bounded.snapshotRef})
  assert.deepEqual(crossQuery,aVisible)
  assert.equal(find(a.agent,aStep,{...query,outputKind:'geojson'}).status,'NO_ADMITTED_MATCH')
  report.checks.push('Restrictions, false conditions, unlabelled registrations, schema drift and scoped shadowing are excluded')
  report.checks.push('Foreign Agent or step, unavailable step, declared input fields, stable ordering and tiebreak limits checked')
  const {results} = await ctx.tools.execute({agent:a.agent,toolSet:aStep,signal:cancel.signal,calls:[
    {type:'tool-call',id:'fixture-call',name:bridge.name,arguments:'{}'},
  ]})
  assert.equal(results[0].result.isError,false,JSON.stringify(results[0].result))
  assert.deepEqual(results[0].result.value,aVisible)
  let routeRevision = 1
  ctx.provide('gisRoutePolicy', {
    revision: (sessionId, name) => name === match.name ? sessionId === a.agent.session.id ? routeRevision : null : undefined,
  })
  const routed = find(a.agent, aStep)
  assert.ok(names(routed).includes(match.name))
  routeRevision = 2
  assert.throws(() => hostDiscovery.reverify(a.agent, aStep, routed.candidates[0], cancel.signal), /STALE_SNAPSHOT/)
  routeRevision = null
  assert.ok(!names(find(a.agent, aStep)).includes(match.name))
  assert.throws(() => find(a.agent, aStep, {...query, expectedSnapshotRef: routed.snapshotRef}), /STALE_SNAPSHOT/)
  routeRevision = undefined
  const next = await step(a.agent)
  assert.throws(()=>find(a.agent,next,{...query,expectedSnapshotRef:aVisible.snapshotRef}),/STALE_SNAPSHOT/)
  assert.equal(gateReads,gatesAtAdmission+1)
  const all=find(a.agent,next,{})
  assert.equal(all.candidates[0].capabilities.length,2)
  assert.deepEqual(names(find(a.agent,next,{offset:1,limit:1})),[secondary.name])
  assert.deepEqual(names(find(a.agent,next,{inputKind:'jpeg',outputKind:'geojson'})),[])
  const recheck=(agent,set,row)=>hostDiscovery.reverify(agent,set,row,cancel.signal)
  assert.equal(recheck(a.agent,next,aVisible.candidates[0]).executable,'UNKNOWN')
  assert.throws(()=>recheck(b.agent,bStep,aVisible.candidates[0]),/STALE_SNAPSHOT/)
  ctx.tools.stage(a.agent,[match.name],[])
  const deferred=await step(a.agent)
  assert.throws(()=>recheck(a.agent,deferred,aVisible.candidates[0]),/STALE_SNAPSHOT/)
  ctx.tools.stage(a.agent,[match.name],[match.name])
  assert.equal(recheck(a.agent,await step(a.agent),aVisible.candidates[0]).executable,'UNKNOWN')
  removeSecondary()
  removals.push(ctx.tools.register(secondary))
  const awaited=await step(a.agent)
  assert.throws(()=>recheck(a.agent,awaited,aVisible.candidates[1]),/STALE_SNAPSHOT/)
  report.checks.push('Tuple filtering, pagination, cross-step activation, cross-Agent and same-instance reload rejection')
  assert.throws(()=>find(a.agent,aStep,{...query,expectedSnapshotRef:aVisible.snapshotRef}),/STALE_SNAPSHOT/)
  assert.deepEqual(names(find(a.agent,aStep)),[match.name])
  aStep.dispose()
  assert.deepEqual(names(find(a.agent,aStep)),[])
  cancel.abort()
  assert.throws(()=>find(b.agent,bStep),{name:'AbortError'})
  assert.equal(dispatched,0)
  report.checks.push('Original native ToolSet is forwarded by executor; removal, new step, disposal and cancellation cannot re-use stale results')
  assert.equal(readFileSync(profile).includes('gis-plugin-catalog'),false)
  report.a = aVisible
  report.b = bVisible
  report.noMatches = scopedGap
  report.candidateDispatchCount = dispatched
  await gis[0].fiber.dispose()
  assert.equal(ctx.get('gisAgentToolDiscovery'),undefined)
  assert.throws(()=>find(b.agent,bStep,query,new AbortController().signal),/DISCOVERY_UNAVAILABLE/)
  report.checks.push('Service removed on unload and retained reference rejects')
  report.status='PASS'
})
