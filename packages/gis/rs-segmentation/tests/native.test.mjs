/** Exercise the packed NDVI region segmentation plugin in a real standalone DSH Loader. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-rs-segmentation'
const tool = 'raster.segment_regions'
const sha = value => createHash('sha256').update(value).digest('hex')
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const write = (file,value) => writeFileSync(file, JSON.stringify(value,null,2)+'\n')
const workspace = resolve('workspace')
const runs = join(workspace, 'runs')
const scope = process.cwd()
const fixture=read('fixture.json')
const {inputs,named}=fixture
const report={status:'FAIL',loaded:import.meta.resolve(pkg),refusals:[],checks:{}}

test('packed NDVI segmentation runs alone in a native DSH Loader',async t=>{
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
    { id:'gis-rs-segmentation',name:pkg,required:true,config },
  ])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_SEGMENTATION_REPORT,report)
  })
  ctx=await boot('gis-rs-segmentation-native',profile,undefined,undefined,pathToFileURL(scope+'/').href)
  const gis=Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name),[pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry => entry.name),[tool])
  report.checks.registration=tool
  const agent=(id,cwd) => {
    const session=ctx.sessions.create(id,{meta:{cwd}})
    return {id:session.id,session,ctx}
  }
  const current=agent('segmentation-session',workspace)
  const outside=agent('outside-session',scope)
  const readOnly=agent('readonly-session',workspace)
  readOnly.session.append('sandbox/mode',{mode:'read-only'})
  const request=(name,output='unexpected',levels=4)=>({
    input:inputs[named[name]].declaration.path,levels,output:'runs/'+output,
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
  await refuse('unknown source','PATH_DENIED',{...request('rooms'),input:'assets/unknown.json'})
  await refuse('wrong workspace','PATH_DENIED',request('rooms'),outside)
  await refuse('read-only','PATH_DENIED',request('rooms'),readOnly)
  await refuse('invalid quantization level','INVALID_REQUEST|enum|one of',request('rooms','unexpected',5))
  await refuse('raster passed as declaration','INVALID_REQUEST',{...request('rooms'),input:'assets/rooms-ndvi.tif'})
  await refuse('path traversal','INVALID_REQUEST',request('rooms','../../outside'))
  await refuse('absent runs','PATH_DENIED',request('rooms'))
  const escaped=join(scope,'outside-runs')
  mkdirSync(escaped)
  symlinkSync(escaped,runs)
  await refuse('linked runs','PATH_DENIED',request('rooms'))
  assert.deepEqual(readdirSync(escaped),[])
  unlinkSync(runs)
  mkdirSync(runs)
  const raster=join(workspace,'assets/rooms-ndvi.tif')
  const held=join(workspace,'assets/held.tif')
  renameSync(raster,held)
  symlinkSync(held,raster)
  try { await refuse('linked raster','PATH_DENIED',request('rooms')) }
  finally { unlinkSync(raster); renameSync(held,raster) }
  for (const [input,code] of [
    ['changed-declaration','INPUT_CHANGED'],['mismatched-hash','DECLARATION_INVALID'],['changed-raster','INPUT_CHANGED'],
    ['wrong-unit-in-declaration','DECLARATION_INVALID'],['wrong-version','DECLARATION_INVALID'],['wrong-time','DECLARATION_INVALID'],
    ['wrong-grid','GRID_MISMATCH'],['wrong-unit','BAND_INVALID'],['scaled-ndvi','BAND_INVALID'],
    ['wrong-range','NDVI_VALUE_INVALID'],['wrong-mask-type','MASK_SCHEMA_INVALID'],
    ['wrong-mask-code','MASK_VALUE_INVALID'],['empty','NO_VALID_PIXELS'],['overbudget','BUDGET_EXCEEDED'],
    ['too-many-regions','BUDGET_EXCEEDED'],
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

  async function verify(name,output,levels=4) {
    const args=request(name,output,levels)
    const {result,id}=await call(args)
    assert.equal(result.isError,false,JSON.stringify(result))
    const value=result.value
    assert.equal(value.status,'SUCCEEDED')
    assert.equal(value.session_id,current.id)
    assert.equal(value.call_id,id)
    assert.equal(value.method,'QUANTIZED_NDVI_CONNECTED_REGIONS')
    assert.equal(value.connectivity,4)
    assert.equal(value.noData,0)
    assert.equal(value.quantization.levels,levels)
    assert.equal(value.idScope,'PER_RESULT')
    assert.equal(value.alignmentStatus,'UNVERIFIED')
    assert.equal(value.scienceStatus,'EXPLORATORY_ONLY')
    const receipt=read(join(workspace,value.receiptRef))
    assert.equal(receipt.schema_id,'gis-harness/ndvi-region-receipt@1.0')
    assert.deepEqual(receipt.parameters,args)
    const entry=inputs[named[name]]
    assert.deepEqual(receipt.inputs.map(i=>i.ref).sort(),Object.values(entry).map(a=>a.path).sort())
    for (const input of receipt.inputs) assert.equal(input.sha256,before[input.ref])
    assert.deepEqual(read(join(workspace,args.output,'summary.json')),value)
    assert.deepEqual(Object.keys(receipt.outputs).sort(),['adjacency.csv','objects.csv','segments.tif','summary.json'])
    for (const [ref,identity] of Object.entries(receipt.outputs)) {
      const bytes=readFileSync(join(workspace,args.output,ref))
      assert.equal(bytes.length,identity.bytes)
      assert.equal(sha(bytes),identity.sha256)
    }
    return value
  }
  report.checks.site=await verify('east-bay','east-bay-8',8)
  report.checks.siteCoarse=await verify('east-bay','east-bay-4',4)
  await verify('east-bay','east-bay-repeat',8)
  for (const file of ['segments.tif','objects.csv','adjacency.csv']) {
    assert(readFileSync(join(runs,'east-bay-8',file)).equals(readFileSync(join(runs,'east-bay-repeat',file))))
  }
  report.checks.deterministic=true
  assert(report.checks.site.objectCount>report.checks.siteCoarse.objectCount)
  assert.equal(report.checks.site.assignedPixels,65534)
  report.checks.rooms=await verify('rooms','rooms-4')
  assert.equal(report.checks.rooms.objectCount,5)
  assert.equal(report.checks.rooms.adjacencyCount,5)
  assert.equal(report.checks.rooms.sharedEdgeCount,6)
  assert.deepEqual(report.checks.rooms.sourceCounts,{eligible:16,qualityExcluded:1,qualityUnknown:1,invalidNDVI:2})
  assert.equal(readFileSync(join(runs,'rooms-4','adjacency.csv'),'utf8'),
    'object_id_a,object_id_b,shared_edge_count\n1,2,1\n1,4,1\n2,3,1\n2,4,2\n3,5,1\n')
  report.checks.checker=await verify('checkerboard','checker-4')
  assert.equal(report.checks.checker.objectCount,25)
  assert.equal(report.checks.checker.adjacencyCount,40)
  assert.equal(report.checks.checker.largestObjectPixels,1)
  report.checks.edges4=await verify('bin-edges','bin-edges-4',4)
  report.checks.edges8=await verify('bin-edges','bin-edges-8',8)
  assert.equal(report.checks.edges4.objectCount,3)
  assert.equal(report.checks.edges8.objectCount,4)
  report.checks.long=await verify('long-regions','long-regions-8',8)
  assert.equal(report.checks.long.objectCount,3)
  await refuse('result preservation','OUTPUT_CONFLICT',request('rooms','rooms-4'))
  assert.deepEqual(inputHashes(),before)
  assert.deepEqual(readdirSync(runs).sort(),
    ['bin-edges-4','bin-edges-8','checker-4','east-bay-4','east-bay-8','east-bay-repeat','long-regions-8','rooms-4'])
  assert(!readdirSync(tmpdir()).some(name=>name.startsWith('gis-rs-segmentation-')))
  report.checks.sourceHashes=before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(),[])
  report.checks.disposed=true
  report.status='PASS'
})
