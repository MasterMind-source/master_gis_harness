/** Pin the target inventory and reject altered summaries or forged workbench cards. */
import test from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {nativeFacts, matchesReceiptV2, renderVerifiedFacts} from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import {producerReceipt} from '@deepseek-ai/dsh-gis-workbench-policy'
import {checkFinalFacts} from './table-runner.mjs'
import {tableSchema} from './verify.mjs'
import g1 from './g1.json' with {type:'json'}
import v6 from './v6.json' with {type:'json'}
import w4 from './w4.json' with {type:'json'}

test('each registered core tool and each V6 gap has a v2 scenario',async()=>{
  const names = rows=>new Set(tableSchema.parse(rows).flatMap(row=>row.tools.map(t=>{
    assert.equal(t.receipt,'v2')
    return t.name
  })))
  const core = names(g1)
  names(w4)
  for (const id of ['coordinate','io-convert','vector-overlay','raster-algebra','raster-classification','raster-grid',
    'map-assets','map-statistics','terrain-surface-model','terrain-visibility','hydro-flood']) {
    const manifest = new URL('../../packages/gis/'+id+'/package.json',import.meta.url)
    for (const {tool} of JSON.parse(await readFile(manifest)).dshGis.capabilities) assert(core.has(tool),tool)
  }
  const gaps = names(v6)
  for (const tool of ['workspace.resolve','workspace.initializeDirectory','vector.geometry.measure','vector.geometry.simplify',
    'vector.geometry.repair','raster.sample_points','project.create','project.session']) assert(gaps.has(tool),tool)
})

test('rounded values, missing facts, extra claims and missing replies fail the affected call',()=>{
  const facts = {meanScore:0.5416666666666666}
  for (const final of [null,[],[{}],[{meanScore:0.54}],[{...facts,extra:1}],[facts,facts]]) {
    const record = {passed:true,verifiedFacts:[{name:'meanScore',value:facts.meanScore}],facts}
    assert(!checkFinalFacts([record],final))
    assert.equal(record.failure,'SUMMARY')
    assert(!record.passed)
  }
})

test('a workbench card binds the native bytes, measurements and call without granting delivery',()=>{
  const workbench = {tool:'raster.classify_regions',plugin:'gis-raster-classification',sessionId:'s',callId:'c'}
  const native = {...workbench,success:true,output:{path:'image.tif',sha256:'a'.repeat(64)},qc:{validPixels:9,readbackPassed:true}}
  const verifiedFacts = nativeFacts(native,workbench)
  const card = {...native,workbench,receiptVersion:'gis.receipt.v2',verifiedFacts,deliveryCard:renderVerifiedFacts(verifiedFacts)}
  assert(matchesReceiptV2(card))
  for (const patch of [{callId:'other'},{deliveryCard:'9'},{qc:{validPixels:8}},{output:{...native.output,sha256:'b'.repeat(64)}}]) {
    assert(!matchesReceiptV2({...card,...patch}))
  }
  assert.equal(nativeFacts({...native,qc:{validPixels:9,readbackPassed:false}},workbench),undefined)
  const events = [{seq:1,type:'tool/call',data:{name:workbench.tool,callId:'c'}},{seq:2,type:'tool/result',
    data:{message:{toolCallId:'c',isError:false,content:[{type:'text',text:JSON.stringify(card)}]}}}]
  assert.throws(()=>producerReceipt(events,'c','s',code=>{throw new Error(code)}),/PRODUCER/)
})

test('analytical sessions cover each manifest tool alone with native arguments',async()=>{
  const rows = tableSchema.parse(JSON.parse(await readFile(new URL('./g2.json',import.meta.url))))
  const names = new Set()
  for (const row of rows) {
    assert(row.isolated && row.tools.length===1)
    if (!row.tools[0].args.composite) names.add(row.tools[0].name)
  }
  const manifest = new Set()
  for (const id of ['stat-interpolation','stat-pattern','stat-regression','temporal-query','time-cube','trajectory',
    'network-build','network-route','network-access']) {
    const path = new URL('../../packages/gis/'+id+'/package.json',import.meta.url)
    for (const {tool} of JSON.parse(await readFile(path)).dshGis.capabilities) manifest.add(tool)
  }
  assert.deepEqual(names,manifest)
  for (const patch of [{group:'G1'},{tools:rows.slice(0,2).flatMap(r=>r.tools)},
    {tools:[{...rows[0].tools[0],receipt:'v1'}]}]) {
    assert(!tableSchema.safeParse([{...rows[0],...patch}]).success)
  }
})

test('analytical cards retain signed Moran statistics and reject wrong calls and invalid counts',()=>{
  const id = {plugin:'gis-stat-pattern',tool:'spatial.pattern.analyze',sessionId:'s',callId:'c'}
  const data = {analysis:{statistic:'moran_global',I:-0.375,p_value:0.075},weights:{observations:9},scientific_validation:'UNVERIFIED'}
  const verifiedFacts = nativeFacts(data,id)
  assert.deepEqual(verifiedFacts.map(f=>f.value),[9,-0.375,0.075])
  const card = {...data,workbench:id,verifiedFacts,receiptVersion:'gis.receipt.v2',deliveryCard:renderVerifiedFacts(verifiedFacts)}
  assert(matchesReceiptV2(card))
  assert(!matchesReceiptV2({...card,workbench:{...id,sessionId:'other'}}))
  for (const patch of [{weights:{observations:0.1}},{analysis:{...data.analysis,p_value:-1}},{call_id:'other'},
    {analysis:{...data.analysis,I:Infinity}},{analysis:{...data.analysis,p_value:1.1}}]) {
    assert.equal(nativeFacts({...data,...patch},id),undefined)
  }
})
