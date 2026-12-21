/** Web startup exercises the isolated proxy with a zero budget and no browser. */
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {executedTools,webLaunch} from './g8-web.mjs'
import {isolateLiveHost,liveOptions,webReply,webRequest} from './live-host.mjs'

const digest = 'a0123456789bcdef'.repeat(4)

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
  payload.messages.push({role:'user',content:[
    {type:'tool_result',tool_use_id:'ok'},{type:'tool_result',tool_use_id:'failed',is_error:true},
    {type:'tool_result',tool_use_id:'other'}]})
  const {item} = webRequest(JSON.stringify(payload),true)
  const stream = [
    {type:'message_start',message:{id:'m1',usage:{input_tokens:10}}},
    {type:'content_block_start',content_block:{type:'tool_use',id:'ok'}},
    {type:'content_block_start',content_block:{type:'tool_use',id:'failed'}},
    {type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:5}},
    {type:'message_stop'},
  ].map(event=>'data: '+JSON.stringify(event)+'\n\n')
  const turn = {...webReply(stream.join('')),results:[]}
  assert.deepEqual(turn.calls,['ok','failed'])
  assert.deepEqual(turn.usage,{input_tokens:10,output_tokens:5})
  assert.throws(()=>webReply(stream.slice(0,-1).join('')),{code:'UNVERIFIED'})
  assert.deepEqual(executedTools([turn]),[])
  assert.deepEqual(executedTools([{...item,calls:[]},turn]),[])
  assert.deepEqual(executedTools([turn,{...item,calls:[]}]),['ok'])
})

test('Web uses the verified runtime and pack patch together for signed launches',()=>{
  const root = join(tmpdir(),'evidence')
  const auth = {token:'local',port:12345}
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
  t.after(()=>rm(home,{recursive:true,force:true}))
  const root = join(home,'evidence')
  const file = join(home,'external.env')
  const env = {PATH:process.env.PATH,HOME:home,GIS_LAUNCHER_ENV_FILE:file,GIS_E2E_EVIDENCE:root,
    GIS_E2E_BUDGET_CAP:'0',GIS_QGIS_PROCESSING_SHA256:digest,GIS_SCIENTIFIC_MEMORY_TIER_GIB:'6',
    GIS_AUTHORIZE_GEOAI_DEV:'1',DEEPSEEK_API_KEY:randomUUID(),OTHER_LOCATION:file}
  return {home,root,file,env}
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
  } finally { await host.close({code:0,signal:null}) }
  const ledger = JSON.parse(await readFile(join(root,'ledger.json')))
  assert.equal(ledger.usage.requests,0)
  assert.equal(ledger.code,0)
  assert.equal(JSON.parse(await readFile(join(root,'scan.json'))).hits,0)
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
