/** Exercise the packed raster quality mask plugin in a real standalone DSH Loader. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg = '@deepseek-ai/dsh-gis-rs-quality'
const tool = 'raster.quality_mask'
const sha = value => createHash('sha256').update(value).digest('hex')
const read = file => JSON.parse(readFileSync(file, 'utf8'))
const write = (file,value) => writeFileSync(file, JSON.stringify(value,null,2)+'\n')
const workspace = resolve('workspace')
const runs = join(workspace, 'runs')
const scope = process.cwd()
const fixture = read('fixture.json')
const assets = fixture.assets
const numeric = assets.find(asset=>asset.path==='assets/numeric-control.tif')
const encoding = '1_INCLUDE_0_EXCLUDE_255_UNKNOWN'
const report = { status: 'FAIL', loaded: import.meta.resolve(pkg), refusals: [], checks: {} }

test('packed quality masks run in a standalone DSH composition', async t => {
  const inputHashes = () => Object.fromEntries(assets.map(asset => [asset.path, sha(readFileSync(join(workspace,asset.path)))]))
  const before = inputHashes()
  assert.deepEqual(Object.keys(networkInterfaces()),['lo'])
  symlinkSync(join(workspace,numeric.path),join(workspace,'assets/linked.tif'))
  const config = { workspaceRoot:workspace,assets:[...assets,{...numeric,path:'assets/linked.tif'}] }
  const profile = resolve('cordis.test.yml')
  write(profile,[
    { id:'session', name:'@deepseek-ai/dsh-session' },
    { id:'projection', name:'@deepseek-ai/dsh-session-projection' },
    { id:'system-prompt', name:'@deepseek-ai/dsh-system-prompt' },
    { id:'tools', name:'@deepseek-ai/dsh-tools' },
    { id:'executor', name:'@deepseek-ai/dsh-tool-executor-native' },
    { id:'subprocess', name:'@deepseek-ai/dsh-subprocess-local' },
    { id:'sandbox-policy', name:'@deepseek-ai/dsh-sandbox-policy',config:{mode:'workspace-write',workspaceRoot:workspace} },
    { id:'gis-rs-quality',name:pkg,required:true,config },
  ])
  let ctx
  t.after(async () => {
    await ctx?.fiber.dispose()
    write(process.env.GIS_QUALITY_REPORT,report)
  })
  ctx=await boot('gis-rs-quality-native',profile,undefined,undefined,pathToFileURL(scope+'/').href)
  const gis=Array.from(ctx.loader.entries()).filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name),[pkg])
  assert.deepEqual(ctx.tools.schemas().map(entry => entry.name),[tool])
  report.checks.registration=tool
  const agent=(id,cwd) => {
    const session=ctx.sessions.create(id,{meta:{cwd}})
    return {id:session.id,session,ctx}
  }
  const current=agent('quality-session',workspace)
  const outside=agent('outside-session',scope)
  const readOnly=agent('readonly-session',workspace)
  readOnly.session.append('sandbox/mode',{mode:'read-only'})
  const request=(input, output='unexpected', bands=[1], qa, qaSource=fixture.controlQA) => ({
    input:'assets/'+input+'.tif', output:'runs/'+output,bands,
    ...(qa ? { qaMask:'assets/'+qa+'.tif',qaSource,qaEncoding:encoding } : {}),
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
  await refuse('wrong workspace','PATH_DENIED',request('numeric-control'),outside)
  await refuse('read-only','PATH_DENIED',request('numeric-control'),readOnly)
  await refuse('extra field','INVALID_REQUEST',{...request('numeric-control'),cutoff:1})
  await refuse('output traversal','INVALID_REQUEST',request('numeric-control','../../outside'))
  await refuse('input URI','INVALID_REQUEST',{...request('numeric-control'),input:'https://example.org/raster.tif'})
  await refuse('duplicate band','INVALID_REQUEST',request('numeric-control','dup',[1,1]))
  await refuse('empty bands','INVALID_REQUEST',request('numeric-control','none',[]))
  await refuse('absent runs','PATH_DENIED',request('numeric-control'))
  const escaped=join(scope,'outside-runs')
  mkdirSync(escaped)
  symlinkSync(escaped,runs)
  await refuse('linked runs','PATH_DENIED',request('numeric-control'))
  assert.deepEqual(readdirSync(escaped),[])
  unlinkSync(runs)
  mkdirSync(runs)
  await refuse('source digest changed','INPUT_CHANGED',request('changed'))
  await refuse('linked source','PATH_DENIED',request('linked'))
  await refuse('band does not exist','BAND_INVALID',request('numeric-control','bad-band',[3]))
  await refuse('QA not approved','PATH_DENIED',request('numeric-control','unknown-qa',[1],'missing-qa'))
  await refuse('mask used as numeric input','PATH_DENIED',request('qa-control'))
  await refuse('QA without encoding','QA_ENCODING_REQUIRED',{...request('numeric-control'),qaMask:'assets/qa-control.tif',qaSource:fixture.controlQA})
  await refuse('QA encoding alone','QA_ENCODING_REQUIRED',{...request('numeric-control'),qaEncoding:encoding})
  await refuse('foreign encoding','QA_ENCODING_REQUIRED',{...request('numeric-control','none',[1],'qa-control'),qaEncoding:'CLASSES'})
  await refuse('QA source changed','QA_ENCODING_REQUIRED',request('numeric-control','changed-source',[1],'qa-control','other'))
  for (const [qa,code] of [['bad-raster','QA_SCHEMA_INVALID'],['bad-nodata','QA_SCHEMA_INVALID'],
    ['masked','QA_SCHEMA_INVALID'],['bad-values','QA_VALUE_INVALID'],['bad-crs','CRS_MISMATCH'],
    ['bad-grid','GRID_MISMATCH'],['bad-shape','GRID_MISMATCH']]) {
    await refuse('QA '+qa,code,request('numeric-control','refused-'+qa,[1],'qa-'+qa))
  }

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
    await refuse('running worker cancellation','CANCELLED|aborted',request('greenland-red','cancelled',[1], 'greenland-qa',fixture.realQA),current,controller.signal)
    assert(controller.signal.aborted && exit && await exit)
    report.checks.cancelledWorkerExited=true
  } finally {
    clearTimeout(timer)
    ctx.subprocess.spawn=original
  }
  assert.deepEqual(readdirSync(runs),[])

  async function verify(args, expectedQuality) {
    const {result,id}=await call(args)
    assert.equal(result.isError,false,JSON.stringify(result))
    const value=result.value
    assert.equal(value.status,'SUCCEEDED')
    assert.equal(value.session_id,current.id)
    assert.equal(value.call_id,id)
    assert.equal(value.scientificValidation,'UNVERIFIED')
    assert.equal(value.qualityEvidence,args.qaMask ? 'DECLARED_ONLY' : 'NO_QA_UNKNOWN')
    if (expectedQuality) assert.deepEqual(value.qualityCounts,expectedQuality)
    assert.deepEqual(value.bandCounts.map(b=>b.band),args.bands)
    const receipt=read(join(workspace,value.receiptRef))
    assert.equal(receipt.schema_id,'gis-harness/quality-mask-receipt@1.0')
    assert.deepEqual(receipt.parameters,args)
    assert.deepEqual(receipt.inputs.map(i=>i.sha256),[before[args.input],...(args.qaMask ? [before[args.qaMask]] : [])])
    assert.deepEqual(read(join(workspace,args.output,'summary.json')),value)
    for (const [ref,identity] of Object.entries(receipt.outputs)) {
      const bytes=readFileSync(join(workspace,args.output,ref))
      assert.equal(bytes.length,identity.bytes)
      assert.equal(sha(bytes),identity.sha256)
    }
    return value
  }
  report.checks.greenland=await verify(request('greenland-red','greenland',[1],'greenland-qa',fixture.realQA))
  assert(report.checks.greenland.qualityCounts.unknown>0)
  assert(report.checks.greenland.qualityCounts.included + report.checks.greenland.qualityCounts.excluded>0)
  report.checks.no_qa=await verify(request('greenland-red','greenland-no-qa'),{included:0,excluded:0,unknown:65536})
  const tri={included:3,excluded:3,unknown:3}
  const control=request('numeric-control','control',[2,1],'qa-control')
  report.checks.control=await verify(control,tri)
  report.checks.no_nodata=await verify(request('numeric-control','no-nodata',[2,1],'qa-no-nodata'),tri)
  report.checks.nan_nodata=await verify(request('nan-nodata','nan-nodata'),{included:0,excluded:0,unknown:9})
  assert.deepEqual(report.checks.control.bandCounts.map(({valid,noData,nonfinite,masked})=>[valid,noData,nonfinite,masked]),[[5,1,2,1],[3,1,3,2]])
  assert.equal(report.checks.nan_nodata.bandCounts[0].noData,1)
  assert.equal(report.checks.nan_nodata.bandCounts[0].nonfinite,2)
  await refuse('result preservation','OUTPUT_CONFLICT',control)
  assert.deepEqual(inputHashes(),before)
  assert.deepEqual(readdirSync(runs).sort(),['control','greenland','greenland-no-qa','nan-nodata','no-nodata'])
  assert(!readdirSync(tmpdir()).some(name=>name.startsWith('gis-rs-quality-')))
  report.checks.sourceHashes=before
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(),[])
  report.checks.disposed=true
  report.status='PASS'
})
