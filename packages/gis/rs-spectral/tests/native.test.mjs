/** Exercise the packed spectral index plugin in a real standalone DSH Loader. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-rs-spectral'
const tool = 'raster.spectral_index'
const sha = value => createHash('sha256').update(value).digest('hex')
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const write = (file,value) => writeFileSync(file, JSON.stringify(value,null,2)+'\n')
const workspace = resolve('workspace')
const runs = join(workspace, 'runs')
const scope = process.cwd()
const assets = read('fixture.json').assets
const control = assets.find(asset=>asset.path==='assets/control.tif')
const report = { status:'FAIL', loaded:import.meta.resolve(pkg), refusals:[], checks:{} }

test('packed McFeeters NDWI has native authorization and verified cancellation',async t=>{
  const inputHashes = () => Object.fromEntries(assets.flatMap(asset=>[asset.path,asset.declaration.path])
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
    { id:'sandbox-policy', name:'@deepseek-ai/dsh-sandbox-policy',config:{mode:'workspace-write',workspaceRoot:workspace} },
    { id:'gis-rs-spectral',name:pkg,required:true,config },
  ])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_SPECTRAL_REPORT,report)
  })
  ctx=await boot('gis-rs-spectral-native',profile,undefined,undefined,pathToFileURL(scope+'/').href)
  const gis=Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name),[pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry => entry.name),[tool])
  report.checks.registration=tool
  const agent=(id,cwd) => {
    const session=ctx.sessions.create(id,{meta:{cwd}})
    return {id:session.id,session,ctx}
  }
  const current=agent('spectral-session',workspace)
  const outside=agent('outside-session',scope)
  const readOnly=agent('readonly-session',workspace)
  readOnly.session.append('sandbox/mode',{mode:'read-only'})
  const request=(input,output='unexpected',bandMap={green:1,nir:2})=>({
    input:'assets/'+input+'.tif',index:'NDWI_MCFEETERS',formulaVersion:'mcfeeters-1996-v1',bandMap,output:'runs/'+output,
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
  await refuse('arbitrary expression','INVALID_REQUEST',{...request('control'),expression:'green/nir'})
  await refuse('wrong formula','INVALID_REQUEST',{...request('control'),index:'NDVI'})
  await refuse('wrong formula version','INVALID_REQUEST',{...request('control'),formulaVersion:'other'})
  await refuse('output traversal','INVALID_REQUEST',request('control','../../outside'))
  await refuse('input URI','INVALID_REQUEST',{...request('control'),input:'https://example.org/raster.tif'})
  await refuse('duplicate band','INVALID_REQUEST',request('control','dup',{green:1,nir:1}))
  await refuse('absent runs','PATH_DENIED',request('control'))
  const escaped=join(scope,'outside-runs')
  mkdirSync(escaped)
  symlinkSync(escaped,runs)
  await refuse('linked runs','PATH_DENIED',request('control'))
  assert.deepEqual(readdirSync(escaped),[])
  unlinkSync(runs)
  mkdirSync(runs)
  await refuse('band order','BAND_INVALID',request('control','reversed',{green:2,nir:1}))
  const raster=join(workspace,'assets/control.tif')
  const held=join(workspace,'assets/held.tif')
  renameSync(raster,held)
  symlinkSync(held,raster)
  try { await refuse('linked raster','PATH_DENIED',request('control')) }
  finally { unlinkSync(raster); renameSync(held,raster) }
  await refuse('linked declaration','PATH_DENIED',request('linked-declaration'))
  for (const [input,code] of [
    ['changed-raster','INPUT_CHANGED'],['changed-declaration','INPUT_CHANGED'],
    ['wrong-binding','DECLARATION_INVALID'],['malformed','DECLARATION_INVALID'],
    ['wrong-wavelength','DECLARATION_INVALID'],['wrong-version','DECLARATION_INVALID'],
    ['encoded','UNIT_INVALID'],['pending-scale','UNIT_INVALID'],['unit-missing','UNIT_INVALID'],
    ['role-mismatch','BAND_INVALID'],['bad-grid','UNSUPPORTED_GRID'],['budget','BUDGET_EXCEEDED'],
  ]) await refuse(input,code,request(input))

  const controller=new AbortController()
  const pending=refuse('running worker cancellation','CANCELLED|aborted',request('greenland-reflectance','cancelled'),current,controller.signal)
  const deadline=Date.now()+10000
  let worker
  while (!worker && Date.now()<deadline) {
    const task=readdirSync(runs).find(name=>name.startsWith('.gis-task-'))
    if (task) {
      for (const pid of readdirSync('/proc').filter(name=>/^\d+$/.test(name))) {
        try {
          const argv=readFileSync('/proc/'+pid+'/cmdline','utf8').split('\0')
          if (argv[0]==='/usr/bin/bwrap' && argv.includes(join(runs,task,'input'))) { worker=pid; break }
        } catch (error) {
          if (!['ENOENT','ESRCH','EACCES','EPERM'].includes(error.code)) throw error
        }
      }
    }
    if (!worker) await pause(5)
  }
  controller.abort()
  await pending
  assert(worker && !existsSync('/proc/'+worker))
  report.checks.cancelledWorkerExited=true
  assert.deepEqual(readdirSync(runs),[])

  async function verify(args) {
    const {result,id}=await call(args)
    assert.equal(result.isError,false,JSON.stringify(result))
    const value=result.value
    assert.equal(value.status,'SUCCEEDED')
    assert.equal(value.session_id,current.id)
    assert.equal(value.call_id,id)
    assert.equal(value.scientificValidation,'UNVERIFIED')
    assert.equal(value.pixelQA,'UNVERIFIED')
    assert.equal(value.outputDatatype,'Float32')
    assert.equal(value.outputNoData,'NaN')
    assert.equal(value.index,'NDWI_MCFEETERS')
    const receipt=read(join(workspace,value.receiptRef))
    assert.equal(receipt.schema_id,'gis-harness/spectral-index-receipt@1.0')
    assert.deepEqual(receipt.parameters,args)
    const asset=assets.find(asset=>asset.path===args.input)
    assert.deepEqual(receipt.inputs.map(i=>i.sha256),[before[args.input],before[asset.declaration.path]])
    assert.deepEqual(read(join(workspace,args.output,'summary.json')),value)
    for (const [ref,identity] of Object.entries(receipt.outputs)) {
      const bytes=readFileSync(join(workspace,args.output,ref))
      assert.equal(bytes.length,identity.bytes)
      assert.equal(sha(bytes),identity.sha256)
    }
    return value
  }
  report.checks.greenland=await verify(request('greenland-reflectance','greenland'))
  assert(report.checks.greenland.counts.valid>0 && report.checks.greenland.counts.invalidInput>0)
  assert.equal(report.checks.greenland.pixelRegistration,'Point')
  report.checks.control=await verify(request('control','control'))
  assert.deepEqual(report.checks.control.counts,{valid:6,invalidInput:4,nearZeroDenominator:2,outsideNominal:1})
  assert(Math.abs(report.checks.control.minimum+5)<2e-6)
  report.checks.zero=await verify(request('zero','zero'))
  assert.deepEqual(report.checks.zero.counts,{valid:0,invalidInput:0,nearZeroDenominator:9,outsideNominal:0})
  assert.equal(report.checks.zero.minimum,null)
  assert.equal(report.checks.zero.maximum,null)
  await refuse('result preservation','OUTPUT_CONFLICT',request('control','control'))
  assert.deepEqual(inputHashes(),before)
  assert.deepEqual(readdirSync(runs).sort(),['control','greenland','zero'])
  assert(!readdirSync(runs).some(name=>name.startsWith('.gis-task-')))
  report.checks.sourceHashes=before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(),[])
  report.checks.disposed=true
  report.status='PASS'
})
