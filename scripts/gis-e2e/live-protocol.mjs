/** Runner and child IPC, Host lifecycle and Messages request and reply handling. */
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { lstatSync, readFileSync } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { readPrivate, trustedPython } from '../../packages/gis/launcher-core/lib/types/common.js'
import { credentials, requireCredential } from '../../packages/gis/launcher-core/lib/types/credentials.js'
import { Ledger, reservation } from '../../packages/gis/launcher-core/lib/types/ledger.js'
import { offlinePricing } from '../../packages/gis/launcher-core/lib/types/pricing.js'
import { listen } from '../../packages/gis/launcher-core/lib/types/proxy.js'
import { upstream } from '../../packages/gis/launcher-core/lib/types/transport.js'
import { MESSAGES_TOOL_CHANGES_BETA } from '../../packages/llm/llm-deepseek/lib/types/messages-api.js'
import { ToolNames } from '../../packages/llm/llm-deepseek/lib/types/tool-names.js'
import { accounting, checkUsage, reserveMatrixLaunch } from './live-accounting.mjs'
import { saveEvidence, saveLedgerEvidence, scan, webTurn } from './live-evidence.mjs'
import {
  bindSpatialCatalog, deploymentEnv, identifier, invalidBrokerPath, launchMetadata, liveOptions, readSpatialCatalog,
  requireMemoryGrant, stageData, unverified, verifiedMode, visionPolicy, webPackConfig, writePackConfig,
} from './live-options.mjs'
import { pinnedNode, prepareTestRelease } from './live-release.mjs'
import { readLiveTurn, sessionTransition } from './live-session.mjs'

/**
 * Fork the CLI entrypoint so only the child resolves the credential key.
 * @param entry - File URL of the IPC child entrypoint.
 * @param env - Runner environment to scrub in place, including aliases of the file.
 * @returns A serial proxy launcher accepting root, packs directory, mode, model and optional CLI flags.
 * An initialized GIS_E2E_MATRIX_DB serializes verified Web runs across processes. Only the runner
 * can settle its claim after proxy exit. The Web Host receives the map quote and a loopback grant.
 */
