/** Check thematic registration and receipt integrity with optional full sample replay. */
import test from 'node:test'
import '../../packages/gis/sandbox-runner/tests/isolated-broker.mjs'
import assert from 'node:assert/strict'
import {readFile,readdir} from 'node:fs/promises'
import {matchesReceiptV2,nativeFacts,renderVerifiedFacts} from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import {tableSchema} from './verify.mjs'
import {runTable,mockModel} from './table-runner.mjs'
import {smokeHost} from './smoke-host.mjs'
import table from './g4.json' with {type:'json'}
import inputs from './g4-inputs.json' with {type:'json'}

test('G4 covers each registered thematic capability once in an isolated v2 session',async()=>{
  const root=new URL('../../packages/gis/',import.meta.url)
  const plugins=(await readdir(root)).filter(id=>id.startsWith('rs-app-')).sort()
  assert.equal(plugins.length,15)
  const rows=tableSchema.parse(table)
  assert.deepEqual(Object.keys(inputs).sort(),plugins.map(id=>id.slice(7)))
  for (const plugin of plugins) {
    const {dshGis}=JSON.parse(await readFile(new URL(plugin+'/package.json',root)))
    const cases=rows.filter(row=>row.id===plugin.slice(7))
    assert.deepEqual(cases.map(row=>row.tools[0].name),dshGis.capabilities.map(cap=>cap.tool))
    assert(cases.every(row=>row.group==='G4' && row.isolated && !row.tools[0].args.composite))
  }
  assert.equal(rows.length,plugins.length)
  const [row]=rows
  assert(!tableSchema.safeParse([{...row,tools:[{...row.tools[0],receipt:'v1'}]}]).success)
})

test('partial flood QC preserves invalid geometry counts and rejects inconsistent success',()=>{
  const workbench={tool:'flood.cems.delineation_area',plugin:'gis-rs-app-flood',sessionId:'s',callId:'c'}
  const raw={schema_id:'gis-harness/cems-flood-area-result@1.0',status:'PARTIAL_GEOMETRY_QC',
    receiptRef:'runs/site/receipt.json',featureCount:1488,invalidGeometryCount:14,scienceStatus:'UNVERIFIED'}
  const verifiedFacts=nativeFacts(raw,workbench)
  assert.deepEqual(verifiedFacts.map(f=>f.value),[1488,14])
  const receipt={...raw,workbench,verifiedFacts,receiptVersion:'gis.receipt.v2',deliveryCard:renderVerifiedFacts(verifiedFacts)}
  assert(matchesReceiptV2(receipt))
  assert(!matchesReceiptV2({...receipt,invalidGeometryCount:13}))
  for (const patch of [{status:'CHECKED'},{status:'FAILED'},{invalidGeometryCount:1489},{scienceStatus:'PASS'},
    {schema_id:'other'},{receiptRef:'../receipt.json'},{callId:'other'}]) {
    assert.equal(nativeFacts({...raw,...patch},workbench),undefined)
  }
  assert(nativeFacts({...raw,status:'CHECKED',invalidGeometryCount:0},workbench))
})

test('vegetation remains an exploratory proxy bound to the native recipe and call',()=>{
  const workbench={tool:'raster.forest_mask',plugin:'gis-rs-app-vegetation',sessionId:'s',callId:'c'}
  const raw={schema_id:'gis-harness/vegetation-proxy-result@1.0',recipe_id:'gdal_ndvi_vegetation_proxy_v1',
    call_id:'c',session_id:'s',status:'SUCCEEDED',receiptRef:'runs/sample/receipt.json',
    scienceStatus:'EXPLORATORY_ONLY',counts:{matched:1},unassessedPixels:2}
  assert.deepEqual(nativeFacts(raw,workbench).map(f=>f.value),[1,2])
  for (const key of ['call_id','session_id','recipe_id','scienceStatus']) {
    assert.equal(nativeFacts({...raw,[key]:'other'},workbench),undefined)
  }
})

test('G4 reopens all outputs and compares every fact',{skip:!process.env.GIS_G4_INPUTS},async()=>{
  for (const row of table) {
    const [report]=await runTable([row],mockModel,(lane,after)=>smokeHost(lane,after,undefined,[row]))
    const [record]=report.records
    assert(report.passed && record.zeroDeviation,row.id+' '+(report.failure ?? record.failure))
    assert.equal(record.receiptVersion,'gis.receipt.v2')
    assert.equal(report.requests.length,2)
  }
})
