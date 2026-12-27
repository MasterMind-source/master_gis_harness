/** Browser configuration, keyless Web replay, and isolated live-proxy contracts. */
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash,randomUUID} from 'node:crypto'
import {mkdir,mkdtemp,readFile,readdir,rm,stat,writeFile} from 'node:fs/promises'
import {createRequire} from 'node:module'
import {tmpdir} from 'node:os'
import {delimiter,dirname,join} from 'node:path'
import test from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {crc32,deflateSync} from 'node:zlib'
import {createReplayAdapter,executedTools,extensionApprovalMatches,resolveChromiumPath,resolveViewport,reviewMatches,
  runWeb,stableScreenshot,WEB_VIEWPORTS,webCliOptions,webLaunch,webTurnPlan} from './g8-web.mjs'
import {isolateLiveHost,liveOptions,sessionEvidence,toolOutcomes,webReply,webRequest,webTurn} from './live-host.mjs'
import {projectLiveTurn,readLiveTurn,sessionTransition} from './live-session.mjs'
import {logPath} from '../../packages/session/session-persistence-jsonl/lib/types/format.js'
import {Ledger} from '../../packages/gis/launcher-core/lib/types/ledger.js'
import {ResourceBroker} from '../../packages/gis/sandbox-runner/lib/types/resource-broker.js'

const digest = 'a0123456789bcdef'.repeat(4)

const event = (type,data)=>({type,data})
const startTurn = turn=>event('turn/start',{turn})
const endTurn = turn=>event('turn/end',{turn,reason:{kind:'completed'}})
const toolCall = (callId,name,args)=>event('tool/call',{callId,name,arguments:JSON.stringify(args),turn:1,step:1})
const toolResult = (toolCallId,receipt)=>event('tool/result',{turn:1,step:1,
  message:{toolCallId,isError:false,content:[{type:'text',text:JSON.stringify(receipt)}]}})

test('Web browser flags compose with the original live flags in either value form',()=>{
  const live = ['--enable-tools','--stage-data=/public cache','--stage-layout','assets','--session-2']
  const {flags,options} = webCliOptions(['--chromium=/local browser',...live,'--viewport','narrow'])
  assert.deepEqual(flags,live)
  assert.deepEqual(options,{chromiumPath:'/local browser',viewport:'narrow'})
  assert.equal(liveOptions(flags).stageLayout,'assets')
  assert.deepEqual(webCliOptions(['--chromium','browser','--viewport=1024x768','--','--viewport']),{
    flags:['--','--viewport'],options:{chromiumPath:'browser',viewport:'1024x768'},
  })
  for (const args of [['--chromium'],['--chromium='],['--viewport','--enable-tools'],['--viewport=narrow','--viewport=desktop']]) {
    assert.throws(()=>webCliOptions(args),/WEB_BROWSER_OPTIONS/)
  }
})

test('Chromium resolves explicit, environment, installed Playwright and PATH executables in order',async t=>{
  const {home} = await fixture(t)
  const explicit = join(home,'override browser'), configured = join(home,'env-browser'), bundled = join(home,'bundled')
  const bin = join(home,'bin')
  await mkdir(bin)
  const local = join(bin,process.platform === 'win32' ? 'chromium.exe' : 'chromium-browser')
  for (const file of [explicit,configured,bundled,local]) await writeFile(file,'local executable',{mode:0o700})
  const chromium = {executablePath:()=>bundled}
  const missing = {executablePath:()=>join(home,'missing')}
  const env = {GIS_E2E_CHROMIUM:configured,PATH:join(home,'none')+delimiter+bin}
  assert.equal(resolveChromiumPath(chromium,explicit,env),explicit)
  assert.equal(resolveChromiumPath(chromium,undefined,env),configured)
  assert.equal(resolveChromiumPath(chromium,undefined,{PATH:env.PATH}),bundled)
  assert.equal(resolveChromiumPath(missing,undefined,{PATH:env.PATH}),local)
  for (const bad of ['',bin,join(home,'missing')]) {
    assert.throws(()=>resolveChromiumPath(chromium,bad,env),{code:'CHROMIUM_PATH'})
    assert.throws(()=>resolveChromiumPath(chromium,undefined,{GIS_E2E_CHROMIUM:bad,PATH:env.PATH}),{code:'CHROMIUM_PATH'})
  }
  if (process.platform !== 'win32') {
    const nonExecutable = join(home,'non-executable')
    await writeFile(nonExecutable,'plain file',{mode:0o600})
    assert.throws(()=>resolveChromiumPath(chromium,nonExecutable,env),{code:'CHROMIUM_PATH'})
  }
  assert.throws(()=>resolveChromiumPath(missing,undefined,{}),{code:'CHROMIUM_UNAVAILABLE'})
})

test('Web viewports resolve presets or explicit CSS dimensions and reject invalid settings',()=>{
  assert.deepEqual(resolveViewport(),{width:1440,height:900})
  assert.deepEqual(resolveViewport('narrow'),{width:1024,height:768})
  for (const size of ['800x600','800×600',{width:800,height:600}]) {
    assert.deepEqual(resolveViewport(size),{width:800,height:600})
  }
  resolveViewport('narrow').width = 1
  assert.deepEqual(WEB_VIEWPORTS.narrow,{width:1024,height:768})
  for (const bad of [null,'','portrait','toString','0x768',{width:3.5,height:768},{width:'3',height:768}]) {
    assert.throws(()=>resolveViewport(bad),/WEB_VIEWPORT/)
  }
})

function png({width,height},color = 0) {
  const chunk = (name,data)=>{
    const buffer = Buffer.alloc(data.length+12)
    buffer.writeUInt32BE(data.length)
    buffer.write(name,4)
    data.copy(buffer,8)
    buffer.writeUInt32BE(crc32(buffer.subarray(4,-4)),buffer.length-4)
    return buffer
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width,0)
  header.writeUInt32BE(height,4)
  header[8] = 8
  const pixels = Buffer.alloc((width+1)*height)
  pixels[1] = color
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))])
}