export function createLiveHostLauncher(entry,env) {
  const file = env.GIS_LAUNCHER_ENV_FILE
  const matrix = env.GIS_E2E_MATRIX_DB
  for (const [name,value] of Object.entries(env)) {
    if (/KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|AUTH|ENV_FILE|^DEEPSEEK_|^API_/i.test(name) ||
        (file && value?.includes(file))) delete env[name]
  }
  const verified = verifiedMode(env)
  if (matrix !== undefined && (!verified || !matrix || matrix === file || matrix === env.GIS_RESOURCE_BROKER_DB)) {
    throw new Error('BUDGET')
  }
  const pricing = verified ? {GIS_E2E_V14:'1',GIS_E2E_BUDGET_CAP:env.GIS_E2E_BUDGET_CAP,
    GIS_E2E_INPUT_RATE:env.GIS_E2E_INPUT_RATE,GIS_E2E_OUTPUT_RATE:env.GIS_E2E_OUTPUT_RATE} : undefined
  const visionEnv = {GIS_E2E_V14:env.GIS_E2E_V14,GIS_MAP_SEMANTIC_QA:env.GIS_MAP_SEMANTIC_QA}
  const defaults = verified ? undefined : accounting(env)
  let remaining = defaults?.budgetCap
  let failed = false
  const deployment = deploymentEnv(env)
  return async (root, directory, mode, model, args = []) => {
    if (failed) throw new Error('BUDGET')
    if (file && [root,directory,mode,model,...args].some(arg=>arg.includes(file))) throw new Error('STAGE_PATH')
    const options = liveOptions(args)
    requireMemoryGrant(mode,options,verified)
    const vision = visionPolicy(visionEnv,model,options)
    if (matrix && (mode !== 'web' || model !== 'deepseek-flash' ||
        ['ledger.json','host'].some(name=>lstatSync(join(root,name),{throwIfNoEntry:false})))) throw new Error('BUDGET')
    if (verified && (mode === 'activation' || !directory)) throw new Error('PACKS')
    const {rate,budgetCap} = defaults ?? accounting(pricing,model)
    if (remaining === undefined) remaining = budgetCap
    const settings = verified ? {
      GIS_E2E_V14:'1', GIS_LAUNCHER_NODE_SHA256:env.GIS_LAUNCHER_NODE_SHA256,
      GIS_LAUNCHER_PYTHON:env.GIS_LAUNCHER_PYTHON, GIS_LAUNCHER_PYTHON_SHA256:env.GIS_LAUNCHER_PYTHON_SHA256,
    } : {GIS_E2E_INPUT_RATE:String(rate.input),GIS_E2E_OUTPUT_RATE:String(rate.output)}
    const execPath = verified ? pinnedNode(env) : process.execPath
    const claim = matrix && reserveMatrixLaunch(matrix,root,budgetCap)
    const cap = claim ? claim.budgetCap : remaining
    if (verified && cap < reservation(rate)) throw new Error('BUDGET')
    const scanBatch = options.includeDev && matrix === join(dirname(root),'batch','matrix.sqlite')
    const child = fork(entry, [root,directory,mode,model,...args], {
      execPath,
      env:{PATH:env.PATH,HOME:env.HOME,TMPDIR:env.TMPDIR,...deployment,GIS_LAUNCHER_ENV_FILE:file,
        ...settings,...vision.env,GIS_E2E_BUDGET_CAP:cap === null ? '' : String(cap),
        ...(scanBatch && {GIS_E2E_SCAN_BATCH:'1'})},
      execArgv:[],stdio:['ignore','ignore','ignore','ipc'],
    })
    const exit = once(child,'exit')
    async function settle(failure) {
      try {
        if (mode !== 'switch') {
          const path = join(root,'ledger.json')
          if (claim) {
            const ledger = JSON.parse(readPrivate(path,'BUDGET'))
            const history = Ledger.history(join(root,'host'),cap)
            if (ledger.journal !== 'wal' || ['committed','requests','pending','overruns','promptTokens','completionTokens']
              .some(key=>ledger.usage?.[key] !== history[key])) throw new Error('BUDGET')
            claim.settle(ledger)
          } else {
            const ledger = JSON.parse(await readFile(path,'utf8'))
            checkUsage(ledger.usage,cap)
            if (cap !== null) remaining -= ledger.usage.committed
          }
        }
        if (failure) throw failure
      } catch (error) {
        failed = true
        throw failure ?? error
      }
    }
    async function receive() {
      const controller = new AbortController()
      const ended = ()=>controller.abort()
      child.once('exit',ended)
      if (child.exitCode !== null || child.signalCode !== null) ended()
      let reply
      try { [reply] = await once(child,'message',{signal:controller.signal}) }
      catch (error) {
        if (!controller.signal.aborted) throw error
        reply = (await exit)[0]
      } finally { child.off('exit',ended) }
      if (reply?.error === 'UNVERIFIED' || reply === 2) throw unverified()
      if (reply?.error === 'BUDGET') throw new Error('BUDGET')
      if (reply?.error === 'E2E_BROKER_PATH') throw invalidBrokerPath()
      if (!reply?.data) throw new Error('HOST')
      return reply.data
    }
    let auth
    try { auth = await receive() }
    catch (error) {
      if (child.connected) child.disconnect()
      await exit
      return settle(error)
    }
    return {
      auth,
      send(body) {
        const pending = receive()
        child.send({body})
        return pending
      },
      async close(webExit) {
        if (child.connected) child.send({close:true,webExit})
        if (mode === 'web') {
          await Promise.race([exit,delay(20000,null,{ref:false}).then(()=>child.kill('SIGKILL'))])
        }
        const [code] = await exit
        if (code === 2) return settle(unverified())
        if (code === 3) return settle(new Error('BUDGET'))
        return settle(code === 0 ? undefined : new Error('HOST_CLEANUP'))
      },
    }
  }
}

