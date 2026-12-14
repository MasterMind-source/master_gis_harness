/** Exercise the exact packaged offline contract and native initialization gate. */
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { boot } from '@deepseek-ai/dsh-app-boot'
import { apply, observeOperation, planImageExport, prepareImageExport } from '@deepseek-ai/dsh-gis-ext-earth-engine'

const { catalog, request, intent } = JSON.parse(readFileSync('fixture.json','utf8'))
const plan = planImageExport(request,catalog)
const grant = {
  ref:request.approval_ref, principal:intent.principal, sessionId:intent.sessionId,
  expiresAt:'2026-12-14T00:01:00.000Z',parameterSha256:plan.parameterSha256,
  costPolicyRevision:catalog.costPolicyRevision,credentialPolicyRevision:catalog.credentialPolicyRevision,
}
const report = {status:'FAIL', refusals:[], operationStates:[], nativeActivation:'PENDING'}

test('offline image export contract, operation states and disabled native profile',async t=>{
  t.after(()=>writeFileSync(process.env.GIS_EE_CONTRACT_RESULT,JSON.stringify(report,null,2)+'\n'))
  assert.deepEqual(Object.keys(networkInterfaces()),['lo'])
  const denied=(label,code,run)=>{
    assert.throws(run,{code})
    report.refusals.push({label,code})
  }
  denied('additional script field','INVALID_SCHEMA',()=>planImageExport({...request,script:'x'},catalog))
  denied('invalid output traversal','INVALID_SCHEMA',()=>planImageExport({...request,output_dir:'runs/../outside'},catalog))
  denied('unknown operation template','INVALID_SCHEMA',()=>planImageExport({...request,template_id:'arbitrary'},catalog))
  denied('duplicate requested band','INVALID_SCHEMA',()=>planImageExport({...request,bands:['elevation','elevation']},catalog))
  denied('unknown catalog version','PROVIDER_NOT_APPROVED',()=>planImageExport({...request,catalog_revision:'old'},catalog))
  denied('unknown asset','ASSET_NOT_APPROVED',()=>planImageExport({...request,asset_ref:'unapproved'},catalog))
  denied('unknown band','ASSET_NOT_APPROVED',()=>planImageExport({...request,bands:['red']},catalog))
  denied('out of area','ASSET_NOT_APPROVED',()=>planImageExport({...request,aoi:{...request.aoi,bbox:[0,0,1,1]}},catalog))
  denied('unapproved grid','GRID_UNSUPPORTED',()=>planImageExport({...request,grid_ref:'elsewhere'},catalog))
  denied('larger grid than requested area','GRID_UNSUPPORTED',()=>planImageExport({...request,aoi:{
    ...request.aoi,bbox:[-122,36.999,-121.997,37],
  }},catalog))
  denied('unapproved bucket reference','DESTINATION_NOT_APPROVED',()=>planImageExport({...request,destination_ref:'different'},catalog))
  denied('pixel budget','BUDGET_NOT_ENFORCEABLE',()=>planImageExport(request,{...catalog,maxPixels:200}))
  denied('working byte budget','BUDGET_NOT_ENFORCEABLE',()=>planImageExport(request,{...catalog,maxWorkingBytes:767}))
  denied('untrusted Earth Engine endpoint','PROJECT_NOT_READY',()=>planImageExport(request,{...catalog,apiOrigin:'https://example.invalid'}))
  denied('untrusted Storage endpoint','PROJECT_NOT_READY',()=>planImageExport(request,{...catalog,storageOrigin:'https://example.invalid'}))
  denied('bucket prefix traversal','PROJECT_NOT_READY',()=>planImageExport(request,{...catalog,
    destinations:[{...catalog.destinations[0],prefix:'fixtures/../wrong'}],
  }))
  denied('missing trusted grant','APPROVAL_REQUIRED',()=>prepareImageExport(request,catalog,intent,null))
  denied('expired grant','AUTHORIZATION_DENIED',()=>prepareImageExport(request,catalog,intent,{...grant,expiresAt:intent.now}))
  denied('wrong principal','AUTHORIZATION_DENIED',()=>prepareImageExport(request,catalog,intent,{...grant,principal:'different'}))
  denied('wrong Session','AUTHORIZATION_DENIED',()=>prepareImageExport(request,catalog,intent,{...grant,sessionId:'different'}))
  denied('changed credential policy','AUTHORIZATION_DENIED',()=>prepareImageExport(request,catalog,intent,{
    ...grant,credentialPolicyRevision:'changed',
  }))
  denied('changed cost policy','AUTHORIZATION_DENIED',()=>prepareImageExport(request,catalog,intent,{...grant,costPolicyRevision:'changed'}))
  denied('unapproved parameter change','AUTHORIZATION_DENIED',()=>prepareImageExport({...request,output_dir:'runs/another'},catalog,intent,grant))
  denied('approved asset metadata drift','AUTHORIZATION_DENIED',()=>prepareImageExport(request,{
    ...catalog,assets:[{...catalog.assets[0],metadataSha256:'0'.repeat(64)}],
  },intent,grant))
  denied('invalid request id','APPROVAL_REQUIRED',()=>prepareImageExport(request,catalog,{...intent,requestId:'invalid/id'},grant))
  denied('disabled native activation','PROJECT_NOT_READY',()=>apply())
  const prepared=prepareImageExport(request,catalog,intent,grant)
  const repeat=prepareImageExport(JSON.parse(JSON.stringify(request)),catalog,intent,grant)
  assert.deepEqual(repeat,prepared)
  assert.equal(prepared.operationPath,'/v1/projects/offline-fixture-project/image:export')
  assert.equal(prepared.sdkArguments.maxPixels,'256')
  assert.equal(prepared.sdkArguments.requestId,'ee-fixture-0001')
  assert.equal(prepared.sdkArguments.fileExportOptions.cloudStorageDestination.filenamePrefix,
    'fixtures/exports/ee-fixture-0001/export')

  const operationName='projects/offline-fixture-project/operations/fixture-operation'
  const states=[
    [{name:operationName},false,'REMOTE_PENDING'],
    [{name:operationName,done:false},true,'CANCEL_REQUESTED_UNCONFIRMED'],
    [{name:operationName,done:true,error:{code:1}},true,'REMOTE_CANCELLED'],
    [{name:operationName,done:true,error:{code:13}},true,'REMOTE_FAILED'],
    [{name:operationName,done:true,response:{}},true,'REMOTE_SUCCEEDED_AFTER_CANCEL'],
    [{name:operationName,done:true,response:{}},false,'REMOTE_SUCCEEDED'],
    [{name:operationName,done:true,error:{code:1},response:{}},true,'CANCEL_REQUESTED_UNCONFIRMED'],
    [{name:operationName,done:true},false,'REMOTE_STATE_UNKNOWN'],
    [{name:'projects/other-project/operations/fixture-operation',done:true,response:{}},false,'REMOTE_STATE_UNKNOWN'],
    [{name:operationName,done:false,response:{}},false,'REMOTE_STATE_UNKNOWN'],
  ]
  for(const [payload,cancel,expected] of states){
    assert.equal(observeOperation(payload,operationName,cancel),expected)
    report.operationStates.push(expected)
  }

  const profile=resolve('cordis.offline.yml')
  const cfg=[
    {id:'session',name:'@deepseek-ai/dsh-session'},
    {id:'projection',name:'@deepseek-ai/dsh-session-projection'},
    {id:'system-prompt',name:'@deepseek-ai/dsh-system-prompt'},
    {id:'tools',name:'@deepseek-ai/dsh-tools',required:true},
    {id:'gis-ext-earth-engine',name:'@deepseek-ai/dsh-gis-ext-earth-engine',disabled:true},
  ]
  writeFileSync(profile,JSON.stringify(cfg))
  const ctx=await boot('earth-engine-offline',profile,undefined,undefined,pathToFileURL(process.cwd()+'/').href)
  try {
    assert.deepEqual(ctx.tools.schemas(),[])
    report.nativeActivation='DISABLED_NO_TOOLS'
  } finally { await ctx.fiber.dispose() }
  report.prepared=prepared
  report.status='PASS'
})
