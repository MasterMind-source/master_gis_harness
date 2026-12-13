/** Exercise the packed vegetation proxy plugin in a real standalone DSH Loader. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-rs-app-vegetation'
const tool = 'raster.forest_mask'
const sha = value => createHash('sha256').update(value).digest('hex')
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const write = (file,value) => writeFileSync(file, JSON.stringify(value,null,2)+'\n')
const workspace = resolve('workspace')
const runs = join(workspace, 'runs')
const scope = process.cwd()
const fixture=read('fixture.json')
const {inputs,named}=fixture
const report={status:'FAIL',loaded:import.meta.resolve(pkg),refusals:[],checks:{}}

test('packed vegetation proxy runs alone in a native DSH Loader',async t=>{
  const inputHashes=()=>Object.fromEntries(inputs.flatMap(entry=>[entry.declaration,entry.ndvi,entry.quality]).map(asset=>asset.path)
    .map(path=>[path,sha(readFileSync(join(workspace,path)))]))
  const before=inputHashes()
  assert.deepEqual(Object.keys(networkInterfaces()),['lo'])
  const config={workspaceRoot:workspace,inputs}
  const profile = resolve('cordis.test.yml')
  write(profile,[
    { id:'session', name:'@deepseek-ai/dsh-session' },
    { id:'projection', name:'@deepseek-ai/dsh-session-projection' },
    { id:'system-prompt', name:'@deepseek-ai/dsh-system-prompt' },
    { id:'tools', name:'@deepseek-ai/dsh-tools' },
    { id:'executor', name:'@deepseek-ai/dsh-tool-executor-native' },
    { id:'subprocess', name:'@deepseek-ai/dsh-subprocess-local' },
    { id:'sandbox-policy', name:'@deepseek-ai/dsh-sandbox-policy',config:{mode:'workspace-write',workspaceRoot:workspace} },
    { id:'gis-rs-app-vegetation',name:pkg,required:true,config },
  ])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_VEGETATION_REPORT,report)
  })
  ctx=await boot('gis-rs-app-vegetation-native',profile,undefined,undefined,pathToFileURL(scope+'/').href)
  const gis=Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name),[pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry => entry.name),[tool])
  report.checks.registration=tool
  const agent=(id,cwd) => {
    const session=ctx.sessions.create(id,{meta:{cwd}})
    return {id:session.id,session,ctx}
  }
  const current=agent('vegetation-session',workspace)
  const outside=agent('outside-session',scope)
  const readOnly=agent('readonly-session',workspace)
  readOnly.session.append('sandbox/mode',{mode:'read-only'})
  const request=(name,output='unexpected',threshold=.5)=>({
    input:inputs[named[name]].declaration.path,threshold,
    threshold_basis:name==='east-bay'?'Demonstration cutoff 0.5 for the fixed Oakland hills window':'Known cutoff for independent control',
    output:'runs/'+output,
  })
  let sequence=0
  const call=async (args,who=current,signal=new AbortController().signal) => {
    const id='test-'+ ++sequence
    const {results}=await ctx.tools.execute({agent:who,signal,calls:[
      {type:'tool-call',name:tool,arguments:JSON.stringify(args),id}
    ]})
    assert.equal(results.length,1)
    return {result:results[0].result,id}
  }
  async function refuse(label,code,args,who,signal) {
    const {result}=await call(args,who,signal)
    assert.equal(result.isError,true,JSON.stringify(result))
    assert.match(JSON.stringify(result.content),new RegExp(code,'i'))
    assert.equal(result.value,undefined)
    report.refusals.push({label,code})
  }
  await refuse('unknown source','PATH_DENIED',{...request('control'),input:'assets/unknown.json'})
  await refuse('wrong workspace','PATH_DENIED',request('control'),outside)
  await refuse('read-only','PATH_DENIED',request('control'),readOnly)
  await refuse('threshold underflow','INVALID_REQUEST',request('control','unexpected',-1.1))
  await refuse('threshold overflow','INVALID_REQUEST',request('control','unexpected',1.1))
  await refuse('undocumented threshold','INVALID_REQUEST',{...request('control'),threshold_basis:' '})
  await refuse('path traversal','INVALID_REQUEST',request('control','../../outside'))
  await refuse('absent runs','PATH_DENIED',request('control'))
  const escaped=join(scope,'outside-runs')
  mkdirSync(escaped)
  symlinkSync(escaped,runs)
  await refuse('linked runs','PATH_DENIED',request('control'))
  assert.deepEqual(readdirSync(escaped),[])
  unlinkSync(runs)
  mkdirSync(runs)
  const raster=join(workspace,'assets/control-ndvi.tif')
  const held=join(workspace,'assets/held.tif')
  renameSync(raster,held)
  symlinkSync(held,raster)
  try { await refuse('linked raster','PATH_DENIED',request('control')) }
  finally { unlinkSync(raster); renameSync(held,raster) }
  for (const [input,code] of [
    ['changed-declaration','INPUT_CHANGED'],['mismatched-hash','DECLARATION_INVALID'],['changed-raster','INPUT_CHANGED'],
    ['wrong-unit-in-declaration','DECLARATION_INVALID'],['wrong-version','DECLARATION_INVALID'],['wrong-time','DECLARATION_INVALID'],
    ['wrong-grid','GRID_MISMATCH'],['wrong-unit','BAND_INVALID'],['scaled-ndvi','BAND_INVALID'],
    ['wrong-range','NDVI_VALUE_INVALID'],['wrong-mask-type','MASK_SCHEMA_INVALID'],
    ['wrong-mask-code','MASK_VALUE_INVALID'],['empty','NO_VALID_PIXELS'],['overbudget','BUDGET_EXCEEDED'],
  ]) await refuse(input,code,request(input))
  const controller=new AbortController()
  const original=ctx.subprocess.spawn.bind(ctx.subprocess)
  let exit,timer
  ctx.subprocess.spawn=spec => {
    const handle=original(spec)
    if (spec.argv[0]==='/usr/bin/bwrap') {
      exit=handle.waitForExit()
      timer=setTimeout(()=>controller.abort(),65)
    }
    return handle
  }
  try {
    await refuse('running worker cancellation','CANCELLED|aborted',request('east-bay','cancelled'),current,controller.signal)
    assert(controller.signal.aborted && exit && await exit)
    report.checks.cancelledWorkerExited=true
  } finally {
    clearTimeout(timer)
    ctx.subprocess.spawn=original
  }
  assert.deepEqual(readdirSync(runs),[])

  async function verify(name,output=name,threshold=.5) {
    const args=request(name,output,threshold)
    const {result,id}=await call(args)
    assert.equal(result.isError,false,JSON.stringify(result))
    const value=result.value
    assert.equal(value.status,'SUCCEEDED')
    assert.equal(value.session_id,current.id)
    assert.equal(value.call_id,id)
    assert.equal(value.threshold,threshold)
    assert.equal(value.comparison,'NDVI >= threshold')
    assert.deepEqual(value.codes,{belowThreshold:0,matched:1,unassessed:255})
    assert.equal(value.semantic,'VEGETATION_PROXY')
    assert.equal(value.alignmentStatus,'UNVERIFIED')
    assert.equal(value.scienceStatus,'EXPLORATORY_ONLY')
    const receipt=read(join(workspace,value.receiptRef))
    assert.equal(receipt.schema_id,'gis-harness/vegetation-proxy-receipt@1.0')
    assert.deepEqual(receipt.parameters,args)
    const entry=inputs[named[name]]
    assert.deepEqual(receipt.inputs.map(i=>i.ref).sort(),Object.values(entry).map(a=>a.path).sort())
    for (const input of receipt.inputs) assert.equal(input.sha256,before[input.ref])
    assert.deepEqual(read(join(workspace,args.output,'summary.json')),value)
    assert.deepEqual(Object.keys(receipt.outputs).sort(),['forest-mask.tif','summary.json'])
    for (const [ref,identity] of Object.entries(receipt.outputs)) {
      const bytes=readFileSync(join(workspace,args.output,ref))
      assert.equal(bytes.length,identity.bytes)
      assert.equal(sha(bytes),identity.sha256)
    }
    return value
  }
  report.checks.site=await verify('east-bay')
  assert(report.checks.site.counts.matched>0 && report.checks.site.counts.belowThreshold>0)
  report.checks.control=await verify('control')
  assert.deepEqual(report.checks.control.counts,
    {matched:3,belowThreshold:3,qualityExcluded:1,qualityUnknown:1,invalidNDVI:4})
  assert.equal(report.checks.control.fractionOfEvaluated,.5)
  report.checks.zero=await verify('control','zero',0)
  assert.equal(report.checks.zero.counts.matched,5)
  report.checks.none=await verify('control','none',1)
  assert.equal(report.checks.none.counts.matched,0)
  await refuse('result preservation','OUTPUT_CONFLICT',request('control','control'))
  assert.deepEqual(inputHashes(),before)
  assert.deepEqual(readdirSync(runs).sort(),['control','east-bay','none','zero'])
  assert(!readdirSync(tmpdir()).some(name=>name.startsWith('gis-rs-app-vegetation-')))
  report.checks.sourceHashes=before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(),[])
  report.checks.disposed=true
  report.status='PASS'
})