function screenshotPage(viewport,frames) {
  const calls = []
  return {calls,viewportSize:()=>viewport,evaluate:async()=>{calls.push('layout')},
    screenshot:async options=>{calls.push(options); return frames.shift()}}
}

test('stableScreenshot waits through changed pixels and writes one private PNG at either preset',async t=>{
  const {home} = await fixture(t)
  for (const [name,viewport] of Object.entries(WEB_VIEWPORTS)) {
    const path = join(home,name+'.png')
    const stable = png(viewport,100)
    const page = screenshotPage(viewport,[png(viewport),stable,Buffer.from(stable)])
    await stableScreenshot(page,path,AbortSignal.timeout(5000),name)
    assert.deepEqual(await readFile(path),stable)
    if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777,0o600)
    const capture = {type:'png',animations:'disabled',caret:'hide',scale:'css'}
    assert.deepEqual(page.calls,['layout','layout',capture,'layout',capture,'layout',capture])
    await assert.rejects(stableScreenshot(screenshotPage(viewport,[stable,stable]),path),{code:'EEXIST'})
  }
})

test('stableScreenshot fails before publishing invalid, wrong-sized or cancelled captures',async t=>{
  const {home} = await fixture(t)
  const path = join(home,'failed.png')
  const narrow = WEB_VIEWPORTS.narrow
  for (const frame of [Buffer.alloc(0),Buffer.from('not PNG'),png(narrow).subarray(0,-1)]) {
    await assert.rejects(stableScreenshot(screenshotPage(narrow,[frame]),path),/SCREENSHOT_PNG/)
  }
  await assert.rejects(stableScreenshot(screenshotPage(narrow,[png(WEB_VIEWPORTS.desktop)]),path),/SCREENSHOT_DIMENSIONS/)
  await assert.rejects(stableScreenshot(screenshotPage(narrow,[]),path,undefined,'desktop'),/SCREENSHOT_VIEWPORT/)
  const abort = new AbortController()
  const reason = new Error('capture cancelled')
  const page = screenshotPage(narrow,[])
  page.evaluate = ()=>{
    abort.abort(reason)
    return new Promise(()=>{})
  }
  await assert.rejects(stableScreenshot(page,path,abort.signal),reason)
  assert.deepEqual(page.calls,[])
  await assert.rejects(stat(path),{code:'ENOENT'})
})

function replayMessages(auth,{session = 'session',id = randomUUID(),prompt = 'Inspect sites',content = prompt,
  route = '/v1/messages',grant = auth.token} = {}) {
  return fetch('http://127.0.0.1:'+auth.port+route,{
    method:'POST',headers:{authorization:'Bearer '+grant,'x-deepseek-harness-session-id':session,'x-deepseek-harness-request-id':id},
    body:JSON.stringify({model:auth.model,stream:true,messages:[{role:'user',content}]}),signal:AbortSignal.timeout(5000),
  })
}

test('replay auth owns a loopback grant and close releases it without creating Session evidence',async t=>{
  const {root} = await fixture(t)
  await mkdir(root,{mode:0o700})
  const adapter = createReplayAdapter(root,{turns:[
    {prompt:'Inspect sites',replies:[{text:'Scripted provider reply'}]},
    {prompt:'Continue',replies:[{text:'Another reply'}]},
  ]})
  t.after(()=>adapter.close())
  await assert.rejects(adapter.send({}),/REPLAY_INACTIVE/)
  const auth = await adapter.auth()
  assert.equal(await adapter.auth(),auth)
  assert.equal(auth.mode,'replay')
  const {env} = webLaunch(root,auth)
  assert.equal(env.HOME,join(root,'home'))
  assert.equal(env.DEEPSEEK_API_KEY,undefined)
  assert.equal(env.GIS_LAUNCHER_ENV_FILE,undefined)
  await assert.rejects(adapter.send({beginTurn:{sessionId:'session',turnIndex:1,prompt:'Unexpected'}}),/REPLAY_TURN/)
  await assert.rejects(adapter.send({beginTurn:{sessionId:'../escape',turnIndex:1,prompt:'Inspect sites'}}),/REPLAY_TURN/)
  const cursor = await adapter.send({beginTurn:{sessionId:'session',turnIndex:1,prompt:'Inspect sites'}})
  assert.deepEqual(await adapter.send(cursor),{mode:'replay',attempts:[],reply:undefined,pending:false,native:undefined})
  for (const [options,status] of [[{route:'/models'},404],[{grant:'wrong'},401],[{session:'foreign'},409]]) {
    const response = await replayMessages(auth,options)
    assert.equal(response.status,status)
    await response.json()
  }
  const id = randomUUID()
  const response = await replayMessages(auth,{id})
  assert.equal(response.status,200)
  assert.match(response.headers.get('content-type'),/^text\/event-stream/u)
  assert.equal(webReply(await response.text()).text,'Scripted provider reply')
  const duplicate = await replayMessages(auth,{id})
  assert.equal(duplicate.status,409)
  await duplicate.json()
  const result = await adapter.send(cursor)
  assert.equal(result.reply.text,'Scripted provider reply')
  assert.equal(result.native,undefined)
  await assert.rejects(adapter.send({beginTurn:{sessionId:'session',turnIndex:2,prompt:'Continue'}}),/REPLAY_PRIOR_TURN/)
  await assert.rejects(adapter.send({...cursor,turnIndex:2}),/TURN_CURSOR/)
  assert.deepEqual(await readdir(root),['home','work'])
  assert.deepEqual(await readdir(join(root,'home')),[])
  assert.deepEqual(await readdir(join(root,'work')),[])
  await Promise.all([adapter.close(),adapter.close()])
  await assert.rejects(stat(dirname(auth.deployment.GIS_RESOURCE_BROKER_DB)),{code:'ENOENT'})
  assert.throws(()=>adapter.auth(),/REPLAY_CLOSED/)
  await assert.rejects(adapter.send(cursor),/REPLAY_INACTIVE/)
  await assert.rejects(replayMessages(auth),{name:'TypeError'})
})

