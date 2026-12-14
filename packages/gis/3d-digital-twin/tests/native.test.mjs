/** Test packed offline object state projection in the Assembly Loader and native tool executor. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readlinkSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg='@deepseek-ai/dsh-gis-3d-digital-twin'
const tool='three_d.twin.project_state'
const pluginName='gis-3d-digital-twin'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const read=file=>JSON.parse(readFileSync(file,'utf8'))
const write=(file,value)=>writeFileSync(file,JSON.stringify(value,null,2)+'\n')
const {inputs,requests}=read('fixture.json')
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

test('packed twin replay checks event-time policy, permissions and cancellation',async t=>{
  const hashes=()=>Object.fromEntries(inputs.map(file=>[file.mappingPath,sha(readFileSync(join(workspace,file.mappingPath)))]))
  const changed=join(workspace,'assets/changed-mapping/mapping.json')
  unlinkSync(changed)
  writeFileSync(changed,'mutated')
  const changedAsset=join(workspace,'assets/changed-observations/observations.json')
  unlinkSync(changedAsset)
  writeFileSync(changedAsset,'mutated')
  const before=hashes()
  const publicObservations=join(workspace,'assets/public/observations.json')
  const observationsBefore=sha(readFileSync(publicObservations))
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
  const config={workspaceRoot:workspace,inputs}
  const plugin={id:pluginName,name:pkg,required:true,config}
  const profile=resolve('cordis.test.yml')
  write(profile,[...core,plugin])
  let ctx
  t.after(async()=>{
    await ctx?.fiber.dispose()
    write(process.env.GIS_LOCAL_TWIN_REPORT,report)
  })
  ctx=await boot(pluginName+'-native',profile,undefined,undefined,pathToFileURL(cwd+'/').href)
  const gis=Array.from(ctx.loader.entries()).filter(entry=>entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry=>entry.options.name),[pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry=>entry.name),[tool])
  report.checks.registration=tool
  const agent=(id,path)=>{
    const session=ctx.sessions.create(id,{meta:{cwd:path}})
    return {id:session.id,session,ctx}
  }
  const current=agent('mesh-native',workspace)
  const readOnly=agent('mesh-readonly',workspace)
  readOnly.session.append('sandbox/mode',{mode:'read-only'})
  const request=(file='public',output='unexpected')=>({...requests[file],output_dir:'runs/'+output})
  let seq=0
  const call=async(args,who=current,signal=new AbortController().signal)=>{
    const id='mesh-'+ ++seq
    const {results}=await ctx.tools.execute({agent:who,signal,calls:[{type:'tool-call',id,name:tool,arguments:JSON.stringify(args)}]})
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
  await refuse('unapproved source','PATH_DENIED',request('unapproved'))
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
  const original=join(workspace,request().mapping_ref)
  const held=join(workspace,'assets/public/held.json')
  renameSync(original,held)
  symlinkSync(held,original)
  try { await refuse('linked source','PATH_DENIED',request()) }
  finally { unlinkSync(original); renameSync(held,original) }
  await refuse('input traversal','INVALID_REQUEST',{...request(),mapping_ref:'assets/../mapping.json'})
  await refuse('output traversal','INVALID_REQUEST',request('public','../../outside'))
  await refuse('absolute source','INVALID_REQUEST',{...request(),mapping_ref:original})
  await refuse('revision mismatch','REVISION_MISMATCH',{...request(),bundle_revision:'0'.repeat(64)})
  await refuse('unknown request version','INVALID_REQUEST',{...request(),schema_version:'2'})
  const heldObservation=join(workspace,'assets/public/held-observations.json')
  renameSync(publicObservations,heldObservation)
  symlinkSync(heldObservation,publicObservations)
  try { await refuse('linked observation file','PATH_DENIED',request()) }
  finally { unlinkSync(publicObservations); renameSync(heldObservation,publicObservations) }
  await refuse('unknown cutoff offset','INVALID_TIME',{...request(),as_of:'2024-01-15T00:37:00-00:00'})
  for(const [label,code] of Object.entries({
    'changed-mapping':'INPUT_CHANGED','changed-observations':'INPUT_CHANGED','missing-events':'PATH_DENIED',
    'mapping-version':'MAPPING_VERSION_MISMATCH','mapping-target':'MAPPING_CONFLICT','mapping-stream':'MAPPING_CONFLICT',
    'bad-freshness':'INVALID_MAPPING',unit:'OBSERVATION_REFERENCE_MISMATCH',datum:'OBSERVATION_REFERENCE_MISMATCH',
    'unknown-stream':'UNMAPPED_STREAM',quality:'INVALID_QUALITY','missing-offset':'INVALID_TIME','invalid-offset':'INVALID_TIME',
    'bad-day':'INVALID_TIME','value-string':'INVALID_VALUE',precision:'INVALID_VALUE','remote-link':'INVALID_OBSERVATION',
    'id-conflict':'OBSERVATION_ID_CONFLICT','duplicate-json':'INVALID_JSON',oversized:'BUDGET_EXCEEDED',
  })) await refuse(label,code,request(label))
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
    await refuse('running twin projection worker cancellation','CANCELLED|aborted',request('large','cancelled'),current,stop.signal)
    await watch
    assert(worker && stop.signal.aborted && exit && await exit)
    assert.equal(proc(worker.pid,'status'),'')
    report.checks.cancelledWorkerExited=true
    report.checks.activeWorker=worker
  } finally { ctx.subprocess.spawn=spawn }
  assert.deepEqual(readdirSync(runs),[])
  const assertClean=()=>assert(!readdirSync(tmpdir()).some(entry=>entry.startsWith(pluginName+'-')))
  assertClean()
  const results=new Map()
  const cases=[
    [request('public','projected'),['MISSING','CURRENT']],
    [{...request('public','boundary'),as_of:'2024-01-15T01:06:00Z'},['MISSING','CURRENT']],
    [{...request('public','stale'),as_of:'2024-01-15T01:06:00.000001Z'},['MISSING','STALE']],
    [request('policy','policy'),['STALE','CONFLICT','MISSING']],
    [request('policy-reordered','reordered'),['STALE','CONFLICT','MISSING']],
    [request('equivalent','equivalent'),['MISSING','CURRENT']],
    [request('empty','empty'),['MISSING','MISSING']],
  ]
  for (const [args,statuses] of cases) {
    const {result,id}=await call(args)
    assert.equal(result.isError,false,JSON.stringify(result))
    const summary=result.value
    const projection=read(join(workspace,summary.projection_ref))
    const receipt=read(join(workspace,summary.receipt_ref))
    assert.deepEqual(projection.states.map(row=>row.status),statuses)
    assert.deepEqual(projection.counts,summary.counts)
    assert.equal(receipt.sessionId,current.session.id)
    assert.equal(receipt.callId,id)
    assert.equal(receipt.input.revision,args.bundle_revision)
    assert.equal(receipt.input.mappingSha256,before[args.mapping_ref])
    for(const [file,info] of Object.entries(receipt.outputs)) {
      const data=readFileSync(join(workspace,summary.receipt_ref,'..',file))
      assert.deepEqual(info,{bytes:data.length,sha256:sha(data)})
    }
    results.set(args.output_dir,{summary,projection,receipt})
  }
  const main=results.get('runs/projected')
  assert.deepEqual(main.summary.counts,{objects:2,states:2,current:1,stale:0,missing:1,conflicts:0,
    inputEvents:22,uniqueEvents:22,duplicateEvents:0,futureEvents:8,excludedQualityEvents:7,eligibleEvents:7})
  assert.equal(main.summary.asOf,'2024-01-15T00:37:00.000000Z')
  assert.deepEqual(main.projection.states.map(row=>row.observation?.resultDecimal ?? null),[null,'0.999'])
  assert.equal(main.projection.states[1].observation.ageMicros,60000000)
  assert.equal(results.get('runs/boundary').projection.states[1].observation.ageMicros,360000000)
  assert.equal(results.get('runs/stale').projection.states[1].observation.ageMicros,360000001)
  const policy=results.get('runs/policy').projection
  assert.equal(policy.counts.duplicateEvents,1)
  assert.equal(policy.states[1].conflict.observationCount,2)
  assert.deepEqual(policy.states,results.get('runs/reordered').projection.states)
  assert.deepEqual(policy.counts,results.get('runs/reordered').projection.counts)
  assert.equal(policy.states[0].observation.resultDecimal,'1.234567891')
  assert.equal(results.get('runs/equivalent').projection.states[1].observation.id,'a-agreeing')
  assert.equal(results.get('runs/equivalent').projection.states[1].observation.agreeingObservations,2)
  const beforeReceipt=readFileSync(join(workspace,main.summary.receipt_ref))
  await refuse('protect previous result','OUTPUT_CONFLICT',request('public','projected'))
  assert(readFileSync(join(workspace,main.summary.receipt_ref)).equals(beforeReceipt))
  assert.deepEqual(hashes(),before)
  assert.equal(sha(readFileSync(publicObservations)),observationsBefore)
  assert.deepEqual(readdirSync(runs).sort(),[...results.keys()].map(path=>path.slice(5)).sort())
  report.checks.summary=main.summary
  report.checks.replayCases=results.size
  assertClean()
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(),[])
  report.checks.disposed=true
  report.status='PASS'
})
