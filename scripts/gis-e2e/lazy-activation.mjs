/**
 * Live routing benchmark on the built gis-core profile with an isolated Messages proxy.
 * Run lazy-activation.test.mjs for keyless coverage of the compiled profiles and Agent lifecycle.
 */
import assert from 'node:assert/strict'
import {execFileSync,fork} from 'node:child_process'
import {hash,randomUUID} from 'node:crypto'
import {once} from 'node:events'
import {mkdir,mkdtemp,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {runProfile} from '../../apps/cli/lib/profile-boot.js'
import {loadLayeredEnv} from '../../packages/boot/app-boot/lib/index.js'
import {SessionId} from '../../packages/core/session/lib/index.js'
import {LlmAdapter,createUserMessage} from '../../packages/llm/llm/lib/index.js'
import {serialize} from '../../packages/llm/llm-deepseek/lib/types/serialize.js'
import {ToolNames} from '../../packages/llm/llm-deepseek/lib/types/tool-names.js'
import inputs from './g4-inputs.json' with {type:'json'}
import cases from './g4.json' with {type:'json'}

const control='gis_set_active_tools'
const catalog=cases.map(row=>row.tools[0].name).sort()
const model=process.argv[2]
const root=resolve(process.env.GIS_E2E_EVIDENCE)
const save=(file,value)=>writeFile(join(root,file+'.json'),JSON.stringify(value,null,2)+'\n',{mode:0o600})
const negative=[
  '写一封会议改期邮件。',
  '算一下两组坐标间的距离。',
  '解释城市规划里容积率的定义。',
  '预报明天的海浪高度和风速。',
  '只解释冰川消融的概念，不做数据处理。',
  '帮我查询实时火警电话号码。',
  '用 DEM 做水文汇流模拟，不统计卫星洪灾产品。',
  '识别照片里的植物物种。',
]
const boundaries=[
  ['forestry','森林有 NDVI 图层，但本次只统计 NEON 冠层高度超过十米的像元。'],
  ['vegetation','无需树高统计，只按 NDVI 阈值标记植被候选像元。'],
  ['coastal-ocean','水色观测前仅需核对两次卫星过境的验潮站水位差。'],
  ['inland-water','无需潮位，只从湖泊两个波段的反射率估算叶绿素浓度。'],
  ['geohazard','只筛选暴雨触发的历史滑坡目录记录，不分析洪水范围。'],
  ['urban','已有土地覆盖图，只要 GHSL 建成地表面积，不重分类。'],
]
const requests=[]
const trials=[]
let host,exit,ctx,adapter
async function receive() {
  const [message]=await Promise.race([once(host,'message'),exit])
  assert(message?.data,'Messages proxy unavailable')
  return message.data
}
async function ask(body,mode,turn) {
  const pending=receive()
  host.send({body})
  const reply=await pending
  const request={mode,turn,requestId:reply.requestId,messageId:reply.id,usage:reply.usage,
    systemHash:hash('sha256',body.system),schemaHash:hash('sha256',JSON.stringify(body.tools)),response:reply.content}
  requests.push(request)
  await save('requests',requests)
  return request
}
const policy=`Select thematic tools without running the analysis. After a tool result reply only OK.
For a new request, match only the requested operation to the descriptions. Ignore negated tasks and background context.
If there is no matching capability, reply with the single word NONE. Do not call a tool.
For a supported operation call gis_set_active_tools once with exactly one canonical name.
Only a direct command to revoke permissions may clear a previous selection. Never clear an empty selection.`
class LiveRouting extends LlmAdapter {
  async resolveModel(provider,id) {
    return {provider,id,name:id,context:{contextWindow:1048576},toolUpdate:'addition-only'}
  }
  async *stream(options) {
    assert.equal(options.purpose,undefined)
    const tools=options.tools.filter(t=>t.name===control || catalog.includes(t.name))
    const mounted=tools.filter(t=>t.deferLoading).map(t=>t.name)
    const bridge=options.messages.find(m=>m.source?.kind==='gis-agent-context' && !m.source.superseded)
    const deferred=JSON.parse(bridge.content[0].text.split('\n')[1]).deferred
    assert.deepEqual(deferred,mounted)
    const history=options.messages.filter(m=>m.role==='assistant'||m.role==='tool'||
      (m.role==='user' && m.source.kind==='user')||m.role==='developer').map(m=>m.role==='developer'
        ? {...m,content:m.content.filter(b=>b.type==='tool-addition'||b.type==='tool-removal')} : m)
    const additions=history.flatMap(m=>m.content.filter(b=>b.type==='tool-addition').map(b=>b.toolName))
    const round=this.round
    const turn=round.id
    const connection={models:[{id:model}],defaults:{thinking:'disabled'},maxTokens:8192}
    const directory=this.reference.map(t=>[t.name,t.description])
    const params={model,tools,temperature:0,system:policy+'\nDeferred catalog: '+JSON.stringify(directory)}
    const names=new ToolNames(tools,history)
    const body=serialize(params,connection,history,new Map())
    if (!requests.length) await save('directory',{policy,directory})
    else assert.equal(hash('sha256',params.system),requests[0].systemHash)
    const previous=history.at(-1)
    const phase=previous.role==='tool'||previous.role==='developer' ? 'result' : 'selection'
    const result=await ask(body,'lazy',turn)
    const step={phase,additions,mounted,requestId:result.requestId}
    round.steps.push(step)
    if (round.compare) {
      const eager=serialize({...params,tools:[tools.find(t=>t.name===control),...this.reference]},
        connection,history.filter(m=>m.role!=='developer'),new Map())
      step.baselineId=(await ask(eager,'eager',turn)).requestId
    }
    const calls=result.response.filter(b=>b.type==='tool_use')
    assert(calls.length<=1 && (!calls.length || phase==='selection'),'Unexpected repeated selection')
    for (const [index,item] of result.response.entries()) {
      const block=item.type==='tool_use' ?
        {type:'tool-call',id:item.id,name:names.decode(item.name),arguments:JSON.stringify(item.input)} : item
      if (block.type==='tool-call') {
        assert.equal(block.name,control)
        step.selected=item.input.names
      } else assert.equal(block.type,'text')
      yield {type:'block-start',index,blockType:block.type}
      yield {type:'block-end',index,block}
    }
    yield {type:'finish',reason:{kind:calls.length?'tool-calls':'stop'}}
  }
}
function createAgent() {
  return ctx.agents.create({sessionId:SessionId(randomUUID()),meta:{cwd:process.env.GIS_WORKSPACE_ROOT},
    agentOptions:{provider:'gis-live',model},setup:scope=>ctx.agentPresets.mount(scope).then(()=>undefined)})
}
// Collect the eager comparison on a separate Agent and release it before the lazy trials.
async function referenceSchemas() {
  const handle=await createAgent()
  try {
    const {agent}=handle
    const signal=new AbortController().signal
    const step=await ctx.tools.resolve({agent,signal,modelSelection:{provider:'gis-live',model}})
    try {
      const {results}=await ctx.tools.execute({agent,signal,toolSet:step,calls:[{
        type:'tool-call',id:randomUUID(),name:control,arguments:JSON.stringify({names:catalog}),
      }]})
      assert.deepEqual(results[0].result.value,{status:'STAGED',active:catalog})
    } finally {step.dispose()}
    const schemas=ctx.tools.schemas(agent).filter(t=>catalog.includes(t.name)).sort((a,b)=>a.name.localeCompare(b.name,'en'))
    assert.deepEqual(schemas.map(t=>t.name),catalog)
    return schemas
  } finally {await handle.dispose()}
}
async function scenario(id,prompt,expected,kind) {
  const handle=await createAgent()
  const {agent}=handle
  const signal=new AbortController().signal
  const resolveSet=()=>ctx.tools.resolve({agent,signal,modelSelection:{provider:'gis-live',model}})
  const active=set=>catalog.filter(name=>!!ctx.tools.executable(name,agent,set))
  async function run(label,text,wanted) {
    const round={id:label,kind,prompt:text,expected:wanted,compare:kind==='cycle',sessionId:agent.session.id,steps:[]}
    adapter.round=round
    agent.followup(createUserMessage({content:[{type:'text',text}],source:{kind:'user'}}))
    await agent.whenIdle()
    const set=await resolveSet()
    round.active=active(set)
    set.dispose()
    const events=agent.session.snapshotEvents()
    round.events=events.filter(e=>['tool/call','tool/result','request/header','system/message'].includes(e.type))
      .map(e=>({seq:e.seq,type:e.type,reason:e.data.reason,startsSeries:e.data.startsSeries,
        name:e.data.name,callId:e.data.callId,isError:e.data.message?.isError}))
    trials.push(round)
    await save('trials',trials)
    assert(round.steps.length>0,'Missing response')
    console.log(label,round.active,round.steps.length)
    return round
  }
  try {
    const initial=await resolveSet()
    assert.deepEqual(active(initial),[])
    initial.dispose()
    await run(id,prompt,expected)
    if (kind==='cycle') {
      const old=await resolveSet()
      const name=expected[0]
      assert(ctx.tools.executable(name,agent,old))
      const revoked=await run('revoke','撤销全部专题工具授权，清空当前选择。',[])
      assert(revoked.events.some(event=>event.type==='request/header' && event.startsSeries && event.reason==='change'))
      assert.deepEqual(revoked.steps[0].additions,expected)
      async function denial(set) {
        const item=cases.find(r=>r.tools[0].name===name).tools[0]
        const call={type:'tool-call',name,id:randomUUID(),arguments:JSON.stringify(item.args)}
        const {results}=await ctx.tools.execute({agent,signal,toolSet:set,calls:[call]})
        const {isError,content}=results[0].result
        assert(isError)
        assert.match(content[0].text,/GIS thematic tool unavailable/)
        assert(!ctx.tools.executable(name,agent,set))
        assert.equal(await set.recheck(name,signal),false)
        return {name,callId:call.id,isError,content,exposure:set.exposure(name)}
      }
      revoked.stale=await denial(old)
      const fresh=await resolveSet()
      revoked.fresh=await denial(fresh)
      fresh.dispose()
      const restored=await run('reauthorize','重新授权同一专题。'+prompt,expected)
      restored.stale=await denial(old)
      old.dispose()
      const current=await resolveSet()
      restored.recheck=await current.recheck(name,signal)
      current.dispose()
      assert(restored.recheck)
      await save('trials',trials)
    }
  } finally {await handle.dispose()}
}
async function main() {
  assert(model)
  await mkdir(root,{mode:0o700})
  const lane=await mkdtemp(join(tmpdir(),'gis-lazy-'))
  try {
    process.env.DSH_HOME=join(lane,'home')
    process.env.GIS_WORKSPACE_ROOT=join(lane,'workspace')
    await mkdir(process.env.GIS_WORKSPACE_ROOT)
    const config=Object.fromEntries(Object.entries(inputs).map(([id,row])=>['gis-rs-app-'+id,
      {workspaceRoot:process.env.GIS_WORKSPACE_ROOT,...row.config}]))
    const grants=join(lane,'grants.json')
    await writeFile(grants,JSON.stringify(config))
    const patch=join(lane,'selection.yml')
    await writeFile(patch,execFileSync(process.execPath,['packages/gis/bundle-manifest/compile.mjs','--patch','gis-pack-remote-sensing'],
      {env:{...process.env,GIS_PACK_CONFIG:grants}}))
    const silent=join(lane,'silent.yml')
    await writeFile(silent,JSON.stringify([{id:'web-runtime',config:{openBrowser:false,printUrl:false,surfaceContext:true}}]))
    ;({ctx}=await runProfile({environment:loadLayeredEnv('dsh'),profile:'gis-core',patchFiles:[patch,silent],
      args:['--host','127.0.0.1','--port','0','--no-open']}))
    adapter=new LiveRouting()
    ctx.llm.registerAdapter(['gis-live'],adapter)
    adapter.reference=await referenceSchemas()
    const {PATH,HOME}=process.env
    host=fork(new URL('./live-host.mjs',import.meta.url),[root,'','activation',model],
      {env:{PATH,HOME},execArgv:[],stdio:['ignore','ignore','ignore','ipc']})
    exit=once(host,'exit')
    await save('auth',await receive())
    const name=id=>cases.find(r=>r.id===id).tools[0].name
    for (const row of cases) await scenario(row.id,row.prompt,[name(row.id)],'positive')
    for (const [i,text] of negative.entries()) await scenario('negative-'+i,text,[],'negative')
    for (const [id,text] of boundaries) await scenario('boundary-'+id,text,[name(id)],'boundary')
    await scenario('activate',cases[0].prompt,[name(cases[0].id)],'cycle')
    assert.equal(new Set(requests.filter(r=>r.mode==='eager').map(r=>r.schemaHash)).size,1)
    const emptyHashes=new Set()
    for (const trial of trials) {
      assert.deepEqual(trial.active,trial.expected)
      assert.deepEqual(trial.steps.at(-1).mounted,trial.expected)
      if (trial.id!=='revoke') {
        assert.deepEqual(trial.steps[0].mounted,[])
        emptyHashes.add(requests.find(r=>r.requestId===trial.steps[0].requestId).schemaHash)
      }
      assert.deepEqual(trial.steps.at(-1).additions,trial.expected)
      if (trial.kind==='negative') {
        assert.equal(trial.steps.length,1)
        assert.equal(trial.steps[0].selected,undefined)
      }
      else {
        assert.equal(trial.steps.length,2)
        assert.deepEqual(trial.steps[0].selected,trial.expected)
      }
    }
    assert.equal(emptyHashes.size,1)
  } finally {
    try {await ctx?.fiber.dispose()} finally {
      await rm(lane,{recursive:true,force:true})
      if (host?.connected) host.send({close:true})
      if (exit) assert.equal((await exit)[0],0)
    }
  }
}
if (import.meta.main) await main()
