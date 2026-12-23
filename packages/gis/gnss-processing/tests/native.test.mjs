/** Exercise the packed GNSS observation reader through the native loader and executor. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readlinkSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg='@deepseek-ai/dsh-gis-gnss-processing'
const tool='gnss.inspect_observation'
const pluginName='gis-gnss-processing'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=file=>JSON.parse(readFileSync(file,'utf8'))
const write=(file,value)=>writeFileSync(file,JSON.stringify(value,null,2)+'\n')
const {inputs,runtimeRoot}=read('fixture.json')
const cwd=process.cwd()
const workspace=resolve('workspace')
const runs=join(workspace,'runs')
const report={status:'FAIL',loaded:import.meta.resolve(pkg),refusals:[],checks:{}}

function proc(pid,file,reader=readFileSync) {
  try { return reader('/proc/'+pid+'/'+file,'utf8') }
  catch(error) {
    if(['ENOENT','ESRCH','EACCES','EPERM'].includes(error.code)) return ''
    throw error
  }
}
function descendants(pid) {
  return proc(pid,'task/'+pid+'/children').trim().split(/\s+/u).filter(Boolean)
    .flatMap(child=>[child,...descendants(child)])
}

test('inspection chooses its own output directory and rejects a caller-supplied path',async t=>{
  const {apply}=await import(pkg)
  let registration
  await apply({
    tools:{register(definition){registration=definition;return ()=>{registration=undefined}}},
    effect(start){t.after(start())},
  },{workspaceRoot:workspace,runtimeRoot,inputs})
  assert.match(registration.description,/automatically.*runs\/gnss-.*inspectionRef.*receiptRef/u)
  const request={input_path:inputs[0].path,output_dir:'runs/custom'}
  await assert.rejects(registration.execute(request,{}),{
    code:'INVALID_REQUEST',message:/input_path.*max_epochs.*automatic/u,
  })
})

test('packed inspection enforces read and publish permissions, reports prefix QC and cancels a live worker',async t=>{
  const hashes=()=>Object.fromEntries(inputs.map(file=>[file.path,sha(readFileSync(join(workspace,file.path)))]))
  const changed=join(workspace,'assets/changed.21o')
  unlinkSync(changed)
  writeFileSync(changed,'mutated')
  const before=hashes()
  assert.deepEqual(Object.keys(networkInterfaces()),['lo'])
  const core=[
    {id:'session',name:'@deepseek-ai/dsh-session'},
    {id:'projection',name:'@deepseek-ai/dsh-session-projection'},
    {id:'system-prompt',name:'@deepseek-ai/dsh-system-prompt'},
    {id:'tools',name:'@deepseek-ai/dsh-tools'},
    {id:'executor',name:'@deepseek-ai/dsh-tool-executor-native'},
    {id:'subprocess',name:'@deepseek-ai/dsh-subprocess-local'},
    {id:'sandbox-policy',name:'@deepseek-ai/dsh-sandbox-policy',config:{mode:'workspace-write',workspaceRoot:workspace}},
  ]
  const config={workspaceRoot:workspace,runtimeRoot,inputs}
  const plugin={id:pluginName,name:pkg,required:true,config}
  const start=file=>boot(pluginName+'-native',file,undefined,undefined,pathToFileURL(cwd+'/').href)
  const fake=resolve('bad-runtime')
  mkdirSync(fake)
  write(join(fake,'runtime-manifest.json'),{files:{}})
  const invalid=resolve('cordis.invalid.yml')
  write(invalid,[...core,{...plugin,config:{...config,runtimeRoot:fake}}])
  const rejected=await start(invalid)
  try { assert.deepEqual(rejected.tools.schemas(),[]) }
  finally { await rejected.fiber.dispose() }
  report.checks.runtimeHashMismatch=true
  const profile=resolve('cordis.test.yml')
  write(profile,[...core,plugin])
  let ctx
  t.after(async()=>{
    await ctx?.fiber.dispose()
    write(process.env.GIS_GNSS_REPORT,report)
  })
  ctx=await start(profile)
  const gis=Array.from(ctx.loader.entries()).filter(entry=>entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry=>entry.options.name),[pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry=>entry.name),[tool])
  report.checks.registration=tool
  const agent=(id,path)=>{
    const session=ctx.sessions.create(id,{meta:{cwd:path}})
    return {id:session.id,session,ctx}
  }
  const current=agent('gnss-native',workspace)
  const readOnly=agent('gnss-readonly',workspace)
  readOnly.session.append('sandbox/mode',{mode:'read-only'})
  const request=(file='ab020270.21o',maximum)=>({
    input_path:'assets/'+file,...(maximum===undefined?{}:{max_epochs:maximum}),
  })
  let seq=0
  const call=async(args,who=current,signal=new AbortController().signal,id='inspect-'+ ++seq)=>{
    const {results}=await ctx.tools.execute({agent:who,signal,calls:[{type:'tool-call',id,name:tool,arguments:JSON.stringify(args)}]})
    assert.equal(results.length,1)
    return {result:results[0].result,id}
  }
  const refuse=async(label,code,args,who,signal,id)=>{
    const {result}=await call(args,who,signal,id)
    assert.equal(result.isError,true,JSON.stringify(result))
    assert.match(JSON.stringify(result.content),new RegExp(code,'i'))
    assert.equal(result.value,undefined)
    report.refusals.push({label,code})
  }
  await refuse('unapproved observation','PATH_DENIED',request('unapproved.21o'))
  await refuse('separate workspace','PATH_DENIED',request(),agent('outside',cwd))
  await refuse('readonly Session','PATH_DENIED',request(),readOnly)
  await refuse('missing runs','PATH_DENIED',request())
  const outside=join(cwd,'outside-runs')
  mkdirSync(outside)
  symlinkSync(outside,runs)
  await refuse('linked result directory','PATH_DENIED',request())
  assert.deepEqual(readdirSync(outside),[])
  unlinkSync(runs)
  mkdirSync(runs)
  const original=join(workspace,request().input_path)
  const held=join(workspace,'assets/held.21o')
  renameSync(original,held)
  symlinkSync(held,original)
  try { await refuse('linked observation','PATH_DENIED',request()) }
  finally { unlinkSync(original); renameSync(held,original) }
  await refuse('input traversal','INVALID_REQUEST',request('../ab020270.21o'))
  await refuse('compressed path','INVALID_REQUEST',request('ab020270.21o.gz'))
  await refuse('oversize epoch budget','INVALID_REQUEST',request('ab020270.21o',4097))
  for (const [label,code] of Object.entries({
    changed:'INPUT_CHANGED',oversize:'BUDGET_EXCEEDED',unsupported:'UNSUPPORTED_RINEX',
    'wrong-time':'UNSUPPORTED_RINEX',truncated:'INVALID_RINEX','out-of-order':'INVALID_RINEX',
  })) await refuse(label,code,request(label+'.21o'))
  assert.deepEqual(readdirSync(runs),[])

  const stop=new AbortController()
  const spawn=ctx.subprocess.spawn.bind(ctx.subprocess)
  let exit,watch,worker
  ctx.subprocess.spawn=spec=>{
    const handle=spawn(spec)
    if(spec.argv[0]==='/usr/bin/bwrap') {
      exit=handle.waitForExit()
      watch=(async()=>{
        const limit=Date.now()+4000
        while(Date.now()<limit) {
          for(const pid of descendants(process.pid)) {
            const exe=basename(proc(pid,'exe',readlinkSync))
            const state=proc(pid,'status').match(/^State:\s+(\S)/mu)?.[1]
            if(exe==='python3.14' && state && state!=='Z') {
              worker={pid:Number(pid),exe,state}
              stop.abort()
              return
            }
          }
          await delay(1)
        }
      })()
    }
    return handle
  }
  try {
    await refuse('running GeoRinex worker cancellation','CANCELLED|aborted',request(),current,stop.signal)
    await watch
    assert(worker && stop.signal.aborted && exit && await exit)
    assert.equal(proc(worker.pid,'status'),'')
    report.checks.cancelledWorkerExited=true
    report.checks.activeWorker=worker
  } finally { ctx.subprocess.spawn=spawn }
  assert.deepEqual(readdirSync(runs),[])
  const assertClean=()=>assert(!readdirSync(tmpdir()).some(entry=>entry.startsWith(pluginName+'-')))
  assertClean()
  const verify=async(label,args,fixedId)=>{
    const {result,id}=await call(args,current,undefined,fixedId)
    assert.equal(result.isError,false,JSON.stringify(result))
    const summary=result.value
    assert.equal(summary.scientificValidation,'NOT_EVALUATED')
    assert.equal(summary.statistics.timeScale,'GPS')
    const detail=read(join(workspace,summary.inspectionRef))
    const receipt=read(join(workspace,summary.receiptRef))
    assert.deepEqual(detail.statistics,summary.statistics)
    assert.deepEqual(detail.checks,summary.checks)
    assert.equal(receipt.sessionId,current.session.id)
    assert.equal(receipt.callId,id)
    assert.equal(receipt.execution.exitCode,0)
    assert.equal(receipt.input.sha256,before[args.input_path])
    assert.equal(receipt.backend.version,'1.16.2')
    for(const [file,info] of Object.entries(receipt.outputs)) {
      const data=readFileSync(join(workspace,summary.receiptRef,'..',file))
      assert.deepEqual(info,{bytes:data.length,sha256:sha(data)})
    }
    report.checks[label]=summary
    return summary
  }
  const full=await verify('full',request(),'public-complete')
  assert.equal(full.statistics.epochsScanned,2880)
  assert.equal(full.statistics.totalEpochs,2880)
  assert.equal(full.statistics.observationsPresent,180744)
  assert.equal(full.statistics.observationsMissing,32112)
  assert.equal(full.statistics.phaseLossOfLockBit0,1017)
  assert.equal(full.checks.intervalConsistency,'PASS')
  const prefix=await verify('prefix',request('ab020270.21o',3))
  assert.equal(prefix.statistics.epochsScanned,3)
  assert.equal(prefix.statistics.totalEpochs,null)
  assert.equal(prefix.statistics.complete,false)
  assert.equal(prefix.statistics.stopReason,'EPOCH_LIMIT')
  const single=await verify('single',request('ab020270.21o',1))
  assert.equal(single.checks.intervalConsistency,'UNKNOWN')
  assert.equal((await verify('gap',request('gap.21o'))).checks.intervalConsistency,'WARN')
  assert.equal((await verify('unflagged',request('no-lli.21o'))).checks.lossOfLockIndicators,'UNKNOWN')
  assert.equal((await verify('power',request('power.21o'))).statistics.powerFailureEpochs,1)
  const previous=readFileSync(join(workspace,full.receiptRef))
  await refuse('protect previous result','OUTPUT_CONFLICT',request(),current,undefined,'public-complete')
  assert(readFileSync(join(workspace,full.receiptRef)).equals(previous))
  assert.deepEqual(hashes(),before)
  assert.equal(readdirSync(runs).length,6)
  assertClean()
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(),[])
  report.checks.disposed=true
  report.status='PASS'
})
