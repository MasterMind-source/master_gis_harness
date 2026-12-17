import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool, projectToolSchema } from '@deepseek-ai/dsh-tools'
import { planningToolSchemaSha256 } from '@deepseek-ai/dsh-gis-agent-planning'

const packageName = '@deepseek-ai/dsh-gis-agent-planning'
const report = {status:'FAIL',entry:import.meta.resolve(packageName),checks:[]}
const write = (file,value) => writeFileSync(file,JSON.stringify(value,null,2)+'\n')
const digest = value => createHash('sha256').update(value).digest('hex')
const selection = {provider:'unused-keyless',model:'unused-keyless'}
let candidateCalls = 0
let gateReads = 0
const string = {type:'string',required:true}
function syntheticTool(name, parameters, description = 'Readiness fixture') {
  return defineTool({
    name, parameters, description,
    output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},
    async execute() {candidateCalls++;return 'unexpected-execution'},
  })
}
const ndvi=syntheticTool('fixture.ndvi',{input_ref:string, scale:{type:'number',required:true}})
const difference=syntheticTool('fixture.difference',{left_ref:string,right_ref:string,mode:{type:'string',required:true,enum:['fixed']}})
const reportTool=syntheticTool('fixture.report',{input_ref:string})
const dormant=syntheticTool('fixture.dormant',{input_ref:string, scale:{type:'number',required:true}})
const declare = definition => ({name:definition.name,schemaSha256:planningToolSchemaSha256(projectToolSchema(definition,true))})
const artifact = (parameter,artifactId,kind='multiband-raster') => ({
  parameter,kind,from:{type:'artifact',artifactId}})
const prior = (parameter,stepId,outputId,kind='index-raster') => ({
  parameter,kind,from:{type:'step-output',stepId,outputId}})
const completion={receiptSchema:'fixture/result@1.0',qc:['alignment','source-hash']}
const original = {
  schemaVersion:1, planId:'two-epoch-check', goal:'Prepare two raster branches and compare outputs',
  artifacts:[{id:'earlier',kind:'multiband-raster',sha256:digest('earlier')},
    {id:'later',kind:'multiband-raster',sha256:digest('later')}],
  steps:[
    {id:'report',tool:declare(reportTool),bindings:[prior('input_ref','difference','change')],
      outputs:[{id:'map',kind:'report'}],completion},
    {id:'later-index',tool:declare(ndvi),bindings:[artifact('input_ref','later')],
      literals:[{parameter:'scale',value:1,unit:'unitless'}],outputs:[{id:'index',kind:'index-raster'}],completion},
    {id:'difference',tool:declare(difference),bindings:[
      prior('right_ref','later-index','index'),prior('left_ref','earlier-index','index')],
      literals:[{parameter:'mode',value:'fixed'}],outputs:[{id:'change',kind:'index-raster'}],completion},
    {id:'earlier-index',tool:declare(ndvi),bindings:[artifact('input_ref','earlier')],
      literals:[{parameter:'scale',value:1,unit:'unitless'}],outputs:[{id:'index',kind:'index-raster'}],completion},
  ],
}
const find = (input,id)=>input.steps.find(item=>item.id===id)
const change = apply=>{const input=structuredClone(original);apply(input);return input}