test('replay rejects requests with the wrong UI prompt or unrelated tool results',async t=>{
  for (const failure of ['prompt','tool-result']) await t.test(failure,async t=>{
    const {root} = await fixture(t)
    await mkdir(root,{mode:0o700})
    const adapter = createReplayAdapter(root,{turns:[{prompt:'Inspect sites',replies:[
      {toolCalls:[{name:'gis.workflow.status',input:{runId:'existing-run'}}]},
      {text:'Would reply only after a matching Host result'},
    ]}]})
    t.after(()=>adapter.close())
    const auth = await adapter.auth()
    const cursor = await adapter.send({beginTurn:{sessionId:'session',turnIndex:1,prompt:'Inspect sites'}})
    if (failure === 'tool-result') {
      const first = await replayMessages(auth)
      const reply = webReply(await first.text())
      assert.equal(reply.stop,'tool_use')
      assert.equal(reply.calls.length,1)
      assert.equal((await adapter.send(cursor)).native,undefined)
    }
    const rejected = await replayMessages(auth,failure === 'prompt' ? {prompt:'Wrong prompt'} : {
      content:[{type:'tool_result',tool_use_id:'unrelated',content:'foreign tool result'}],
    })
    assert.equal(rejected.status,400)
    assert.deepEqual(await rejected.json(),{error:'REPLAY_EXCHANGE'})
    await assert.rejects(adapter.send(cursor),{code:'REPLAY_EXCHANGE'})
  })
})

test('offline Chromium submits through the workbench and the Host persists and reopens a workflow',async t=>{
  const {root} = await fixture(t)
  const {chromium} = createRequire(new URL('../../apps/web/package.json',import.meta.url))('playwright')
  const launch = chromium.launch.bind(chromium)
  t.mock.method(chromium,'launch',options=>{
    assert.equal(options.chromiumSandbox,true)
    assert(!options.args.includes('--no-sandbox'))
    return launch(options)
  })
  let chromiumPath
  try { chromiumPath = resolveChromiumPath(chromium) }
  catch (error) {
    if (error.code !== 'CHROMIUM_UNAVAILABLE') throw error
    return t.skip(error.message)
  }
  await mkdir(root,{mode:0o700})
  const prompt = 'Create a draft GIS workflow to list the available assets.'
  const text = 'Workflow draft is ready for review.'
  const nextPrompt = 'Summarize what a new GIS session can do.'
  const nextText = 'This is a fresh GIS session.'
  const workflow = {
    schemaVersion:'gis-workflow.v2',workflowId:'replay-review',name:'Replay review',assetSnapshotDigest:'none',revision:1,
    budget:{maxNodes:12,maxWallClockSec:20,maxCpuThreads:1,maxRamMiB:128,allowGpu:false,maxFanOutItems:3},
    nodes:[{kind:'tool',nodeId:'list',toolName:'gis.asset.list',params:{verify:true}}],edges:[],
  }
  const latestReceipt = request=>{
    const block = request.messages.flatMap(message=>message.content).findLast(part=>part.type === 'tool_result')
    const body = Array.isArray(block.content) ? block.content.find(part=>part.type === 'text').text : block.content
    return JSON.parse(body)
  }
  let runId,sessionId,scriptError
  const observe = inspect=>request=>{
    try { return inspect(latestReceipt(request)) }
    catch (error) { scriptError = error; throw error }
  }
  const adapter = createReplayAdapter(root,{session2:true,turns:[{prompt,replies:[
    {toolCalls:[{name:'gis.workflow.create',input:{workflow}}]},
    observe(receipt=>{
      assert.equal(receipt.success,true)
      assert.equal(receipt.readback.state,'awaiting_approval')
      runId = receipt.readback.runId
      sessionId = receipt.sessionId
      return {toolCalls:[{name:'gis.workflow.status',input:{runId}}]}
    }),
    observe(receipt=>{
      assert.equal(receipt.readback.runId,runId)
      return {text}
    }),
  ]},{prompt:nextPrompt,replies:[{text:nextText}]}]})
  t.after(()=>adapter.close())
  await runWeb(root,adapter,true,{chromiumPath,viewport:'narrow',sessionTimeoutMs:40000,turnTimeoutMs:15000,
    async run({page,snap,turn,newSession}) {
      const profile = await readFile(join(root,'home','profiles','gis-core','cordis.patch.yml'),'utf8')
      assert.match(profile,/welcomeNoticeVersion:/u)
      assert.equal(await page.getByRole('dialog',{name:'预览版说明'}).count(),0)
      const result = await turn(prompt)
      assert.equal(result.mode,'replay')
      assert.equal(result.reply.text,text)
      assert.equal(result.native.settled,true)
      assert.deepEqual(result.native.toolCalls.map(call=>[call.name,call.result?.receipt?.success]),[
        ['gis.workflow.create',true],['gis.workflow.status',true],
      ])
      assert.equal(executedTools(result.attempts).length,2)
      await page.getByText(text,{exact:true}).waitFor()
      await snap('workflow')
      const nextId = await newSession()
      assert.notEqual(nextId,sessionId)
      const fresh = await turn(nextPrompt)
      assert.equal(fresh.reply.sessionId,nextId)
      assert.equal(fresh.reply.turnIndex,1)
      assert.equal(fresh.reply.text,nextText)
      assert.deepEqual(fresh.native.toolCalls,[])
      await page.getByText(nextText,{exact:true}).waitFor()
    },
  }).catch(error=>{ throw scriptError ?? error })
  const image = await readFile(join(root,'workflow.png'))
  assert.deepEqual([image.readUInt32BE(16),image.readUInt32BE(20)],[1024,768])
  const db = new DatabaseSync(join(root,'home','gis-workflow.sqlite'),{readOnly:true})
  try {
    const run = db.prepare('SELECT workflow_id, session_id, state FROM workflow_runs WHERE run_id=?').get(runId)
    assert.deepEqual({...run},{workflow_id:workflow.workflowId,session_id:sessionId,state:'awaiting_approval'})
  } finally { db.close() }
})

