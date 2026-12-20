/** Exercise the packed registration diagnostic in a real standalone DSH Loader. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-rs-geometric'
const tool = 'raster.registration.evaluate'
const sha = value => createHash('sha256').update(value).digest('hex')
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const write = (file,value) => writeFileSync(file, JSON.stringify(value,null,2)+'\n')
const workspace = resolve('workspace')
const runs = join(workspace, 'runs')
const scope = process.cwd()
const assets = read('fixture.json').assets
const control = assets.find(asset => asset.path === 'assets/control-reference.tif')
const report = { status: 'FAIL', loaded: import.meta.resolve(pkg), refusals: [], checks: {} }

test('packed diagnostic runs with native registration, authorization and cancellation', async t => {
  const sourceHashes = () => Object.fromEntries(assets.map(asset => [asset.path, sha(readFileSync(join(workspace,asset.path)))]))
  const before = sourceHashes()
  assert.deepEqual(Object.keys(networkInterfaces()),['lo'])
  symlinkSync(join(workspace,control.path),join(workspace,'assets/linked.tif'))
  const config = { workspaceRoot: workspace, assets: [...assets, {...control,path:'assets/linked.tif'},
    {...control,band:2}, {...control,path:'assets/bad-grid.tif',band:2,sha256:assets.find(a=>a.path==='assets/bad-grid.tif').sha256}] }
  const profile = resolve('cordis.test.yml')
  write(profile,[
    { id:'session', name:'@deepseek-ai/dsh-session' },
    { id:'projection', name:'@deepseek-ai/dsh-session-projection' },
    { id:'system-prompt', name:'@deepseek-ai/dsh-system-prompt' },
    { id:'tools', name:'@deepseek-ai/dsh-tools' },
    { id:'executor', name:'@deepseek-ai/dsh-tool-executor-native' },
    { id:'subprocess', name:'@deepseek-ai/dsh-subprocess-local' },
    { id:'sandbox-policy', name:'@deepseek-ai/dsh-sandbox-policy',config:{mode:'workspace-write',workspaceRoot:workspace} },
    { id:'gis-rs-geometric',name:pkg,required:true,config },
  ])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_GEO_REPORT,report)
  })
  ctx=await boot('gis-rs-geometric-native',profile,undefined,undefined,pathToFileURL(scope+'/').href)
  const gis=Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name),[pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry => entry.name),[tool])
  report.checks.registration=tool
  const agent=(id,cwd) => {
    const session=ctx.sessions.create(id,{meta:{cwd}})
    return {id:session.id,session,ctx}
  }
  const current=agent('geometric-session',workspace)
  const outside=agent('outside-session',scope)
  const readOnly=agent('readonly-session',workspace)
  readOnly.session.append('sandbox/mode',{mode:'read-only'})
  const request=(target, output='unexpected', reference='control-reference') => ({
    reference:'assets/'+reference+'.tif', target:'assets/'+target+'.tif',
    referenceBand:1, targetBand:1, output:'runs/'+output,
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
  await refuse('unknown asset','PATH_DENIED',request('not-registered'))
  await refuse('wrong scope','PATH_DENIED',request('control-integer'),outside)
  await refuse('read-only','PATH_DENIED',request('control-integer'),readOnly)
  await refuse('extra argument','INVALID_REQUEST',{...request('control-integer'),radius:12})
  await refuse('output traversal','INVALID_REQUEST',request('control-integer','../escape'))
  await refuse('input traversal','INVALID_REQUEST',request('../hidden'))
  await refuse('incorrect band index','INVALID_REQUEST',{...request('control-integer'),referenceBand:0})
  await refuse('unapproved band','PATH_DENIED',{...request('control-integer'),targetBand:2})
  await refuse('absent runs','PATH_DENIED',request('control-integer'))
  const escaped=join(scope,'outside-runs')
  mkdirSync(escaped)
  symlinkSync(escaped,runs)
  await refuse('linked output directory','PATH_DENIED',request('control-integer'))
  assert.deepEqual(readdirSync(escaped),[])
  unlinkSync(runs)
  mkdirSync(runs)
  await refuse('digest changed','INPUT_CHANGED',request('changed'))
  await refuse('linked raster','PATH_DENIED',request('linked'))
  await refuse('shifted declared grid','GRID_MISMATCH',request('bad-grid'))
  await refuse('selected band absent','BAND_INVALID',{...request('control-integer'),referenceBand:2})
  await refuse('pixel budget','BUDGET_EXCEEDED',request('bad-budget'))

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
    await refuse('running worker cancellation','CANCELLED|aborted',request('control-fractional','cancelled'),current,controller.signal)
    assert(controller.signal.aborted && exit && await exit)
    report.checks.cancelledWorkerExited=true
  } finally {
    clearTimeout(timer)
    ctx.subprocess.spawn=original
  }
  assert.deepEqual(readdirSync(runs),[])

  async function verify(target, name, diagnostic, reference) {
    const args=request(target,name,reference)
    const {result,id}=await call(args)
    assert.equal(result.isError,false,JSON.stringify(result))
    const value=result.value
    assert.equal(value.status,'SUCCEEDED')
    assert.equal(value.session_id,current.id)
    assert.equal(value.call_id,id)
    assert.equal(value.offset_unit,'pixel')
    assert.equal(value.independent_registration_qc,'UNVERIFIED')
    assert.equal(value.diagnostic,diagnostic,JSON.stringify(value))
    assert.equal(value.windows.length,5)
    const receipt=read(join(workspace,value.receipt_ref))
    assert.equal(receipt.schema_id,'gis-harness/registration-diagnostic-receipt@1.0')
    assert.deepEqual(receipt.parameters,args)
    assert.deepEqual(receipt.inputs.map(i=>i.sha256),[before[args.reference],before[args.target]])
    const { success, tool: _tool, plugin, pluginVersion, sessionId, callId, output,
      receiptVersion, verifiedFacts, deliveryCard, ...diagnosticReport } = value
    assert.deepEqual(read(join(runs,name,'diagnostic.json')),diagnosticReport)
    for (const [ref,identity] of Object.entries(receipt.outputs)) {
      const bytes=readFileSync(join(runs,name,ref))
      assert.equal(bytes.length,identity.bytes)
      assert.equal(sha(bytes),identity.sha256)
    }
    return value
  }
  const testCases = [
    ['greenland-nir','greenland','CANDIDATE','greenland-red'],
    ['control-integer','integer','CANDIDATE'],
    ['control-fractional','fractional','CANDIDATE'],
    ['control-flat','flat','INSUFFICIENT_WINDOWS'],
    ['control-periodic','periodic','INSUFFICIENT_WINDOWS','control-periodic'],
    ['control-edge','edge','INSUFFICIENT_WINDOWS'],
    ['control-nodata','nodata','CANDIDATE'],
    ['control-differential','differential','INCONSISTENT_WINDOWS'],
  ]
  for (const [target,name,diagnostic,reference] of testCases) report.checks[name]=await verify(target,name,diagnostic,reference)
  for (const [name,state] of [['flat','LOW_TEXTURE'],['periodic','AMBIGUOUS'],['edge','SEARCH_BOUNDARY']]) {
    assert(report.checks[name].windows.every(window=>window.state===state))
    assert.equal(report.checks[name].candidate_offset_px,null)
  }
  assert.equal(report.checks.nodata.windows[0].state,'INSUFFICIENT_SUPPORT')
  for (const [name,dx,dy,tolerance] of [['integer',3,-2,.08],['fractional',2.25,-1.4,.15]]) {
    const [x,y]=report.checks[name].candidate_offset_px
    assert(Math.hypot(x-dx,y-dy)<=tolerance,JSON.stringify(report.checks[name]))
  }
  await refuse('result preservation','OUTPUT_CONFLICT',request('control-integer','integer'))
  assert.deepEqual(sourceHashes(),before)
  assert.deepEqual(readdirSync(runs).sort(),testCases.map(row=>row[1]).sort())
  assert(!readdirSync(tmpdir()).some(name=>name.startsWith('gis-rs-geometric-')))
  report.checks.sourceHashes=before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(),[])
  report.checks.disposed=true
  report.status='PASS'
})
