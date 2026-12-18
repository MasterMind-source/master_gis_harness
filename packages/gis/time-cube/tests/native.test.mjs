import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { PluginPackages } from '@deepseek-ai/dsh-app-boot'

const name='@deepseek-ai/dsh-gis-time-cube'
const tool='cube.aggregate_rasters'
const sha=bytes=>createHash('sha256').update(bytes).digest('hex')
const json=path=>JSON.parse(readFileSync(path,'utf8'))
const oracle=json('oracle.json')

test('published plugin builds and verifies a native NOAA OISST cube',async t=>{
  const ctx=new Context()
  const checks=[]
  const report={status:'FAIL',package:import.meta.resolve(name),checks}
  t.after(async()=>{
    await ctx.fiber.dispose()
    writeFileSync(process.env.GIS_CUBE_HOST_REPORT,JSON.stringify(report,null,2)+'\n')
  })
  const workspace=resolve('workspace')
  const outside=resolve('outside')
  const outputRoot=join(workspace,'runs')
  mkdirSync(outside)
  const original=oracle.assets.find(asset=>asset.id==='control-a')
  symlinkSync(join(workspace,original.path),join(workspace,'alias.tif'))
  const entries=[
    {id:'session',name:'@deepseek-ai/dsh-session'},
    {id:'session-projection',name:'@deepseek-ai/dsh-session-projection'},
    {id:'system-prompt',name:'@deepseek-ai/dsh-system-prompt'},
    {id:'tools',name:'@deepseek-ai/dsh-tools'},
    {id:'executor',name:'@deepseek-ai/dsh-tool-executor-native'},
    {id:'subprocess',name:'@deepseek-ai/dsh-subprocess-local'},
    {id:'sandbox-policy',name:'@deepseek-ai/dsh-sandbox-policy',config:{workspaceRoot:workspace,mode:'workspace-write'}},
    {id:'gis-time-cube',name,config:{workspaceRoot:workspace,backendRoot:process.env.DSH_GIS_CUBE_BACKEND_DIR,
      assets:[...oracle.assets,{...original,id:'alias',path:'alias.tif'}],masks:oracle.masks,maxBins:3}},
  ]
  ctx.baseUrl=pathToFileURL(process.cwd()+'/').href
  await ctx.plugin(Loader)
  await ctx.plugin(PluginPackages)
  ctx.loader.builtins.include=Include
  const profile=resolve('cordis.test.yml')
  writeFileSync(profile,JSON.stringify(entries))
  await ctx.loader.create({name:'cordis:include',config:{path:pathToFileURL(profile).href}})
  await ctx.loader.await()
  await Promise.all([...ctx.loader.entries()].filter(entry=>entry.fiber).map(entry=>entry.fiber.await()))
  assert.deepEqual([...ctx.loader.entries()].filter(entry=>entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
    .map(entry=>entry.options.name),[name])
  report.schemas=ctx.tools.schemas()
  assert.deepEqual(report.schemas.map(entry=>entry.name),[tool])
  const agent=(id,cwd)=>{
    const session=ctx.sessions.create(id,{meta:{cwd}})
    return {id:session.id,session,ctx}
  }
  const current=agent('gis-cube-fixture',workspace)
  const unapproved=agent('gis-cube-outside',outside)
  const readOnly=agent('gis-cube-read-only',workspace)
  readOnly.session.append('sandbox/mode',{mode:'read-only'})
  const observation=(id,override={})=>{
    const asset=oracle.assets.find(entry=>entry.id===id)
    return {asset_ref:id,band:asset.band,acquired_at:asset.acquiredAt,qa_ref:asset.qaId,...override}
  }
  const window={start:'2024-01-01T00:00:00Z',end:'2024-01-07T00:00:00Z',step_seconds:172800}
  const base={schema_version:'1',observations:['sst-04','sst-02','sst-01'].map(id=>observation(id)),window,
    operation:'mean',measurement_kind:'intensive',unit:oracle.unit,min_valid:2,output_dir:'real-mean'}
  let id=0
  async function call(args,who=current,signal=new AbortController().signal) {
    const result=await ctx.tools.execute({agent:who,signal,calls:[
      {type:'tool-call',id:'cube-'+(++id),name:tool,arguments:JSON.stringify(args)},
    ]})
    assert.equal(result.results.length,1)
    return result.results[0].result
  }
  async function value(args) {
    const result=await call(args)
    assert.equal(result.isError,false,JSON.stringify(result))
    const data=result.value
    assert(data)
    assert.equal(data.scientific_status,'UNVERIFIED')
    assert.deepEqual(data.qc,{status:'PASS',readback:true})
    assert.deepEqual(data.artifacts.map(entry=>entry.path).sort(),
      ['cube.nc','manifest.json','qa.tif','qc.json'].map(file=>'runs/'+args.output_dir+'/'+file))
    for (const artifact of data.artifacts) {
      const bytes=readFileSync(join(workspace,artifact.path))
      assert.equal(bytes.length,artifact.bytes)
      assert.equal(sha(bytes),artifact.sha256)
    }
    const manifest=json(join(workspace,data.source_evidence))
    assert.equal(manifest.run_id,data.run_id)
    assert.equal(manifest.call_id,data.call_id)
    assert.equal(manifest.session_id,current.id)
    assert.deepEqual(manifest.summary,data.summary)
    assert.deepEqual(manifest.count_precedence,['source_nodata','qa_excluded','valid'])
    assert.deepEqual(json(join(outputRoot,args.output_dir,'qc.json')).summary,data.summary)
    for (const obs of manifest.inputs) {
      const source=oracle.assets.find(asset=>asset.id===obs.asset_ref)
      const mask=oracle.masks.find(item=>item.id===obs.qa_ref)
      assert.equal(obs.input_sha256,oracle.files[source.path])
      assert.equal(obs.qa_sha256,oracle.files[mask.path])
    }
    return {data,manifest}
  }
  async function refuse(code,args,who=current) {
    const result=await call(args,who)
    assert.equal(result.isError,true,JSON.stringify(result))
    assert.equal(result.value,undefined)
    assert.match(JSON.stringify(result.content),new RegExp(code))
    return result.content
  }

  await refuse('UNAUTHORIZED_DATASET',base)
  symlinkSync(outside,outputRoot)
  try { await refuse('UNAUTHORIZED_DATASET',base) }
  finally { unlinkSync(outputRoot) }
  mkdirSync(outputRoot)
  assert.deepEqual(readdirSync(outside),[])
  const mean=await value(base)
  const count=await value({...base,operation:'count',min_valid:1,output_dir:'real-count'})
  assert.deepEqual(mean.data.time_axis,{start_utc:'2024-01-01T00:00:00.000000Z',end_utc:'2024-01-07T00:00:00.000000Z',
    step_seconds:172800,bins:3})
  assert.equal(mean.data.summary.empty_bins,1)
  assert.equal(mean.data.grid_identity.width,32)
  assert.equal(mean.data.grid_identity.height,32)
  assert.deepEqual(mean.data.grid_identity,count.data.grid_identity)
  assert.deepEqual(mean.manifest.inputs.map(input=>[input.asset_ref,input.bin_index]),[['sst-01',0],['sst-02',0],['sst-04',1]])
  assert.equal(mean.data.summary.n_total,3072)
  assert.equal(mean.data.summary.n_nodata,384)
  assert.equal(mean.data.summary.n_excluded_qa,2)
  assert.equal(mean.data.summary.n_valid,2686)
  assert(mean.data.summary.unsupported_cells>count.data.summary.unsupported_cells)
  assert.equal(mean.data.unit,oracle.unit)
  assert.equal(count.data.unit,'1')
  checks.push('published standalone package, native registration, NOAA OISST time, grid, quality counts and hashed artifact readback')

  const daily={start:window.start,end:'2024-01-02T00:00:00Z',step_seconds:86400}
  const control={...base,window:daily,min_valid:2,output_dir:'control-mean',
    observations:[observation('control-b'),observation('control-a',{acquired_at:'2023-12-31T19:00:00-05:00'})]}
  const synthetic=await value(control)
  assert.deepEqual(synthetic.data.summary,{observations:2,bins:1,empty_bins:0,output_cells:4,n_total:8,n_valid:5,
    n_excluded_qa:2,n_nodata:1,unsupported_cells:3})
  const fail={...control,min_valid:1,output_dir:'refused'}
  const withSecond=(id,override)=>[observation('control-a'),observation(id,override)]
  const endpoint=await refuse('INVALID_INTERVAL',{...fail,observations:[observation('control-end')]})
  report.endpoint=endpoint
  await refuse('DUPLICATE_TIMESTAMP',{...fail,observations:withSecond('duplicate',{acquired_at:'2024-01-01T01:00:00+01:00'})})
  await refuse('INVALID_TIME',{...fail,observations:withSecond('control-b',{acquired_at:'2024-01-01T12:00:00-00:00'})})
  await refuse('INVALID_TIME',{...fail,observations:withSecond('control-b',{acquired_at:'2024-01-01T12:00:00.000001Z'})})
  await refuse('INVALID_TIME',{...fail,window:{...daily,start:'2024-02-30T00:00:00Z'}})
  await refuse('INVALID_INTERVAL',{...fail,window:{...daily,step_seconds:80000}})
  await refuse('BUDGET_EXCEEDED',{...fail,window:{...daily,step_seconds:60}})
  await refuse('GRID_MISMATCH',{...fail,observations:withSecond('shifted')})
  await refuse('GRID_MISMATCH',{...fail,observations:withSecond('shifted-mask')})
  await refuse('QA_REQUIRED',{...fail,observations:withSecond('bad-qa')})
  await refuse('QA_REQUIRED',{...fail,observations:withSecond('control-b',{qa_ref:'control-a-qa'})})
  await refuse('FIELD_NOT_ALLOWED',{...fail,observations:withSecond('control-b',{band:2})})
  await refuse('UNIT_INCOMPATIBLE',{...fail,observations:withSecond('scaled')})
  await refuse('UNIT_INCOMPATIBLE',{...fail,observations:withSecond('other-variable')})
  await refuse('UNIT_INCOMPATIBLE',{...fail,unit:'kelvin'})
  await refuse('UNAUTHORIZED_DATASET',fail,unapproved)
  await refuse('UNAUTHORIZED_DATASET',fail,readOnly)
  await refuse('UNAUTHORIZED_DATASET',{...fail,observations:withSecond('control-b',{asset_ref:'alias',qa_ref:original.qaId})})
  await refuse('UNAUTHORIZED_DATASET',{...fail,observations:withSecond('control-b',{asset_ref:'/tmp/source.tif'})})
  await refuse('INVALID_SCHEMA',{...fail,output_dir:'../escape'})
  await refuse('OUTPUT_EXISTS',base)
  const sidecar=join(workspace,original.path+'.msk')
  writeFileSync(sidecar,'unexpected sidecar')
  try { await refuse('INPUT_CHANGED',fail) }
  finally { unlinkSync(sidecar) }
  checks.push('window endpoints, UTC-equivalent duplicate, microsecond identity and finite bin budget',
    'exact raster and mask grid, QA values, band, variable, scale and unit validation',
    'approved writable Session, stable single-file inputs and output collision protection')

  async function duringCompute(action) {
    const deadline=Date.now()+5000
    while (Date.now()<deadline) {
      const children=readFileSync('/proc/self/task/'+process.pid+'/children','utf8').trim().split(/\s+/)
      for (const pid of children.filter(Boolean)) {
        let cmd
        try { cmd=readFileSync('/proc/'+pid+'/cmdline','utf8') }
        catch (error) { if (error.code==='ENOENT') continue; throw error }
        if (cmd.includes('/host/runner.py')) {
          action()
          return pid
        }
      }
      await delay(5)
    }
    throw Error('Missing sandbox process')
  }
  const controller=new AbortController()
  const cancelled=call({...control,output_dir:'cancelled'},current,controller.signal)
  const pid=await duringCompute(()=>controller.abort())
  const result=await cancelled
  assert.equal(result.isError,true)
  assert.match(JSON.stringify(result.content),/CANCELLED|aborted/i)
  assert.throws(()=>readFileSync('/proc/'+pid+'/status'),{code:'ENOENT'})
  assert(!readdirSync(outputRoot).includes('cancelled'))
  const raced=refuse('OUTPUT_EXISTS',{...control,output_dir:'raced'})
  await duringCompute(()=>mkdirSync(join(outputRoot,'raced')))
  await raced
  assert.deepEqual(readdirSync(join(outputRoot,'raced')),[])
  assert.deepEqual((await value({...control,output_dir:'control-retry'})).data.summary,synthetic.data.summary)
  assert(!readdirSync(outputRoot).includes('refused'))
  assert(readdirSync(tmpdir()).every(entry=>!entry.startsWith('gis-time-cube-')))
  assert(readdirSync(outputRoot).every(entry=>!entry.startsWith('.gis-time-cube-')))
  for (const [file,expected] of Object.entries(oracle.files)) assert.equal(sha(readFileSync(join(workspace,file))),expected)
  const own=[...ctx.loader.entries()].find(entry=>entry.options.name===name)
  await own.fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(),[])
  checks.push('worker cancellation settles before retry, atomic no-replace race, no leaked staging, source hashes unchanged and tool disposal')
  Object.assign(report,{status:'PASS',nativeEntries:entries.map(entry=>entry.name),mean:mean.data,count:count.data,control:synthetic.data})
})
