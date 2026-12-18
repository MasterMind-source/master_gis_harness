/** Validate a model brief and admit the audited template only to a disposable Session. */
import assert from 'node:assert/strict'
import {mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {pathToFileURL} from 'node:url'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import PluginManager from '@deepseek-ai/dsh-plugin-manager'
import {initProfile} from '@deepseek-ai/dsh-app-boot'
import {projectToolSchema} from '@deepseek-ai/dsh-tools'
import Planning,{planningToolSchemaSha256} from '@deepseek-ai/dsh-gis-agent-planning'
import Creation from '@deepseek-ai/dsh-gis-agent-plugin-creation'
import Activation from '@deepseek-ai/dsh-gis-plugin-activation'
import * as Policy from '@deepseek-ai/dsh-gis-workbench-policy'
import catalog from '../../packages/gis/plugin-catalog/src/catalog.generated.ts'
import {nativeHost} from '../gis-data-contracts/native-host.mjs'
import {scaffold,validate} from '../gis-authoring/scaffold.mjs'
import {sandbox} from '../gis-authoring/trial.mjs'
import {conversation,save,sha} from './g8-host.mjs'

const root = resolve(process.env.GIS_E2E_EVIDENCE)
const ws = join(root,'workspace')
mkdirSync(root,{mode:0o700})
mkdirSync(ws)
const store = (name,data)=>save(join(root,name+'.json'),data)
const id = 'user-station-box'
const name = 'user_station_box_points'
const canonicalId = 'gis-'+id
const points = [[-5,12],[16,10],[14,-2],[9,4]]
const signal = new AbortController().signal
const modelSelection = {provider:'deepseek',model:'deepseek-flash'}
const after = []
const ctx = await nativeHost({after:fn=>after.push(fn)},ws)

function approvedFiles(brief,trial) {
  assert.equal(trial.status,'PASS')
  assert.equal(trial.installed,false)
  assert.equal(trial.unitTests,'PASS')
  assert.equal(trial.readback.registrationsAfterDispose,0)
  assert.deepEqual(trial.uninstall,{runnerStopped:true,references:0,removed:true})
  assert.deepEqual(trial.readback.results[0].value,{count:3,bbox:[-2,1,4,7]})
  const files = Object.fromEntries(Object.keys(scaffold(brief)).sort().map(path=>
    [path,readFileSync(join(trial.directory,'source',path),'utf8')]))
  validate(brief,files)
  assert.equal(sha(JSON.stringify(Object.entries(files))),trial.sourceSha256)
  return files
}

function promoted(brief,trial,spec) {
  const files = approvedFiles(brief,trial)
  assert.throws(()=>validate(brief,{...files,'src/index.js':files['src/index.js']+' '}),/CONTRACT_MISMATCH/)
  return {
    name:spec.name,description:brief.requirement,parameters:spec.inputSchema,
    output:{schema:spec.outputSchema,render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
    async execute(args) {
      const temp = mkdtempSync(join(tmpdir(),'gis-promoted-'))
      try {
        const checked = approvedFiles(brief,trial)
        writeFileSync(join(temp,'candidate.mjs'),checked['src/index.js'])
        save(join(temp,'input.json'),args)
        writeFileSync(join(temp,'invoke.mjs'),`import {readFileSync} from 'node:fs'
import {summarize} from './candidate.mjs'
console.log(JSON.stringify(summarize(JSON.parse(readFileSync('/home/trial/input.json')).points)))`)
        return JSON.parse(sandbox(temp,['/home/trial/invoke.mjs']))
      } finally { rmSync(temp,{recursive:true,force:true}) }
    },
  }
}
async function run(send) {
  const home = join(root,'home')
  const dir = join(home,'profiles','private')
  mkdirSync(home)
  initProfile(dir,[])
  ctx.baseUrl = pathToFileURL(process.cwd()+'/').href
  ctx.provide('profileContext',{name:'private',home,dir,patchPath:join(dir,'cordis.patch.yml'),cwd:ws,startedBundles:[],overlays:[]})
  for (const plugin of [Loader,PluginManager,AgentRegistry,LlmRuntime,AgentLoop,Planning,Creation]) await ctx.plugin(plugin,{})
  await ctx.plugin(Activation,{schemaVersion:1,revision:'review',entries:[
    {id:canonicalId,binding:null,requires:[],optional:[],readiness:'not-required'}]})
  await ctx.plugin(Policy,{workspaceRoot:ws,authoring:true})
  const handle = await ctx.agents.create({sessionId:'authoring',meta:{cwd:ws},agentOptions:modelSelection})
  after.push(()=>handle.dispose())
  const {agent} = handle
  const step = async ()=>{
    const set = await ctx.tools.resolve({agent,modelSelection,signal})
    after.push(()=>set.dispose())
    return set
  }
  const active = await step()
  const trialTool = ctx.tools.definitions(agent,active).find(t=>t.name==='gis_author_trial')
  const declaration = projectToolSchema(trialTool,false)
  const messages = [{role:'user',content:'请为 WGS84 站点设计一个求点数和包围盒的 JS 插件。只调用一次 gis_author_trial，id 为 user-station-box，kind 为 js，requirement 请自行起草一句包含 WGS84 和 bbox 的英文需求。只传这三个字段，等待审核。'}]
  const draft = await send({messages,tools:[{name:trialTool.name,description:trialTool.description,input_schema:declaration.parameters}]})
  const block = draft.content.find(b=>b.type==='tool_use')
  assert.equal(block.name,trialTool.name)
  const brief = block.input
  assert.equal(brief.id,id)
  assert.equal(brief.kind,'js')
  assert.match(brief.requirement,/bbox/i)
  const files = scaffold(brief)
  const {input,output} = JSON.parse(files['schema.json'])
  const plan = {schemaVersion:1,planId:'station',goal:brief.requirement,steps:[
    {id:'trial',tool:{name:trialTool.name,schemaSha256:planningToolSchemaSha256(declaration)},bindings:[],
      literals:Object.entries(brief).map(([parameter,value])=>({parameter,value})),outputs:[{id:'review',kind:'audit'}],
      completion:{receiptSchema:'audit-report',qc:['source-integrity','result-readback']}}]}
  const planning = ctx.gisAgentPlanning
  const prepared = planning.prepare(agent,active,plan,signal)
  store('plan',{plan,prepared})
  assert.equal(prepared.status,'READY_FOR_AGENT')
  const request = {schemaVersion:1,requestId:'station',capability:'point-bbox',goal:plan.goal,candidate:{
    canonicalId,tool:{name,inputSchemaJson:JSON.stringify(input),outputSchemaJson:JSON.stringify(output)},
    data:{coordinates:'source-crs',unit:'degree',noData:'not-applicable',sourceLicense:'CC0-1.0',licenseEvidence:'sample'},
    resources:{maxInputBytes:65536,maxOutputBytes:4096,timeoutMs:20000},qc:['source-integrity','negative-case','result-readback']}}
  const sample = {points,license:'CC0-1.0',crs:'WGS84'}
  const search = {tools:ctx.tools.schemas(agent,active).map(t=>t.name),scope:'admitted tools',declaration}
  const review = {schemaVersion:1,sessionId:agent.id,capability:request.capability,coverage:'reviewed',searchEvidenceId:'scope',
    occupiedPluginIds:catalog.entries.map(e=>e.id),occupiedToolNames:catalog.entries.flatMap(e=>e.tools),
    evidence:[{id:'scope',kind:'scoped-search',sha256:sha(JSON.stringify(search))},{id:'sample',kind:'data-license',sha256:sha(JSON.stringify(sample))},
      {id:'trial',kind:'capability-review',sha256:sha(JSON.stringify(declaration))}],
    observations:[{name:trialTool.name,fit:'different',availability:'observed',evidenceId:'trial'}]}
  const propose = facts=>ctx.gisAgentPluginCreation.propose(agent,active,request,facts,signal)
  assert.equal(propose({...review,coverage:'incomplete'}).status,'BLOCKED')
  const proposal = propose(review)
  store('proposal',{request,review,search,sample,proposal})
  assert.equal(proposal.status,'REVIEW_REQUIRED')
  const call = {type:'tool-call',id:block.id,name:block.name,arguments:JSON.stringify(brief)}
  const execute = async (toolSet,action)=>(await ctx.tools.execute({agent,toolSet,signal,calls:[action]})).results[0]
  const settled = await execute(active,call)
  const observation = planning.observe(agent,plan,prepared.revision,'trial',call,settled,signal)
  store('trial',observation)
  assert.equal(observation.status,'completed')
  const trial = observation.receipt
  const definition = promoted(brief,trial,proposal.specification.tool)
  ctx.effect(()=>ctx.tools.register(definition))
  const gate = ctx.gisPluginActivation.gateSessionTool(agent,name)
  after.push(()=>gate.restore())
  assert.equal((await step()).view(agent).has(name),false)
  assert.equal(gate.confirm(AbortSignal.abort()),false)
  assert(gate.confirm(signal))
  const admitted = await step()
  assert(admitted.view(agent).has(name))
  messages.push({role:'assistant',content:draft.content},{role:'user',content:[{type:'tool_result',tool_use_id:block.id,
    content:JSON.stringify({status:trial.status,sha256:trial.sourceSha256})},{type:'text',text:'受控测试会话已激活。请仅调用 '+name+'，传 points 为 '+JSON.stringify(points)+'。'}]})
  const use = await send({messages,tools:[{name,description:definition.description,input_schema:input}]})
  const selected = use.content.find(b=>b.type==='tool_use')
  assert.equal(selected.name,name)
  assert.deepEqual(selected.input,{points})
  const task = {type:'tool-call',id:selected.id,name,arguments:JSON.stringify(selected.input)}
  const {result} = await execute(admitted,task)
  assert.equal(result.isError,false,JSON.stringify(result.content))
  const facts = {count:points.length,bbox:[-5,-2,16,12]}
  assert.deepEqual(result.value,facts)
  gate.revoke()
  assert((await execute(admitted,{...task,id:crypto.randomUUID()})).result.isError)
  assert.equal((await step()).view(agent).has(name),false)
  messages.push({role:'assistant',content:use.content},{role:'user',content:[{type:'tool_result',tool_use_id:selected.id,
    content:JSON.stringify(result.value)},{type:'text',text:'只输出最后一次调用的原样 JSON 结果。'}]})
  const final = await send({messages})
  const observed = JSON.parse(final.content[0].text)
  assert.deepEqual(observed,facts)
  store('facts',{facts,observed,zeroDeviation:true,requestId:final.requestId,sha256:trial.sourceSha256,
    scope:'Temporary Session. The generated module runs only inside bubblewrap.',installed:false,deniedBefore:true,activated:true,revoked:true,staleRejected:true})
}
try { await conversation(root,run) }
finally { for (const fn of after.reverse()) await fn() }