test('packed Host planning validates native admissions and follows only affected graph branches',async t=>{
  let ctx
  const steps=[],agents=[],removals=[]
  t.after(async ()=>{
    for (const step of steps) step.dispose()
    for (const agent of agents.reverse()) await agent.dispose()
    for (const remove of removals.reverse()) remove()
    await ctx?.fiber.dispose()
    write(process.env.GIS_PLANNING_REPORT,report)
  })
  assert.deepEqual(Object.keys(networkInterfaces()),['lo'])
  const rows=['session-projection','session','system-prompt','tools','tool-executor-native','llm','agent','agent-loop']
    .map(id=>({id,name:'@deepseek-ai/dsh-'+id,required:true}))
  const profile=resolve('cordis.test.yml')
  write(profile,[...rows,{id:'gis-agent-planning',name:packageName,required:true}])
  ctx=await boot('gis-planning-native',profile,undefined,undefined,pathToFileURL(process.cwd()+'/').href)
  const gis=[...ctx.loader.entries()].filter(entry=>entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry=>entry.options.name),[packageName])
  assert.deepEqual(ctx.tools.schemas(),[])
  const service=ctx.gisAgentPlanning
  for (const item of [ndvi,difference,reportTool]) removals.push(ctx.tools.register(item))
  removals.push(ctx.tools.register(dormant,{when:()=>{gateReads++;return false}}))
  const probe=defineTool({name:'fixture_plan_probe',description:'Native test consumer of the planning service',
    parameters:{},output:{schema:{type:'object',additionalProperties:true},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
    async execute(_args,exec){return service.prepare(exec.agent,exec.toolSet,original,exec.signal)}})
  removals.push(ctx.tools.register(probe))
  const a=await ctx.agents.create({sessionId:SessionId('planning-a'),agentOptions:selection})
  agents.push(a)
  const shadow=syntheticTool(ndvi.name,{input_ref:string,scale:{type:'number',required:true}},'Scoped changed declaration')
  const b=await ctx.agents.create({sessionId:SessionId('planning-b'),agentOptions:selection,
    setup(agentCtx){agentCtx.tools.register(shadow);agentCtx.tools.restrict({deny:[reportTool.name]})}})
  agents.push(b)
  const signal=new AbortController().signal
  const prepareStep=async owner=>{
    const resolved=await ctx.tools.resolve({agent:owner,modelSelection:selection,signal})
    steps.push(resolved)
    return resolved
  }
  const aStep=await prepareStep(a.agent)
  const bStep=await prepareStep(b.agent)
  const readsAtAdmission=gateReads
  const prepare=(input=original,scope=a.agent,evidence=aStep)=>service.prepare(scope,evidence,input,signal)
  const first=prepare()
  assert.equal(first.status,'READY_FOR_AGENT')
  assert.deepEqual(first.order,['earlier-index','later-index','difference','report'])
  assert.deepEqual(first.steps[2].dependsOn,['earlier-index','later-index'])
  assert(first.steps.every(item=>item.blockers.length===0))
  const reordered=change(p=>{p.steps.reverse();p.artifacts.reverse();find(p,'difference').bindings.reverse()})
  assert.deepEqual(prepare(reordered),first)
  const {results}=await ctx.tools.execute({agent:a.agent,toolSet:aStep,signal,calls:[
    {type:'tool-call',id:'plan-probe',name:probe.name,arguments:'{}'},
  ]})
  assert.equal(results[0].result.isError,false,JSON.stringify(results[0].result))
  assert.deepEqual(results[0].result.value,first)
  report.checks.push('Single packed GIS Host service, native executor, stable topological and revision hashes')

  const absent=service.prepare(a.agent,undefined,original,signal)
  assert.equal(absent.status,'BLOCKED')
  assert(absent.steps.every(item=>item.blockers.some(blocker=>blocker.code==='NATIVE_ADMISSION_REQUIRED')))
  assert.equal(prepare(original,b.agent,aStep).status,'BLOCKED')
  const scoped=prepare(original,b.agent,bStep)
  assert.equal(scoped.status,'BLOCKED')
  assert.deepEqual(scoped.steps[0].blockers,[{code:'SCHEMA_CHANGED'}])
  assert(scoped.steps.at(-1).blockers.some(item=>item.code==='TOOL_NOT_ADMITTED'))
  assert.throws(()=>prepare(original,{...a.agent},aStep),/SCOPE_REQUIRED/)
  const denied=prepare(change(p=>{find(p,'later-index').tool=declare(dormant)}))
  assert.deepEqual(denied.steps[1].blockers,[{code:'TOOL_NOT_ADMITTED'}])
  assert(denied.steps[2].blockers.some(item=>item.upstreamStepId==='later-index'))
  const badEnum=prepare(change(p=>{find(p,'difference').literals[0].value='guess'}))
  assert.deepEqual(badEnum.steps[2].blockers,[{code:'PARAMETER_MISMATCH',parameter:'mode'}])
  const missing=prepare(change(p=>{find(p,'later-index').literals=[]}))
  assert.deepEqual(missing.steps[1].blockers,[{code:'MISSING_PARAMETER',parameter:'scale'}])
  assert.throws(()=>prepare(change(p=>{delete find(p,'later-index').literals[0].unit})),/INVALID_PLAN/)
  assert.throws(()=>prepare(change(p=>{find(p,'earlier-index').dependsOn=['report']})),/DEPENDENCY_CYCLE/)
  assert.throws(()=>prepare(change(p=>{find(p,'difference').bindings[0].from.outputId='unknown'})),/UNKNOWN_REFERENCE/)
  assert.throws(()=>prepare(change(p=>{find(p,'difference').bindings[0].kind='vector'})),/TYPE_MISMATCH/)
  assert.throws(()=>prepare(change(p=>{p.steps.push(p.steps[0])})),/DUPLICATE_ID/)
  report.checks.push('Missing and foreign admission, conditional denial, Schema drift, literal, unit, graph and type checks')

  const revised=change(p=>{p.artifacts[1].sha256=digest('later-revision')})
  const impact=service.compare(a.agent,original,revised,first.revision,signal)
  assert.deepEqual(impact.changed,[{id:'later-index',reason:'INPUT_REVISION_CHANGED'}])
  assert.deepEqual(impact.invalidated,['later-index','difference','report'])
  assert.deepEqual(impact.structurallyPreserved,['earlier-index'])
  assert.equal(prepare(revised).revision,impact.revision)
  const same=service.compare(a.agent,original,reordered,first.revision,signal)
  assert.deepEqual(same.invalidated,[])
  assert.deepEqual(same.structurallyPreserved,first.order)
  assert.throws(()=>service.compare(a.agent,original,revised,'0'.repeat(64),signal),/STALE_REVISION/)
  assert.throws(()=>service.compare(b.agent,original,revised,first.revision,signal),/STALE_REVISION/)
  const changedGoal=change(p=>{p.goal='Review a different geographic question'})
  assert.deepEqual(service.compare(a.agent,original,changedGoal,first.revision,signal).invalidated,first.order)
  const changedShape=change(p=>{
    p.steps=p.steps.filter(item=>item.id!=='report')
    p.steps.push({...structuredClone(find(original,'report')),id:'review'})
  })
  const shape=service.compare(a.agent,original,changedShape,first.revision,signal)
  assert.deepEqual(shape.added,['review'])
  assert.deepEqual(shape.removed,['report'])
  assert.deepEqual(shape.invalidated,[])
  const observe = (step, outcome, id = 'observed') => service.observe(a.agent, original, first.revision, step,
    { id, name: find(original, step).tool.name }, { callId: id, result: outcome }, signal)
  const receipt = { artifact: { path: 'index.tif', sha256: digest('output') }, qc: { readback: true } }
  const completed = observe('earlier-index', { isError: false, value: receipt, content: [] })
  assert.equal(completed.status, 'completed')
  assert.deepEqual(completed.receipt, receipt)
  assert.notEqual(completed.receipt, receipt)
  const failure = observe('later-index', { isError: true, content: [],
    error: { message: 'Input revision changed', info: { name: 'GisHarnessError', code: 'INVALID_INPUT' } } })
  assert.deepEqual(service.replan(a.agent, original, revised, failure, signal), impact)
  assert.deepEqual(impact.structurallyPreserved, [completed.stepId])
  assert.throws(() => service.replan(a.agent, original, changedGoal, failure, signal), /NONLOCAL_REVISION/)
  const unknown = observe('later-index', { isError: true, content: [],
    error: { message: 'Worker exit unknown', info: { name: 'GisHarnessError', code: 'OUTCOME_UNKNOWN' } } })
  assert.equal(unknown.retryPolicy, 'no-auto-retry')
  assert.throws(() => service.replan(a.agent, original, revised, unknown, signal), /NO_AUTO_RETRY/)
  report.checks.push('Exact earlier revision, input hash and transitive effects, surviving branch and add/remove checks')
  const old={schemaVersion:1,session:a.agent.id,branch:'main',planId:original.planId,revision:first.revision,
    steps:original.steps.map(step=>({id:step.id,status:'PASS',toolVersion:'1',runtimeVersion:'1',
      schemaSha256:step.tool.schemaSha256,paramsSha256:digest('params'),qcSha256:digest('qc'),
      outputs:step.outputs.map(o=>({id:o.id,sha256:digest(o.id),readbackSha256:digest(o.id)}))}))}
  const proof={previous:old,branch:'main',revision:first.revision,
    evidenceRevision:service.evidenceRevision(a.agent,original,old,signal)}
  const review=(mutate,patch={})=>{
    const current=structuredClone(old)
    mutate(find(current,'earlier-index'),current)
    return service.compareEvidence(a.agent,original,original,{...proof,current,...patch},signal)
  }
  const downstream=['earlier-index','difference','report']
  assert.deepEqual(review(()=>{}).invalidated,[])
  for(const mutation of [r=>r.runtimeVersion='2',r=>r.toolVersion='2',r=>r.paramsSha256=digest('p2'),
    r=>r.qcSha256=digest('q2'),r=>r.schemaSha256=digest('s2'),r=>r.status='REVOKED',r=>r.status='UNKNOWN',
    r=>r.outputs=[],r=>r.outputs[0].readbackSha256=digest('corrupt')]){
    assert.deepEqual(review(mutation).invalidated,downstream)
  }
  assert.deepEqual(review(r=>r.outputs[0].readbackSha256=r.outputs[0].sha256=digest('fresh')).invalidated,downstream.slice(1))
  assert.throws(()=>review(()=>{},{evidenceRevision:digest('stale')}),/STALE_REVISION/)
  assert.throws(()=>review((_,c)=>c.branch='fork'),/STALE_REVISION/)
  const diamond=change(p=>{
    find(p,'later-index').dependsOn=['earlier-index']
    find(p,'report').dependsOn=['later-index']
  })
  const diamondProof=structuredClone(old)
  diamondProof.revision=prepare(diamond).revision
  const broken=structuredClone(diamondProof)
  find(broken,'earlier-index').status='FAILED'
  assert.deepEqual(service.compareEvidence(a.agent,diamond,diamond,{previous:diamondProof,current:broken,
    branch:'main',revision:diamondProof.revision,evidenceRevision:service.evidenceRevision(a.agent,diamond,diamondProof,signal)},signal).invalidated,first.order)
  report.checks.push('Diamond propagation, isolated branch, version and readback drift, missing output, revocation, stale pins')
  assert.equal(gateReads,readsAtAdmission)
  assert.equal(candidateCalls,0)
  aStep.dispose()
  assert.equal(prepare().status,'BLOCKED')
  const aborted=new AbortController()
  aborted.abort()
  assert.throws(()=>service.prepare(a.agent,bStep,original,aborted.signal),{name:'AbortError'})
  report.prepare=first
  report.impact=impact
  report.draft=original
  report.revised=revised
  report.candidateCalls=candidateCalls
  await gis[0].fiber.dispose()
  assert.equal(ctx.get('gisAgentPlanning'),undefined)
  assert.throws(()=>prepare(),/PLANNING_UNAVAILABLE/)
  report.checks.push('No candidate dispatch or activation evaluation, cancellation and unload verified')
  report.status='PASS'
})
