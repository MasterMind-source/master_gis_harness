/** Drive the real GIS Web profile with loopback authentication and an in-page directory picker. */
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {addAbortListener,once} from 'node:events'
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {createRequire} from 'node:module'
import {setTimeout as delay} from 'node:timers/promises'
import {isDeepStrictEqual} from 'node:util'
import {deploymentEnv,isolateLiveHost,liveEvidenceRoot,liveOptions,toolOutcomes} from './live-host.mjs'
import {save,sha} from './g8-host.mjs'

/**
 * @param root - Private evidence directory.
 * @param auth - Local proxy grant, batch broker and verified release paths from the isolated launcher.
 * @param sandboxMode - Scenario sandbox, defaulting to L1_BWRAP.
 * @returns Web command and allowlisted instance environment.
 */
export function webLaunch(root,auth,sandboxMode = 'L1_BWRAP') {
  if (!['L1_BWRAP','L1_OCI'].includes(sandboxMode)) throw new Error('SANDBOX_MODE')
  const ws = join(root,'work')
  const {PATH,HOME,TMPDIR} = process.env
  const env = {PATH,HOME,TMPDIR,...deploymentEnv(auth.deployment ?? {},resolve(root)),DSH_HOME:join(root,'home'),DSH_TELEMETRY_DISABLED:'1',
    DSH_FS_READ_ROOTS:ws,GIS_WORKSPACE_ROOT:ws,GIS_SANDBOX_MODE:sandboxMode,
    GIS_SESSION_TOKEN:auth.token,DEEPSEEK_BASE_URL:'http://127.0.0.1:'+auth.port}
  const runtime = auth.runtime ?? resolve(import.meta.dirname,'../..')
  const bridge = auth.runtime ? 'lib/bridge.js' : 'lib/types/bridge.js'
  const args = ['--no-global-search-paths','--import',join(runtime,'packages/gis/launcher-core',bridge),
    join(runtime,'apps/cli/lib/bin.js'),'--profile','gis-core',
    ...(auth.runtime ? ['--patch',join(root,'packs.yml')] : []),
    '--patch',resolve('apps/web/tests/pin-browse-picker.overlay.yml'),'--patch',join(root,'overlay.json'),
    '--host','127.0.0.1','--no-open','--port','0']
  return {args,env,ws}
}

/** @param attempts - Ordered exchanges from one turn. @returns Calls with a successful, executed Host result. */
export function executedTools(attempts) {
  return [...toolOutcomes(attempts)].filter(([,outcome])=>outcome === 'executed').map(([id])=>id)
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

/** @param page - Chromium page at 1440×900. @param path - Private PNG destination.
 * @param signal - Deadline for fonts and two consecutive identical frames.
 */
export async function stableScreenshot(page,path,signal) {
  assert.deepEqual(page.viewportSize(),{width:1440,height:900})
  await within(signal,()=>page.evaluate(()=>document.fonts.ready.then(()=>undefined)))
  let previous
  await until(signal,async()=>{
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))))
    const frame = await page.screenshot({animations:'disabled',caret:'hide',scale:'css'})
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

const extensionActions = ['author','setEnabled','rollback','revoke']
const extensionIdPattern = /^[a-z][a-z0-9_-]{0,95}$/u
const sha256 = value=>typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)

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
  if (!extensionActions.includes(action) || typeof extensionId !== 'string' || !extensionIdPattern.test(extensionId)) return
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
    if (action === 'revoke' && !isDeepStrictEqual(target,{irreversible:true})) return
    if (action === 'setEnabled' && (typeof args.enabled !== 'boolean' || !isDeepStrictEqual(target,{enabled:args.enabled}))) return
    if (action === 'rollback' && (Object.keys(target).length !== 1 || !sha256(target.snapshotId) ||
        (args.snapshotId !== undefined && target.snapshotId !== args.snapshotId))) return
  }
  return {binding,expectedSnapshotId,...target}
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
    if (pending.length === 1) return {key,toolCallId:pending[0].toolCallId}
  })
  const {key,toolCallId} = match
  assert.match(key,/^approval:\d+$/u)
  const card = conversation.locator('[data-approval-key='+JSON.stringify(key)+']')
  const name = decision === 'allow' ? /^(Allow once|允许一次)$/iu : /^(Deny|Reject|拒绝)$/iu
  await within(signal,()=>card.getByRole('button',{name}).click())
  if (extension) recordApproval({...match,decision,actor:'web-runner',method:'automated-ui-click'})
  await within(signal,()=>card.waitFor({state:'hidden'}))
  await until(signal,async()=>{
    const turn = await readTurn()
    if (extension) {
      const outcome = turn.native?.approvals.find(request=>request.id === match.approvalRequestId)?.outcome
      if (!outcome && !turn.native?.reason) return
      recordApproval({...match,decision,outcome,actor:'web-runner',method:'automated-ui-click'})
      assert.equal(outcome,decision === 'allow' ? 'allowed-once' : 'rejected','Host approval result')
      return true
    }
    const outcome = toolOutcomes(turn.attempts).get(toolCallId)
    if (!outcome && !turn.reply) return
    assert.equal(outcome,decision === 'allow' ? 'executed' : 'refused','Host approval result')
    return true
  })
  return toolCallId
}

