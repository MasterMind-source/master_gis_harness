/** Exercise the packed reference-label preparation plugin in a real standalone DSH Loader. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-rs-classification'
const tool = 'raster.reference_mask.prepare'
const sha = value => createHash('sha256').update(value).digest('hex')
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const write = (file,value) => writeFileSync(file, JSON.stringify(value,null,2)+'\n')
const workspace = resolve('workspace')
const runs = join(workspace, 'runs')
const scope = process.cwd()
const assets=read('fixture.json').assets
const control=assets.find(asset=>asset.path==='assets/control.tif')
const report={status:'FAIL',loaded:import.meta.resolve(pkg),refusals:[],checks:{}}

test('packed reference mask runs independently and preserves class semantics',async t=>{
  const inputHashes=()=>Object.fromEntries(assets.flatMap(asset=>[asset.path,asset.declaration.path])
    .map(path=>[path,sha(readFileSync(join(workspace,path)))]))
  const before=inputHashes()
  assert.deepEqual(Object.keys(networkInterfaces()),['lo'])
  symlinkSync(join(workspace,control.declaration.path),join(workspace,'assets/linked.json'))
  const config={workspaceRoot:workspace,assets:[...assets,
    {...control,path:'assets/linked-declaration.tif',declaration:{...control.declaration,path:'assets/linked.json'}}]}
  const profile = resolve('cordis.test.yml')
  write(profile,[
    { id:'session', name:'@deepseek-ai/dsh-session' },
    { id:'projection', name:'@deepseek-ai/dsh-session-projection' },
    { id:'system-prompt', name:'@deepseek-ai/dsh-system-prompt' },
    { id:'tools', name:'@deepseek-ai/dsh-tools' },
    { id:'executor', name:'@deepseek-ai/dsh-tool-executor-native' },
    { id:'subprocess', name:'@deepseek-ai/dsh-subprocess-local' },
    { id:'sandbox-policy', name:'@deepseek-ai/dsh-sandbox-policy',config:{mode:'workspace-write',workspaceRoot:workspace} },
    { id:'gis-rs-classification',name:pkg,required:true,config },
  ])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_CLASSIFICATION_REPORT,report)
  })
  ctx=await boot('gis-rs-classification-native',profile,undefined,undefined,pathToFileURL(scope+'/').href)
  const gis=Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name),[pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry => entry.name),[tool])
  report.checks.registration=tool
  const agent=(id,cwd) => {
    const session=ctx.sessions.create(id,{meta:{cwd}})
    return {id:session.id,session,ctx}
  }
  const current=agent('reference-session',workspace)
  const outside=agent('outside-session',scope)
  const readOnly=agent('readonly-session',workspace)
  readOnly.session.append('sandbox/mode',{mode:'read-only'})
  const request=(input,output='unexpected')=>({
    inputRaster:'assets/'+input+'.tif',sourceType:'DECLARED_GEOTIFF_REFERENCE',outputDir:'runs/'+output,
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
  await refuse('unknown source','PATH_DENIED',request('unapproved'))
  await refuse('wrong workspace','PATH_DENIED',request('control'),outside)
  await refuse('read-only','PATH_DENIED',request('control'),readOnly)
  await refuse('unapproved dynamic map','INVALID_REQUEST',{...request('control'),classMap:[]})
  await refuse('legacy source mode','INVALID_REQUEST',{...request('control'),sourceType:'EXTERNAL_ENVI_REFERENCE'})
  await refuse('output traversal','INVALID_REQUEST',request('control','../../outside'))
  await refuse('input URI','INVALID_REQUEST',{...request('control'),inputRaster:'https://example.org/raster.tif'})
  await refuse('absent runs','PATH_DENIED',request('control'))
  const escaped=join(scope,'outside-runs')
  mkdirSync(escaped)
  symlinkSync(escaped,runs)
  await refuse('linked runs','PATH_DENIED',request('control'))
  assert.deepEqual(readdirSync(escaped),[])
  unlinkSync(runs)
  mkdirSync(runs)
  const raster=join(workspace,'assets/control.tif')
  const held=join(workspace,'assets/held.tif')
  renameSync(raster,held)
  symlinkSync(held,raster)
  try { await refuse('linked raster','PATH_DENIED',request('control')) }
  finally { unlinkSync(raster); renameSync(held,raster) }
  await refuse('linked declaration','PATH_DENIED',request('linked-declaration'))
  for (const [input,code] of [
    ['changed-raster','INPUT_CHANGED'],['changed-declaration','INPUT_CHANGED'],
    ['wrong-binding','DECLARATION_INVALID'],['malformed','DECLARATION_INVALID'],['wrong-version','DECLARATION_INVALID'],
    ['wrong-nodata','NODATA_MISMATCH'],['wrong-source-domain','CLASS_MAP_INVALID'],
    ['duplicate-source','CLASS_MAP_INVALID'],['overlapping-unknown','CLASS_MAP_INVALID'],
    ['invalid-target','CLASS_MAP_INVALID'],['duplicate-target','CLASS_MAP_INVALID'],
    ['undeclared','CLASS_VALUE_UNDECLARED'],['float-labels','BAND_INVALID'],
    ['multi-labels','BAND_INVALID'],['scaled','BAND_INVALID'],
    ['bad-grid','UNSUPPORTED_GRID'],['budget','BUDGET_EXCEEDED'],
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
    await refuse('running worker cancellation','CANCELLED|aborted',request('worldcover-rotterdam','cancelled'),current,controller.signal)
    assert(controller.signal.aborted && exit && await exit)
    report.checks.cancelledWorkerExited=true
  } finally {
    clearTimeout(timer)
    ctx.subprocess.spawn=original
  }
  assert.deepEqual(readdirSync(runs),[])

  async function verify(args,counts) {
    const {result,id}=await call(args)
    assert.equal(result.isError,false,JSON.stringify(result))
    const value=result.value
    assert.equal(value.status,'SUCCEEDED')
    assert.equal(value.session_id,current.id)
    assert.equal(value.call_id,id)
    assert.equal(value.labelsEvidence,'DECLARED_REFERENCE')
    assert.equal(value.scientificValidation,'UNVERIFIED')
    assert.equal(value.outputDatatype,'Byte')
    assert.equal(value.outputNoData,0)
    assert.equal(value.outputUnknown,255)
    assert.deepEqual(value.counts,counts)
    const receipt=read(join(workspace,value.receiptRef))
    assert.equal(receipt.schema_id,'gis-harness/reference-mask-receipt@1.0')
    assert.deepEqual(receipt.parameters,args)
    const asset=assets.find(asset=>asset.path===args.inputRaster)
    assert.deepEqual(receipt.inputs.map(i=>i.sha256),[before[args.inputRaster],before[asset.declaration.path]])
    assert.deepEqual(read(join(workspace,args.outputDir,'summary.json')),value)
    const classes=read(join(workspace,value.classLabelsRef))
    assert.equal(classes.schema_id,'gis-harness/reference-label-raster@1.0')
    assert.equal(classes.raster_ref,value.referenceMask)
    assert.equal(classes.raster_sha256,receipt.outputs['reference-mask.tif'].sha256)
    assert.deepEqual(classes.classes,receipt.declaration.classes)
    for (const [ref,identity] of Object.entries(receipt.outputs)) {
      const bytes=readFileSync(join(workspace,args.outputDir,ref))
      assert.equal(bytes.length,identity.bytes)
      assert.equal(sha(bytes),identity.sha256)
    }
    return value
  }
  report.checks.worldcover=await verify(request('worldcover-rotterdam','worldcover'),
    {mapped:261782,unknown:362,sourceNoData:0,sourceMasked:0})
  assert.equal(report.checks.worldcover.coordinateUnit,'degree')
  assert.deepEqual(report.checks.worldcover.classCounts.map(x=>x.pixels),[37707,12000,132580,79495])
  report.checks.control=await verify(request('control','control'),{mapped:6,unknown:2,sourceNoData:2,sourceMasked:2})
  assert.equal(report.checks.control.coordinateUnit,'metre')
  assert.deepEqual(report.checks.control.classCounts.map(x=>x.pixels),[2,3,1])
  report.checks.uint16=await verify(request('uint16-control','uint16-control'),
    {mapped:3,unknown:1,sourceNoData:0,sourceMasked:0})
  report.checks.unknown=await verify(request('all-unknown','all-unknown'),
    {mapped:0,unknown:9,sourceNoData:0,sourceMasked:0})
  await refuse('result preservation','OUTPUT_CONFLICT',request('control','control'))
  assert.deepEqual(inputHashes(),before)
  assert.deepEqual(readdirSync(runs).sort(),['all-unknown','control','uint16-control','worldcover'])
  assert(!readdirSync(tmpdir()).some(name=>name.startsWith('gis-rs-classification-')))
  report.checks.sourceHashes=before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(),[])
  report.checks.disposed=true
  report.status='PASS'
})