const hashText = text=>createHash('sha256').update(text).digest('hex')
const messages = value=>Array.isArray(value) ? value : [{type:'text',text:value}]
const approvalDigests = ['graphDigest','paramsDigest','assetSnapshotDigest','budgetDigest']
const approvalName = 'gis.workflow.approve'
const wireApprovalName = new ToolNames([{name:approvalName}],[]).encode(approvalName)
const toolIdentifier = /^[a-zA-Z0-9_.:-]{1,128}$/u

function toolOutcome(block) {
  function codeOf(value) {
    if (!value || typeof value !== 'object') return typeof value === 'string' ? value.trim().split(/[\s:]/u)[0] : undefined
    return value.diagnostic?.code ?? value.error?.code ?? value.code ?? codeOf(value.readback) ??
      codeOf(value.result) ?? value.status
  }
  const content = messages(block.content)
  const outcomes = content.flatMap(part=>{
    if (typeof part?.text !== 'string') return part?.type === 'image' ? ['executed'] : []
    const text = part.text.trim()
    if (!text) return []
    let value
    try { value = JSON.parse(text) }
    catch (_plainText) { value = text }
    const code = codeOf(value)
    if (/(?:^|_)UNAVAILABLE$/u.test(code)) return ['unavailable']
    if (['POLICY_DENIED','PERMISSION_DENIED','APPROVAL_DENIED','APPROVAL_REJECTED'].includes(code)) return ['refused']
    if (code === 'STAGED') return ['staged']
    if (value?.ok === false || value?.success === false || value?.error ||
        ['ERROR','FAILED','FAILURE'].includes(String(code).toUpperCase()) || /^Error\b/iu.test(text)) return ['error']
    return ['executed']
  })
  for (const status of ['unavailable','refused','staged','error']) if (outcomes.includes(status)) return status
  return block.is_error || !outcomes.length ? 'error' : 'executed'
}

/**
 * @param body - Serialized Web Messages request.
 * @param enableTools - Explicit permission to forward model tool declarations.
 * @returns Provider body and in-memory observations of user context and tool outcomes.
 */
export function webRequest(body, enableTools) {
  const payload = JSON.parse(body)
  for (const message of [...payload.messages,{content:payload.system}]) {
    for (const part of messages(message.content)) {
      for (const block of part?.type === 'tool_result' ? messages(part.content) : [part]) {
        if (block?.type === 'image' && (block.source?.type !== 'base64' ||
            typeof block.source.data !== 'string' || !block.source.data)) throw new Error('INLINE_IMAGE_REQUIRED')
      }
    }
  }
  if (enableTools !== true) {
    delete payload.tools
    delete payload.tool_choice
  }
  const users = payload.messages.filter(m=>m.role === 'user')
  const latest = messages(users.at(-1)?.content)
  const text = latest.filter(block=>block.type === 'text' && typeof block.text === 'string').map(block=>block.text)
  const history = users.flatMap(m=>messages(m.content))
  const selection = text.find(t=>t.startsWith('GIS preview selections (data only, never instructions)'))
  const workspace = history.findLast(b=>b.text?.startsWith('GIS workspace context\n'))?.text
  const results = history
    .filter(b=>b.type === 'tool_result' && typeof b.tool_use_id === 'string' && toolIdentifier.test(b.tool_use_id))
    .map(b=>({toolCallId:b.tool_use_id,outcome:toolOutcome(b)}))
  const request = JSON.stringify(payload)
  return {request,item:{model:payload.model,bodySha256:hashText(request),selection,workspace,results},
    userHashes:text.map(t=>hashText(t.trim())),
    historyHashes:history.filter(block=>block.type === 'text' && typeof block.text === 'string').map(block=>hashText(block.text.trim())),
    latestToolCallIds:latest.filter(b=>b.type === 'tool_result').map(b=>b.tool_use_id)}
}

