/** Verify two native tool contributions from one packed GIS plugin and its scoped resources. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'

const pkg='@deepseek-ai/dsh-gis-rs-classification'
const tool='raster.classification.agreement'
const prepare='raster.reference_mask.prepare'
const read=path=>JSON.parse(readFileSync(path,'utf8'))
const sha=value=>createHash('sha256').update(value).digest('hex')
const workspace=resolve('agreement-workspace')
const runs=join(workspace,'runs')
const scope=process.cwd()
const {agreementCases}=read('agreement-fixture.json')
const assets=read('fixture.json').assets.filter(asset=>asset.path==='assets/control.tif')
const report={status:'FAIL',tools:[],refusals:[],checks:{}}

test('packed agreement preserves window counts, supports old registration, and cancels cleanly',async t=>{
  assert.deepEqual(Object.keys(networkInterfaces()),['lo'])
  const profile=resolve('cordis.agreement.yml')
  writeFileSync(profile,JSON.stringify([
    {id:'session',name:'@deepseek-ai/dsh-session'},
    {id:'projection',name:'@deepseek-ai/dsh-session-projection'},
    {id:'system-prompt',name:'@deepseek-ai/dsh-system-prompt'},
    {id:'tools',name:'@deepseek-ai/dsh-tools'},
    {id:'executor',name:'@deepseek-ai/dsh-tool-executor-native'},
    {id:'subprocess',name:'@deepseek-ai/dsh-subprocess-local'},
    {id:'sandbox-policy',name:'@deepseek-ai/dsh-sandbox-policy',config:{mode:'workspace-write',workspaceRoot:workspace}},
    {id:'gis-rs-classification',name:pkg,required:true,config:{workspaceRoot:workspace,assets,agreementCases}},
  ],null,2)+'\n')
  let ctx
  t.after(async()=>{ await ctx?.fiber.dispose(); writeFileSync(process.env.GIS_AGREEMENT_REPORT,JSON.stringify(report,null,2)+'\n') })
  ctx=await boot('classification-agreement-native',profile,undefined,undefined,pathToFileURL(scope+'/').href)
  const gis=Array.from(ctx.loader.entries()).filter(entry=>entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry=>entry.options.name),[pkg])
  report.tools=ctx.tools.schemas().map(schema=>schema.name).sort()
  assert.deepEqual(report.tools,[tool,prepare].sort())
  const agent=(name,cwd)=>{
    const session=ctx.sessions.create(name,{meta:{cwd}})
    return {id:session.id,session,ctx}
  }
  const inside=agent('comparison',workspace)
  const outside=agent('outside',scope)
  const readOnly=agent('readonly',workspace)
  readOnly.session.append('sandbox/mode',{mode:'read-only'})
  let sequence=0
  const input=(caseRef,output=caseRef)=>({caseRef,outputDir:'runs/'+output})
  const call=async(args,who=inside,signal=new AbortController().signal)=>{
    const id='comparison-'+ ++sequence
    const {results}=await ctx.tools.execute({agent:who,signal,calls:[
      {type:'tool-call',name:tool,arguments:JSON.stringify(args),id},
    ]})
    assert.equal(results.length,1)
    return {id,end:results[0].result}
  }
  async function refuse(label,code,args,who,signal){
    const {end}=await call(args,who,signal)
    assert(end.isError,JSON.stringify(end))
    assert.match(JSON.stringify(end.content),new RegExp(code,'i'))
    assert.equal(end.value,undefined)
    report.refusals.push({label,code})
  }
  await refuse('unauthorized comparison','PATH_DENIED',input('missing'))
  await refuse('other workspace','PATH_DENIED',input('control'),outside)
  await refuse('read-only workspace','PATH_DENIED',input('control'),readOnly)
  await refuse('dynamic window','INVALID_REQUEST',{...input('control'),region:[0,0,1,1]})
  await refuse('output traversal','INVALID_REQUEST',input('control','../outside'))
  await refuse('missing runs','PATH_DENIED',input('control'))
  mkdirSync(runs)
  for (const [entry,code] of [
    ['wrong-grid','GRID_MISMATCH'],['wrong-schema','CLASS_SCHEMA_MISMATCH'],
    ['wrong-declaration','DECLARATION_INVALID'],['changed-declaration','INPUT_CHANGED'],
    ['unknown-class','CLASS_VALUE_UNDECLARED'],['wrong-binding','REGION_INVALID'],
    ['overlap','REGION_INVALID'],['duplicate-id','REGION_INVALID'],['outside','REGION_OUTSIDE'],
  ]) await refuse(entry,code,input(entry))

  const controller=new AbortController()
  const original=ctx.subprocess.spawn.bind(ctx.subprocess)
  let exit,timer
  ctx.subprocess.spawn=spec=>{
    const handle=original(spec)
    if (spec.argv[0]==='/usr/bin/bwrap') {
      exit=handle.waitForExit()
      timer=setTimeout(()=>controller.abort(),65)
    }
    return handle
  }
  try {
    await refuse('active cancellation','CANCELLED|aborted',input('rotterdam','cancelled'),inside,controller.signal)
    assert(controller.signal.aborted && exit && await exit)
  } finally {
    clearTimeout(timer)
    ctx.subprocess.spawn=original
  }
  report.checks.cancelledWorkerExited=true
  assert.deepEqual(readdirSync(runs),[])

  async function verified(caseRef){
    const args=input(caseRef)
    const {id,end}=await call(args)
    assert.equal(end.isError,false,JSON.stringify(end))
    const value=end.value
    assert.equal(value.session_id,inside.id)
    assert.equal(value.call_id,id)
    assert.equal(value.evidence,'DECLARED_LABEL_AGREEMENT')
    assert.equal(value.trainingIndependence,'UNVERIFIED')
    assert.equal(value.scientificValidation,'UNVERIFIED')
    const receipt=read(join(workspace,value.receiptRef))
    assert.equal(receipt.schema_id,'gis-harness/label-agreement-receipt@1.0')
    assert.equal(receipt.plugin_version,'0.2.0')
    assert.deepEqual(receipt.parameters,args)
    const config=agreementCases.find(entry=>entry.id===caseRef)
    assert.deepEqual(receipt.inputs.map(row=>row.sha256),
      [config.reference.declaration.sha256,config.candidate.declaration.sha256,config.regions.sha256,config.reference.sha256,config.candidate.sha256])
    const detail=read(join(workspace,value.agreementRef))
    assert.deepEqual(detail.matrixAxes,{rows:'reference',columns:'candidate'})
    assert.deepEqual(value,read(join(workspace,args.outputDir,'summary.json')))
    for (const [ref,identity] of Object.entries(receipt.outputs)) {
      const bytes=readFileSync(join(workspace,args.outputDir,ref))
      assert.equal(bytes.length,identity.bytes)
      assert.equal(sha(bytes),identity.sha256)
    }
    return {value,detail}
  }
  report.checks.control=await verified('control')
  assert.deepEqual(report.checks.control.value.overall,
    {paired:7,matching:4,different:3,excludedNoData:3,excludedUnknown:2,agreement:4/7})
  assert.deepEqual(report.checks.control.detail.matrix,[[1,1,0,0],[1,2,1,0],[0,0,1,0],[0,0,0,0]])
  assert.equal(report.checks.control.detail.byClass[3].referenceAgreement,null)
  assert.equal(report.checks.control.detail.byClass[3].candidateAgreement,null)
  report.checks.rotterdam=await verified('rotterdam')
  assert.equal(report.checks.rotterdam.value.referenceTime,'2021')
  assert.equal(report.checks.rotterdam.value.candidateTime,'2020')
  assert.equal(report.checks.rotterdam.value.regions.length,2)
  report.checks.noPairs=await verified('no-pairs')
  assert.deepEqual(report.checks.noPairs.value.overall,
    {paired:0,matching:0,different:0,excludedNoData:12,excludedUnknown:0,agreement:null})
  await refuse('protect existing result','OUTPUT_CONFLICT',input('control'))
  assert.deepEqual(readdirSync(runs).sort(),['control','no-pairs','rotterdam'])
  assert(!readdirSync(tmpdir()).some(name=>name.startsWith('gis-rs-classification-')))
  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(),[])
  report.checks.disposed=true
  report.status='PASS'
})