test('private Session evidence joins canonical tool names and structured arguments to Host receipts and WAL calls',async t=>{
  const root = await mkdtemp(join(tmpdir(),'gis-native-log-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const cwd = join(root,'work'), sessionId = 'live-session'
  const path = logPath(join(root,'home','sessions'),cwd,sessionId,'none')
  const draft = {sources:[{columns:{id:'string',file:'path'}}]}
  const calls = [toolCall('create','gis.workflow.create',{workflow:draft}),toolResult('create',{success:true}),
    toolCall('validate','gis.workflow.validate',{workflow:draft}),toolResult('validate',{success:true,readback:{valid:true}}),
    toolCall('list','gis.qgis.handover',{action:'list_projects'}),toolResult('list',{ok:true}),
    toolCall('probe','gis.qgis.handover',{action:'mode_a_probe'}),toolResult('probe',{ok:false}),
    toolCall('inspect','gis.qgis.inspect',{projectId:'example'}),toolResult('inspect',{ok:true})]
  const cursor = {sessionId,turnIndex:1,previous:new Set()}
  assert.equal(await readLiveTurn(root,cursor),undefined)
  await mkdir(dirname(path),{recursive:true})
  const records = [{type:'session',id:sessionId,cwd,version:4},startTurn(1),...calls,endTurn(1),
    startTurn(2),toolCall('other','read_file',{path:'other.txt'})]
  await writeFile(path,records.map(record=>JSON.stringify(record)).join('\n')+'\n{"type":')
  const native = await readLiveTurn(root,cursor)
  assert.equal(native.settled,true)
  assert.deepEqual(native.toolCalls.map(({name,action})=>[name,action]),[
    ['gis.workflow.create','create'],['gis.workflow.validate','validate'],['gis.qgis.handover','list_projects'],
    ['gis.qgis.handover','mode_a_probe'],['gis.qgis.inspect',undefined],
  ])
  assert.deepEqual(native.toolCalls[1].arguments,{workflow:draft})
  assert.equal(native.toolCalls[1].result.receipt.readback.valid,true)
  const attempts = [{sessionId,turnIndex:1,requestId:'r1',calls:['create','validate'],results:[]}]
  const rows = [{sessionId,requestId:'r1',inlineImageCount:0,inlineImageBytes:0}]
  const evidence = sessionEvidence([{...cursor,native}],attempts,rows,{requests:1})
  assert.deepEqual(evidence.turns[0].requests[0].toolCalls[0],{
    toolCallId:'create',outcome:null,name:'gis.workflow.create',action:'create',arguments:{workflow:draft},
  })
  const isProbe = call=>call.name === 'gis.qgis.inspect' || ['list_projects','mode_a_probe'].includes(call.action)
  assert.equal(evidence.turns[0].native.toolCalls.filter(isProbe).length,3)
  assert.equal(projectLiveTurn([startTurn(1),...calls.slice(0,4),endTurn(1)],1).toolCalls.filter(isProbe).length,0)
  const retry = projectLiveTurn([startTurn(1),toolCall('retry','gis_extension_run_operator',{extension_id:'local'}),
    event('tool/result',{message:{toolCallId:'retry',isError:true,
      content:[{type:'text',text:'Error: EXTENSION_REVOKED — Select an approved replacement.'}]}}),endTurn(1)],1)
  assert.deepEqual(retry.toolCalls[0].result,{isError:true,code:'EXTENSION_REVOKED'})
})

test('Session 2 is a one-time explicit transition after Host and proxy settlement',()=>{
  const previous = {sessionId:'first',turnIndex:3,sessionNumber:1}
  const next = {sessionId:'second',turnIndex:1,session2:true}
  const audit = {id:'ask',toolName:'gis_extension_author',callId:'one'}
  const call = toolCall('one','gis_extension_author',{extension_id:'local'})
  const events = [startTurn(3),call,event('approval/asked',audit)]
  const done = projectLiveTurn([...events,event('approval/decided',{id:'ask',outcome:'allowed-once'}),
    toolResult('one',{success:true}),endTurn(3)],3)
  const state = {enabled:true,reply:{stop:'end_turn'},native:done,pending:0}
  assert.deepEqual(sessionTransition(previous,next,state),{previousSessionId:'first',sessionId:'second',turnIndex:1,
    sameInstance:true,priorTurnSettled:true,pendingToolCalls:0,pendingApprovals:0,pendingRequests:0})
  for (const rejected of [{enabled:false},{reply:undefined},{pending:1},{native:projectLiveTurn(events,3)},
    {native:projectLiveTurn([...events,toolResult('one',{success:true}),endTurn(3)],3)},
    {native:projectLiveTurn([...events,event('approval/decided',{id:'ask',outcome:'rejected'}),endTurn(3)],3)}]) {
    assert.throws(()=>sessionTransition(previous,next,{...state,...rejected}),/SESSION_2_ENTRY/)
  }
  assert.throws(()=>sessionTransition(previous,{...next,session2:false},state),/SESSION_2_ENTRY/)
  assert.throws(()=>sessionTransition(previous,{...next,turnIndex:2},state),/SESSION_2_ENTRY/)
  assert.throws(()=>sessionTransition(previous,{...next,sessionId:'first'},state),/TURN_CURSOR/)
  assert.throws(()=>sessionTransition({...previous,sessionNumber:2},next,state),/SESSION_2_ENTRY/)
  assert.equal(sessionTransition(previous,{sessionId:'first',turnIndex:4},state),undefined)
  assert.throws(()=>sessionTransition(undefined,{sessionId:'first',turnIndex:2},state),/TURN_CURSOR/)
})

test('extension approvals require the pending native call, explicit action, and matching bound EN or ZH metadata',()=>{
  const check = (action,operation,args,target)=>{
    const extensionId = 'local-operator'
    const expected = {action,extensionId}
    const name = action === 'author' ? 'gis_extension_author' : 'gis_extension_manage'
    const call = {toolCallId:'ext-call',name,arguments:{extension_id:extensionId,...args}}
    const meta = {...target,binding:digest}
    const en = 'GIS extension '+action+' '+extensionId+' — approve '+(action === 'author' ? 'sign and enable' : action)+'? '
    const zh = '是否批准 GIS 扩展 '+extensionId+' 的'+operation+'操作？'
    const audit = {id:'ext-ask',toolName:name,callId:call.toolCallId,reason:en+JSON.stringify(meta)}
    const card = zh+JSON.stringify(meta)
    assert.deepEqual(extensionApprovalMatches(audit.reason,audit,call,expected),meta)
    assert.deepEqual(extensionApprovalMatches(card,audit,call,expected),meta)
    assert.equal(extensionApprovalMatches(card,audit,{...call,name:'shell'},expected),undefined)
    assert.equal(extensionApprovalMatches(card,{...audit,toolName:'other'},call,expected),undefined)
    assert.equal(extensionApprovalMatches(card,{...audit,callId:'other'},call,expected),undefined)
    assert.equal(extensionApprovalMatches(card,{...audit,outcome:'already-decided'},call,expected),undefined)
    assert.equal(extensionApprovalMatches(card,audit,call,{...expected,extensionId:'other'}),undefined)
    assert.equal(extensionApprovalMatches(zh+'{}',audit,call,expected),undefined)
    assert.equal(extensionApprovalMatches(zh+JSON.stringify({...meta,binding:'b'.repeat(64)}),audit,call,expected),undefined)
    const unbound = JSON.stringify({...meta,binding:'invalid'})
    assert.equal(extensionApprovalMatches(zh+unbound,{...audit,reason:en+unbound},call,expected),undefined)
    const stale = {...call,arguments:{...call.arguments,...(action === 'author' ? {version:'other'} : {expectedSnapshotId:'c'.repeat(64)})}}
    assert.equal(extensionApprovalMatches(card,audit,stale,expected),undefined)
  }
  check('author','签名并启用',{candidate:{kind:'operator'},version:'1.0.0'},{
    expectedSnapshotId:null,kind:'operator',version:'1.0.0',candidateDigest:digest,
    descriptor_sha256:digest,payload_sha256:digest,keyFingerprint:digest,
  })
  check('revoke','revoke',{action:'revoke',expectedSnapshotId:digest},{expectedSnapshotId:digest,irreversible:true})
  check('setEnabled','setEnabled',{action:'setEnabled',expectedSnapshotId:digest,enabled:false},{expectedSnapshotId:digest,enabled:false})
  check('rollback','rollback',{action:'rollback',expectedSnapshotId:digest,snapshotId:digest},{expectedSnapshotId:digest,snapshotId:digest})
})

test('the CLI plan forwards the exact Session 2 prompt and requires an explicit transition',async()=>{
  const second = '请用新会话完成这个文件任务。'
  const steps = [{prompt:'请处理文件。'},{prompt:second,session:2}]
  assert.throws(()=>webTurnPlan(JSON.stringify(steps),false),/SESSION_2_ENTRY/)
  assert.throws(()=>webTurnPlan(JSON.stringify(steps.slice(0,1)),true),/SESSION_2_ENTRY/)
  assert.throws(()=>webTurnPlan(JSON.stringify([...steps,steps[1]]),true),/SESSION_2_ENTRY/)
  const run = webTurnPlan(JSON.stringify(steps),true)
  const seen = []
  await run({
    newSession:()=>seen.push('new'),
    turn:prompt=>{ seen.push(prompt); return {native:{toolCalls:[{result:{}}]}} },
    snap:()=>{},
  })
  assert.deepEqual(seen,[steps[0].prompt,'new',second])
})

test('request observations retain the original user prompt across a later context message',()=>{
  const prompt = '请看看这份数据。'
  const payload = JSON.stringify({messages:[{role:'user',content:prompt},{role:'assistant',content:'好的。'},
    {role:'user',content:[{type:'text',text:'GIS workspace context\ncurrent session only'}]}]})
  const {historyHashes,userHashes} = webRequest(payload,true)
  const hash = createHash('sha256').update(prompt).digest('hex')
  assert(historyHashes.includes(hash))
  assert(!userHashes.includes(hash))
})

test('only explicit Web tool runs forward declarations and accept matching successful results',()=>{
  const payload = {model:'deepseek-flash',messages:[{role:'user',content:'Read the dataset'}],
    tools:[{name:'workspace_reference'}],tool_choice:{type:'auto'}}
  const body = JSON.stringify(payload)
  const smoke = JSON.parse(webRequest(body,liveOptions().enableTools).request)
  assert.equal(smoke.tools,undefined)
  assert.equal(smoke.tool_choice,undefined)
  assert.deepEqual(smoke.messages,payload.messages)
  const tools = liveOptions(['--enable-tools'])
  assert.equal(tools.authorizeGeoaiDev,false)
  assert.equal(webRequest(body,tools.enableTools).request,body)
  const result = (tool_use_id,value,is_error = false)=>({type:'tool_result',tool_use_id,is_error,
    content:[{type:'text',text:JSON.stringify(value)}]})
  payload.messages.push({role:'user',content:[
    result('ok',{success:true,readback:{bytes:10}}),result('failed',{bytes:10},true),
    result('unavailable',{status:'UNAVAILABLE'}),result('staged',{status:'STAGED'}),
    result('refused',{success:false,readback:{diagnostic:{code:'POLICY_DENIED'}}}),
    result('false-success',{ok:false}),result('other',{bytes:10})]})
  const {item} = webRequest(JSON.stringify(payload),true)
  const stream = [
    {type:'message_start',message:{id:'m1',usage:{input_tokens:10}}},
    {type:'content_block_start',content_block:{type:'tool_use',id:'ok'}},
    {type:'content_block_start',content_block:{type:'tool_use',id:'failed'}},
    ...['unavailable','staged','refused','false-success'].map(id=>({type:'content_block_start',content_block:{type:'tool_use',id}})),
    {type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:5}},
    {type:'message_stop'},
  ].map(event=>'data: '+JSON.stringify(event)+'\n\n')
  const turn = {...webReply(stream.join('')),results:[]}
  assert.deepEqual(turn.calls,['ok','failed','unavailable','staged','refused','false-success'])
  assert.deepEqual(turn.usage,{input_tokens:10,output_tokens:5})
  assert.throws(()=>webReply(stream.slice(0,-1).join('')),{code:'UNVERIFIED'})
  assert.deepEqual(executedTools([turn]),[])
  assert.deepEqual(executedTools([{...item,calls:[]},turn]),[])
  const followup = {...item,calls:[]}
  assert.deepEqual(executedTools([turn,followup,followup]),['ok'])
  assert.deepEqual([...toolOutcomes([turn,followup,followup])],[
    ['ok','executed'],['failed','error'],['unavailable','unavailable'],['staged','staged'],
    ['refused','refused'],['false-success','error'],
  ])
  assert.deepEqual(executedTools([{...turn,calls:['unavailable','staged']},followup]),[])
})

test('a completed historical reply, previous request ID and other session cannot complete a new turn',()=>{
  const cursor = {sessionId:'current',turnIndex:2,previous:new Set(['seen'])}
  const earlier = {requestId:'seen',sessionId:'current',turnIndex:2,status:200,stop:'end_turn',calls:['old'],results:[]}
  const stale = [earlier,{...earlier,requestId:'late',turnIndex:1},{...earlier,requestId:'other',sessionId:'other'}]
  assert.deepEqual(webTurn(stale,cursor),{attempts:[],reply:undefined})
  const first = {...earlier,requestId:'first',stop:'tool_use',calls:['new'],
    results:[{toolCallId:'old',outcome:'executed'}]}
  assert.equal(webTurn([...stale,first],cursor).reply,undefined)
  const last = {...first,requestId:'last',stop:'end_turn',calls:[]}
  const current = webTurn([...stale,first,last],cursor)
  assert.deepEqual(current.attempts,[first,last])
  assert.equal(current.reply,last)
  assert.deepEqual(executedTools(current.attempts),[])
})

test('session evidence joins reordered WAL rows by request ID and retains only counters and IDs',()=>{
  const turn = {sessionId:'s',turnIndex:1,previous:new Set(),promptHash:'never persist'}
  const attempts = [
    {sessionId:'s',turnIndex:1,requestId:'first',calls:['call'],results:[],text:'do not persist'},
    {sessionId:'s',turnIndex:1,requestId:'next',calls:[],results:[{toolCallId:'call',outcome:'executed'}]},
  ]
  const rows = [1,0].map(index=>({requestId:attempts[index].requestId,sessionId:'s',status:'settled',
    promptTokens:3,completionTokens:1,totalTokens:4,estimatedCost:5,inlineImageCount:index,inlineImageBytes:index*16}))
  const usage = {requests:2,committed:10}
  const evidence = sessionEvidence([turn],attempts,rows,usage)
  assert.equal(evidence.sessionId,'s')
  assert.deepEqual(evidence.turns[0].requests.map(r=>[r.requestId,r.inlineImageCount,r.inlineImageBytes]),
    [['first',0,0],['next',1,16]])
  assert.deepEqual(evidence.turns[0].requests[0].toolCalls,[{toolCallId:'call',outcome:'executed'}])
  assert(!JSON.stringify(evidence).includes('persist'))
  assert.throws(()=>sessionEvidence([turn],attempts,[rows[0],rows[0]],usage),/WAL_CORRELATION/)
  assert.throws(()=>sessionEvidence([turn],attempts,[rows[0],{...rows[1],sessionId:'wrong'}],usage),/WAL_CORRELATION/)
})

test('the approval display must match all four digests, revision and lease generation from the current tool call',()=>{
  const values = {graphDigest:digest,paramsDigest:'b'.repeat(64),assetSnapshotDigest:'c'.repeat(64),budgetDigest:'d'.repeat(64)}
  const approvalName = 'gis.workflow.approve'
  const wire = 'dshx_gis_workflow_approve_'+createHash('sha256').update(approvalName).digest('hex').slice(0,32)
  const events = [
    {type:'message_start',message:{id:'fixture'}},
    {type:'content_block_start',index:0,content_block:{type:'tool_use',id:'approval',name:wire,input:{}}},
    {type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:JSON.stringify({
      ...values,expectedRevision:7,expectedLeaseGeneration:3,ignored:'must not persist',
    })}},
    {type:'message_delta',delta:{stop_reason:'tool_use'}},{type:'message_stop'},
  ]
  const [review] = webReply(events.map(event=>'data: '+JSON.stringify(event)).join('\n')).approvals
  assert.deepEqual(review,{toolCallId:'approval',...values,revision:7,leaseGeneration:3})
  const display = Object.entries({...values,revision:7,leaseGeneration:3}).map(([key,value])=>key+' '+value)
  assert(reviewMatches(display.join('\n'),review))
  for (const line of display) assert(!reviewMatches(display.filter(value=>value !== line).join('\n'),review))
  assert(!reviewMatches(display.join('\n').replace('revision 7','revision 70'),review))
})

