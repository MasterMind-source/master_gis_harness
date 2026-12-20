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
import { creationToolSchemaSha256 } from '@deepseek-ai/dsh-gis-agent-plugin-creation'

const pkg='@deepseek-ai/dsh-gis-agent-plugin-creation'
const report={status:'FAIL',entry:import.meta.resolve(pkg),checks:[]}
const write=(file,data)=>writeFileSync(file,JSON.stringify(data,null,2)+'\n')
const digest=value=>createHash('sha256').update(value).digest('hex')
const selection={provider:'unused-keyless',model:'unused-keyless'}
let candidateCalls=0, activationReads=0
const fixture=(name,description)=>defineTool({
  name,description,parameters:{dataset_ref:{type:'string',required:true}},
  output:{schema:{type:'string'},render:(_args,value)=>[{type:'text',text:value}]},
  async execute(){candidateCalls++;return 'unexpected'},
})
const match=fixture('fixture.match','A reviewed and admitted matching capability')
const dormant=fixture('fixture.dormant','A conditionally disabled matching capability')
const spec={
  canonicalId:'gis-candidate-match-qc',
  tool:{name:'fixture.match_qc',inputSchemaJson:'{"type":"object","properties":{"receipt_ref":{"type":"string"}},"required":["receipt_ref"]}',
    outputSchemaJson:'{"type":"object","properties":{"status":{"type":"string","enum":["PASS","FAIL"]}},"required":["status"]}'},
  data:{coordinates:'image-pixels',unit:'pixel',noData:'not-applicable',sourceLicense:'BSD-2-Clause',licenseEvidence:'dataset-license'},
  resources:{maxInputBytes:1048576,maxOutputBytes:65536,timeoutMs:10000},
  qc:['source-integrity','negative-case','result-readback'],
  dependencies:[],
}
const request={schemaVersion:1,requestId:'review-request',capability:'match-report',goal:'Review match-database coverage',candidate:spec}
const proofs=[
  {id:'dataset-license',kind:'data-license',sha256:digest('copyright fixture')},
  {id:'scope-search',kind:'scoped-search',sha256:digest('scoped search fixture')},
  {id:'match-review',kind:'capability-review',sha256:digest('tool comparison fixture')},
]
const observation=(definition,fit='fits',availability='observed')=>({
  name:definition.name,fit,availability,schemaSha256:creationToolSchemaSha256(projectToolSchema(definition,true)),
  evidenceId:'match-review',
})
const findings=(agent,observations=[observation(match,'different')])=>({
  schemaVersion:1,sessionId:agent.id,capability:request.capability,coverage:'reviewed',
  searchEvidenceId:'scope-search',evidence:proofs,observations,
})
const edited=(value,change)=>{const copy=structuredClone(value);change(copy);return copy}