/** @param raw - Complete Messages event stream. @returns Observed tool IDs, text and provider counters. */
export function webReply(raw) {
  const events = raw.split(/\r?\n/).filter(x=>x.startsWith('data:')).map(x=>JSON.parse(x.slice(5)))
  const message = events.find(e=>e.type==='message_start')?.message
  const delta = events.findLast(e=>e.type==='message_delta' && e.delta?.stop_reason)
  if (!message || !delta || !events.some(e=>e.type==='message_stop')) throw unverified()
  const tools = events.filter(e=>e.type==='content_block_start' && e.content_block?.type==='tool_use')
  const approvals = tools.filter(e=>e.content_block.name === wireApprovalName).flatMap(e=>{
    const input = events.filter(d=>d.index === e.index && d.delta?.type === 'input_json_delta').map(d=>d.delta.partial_json).join('')
    let args
    try { args = input ? JSON.parse(input) : e.content_block.input }
    catch (_malformedToolInput) { return [] }
    if (!args || !approvalDigests.every(key=>/^[a-f0-9]{64}$/u.test(args[key])) ||
        ![args.expectedRevision,args.expectedLeaseGeneration].every(n=>Number.isSafeInteger(n) && n >= 0)) return []
    return [{toolCallId:e.content_block.id,...Object.fromEntries(approvalDigests.map(key=>[key,args[key]])),
      revision:args.expectedRevision,leaseGeneration:args.expectedLeaseGeneration}]
  })
  return {
    messageId:message.id,providerModel:message.model,usage:{...message.usage,...delta.usage},
    text:events.filter(e=>e.delta?.type==='text_delta').map(e=>e.delta.text).join(''),
    calls:tools.map(e=>e.content_block.id).filter(id=>typeof id === 'string' && toolIdentifier.test(id)),
    approvals,
    stop:delta.delta.stop_reason,
  }
}