test('Web uses the verified runtime and pack patch together for signed launches',async t=>{
  const {root,env:deployment} = await fixture(t)
  const auth = {token:'local',port:12345,deployment:{GIS_RESOURCE_BROKER_DB:deployment.GIS_RESOURCE_BROKER_DB}}
  const normal = webLaunch(root,auth)
  assert(!normal.args.includes(join(root,'packs.yml')))
  const runtime = join(tmpdir(),'installed','runtime')
  const {args,env} = webLaunch(root,{...auth,runtime})
  assert(args.includes(join(runtime,'apps/cli/lib/bin.js')))
  assert(args.includes(join(runtime,'packages/gis/launcher-core/lib/bridge.js')))
  assert(args.includes(join(root,'packs.yml')))
  assert(args.some(arg=>arg.endsWith('pin-browse-picker.overlay.yml')))
  assert.equal(env.GIS_AUTHORIZE_GEOAI_DEV,undefined)
  assert.equal(env.GIS_QGIS_PROCESSING_SHA256,undefined)
  assert.equal(env.TMPDIR,process.env.TMPDIR)
  assert.equal(env.GIS_RESOURCE_BROKER_DB,deployment.GIS_RESOURCE_BROKER_DB)
  assert.equal(webLaunch(root,auth,'L1_OCI').env.GIS_SANDBOX_MODE,'L1_OCI')
  assert.throws(()=>webLaunch(root,auth,'none'),/SANDBOX_MODE/)
  assert.throws(()=>webLaunch(root,{...auth,deployment:{GIS_QGIS_PROCESSING_SHA256:'bad'}}),/INVALID_QGIS_DIGEST/)
})

