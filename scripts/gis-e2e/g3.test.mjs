/** Registration coverage, receipt integrity and optional real-sample replay for G3. */
import test from 'node:test'
import '../../packages/gis/sandbox-runner/tests/isolated-broker.mjs'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {nativeFacts, matchesReceiptV2, renderVerifiedFacts} from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import {tableSchema} from './verify.mjs'
import {mockModel,runTable} from './table-runner.mjs'
import {smokeHost} from './smoke-host.mjs'
import table from './g3.json' with {type:'json'}
import detection from './g3-detection.expected.json' with {type:'json'}
import inputs from './g3-inputs.json' with {type:'json'}

test('G3 accounts for every registered native tool in its own v2 session',async()=>{
  const rows=tableSchema.parse(table)
  const expected=[]
  const plugins=new Set(Object.keys(inputs).map(id=>id==='agreement' ? 'classification' : id))
  assert.equal(plugins.size,14)
  for (const id of plugins) {
    const path=new URL('../../packages/gis/rs-'+id+'/package.json',import.meta.url)
    for (const cap of JSON.parse(await readFile(path)).dshGis.capabilities) expected.push(cap.tool)
  }
  assert.deepEqual(rows.map(row=>row.id).sort(),Object.keys(inputs).sort())
  assert.deepEqual(rows.map(row=>row.tools[0].name).sort(),expected.sort())
  assert(rows.every(row=>row.group==='G3' && row.isolated && !row.tools[0].args.composite))
  const [first,second]=rows
  assert(!tableSchema.safeParse([{...first,tools:[...first.tools,...second.tools]}]).success)
  assert(!tableSchema.safeParse([{...first,tools:[{...first.tools[0],receipt:'v1'}]}]).success)
})

test('fixed-scale template counts are bound to the recipe and dispatch',()=>{
  const {receipt,finalText}=detection
  const {verifiedFacts,deliveryCard,workbench,receiptVersion,...result}=receipt
  assert.equal(receiptVersion,'gis.receipt.v2')
  assert.deepEqual(nativeFacts(result,workbench),verifiedFacts)
  assert.equal(renderVerifiedFacts(verifiedFacts),deliveryCard)
  assert.deepEqual(JSON.parse(finalText),[Object.fromEntries(verifiedFacts.map(f=>[f.name,f.value]))])
  assert(matchesReceiptV2(receipt))
  assert(!matchesReceiptV2({...receipt,detectionCount:1}))
  for (const patch of [{call_id:'other'},{session_id:'other'},{status:'FAILED'},{recipe_id:'other'},
    {schema_id:'other'},{detectionCount:-1},{candidateCount:1.5},{receiptRef:undefined}]) {
    assert.equal(nativeFacts({...result,...patch},workbench),undefined)
  }
})

test('Landsat product cards require both digests and the matching profile',()=>{
  const id={tool:'rs.inspect_landsat_product',plugin:'gis-rs-products',sessionId:'s',callId:'c'}
  const raw={profile:'usgs-landsat8-c2-level2-mtl-json@1',status:'SUCCEEDED',input_sha256:'a'.repeat(64),
    receipt_sha256:'b'.repeat(64),receipt_ref:'runs/site.json',grid:{width:123,height:456}}
  assert.deepEqual(nativeFacts(raw,id).map(f=>f.value),[123,456])
  for (const key of ['profile','input_sha256','receipt_sha256','receipt_ref']) {
    assert.equal(nativeFacts({...raw,[key]:''},id),undefined)
  }
})

test('G3 reopens the complete real-sample publications',{skip:!process.env.GIS_G3_INPUTS},async()=>{
  for (const row of table) {
    const [report]=await runTable([row],mockModel,(lane,after)=>smokeHost(lane,after,undefined,[row]))
    const [record]=report.records
    assert(report.passed && record.zeroDeviation,row.id+' '+(report.failure ?? record.failure))
    assert.equal(record.receiptVersion,'gis.receipt.v2')
    assert.equal(report.requests.length,2)
  }
})

test('unpaired reference maps have counts and no agreement fraction',()=>{
  const id={tool:'raster.classification.agreement',plugin:'gis-rs-classification',sessionId:'s',callId:'c'}
  const read=overall=>nativeFacts({schema_id:'gis-harness/label-agreement-result@1.0',recipe_id:'gdal_label_agreement_v1',
    status:'SUCCEEDED',call_id:'c',session_id:'s',receiptRef:'runs/check/receipt.json',overall},id)
  assert.deepEqual(read({paired:0,matching:0,agreement:null}).map(f=>f.name),['paired','matching'])
  assert.deepEqual(read({paired:4,matching:3,agreement:.75}).map(f=>f.value),[4,3,.75])
  for (const invalid of [{paired:0,matching:0,agreement:0},{paired:1,matching:2,agreement:2},
    {paired:3,matching:1,agreement:.33},{paired:3,matching:0,agreement:null}]) assert.equal(read(invalid),undefined)
})
