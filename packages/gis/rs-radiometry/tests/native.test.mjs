/** Exercise the packed reflectance decoder in a real standalone DSH Loader. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-rs-radiometry'
const tool = 'raster.radiometry.decode_surface_reflectance'
const sha = value => createHash('sha256').update(value).digest('hex')
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const write = (file,value) => writeFileSync(file, JSON.stringify(value,null,2)+'\n')
const workspace = resolve('workspace')
const runs = join(workspace, 'runs')
const scope = process.cwd()
const fixtures = read('fixture.json').datasets
const control = fixtures[2]
const report = { status: 'FAIL', loaded: import.meta.resolve(pkg), refusals: [], checks: {} }

test('packed SR decoder reads real data and controls with native authorization and cancellation', async t => {
  const sourceHashes = () => Object.fromEntries(fixtures.flatMap(row => [row.raster,row.metadata])
    .map(row => [row.path, sha(readFileSync(join(workspace,row.path)))]))
  const before = sourceHashes()
  assert.deepEqual(Object.keys(networkInterfaces()),['lo'])
  symlinkSync(join(workspace,control.raster.path),join(workspace,'assets/linked.TIF'))
  const config = { workspaceRoot:workspace,datasets:[
    ...fixtures,
    {...control,id:'changed',raster:{...control.raster,sha256:'0'.repeat(64)}},
    {...control,id:'linked',raster:{...control.raster,path:'assets/linked.TIF'}},
  ] }
  const profile = resolve('cordis.test.yml')
  write(profile,[
    { id:'session', name:'@deepseek-ai/dsh-session' },
    { id:'projection', name:'@deepseek-ai/dsh-session-projection' },
    { id:'system-prompt', name:'@deepseek-ai/dsh-system-prompt' },
    { id:'tools', name:'@deepseek-ai/dsh-tools' },
    { id:'executor', name:'@deepseek-ai/dsh-tool-executor-native' },
    { id:'subprocess', name:'@deepseek-ai/dsh-subprocess-local' },
    { id:'sandbox-policy', name:'@deepseek-ai/dsh-sandbox-policy',config:{mode:'workspace-write',workspaceRoot:workspace} },
    { id:'gis-rs-radiometry',name:pkg,required:true,config },
  ])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_RAD_REPORT,report)
  })
  ctx=await boot('gis-rs-radiometry-native',profile,undefined,undefined,pathToFileURL(scope+'/').href)
  const gis=Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name),[pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry => entry.name),[tool])
  report.checks.registration=tool
  const agent=(id,cwd) => {
    const session=ctx.sessions.create(id,{meta:{cwd}})
    return {id:session.id,session,ctx}
  }
  const current=agent('radiometry-session',workspace)
  const outside=agent('outside-session',scope)
  const readOnly=agent('readonly-session',workspace)
  readOnly.session.append('sandbox/mode',{mode:'read-only'})
  const request=(dataset_ref,output_name='unexpected') => ({dataset_ref,output_name})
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
  await refuse('unregistered','PATH_DENIED',request('not-registered'))
  await refuse('wrong scope','PATH_DENIED',request(control.id),outside)
  await refuse('read-only','PATH_DENIED',request(control.id),readOnly)
  await refuse('arbitrary argument','INVALID_REQUEST',{...request(control.id),scale:1})
  await refuse('output traversal','INVALID_REQUEST',request(control.id,'../escape'))
  await refuse('absent runs','PATH_DENIED',request(control.id))
  const escaped=join(scope,'outside-runs')
  mkdirSync(escaped)
  symlinkSync(escaped,runs)
  await refuse('linked output directory','PATH_DENIED',request(control.id))
  assert.deepEqual(readdirSync(escaped),[])
  unlinkSync(runs)
  mkdirSync(runs)
  await refuse('changed raster','INPUT_CHANGED',request('changed'))
  await refuse('linked raster','PATH_DENIED',request('linked'))
  await refuse('wrong MTL scale','INVALID_CALIBRATION',request('wrong-scale'))
  await refuse('unsupported projection','UNSUPPORTED_GRID',request('unsupported-grid'))
  await refuse('non-UInt16','INVALID_RASTER',request('wrong-datatype'))
  await refuse('nonzero NoData','UNSUPPORTED_VALIDITY',request('wrong-nodata'))
  await refuse('translated source grid','GRID_MISMATCH',request('grid-mismatch'))
  await refuse('wrong band','BAND_MISMATCH',request('band-mismatch'))
  await refuse('window outside scene','WINDOW_OUTSIDE',request('outside-window'))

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
    await refuse('running worker cancellation','CANCELLED|aborted',request(control.id,'cancelled'),current,controller.signal)
    assert(controller.signal.aborted && exit && await exit)
    report.checks.cancelledWorkerExited=true
  } finally {
    clearTimeout(timer)
    ctx.subprocess.spawn=original
  }
  assert.deepEqual(readdirSync(runs),[])

  async function verify(dataset,name,expectedPixels) {
    const {result,id}=await call(request(dataset.id,name))
    assert.equal(result.isError,false,JSON.stringify(result))
    const value=result.value
    assert.equal(value.status,'SUCCEEDED')
    assert.equal(value.band,dataset.band)
    assert.equal(value.session_id,current.id)
    assert.equal(value.call_id,id)
    assert.equal(value.crs,'EPSG:32624')
    assert.equal(value.output_datatype,'Float32')
    assert.equal(value.output_nodata,'NaN')
    assert.equal(value.pixel_qa,'NONE_APPLIED')
    assert.equal(value.scientific_validation,'UNVERIFIED')
    assert.deepEqual(value.dimensions,[dataset.window.width,dataset.window.height])
    assert.equal(value.valid_pixels+value.fill_pixels,dataset.window.width*dataset.window.height)
    if (expectedPixels) assert.deepEqual(
      [value.valid_pixels,value.fill_pixels,value.negative_pixels,value.above_one_pixels],expectedPixels)
    const receipt=read(join(workspace,value.receipt_ref))
    assert.equal(receipt.schema_id,'gis-harness/landsat-sr-decode-receipt@1.0')
    assert.deepEqual(receipt.inputs.map(i=>i.sha256),[dataset.metadata.sha256,dataset.raster.sha256])
    assert.deepEqual(read(join(runs,name,'summary.json')),value)
    for (const [ref,identity] of Object.entries(receipt.outputs)) {
      const bytes=readFileSync(join(runs,name,ref))
      assert.equal(bytes.length,identity.bytes)
      assert.equal(sha(bytes),identity.sha256)
    }
    return value
  }
  report.checks.red=await verify(fixtures[0],'greenland-red')
  report.checks.nir=await verify(fixtures[1],'greenland-nir')
  assert(report.checks.red.valid_pixels>0&&report.checks.red.fill_pixels>0)
  report.checks.control=await verify(control,'encoded-control',[10,2,2,3])
  assert.equal(report.checks.control.acquired_utc,'2024-02-29T23:59:59.1234567Z')
  assert.deepEqual(report.checks.control.geotransform,[500030,30,0,4109970,0,-30])
  report.checks.control_nir=await verify(fixtures[3],'near-infrared-control',[10,2,2,3])
  report.checks.fill=await verify(fixtures[4],'fill-only',[0,4,0,0])
  assert.equal(report.checks.fill.minimum,null)
  assert.equal(report.checks.fill.maximum,null)
  await refuse('receipt preservation','OUTPUT_CONFLICT',request(control.id,'encoded-control'))
  assert.deepEqual(sourceHashes(),before)
  assert.deepEqual(readdirSync(runs).sort(),['encoded-control','fill-only','greenland-nir','greenland-red','near-infrared-control'])
  assert(!readdirSync(tmpdir()).some(name=>name.startsWith('gis-rs-radiometry-')))
  report.checks.sourceHashes=before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(),[])
  report.checks.disposed=true
  report.status='PASS'
})