test('invalid deployment values fail before the launcher forks and never reach diagnostics',()=>{
  for (const value of ['',digest.slice(1),digest+'0',digest.toUpperCase(),'g'.repeat(64),digest+'\n']) {
    assert.throws(()=>isolateLiveHost({GIS_QGIS_PROCESSING_SHA256:value}),{message:'INVALID_QGIS_DIGEST'})
  }
  for (const value of ['','06','8',6]) {
    assert.throws(()=>isolateLiveHost({GIS_SCIENTIFIC_MEMORY_TIER_GIB:value}),{message:'INVALID_SCIENTIFIC_MEMORY_TIER'})
  }
})

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(),'gis-web-'))
  const proxies = []
  t.after(async()=>{
    try { await Promise.all(proxies.map(proxy=>proxy.close({code:0,signal:null}))) }
    finally { await rm(home,{recursive:true,force:true}) }
  })
  const root = join(home,'evidence')
  const file = join(home,'external.env')
  const env = {PATH:process.env.PATH,HOME:home,GIS_LAUNCHER_ENV_FILE:file,GIS_E2E_EVIDENCE:root,
    GIS_E2E_BUDGET_CAP:'0',GIS_QGIS_PROCESSING_SHA256:digest,GIS_SCIENTIFIC_MEMORY_TIER_GIB:'6',
    GIS_RESOURCE_BROKER_DB:join(home,'batch.sqlite'),GIS_AUTHORIZE_GEOAI_DEV:'1',DEEPSEEK_API_KEY:randomUUID(),OTHER_LOCATION:file}
  return {home,root,file,env,proxies}
}