function sessionSteps(page,host,scenario,sessionSignal,snap,recordApproval) {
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
      assert(host.auth.session2 === true && !session2Started && !active && lastCursor && !attached,'SESSION_2_ENTRY')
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
          await selectFlash(page)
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
          if (hostResult) await hostResult({page,cursor,observation,toolCallId:approvedCall,signal})
          lastCursor = cursor
          return observation
        })
      } finally { active = false }
    },
  }
}

async function selectFlash(page) {
  const flash = '[data-model-id="deepseek-flash"][data-provider-id="deepseek-official"]'
  const trigger = page.locator('[data-conversation-session]:visible button[aria-haspopup="menu"]')
  if (await trigger.locator(flash).isVisible()) return
  await page.getByRole('button',{name:/^(请选择模型|选择模型|Select model)/u}).click()
  const model = page.getByRole('menuitem',{name:/^模型/})
  if (await model.isVisible()) await model.click()
  await page.locator('[role=menuitemradio] '+flash).click()
}

async function setupPage(page,url,ws) {
  const button = (name,scope=page)=>scope.getByRole('button',{name,exact:true})
  await page.goto(url,{waitUntil:'load'})
  const welcome = page.getByRole('dialog',{name:'预览版说明'})
  if (await welcome.waitFor({timeout:3500}).then(()=>true,()=>false)) await button('继续',welcome).click()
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
  await selectFlash(page)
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
      const {action,extensionId,decision} = step.approval ?? {}
      assert(extensionActions.includes(action) && typeof extensionId === 'string' && extensionIdPattern.test(extensionId) &&
        ['allow','deny'].includes(decision),'EXTENSION_APPROVAL_SPEC')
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

/** @param root - Private evidence directory. @param host - Open isolated Web proxy.
 * @param enableTools - Whether the smoke expects a real tool result. @param scenario - Optional Web steps, signal and limits.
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
    const {chromium} = createRequire(resolve('apps/web/package.json'))('playwright')
    const {args,env,ws} = webLaunch(root,host.auth,sandboxMode)
    const store = (file,data)=>save(join(root,file+'.json'),data)
    const approvals = new Map()
    const recordApproval = entry=>{
      approvals.set(entry.approvalRequestId,entry)
      store('web-approvals',[...approvals.values()])
    }
    const drive = run ?? stationSmoke(ws,enableTools,store)
    store('overlay',[{id:'llm-deepseek',config:{apiKeyEnv:'GIS_SESSION_TOKEN',baseURL:env.DEEPSEEK_BASE_URL,visionMode:'inline-only'}},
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
    store('auth',{port:Number(new URL(url).port),proxyPort:Number(new URL(env.DEEPSEEK_BASE_URL).port),pid:child.pid})
    launching = chromium.launch({env:{PATH:env.PATH,HOME:env.HOME,TMPDIR:env.TMPDIR},timeout:10000,
      executablePath:'/usr/bin/chromium-browser',args:['--disable-background-networking','--disable-dev-shm-usage','--disable-sync']})
    browser = await within(signal,()=>launching)
    await within(signal,async()=>{
      const page = await browser.newPage({locale:'zh-CN',viewport:{width:1440,height:900},serviceWorkers:'block'})
      page.setDefaultTimeout(10000)
      await page.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1'?route.continue():route.abort())
      const snap = async(name,{animated = false} = {})=>{
        assert.match(name,/^[a-z0-9_-]+$/iu)
        await stableScreenshot(page,join(root,name+'.png'),signal)
        if (animated && captureWebP) await within(signal,()=>captureWebP({page,signal,path:join(root,name+'.webp')}))
      }
      await setupPage(page,url,ws)
      await drive(sessionSteps(page,host,{maxTurns,turnTimeoutMs},signal,snap,recordApproval))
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
  const flags = process.argv.slice(2)
  const {enableTools,session2} = liveOptions(flags)
  const options = {sandboxMode:process.env.GIS_SANDBOX_MODE}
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
    const host = await openHost(root,process.env.GIS_TEST_PACKS || '','web','deepseek-flash',flags)
    await runWeb(root,host,enableTools,{...options,signal:interrupt.signal})
  } catch (error) {
    console.error(typeof error.code === 'string' ? error.code :
      /^[A-Z][A-Z0-9_]+$/u.test(error.message) ? error.message : error.name)
    process.exitCode = 1
  } finally {
    process.off('SIGINT',stop)
    process.off('SIGTERM',stop)
  }
}
