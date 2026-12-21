/** Private file and loopback only. No test can fund an upstream request. */
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { Ledger } from '../../packages/gis/launcher-core/lib/types/ledger.js'
import { listen } from '../../packages/gis/launcher-core/lib/types/proxy.js'
import { certify } from './g8-batch.mjs'
import { isolateLiveHost } from './live-host.mjs'

const model = 'deepseek-flash'
const body = {messages:[{role:'user',content:'offline'}],max_tokens:1}

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(),'gis-isolation-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  const root = join(home,'evidence')
  const file = join(home,'external.env')
  const canary = randomUUID()
  await writeFile(file,'DEEPSEEK_API_KEY='+canary,{mode:0o600})
  const env = {PATH:process.env.PATH, HOME:home, GIS_LAUNCHER_ENV_FILE:file, GIS_E2E_BUDGET_CAP:'0',
    DEEPSEEK_API_KEY:randomUUID(), API_KEY:randomUUID(), GIS_SESSION_TOKEN:randomUUID(),
    PROVIDER_CREDENTIAL_FILE:file, OTHER_LOCATION:file, TEST_SECRET:randomUUID(), TEST_PASSWORD:randomUUID()}
  return {root,file,canary,env}
}

async function activation(t) {
  const data = await fixture(t)
  await mkdir(data.root)
  const host = await isolateLiveHost(data.env)(data.root,'','activation',model)
  return {...data,host}
}

test('only the proxy can resolve the file and the business child inherits no provider variables or aliases', async t=>{
  const {root,env,host,file,canary} = await activation(t)
  try {
    assert.equal(host.auth.model, model)
    assert.ok(host.auth.port > 0)
    const child = execFileSync(process.execPath,['-e','console.log(JSON.stringify(process.env))'],{env,encoding:'utf8'})
    assert.deepEqual(Object.keys(JSON.parse(child)).sort(),['GIS_E2E_BUDGET_CAP','HOME','PATH'])
    assert(!child.includes(file) && !child.includes(canary))
  } finally { await host.close() }
  const {usage} = JSON.parse(await readFile(join(root,'ledger.json')))
  assert.equal(usage.budgetCap,0)
  assert.equal(usage.requests,0)
  assert.equal(JSON.parse(await readFile(join(root,'scan.json'))).hits,0)
})

test('zero spending cap denies the request before transport', async t=>{
  const {root,host} = await activation(t)
  try { await assert.rejects(host.send(body), /BUDGET/) }
  finally { await assert.rejects(host.close(), /BUDGET/) }
  assert.equal(JSON.parse(await readFile(join(root,'attempts.json')))[0].status,402)
  assert.equal(JSON.parse(await readFile(join(root,'ledger.json'))).usage.committed,0)
})

const draft = {type:'message',model,usage:{input_tokens:4095,output_tokens:1},
  content:[{type:'tool_use',id:'draft',name:'workspace_reference',input:{path:'a.csv'}}]}

test('batch fork has an explicit empty environment and only the consumer arguments', async t=>{
  const {root,env} = await fixture(t)
  const stop = new Error('intercepted worker')
  const openHost = async ()=>({auth:{model},send:async()=>draft,close:async()=>{}})
  await assert.rejects(certify(root,openHost,(_file,args,options)=>{
    assert.deepEqual(args,['consume',root])
    assert.deepEqual(options.execArgv,['--import','tsx/esm'])
    assert.deepEqual(options.env,{})
    for (const value of [env.GIS_LAUNCHER_ENV_FILE,env.API_KEY,env.GIS_SESSION_TOKEN]) {
      assert(!JSON.stringify([args,options]).includes(value))
    }
    throw stop
  }),stop)
})

test('batch draft exhausts one ledger and the recovered summary is refused before transport', async t=>{
  const {root,env,canary} = await fixture(t)
  env.GIS_E2E_BUDGET_CAP = '4096'
  const statuses = []
  let launches = 0, transports = 0, usage
  async function openHost(directory) {
    launches++
    const ledger = new Ledger(join(directory,'host'),Number(env.GIS_E2E_BUDGET_CAP))
    const proxy = await listen(ledger,{
      rates:{[model]:{context:4096,input:1,output:1}},concurrency:1,credential:async()=>canary,
      transport:async()=>{
        transports++
        return Object.assign(Readable.from([JSON.stringify(draft)]),{statusCode:200,complete:true})
      },
    })
    const session = proxy.issue('table')
    return {
      auth:{model},
      async send(payload) {
        const requestId = randomUUID()
        const response = await fetch(proxy.url+'/v1/messages',{method:'POST',
          headers:{authorization:'Bearer '+session.token,'x-deepseek-harness-request-id':requestId},
          body:JSON.stringify({...payload,model})})
        statuses.push(response.status)
        const data = await response.json()
        if (!response.ok) throw new Error(data.error)
        return {...data,requestId}
      },
      async close() {
        try { await proxy.close(); usage = ledger.summary() }
        finally { ledger.close() }
      },
    }
  }
  await assert.rejects(certify(root,openHost),/BUDGET/)
  assert.equal(JSON.parse(await readFile(join(root,'recovered.json'))).audit.succeeded,3)
  assert.equal(launches,1)
  assert.deepEqual(statuses,[200,402])
  assert.equal(transports,1)
  assert.equal(usage.requests,1)
  assert.equal(usage.committed,usage.budgetCap)
})