test('Web proxy stages before launch and passes only trusted deployment values and a local grant',async t=>{
  const {home,root,file,env} = await fixture(t)
  const src = join(home,'.cache')
  await mkdir(src)
  await mkdir(root)
  const canary = randomUUID()
  await writeFile(file,'DEEPSEEK_API_KEY='+canary,{mode:0o600})
  await writeFile(join(src,'sites.csv'),'x,y')
  const host = await isolateLiveHost(env)(root,'','web','deepseek-flash',['--stage-data',src])
  try {
    const child = webLaunch(root,host.auth)
    assert.equal(child.env.GIS_QGIS_PROCESSING_SHA256,digest)
    assert.equal(child.env.GIS_SCIENTIFIC_MEMORY_TIER_GIB,'6')
    assert.equal(child.env.GIS_WORKSPACE_ROOT,join(root,'work'))
    assert.equal(await readFile(join(child.ws,'data','sites.csv'),'utf8'),'x,y')
    assert.equal(child.env.GIS_SESSION_TOKEN,host.auth.token)
    assert.equal(host.auth.runtime,undefined)
    for (const key of ['GIS_LAUNCHER_ENV_FILE','GIS_AUTHORIZE_GEOAI_DEV','DEEPSEEK_API_KEY','OTHER_LOCATION']) {
      assert.equal(env[key],undefined)
      assert.equal(child.env[key],undefined)
    }
    for (const value of [file,src,canary]) assert(!JSON.stringify(child).includes(value))
    assert.deepEqual(await host.send({beginTurn:{sessionId:'test-session',turnIndex:1,prompt:'Inspect sites'}}),
      {sessionId:'test-session',turnIndex:1})
  } finally { await host.close({code:0,signal:null}) }
  const ledger = JSON.parse(await readFile(join(root,'ledger.json')))
  assert.equal(ledger.usage.requests,0)
  assert.equal(ledger.code,0)
  const session = JSON.parse(await readFile(join(root,'session.json')))
  assert.equal(session.sessionId,'test-session')
  assert.deepEqual(session.turns,[{turnIndex:1,requests:[]}])
  assert.equal(JSON.parse(await readFile(join(root,'scan.json'))).hits,0)
})

test('two isolated Web launches share durable broker guards and leave the default ledger untouched',async t=>{
  const {home,root,file,env,proxies} = await fixture(t)
  const second = join(home,'second')
  const state = join(home,'.local','state','dsh-gis')
  const defaultPath = join(state,'resource-broker.sqlite')
  await mkdir(state,{recursive:true,mode:0o700})
  const canary = new DatabaseSync(defaultPath)
  canary.exec('CREATE TABLE canary(value TEXT); INSERT INTO canary VALUES (\'original\')')
  canary.close()
  const original = await readFile(defaultPath)
  await Promise.all([mkdir(root),mkdir(second),writeFile(file,'DEEPSEEK_API_KEY='+randomUUID(),{mode:0o600})])
  const path = env.GIS_RESOURCE_BROKER_DB
  const open = isolateLiveHost(env)
  env.GIS_RESOURCE_BROKER_DB = defaultPath
  const first = await open(root,'','web','deepseek-flash')
  proxies.push(first)
  const next = await open(second,'','web','deepseek-flash')
  proxies.push(next)
  const one = webLaunch(root,first.auth).env
  const two = webLaunch(second,next.auth).env
  assert.equal(one.GIS_RESOURCE_BROKER_DB,path)
  assert.equal(two.GIS_RESOURCE_BROKER_DB,path)

  let headroom = 7167
  const sample = ()=>({cpu:{logicalCores:16,availableCores:8,physicalCores:8},ram:{totalMiB:16384,availableMiB:8000},
    executionAvailableMiB:headroom})
  const broker = new ResourceBroker(two.GIS_RESOURCE_BROKER_DB,sample)
  try {
    const heavy = broker.estimate('standard',{ramMiB:6144})
    assert.equal(broker.reserve(heavy).reason,'RAM_HEADROOM')
    headroom = NaN
    assert.equal(broker.reserve(heavy).reason,'RAM_UNVERIFIED')
    headroom = 7168
    assert.deepEqual(broker.getBrokerSnapshot().leases,[])
    const peer = new ResourceBroker(one.GIS_RESOURCE_BROKER_DB,sample)
    try {
      const ordinary = peer.reserve(peer.estimate('standard',{ramMiB:1024}))
      assert.equal(ordinary.ok,true)
      peer.start(ordinary.leaseId,ordinary.leaseGeneration,'ordinary')
      assert.equal(broker.reserve(heavy).reason,'RAM_EXCLUSIVE')
      peer.settle(ordinary.leaseId,ordinary.leaseGeneration,'done')
    } finally { peer.close() }
    const source = new URL('../../packages/gis/sandbox-runner/lib/types/resource-broker.js',import.meta.url)
    const hardware = new URL('../../packages/gis/sandbox-runner/hardware/index.mjs',import.meta.url)
    const child = spawnSync(process.execPath,['--input-type=module','-e',`
      import {ResourceBroker} from ${JSON.stringify(source.href)}
      import {resourceBrokerPath} from ${JSON.stringify(hardware.href)}
      const broker = new ResourceBroker(resourceBrokerPath(),()=>(${JSON.stringify(sample())}))
      const lease = broker.reserve(broker.estimate('standard',{ramMiB:6144}))
      if (!lease.ok) throw new Error(lease.reason)
      broker.start(lease.leaseId,lease.leaseGeneration,'fixture')
      broker.close()
    `],{env:{PATH:one.PATH,HOME:home,GIS_RESOURCE_BROKER_DB:one.GIS_RESOURCE_BROKER_DB},timeout:10000,encoding:'utf8'})
    assert.equal(child.signal,null)
    assert.equal(child.status,0,child.stderr)
    const {leases} = broker.getBrokerSnapshot(0)
    assert.equal(leases.length,1)
    assert.equal(leases[0].ramMiB,6144)
    assert.equal(leases[0].health,'orphaned')
    assert.equal(broker.reserve(broker.estimate('standard',{ramMiB:1024})).reason,'RAM_EXCLUSIVE')
    assert.equal(broker.reserve(heavy).reason,'RAM_EXCLUSIVE')
    assert.deepEqual(await readdir(state),['resource-broker.sqlite'])
    assert.deepEqual(await readFile(defaultPath),original)
  } finally {
    broker.close()
  }
})

