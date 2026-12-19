/** Single-call coverage and disk readback for the 3D and survey inventory. */
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import test from 'node:test'
import '../../packages/gis/sandbox-runner/tests/isolated-broker.mjs'
import {nativeFacts} from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import table from './g5.json' with {type:'json'}
import inputs from './g5-inputs.json' with {type:'json'}
import {tableSchema} from './verify.mjs'
import {mockModel,runTable} from './table-runner.mjs'
import {smokeHost} from './smoke-host.mjs'

test('G5 requires one independent native v2 case per registered tool',async()=>{
  const names=[]
  assert.equal(Object.keys(inputs).length,12)
  for (const id of Object.keys(inputs)) {
    const path = new URL('../../packages/gis/'+id+'/package.json',import.meta.url)
    for (const entry of JSON.parse(await readFile(path)).dshGis.capabilities) names.push(entry.tool)
  }
  const rows=tableSchema.parse(table)
  assert(rows.every(row=>row.group==='G5' && row.isolated && !row.tools[0].args.composite))
  assert.deepEqual(rows.map(r=>r.tools[0].name).sort(),names.sort())
  const merged=rows.slice(0,3).flatMap(r=>r.tools)
  for (const change of [{tools:merged},{tools:merged,isolated:undefined},{tools:[{...merged[0],receipt:'v1'}]}]) {
    assert(!tableSchema.safeParse([{...rows[0],...change}]).success)
  }
})

test('signed geoid heights survive verification and failed tile checks cannot issue facts',()=>{
  const id={sessionId:'s',callId:'c',plugin:'gis-geodesy-reference',tool:'geodesy.reference.geoid18_height'}
  const raw={schema_id:'gis-harness/geoid18-height@1.0',model:'GEOID18',verticalDatum:'NAVD88',unit:'m',
    receiptRef:'runs/grid/receipt.json',geoidHeightM:-27.74158370664702,orthometricHeightM:-1}
  assert.deepEqual(nativeFacts(raw,id).map(f=>f.value),[-27.74158370664702,-1])
  assert.equal(nativeFacts({...raw,geoidHeightM:Infinity},id),undefined)
  const tile={...id,tool:'three_d.tiles.validate',plugin:'gis-3d-tiles'}
  const result={ok:true,call_id:'c',session_id:'s',receipt_ref:'receipt.json',tileset_revision:'a'.repeat(64),
    counts:{tiles:1,vertices:3,triangles:1,maxBoundsOverrunM:0},qc:{bounds:'PASS',closure:'PASS'}}
  assert.equal(nativeFacts(result,tile).length,4)
  assert.equal(nativeFacts({...result,qc:{bounds:'FAIL',closure:'PASS'}},tile),undefined)
  assert.equal(nativeFacts(result,{...tile,callId:'wrong'}),undefined)
})

test('G5 reopens every disk receipt, mesh and survey result',{skip:!process.env.GIS_G5_INPUTS},async()=>{
  const reports=await runTable(table,mockModel,(lane,after)=>smokeHost(lane,after,undefined,table))
  assert.equal(new Set(reports.map(r=>r.sessionId)).size,table.length)
  for (const row of reports) {
    const [r]=row.records
    assert(row.passed && r.zeroDeviation,row.id+' '+(row.failure ?? r.failure))
    assert.equal(row.requests.length,2)
    assert.equal(r.receiptVersion,'gis.receipt.v2')
    assert(r.members.some(m=>m.output.path.endsWith('/receipt.json')))
  }
})
