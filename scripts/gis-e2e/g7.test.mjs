/** Keyless photo receipt replay, inventory and measurement rejection checks. */
import assert from 'node:assert/strict'
import test from 'node:test'
import '../../packages/gis/sandbox-runner/tests/isolated-broker.mjs'
import {gisCapability,matchesReceiptV2,nativeFacts} from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import catalog from '../../packages/gis/plugin-catalog/src/catalog.generated.ts'
import table from './g7.json' with {type:'json'}
import profiles from './g7-inputs.json' with {type:'json'}
import quality from './g7-quality.expected.json' with {type:'json'}
import {tableSchema} from './verify.mjs'
import {readPhoto} from './photography.mjs'

test('each declared photography operation has exactly one isolated v2 case',()=>{
  const entries = catalog.entries.filter(e=>/^gis-(photo-|ext-(colmap|opendronemap))/.test(e.id))
  const rows = tableSchema.parse(table)
  assert.equal(entries.length,7)
  assert.deepEqual(rows.map(r=>r.tools[0].name).sort(),entries.flatMap(e=>e.tools).sort())
  assert(rows.every(r=>r.isolated && r.group==='G7'))
  assert.equal(profiles['ext-opendronemap'].images.length,11)
  assert(!tableSchema.safeParse([{...rows[0],isolated:undefined}]).success)
})
test('a recorded pose audit preserves missing registrations and unmeasured accuracy',()=>{
  assert(matchesReceiptV2(quality))
  assert(!matchesReceiptV2({...quality,missingImages:0}))
  assert(!matchesReceiptV2({...quality,status:'COMPLETE_REGISTRATION'}))
  assert(!matchesReceiptV2({...quality,externalAccuracy:'PASS'}))
})
const base = {session_id:'session',call_id:'call',status:'SUCCEEDED',scientific_validation:'UNVERIFIED',receipt_ref:'runs/test/receipt.json'}
const variants = {
  camera:{detail:'intake',backend:{name:'ExifTool'},receipt:{session_id:'session',call_id:'call',tool:'photo.camera.inspect'},
    images:profiles['ext-opendronemap'].images.slice(5,8).map(source=>({source}))},
  solver:{schema_id:'gis-harness/photo-match-result@1.0',recipe_id:'sift_homography_cpu_v1',device:'CPU',points_ref:'points'},
  reconstruction:{schema_id:'gis-harness/mvs-preparation-result@1.0',recipe_id:'colmap_mvs_preparation_v1',
    frame:'LOCAL_COLMAP_ARBITRARY_SCALE',device:'CPU',workspace_ref:'prepared'},
  ortho:{schema_id:'gis-harness/ortho-mosaic-result@1.0',recipe_id:'gdal_rgb_mosaic_v1',mode:'MOSAIC_GEOREFERENCED',mosaic_ref:'mosaic'},
  colmap:{schema_id:'gis-harness/colmap-match-result@1.0',recipe_id:'match_database_cpu_v1',device:'CPU',database_ref:'matches'},
  odm:{schema_id:'gis-harness/odm-dataset-result@1.0',operation:'dataset',dataset_artifact_ref:'dataset'},
}
for (const {id,tools:[{name,args,facts}]} of table.filter(r=>r.id!=='quality')) {
  test(name+' rejects mismatched dispatch, unsupported variants and missing measurements',()=>{
    const identity = {tool:name,plugin:gisCapability(name).id,sessionId:'session',callId:'call'}
    const raw = {...base,dataset_ref:args.dataset_ref,...facts,...variants[id]}
    const values = nativeFacts(raw,identity)
    assert.deepEqual(Object.fromEntries(values.map(f=>[f.name,f.value])),facts)
    assert.equal(nativeFacts(raw,{...identity,callId:'other'}),undefined)
    assert.equal(nativeFacts({...raw,[Object.keys(facts)[0]]:undefined},identity),undefined)
    const forbidden = id==='camera'?{detail:'full'}:id==='odm'?{operation:'dense'}:{recipe_id:'unknown'}
    assert.equal(nativeFacts({...raw,...forbidden},identity),undefined)
  })
}
test('a disk receipt for another call cannot certify the current pose output',async()=>{
  const [spec] = table[1].tools
  const {plugin,callId} = quality.workbench
  await assert.rejects(readPhoto('',{...spec,plugin,callId},quality,'',async()=>({
    tool:spec.name,plugin,sessionId:quality.workbench.sessionId,callId:'stale',
  })),/stale/)
})

test('COLMAP disk inventory must agree with both the database and the tool totals',async()=>{
  const [spec] = table.find(r=>r.id==='colmap').tools
  const plugin = 'gis-ext-colmap'
  const receipt = {...spec.facts,workbench:{sessionId:'session'},receipt_ref:'runs/matches/receipt.json'}
  const inputs = profiles['ext-colmap'].images.map(({path,sha256},i)=>({ref:path,sha256,name:'frame-'+i}))
  const images = inputs.map(({name},i)=>({name,keypoints:[2100,2400,2410][i]}))
  const outputs = Object.fromEntries(['matches.db','summary.json'].map(key=>[key,{bytes:1,sha256:'a'.repeat(64)}]))
  const inventory = {...spec.facts,receipt_ref:receipt.receipt_ref,images}
  const db = {images,verified_pairs:2,inliers:122}
  const check = (summary,database)=>readPhoto('',{...spec,plugin,callId:'call'},receipt,'',async path=>{
    if(path.endsWith('.db'))return database
    if(path.endsWith('/summary.json'))return summary
    return {tool:spec.name,plugin,session_id:'session',call_id:'call',inputs,outputs,qc:{structural:'PASS'}}
  })
  assert.equal(await check(inventory,db),'runs/matches/summary.json')
  await assert.rejects(check(inventory,{...db,inliers:121}))
  await assert.rejects(check({...inventory,images:images.slice(1)},db))
  await assert.rejects(check({...inventory,keypoints:6909},db))
})

test('the MVS worker publishes the complete image and sparse model directories',{
  skip:!process.env.GIS_G7_INPUTS || !process.env.GIS_G7_WHEELS,
},async()=>{
  const {runTable,mockModel} = await import('./table-runner.mjs')
  const {smokeHost} = await import('./smoke-host.mjs')
  const rows = table.filter(r=>r.id==='reconstruction')
  const [report] = await runTable(rows,mockModel,(lane,after)=>smokeHost(lane,after,undefined,rows))
  assert(report.passed && report.zeroDeviation)
  const [record] = report.records
  assert.equal(record.readback.downstream_dense_validation,'UNVERIFIED')
  assert.equal(record.members.filter(m=>m.output.path.startsWith('runs/prepared/images/')).length,5)
  assert.equal(record.members.filter(m=>m.output.path.startsWith('runs/prepared/sparse/')).length,5)
})
