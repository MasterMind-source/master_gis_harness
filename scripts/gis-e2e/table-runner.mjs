/** Serial GIS sessions. Live calls use the launcher over a private pipe. */
import { readFile, readdir, mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { isolateLiveHost, liveEvidenceRoot } from './live-host.mjs'
import { bindArtifacts } from './analytics.mjs'
import { createSecretScanner } from './secret-scan.mjs'
import { smokeHost } from './smoke-host.mjs'
import { clean, substitute, tableSchema, usageSchema, verifyRow } from './verify.mjs'

const response = z.object({
  id:z.string().min(1), requestId:z.string().min(1).optional(), type:z.literal('message'), stop_reason:z.enum(['end_turn','tool_use']),
  usage:z.object({input_tokens:z.int().nonnegative(), output_tokens:z.int().positive(),
    cache_read_input_tokens:z.int().nonnegative().optional(), cache_creation_input_tokens:z.int().nonnegative().optional()}),
  content:z.array(z.discriminatedUnion('type',[
    z.object({type:z.literal('text'),text:z.string()}),
    z.object({type:z.literal('tool_use'),id:z.string().regex(/^[\w-]{1,128}$/),name:z.string(),input:z.record(z.string(),z.json())}),
  ])),
})

/**
 * @param openHost - Launcher for a serial GIS Host.
 * @param rows - Ordered table cases.
 * @param model - Requested provider model.
 * @param maxTokens - Maximum model response size in tokens.
 * @param root - Fresh private evidence path.
 * @param flags - Launcher flags supplied by the operator.
 * @returns The table results after the Host closes.
 */
export async function liveTable(openHost, rows, model, maxTokens, root, flags) {
  const { GIS_TEST_PACKS, GIS_SANDBOX_MODE } = process.env
  const mode = {L1_BWRAP:'native',L1_OCI:'oci'}[GIS_SANDBOX_MODE]
  if (!mode || !model || !Number.isSafeInteger(maxTokens) || maxTokens < 1) throw new Error('MODEL_CONFIGURATION')
  await mkdir(root,{mode:0o700})
  const host = await openHost(root,GIS_TEST_PACKS || '',mode,model,flags)
  try {
    const {auth} = host
    await writeFile(join(root,'auth.json'),JSON.stringify(auth)+'\n')
    const adapter = {provider:'deepseek',model:auth.model,secrets:[],idSource:'ledger',
      async next(payload) {
        return host.send({...payload,max_tokens:maxTokens,temperature:0,thinking:{type:'disabled'}})
      }}
    const results = await runTable(rows,adapter,async (_,after)=>{
      const lane = join(root,'table')
      await mkdir(lane)
      return smokeHost(lane,after,join(root,'instances/table/workspace'),rows)
    })
    await writeFile(join(root,'trace.json'),JSON.stringify(results,null,2)+'\n')
    return results
  } finally {
    await host.close()
  }
}

async function scan(dir, secrets, containsSecret) {
  for (const item of await readdir(dir,{withFileTypes:true})) {
    const path = join(dir,item.name)
    if (item.isDirectory()) {
      if (!await scan(path,secrets,containsSecret)) return false
    } else if (!item.isFile() || await containsSecret(path)) return false
    else if (/\.(?:log|txt|jsonl?|yml|yaml|ndjson|out|err)$/i.test(path) && !clean(await readFile(path,'utf8'),secrets)) return false
  }
  return true
}

async function sessionRun(row, host, adapter, lane, signal) {
  const {ctx, root} = host
  const session = ctx.sessions.create(host.sessionIds?.get(row.id) ?? randomUUID(),{meta:{cwd:root}})
  const variables = {...host.variables,session:session.id}
  const agent = {ctx, session, id:session.id}
  const writer = await ctx.sessionPersistence.create(session.header)
  const requests = []
  const ids = new Set()
  const invoked = new Set()
  const bindings = {...variables}
  const secrets = adapter.secrets
  let finished = false
  let failure
  const guard = value => {
    const text = JSON.stringify(value)
    if (!clean(text,secrets)) throw new Error('SECRET')
  }
  try {
    const tools = row.tools.map(({name,args}, i) => {
      const schema = ctx.tools.schemas().find(t => t.name === name)
      if (!schema) throw new Error('REGISTRATION')
      const input_schema = args.composite ? {type:'object',additionalProperties:false,required:['composite'],
        properties:{composite:schema.parameters.properties.composite}} : schema.parameters
      return {name:'gis_'+i,description:name+' — '+schema.description,input_schema}
    })
    const plan = row.tools.map((t,i) => ({name:tools[i].name,arguments:substitute(t.args,
      {...variables,ref:'$ref',...Object.fromEntries(row.tools.map((_,j)=>['call'+j,'$call'+j]))})}))
    const prompt = row.prompt + '\nInvoke each listed tool exactly once in order, ONE tool per response. Copy arguments exactly as listed, omit all unspecified fields and wait for the result before calling the next tool. Replace $callN by the actual ID of tool use N (zero based). Replace $ref by the exact ref object from workspace.reference. After the final tool, respond ONLY with a JSON array, one plain object per tool in order. Copy ALL verifiedFacts using each name as key and its exact numeric or boolean value as value. No units, markdown, commentary, extra fields or rounding.\n' + JSON.stringify(plan)
    const messages = [{role:'user',content:prompt}]
    guard(messages)
    session.append('turn/start',{turn:1})
    for (let step=1; ; step++) {
      signal.throwIfAborted()
      const turn = {turn:1,step}
      session.append('step/start',turn)
      if (step === 1) session.append('user/message',createUserMessage({source:{kind:'user'},content:[{type:'text',text:prompt}]}),{surfaceOp:'append'})
      const payload = {messages, tools}
      guard(payload)
      const raw = await adapter.next(payload, signal)
      guard(raw)
      const reply = response.parse(raw)
      // Messages providers may only expose the upstream message ID for non-streaming calls.
      const requestId = reply.requestId ?? reply.id
      const usage = usageSchema.parse({inputTokens:reply.usage.input_tokens,outputTokens:reply.usage.output_tokens,
        cacheReadTokens:reply.usage.cache_read_input_tokens ?? 0,cacheWriteTokens:reply.usage.cache_creation_input_tokens ?? 0})
      const content = reply.content.map(block => {
        if (block.type === 'text') return block
        const index = tools.findIndex(t => t.name === block.name)
        if (index < 0 || ids.has(block.id)) throw new Error('CALL_ID')
        ids.add(block.id)
        return {type:'tool-call', id:block.id, name:row.tools[index].name, arguments:JSON.stringify(block.input)}
      })
      const calls = content.filter(b => b.type === 'tool-call')
      if ((reply.stop_reason === 'tool_use') !== (calls.length > 0)) throw new Error('STOP_REASON')
      if (requests.some(r => r.requestId === requestId || r.messageId === reply.id)) throw new Error('REQUEST_ID')
      requests.push({requestId,messageId:reply.id,idSource:adapter.idSource ?? (reply.requestId ? 'header':'message'),usage,callIds:calls.map(c=>c.id)})
      const time = Date.now()
      const stream = content.map((c,index) => c.type === 'tool-call' ?
        {type:'tool-call-chunks',time0:time,index,id:c.id,name:c.name,dt:[],args:[c.arguments]} :
        {type:'chunk',time,chunk:{type:'text-delta',index,text:c.text}})
      stream.push({type:'chunk',time,chunk:{type:'finish',reason:{kind:calls.length ? 'tool-calls':'stop'}}})
      session.append('assistant/message',{...turn,requestId,usage,stream,
        message:createAssistantMessage({source:{provider:adapter.provider,model:adapter.model},content})},{surfaceOp:'append'})
      messages.push({role:'assistant',content:reply.content})
      if (!calls.length) {
        finished = reply.stop_reason === 'end_turn'
        session.append('step/end',turn)
        break
      }
      const results = []
      for (const item of calls) {
        const {name,id:callId,arguments:args} = item
        const position = row.tools.findIndex(t=>t.name===name)
        if (invoked.has(name) || position !== invoked.size ||
          !isDeepStrictEqual(JSON.parse(args),substitute(row.tools[position].args,bindings))) throw new Error('UNEXPECTED_CALL')
        invoked.add(name)
        bindings['call'+position] = callId
        session.append('tool/call',{...turn,callId,name,arguments:args})
        await ctx.sessions.flush(session)
        await writer.flush()
        const batch = await ctx.tools.execute({agent,signal,calls:[item]})
        const {result} = batch.results[0]
        guard(result.content)
        if (name === 'workspace.reference' && !result.isError) bindings.ref = result.value.ref
        session.append('tool/result',{...turn,message:createToolResultMessage({callId,content:result.content,
          isError:result.isError})},{surfaceOp:'append'})
        await ctx.sessions.flush(session)
        await writer.flush()
        results.push({type:'tool_result',tool_use_id:callId,is_error:result.isError,content:result.content})
      }
      messages.push({role:'user',content:results})
      session.append('step/end',turn)
    }
    session.append('turn/end',{turn:1,reason:{kind:'completed'}})
  } catch (error) {
    if (error.code === 'UNVERIFIED') throw error
    failure = ['SECRET','UNEXPECTED_CALL','CALL_ID','STOP_REASON','REQUEST_ID','HOST','REGISTRATION'].includes(error.message)
      ? error.message : error instanceof z.ZodError ? 'RESPONSE' : 'SESSION'
  } finally {
    try { await ctx.sessions.flush(session) } finally { await writer.close() }
  }
  const reader = await ctx.sessionPersistence.open(session.id,'read',{signal})
  try {
    const {events} = await reader.read(0,20001,{signal})
    const filesClean = await scan(lane,secrets,createSecretScanner(secrets))
    const leakFree = failure !== 'SECRET' && clean(JSON.stringify([events,requests]),secrets) && filesClean
    const records = await verifyRow(row,{...host, variables, sessionId:session.id, events, requests, leakFree, signal})
    const last = events.filter(e=>e.type==='assistant/message').at(-1)?.data.message.content
    const finalText = leakFree && last?.length === 1 && last[0].type === 'text' ? last[0].text : undefined
    let finalFacts
    try { finalFacts = JSON.parse(finalText) } catch (_invalidSummary) { finalFacts = null }
    const zeroDeviation = checkFinalFacts(records,finalFacts)
    const report = {id:row.id, finalText, zeroDeviation, group:row.group, sessionId:session.id, model:adapter.model, provider:adapter.provider,
      requests:leakFree ? requests : [], leakFree, records, failure,
      passed:zeroDeviation && finished && !failure && leakFree && records.every(r => r.passed)}
    if (!clean(JSON.stringify(report),secrets)) throw new Error('SECRET')
    return report
  } finally { await reader.close() }
}

/** Use one authenticated workspace per table and one durable session per row. */
export async function runTable(table, adapter, deploy=smokeHost, signal=new AbortController().signal) {
  const rows = tableSchema.parse(table)
  const lane = await mkdtemp(join(tmpdir(),'gis-table-'))
  const after = []
  try {
    const host = await deploy(lane, fn=>after.push(fn))
    const results = []
    const requestIds = new Set()
    const messageIds = new Set()
    for (const row of rows) {
      const report = await sessionRun(row,host,adapter,lane,signal)
      for (const request of report.requests) {
        if (requestIds.has(request.requestId) || messageIds.has(request.messageId)) {
          report.passed = false
          report.failure = 'DUPLICATE_REQUEST'
          for (const record of report.records.filter(r=>r.requestId === request.requestId)) {
            record.passed = false
            record.failure = 'USAGE'
          }
        }
        requestIds.add(request.requestId)
        messageIds.add(request.messageId)
      }
      results.push(report)
      if (row.isolated && report.passed) await bindArtifacts(host,report.records[0])
      if (!report.leakFree || report.failure === 'HOST') break
    }
    return results
  } finally {
    try { for (const dispose of after.reverse()) await dispose() }
    finally { await rm(lane,{recursive:true,force:true}) }
  }
}

/**
 * Require a complete model reply in tool order without extra claims or rounding.
 * @param records - Verified per-call records from the durable session.
 * @param finalFacts - Parsed JSON from the final assistant message.
 * @returns Whether every measurement agrees with its original receipt.
 */
export function checkFinalFacts(records, finalFacts) {
  const complete = Array.isArray(finalFacts) && finalFacts.length === records.length
  for (const [i, record] of records.entries()) {
    record.zeroDeviation = complete && !!record.verifiedFacts?.length && isDeepStrictEqual(finalFacts[i], record.facts)
    if (record.passed && !record.zeroDeviation) {
      record.passed = false
      record.failure = 'SUMMARY'
    }
  }
  return complete && records.every(r => r.zeroDeviation)
}

/** Deterministic tool-use responses for keyless replay. No credential provider is loaded by the mock. */
export const mockModel = {
  model:'mock', provider:'offline', secrets:['fixture-secret-canary'],
  async next({messages}) {
    const plan = JSON.parse(messages[0].content.split('\n').at(-1))
    const n = messages.filter(m=>m.role==='assistant').length
    const call = plan[n]
    const results = messages.filter(m=>m.role==='user' && Array.isArray(m.content))
      .flatMap(m=>m.content.map(c=>c.is_error ? null : JSON.parse(c.content[0].text)))
    const bindings = Object.fromEntries(plan.map((_,i)=>['call'+i,'mock-'+i]))
    bindings.ref = results.find(r=>r?.ref)?.ref
    const summary = results.map(r=>Object.fromEntries((r?.verifiedFacts ?? r?.evidence?.verifiedFacts ?? []).map(f=>[f.name,f.value])))
    return {id:randomUUID(),type:'message',usage:{input_tokens:100+n,output_tokens:20},
      stop_reason:call?'tool_use':'end_turn',content:call ?
        [{type:'tool_use',id:'mock-'+n,name:call.name,input:substitute(call.arguments,bindings)}] :
        [{type:'text',text:JSON.stringify(summary)}]}
  },
}

if (import.meta.main) {
  try {
    const [mode, table, model, tokens, ...flags] = process.argv.slice(2)
    const root = mode === '--live' ? liveEvidenceRoot() : undefined
    const openHost = isolateLiveHost()
    if (!['--mock','--live'].includes(mode)) throw new Error('MODE')
    const rows = JSON.parse(await readFile(resolve(table),'utf8'))
    const batches = rows.every(r=>['G3','G4','G7'].includes(r.group) && r.isolated) ? tableSchema.parse(rows).map(row=>[row]) : [rows]
    if (mode==='--live' && batches.length>1) await mkdir(root,{mode:0o700})
    const results = []
    for (const batch of batches) {
      const report = mode === '--mock' ? await runTable(batch,mockModel,(lane,after)=>smokeHost(lane,after,undefined,batch))
        : await liveTable(openHost,batch,model,Number(tokens),batches.length>1 ? join(root,batch[0].id) : root,flags)
      results.push(...report)
      if (report.some(r=>!r.leakFree || r.failure==='HOST')) break
    }
    console.log(JSON.stringify(results,null,2))
    if (results.some(r=>!r.passed)) process.exitCode = 1
  } catch (error) {
    if (['UNVERIFIED','MEMORY_GRANT_REQUIRED'].includes(error.code)) console.error(error.message)
    else if (error.message === 'BUDGET') console.error('GIS E2E budget unavailable. Check the cap and configured prices.')
    else console.error('GIS E2E setup or session failed. Check table, deployment and adapter configuration.')
    process.exitCode = 1
  }
}
