/** Verify the actual RTKLIB package inside the DSH Loader and native executor. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readlinkSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-ext-rtklib'
const tool = 'ext.rtklib.submit'
const name = 'gis-ext-rtklib'
const sha = value => createHash('sha256').update(value).digest('hex')
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const write = (file, value) => writeFileSync(file, JSON.stringify(value,null,2)+'\n')
const home = process.cwd()
const workspace = resolve('workspace')
const runs = join(workspace,'runs')
const { datasets, backendPath } = read('fixture.json')
const report = { status:'FAIL', loaded:import.meta.resolve(pkg), refusals:[], checks:{} }

function proc(pid, file, reader = readFileSync) {
  try { return reader('/proc/'+pid+'/'+file,'utf8') }
  catch (error) {
    if (['ENOENT','ESRCH','EACCES','EPERM'].includes(error.code)) return ''
    throw error
  }
}

function descendants(pid) {
  return proc(pid,'task/'+pid+'/children').trim().split(/\s+/u).filter(Boolean)
    .flatMap(child => [child,...descendants(child)])
}

test('packed RTKLIB validates paired inputs, records unsolved epochs and cancels the real solver', async t => {
  const hashes = () => Object.fromEntries(datasets.flatMap(item => [item.observation,item.navigation])
    .map(file => [file.path,sha(readFileSync(join(workspace,file.path)))]))
  const changed = join(workspace,'assets/changed.05o')
  unlinkSync(changed)
  writeFileSync(changed,'changed')
  const before = hashes()
  assert.deepEqual(Object.keys(networkInterfaces()),['lo'])
  const core = [
    {id:'session',name:'@deepseek-ai/dsh-session'},
    {id:'projection',name:'@deepseek-ai/dsh-session-projection'},
    {id:'system-prompt',name:'@deepseek-ai/dsh-system-prompt'},
    {id:'tools',name:'@deepseek-ai/dsh-tools'},
    {id:'executor',name:'@deepseek-ai/dsh-tool-executor-native'},
    {id:'subprocess',name:'@deepseek-ai/dsh-subprocess-local'},
    {id:'sandbox-policy',name:'@deepseek-ai/dsh-sandbox-policy',config:{mode:'workspace-write',workspaceRoot:workspace}},
  ]
  const plugin = {id:name,name:pkg,required:true,config:{workspaceRoot:workspace,backendPath,datasets}}
  const start = file => boot('gis-ext-rtklib-native',file,undefined,undefined,pathToFileURL(home+'/').href)
  const bad = resolve('bad-backend')
  writeFileSync(bad,'wrong binary')
  const invalid = resolve('cordis.invalid.yml')
  write(invalid,[...core,{...plugin,config:{...plugin.config,backendPath:bad}}])
  const rejected = await start(invalid)
  try { assert.deepEqual(rejected.tools.schemas(),[]) }
  finally { await rejected.fiber.dispose() }
  report.checks.binaryPin = true
  const profile = resolve('cordis.test.yml')
  write(profile,[...core,plugin])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_RTKLIB_REPORT,report)
  })
  ctx = await start(profile)
  const gis=Array.from(ctx.loader.entries()).filter(entry=>entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry=>entry.options.name),[pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry=>entry.name),[tool])
  report.checks.registration = tool
  const agent = (id,cwd) => {
    const session=ctx.sessions.create(id,{meta:{cwd}})
    return {id:session.id,session,ctx}
  }
  const current=agent('rtklib-session',workspace)
  const readOnly=agent('rtklib-readonly',workspace)
  readOnly.session.append('sandbox/mode',{mode:'read-only'})
  const request=(label='unexpected',dataset='gsi-0759')=>({dataset,output:'runs/'+label})
  let serial=0
  const call=async(args,who=current,signal=new AbortController().signal)=>{
    const id='rtk-'+ ++serial
    const {results}=await ctx.tools.execute({agent:who,signal,calls:[
      {type:'tool-call',id,name:tool,arguments:JSON.stringify(args)},
    ]})
    assert.equal(results.length,1)
    return {result:results[0].result,id}
  }
  const refuse=async(label,code,args,who,signal)=>{
    const {result}=await call(args,who,signal)
    assert.equal(result.isError,true,JSON.stringify(result))
    assert.match(JSON.stringify(result.content),new RegExp(code,'i'))
    assert.equal(result.value,undefined)
    report.refusals.push({label,code})
  }
  await refuse('unknown pair','PATH_DENIED',request('denied','unapproved'))
  await refuse('separate workspace','PATH_DENIED',request(),agent('outside',home))
  await refuse('read-only Session','PATH_DENIED',request(),readOnly)
  await refuse('missing runs','PATH_DENIED',request())
  const outside=join(home,'outside-runs')
  mkdirSync(outside)
  symlinkSync(outside,runs)
  await refuse('linked result directory','PATH_DENIED',request())
  assert.deepEqual(readdirSync(outside),[])
  unlinkSync(runs)
  mkdirSync(runs)
  const site=join(workspace,datasets[0].navigation.path)
  const held=join(workspace,'assets/held.05n')
  renameSync(site,held)
  symlinkSync(held,site)
  try { await refuse('linked NAV input','PATH_DENIED',request()) }
  finally { unlinkSync(site); renameSync(held,site) }
  await refuse('path injection','INVALID_REQUEST',request('../../escape'))
  for (const [key,code] of Object.entries({
    changed:'INPUT_CHANGED','bad-version':'UNSUPPORTED_RINEX','mixed-system':'UNSUPPORTED_RINEX',
    'bad-time-system':'UNSUPPORTED_RINEX','truncated-obs':'INVALID_RINEX','truncated-nav':'INVALID_RINEX',
    'no-solution':'NO_VALID_SOLUTION','bad-station':'OUTPUT_QC_FAILED',
  })) await refuse(key,code,request('unexpected',key))
  assert.deepEqual(readdirSync(runs),[])

  const stop = new AbortController()
  const spawn = ctx.subprocess.spawn.bind(ctx.subprocess)
  let exit, watch, worker
  ctx.subprocess.spawn = spec => {
    const processHandle = spawn(spec)
    if (spec.argv[0] === '/usr/bin/bwrap') {
      exit = processHandle.waitForExit()
      watch = (async()=>{
        const limit=Date.now()+4000
        while(Date.now()<limit) {
          for(const pid of descendants(process.pid)) {
            const exe=basename(proc(pid,'exe',readlinkSync))
            const state=proc(pid,'status').match(/^State:\s+(\S)/mu)?.[1]
            if(exe==='rnx2rtkp' && state && state!=='Z') {
              worker={pid:Number(pid),exe,state}
              stop.abort()
              return
            }
          }
          await delay(1)
        }
      })()
    }
    return processHandle
  }
  try {
    await refuse('actual solver cancellation','CANCELLED|aborted',request('cancelled','large'),current,stop.signal)
    await watch
    assert(worker && stop.signal.aborted && exit && await exit)
    assert.equal(proc(worker.pid,'status'),'')
    report.checks.cancelledWorkerExited=true
    report.checks.worker=worker
  } finally { ctx.subprocess.spawn=spawn }
  assert.deepEqual(readdirSync(runs),[])
  const assertClean=()=>assert(!readdirSync(tmpdir()).some(entry=>entry.startsWith(name+'-')))
  assertClean()

  const args=request('gps')
  const {result,id}=await call(args)
  assert.equal(result.isError,false,JSON.stringify(result))
  const summary=result.value
  const data=read(join(workspace,summary.positionsRef))
  const receipt=read(join(workspace,summary.receiptRef))
  assert.deepEqual(summary,read(join(runs,'gps/summary.json')))
  assert.deepEqual(summary.statistics,data.statistics)
  assert.equal(summary.reference.timeScale,'GPST')
  assert.equal(summary.reference.frameRealization,'UNVERIFIED')
  assert.equal(summary.scientificValidation,'NOT_EVALUATED')
  assert.equal(data.positions.length,115)
  assert.equal(data.unsolvedGpst.length,5)
  assert(data.positions.some(row=>row.epochGpst!==row.observationEpochGpst))
  assert.deepEqual(data.positions[0].ecefM,[-3976219.2244,3382373.392,3652513.1662])
  assert.equal(receipt.sessionId,current.session.id)
  assert.equal(receipt.callId,id)
  assert.deepEqual(receipt.parameters,args)
  assert.equal(receipt.execution.exitCode,0)
  assert.equal(receipt.input.observation.sha256,before[datasets[0].observation.path])
  assert.equal(receipt.input.navigation.sha256,before[datasets[0].navigation.path])
  assert.deepEqual(Object.keys(receipt.outputs).sort(),['gps-single.conf','positions.json','solution.pos','summary.json'])
  for (const [path,info] of Object.entries(receipt.outputs)) {
    const bytes=readFileSync(join(runs,'gps',path))
    assert.deepEqual(info,{bytes:bytes.length,sha256:sha(bytes)})
  }
  const published=readFileSync(join(runs,'gps/receipt.json'))
  await refuse('protect previous result','OUTPUT_CONFLICT',args)
  assert(readFileSync(join(runs,'gps/receipt.json')).equals(published))
  assert.deepEqual(hashes(),before)
  assert.deepEqual(readdirSync(runs),['gps'])
  assertClean()
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(),[])
  report.checks.disposed=true
  report.checks.summary=summary
  report.status='PASS'
})
