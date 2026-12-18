/** Kill a queue consumer after one durable sample, then reopen the WAL under a fresh owner. */
import assert from 'node:assert/strict'
import {fork} from 'node:child_process'
import {once} from 'node:events'
import {mkdirSync,readFileSync,statSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import {setImmediate} from 'node:timers/promises'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime,{createAssistantMessage,createUserMessage,createToolResultMessage} from '@deepseek-ai/dsh-llm'
import SandboxedFileSystem from '@deepseek-ai/dsh-fs-sandbox'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import LocalJobs from '@deepseek-ai/dsh-jobs-local'
import * as Workspace from '@deepseek-ai/dsh-gis-data-workspace'
import * as Jobs from '@deepseek-ai/dsh-gis-job-management'
import {nativeHost} from '../gis-data-contracts/native-host.mjs'
import {BatchQueue} from '../../packages/schedule/schedule/src/batch-queue.ts'
import {freezeWorkflow} from '../../packages/schedule/schedule/src/frozen-workflow.ts'
import {conversation,repeatFacts,save,sha} from './g8-host.mjs'

const root = resolve(process.env.GIS_E2E_EVIDENCE)
const workspace = join(root,'samples')
const state = join(root,'state')
const read = file=>JSON.parse(readFileSync(join(root,file+'.json')))
const store = (file,value)=>save(join(root,file+'.json'),value)
const sessionId = 'batch-inspection'
const files = ['a.csv','b.csv','c.csv']
async function consume(resume) {
  const after = []
  const ctx = await nativeHost({after:fn=>after.push(fn)},workspace)
  try {
    for (const plugin of [AgentRegistry,LlmRuntime,AgentLoop,LocalJobs,Jobs.Plugin,Workspace]) await ctx.plugin(plugin,{})
    await ctx.plugin(SandboxedFileSystem,{cwd:workspace})
    if (!resume) await ctx.plugin(Persistence,{root:join(root,'sessions'),compression:'none'})
    const handle = await ctx.agents.create({sessionId,meta:{cwd:workspace},agentOptions:{provider:'offline',model:'offline'}})
    after.push(()=>handle.dispose())
    const {agent} = handle
    const view = ctx.get('gis.job_view')
    ctx.effect(()=>ctx.jobs.attachController('gis.job_view'))
    assert.deepEqual(view.list(sessionId).items,[])
    const calls = []
    const execute = async step=>{
      const call = {type:'tool-call',id:step.id ?? crypto.randomUUID(),name:step.tool,arguments:step.arguments}
      const {results:[{result}]} = await ctx.tools.execute({agent,signal:AbortSignal.timeout(5000),calls:[call]})
      assert.equal(result.isError,false,JSON.stringify(result.content))
      assert.equal(result.value.ref.bytes,statSync(join(workspace,result.value.ref.path)).size)
      return {call,result}
    }
    let batch
    const queue = new BatchQueue(state,async (owner,step)=>{
      assert.equal(owner,sessionId)
      const sample = JSON.parse(step.arguments).path
      const control = Promise.withResolvers()
      const id = ctx.jobs.start({owner,kind:'inspection',label:sample,run:()=>({
        cancel:()=>control.resolve({status:'killed'}),done:control.promise})})
      const running = view.list(owner,'running').items
      assert.equal(running[0].id,id)
      if (!resume && sample===files[1]) {
        const audit = queue.audit(batch)
        assert.equal(audit.succeeded,1)
        store('interrupted',{pid:process.pid,batch,audit,running,calls,firstHash:sha(readFileSync(audit.items[0].output))})
        process.send('interrupt')
        await once(process,'disconnect')
        throw new Error('Batch supervisor disconnected')
      }
      const {call,result} = await execute(step)
      control.resolve({status:'completed'})
      await setImmediate()
      const job = view.list(owner,'terminal').items.find(item=>item.id===id)
      assert.equal(job.status,'completed')
      calls.push({job,call})
      return {ok:true,value:result.value}
    })
    after.push(()=>queue.close())
    if (!resume) {
      const original = files[0]
      const prompt = 'Call workspace_reference once for a.csv to prepare a read-only batch. Return no commentary.'
      const draft = join(root,'draft')
      mkdirSync(draft)
      let reply
      await conversation(draft,async send=>{
        reply = await send({messages:[{role:'user',content:prompt}],tools:[{name:'workspace_reference',description:'Reference a workspace file',
          input_schema:{type:'object',properties:{path:{type:'string'}},required:['path'],additionalProperties:false}}]})
      })
      const [block] = reply.content
      assert.equal(block.name,'workspace_reference')
      assert.deepEqual(block.input,{path:original})
      const {call,result} = await execute({id:block.id,tool:'workspace.reference',arguments:JSON.stringify(block.input)})
      const turn = {turn:1,step:1}
      agent.session.append('turn/start',{turn:1})
      agent.session.append('step/start',turn)
      agent.session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:prompt}]}),{surfaceOp:'append'})
      const time = Date.now()
      agent.session.append('assistant/message',{...turn,requestId:reply.requestId,
        usage:{inputTokens:reply.usage.input_tokens,outputTokens:reply.usage.output_tokens,cacheReadTokens:reply.usage.cache_read_input_tokens,cacheWriteTokens:reply.usage.cache_creation_input_tokens},
        stream:[{type:'tool-call-chunks',time0:time,index:0,id:call.id,name:call.name,dt:[],args:[call.arguments]},
          {type:'chunk',time,chunk:{type:'finish',reason:{kind:'tool-calls'}}}],
        message:createAssistantMessage({source:{provider:'deepseek',model:reply.model},content:[call]})},{surfaceOp:'append'})
      agent.session.append('tool/call',{...turn,callId:call.id,name:call.name,arguments:call.arguments})
      agent.session.append('tool/result',{...turn,message:createToolResultMessage({callId:call.id,content:result.content,isError:false})},{surfaceOp:'append'})
      agent.session.append('step/end',turn)
      agent.session.append('turn/end',{turn:1,reason:{kind:'completed'}})
      await ctx.sessions.flush(agent.session)
      const reader = await ctx.sessionPersistence.open(sessionId,'read',{signal:AbortSignal.timeout(5000)})
      const {events} = await reader.read(0,100,{signal:AbortSignal.timeout(5000)})
      await reader.close()
      store('events',events)
      const workflow = freezeWorkflow({events,meta:{id:sessionId}},{verified:true,original,eventCount:events.length})
      batch = queue.enqueue(workflow,workspace,files)
    } else {
      const interrupted = read('interrupted')
      batch = interrupted.batch
      assert.deepEqual(queue.audit(batch),interrupted.audit)
      assert.throws(()=>view.cancel(sessionId,interrupted.running[0].id))
    }
    await queue.drain()
    const audit = queue.audit(batch)
    assert.equal(audit.succeeded,files.length)
    const stop = Promise.withResolvers()
    const id = ctx.jobs.start({owner:sessionId,kind:'inspection',label:'cancel-control',run:()=>({
      cancel:()=>stop.resolve({status:'killed'}),done:stop.promise})})
    const cancel = view.cancel(sessionId,id)
    assert.equal(cancel.outcome,'requested')
    await setImmediate()
    const confirmed = view.list(sessionId,'terminal').items.find(item=>item.id===id)
    assert.equal(confirmed.status,'killed')
    store('recovered',{pid:process.pid,batch,audit,calls,cancel,confirmed})
  } finally { for (const fn of after.reverse()) await fn() }
}
async function certify() {
  mkdirSync(root,{mode:0o700})
  mkdirSync(workspace)
  files.forEach((file,i)=>writeFileSync(join(workspace,file),'x,y\n'+'1,2\n'.repeat(i+1)))
  const worker = fork(import.meta.filename,['consume'])
  const exit = once(worker,'exit')
  assert.equal((await Promise.race([once(worker,'message'),exit]))[0],'interrupt')
  worker.kill('SIGKILL')
  assert.deepEqual(await exit,[null,'SIGKILL'])
  await consume(true)
  const before = read('interrupted')
  const after = read('recovered')
  assert.notEqual(before.pid,after.pid)
  assert.deepEqual([...before.calls,...after.calls].map(r=>r.job.label),files)
  const outputs = after.audit.items.map(({output,sample})=>{
    const bytes = readFileSync(output)
    const {ref} = JSON.parse(bytes)
    assert.equal(ref.path,sample)
    assert.equal(ref.bytes,statSync(join(workspace,sample)).size)
    return {sample,sha256:sha(bytes),bytes:ref.bytes}
  })
  assert.equal(outputs[0].sha256,before.firstHash)
  const db = new DatabaseSync(join(state,'batch.sqlite'),{readOnly:true})
  const lease = db.prepare('select * from lease').get()
  assert.equal(lease.leaseGeneration,2)
  assert.equal(db.prepare('pragma integrity_check').get().integrity_check,'ok')
  db.close()
  const facts = {succeeded:after.audit.succeeded,resumed:after.calls.length,failed:after.audit.failed,cancelled:1}
  await conversation(root,async send=>store('facts',{outputs,lease,signal:'SIGKILL',...await repeatFacts(send,facts)}))
}
if (process.argv[2]==='consume') await consume(false)
else await certify()
