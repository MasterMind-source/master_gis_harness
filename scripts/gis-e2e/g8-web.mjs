/** Drive the GIS Web profile with a live or scripted loopback Messages endpoint. */
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {addAbortListener,once} from 'node:events'
import {accessSync,constants,mkdirSync,mkdtempSync,readdirSync,readFileSync,realpathSync,statSync,writeFileSync} from 'node:fs'
import {rm} from 'node:fs/promises'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {delimiter,join,resolve} from 'node:path'
import {createRequire} from 'node:module'
import {setTimeout as delay} from 'node:timers/promises'
import {isDeepStrictEqual} from 'node:util'
import {ToolNames} from '../../packages/llm/llm-deepseek/lib/types/tool-names.js'
import {deploymentEnv,isolateLiveHost,liveEvidenceRoot,liveOptions,toolOutcomes,webReply,webRequest,webTurn} from './live-host.mjs'
import {identifier,liveProfile,visionPolicy} from './live-options.mjs'
import {readLiveTurn,sessionTransition} from './live-session.mjs'
import {save,sha} from './g8-host.mjs'

const repo = resolve(import.meta.dirname,'../..')
const model = 'deepseek-flash'
/** Actor attributed to all Web automation, including approvals and denials. */
export const WEB_ACTOR = 'automated-e2e-harness'

/** Named CSS viewports for the Web workbench. */
export const WEB_VIEWPORTS = Object.freeze({
  desktop:Object.freeze({width:1440,height:900}),
  narrow:Object.freeze({width:1024,height:768}),
})

/** @param viewport - Preset name, WIDTHxHEIGHT, or positive integer CSS dimensions. Defaults to desktop.
 * @returns A detached Playwright viewport.
 */
export function resolveViewport(viewport = 'desktop') {
  if (typeof viewport === 'string') {
    if (Object.hasOwn(WEB_VIEWPORTS,viewport)) return {...WEB_VIEWPORTS[viewport]}
    const size = /^(\d+)[x×](\d+)$/u.exec(viewport)
    viewport = size && {width:Number(size[1]),height:Number(size[2])}
  }
  const {width,height} = viewport ?? {}
  assert([width,height].every(n=>Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647),'WEB_VIEWPORT')
  return {width,height}
}

/** @param args - Web CLI flags, including the existing live launcher flags.
 * @returns Web-only options and the original live flags in order.
 */
export function webCliOptions(args) {
  const options = {}, flags = []
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    const match = /^--(chromium|viewport)(?:=(.*))?$/su.exec(arg)
    if (arg === '--') {
      flags.push(...args.slice(index))
      break
    }
    if (!match) {
      flags.push(arg)
      continue
    }
    const key = match[1] === 'chromium' ? 'chromiumPath' : 'viewport'
    const value = match[2] ?? args[++index]
    assert(value?.trim() && (match[2] !== undefined || !value.startsWith('--')) && !Object.hasOwn(options,key),'WEB_BROWSER_OPTIONS')
    options[key] = value
  }
  return {flags,options}
}

function executable(path) {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path,constants.X_OK)
    return true
  } catch (error) {
    if (!['ENOENT','ENOTDIR','EACCES','EPERM'].includes(error.code)) throw error
    return false
  }
}

/** @param chromium - Playwright browser type, used for its installed Chromium path.
 * @param chromiumPath - Explicit executable path, taking precedence over GIS_E2E_CHROMIUM.
 * @param env - Browser selection environment, defaulting to the runner's environment.
 * @returns Absolute executable path from the override, Playwright installation, or PATH.
 */
export function resolveChromiumPath(chromium,chromiumPath,env = process.env) {
  const explicit = chromiumPath === undefined ? env.GIS_E2E_CHROMIUM : chromiumPath
  if (explicit !== undefined) {
    if (typeof explicit === 'string' && explicit.trim() && executable(resolve(explicit))) return resolve(explicit)
    throw Object.assign(new Error('Set --chromium or GIS_E2E_CHROMIUM to an executable file.'),{code:'CHROMIUM_PATH'})
  }
  const bundled = chromium.executablePath()
  if (bundled && executable(bundled)) return resolve(bundled)
  const names = ['chromium','chromium-browser','google-chrome','google-chrome-stable','chrome']
  for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)) {
    for (const name of names) {
      const path = resolve(dir,name+(process.platform === 'win32' ? '.exe' : ''))
      if (executable(path)) return path
    }
  }
  throw Object.assign(new Error('Chromium was not found. Set --chromium or GIS_E2E_CHROMIUM.'),{code:'CHROMIUM_UNAVAILABLE'})
}

// A checkout's built CLI has no signed release manifest. Bind replay approvals to its actual
// CLI, workflow code (including split chunks), workspace tool, context bridge and dependency lock.
function replayReleaseDigest() {
  const files = ['package.json','pnpm-lock.yaml']
  for (const owner of ['apps/cli','packages/schedule/schedule','packages/gis/agent-planning',
    'packages/gis/data-workspace','packages/preset/gis-context-bridge']) {
    const dir = join(owner,'lib')
    for (const name of readdirSync(join(repo,dir)).sort()) {
      if (name.endsWith('.js')) files.push(join(dir,name))
    }
  }
  return sha(JSON.stringify(files.map(file=>[file,sha(readFileSync(join(repo,file)))])))
}

/**
 * @param root - Private evidence directory.
 * @param auth - Local proxy grant, batch broker and verified release paths from the isolated launcher.
 * @param sandboxMode - Scenario sandbox, defaulting to L1_BWRAP.
 * @param hostPatch - Optional private CLI overlay for trusted test fixtures.
 * @returns Web command and allowlisted instance environment.
 */
