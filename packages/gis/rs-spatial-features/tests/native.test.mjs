/** Exercise the packed directional NDVI texture plugin in a real standalone DSH Loader. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-rs-spatial-features'
const tool = 'raster.texture.glcm_contrast'
const sha = value => createHash('sha256').update(value).digest('hex')
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const write = (file,value) => writeFileSync(file, JSON.stringify(value,null,2)+'\n')
const workspace = resolve('workspace')
const runs = join(workspace, 'runs')
const scope = process.cwd()
const fixture=read('fixture.json')
const {inputs,named}=fixture
const report={status:'FAIL',loaded:import.meta.resolve(pkg),refusals:[],checks:{}}

test('packed NDVI texture runs alone in a native DSH Loader',async t=>{
  const inputHashes=()=>Object.fromEntries(inputs.flatMap(entry=>Object.values(entry)).map(asset=>asset.path)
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
    { id:'gis-rs-spatial-features',name:pkg,required:true,config },
  ])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_SPATIAL_FEATURES_REPORT,report)
  })
  ctx=await boot('gis-rs-spatial-features-native',profile,undefined,undefined,pathToFileURL(scope+'/').href)
  const gis=Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name),[pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry => entry.name),[tool])
  report.checks.registration=tool
  const agent=(id,cwd) => {
    const session=ctx.sessions.create(id,{meta:{cwd}})
    return {id:session.id,session,ctx}
  }
  const current=agent('texture-session',workspace)
  const outside=agent('outside-session',scope)
  const readOnly=agent('readonly-session',workspace)
  readOnly.session.append('sandbox/mode',{mode:'read-only'})
  const request=(name,output='unexpected',direction='east')=>({
    input:inputs[named[name]].declaration.path,direction,output:'runs/'+output,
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
  await refuse('unknown source','PATH_DENIED',{...request('constant'),input:'assets/unknown.json'})
  await refuse('wrong workspace','PATH_DENIED',request('constant'),outside)
  await refuse('read-only','PATH_DENIED',request('constant'),readOnly)
  await refuse('invalid offset direction','INVALID_REQUEST|enum|one of',request('constant','unexpected','west'))
  await refuse('raster passed as declaration','INVALID_REQUEST',{...request('constant'),input:'assets/constant-ndvi.tif'})
  await refuse('path traversal','INVALID_REQUEST',request('constant','../../outside'))
  await refuse('absent runs','PATH_DENIED',request('constant'))
  const escaped=join(scope,'outside-runs')
  mkdirSync(escaped)
  symlinkSync(escaped,runs)
  await refuse('linked runs','PATH_DENIED',request('constant'))
  assert.deepEqual(readdirSync(escaped),[])
  unlinkSync(runs)
  mkdirSync(runs)
  const raster=join(workspace,'assets/constant-ndvi.tif')
  const held=join(workspace,'assets/held.tif')
  renameSync(raster,held)
  symlinkSync(held,raster)
  try { await refuse('linked raster','PATH_DENIED',request('constant')) }
  finally { unlinkSync(raster); renameSync(held,raster) }
  for (const [input,code] of [
    ['changed-declaration','INPUT_CHANGED'],['mismatched-hash','DECLARATION_INVALID'],['changed-raster','INPUT_CHANGED'],
    ['wrong-unit-in-declaration','DECLARATION_INVALID'],['wrong-version','DECLARATION_INVALID'],['wrong-time','DECLARATION_INVALID'],
    ['wrong-grid','GRID_MISMATCH'],['wrong-unit','BAND_INVALID'],['scaled-ndvi','BAND_INVALID'],
    ['wrong-range','NDVI_VALUE_INVALID'],['wrong-mask-type','MASK_SCHEMA_INVALID'],
    ['wrong-mask-code','MASK_VALUE_INVALID'],['empty','NO_VALID_PIXELS'],['overbudget','BUDGET_EXCEEDED'],
    ['too-small','NO_VALID_PIXELS'],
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

  async function verify(name,output,direction='east') {
    const args=request(name,output,direction)
    const {result,id}=await call(args)
    assert.equal(result.isError,false,JSON.stringify(result))
    const value=result.value
    assert.equal(value.status,'SUCCEEDED')
    assert.equal(value.session_id,current.id)
    assert.equal(value.call_id,id)
    assert.equal(value.method,'GLCM_CONTRAST')
    assert.equal(value.direction,direction)
    assert.equal(value.pairsPerWindow,6)
    assert.equal(value.windowSize,3)
    assert.equal(value.noData,'NaN')
    assert.equal(value.quantization.levels,8)
    assert.equal(value.alignmentStatus,'UNVERIFIED')
    assert.equal(value.scienceStatus,'EXPLORATORY_ONLY')
    const receipt=read(join(workspace,value.receiptRef))
    assert.equal(receipt.schema_id,'gis-harness/ndvi-texture-receipt@1.0')
    assert.deepEqual(receipt.parameters,args)
    const entry=inputs[named[name]]
    assert.deepEqual(receipt.inputs.map(i=>i.ref).sort(),Object.values(entry).map(a=>a.path).sort())
    for (const input of receipt.inputs) assert.equal(input.sha256,before[input.ref])
    assert.deepEqual(read(join(workspace,args.output,'summary.json')),value)
    assert.deepEqual(Object.keys(receipt.outputs).sort(),['contrast.tif','summary.json'])
    for (const [ref,identity] of Object.entries(receipt.outputs)) {
      const bytes=readFileSync(join(workspace,args.output,ref))
      assert.equal(bytes.length,identity.bytes)
      assert.equal(sha(bytes),identity.sha256)
    }
    return value
  }
  report.checks.site=await verify('east-bay','east-bay-east')
  report.checks.siteSouth=await verify('east-bay','east-bay-south','south')
  assert(report.checks.site.nonzeroPixels>0 && report.checks.siteSouth.nonzeroPixels>0)
  assert.deepEqual(report.checks.site.counts,report.checks.siteSouth.counts)
  for (const [input,output,direction,expected] of [
    ['constant','constant-east','east',0],
    ['checkerboard','checker-east','east',49],
    ['stripes','stripe-east','east',49],
    ['stripes','stripe-south','south',0],
    ['rotated','rotated-east','east',0],
    ['boundary','boundary-east','east',0.5],
  ]) {
    report.checks[output]=await verify(input,output,direction)
    assert.deepEqual(report.checks[output].contrastRange,[expected,expected])
  }
  report.checks.seams=await verify('seams','seams-east')
  assert.equal(report.checks.seams.counts.missingNeighborhood,50)
  assert.deepEqual(report.checks.seams.sourceCounts,{eligible:1435,qualityExcluded:1,qualityUnknown:1,invalidNDVI:4})
  await refuse('result preservation','OUTPUT_CONFLICT',request('constant','constant-east'))
  assert.deepEqual(inputHashes(),before)
  assert.deepEqual(readdirSync(runs).sort(),
    ['boundary-east','checker-east','constant-east','east-bay-east','east-bay-south','rotated-east','seams-east','stripe-east','stripe-south'])
  assert(!readdirSync(tmpdir()).some(name=>name.startsWith('gis-rs-spatial-features-')))
  report.checks.sourceHashes=before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(),[])
  report.checks.disposed=true
  report.status='PASS'
})