test('configured prices require an explicit cap and serial batches debit a single allowance', async t=>{
  assert.throws(()=>isolateLiveHost({GIS_E2E_INPUT_RATE:'5',GIS_E2E_OUTPUT_RATE:'10'}), /BUDGET/)
  assert.throws(()=>isolateLiveHost({GIS_E2E_BUDGET_CAP:'-1'}), /BUDGET/)
  const {root,env} = await fixture(t)
  const next = join(env.HOME,'next')
  await mkdir(root)
  await mkdir(next)
  const rate = {input:5,output:10,context:1048576}
  const cap = rate.context*rate.output
  const ledger = new Ledger(join(root,'host'),cap)
  try {
    const id = randomUUID()
    ledger.reserve(id,'table',model,rate)
    ledger.finish(id,rate,{prompt:2,completion:1})
  } finally { ledger.close() }
  const openHost = isolateLiveHost({...env,GIS_E2E_INPUT_RATE:'5',GIS_E2E_OUTPUT_RATE:'10',GIS_E2E_BUDGET_CAP:String(cap)})
  const first = await openHost(root,'','activation',model)
  await first.close()
  const second = await openHost(next,'','activation',model)
  await second.close()
  assert.equal(JSON.parse(await readFile(join(next,'ledger.json'))).usage.budgetCap,cap-20)
})

test('removing the credential before a call reports UNVERIFIED and preserves the scan', async t=>{
  const {root,file,host} = await activation(t)
  try {
    await rm(file)
    await assert.rejects(host.send(body),{code:'UNVERIFIED'})
  } finally { await assert.rejects(host.close(),{code:'UNVERIFIED'}) }
  assert.equal(JSON.parse(await readFile(join(root,'status.json'))).status,'UNVERIFIED')
  assert.equal(JSON.parse(await readFile(join(root,'scan.json'))).hits,0)
})

test('the proxy fails on secret echoes spanning log chunks and file paths in binary outputs', async t=>{
  const {root,file,canary,host} = await activation(t)
  try {
    await writeFile(join(root,'console.log'),'x'.repeat(65530)+canary)
    await writeFile(join(root,'artifact.bin'),Buffer.from(file))
  } finally { await assert.rejects(host.close(), /HOST_CLEANUP/) }
  const scan = JSON.parse(await readFile(join(root,'scan.json')))
  assert.equal(scan.hits,2)
  assert(!JSON.stringify(scan).includes(canary))
})

for (const kind of ['absent','missing','invalid','inside evidence']) {
  test(kind+' credential cannot start a proxy or fall back to an ambient key', async t=>{
    const {root,file,env} = await fixture(t)
    await mkdir(root)
    if (kind==='absent') delete env.GIS_LAUNCHER_ENV_FILE
    if (kind==='missing') await rm(file)
    if (kind==='inside evidence') {
      env.GIS_LAUNCHER_ENV_FILE = join(root,'private.env')
      await writeFile(env.GIS_LAUNCHER_ENV_FILE,'DEEPSEEK_API_KEY='+randomUUID())
    }
    if (kind==='invalid') await writeFile(file,'DEEPSEEK_API_KEY="invalid key"')
    await assert.rejects(isolateLiveHost(env)(root,'','activation',model),{code:'UNVERIFIED'})
    assert.deepEqual(JSON.parse(await readFile(join(root,'startup.json'))),{stage:'credential',status:'UNVERIFIED'})
  })
}

for (const [script,...args] of [
  ['table-runner.mjs','--live',join(import.meta.dirname,'g1.json'),model,'1'],
  ['g8-host.mjs'], ['g8-batch.mjs'], ['lazy-activation.mjs',model],
]) {
  test(script+' reports UNVERIFIED without operator configuration', ()=>{
    const result = spawnSync(process.execPath,['--import','tsx/esm',join(import.meta.dirname,script),...args],{
      env:{PATH:process.env.PATH},encoding:'utf8',timeout:30000,
    })
    assert.equal(result.signal,null)
    assert.notEqual(result.status,0)
    assert.match(result.stderr,/UNVERIFIED/)
  })
  test(script+' stops before launching business work on an unavailable external file', async t=>{
    const {root,file,env} = await fixture(t)
    await rm(file)
    const result = spawnSync(process.execPath,['--import','tsx/esm',join(import.meta.dirname,script),...args],{
      env:{...env,GIS_E2E_EVIDENCE:root,GIS_TEST_PACKS:env.HOME,GIS_SANDBOX_MODE:'L1_BWRAP'},
      encoding:'utf8',timeout:30000,
    })
    assert.equal(result.signal,null)
    assert.notEqual(result.status,0)
    assert.match(result.stderr,/UNVERIFIED/)
    assert(!result.stdout.includes('"passed": true'))
    assert(!result.stderr.includes(file) && !result.stdout.includes(file))
    assert.equal(JSON.parse(await readFile(join(root,'startup.json'))).status,'UNVERIFIED')
  })
}
