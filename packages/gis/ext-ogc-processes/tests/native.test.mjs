import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { setTimeout } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { PluginPackages } from '@deepseek-ai/dsh-app-boot'

const name = '@deepseek-ai/dsh-gis-ext-ogc-processes'
const tool = 'gis_ext_ogc_processes.execute'
const workspace = resolve('workspace')
const runs = join(workspace,'runs')
const bbox = [-78.746875,35.7775,-78.7375,35.786875]
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const jobRoot = process.env.OGC_JOB_ROOT
const model = {
  endpointRef:'local-3dep',profileRef:'approved_raster_subset_v1',schemaRevision:'local-1',
  inputs:{assetRef:'raleigh-3dep',bbox,bboxCrs:'OGC:CRS84'},mode:'sync',
  approvalRef:'allow-subset',outputDir:'subset',
}
function events() {
  return readFileSync(join(jobRoot,'events.jsonl'),'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}
function mode(value) {
  writeFileSync(join(jobRoot,'mode'),value)
}
function request(outputDir, box = bbox) {
  return {...model,approvalRef:'allow-'+outputDir,outputDir,inputs:{...model.inputs,bbox:box}}
}

test('the published client runs the approved subset in a standalone native Session over TLS', async t => {
  assert.deepEqual(Object.keys(networkInterfaces()),['lo'])
  const ctx = new Context()
  const report = {status:'FAIL',module:import.meta.resolve(name),refusals:[],checks:[]}
  t.after(async () => {
    await ctx.fiber.dispose()
    writeFileSync(process.env.GIS_OGC_HOST_REPORT,JSON.stringify(report,null,2)+'\n')
  })
  mkdirSync(runs,{recursive:true})
  mkdirSync('outside')
  symlinkSync(resolve('outside'),join(runs,'existing'))
  const expires = new Date(Date.now()+90_000).toISOString()
  const misaligned = [-78.7469,...bbox.slice(1)]
  const config = {
    workspaceRoot:workspace,origin:process.env.OGC_BASE_URL,endpointRef:'local-3dep',
    caPath:process.env.OGC_CERT,caSha256:process.env.OGC_CA_SHA,
    conformanceSha256:process.env.OGC_CONFORMANCE_SHA,openapiSha256:process.env.OGC_OPENAPI_SHA,
    descriptionSha256:process.env.OGC_DESCRIPTION_SHA,schemaRevision:'local-1',
    sourcePath:process.env.OGC_SOURCE,sourceSha256:process.env.OGC_SOURCE_SHA,sourceRevision:'usgs-raleigh-20261212',assetRef:'raleigh-3dep',
    approvalRoot:join(jobRoot,'approvals'),
    approvals:['subset','bad-grid','overflow','misaligned','existing','retry','interrupted','frozen'].map(outputDir => ({
      ref:'allow-'+outputDir,sessionId:'ogc-fixture',bbox:outputDir === 'misaligned' ? misaligned : bbox,outputDir,expiresAt:expires,
    })).concat([{ref:'expired',sessionId:'ogc-fixture',bbox,outputDir:'expired',expiresAt:'2000-01-01T00:00:00.000Z'}]),
  }
  const entries = [
    {id:'session',name:'@deepseek-ai/dsh-session'},
    {id:'session-projection',name:'@deepseek-ai/dsh-session-projection'},
    {id:'system-prompt',name:'@deepseek-ai/dsh-system-prompt'},
    {id:'tools',name:'@deepseek-ai/dsh-tools'},
    {id:'executor',name:'@deepseek-ai/dsh-tool-executor-native'},
    {id:'subprocess',name:'@deepseek-ai/dsh-subprocess-local'},
    {id:'sandbox-policy',name:'@deepseek-ai/dsh-sandbox-policy',config:{workspaceRoot:workspace,mode:'workspace-write'}},
    {id:'gis-ext-ogc-processes',name,config},
  ]
  ctx.baseUrl = pathToFileURL(process.cwd()+'/').href
  await ctx.plugin(Loader)
  await ctx.plugin(PluginPackages)
  ctx.loader.builtins.include = Include
  const profile = resolve('cordis.test.yml')
  writeFileSync(profile,JSON.stringify(entries))
  await ctx.loader.create({name:'cordis:include',config:{path:pathToFileURL(profile).href}})
  await ctx.loader.await()
  await Promise.all([...ctx.loader.entries()].filter(entry => entry.fiber).map(entry => entry.fiber.await()))
  const gis = [...ctx.loader.entries()].filter(entry => entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
  assert.deepEqual(gis.map(entry => entry.options.name),[name])
  report.schemas = ctx.tools.schemas()
  report.nativeEntries = entries.map(entry => entry.name)
  assert.deepEqual(report.schemas.map(schema => schema.name),[tool])

  function agent(id,cwd) {
    const session = ctx.sessions.create(id,{meta:{cwd}})
    return {id:session.id,session,ctx}
  }
  const approved = agent('ogc-fixture',workspace)
  const foreign = agent('ogc-foreign',resolve('outside'))
  const readOnly = agent('ogc-readonly',workspace)
  readOnly.session.append('sandbox/mode',{mode:'read-only'})
  const bystander = agent('ogc-bystander',workspace)
  let seq = 0
  async function call(args,who = approved,signal = new AbortController().signal) {
    const {results} = await ctx.tools.execute({
      agent:who,signal,calls:[{type:'tool-call',id:'ogc-'+(++seq),name:tool,arguments:JSON.stringify(args)}],
    })
    assert.equal(results.length,1)
    return results[0].result
  }
  async function refuse(code,args,who,signal) {
    const result = await call(args,who,signal)
    const content = JSON.stringify(result.content)
    assert.equal(result.isError,true,JSON.stringify(result))
    assert.equal(result.value,undefined)
    assert.match(content,new RegExp(code))
    for (const privateValue of [workspace,tmpdir(),config.origin,config.caPath]) assert(!content.includes(privateValue))
    report.refusals.push({output:args.outputDir,content})
  }
  async function accept(args) {
    const result = await call(args)
    assert.equal(result.isError,false,JSON.stringify(result))
    const value = result.value
    assert.equal(value.qc,'PASS')
    assert.equal(value.grid.pixelCount,900)
    const raster = readFileSync(join(workspace,value.output))
    const receiptBytes = readFileSync(join(workspace,value.receipt))
    assert.equal(sha(raster),value.outputSha256)
    assert.equal(sha(receiptBytes),value.receiptSha256)
    assert.equal(raster.length,value.bytes)
    const receipt = JSON.parse(receiptBytes)
    assert.equal(receipt.sessionId,approved.id)
    assert.equal(receipt.callId,value.callId)
    assert.equal(receipt.approvalRef,args.approvalRef)
    assert.deepEqual(receipt.bbox,args.inputs.bbox)
    assert.equal(receipt.sourceSha256,config.sourceSha256)
    assert.equal(receipt.artifact.sha256,value.outputSha256)
    assert(!receiptBytes.includes(config.origin) && !receiptBytes.includes(config.caPath))
    assert.deepEqual(readdirSync(join(runs,args.outputDir)).sort(),['receipt.json','subset.tif'])
    return {value,receipt}
  }

  for (const [code,overrides] of [
    ['ENDPOINT_NOT_APPROVED',{endpointRef:'different'}],
    ['approved_raster_subset_v1',{profileRef:'generic'}],
    ['SCHEMA_DRIFT',{schemaRevision:'unknown'}],
    ['SCHEMA_DRIFT',{inputs:{...model.inputs,assetRef:'other'}}],
    ['inputs.href',{inputs:{...model.inputs,href:'https://example.invalid/file'}}],
    ['INVALID_ARGUMENT',{inputs:{...model.inputs,bbox:[-78.75,35.76,-78.75,35.79]}}],
    ['INVALID_ARGUMENT',{outputDir:'../other'}],
    ['INVALID_ARGUMENT',{origin:'https://example.invalid'}],
    ['sync',{mode:'async'}],
    ['APPROVAL_REQUIRED',{approvalRef:'unknown'}],
    ['APPROVAL_REQUIRED',{approvalRef:'expired',outputDir:'expired'}],
    ['APPROVAL_REQUIRED',{inputs:{...model.inputs,bbox:[-78.747,35.7775,-78.7375,35.786875]}}],
  ]) await refuse(code,{...model,...overrides})
  await refuse('PATH_DENIED',model,foreign)
  await refuse('PATH_DENIED',model,readOnly)
  await refuse('APPROVAL_REQUIRED',model,bystander)
  await refuse('OUTPUT_EXISTS',request('existing'))
  await refuse('GRID_UNSUPPORTED',request('misaligned',misaligned))
  assert.deepEqual(events(),[])

  report.subset = await accept(model)
  mode('wrong-grid')
  await refuse('QC_FAILED',request('bad-grid'))
  assert(!existsSync(join(runs,'bad-grid')))
  mode('normal')
  await refuse('APPROVAL_CONSUMED',request('bad-grid'))
  mode('overflow')
  await refuse('OUTPUT_LIMIT',request('overflow'))
  assert(!existsSync(join(runs,'overflow')))
  mode('normal')
  report.retry = await accept(request('retry'))
  assert.equal(report.subset.value.outputSha256,report.retry.value.outputSha256)
  report.checks.push('pinned OGC profile, approval scope, exact pixels, output conflict and one-time submission')

  const controller = new AbortController()
  mode('hold')
  const inflight = refuse('SUBMISSION_UNKNOWN',request('interrupted'),approved,controller.signal)
  for (let attempt = 0; attempt < 80; attempt++) {
    if (events().some(item => item.event === 'start' && item.mode === 'hold')) {
      report.observedRemoteStart = true
      controller.abort()
      break
    }
    await setTimeout(20)
  }
  await inflight
  assert.equal(report.observedRemoteStart,true)
  await refuse('RECOVERY_REQUIRED',request('frozen'))
  for (let attempt = 0; attempt < 100; attempt++) {
    if (events().some(item => item.event === 'complete' && item.mode === 'hold')) {
      report.observedRemoteCompletion = true
      break
    }
    await setTimeout(25)
  }
  assert.equal(report.observedRemoteCompletion,true)
  assert(!existsSync(join(runs,'interrupted')) && !existsSync(join(runs,'frozen')))
  assert.equal(events().filter(item => item.event === 'start').length,5)
  report.cancel = {clientAborted:true,serviceStillCompleted:true,localOutcome:'SUBMISSION_UNKNOWN',noRetry:true,noPublication:true}
  assert(!readdirSync(tmpdir()).some(entry => entry.startsWith('gis-ext-ogc-processes-')))
  assert(!readdirSync(runs).some(entry => entry.startsWith('.ogc-submission-')))
  assert.equal(readdirSync(config.approvalRoot).filter(entry => entry.startsWith('.ogc-submission-')).length,5)

  await gis[0].fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(),[])
  async function rejectMount(overrides, code) {
    await assert.rejects(async () => {
      const bad = await ctx.plugin(await import(name),{...config,...overrides})
      try { await bad.await() } finally { await bad.dispose() }
    },new RegExp(code))
  }
  await rejectMount({descriptionSha256:'0'.repeat(64)},'SCHEMA_DRIFT')
  await rejectMount({origin:'https://example.invalid:443'},'ENDPOINT_NOT_APPROVED')
  const wrongCa = resolve('wrong-ca.pem')
  execFileSync('/usr/bin/openssl',['req','-new','-newkey','ec','-pkeyopt','ec_paramgen_curve:prime256v1','-x509','-days','1','-nodes',
    '-subj','/CN=untrusted test CA','-keyout',resolve('wrong-key.pem'),'-out',wrongCa],{stdio:'ignore'})
  await rejectMount({caPath:wrongCa,caSha256:sha(readFileSync(wrongCa))},'BACKEND_UNAVAILABLE')
  assert.deepEqual(ctx.tools.schemas(),[])
  assert.equal(sha(readFileSync(config.sourcePath)),config.sourceSha256)
  report.checks.push('in-flight client cancellation, actual service completion, no replay, forged digests and wrong TLS CA')
  report.status = 'PASS'
})
