/** Web startup exercises the isolated proxy with a zero budget and no browser. */
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {createHash,randomUUID} from 'node:crypto'
import {mkdir,mkdtemp,readFile,readdir,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import test from 'node:test'
import {DatabaseSync} from 'node:sqlite'
import {executedTools,extensionApprovalMatches,reviewMatches,runWeb,webLaunch,webTurnPlan} from './g8-web.mjs'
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
