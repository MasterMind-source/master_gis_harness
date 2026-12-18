/** G6 registration coverage and native card replay without credentials or an engine. */
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import test from 'node:test'
import {matchesReceiptV2,nativeFacts,renderVerifiedFacts} from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import {tableSchema} from './verify.mjs'
import {readEngine} from './engines.mjs'
import expected from './g6-grass.expected.json' with {type:'json'}
import table from './g6.json' with {type:'json'}

test('each registered G6 tool has one isolated v2 row',async()=>{
  const tools=[]
  for (const id of ['ext-grass-gis','ext-saga-gis','ext-whitebox','ext-otb','spatial-db','ext-postgis']) {
    const path=new URL('../../packages/gis/'+id+'/package.json',import.meta.url)
    const {dshGis}=JSON.parse(await readFile(path))
    assert(dshGis.capabilities.length)
    tools.push(...dshGis.capabilities.map(c=>c.tool))
  }
  const rows=tableSchema.parse(table)
  assert(rows.every(row=>row.group==='G6' && row.isolated && !row.tools[0].args.composite))
  assert.deepEqual(rows.flatMap(row=>row.tools.map(t=>t.name)),tools)
  assert(!tableSchema.safeParse([{...table[0],tools:[{...table[0].tools[0],receipt:'v1'}]}]).success)
  assert(!tableSchema.safeParse([{...table[0],isolated:undefined,tools:tools.slice(0,3).map(name=>({...table[0].tools[0],name}))}]).success)
})

test('a recorded GRASS tool result reproduces the full workbench card without a key',()=>{
  assert(matchesReceiptV2(expected))
  assert(!matchesReceiptV2({...expected,validCells:expected.validCells-1}))
  assert(!matchesReceiptV2({...expected,outputSha256:'b'.repeat(64)}))
})

const sha='a'.repeat(64)
for (const {id,tools:[{name,args,facts,read}]} of table) {
  test(id+' binds counts to native QC, identity, recipe and artifacts',async()=>{
    const plugin='gis-'+name.split('.')[0].slice(4).replaceAll('_','-')
    const workbench={tool:name,plugin,sessionId:'s',callId:'c'}
    const summary={success:true,tool:name,sessionId:'s',callId:'c',scientificValidation:'UNVERIFIED',qc:'PASS',...facts}
    const spatial=id==='spatial'
    const postgis=id==='postgis'
    if (spatial) Object.assign(summary,{semanticCapability:'spatial_db.approved_dataset_query.v1',schemaVersion:'1',
      query:{templateId:'approved_attributes_v1'},qc:{status:'PASS'},execution:{state:'completed'},
      source:{sourceHash:sha},rows:read.rows})
    else if (postgis) Object.assign(summary,{queryId:args.queryId,srid:args.srid,matchedIds:read.matchedIds})
    else if (id==='grass') Object.assign(summary,{region:args.region,moduleId:args.moduleId,recipe:'focal_median_3x3_v1'})
    else Object.assign(summary,{...args,grid:{rows:96,cols:96,crs:'EPSG:26918'}})
    const base='runs/'+(args.outputDir ?? args.output)+'/'
    const native=spatial?{...summary,artifact:{path:args.output,sha256:sha}}:
      {...summary,receipt:base+'receipt.json',receiptSha256:sha,output:base+(postgis?'matches.json':'filtered.tif'),outputSha256:sha}
    const verifiedFacts=nativeFacts(native,workbench)
    assert.deepEqual(Object.fromEntries(verifiedFacts.map(f=>[f.name,f.value])),facts)
    const receipt={...native,workbench,verifiedFacts,deliveryCard:renderVerifiedFacts(verifiedFacts),receiptVersion:'gis.receipt.v2'}
    assert(matchesReceiptV2(receipt))
    assert(!matchesReceiptV2({...receipt,deliveryCard:'different'}))
    const wrong=spatial?[{rows:[]},{artifact:{}},{query:{}}]:[{outputSha256:'x'},{receipt:'../receipt.json'},
      postgis?{matchedIds:[]}:{validCells:9217}]
    for (const patch of [...wrong,{callId:'other'},{sessionId:undefined},{qc:'FAIL'},{scientificValidation:'PASS'}]) {
      assert.equal(nativeFacts({...native,...patch},workbench),undefined)
    }
    await assert.rejects(readEngine({name,args},receipt,async()=>({...summary,callId:'other',plugin})))
  })
}