export function webLaunch(root,auth,sandboxMode = 'L1_BWRAP',hostPatch) {
  if (!['L1_BWRAP','L1_OCI'].includes(sandboxMode)) throw new Error('SANDBOX_MODE')
  const {launch} = auth
  if (launch && (launch.cliProfile !== liveProfile || auth.model !== model ||
      launch.semanticQaEnabled !== (auth.semanticQa !== undefined))) throw new Error('WEB_LAUNCH')
  if (auth.semanticQa !== undefined && !launch) throw new Error('VISION_POLICY')
  const vision = launch && visionPolicy({GIS_E2E_V14:launch.verified ? '1' : undefined,
    GIS_MAP_SEMANTIC_QA:auth.semanticQa},auth.model,launch)
  const ws = join(root,'work')
  const {PATH,HOME,TMPDIR} = process.env
  const env = {PATH,HOME:auth.mode === 'replay' || hostPatch ? join(root,'home') : HOME,TMPDIR,
    ...deploymentEnv(auth.deployment ?? {},resolve(root)),...vision?.env,DSH_HOME:join(root,'home'),DSH_TELEMETRY_DISABLED:'1',
    DSH_FS_READ_ROOTS:ws,GIS_WORKSPACE_ROOT:ws,GIS_SANDBOX_MODE:sandboxMode,
    GIS_SESSION_TOKEN:auth.token,DEEPSEEK_BASE_URL:'http://127.0.0.1:'+auth.port}
  const runtime = auth.runtime ?? repo
  const args = ['--no-global-search-paths','--import',join(runtime,'packages/gis/launcher-core/lib/bridge.js'),
    join(runtime,'apps/cli/lib/bin.js'),'--profile',liveProfile,
    ...(auth.runtime ? ['--patch',join(root,'packs.yml')] : []),
    ...(auth.mode === 'replay' && auth.packPatch ? ['--patch',auth.packPatch] : []),
    ...(hostPatch ? ['--patch',hostPatch] : []),
    '--patch',join(repo,'apps/web/tests/pin-browse-picker.overlay.yml'),'--patch',join(root,'overlay.json'),
    '--host','127.0.0.1','--no-open','--port','0']
  return {args,env,ws}
}

/** @param attempts - Ordered exchanges from one turn. @returns Calls with a successful, executed Host result. */
export function executedTools(attempts) {
  return [...toolOutcomes(attempts)].filter(([,outcome])=>outcome === 'executed').map(([id])=>id)
}

