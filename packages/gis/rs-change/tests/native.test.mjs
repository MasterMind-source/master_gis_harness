/** Exercise the packed two-date change detection plugin in a real standalone DSH Loader. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-rs-change'
const tool = 'raster.change_detect'
const sha = value => createHash('sha256').update(value).digest('hex')
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const write = (file,value) => writeFileSync(file, JSON.stringify(value,null,2)+'\n')
const workspace = resolve('workspace')
const runs = join(workspace, 'runs')
const scope = process.cwd()
const fixture=read('fixture.json')
const pairs=fixture.pairs
const report={status:'FAIL',loaded:import.meta.resolve(pkg),refusals:[],checks:{}}

test('packed detector compares the permitted common domain in a standalone native host',async t=>{
  const inputHashes=()=>Object.fromEntries(pairs.flatMap(pair=>Object.values(pair).map(asset=>asset.path))
    .map(path=>[path,sha(readFileSync(join(workspace,path)))]))
  const before=inputHashes()
  assert.deepEqual(Object.keys(networkInterfaces()),['lo'])
  const config={workspaceRoot:workspace,pairs}
  const profile = resolve('cordis.test.yml')
  write(profile,[
    { id:'session', name:'@deepseek-ai/dsh-session' },
    { id:'projection', name:'@deepseek-ai/dsh-session-projection' },
    { id:'system-prompt', name:'@deepseek-ai/dsh-system-prompt' },
    { id:'tools', name:'@deepseek-ai/dsh-tools' },
    { id:'executor', name:'@deepseek-ai/dsh-tool-executor-native' },
    { id:'subprocess', name:'@deepseek-ai/dsh-subprocess-local' },
    { id:'sandbox-policy', name:'@deepseek-ai/dsh-sandbox-policy',config:{mode:'workspace-write',workspaceRoot:workspace} },
    { id:'gis-rs-change',name:pkg,required:true,config },
  ])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_CHANGE_REPORT,report)
  })
  ctx=await boot('gis-rs-change-native',profile,undefined,undefined,pathToFileURL(scope+'/').href)
  const gis=Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name),[pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry => entry.name),[tool])
  report.checks.registration=tool
  const agent=(id,cwd) => {
    const session=ctx.sessions.create(id,{meta:{cwd}})
    return {id:session.id,session,ctx}
  }
  const current=agent('change-session',workspace)
  const outside=agent('outside-session',scope)
  const readOnly=agent('readonly-session',workspace)
  readOnly.session.append('sandbox/mode',{mode:'read-only'})
  const request=(name,output='unexpected')=>{
    const pair=pairs[fixture.named[name]]
    return {before:pair.before.path,after:pair.after.path,mask:pair.mask.path,
      negative_threshold:-.125,positive_threshold:.125,output:'runs/'+output}
  }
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
  await refuse('unknown source','PATH_DENIED',{...request('control'),before:'assets/unknown.tif'})
  await refuse('wrong workspace','PATH_DENIED',request('control'),outside)
  await refuse('read-only','PATH_DENIED',request('control'),readOnly)
  await refuse('arbitrary expression','INVALID_REQUEST',{...request('control'),expression:'before-after'})
  await refuse('bad lower sign','INVALID_REQUEST',{...request('control'),negative_threshold:0})
  await refuse('bad upper sign','INVALID_REQUEST',{...request('control'),positive_threshold:-1})
  await refuse('out-of-range threshold','INVALID_REQUEST',{...request('control'),positive_threshold:2.1})
  await refuse('path traversal','INVALID_REQUEST',request('control','../../outside'))
  const ordered=request('control')
  await refuse('swapped source dates','PATH_DENIED',{...ordered,before:ordered.after,after:ordered.before})
  await refuse('unapproved mask substitution','PATH_DENIED',{...ordered,mask:'assets/greenland-mask.tif'})
  await refuse('absent runs','PATH_DENIED',request('control'))
  const escaped=join(scope,'outside-runs')
  mkdirSync(escaped)
  symlinkSync(escaped,runs)
  await refuse('linked runs','PATH_DENIED',request('control'))
  assert.deepEqual(readdirSync(escaped),[])
  unlinkSync(runs)
  mkdirSync(runs)
  const raster=join(workspace,'assets/control-after.tif')
  const held=join(workspace,'assets/held.tif')
  renameSync(raster,held)
  symlinkSync(held,raster)
  try { await refuse('linked raster','PATH_DENIED',request('control')) }
  finally { unlinkSync(raster); renameSync(held,raster) }
  for (const [input,code] of [
    ['changed-declaration','INPUT_CHANGED'],['invalid-dates','DECLARATION_INVALID'],['incorrect-binding','DECLARATION_INVALID'],
    ['wrong-grid','GRID_MISMATCH'],['wrong-unit','BAND_INVALID'],['wrong-range','NDVI_VALUE_INVALID'],
    ['bad-mask-type','MASK_SCHEMA_INVALID'],['bad-mask-value','MASK_VALUE_INVALID'],['no-valid','NO_VALID_PIXELS'],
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
    await refuse('running worker cancellation','CANCELLED|aborted',request('greenland','cancelled'),current,controller.signal)
    assert(controller.signal.aborted && exit && await exit)
    report.checks.cancelledWorkerExited=true
  } finally {
    clearTimeout(timer)
    ctx.subprocess.spawn=original
  }
  assert.deepEqual(readdirSync(runs),[])

  async function verify(name) {
    const args=request(name,name)
    const {result,id}=await call(args)
    assert.equal(result.isError,false,JSON.stringify(result))
    const value=result.value
    assert.equal(value.status,'SUCCEEDED')
    assert.equal(value.session_id,current.id)
    assert.equal(value.call_id,id)
    assert.equal(value.deltaOperation,'after-before')
    assert.equal(value.alignmentStatus,'UNVERIFIED')
    assert.equal(value.scienceStatus,'EXPLORATORY_ONLY')
    assert.equal(value.classCodes.unknown,255)
    assert.equal(value.pixelAreaM2,900)
    const receipt=read(join(workspace,value.receiptRef))
    assert.equal(receipt.schema_id,'gis-harness/ndvi-change-receipt@1.0')
    assert.deepEqual(receipt.parameters,args)
    const pair=pairs[fixture.named[name]]
    assert.deepEqual(receipt.inputs.map(i=>i.sha256),['before','after','mask','declaration'].map(role=>before[pair[role].path]))
    assert.deepEqual(read(join(workspace,args.output,'summary.json')),value)
    for (const [ref,identity] of Object.entries(receipt.outputs)) {
      const bytes=readFileSync(join(workspace,args.output,ref))
      assert.equal(bytes.length,identity.bytes)
      assert.equal(sha(bytes),identity.sha256)
    }
    return value
  }
  report.checks.greenland=await verify('greenland')
  assert(report.checks.greenland.counts.valid>0)
  assert.equal(report.checks.greenland.beforeDate,'2015-07-10')
  assert.equal(report.checks.greenland.afterDate,'2016-07-12')
  report.checks.control=await verify('control')
  assert.deepEqual(report.checks.control.counts,
    {negative:1,between:3,positive:2,valid:6,maskExcluded:2,maskUnknown:2,invalidInput:2})
  assert.equal(report.checks.control.minimum,-.25)
  assert.equal(report.checks.control.maximum,.25)
  await refuse('result preservation','OUTPUT_CONFLICT',request('control','control'))
  assert.deepEqual(inputHashes(),before)
  assert.deepEqual(readdirSync(runs).sort(),['control','greenland'])
  assert(!readdirSync(tmpdir()).some(name=>name.startsWith('gis-rs-change-')))
  report.checks.sourceHashes=before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(),[])
  report.checks.disposed=true
  report.status='PASS'
})