test('Web guardrails close the isolated proxy before any browser launch on invalid limits or cancellation',async()=>{
  const exits = []
  const host = {close:async exit=>exits.push(exit)}
  await assert.rejects(runWeb('unused',host,true,{maxTurns:16}),/SESSION_LIMITS/)
  const deadline = new DOMException('Deadline reached','TimeoutError')
  await assert.rejects(runWeb('unused',host,true,{signal:AbortSignal.abort(deadline)}),deadline)
  assert.deepEqual(exits,[{timedOut:false},{timedOut:true}])
})

test('unlimited budget survives serial launches with committed usage and rejects a corrupt SQLite ledger',async t=>{
  const {home,root,file,env} = await fixture(t)
  const second = join(home,'second')
  const corrupt = join(home,'corrupt')
  await mkdir(root)
  await mkdir(second)
  await mkdir(join(corrupt,'host'),{recursive:true})
  await writeFile(file,'DEEPSEEK_API_KEY='+randomUUID(),{mode:0o600})
  const usage = new Ledger(join(root,'host'),null)
  const id = randomUUID(), model = 'deepseek-flash'
  const rate = {input:1,output:2,context:1048576}
  try {
    usage.reserve(id,'table',model,rate)
    usage.finish(id,rate,{prompt:2,completion:1})
  } finally { usage.close() }
  const openHost = isolateLiveHost({...env,GIS_E2E_BUDGET_CAP:''})
  const first = await openHost(root,'','activation',model)
  await first.close()
  const final = JSON.parse(await readFile(join(root,'ledger.json'))).usage
  assert.equal(final.budgetCap,null)
  assert.equal(final.committed,4)
  const next = await openHost(second,'','activation',model)
  await next.close()
  assert.equal(JSON.parse(await readFile(join(second,'ledger.json'))).usage.budgetCap,null)
  await writeFile(join(corrupt,'host','usage.sqlite'),'not a database',{mode:0o600})
  await assert.rejects(openHost(corrupt,'','activation',model),/HOST/)
})

test('a revoked Web credential stops the next loopback request with UNVERIFIED',async t=>{
  const {root,file,env} = await fixture(t)
  await mkdir(root)
  await writeFile(file,'DEEPSEEK_API_KEY='+randomUUID(),{mode:0o600})
  const host = await isolateLiveHost(env)(root,'','web','deepseek-flash')
  try {
    await rm(file)
    const response = await fetch('http://127.0.0.1:'+host.auth.port+'/v1/messages',{
      method:'POST',headers:{authorization:'Bearer '+host.auth.token,'x-request-id':randomUUID()},
      body:JSON.stringify({model:'deepseek-flash',messages:[],max_tokens:1}),signal:AbortSignal.timeout(5000),
    })
    assert.equal((await response.json()).error,'CREDENTIAL_UNAVAILABLE')
    await assert.rejects(host.send({}),{code:'UNVERIFIED'})
  } finally { await assert.rejects(host.close(),{code:'UNVERIFIED'}) }
  assert.equal(JSON.parse(await readFile(join(root,'status.json'))).status,'UNVERIFIED')
  assert.equal(JSON.parse(await readFile(join(root,'scan.json'))).hits,0)
})

test('Web CLI refuses missing credentials before staging, release preparation or browser startup',async t=>{
  const {root,file,env} = await fixture(t)
  const result = spawnSync(process.execPath,['--import','tsx/esm',join(import.meta.dirname,'g8-web.mjs'),
    '--enable-tools','--include-dev','--authorize-geoai-dev','--stage-data','unavailable'],{
    env,encoding:'utf8',timeout:30000,
  })
  assert.equal(result.signal,null)
  assert.notEqual(result.status,0)
  assert.match(result.stderr,/UNVERIFIED/)
  assert(!result.stderr.includes(file))
  assert.equal(JSON.parse(await readFile(join(root,'startup.json'))).status,'UNVERIFIED')
  await assert.rejects(readFile(join(root,'work','stations.geojson')),{code:'ENOENT'})
})
