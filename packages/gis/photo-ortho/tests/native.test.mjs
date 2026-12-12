import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-photo-ortho'
const tool = 'photo.ortho_process'
const sha = data => createHash('sha256').update(data).digest('hex')
const read = file => JSON.parse(readFileSync(file,'utf8'))
const write = (file,value) => writeFileSync(file,JSON.stringify(value,null,2)+'\n')
const workspace = resolve('workspace')
const inputs = read('fixture.json')
const baseline = inputs.datasets[0]
const scope = process.cwd()
const report = { status: 'FAIL', loaded: import.meta.resolve(pkg), refusals: [], checks: {} }

test('packed GDAL fixed-grid mosaic through standalone DSH, native GDAL runtime and native cancellation', async t => {
  const runs = join(workspace,'runs')
  const inputsBefore = Object.fromEntries(baseline.images.map(row => [row.path, sha(readFileSync(join(workspace,row.path)))]))
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo'])
  symlinkSync(join(workspace,baseline.images[0].path),join(workspace,'assets/linked.tif'))
  const config = {
    workspaceRoot: workspace,
    datasets: [
      ...inputs.datasets,
      {...baseline,id:'changed',images:[{...baseline.images[0],sha256:'0'.repeat(64)},...baseline.images.slice(1)]},
      {...baseline,id:'linked',images:[{...baseline.images[0],path:'assets/linked.tif'},...baseline.images.slice(1)]},
    ],
  }
  const entries = [
    { id:'session',name:'@deepseek-ai/dsh-session' },
    { id:'projection',name:'@deepseek-ai/dsh-session-projection' },
    { id:'system-prompt',name:'@deepseek-ai/dsh-system-prompt' },
    { id:'tools',name:'@deepseek-ai/dsh-tools' },
    { id:'executor',name:'@deepseek-ai/dsh-tool-executor-native' },
    { id:'subprocess',name:'@deepseek-ai/dsh-subprocess-local' },
    { id:'sandbox-policy',name:'@deepseek-ai/dsh-sandbox-policy',config:{mode:'workspace-write',workspaceRoot:workspace} },
    { id:'gis-photo-ortho',name:pkg,required:true,config },
  ]
  const profile = resolve('cordis.test.yml')
  write(profile, entries)
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_ORTHO_REPORT, report)
  })
  ctx = await boot('gis-photo-ortho-native', profile, undefined, undefined, pathToFileURL(scope+'/').href)
  const gis = Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name), [pkg])
  assert.deepEqual(ctx.tools.schemas().map(tool => tool.name), [tool])
  report.checks.registration = tool
  const agent = (id,cwd) => {
    const session = ctx.sessions.create(id,{meta:{cwd}})
    return { id:session.id,session,ctx }
  }
  const current = agent('photo-ortho-native-session',workspace)
  const outside = agent('outside-session',scope)
  const readOnly = agent('readonly-session',workspace)
  readOnly.session.append('sandbox/mode',{mode:'read-only'})
  const request = (dataset_ref,output_name='unexpected') => ({dataset_ref,output_name,mode:'MOSAIC_GEOREFERENCED'})
  let sequence = 0
  const call = async (args, who = current, signal = new AbortController().signal) => {
    const id = 'test-' + ++sequence
    const {results} = await ctx.tools.execute({agent:who,signal,calls:[
      {type:'tool-call',name:tool,arguments:JSON.stringify(args),id},
    ]})
    assert.equal(results.length,1)
    return {result:results[0].result,id}
  }
  async function refuse(label,code,args,who,signal) {
    const {result} = await call(args,who,signal)
    assert.equal(result.isError,true,JSON.stringify(result))
    assert.match(JSON.stringify(result.content),new RegExp(code,'i'))
    assert.equal(result.value,undefined)
    report.refusals.push({label,code})
  }

  await refuse('unknown dataset','PATH_DENIED',request('unknown'))
  await refuse('wrong scope','PATH_DENIED',request(baseline.id),outside)
  await refuse('read-only scope','PATH_DENIED',request(baseline.id),readOnly)
  await refuse('arbitrary argument','INVALID_REQUEST',{...request(baseline.id),argv:['mapper']})
  await refuse('outside output','INVALID_REQUEST',request(baseline.id,'../escape'))
  await refuse('absent runs directory','PATH_DENIED',request(baseline.id))
  const outsideRuns=join(scope,'outside-runs')
  mkdirSync(outsideRuns)
  symlinkSync(outsideRuns,runs)
  await refuse('linked runs directory','PATH_DENIED',request(baseline.id))
  assert.deepEqual(readdirSync(outsideRuns),[])
  unlinkSync(runs)
  mkdirSync(runs)
  await refuse('changed input digest','INPUT_CHANGED',request('changed'))
  await refuse('linked image','PATH_DENIED',request('linked'))
  await refuse('invalid raster','INVALID_RASTER',request('not-geotiff'))
  await refuse('source dimension over budget','BUDGET_EXCEEDED',request('oversized-source'))
  await refuse('non-binary alpha','UNSUPPORTED_VALIDITY',request('bad-alpha'))
  await refuse('CRS mismatch','CRS_MISMATCH',request('wrong-crs'))
  await refuse('one tile outside approved grid','NO_COVERAGE',request('outside-coverage'))
  await refuse('unsupported sizing or rectification mode','UNSUPPORTED_MODE|enum|MOSAIC_GEOREFERENCED',
    {...request(baseline.id),mode:'ORTHORECTIFY'})

  const controller=new AbortController()
  const original=ctx.subprocess.spawn.bind(ctx.subprocess)
  let exit, timer
  ctx.subprocess.spawn=spec => {
    const handle=original(spec)
    if (spec.argv[0]==='/usr/bin/bwrap') {
      exit=handle.waitForExit()
      timer=setTimeout(()=>controller.abort(),60)
    }
    return handle
  }
  try {
    await refuse('active worker cancelled','CANCELLED|aborted',request(baseline.id,'cancelled'),current,controller.signal)
    assert(controller.signal.aborted && exit && await exit)
    report.checks.cancelledWorkerExited=true
  } finally {
    clearTimeout(timer)
    ctx.subprocess.spawn=original
  }
  assert.deepEqual(readdirSync(runs),[])
  const {result,id}=await call(request(baseline.id,'boulder-mosaic'))
  assert.equal(result.isError,false,JSON.stringify(result))
  const response=result.value
  assert.equal(response.status,'SUCCEEDED')
  assert.equal(response.mode,'MOSAIC_GEOREFERENCED')
  assert.equal(response.crs,'EPSG:26913')
  assert.deepEqual(response.dimensions,[528,336])
  assert.equal(response.valid_pixels,163840)
  assert.equal(response.overlap_pixels,20480)
  assert.equal(response.uncovered_pixels,13568)
  assert.deepEqual(response.coverage_window,{column_offset:8,row_offset:8,width:512,height:320})
  assert.equal(response.uncovered_inside_window_pixels,0)
  assert.equal(response.uncovered_outside_window_pixels,13568)
  assert.deepEqual(response.tiles.map(row=>row.winner_pixels),[81920,81920])
  assert.equal(response.session_id,current.id)
  assert.equal(response.call_id,id)
  assert.equal(response.scientific_validation,'UNVERIFIED')
  const receipt=read(join(workspace,response.receipt_ref))
  const summary=read(join(runs,'boulder-mosaic','summary.json'))
  assert.deepEqual(Object.fromEntries(Object.keys(response).map(key=>[key,summary[key]])),response)
  assert.deepEqual(receipt.inputs.map(input=>input.sha256),baseline.images.map(input=>input.sha256))
  for (const [name,meta] of Object.entries(receipt.outputs)) {
    const data=readFileSync(join(runs,'boulder-mosaic',name))
    assert.equal(meta.sha256,sha(data))
    assert.equal(meta.bytes,data.length)
  }
  await refuse('output conflict','OUTPUT_CONFLICT',request(baseline.id,'boulder-mosaic'))
  const control = await call(request('alpha-control','control-mosaic'))
  assert.equal(control.result.isError,false,JSON.stringify(control.result))
  assert.deepEqual(control.result.value.dimensions,[14,8])
  assert.equal(control.result.value.overlap_pixels,20)
  assert.equal(control.result.value.valid_pixels,68)
  assert.equal(control.result.value.uncovered_pixels,44)
  assert.deepEqual(control.result.value.coverage_window,{column_offset:1,row_offset:1,width:12,height:6})
  assert.equal(control.result.value.uncovered_inside_window_pixels,4)
  assert.equal(control.result.value.uncovered_outside_window_pixels,40)
  assert.deepEqual(control.result.value.tiles.map(row=>row.winner_pixels),[28,40])
  assert.deepEqual(readdirSync(runs).sort(),['boulder-mosaic','control-mosaic'])
  report.checks.control=control.result.value
  assert.deepEqual(Object.fromEntries(baseline.images.map(row=>[row.path,sha(readFileSync(join(workspace,row.path)))])),inputsBefore)
  assert(!readdirSync(tmpdir()).some(entry=>entry.startsWith('gis-photo-ortho-')))
  assert(existsSync(join(workspace,response.mosaic_ref)))
  report.checks.success=response
  report.checks.sourceHashes=inputsBefore
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(),[])
  report.checks.disposed=true
  report.status='PASS'
})