function replayStream(reply,terminal,id) {
  const events = [{type:'message_start',message:{id,role:'assistant',type:'message',model,content:[],usage:{input_tokens:0,output_tokens:0}}}]
  const block = (index,content_block,delta)=>events.push({type:'content_block_start',index,content_block},
    {type:'content_block_delta',index,delta},{type:'content_block_stop',index})
  if (terminal) {
    assert(typeof reply?.text === 'string' && reply.text.trim() && reply.toolCalls === undefined,'REPLAY_TEXT')
    block(0,{type:'text',text:''},{type:'text_delta',text:reply.text})
  } else {
    assert(Array.isArray(reply?.toolCalls) && reply.toolCalls.length && reply.text === undefined,'REPLAY_TOOL_CALLS')
    for (const [index,{name,input}] of reply.toolCalls.entries()) {
      assert(typeof name === 'string' && name && input && typeof input === 'object' && !Array.isArray(input),'REPLAY_TOOL_CALL')
      const wire = new ToolNames([{name}],[]).encode(name)
      block(index,{type:'tool_use',id:`${id}_${index+1}`,name:wire,input:{}},
        {type:'input_json_delta',partial_json:JSON.stringify(input)})
    }
  }
  events.push({type:'message_delta',delta:{stop_reason:terminal ? 'end_turn' : 'tool_use'},usage:{output_tokens:0}},
    {type:'message_stop'})
  return events.map(event=>`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('')
}

/**
 * @param root - Existing private run directory. After auth(), stage scenario inputs in its new work/ directory.
 * @param options - Ordered turns, optional Session 2 grant, trusted local GIS pack patch and caller-owned batch broker.
 * Each turn has a prompt and replies. Non-final replies specify {toolCalls:[{name,input}]} using canonical
 * tool names. The final reply specifies {text}. A reply can be a synchronous function of the actual Messages
 * request, for example to build the next call from genuine Host tool results. An empty script allows UI-only runs.
 * @returns A single-run adapter. auth() starts a local provider, send() registers/polls UI turns, and close()
 * releases the endpoint and its private broker. Observations have mode 'replay' and read native state from the Host log.
 */
export function createReplayAdapter(root,{turns = [],session2 = false,packPatch,brokerPath} = {}) {
  root = realpathSync(root)
  const script = turns.map(({prompt,replies})=>{
    assert(typeof prompt === 'string' && prompt.trim() && Array.isArray(replies) && replies.length,'REPLAY_TURN')
    return {promptHash:sha(prompt.trim()),replies:[...replies]}
  })
  const patch = packPatch === undefined ? undefined : realpathSync(packPatch)
  const token = randomBytes(32).toString('base64url')
  const attempts = [], requests = new Set()
  let cursor, index = -1, pending = false, failure, opening, closing, broker

  function observation() {
    return webTurn(attempts,cursor)
  }

  async function respond(req,res) {
    const fail = (status,error)=>res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify({error}))
    if (req.method !== 'POST' || req.url !== '/v1/messages') return fail(404,'REPLAY_ROUTE')
    if (req.headers.authorization !== 'Bearer '+token) return fail(401,'REPLAY_AUTH')
    const requestId = req.headers['x-deepseek-harness-request-id']
    const sessionId = req.headers['x-deepseek-harness-session-id']
    if (!cursor || sessionId !== cursor.sessionId) return fail(409,'REPLAY_SESSION')
    if (pending || typeof requestId !== 'string' || !identifier.test(requestId) || requests.has(requestId)) {
      return fail(409,'REPLAY_REQUEST_ID')
    }
    if (failure || closing) return fail(409,'REPLAY_INACTIVE')
    pending = true
    let stage = 'request body'
    try {
      let size = 0
      const chunks = []
      for await (const chunk of req) {
        size += chunk.length
        assert(size <= 32 * 1024 * 1024,'REPLAY_REQUEST_SIZE')
        chunks.push(chunk)
      }
      assert(!closing && !res.destroyed,'REPLAY_INTERRUPTED')
      const {request,item,userHashes,latestToolCallIds} = webRequest(Buffer.concat(chunks).toString('utf8'),true)
      const payload = JSON.parse(request)
      assert(payload.model === model && payload.stream === true,'REPLAY_MESSAGES')
      const {attempts:current,reply} = observation()
      const prior = current.at(-1)
      stage = prior ? 'tool continuation' : 'turn prompt'
      assert(!reply,'REPLAY_UNEXPECTED_REQUEST')
      if (prior) {
        // The Messages provider can put workspace context after the Host tool result.
        assert(prior.calls.every(id=>item.results.some(result=>result.toolCallId === id)),'REPLAY_TOOL_RESULTS')
      } else {
        assert(userHashes.includes(cursor.promptHash) && latestToolCallIds.length === 0,'REPLAY_PROMPT')
      }
      const {replies} = script[index]
      const step = replies[current.length]
      stage = `scripted response ${index+1}.${current.length+1}`
      const raw = replayStream(typeof step === 'function' ? step(payload) : step,
        current.length === replies.length-1,`replay_${index+1}_${current.length+1}`)
      const result = webReply(raw)
      requests.add(requestId)
      attempts.push({...item,...result,requestId,sessionId,turnIndex:cursor.turnIndex,status:200})
      res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store','x-request-id':requestId}).end(raw)
    } catch (_invalidReplay) {
      // Use only fixed diagnostics from this endpoint. Script errors may include request content.
      failure = Object.assign(new Error('Replay exchange failed at '+stage),{code:'REPLAY_EXCHANGE'})
      if (!res.destroyed) fail(400,failure.code)
    } finally { pending = false }
  }

  const server = createServer({requestTimeout:30000,headersTimeout:10000},respond)
  return {
    auth() {
      assert(!closing,'REPLAY_CLOSED')
      return opening ??= (async()=>{
        mkdirSync(join(root,'work'),{mode:0o700})
        mkdirSync(join(root,'home'),{mode:0o700})
        if (brokerPath === undefined) broker = mkdtempSync(join(realpathSync(tmpdir()),'gis-web-broker-'))
        server.listen(0,'127.0.0.1')
        await once(server,'listening')
        return Object.freeze({mode:'replay',model,token,port:server.address().port,session2,packPatch:patch,
          deployment:Object.freeze({GIS_RESOURCE_BROKER_DB:brokerPath ?? join(broker,'resource.sqlite')})})
      })()
    },
    async send(body) {
      assert(server.listening && !closing,'REPLAY_INACTIVE')
      if (failure) throw failure
      if (body.beginTurn) {
        const {sessionId,turnIndex,prompt,session2:nextSession} = body.beginTurn
        const next = script[index+1]
        assert(typeof sessionId === 'string' && identifier.test(sessionId) && Number.isSafeInteger(turnIndex) &&
          typeof prompt === 'string' && next?.promptHash === sha(prompt.trim()),'REPLAY_TURN')
        const prior = cursor
        const native = prior && await readLiveTurn(root,prior)
        assert(!closing && cursor === prior && (!prior || native?.settled),'REPLAY_PRIOR_TURN')
        if (failure) throw failure
        const transition = sessionTransition(cursor,{sessionId,turnIndex,session2:nextSession},
          {enabled:session2,pending:Number(pending),reply:cursor && observation().reply,native})
        cursor = {sessionId,turnIndex,sessionNumber:transition ? 2 : cursor?.sessionNumber ?? 1,
          promptHash:next.promptHash,previous:new Set(requests)}
        index++
        return {sessionId,turnIndex}
      }
      assert(cursor && body.sessionId === cursor.sessionId && body.turnIndex === cursor.turnIndex,'TURN_CURSOR')
      return {mode:'replay',...structuredClone(observation()),pending,native:await readLiveTurn(root,cursor)}
    },
    close() {
      return closing ??= (async()=>{
        try {
          if (opening) await Promise.allSettled([opening])
          if (server.listening) {
            const closed = new Promise((resolve,reject)=>server.close(error=>error ? reject(error) : resolve()))
            server.closeAllConnections()
            await closed
          }
        } finally { if (broker) await rm(broker,{recursive:true,force:true}) }
      })()
    },
  }
}

async function within(signal,action) {
  signal.throwIfAborted()
  let listener
  try {
    const cancelled = new Promise((_,reject)=>{
      listener = addAbortListener(signal,()=>reject(signal.reason))
    })
    return await Promise.race([cancelled,Promise.resolve().then(action)])
  } finally { listener[Symbol.dispose]() }
}

async function until(signal,observe) {
  for (;;) {
    const result = await within(signal,observe)
    if (result) return result
    await delay(200,null,{signal})
  }
}

/** @param page - Chromium page with an explicit viewport. @param path - New private PNG destination.
 * @param signal - Optional caller cancellation, combined with a 15-second capture deadline.
 * @param viewport - Expected CSS dimensions, defaulting to the configured page viewport.
 */
export async function stableScreenshot(page,path,signal,viewport = page.viewportSize()) {
  const expected = resolveViewport(viewport)
  assert.deepEqual(page.viewportSize(),expected,'SCREENSHOT_VIEWPORT')
  const deadline = AbortSignal.timeout(15000)
  signal = signal ? AbortSignal.any([signal,deadline]) : deadline
  await within(signal,()=>page.evaluate(()=>document.fonts.ready.then(()=>undefined)))
  let previous
  await until(signal,async()=>{
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
    signal.throwIfAborted()
    const frame = await page.screenshot({type:'png',animations:'disabled',caret:'hide',scale:'css'})
    assert(Buffer.isBuffer(frame) && frame.length > 45 && frame.subarray(0,8).toString('hex') === '89504e470d0a1a0a' &&
      frame.readUInt32BE(8) === 13 && frame.toString('ascii',12,16) === 'IHDR' &&
      frame.subarray(-12).toString('hex') === '0000000049454e44ae426082','SCREENSHOT_PNG')
    assert.deepEqual({width:frame.readUInt32BE(16),height:frame.readUInt32BE(20)},expected,'SCREENSHOT_DIMENSIONS')
    const stable = previous?.equals(frame)
    previous = frame
    return stable
  })
  signal.throwIfAborted()
  writeFileSync(path,previous,{mode:0o600,flag:'wx'})
}

/** @param page - Active GIS Web page. @param spec - File, expected hash/fids and optional map selection action.
 * @param signal - Deadline for preview and attachment. @returns Safe selection evidence.
 */
export async function attachSelection(page,{file,hash,fids,select,beforeAttach},signal) {
  return within(signal,async()=>{
    const col = page.locator('[data-rightbar-col]')
    const expand = page.locator('[data-sidebar-right-expand]')
    if (await expand.isVisible()) await expand.click()
    const guide = col.locator('[data-sidebar-right-guide-entry="files"]')
    if (await guide.isVisible()) await guide.click()
    await col.locator('[data-files-entry="file"]').getByRole('button',{name:file,exact:true}).click()
    const pane = col.getByTestId('gis-preview')
    await pane.getByTestId('gis-map-stage').locator('canvas').waitFor()
    if (select) await select(pane)
    else {
      assert.equal(fids.length,1,'The vector attribute table selects one feature')
      await pane.getByTestId('gis-attr-row-'+fids[0]).click()
    }
    await pane.getByTestId('gis-map-feature').waitFor()
    if (beforeAttach) await beforeAttach(pane)
    signal.throwIfAborted()
    const [mint] = await Promise.all([
      page.waitForResponse(r=>new URL(r.url()).pathname.endsWith('/mintSelection')),
      pane.getByTestId('gis-attach-selection').click(),
    ])
    const intent = mint.request().postDataJSON().payload.args.intent
    const receipt = (await mint.json()).result.value
    assert.equal(receipt.ok,true)
    assert.equal(intent.sha256,hash)
    assert.deepEqual(intent.fids,fids)
    assert(Number.isSafeInteger(receipt.expiresAt) && receipt.expiresAt > Date.now(),'Selection receipt expired')
    await pane.getByText(/^(已添加到输入框|Added to draft)$/iu).waitFor()
    return {hash,fids,expiresAt:receipt.expiresAt}
  })
}

const approvalKeys = ['graphDigest','paramsDigest','assetSnapshotDigest','budgetDigest','revision','leaseGeneration']

/** @param text - Visible approval card text. @param review - Review values from the current tool call.
 * @returns Whether the card displays all six values from that call.
 */
export function reviewMatches(text,review) {
  return approvalKeys.every(key=>{
    const token = text.match(new RegExp('\\b'+key+'\\s+([0-9a-f]+)\\b','u'))?.[1]
    return token !== undefined && token === String(review[key])
  })
}

const extensionActions = ['author','setEnabled','rollback','revoke','uninstall']
const extensionIdPattern = /^[a-z][a-z0-9_-]{0,95}$/u
const sha256 = value=>typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)

function extensionTarget({action,extensionId,expectedSnapshotId,removesSelection}) {
  return extensionActions.includes(action) && typeof extensionId === 'string' && extensionIdPattern.test(extensionId) &&
    (action !== 'uninstall' || sha256(expectedSnapshotId) && removesSelection === true)
}

function extensionReason(text,prefix) {
  if (typeof text !== 'string' || !text.startsWith(prefix)) return
  try {
    const value = JSON.parse(text.slice(prefix.length))
    if (value && sha256(value.binding)) return value
  } catch (_malformedReason) { return }
}

/** @param text - Approval card headline. @param request - Pending native approval audit record.
 * @param call - The correlated native tool call. @param expected - Explicit scenario action and extension ID.
 * @returns Bound approval metadata when the localized card and native request agree with the exact call.
 */
export function extensionApprovalMatches(text,request,call,expected) {
  const {action,extensionId} = expected
  if (!extensionTarget(expected)) return
  const author = action === 'author'
  const name = author ? 'gis_extension_author' : 'gis_extension_manage'
  const args = call?.arguments
  if (request?.outcome || request?.toolName !== name || call?.name !== name || request.callId !== call.toolCallId ||
      args?.extension_id !== extensionId || (!author && args.action !== action)) return
  const en = 'GIS extension '+action+' '+extensionId+' — approve '+(author ? 'sign and enable' : action)+'? '
  const zh = '是否批准 GIS 扩展 '+extensionId+' 的'+(author ? '签名并启用' : action)+'操作？'
  const details = extensionReason(request.reason,en)
  if (!details || !isDeepStrictEqual(details,extensionReason(text,en) ?? extensionReason(text,zh))) return
  const {binding,expectedSnapshotId,...target} = details
  if (author) {
    if (expectedSnapshotId !== null && !sha256(expectedSnapshotId)) return
    if (target.kind !== args.candidate?.kind || typeof target.kind !== 'string' ||
        target.version !== args.version || typeof target.version !== 'string' || Object.keys(target).length !== 6 ||
        !['candidateDigest','descriptor_sha256','payload_sha256','keyFingerprint'].every(key=>sha256(target[key]))) return
  } else {
    if (!sha256(expectedSnapshotId) || expectedSnapshotId !== args.expectedSnapshotId) return
    if (action === 'uninstall' && (expectedSnapshotId !== expected.expectedSnapshotId ||
        !isDeepStrictEqual(target,{removesSelection:true}))) return
    if (action === 'revoke' && !isDeepStrictEqual(target,{irreversible:true})) return
    if (action === 'setEnabled' && (typeof args.enabled !== 'boolean' || !isDeepStrictEqual(target,{enabled:args.enabled}))) return
    if (action === 'rollback' && (Object.keys(target).length !== 1 || !sha256(target.snapshotId) ||
        (args.snapshotId !== undefined && target.snapshotId !== args.snapshotId))) return
  }
  return {binding,expectedSnapshotId,...target}
}

/** @param saveEntries - Persist the current click receipts after each click and observed outcome.
 * @returns A recorder scoped to one Web run, including workflow calls without a native request ID.
 */
export function approvalRecorder(saveEntries) {
  const approvals = new Map()
  return entry=>{
    const key = JSON.stringify([entry.sessionId,entry.turnIndex,entry.toolCallId,entry.approvalRequestId])
    approvals.set(key,{...entry,actor:WEB_ACTOR,approvalActor:WEB_ACTOR,method:'automated-ui-click'})
    saveEntries([...approvals.values()])
  }
}

async function answerApproval(conversation,approval,readTurn,signal,recordApproval) {
  const extension = typeof approval === 'object'
  const decision = extension ? approval.decision : approval
  assert(['allow','deny'].includes(decision),'APPROVAL_DECISION')
  const candidate = conversation.locator('[data-approval-key]:visible')
  const match = await until(signal,async()=>{
    const turn = await readTurn()
    if (turn.reply) throw new Error('APPROVAL_MISSING')
    if (await candidate.count() !== 1) return
    const key = await candidate.getAttribute('data-approval-key')
    if (extension) {
      const text = await candidate.locator('[data-approval-scroll] > div').first().innerText()
      const matches = (turn.native?.approvals ?? []).flatMap(request=>{
        const call = turn.native.toolCalls.find(item=>item.toolCallId === request.callId)
        const details = extensionApprovalMatches(text,request,call,approval)
        return details ? [{key,toolCallId:call.toolCallId,approvalRequestId:request.id,toolName:call.name,details}] : []
      })
      if (matches.length === 1) return matches[0]
      return
    }
    const text = await candidate.innerText()
    const outcomes = toolOutcomes(turn.attempts)
    const pending = turn.attempts.flatMap(a=>a.approvals ?? [])
      .filter(review=>!outcomes.has(review.toolCallId) && reviewMatches(text,review))
    if (pending.length === 1) return {key,toolCallId:pending[0].toolCallId,toolName:'gis.workflow.approve',details:pending[0]}
  })
  const {key,toolCallId} = match
  assert.match(key,/^approval:\d+$/u)
  const card = conversation.locator('[data-approval-key='+JSON.stringify(key)+']')
  const name = decision === 'allow' ? /^(Allow once|允许一次)$/iu : /^(Deny|Reject|拒绝)$/iu
  await within(signal,()=>card.getByRole('button',{name}).click())
  recordApproval({...match,decision})
  await within(signal,()=>card.waitFor({state:'hidden'}))
  await until(signal,async()=>{
    const turn = await readTurn()
    if (extension) {
      const outcome = turn.native?.approvals.find(request=>request.id === match.approvalRequestId)?.outcome
      if (!outcome && !turn.native?.reason) return
      recordApproval({...match,decision,outcome})
      assert.equal(outcome,decision === 'allow' ? 'allowed-once' : 'rejected','Host approval result')
      return true
    }
    const outcome = toolOutcomes(turn.attempts).get(toolCallId)
    if (!outcome && !turn.reply) return
    recordApproval({...match,decision,outcome})
    assert.equal(outcome,decision === 'allow' ? 'executed' : 'refused','Host approval result')
    return true
  })
  return toolCallId
}

/** @param first - Native calls in Session 1, in order. @param second - Native calls in the clean Session 2.
 * @returns Evidence of publication, verified discovery and sandbox execution of the same signed operator.
 */
export function session2Operator(first,second) {
  const receipt = call=>call.result?.isError === false && call.result.receipt
  for (const author of first) {
    if (author.name !== 'gis_extension_author' || author.arguments?.candidate?.kind !== 'operator') continue
    const published = receipt(author)
    const row = published?.readback
    if (published?.success !== true || row?.publication !== 'published' || row.accepted !== true || row.enabled !== true ||
        !sha256(row.snapshot_id) || !sha256(row.manifest_sha256) || row.extension_id !== author.arguments.extension_id ||
        typeof row.extension_id !== 'string' || !extensionIdPattern.test(row.extension_id)) continue
    const matches = item=>item.snapshot_id === row.snapshot_id && item.manifest_sha256 === row.manifest_sha256
    let discovery
    for (const call of second) {
      const result = receipt(call)
      if (call.name === 'gis_discover_capabilities' && result?.status === 'OK' &&
          result.approvedExtensions?.status === 'verified' && Array.isArray(result.approvedExtensions.items) &&
          result.approvedExtensions.items.some(item=>
            item.kind === 'operator' && item.id === row.extension_id && matches(item))) discovery = call
      if (discovery && call.name === 'gis_extension_run_operator' && result?.extension_id === row.extension_id &&
          matches(result) && result.sandbox?.backend === 'L1_BWRAP' && result.sandbox.network === 'none' && result.sandbox.exitCode === 0 &&
          result.sandbox.readback_verified === true) {
        return {extensionId:row.extension_id,snapshotId:row.snapshot_id,manifestSha256:row.manifest_sha256,
          authorCallId:author.toolCallId,discoveryCallId:discovery.toolCallId,operatorCallId:call.toolCallId}
      }
    }
  }
  throw new Error('SESSION_2_OPERATOR')
}

function sessionSteps(page,host,auth,scenario,sessionSignal,snap,recordApproval,recordTurn) {
  const conversation = page.locator('[data-conversation-session]:visible')
  const composer = conversation.locator('[data-composer-input][contenteditable="true"]').first()
  const userTurns = conversation.locator('[data-chat-flow-kind="user"][data-chat-turn]')
  const visibleApprovals = conversation.locator('[data-approval-key]:visible')
  let sent = 0, sessionId, active = false, attached, lastCursor, session2Started = false, enteringSession2 = false
  return {
    page,
    signal:sessionSignal,
    snap,
    async attach(spec) {
      assert(!active && !enteringSession2,'SELECTION_BEFORE_SESSION_2_TURN_1')
      attached = await attachSelection(page,spec,sessionSignal)
      return attached
    },
    async newSession() {
      assert(auth.session2 === true && !session2Started && !active && lastCursor && !attached,'SESSION_2_ENTRY')
      active = true
      try {
        return await within(sessionSignal,async()=>{
          const previous = await host.send(lastCursor)
          assert(await conversation.getAttribute('data-conversation-session') === sessionId &&
            !previous.pending && previous.reply && previous.native?.settled &&
            previous.native.pendingToolCalls === 0 && previous.native.pendingApprovals === 0 &&
            await visibleApprovals.count() === 0,'SESSION_2_PRIOR_TURN')
          const button = page.getByRole('button',{name:/^(在“work”中新建会话|New session in work)$/u})
          await page.locator('[data-row-key^="workspace:"]')
            .filter({has:page.getByText('work',{exact:true})}).hover()
          const [created] = await Promise.all([page.waitForResponse('**/api/session/create'),button.click()])
          const {result} = await created.json()
          const next = result?.value?.sessionId
          assert(result?.ok === true && typeof next === 'string' && next && next !== sessionId,'SESSION_2_ID')
          await until(sessionSignal,async()=>await conversation.getAttribute('data-conversation-session') === next)
          await composer.waitFor()
          assert(await userTurns.count() === 0 && await visibleApprovals.count() === 0 &&
            !(await composer.innerText()).trim(),'SESSION_2_RESET')
          sessionId = next
          session2Started = enteringSession2 = true
          return next
        })
      } finally { active = false }
    },
    async turn(prompt,{approval,beforeSend,hostResult} = {}) {
      assert(!active && sent < scenario.maxTurns && typeof prompt === 'string' && prompt.trim(),'TURN_LIMIT_OR_PROMPT')
      active = true
      try {
        const signal = AbortSignal.any([sessionSignal,AbortSignal.timeout(scenario.turnTimeoutMs)])
        return await within(signal,async()=>{
          const current = await conversation.getAttribute('data-conversation-session')
          sessionId ??= current
          assert(sessionId && current === sessionId,'SESSION_CHANGED')
          const previous = await userTurns.evaluateAll(rows=>Math.max(0,...rows.map(row=>Number(row.dataset.chatTurn))))
          const turnIndex = previous+1
          if (enteringSession2) assert(turnIndex === 1 && !(await composer.innerText()).trim() && !attached,'SESSION_2_RESET')
          await composer.click()
          await page.keyboard.insertText(prompt)
          if (beforeSend) await beforeSend()
          signal.throwIfAborted()
          if (attached) assert(attached.expiresAt > Date.now(),'Selection receipt expired')
          if (enteringSession2) assert.equal((await composer.innerText()).trim(),prompt.trim(),'SESSION_2_PROMPT')
          const cursor = await host.send({beginTurn:{sessionId,turnIndex,prompt,...(enteringSession2 && {session2:true})}})
          signal.throwIfAborted()
          await composer.press('Enter')
          sent++
          attached = undefined
          enteringSession2 = false
          const readTurn = async()=>{
            assert.equal(await conversation.getAttribute('data-conversation-session'),sessionId,'SESSION_CHANGED')
            return host.send(cursor)
          }
          const approvedCall = approval && await answerApproval(conversation,approval,readTurn,signal,
            entry=>recordApproval({...entry,sessionId,turnIndex}))
          const observation = await until(signal,async()=>{
            const turn = await readTurn()
            if (turn.native?.reason && !turn.native.settled) throw new Error('SESSION_TURN_FAILED')
            return !turn.pending && turn.reply && turn.native?.settled ? turn : undefined
          })
          await conversation.locator('[data-turn-tail="'+turnIndex+'"][data-actions-reveal]').waitFor({state:'attached'})
          recordTurn(sessionId,observation.native.toolCalls)
          if (hostResult) await hostResult({page,cursor,observation,toolCallId:approvedCall,signal})
          lastCursor = cursor
          return observation
        })
      } finally { active = false }
    },
  }
}

async function setupPage(page,url,ws) {
  const button = (name,scope=page)=>scope.getByRole('button',{name,exact:true})
  await page.goto(url,{waitUntil:'load'})
  const welcome = page.getByRole('dialog',{name:'预览版说明',exact:true})
  await button('继续',welcome).click()
  const error = page.getByRole('alert')
  await welcome.filter({hasNot:error}).waitFor({state:'detached'})
  if (await welcome.isVisible()) throw new Error('WEB_WELCOME_ACKNOWLEDGEMENT_FAILED')
  await button('添加工作区').click()
  const picker = page.getByRole('dialog',{name:'选择工作区目录'})
  await button('编辑路径',picker).click()
  const input = picker.getByRole('textbox',{name:'编辑路径'})
  await input.fill(ws)
  await input.press('Enter')
  await input.waitFor({state:'hidden'})
  await button('打开',picker).click()
  await picker.waitFor({state:'hidden'})
  await button('选择工作区').click()
  await page.getByRole('menuitem',{name:'work',exact:true}).click()
  await page.locator('[data-conversation-session]:visible [data-composer-input]').first().waitFor()
}

function stationSmoke(ws,enableTools,store) {
  const features = [1,2,3].map(id=>({type:'Feature',id,geometry:{type:'Point',coordinates:[116+id/10,39+id/10]},
    properties:{site:'Station-'+id,samples:10+id}}))
  save(join(ws,'stations.geojson'),{type:'FeatureCollection',features})
  const hash = sha(readFileSync(join(ws,'stations.geojson')))
  return async ({attach,turn,snap,page})=>{
    const selection = enableTools ? undefined : await attach({file:'stations.geojson',hash,fids:['2'],beforeAttach:()=>snap('feature')})
    if (selection) store('selection',selection)
    const prompt = enableTools
      ? process.env.GIS_E2E_PROMPT?.trim() || '请使用工作区工具核实 stations.geojson 的文件大小和 SHA-256 摘要。'
      : '只读取本轮附加的 GIS 预览选择数据。不要调用工具，只输出所选要素的 fid 和 samples 两个整数构成的 JSON 对象，键名 fid 和 samples。禁止解释和 Markdown。'
    const {attempts,reply} = await turn(prompt,{beforeSend:()=>snap(enableTools ? 'prompt' : 'attached')})
    const browser = page.context().browser().version()
    if (enableTools) {
      const completed = executedTools(attempts)
      const outcomes = [...toolOutcomes(attempts)]
      store('facts',{completed,outcomes,browser})
      assert(completed.length,'No executed tool success')
    } else {
      const response = attempts.find(a=>a.selection)
      assert(response?.workspace?.includes('stations.geojson') && response.selection.includes('Station-2'))
      const observed = JSON.parse(reply.text)
      const facts = {fid:2,samples:features[1].properties.samples}
      assert.deepEqual(observed,facts)
      store('facts',{hash,selection,facts,observed,zeroDeviation:true,browser})
    }
    await snap('answer')
  }
}

/** @param text - Operator-owned JSON array of prompts and optional per-turn extension approvals.
 * @param session2 - Explicit launch grant for a single Session 2 marker.
 * @returns Web scenario callback with the prompts passed verbatim to the composer.
 */
export function webTurnPlan(text,session2) {
  const steps = JSON.parse(text)
  assert(Array.isArray(steps) && steps.length > 0 && steps.length <= 15,'WEB_TURNS')
  let transitions = 0
  for (const [index,step] of steps.entries()) {
    assert(typeof step?.prompt === 'string' && step.prompt.trim(),'WEB_TURN_PROMPT')
    if (step.session !== undefined) {
      assert(session2 && step.session === 2 && index > 0 && ++transitions === 1,'SESSION_2_ENTRY')
    }
    if (step.approval !== undefined) {
      assert(extensionTarget(step.approval ?? {}) && ['allow','deny'].includes(step.approval.decision),'EXTENSION_APPROVAL_SPEC')
    }
  }
  assert(transitions === (session2 ? 1 : 0),'SESSION_2_ENTRY')
  return async ({newSession,turn,snap})=>{
    for (const [index,{prompt,session,approval}] of steps.entries()) {
      if (session === 2) await newSession()
      const observation = await turn(prompt,{approval})
      assert(observation.native.toolCalls.some(call=>call.result),'No Host tool result')
      await snap('answer-'+(index+1))
    }
  }
}

/** @param root - Private evidence directory. @param host - Open live host or replay adapter for this root.
 * @param enableTools - Whether the smoke expects a real tool result. @param scenario - Optional Web steps, signal and limits.
 * Set chromiumPath or GIS_E2E_CHROMIUM for a specific browser and viewport or GIS_E2E_VIEWPORT for its CSS dimensions.
 * A trusted test scenario may supply a local hostPatch for fixture plugins.
 * A scenario run receives attach, turn, newSession, snap, page and signal. A turn can wait for a scenario-specific
 * Host result after the assistant reply. Optional captureWebP runs after the stable PNG under the session deadline.
 */
export async function runWeb(root,host,enableTools,scenario = {}) {
  let browser,launching,child,exit
  const webExit = {}
  try {
    const {maxTurns = 12,turnTimeoutMs = 120000,sessionTimeoutMs = 900000,sandboxMode,run,captureWebP} = scenario
    if (!Number.isSafeInteger(maxTurns) || maxTurns < 1 || maxTurns > 15 ||
        ![turnTimeoutMs,sessionTimeoutMs].every(n=>Number.isSafeInteger(n) && n > 0 && n <= 2_147_483_647)) throw new Error('SESSION_LIMITS')
    const deadline = AbortSignal.timeout(sessionTimeoutMs)
    const signal = scenario.signal ? AbortSignal.any([deadline,scenario.signal]) : deadline
    signal.throwIfAborted()
    const {chromium} = createRequire(join(repo,'apps/web/package.json'))('playwright')
    const viewport = resolveViewport(scenario.viewport ?? process.env.GIS_E2E_VIEWPORT)
    const executablePath = resolveChromiumPath(chromium,scenario.chromiumPath)
    const auth = typeof host.auth === 'function' ? await within(signal,()=>host.auth()) : host.auth
    const {args,env,ws} = webLaunch(root,auth,sandboxMode,scenario.hostPatch)
    if (scenario.captureMapComparison && env.GIS_MAP_SEMANTIC_QA) env.GIS_E2E_MAP_CAPTURE = '1'
    const store = (file,data)=>save(join(root,file+'.json'),data)
    const recordApproval = approvalRecorder(entries=>store('web-approvals',entries))
    const drive = run ?? stationSmoke(ws,enableTools,store)
    store('overlay',[{id:'llm-deepseek',config:{apiKeyEnv:'GIS_SESSION_TOKEN',baseURL:env.DEEPSEEK_BASE_URL,visionMode:'inline-only'}},
      {id:'agent-default-model',config:{provider:'deepseek-official',model}},
      ...(auth.mode === 'replay' ? [
        {id:'session-title-llm',disabled:true},
        {id:'gis-workflow-dag-host',
          config:{databasePath:join(root,'home','gis-workflow.sqlite'),releaseDigest:replayReleaseDigest()}},
      ] : []),
      ...['llm-deepseek-account','llm-pi-ai'].map(id=>({id,disabled:true})),
      {id:'session-persistence-jsonl',config:{root:join(root,'home','sessions'),compression:'none'}},
      {id:'sandbox-policy',config:{mode:'workspace-write',workspaceRoot:ws}},{id:'fs-sandbox',config:{cwd:ws}}])
    child = spawn(process.execPath,args,{env,cwd:ws,stdio:'pipe'})
    exit = once(child,'close')
    // A failed spawn also rejects the startup wait, which owns the eventual exit.
    void exit.catch(()=>{})
    let output = ''
    for (const stream of [child.stdout,child.stderr]) stream.on('data',data=>{output=(output+data).slice(-65536)})
    const startup = AbortSignal.any([signal,AbortSignal.timeout(30000)])
    const url = await until(startup,()=>{
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) throw new Error('Host startup failed')
      return output.match(/http:\/\/127\.0\.0\.1:\d+\/\?token=[^\s]+/)?.[0]
    })
    store('auth',{port:Number(new URL(url).port),proxyPort:auth.port,pid:child.pid,clickActor:WEB_ACTOR,
      approvalActor:WEB_ACTOR,...(auth.mode === 'replay' && {mode:'replay'})})
    launching = chromium.launch({chromiumSandbox:true,env:{PATH:env.PATH,HOME:env.HOME,TMPDIR:env.TMPDIR},timeout:10000,
      executablePath,args:['--disable-background-networking','--disable-dev-shm-usage','--disable-sync']})
    browser = await within(signal,()=>launching)
    await within(signal,async()=>{
      const page = await browser.newPage({locale:'zh-CN',viewport,serviceWorkers:'block'})
      page.setDefaultTimeout(10000)
      await page.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1'?route.continue():route.abort())
      const snap = async(name,{animated = false} = {})=>{
        assert.match(name,/^[a-z0-9_-]+$/iu)
        await stableScreenshot(page,join(root,name+'.png'),signal,viewport)
        if (animated && captureWebP) await within(signal,()=>captureWebP({page,signal,path:join(root,name+'.webp')}))
      }
      await setupPage(page,url,ws)
      const verifyOperator = auth.session2 && auth.launch?.mountedPacks.includes('gis-pack-geoai-dev')
      const sessions = new Map()
      const recordTurn = (id,calls)=>{
        if (!verifyOperator) return
        if (!sessions.has(id)) sessions.set(id,[])
        sessions.get(id).push(...calls)
      }
      await drive(sessionSteps(page,host,auth,{maxTurns,turnTimeoutMs},signal,snap,recordApproval,recordTurn))
      if (verifyOperator) {
        assert.equal(sessions.size,2,'SESSION_2_ENTRY')
        const [[previousSessionId,first],[sessionId,second]] = sessions
        store('session-2-operator',{previousSessionId,sessionId,...session2Operator(first,second)})
      }
    })
  } catch (error) {
    webExit.timedOut = error.name === 'TimeoutError' || error.cause?.name === 'TimeoutError'
    throw error
  } finally {
    try { await (browser ?? await launching?.catch(()=>undefined))?.close() }
    finally {
      try {
        if (child) {
          child.stdin.end()
          if (child.exitCode === null && child.signalCode === null) {
            await Promise.race([exit,delay(10000,null,{ref:false}).then(()=>child.kill('SIGKILL'))])
          }
          const [code,signal] = await exit
          Object.assign(webExit,{code,signal})
          assert.equal(code,0,'Web Host cleanup')
        }
      } finally { await host.close(webExit) }
    }
  }
}

if (import.meta.main) {
  const root = liveEvidenceRoot()
  const {flags,options} = webCliOptions(process.argv.slice(2))
  const {enableTools,session2} = liveOptions(flags)
  options.sandboxMode = process.env.GIS_SANDBOX_MODE
  for (const [key,name] of Object.entries({
    maxTurns:'GIS_E2E_MAX_TURNS',turnTimeoutMs:'GIS_E2E_TURN_TIMEOUT_MS',sessionTimeoutMs:'GIS_E2E_SESSION_TIMEOUT_MS',
  })) if (process.env[name] !== undefined) options[key] = Number(process.env[name])
  const openHost = isolateLiveHost()
  mkdirSync(root,{mode:0o700})
  const interrupt = new AbortController()
  const stop = ()=>interrupt.abort(new Error('WEB_INTERRUPTED'))
  process.once('SIGINT',stop)
  process.once('SIGTERM',stop)
  try {
    const plan = process.env.GIS_E2E_WEB_TURNS
    if (plan !== undefined || session2) {
      assert(plan && enableTools,'WEB_TURNS_REQUIRE_TOOLS')
      options.run = webTurnPlan(plan,session2)
    }
    const host = await openHost(root,process.env.GIS_TEST_PACKS || '','web',model,flags)
    await runWeb(root,host,enableTools,{...options,signal:interrupt.signal})
  } catch (error) {
    console.error(['CHROMIUM_PATH','CHROMIUM_UNAVAILABLE'].includes(error.code) ? error.message : typeof error.code === 'string' ? error.code :
      /^[A-Z][A-Z0-9_]+$/u.test(error.message) ? error.message : error.name)
    process.exitCode = 1
  } finally {
    process.off('SIGINT',stop)
    process.off('SIGTERM',stop)
  }
}