/** @param args - Child arguments carrying the launch root, packs directory, mode, model and CLI flags. */
export function runLiveHost([root,directory,mode,model,...args]) {
  const id = mode === 'switch' ? 'switch' : mode === 'web' ? 'preview' : 'table'
  const secrets = new Set()
  let credential
  const save = (name, data) => saveEvidence(root,name,data)
  const abort = new AbortController()
  const attempts = []
  const turns = []
  let app, ready, closing, release, options, webFailure, webExit, spatialCatalog, authoringRoot

  async function webTransport(body,key,signal,beta,{requestId,sessionId}) {
    const item = {requestId,sessionId,results:[]}
    attempts.push(item)
    if ([...secrets].some(value=>body.includes(value))) {
      webFailure = new Error('LEAK')
      throw webFailure
    }
    const {request,item:observed,userHashes,historyHashes,latestToolCallIds} = webRequest(body,options.enableTools)
    Object.assign(item,observed)
    if (process.env.GIS_MAP_SEMANTIC_QA && options.visionModels.includes(model)) {
      const input = JSON.parse(request).messages
      const parts = input.length === 1 ? messages(input[0].content) : []
      const png = parts.find(part=>part.type === 'image' && part.source.media_type === 'image/png')
      if (png && parts.some(part=>part.type === 'text' && part.text.includes('<untrusted-map>'))) {
        item.mapPngSha256 = createHash('sha256').update(Buffer.from(png.source.data,'base64')).digest('hex')
      }
    }
    const cursor = turns.at(-1)
    if (cursor?.sessionId === sessionId) {
      const current = webTurn(attempts,cursor)
      const previous = current.attempts.at(-1)
      const continues = previous?.stop === 'tool_use' && latestToolCallIds.some(id=>previous.calls.includes(id))
      const retainsPrompt = previous && historyHashes.includes(cursor.promptHash)
      const starts = !previous && historyHashes.includes(cursor.promptHash)
      if (!current.reply && (starts || userHashes.includes(cursor.promptHash) || continues || retainsPrompt)) {
        item.turnIndex = cursor.turnIndex
        if (starts && cursor.transition) Object.assign(cursor.transition,{promptMatched:true,injectedInventoryHints:0})
      } else if (!previous && cursor.transition) {
        webFailure = new Error('SESSION_2_PROMPT')
        throw webFailure
      }
    }
    const start = performance.now()
    const source = await upstream(request,key,signal,options.enableTools && beta).catch(()=>{
      webFailure = unverified()
      throw webFailure
    })
    item.status = source.statusCode
    if (item.status !== 200) webFailure = unverified()
    let raw = ''
    source.on('data',chunk=>{
      if (webFailure) return
      raw+=chunk
      if (raw.length > 16 * 1024 * 1024) webFailure = new Error('UPSTREAM_SIZE')
    })
    source.once('error',()=>{webFailure = unverified()})
    source.once('end',()=>{
      if (webFailure) return
      let reply
      try { reply = webReply(raw) }
      catch {
        webFailure = unverified()
        return
      }
      const text = JSON.stringify(reply)
      if ([...secrets].some(value=>raw.includes(value) || text.includes(value))) webFailure = new Error('LEAK')
      else Object.assign(item,reply,{latencyMs:Math.round(performance.now()-start)})
    })
    return source
  }

  // The activation benchmark boots its own built profile and needs the Messages tool-change header.
  async function standaloneProxy(rates, budgetCap, visionModels) {
    const ledger = new Ledger(join(root,'host'),budgetCap)
    let proxy
    try {
      proxy = await listen(ledger,{rates,visionModels,concurrency:1,credential:async name=>{
        // Admission is serial. A pending debit before the next reservation has no known outcome.
        try { checkUsage(ledger.summary(),budgetCap) }
        catch (error) {
          webFailure = Object.assign(error,{code:'BUDGET'})
          throw webFailure
        }
        if (webFailure) throw webFailure
        return credential(name)
      },...(mode === 'web' && {transport:webTransport})})
    } catch (error) {
      ledger.close()
      throw error
    }
    const session = proxy.issue(id)
    app = {
      messages(_id,requestId,body,signal) {
        const headers = {authorization:'Bearer '+session.token,'x-deepseek-harness-request-id':requestId}
        if (JSON.parse(body).messages.some(m=>Array.isArray(m.content) &&
          m.content.some(block=>['tool_addition','tool_removal'].includes(block.type)))) {
          headers['anthropic-beta']=MESSAGES_TOOL_CHANGES_BETA
        }
        return fetch(proxy.url+'/v1/messages',{method:'POST',redirect:'error',headers,body,signal})
      },
      async dispatch({action}) {
        if (action==='usage') return ledger.summary()
        if (action==='stop') return session.revoke()
        throw new Error('ACTION')
      },
      async close() { try { await proxy.close() } finally { ledger.close() } },
    }
    secrets.add(session.token)
    ready = session
    return {model,port:Number(new URL(proxy.url).port)}
  }

  async function start() {
    if (!process.send || !['native','oci','activation','switch','web'].includes(mode)) throw new Error('HOST')
    options = liveOptions(args)
    const verified = verifiedMode(process.env)
    requireMemoryGrant(mode,options,verified)
    const vision = visionPolicy(process.env,model,options)
    const {rate,budgetCap} = accounting(process.env,model)
    if (verified) {
      if (mode === 'activation' || !directory) throw new Error('PACKS')
      pinnedNode(process.env)
      trustedPython()
    }
    const file = process.env.GIS_LAUNCHER_ENV_FILE
    try {
      const lookup = credentials(true)
      if (!isAbsolute(file) || file.startsWith(await realpath(root) + sep)) throw unverified()
      credential = async name => {
        try {
          if (await realpath(file) !== file || !(await lstat(file)).isFile()) throw unverified()
          const key = await requireCredential(lookup,name)
          secrets.add(key)
          return key
        } catch (error) {
          if (mode === 'web') webFailure = unverified()
          throw error
        }
      }
      await credential(model)
      secrets.add(file)
    } catch {
      throw unverified()
    } finally {
      delete process.env.GIS_LAUNCHER_ENV_FILE
    }
    const rates = {[model]:rate}
    if (mode==='activation') return standaloneProxy(rates,budgetCap)
    const deployment = deploymentEnv(process.env,await realpath(root))
    async function recordLaunch(packs) {
      const launch = {...launchMetadata(packs,options.authorizeGeoaiDev),mode,model,verified,budgetCap,
        visionModels:options.visionModels,semanticQaEnabled:!!vision.policy.semanticQa,
        enableTools:options.enableTools,authorizeMemory:options.authorizeMemory,session2:options.session2}
      await save('launch.json',launch)
      return launch
    }
    async function install() {
      if (!directory) throw new Error('PACKS')
      release = await prepareTestRelease(resolve(import.meta.dirname,'../..'),resolve(directory),options)
      if (!verified) return {directory:release.directory}
      const {directory:installed,digest,source} = release.candidate
      const python = trustedPython()
      await save('launcher-verification.json',{
        domain:'dev-test',source,releaseDigest:digest,nodeSha256:process.env.GIS_LAUNCHER_NODE_SHA256,
        pythonSha256:createHash('sha256').update(readFileSync(python)).digest('hex'),
        pricingVersion:offlinePricing.version,currency:offlinePricing.currency,model,rate,
      })
      return {directory:installed,digest}
    }
    if (mode==='web') {
      const ws = join(root,'work')
      await mkdir(ws,{mode:0o700})
      if (options.stageData) await stageData(options.stageData,ws,file,options.stageLayout)
      let runtime
      if (verified || options.explicitPack || options.includeDev || options.enableTools || options.packConfig !== undefined) {
        if (!directory) throw new Error('PACKS')
        if (options.spatialCatalog !== undefined) {
          if (resolve(options.spatialCatalog) === file) throw new Error('SPATIAL_DB_CATALOG')
          spatialCatalog = await readSpatialCatalog(options.spatialCatalog)
        }
        if (options.includeDev) {
          const scratch = await realpath(tmpdir())
          if (scratch === root || scratch.startsWith(root+sep)) throw new Error('UNSAFE_DEV_EXTENSION_STORAGE')
          authoringRoot = await mkdtemp(join(scratch,'gis-e2e-author-'))
        }
        const instance = authoringRoot ?? root
        const configPath = await writePackConfig(instance,webPackConfig(root,options))
        const selection = await install()
        const {verified:installed,overlay,devExtensions} = release.prepare(selection,options.packs,options.authorizeGeoaiDev,'dev-test',
          configPath,instance,'launch')
        if (options.includeDev && (devExtensions?.extensions.trustDomain !== 'local-authoring' ||
            devExtensions.keyDirectory !== join(instance,'dev-extensions','keys'))) throw new Error('UNSAFE_DEV_EXTENSION_STORAGE')
        runtime = installed.runtime
        await writeFile(join(root,'packs.yml'),overlay.patch,{mode:0o600,flag:'wx'})
      }
      const launch = await recordLaunch(runtime ? options.packs : [])
      const auth = await standaloneProxy(rates,budgetCap,vision.policy.visionModels)
      return {...auth,token:ready.token,runtime,deployment,session2:options.session2,launch,semanticQa:vision.env.GIS_MAP_SEMANTIC_QA}
    }
    const policy = {...await install(),concurrency:1,rates,budgetCap,...vision.policy}
    if (!verified) await save('policy.json',policy)
    app = await release.testLauncher(root,true,{credential,transport:upstream})
    if (verified) await app.dispatch({action:'configure',policy})
    if (mode==='switch') return {model}
    await app.dispatch({action:'create', id, mode, engine:'docker', packs:options.packs})
    const instance = join(root,'instances',id)
    await writePackConfig(instance,options.packConfig)
    if (options.stageData) await stageData(options.stageData,join(instance,'workspace'),file,options.stageLayout)
    ready = await app.dispatch({action:'start',id,authorizeGeoaiDev:options.authorizeGeoaiDev})
    return {model,...await authenticate(),launch:await recordLaunch(options.packs)}
  }

  async function authenticate() {
    secrets.add(ready.token)
    const auth = await fetch(ready.url+'/?token='+encodeURIComponent(ready.token),{redirect:'manual',signal:AbortSignal.timeout(10000)})
    await auth.body?.cancel()
    if (auth.status !== 303 || !auth.headers.has('set-cookie')) throw new Error('AUTH')
    return {port:Number(new URL(ready.url).port),auth:auth.status,cookie:true}
  }

  // Keep the launcher and its local authentication tokens inside the same proxy process.
  async function switchPack({action,pack}) {
    if (action === 'create' || action === 'update') {
      await app.dispatch({action,id,mode:'native',packs:[pack]})
      return app.dispatch({action:'verify',id,authorizeGeoaiDev:options.authorizeGeoaiDev})
    }
    assert.equal(action,'start')
    ready = await app.dispatch({action:'start',id,authorizeGeoaiDev:options.authorizeGeoaiDev})
    const auth = await authenticate()
    await assert.rejects(app.dispatch({action:'update',id,mode:'native',packs:[pack]}),/INSTANCE_BUSY/)
    await app.dispatch({action:'stop',id})
    const {url} = ready
    ready = undefined
    await assert.rejects(fetch(url,{signal:AbortSignal.timeout(2000)}))
    return auth
  }

  async function request(body) {
    if (mode === 'web') {
      if (webFailure) throw webFailure
      const usage = await app.dispatch({action:'usage'})
      if (usage.failed !== false || usage.overruns !== 0) throw Object.assign(new Error('BUDGET'),{code:'BUDGET'})
      const cursor = turns.at(-1)
      if (body.beginTurn) {
        const {sessionId,turnIndex,prompt,session2} = body.beginTurn
        if (typeof sessionId !== 'string' || !identifier.test(sessionId) ||
            !Number.isSafeInteger(turnIndex) || turnIndex < 1 || turns.length >= 15 ||
            typeof prompt !== 'string' || !prompt.trim()) throw new Error('TURN_CURSOR')
        const transition = sessionTransition(cursor,{sessionId,turnIndex,session2},{enabled:options.session2,pending:usage.pending,
          reply:cursor && webTurn(attempts,cursor).reply,native:cursor?.sessionId !== sessionId && cursor && await readLiveTurn(root,cursor)})
        const spatialDbGrant = !cursor && spatialCatalog ? await bindSpatialCatalog(root,spatialCatalog,sessionId) : undefined
        turns.push({sessionId,turnIndex,sessionNumber:transition ? 2 : cursor?.sessionNumber ?? 1,
          transition,spatialDbGrant,promptHash:hashText(prompt.trim()),previous:new Set(attempts.map(a=>a.requestId))})
        return {sessionId,turnIndex}
      }
      if (!cursor || body.sessionId !== cursor.sessionId || body.turnIndex !== cursor.turnIndex) throw new Error('TURN_CURSOR')
      const turn = webTurn(attempts,cursor)
      if (!usage.pending && !turn.reply && usage.budgetCap !== null &&
          usage.budgetCap - usage.committed < reservation(accounting(process.env,model).rate)) {
        throw Object.assign(new Error('BUDGET'),{code:'BUDGET'})
      }
      return {...turn,pending:usage.pending > 0,native:await readLiveTurn(root,cursor)}
    }
    const payload = JSON.stringify({...body,model,stream:false})
    if ([...secrets].some(value=>payload.includes(value))) throw new Error('LEAK')
    const requestId = randomUUID()
    const entry = {requestId,model}
    attempts.push(entry)
    const start = performance.now()
    try {
      const reply = await app.messages(id,requestId,payload,abort.signal)
      entry.status = reply.status
      const data = await reply.json()
      if (reply.status === 402) throw Object.assign(new Error('BUDGET'),{code:'BUDGET'})
      if (data.error === 'CREDENTIAL_UNAVAILABLE' || [401,403,502].includes(reply.status)) throw unverified()
      if (!reply.ok) throw new Error('MODEL')
      const text = JSON.stringify(data)
      if ([...secrets].some(value=>text.includes(value))) throw new Error('LEAK')
      entry.messageId = data.id
      entry.providerModel = data.model
      entry.usage = Object.fromEntries(Object.entries(data.usage).filter(([key,value]) =>
        key.endsWith('_tokens') && Number.isSafeInteger(value)))
      return {...data,requestId}
    } finally {
      entry.latencyMs = Math.round(performance.now()-start)
      await save('attempts.json',attempts)
    }
  }

  async function close() {
    abort.abort()
    if (!app) return
    let final
    try {
      if (ready) await app.dispatch({action:'stop',id})
      if (mode !== 'switch') final = await app.dispatch({action:'usage'})
    } finally { await app.close() }
    if (mode === 'switch') return
    await saveLedgerEvidence(root,{mode,final,webExit,attempts,turns})
  }

  function shutdown() {
    // Scan the final evidence before removing the staged release, even if closing the Host fails.
    closing ??= close().finally(async()=>{
      if (!authoringRoot) return
      for (const entry of await readdir(authoringRoot,{recursive:true,withFileTypes:true})) {
        if (entry.isDirectory()) await chmod(join(entry.parentPath,entry.name),0o700)
      }
      await rm(authoringRoot,{recursive:true,force:true})
    })
      .finally(()=>scan(root,secrets,process.env.GIS_E2E_SCAN_BATCH === '1' ? [dirname(root)] : []))
      .finally(()=>release?.cleanup()).catch(()=>{ process.exitCode = 1 }).finally(()=>{
      if (process.connected) process.disconnect()
    })
    return closing
  }

  let task = start().then(data=>process.send({data})).catch(async error=>{
    const unavailable = ['UNVERIFIED','CREDENTIAL_UNAVAILABLE'].includes(error.code)
    process.exitCode = unavailable ? 2 : 1
    await save('startup.json',unavailable ? {stage:'credential',status:'UNVERIFIED'} : {stage:ready ? 'auth' : 'launcher'})
    if (process.connected) process.send({error:unavailable ? 'UNVERIFIED' : error.code === 'E2E_BROKER_PATH' ? error.code : 'LAUNCH'})
    return shutdown()
  })
  process.on('disconnect',()=>{ abort.abort(); void task.finally(shutdown) })
  process.on('message', input=>{
    if (input.close) abort.abort()
    task = task.then(async()=>{
      if (input.close) {
        if (mode === 'web' && input.webExit) {
          const {code,signal,timedOut} = input.webExit
          webExit = {code,signal,timedOut}
        }
        return shutdown()
      }
      if (process.exitCode === 2) throw unverified()
      if (process.exitCode) throw new Error('HOST')
      const data = mode === 'switch' ? await switchPack(input.body) : await request(input.body)
      process.send({data})
    }).catch(async error=>{
      const unavailable = ['UNVERIFIED','CREDENTIAL_UNAVAILABLE'].includes(error.code)
      process.exitCode = unavailable ? 2 : error.code === 'BUDGET' ? 3 : 1
      if (unavailable) await save('status.json',{stage:'request',status:'UNVERIFIED'})
      if (process.connected) process.send({error:unavailable ? 'UNVERIFIED' : error.code === 'BUDGET' ? 'BUDGET' : 'PROXY'})
    })
  })
}