test('packed creation service prioritizes native reuse and gates reviewed GIS specifications',async t=>{
  let ctx
  const steps=[],agents=[],removals=[]
  t.after(async ()=>{
    for (const step of steps) step.dispose()
    for (const agent of agents.reverse()) await agent.dispose()
    for (const remove of removals.reverse()) remove()
    await ctx?.fiber.dispose()
    write(process.env.GIS_CREATION_REPORT,report)
  })
  assert.deepEqual(Object.keys(networkInterfaces()),['lo'])
  const rows=['session-projection','session','system-prompt','tools','tool-executor-native','llm','agent','agent-loop']
    .map(id=>({id,name:'@deepseek-ai/dsh-'+id,required:true}))
  const profile=resolve('cordis.test.yml')
  write(profile,[...rows,{id:'gis-agent-plugin-creation',name:pkg,required:true}])
  ctx=await boot('gis-creation-native',profile,undefined,undefined,pathToFileURL(process.cwd()+'/').href)
  const gis=[...ctx.loader.entries()].filter(entry=>entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry=>entry.options.name),[pkg])
  assert.deepEqual(ctx.tools.schemas(),[])
  const service=ctx.gisAgentPluginCreation
  removals.push(ctx.tools.register(match))
  removals.push(ctx.tools.register(dormant,{when:()=>{activationReads++;return false}}))
  const bridge=defineTool({
    name:'fixture_review_probe',description:'Read-only fixture for the native Host proposal service',parameters:{},
    output:{schema:{type:'object',additionalProperties:true},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
    async execute(_args,exec){return service.propose(exec.agent,exec.toolSet,request,findings(exec.agent),exec.signal)},
  })
  removals.push(ctx.tools.register(bridge))
  const a=await ctx.agents.create({sessionId:SessionId('creation-a'),agentOptions:selection})
  agents.push(a)
  const b=await ctx.agents.create({sessionId:SessionId('creation-b'),agentOptions:selection,
    setup(agentCtx){agentCtx.tools.restrict({deny:[match.name]})}})
  agents.push(b)
  const signal=new AbortController().signal
  const stepFor=async agent=>{
    const value=await ctx.tools.resolve({agent,modelSelection:selection,signal})
    steps.push(value)
    return value
  }
  const aStep=await stepFor(a.agent)
  const bStep=await stepFor(b.agent)
  const gates=activationReads
  const invoke=(basis=findings(a.agent),brief=request,agent=a.agent,step=aStep)=>service.propose(agent,step,brief,basis,signal)
  const blocked=(basis,brief, expected,agent=a.agent,step=aStep)=>{
    const result=invoke(basis,brief,agent,step)
    assert.equal(result.status,'BLOCKED')
    assert(result.blockers.includes(expected),JSON.stringify(result))
    assert(!Object.hasOwn(result,'specification'))
    return result
  }
  const reuse=invoke(findings(a.agent,[observation(match)]))
  assert.equal(reuse.status,'REUSE_RECOMMENDED')
  assert.deepEqual(reuse.candidates,[{name:match.name,schemaSha256:observation(match).schemaSha256,evidenceId:'match-review'}])
  assert(!Object.hasOwn(reuse,'specification'))
  const restricted=blocked(findings(b.agent,[observation(match)]),request,'EXISTING_CAPABILITY_UNAVAILABLE',b.agent,bStep)
  assert(!JSON.stringify(restricted).includes(match.name))
  blocked(findings(b.agent,[observation(match)]),request,'EXISTING_CAPABILITY_UNAVAILABLE',b.agent,aStep)
  blocked(findings(a.agent,[observation(dormant)]),request,'EXISTING_CAPABILITY_UNAVAILABLE')
  blocked(findings(a.agent,[{...observation(match),schemaSha256:'0'.repeat(64)}]),request,'EXISTING_CAPABILITY_UNAVAILABLE')
  assert.deepEqual(service.propose(a.agent,undefined,request,findings(a.agent),signal).blockers,['NATIVE_STEP_REQUIRED'])
  assert.throws(()=>invoke(findings(b.agent)),/REVIEW_SCOPE_MISMATCH/)
  assert.throws(()=>invoke(findings(a.agent),request,{...a.agent}),/SCOPE_REQUIRED/)
  report.checks.push('Native admission and exact fingerprints prioritize reuse, without revealing unavailable names')
  assert.notEqual(reuse.revision,invoke(findings(a.agent,[observation(match)]),
    edited(request,x=>{x.goal='Review a different outcome'})).revision)
  report.reuse=reuse
  report.restricted=restricted

  const proposal=invoke()
  assert.equal(proposal.status,'REVIEW_REQUIRED')
  assert.equal(proposal.specification.canonicalId,spec.canonicalId)
  assert.equal(proposal.specification.sourceAccess,'READ_ONLY')
  assert.equal(proposal.specification.outputPolicy,'NO_OVERWRITE')
  assert.equal(proposal.specification.receipt,'REQUIRED')
  assert.deepEqual(proposal.handoff,{owner:'MAIN',authorization:'REQUIRED',
    validation:['A_TECHNICAL_FEASIBILITY','B_ISOLATED_BUILD','C_PACKAGED_HOST']})
  assert.deepEqual(proposal,invoke(edited(findings(a.agent),x=>x.evidence.reverse())))
  const scaffold = (revision, basis = findings(a.agent)) =>
    service.scaffold(a.agent, aStep, request, basis, revision, signal)
  const candidate = scaffold(proposal.revision)
  assert.equal(JSON.parse(candidate.files['manifest.json']).reviewDigest, proposal.revision)
  assert.equal(candidate.receipt.receiptVersion, 'gis.receipt.v2')
  assert.throws(() => scaffold('0'.repeat(64)), /APPROVAL_MISMATCH/)
  assert.throws(() => scaffold(proposal.revision, findings(a.agent, [observation(match)])), /APPROVAL_MISMATCH/)
  report.proposal=proposal
  blocked(edited(findings(a.agent),x=>{x.coverage='incomplete'}),request,'SEARCH_INCOMPLETE')
  blocked(edited(findings(a.agent),x=>{x.searchEvidenceId='missing-ref'}),request,'REVIEW_EVIDENCE_REQUIRED')
  blocked(findings(a.agent,[observation(match,'unknown')]),request,'CAPABILITY_FIT_UNKNOWN')
  blocked(findings(a.agent),edited(request,x=>{delete x.candidate}),'SPECIFICATION_REQUIRED')
  blocked({...findings(a.agent),occupiedPluginIds:[spec.canonicalId]},request,'CANDIDATE_ID_COLLISION')
  blocked(findings(a.agent),edited(request,x=>{x.candidate.tool.name=match.name}),'TOOL_NAME_COLLISION')
  blocked(findings(a.agent),edited(request,x=>{x.candidate.tool.inputSchemaJson='{"$ref":"https://invalid.example/"}'}),'CONTRACT_SCHEMA_INVALID')
  blocked(findings(a.agent),edited(request,x=>{x.candidate.data.unit='metre'}),'DATA_POLICY_INCOMPLETE')
  blocked(findings(a.agent),edited(request,x=>{x.candidate.data.licenseEvidence='missing-ref'}),'LICENSE_EVIDENCE_REQUIRED')
  blocked(findings(a.agent),edited(request,x=>{x.candidate.data.sourceLicense='NOASSERTION'}),'LICENSE_EVIDENCE_REQUIRED')
  blocked(findings(a.agent),edited(request,x=>{x.candidate.qc=['source-integrity']}),'QUALITY_CHECKS_REQUIRED')
  blocked(findings(a.agent),edited(request,x=>{x.candidate.dependencies=[
    {kind:'native-host',identifier:'@deepseek-ai/dsh-gis-agent-planning',version:'0.1.0'},
  ]}),'GIS_PLUGIN_DEPENDENCY')
  assert.throws(()=>invoke(findings(a.agent),{...request,command:'install'}),/INVALID_BRIEF/)
  report.checks.push('Missing review, collisions, unsupported Schema, data policy, licence, QC and GIS dependencies block a spec')

  const {results}=await ctx.tools.execute({agent:a.agent,toolSet:aStep,signal,calls:[
    {type:'tool-call',name:bridge.name,id:'review-only',arguments:'{}'},
  ]})
  assert.equal(results[0].result.isError,false,JSON.stringify(results[0].result))
  assert.deepEqual(results[0].result.value,proposal)
  assert.equal(activationReads,gates)
  assert.equal(candidateCalls,0)
  const aborted=new AbortController()
  aborted.abort()
  assert.throws(()=>service.propose(a.agent,aStep,request,findings(a.agent),aborted.signal),{name:'AbortError'})
  await gis[0].fiber.dispose()
  assert.equal(ctx.get('gisAgentPluginCreation'),undefined)
  assert.throws(()=>invoke(),/CREATION_UNAVAILABLE/)
  report.checks.push('Only the standalone service and test consumer were used, with no dispatch, condition evaluation, or retained service after unload')
  report.candidateCalls=candidateCalls
  report.status='PASS'
})
