import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, writeFile, rm, copyFile, symlink, chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as Native from '@deepseek-ai/dsh-tool-executor-native'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import * as Plugin from '../lib/index.js'
const python = process.env.METADATA_PYTHON
const helper = name => import(pathToFileURL(join(process.env.METADATA_HELPERS, name)).href)
const { GisDataPreview } = await helper('data-preview.js')
const SchemaClean = await helper('schema-clean.js')
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const limits = { maxRecords: 32, maxIndexBytes: 1048576, maxRecordBytes: 65536, maxSessions: 16, maxSessionOperations: 200, maxSessionHashBytes: 1073741824, maxSourceBytes: 1048576, maxQueryHashBytes: 33554432, timeoutMs: 30000 }
async function setup(overrides={}, backendPython=python, producerLimits={}) {
 const root = await mkdtemp(join(tmpdir(), 'metadata-test-')), ctx = new Context(), denied = new Set()
 try {
  await ctx.plugin(SystemPrompt); await ctx.plugin(Tools); await ctx.plugin(Native); await ctx.plugin(LocalSubprocessRuntime)
  const exec = { sessionId: 'session-a', workspaceRoot: root, signal: new AbortController().signal }
  await copyFile(new URL('data/byte.tif', import.meta.url), join(root, 'a.tif'))
  await copyFile(new URL('data/byte.tif', import.meta.url), join(root, 'b.tif'))
  execFileSync(python, ['-I', '-B', '-c', 'import sys;from osgeo import gdal;gdal.UseExceptions();gdal.VectorTranslate(sys.argv[2],sys.argv[1],format="GPKG",layerName="countries")', new URL('data/D2-luxembourg.geojson', import.meta.url).pathname, join(root, 'world.gpkg')], { timeout: 30000 })
  const deployment = Object.freeze({ python:backendPython, workspaceRoot: root, maxFileBytes: 16777216,
   maxOutputBytes: 16777216, maxFeatures: 2000, maxFields: 64, timeoutMs: 30000, ...producerLimits })
  const schemaFiber = ctx.plugin(SchemaClean, deployment); await schemaFiber
  // Direct Host-only mounting exercises the actual service; no RPC Gateway is needed by this consumer.
  await ctx.plugin({inject:['subprocess'],apply(host){new GisDataPreview(host,{python:backendPython,workspaceRoot:root})}})
  const config = { ...limits, workspaceRoot: root, authorize: async (scope, path) => scope.sessionId === 'session-a' && !denied.has(path ?? '*'),
   preview: ctx.gisDataPreview, validator: {service:ctx.gisSchemaClean,deployment}, ...overrides }
  const fiber = ctx.plugin(Plugin, config); await fiber
  const service = ctx.gisMetadataIndex
  let ordinal = 0
  const call = async (args, agent={ session: { id: exec.sessionId, header: { cwd: root } } }) => (await ctx.tools.execute({ calls: [{ type: 'tool-call', id: `query-${++ordinal}`, name: Plugin.TOOL_ID, arguments: JSON.stringify(args) }], signal: exec.signal, agent })).results[0].result
  return { root, ctx, exec, fiber, service, denied, call, deployment, config, async cleanup() { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) } }
 } catch (error) { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }); throw error }
}
test('packed native registration, real public raster/vector producers, closed query output and immutable source', async () => {
 const s = await setup(); try {
  assert.deepEqual(s.ctx.tools.schemas().map(t => t.name).sort(), ['dataset.attributes.clean', 'dataset.schema_validate', Plugin.TOOL_ID].sort())
  execFileSync(python, ['-I', '-B', '-c', `
from osgeo import gdal
import sys
with gdal.Open(sys.argv[1], gdal.GA_Update) as ds:
    ds.SetMetadataItem('VERTICAL_DATUM', 'EGM2008')
`, join(s.root, 'a.tif')])
  const hashes = await Promise.all(['a.tif','world.gpkg'].map(async p => digest(await readFile(join(s.root,p)))))
  await s.service.refreshPreview('a.tif',s.exec)
  await s.service.refreshPreview('world.gpkg',s.exec)
  let q = await s.call({}); assert.equal(q.isError,false,JSON.stringify(q)); assert.equal(q.value.total,2)
  const raster = q.value.items.find(i=>i.path==='a.tif'), vector = q.value.items.find(i=>i.path==='world.gpkg')
  assert.equal(raster.raster.verticalDatum, 'EGM2008')
  assert.equal(raster.extent.scope, 'reported')
  assert.deepEqual(raster.extent.value.slice(2).map((value, i) => value - raster.extent.value[i]), [1200, 1200])
  assert.deepEqual(raster.raster.dimensions,[20,20]); assert.equal(raster.raster.bandCount,1); assert.equal(raster.raster.range.scope,'sampled'); assert.deepEqual(raster.raster.range.value,[74,255]); assert.deepEqual(raster.raster.resolution,[60,60]); assert.match(raster.raster.crs,/26711/); assert.equal(raster.sourceHash,hashes[0]); assert.equal(raster.projections[0].producer.callId,null)
  assert.equal(vector.layers[0].featureCount.scope,'exact'); assert.equal(vector.layers[0].featureCount.value,1); assert.equal(vector.layers[0].fields,null)
  await s.service.refreshValidation('world.gpkg','countries',s.exec)
  q = await s.call({fieldName:'NAME'}); assert.equal(q.isError,false,JSON.stringify(q)); assert.equal(q.value.total,1)
  const validation=q.value.items[0].projections.find(p=>p.producer.method==='schemaValidate')
  assert.equal(validation.producer.plugin,'gis-schema-clean'); assert.equal(q.value.items[0].extent.scope,'reported'); assert.equal(validation.producer.backendVersion,'3.11.5')
  assert.deepEqual(q.value.items[0].layers[0].fields.map(f=>f.name),['iso_a2','NAME','FIPS_10_','ISO_A3','WB_A2','WB_A3']);assert.equal(q.value.items[0].layers[0].geometryType,'Multi Polygon')
  execFileSync(python,['-I','-B','-c',`import sys,json
from osgeo import gdal
gdal.UseExceptions();r=gdal.Open(sys.argv[1]);a=r.GetRasterBand(1).ReadAsArray();assert (r.RasterXSize,r.RasterYSize,r.RasterCount)==(20,20,1);assert (int(a.min()),int(a.max()))==(74,255)
j=json.load(open(sys.argv[2]));d=gdal.OpenEx(sys.argv[3],gdal.OF_VECTOR|gdal.OF_READONLY);l=d.GetLayer(0);assert l.GetFeatureCount()==len(j['features'])==1;assert set(l.GetLayerDefn().GetFieldDefn(i).GetName() for i in range(l.GetLayerDefn().GetFieldCount()))==set(j['features'][0]['properties'])`,join(s.root,'a.tif'),new URL('data/D2-luxembourg.geojson',import.meta.url).pathname,join(s.root,'world.gpkg')])
  assert.equal((await s.call({format:'GeoTIFF'})).value.total,1); assert.equal((await s.call({text:'world'})).value.total,1)
  assert.deepEqual(await Promise.all(['a.tif','world.gpkg'].map(async p=>digest(await readFile(join(s.root,p))))),hashes)
  if (process.env.METADATA_EVIDENCE) await writeFile(join(process.env.METADATA_EVIDENCE,'producer-query.json'),JSON.stringify({raster,vector,validated:q.value},null,2)+'\n')
  await s.fiber.dispose(); assert.equal(s.ctx.tools.schemas().some(t=>t.name===Plugin.TOOL_ID),false); await assert.rejects(s.service.query({},s.exec),{code:'INDEX_UNAVAILABLE'})
 } finally { await s.cleanup() }
})
test('stable opaque paging, tampering, filter binding, refresh deduplication and mutation staleness',async()=>{
 const s=await setup();try{
  await s.service.refreshPreview('a.tif',s.exec);await s.service.refreshPreview('b.tif',s.exec)
  const p=await s.service.query({limit:1},s.exec);assert.equal(p.items[0].path,'a.tif');assert.ok(p.nextCursor.length<=512)
  const p2=await s.service.query({limit:1,cursor:p.nextCursor},s.exec);assert.equal(p2.items[0].path,'b.tif');assert.equal(p2.nextCursor,null);assert.equal(p.snapshotId,p2.snapshotId)
  await assert.rejects(s.service.query({limit:1,cursor:p.nextCursor+'.'},s.exec),{code:'INVALID_CURSOR'})
  await assert.rejects(s.service.query({limit:1,text:'a',cursor:p.nextCursor},s.exec),{code:'INVALID_CURSOR'})
  await s.service.refreshPreview('a.tif',s.exec);assert.equal((await s.service.query({},s.exec)).total,2)
  await assert.rejects(s.service.query({limit:1,cursor:p.nextCursor},s.exec),{code:'STALE_CURSOR'})
 }finally{await s.cleanup()}
})
test('changed, missing and revoked sources disappear; Session and workspace remain isolated',async()=>{
 const s=await setup();try{
  await s.service.refreshPreview('a.tif',s.exec);await s.service.refreshPreview('b.tif',s.exec)
  let p=await s.service.query({limit:1},s.exec)
  await writeFile(join(s.root,'a.tif'),'changed');await assert.rejects(s.service.query({limit:1,cursor:p.nextCursor},s.exec),{code:'STALE_CURSOR'});assert.equal((await s.service.query({},s.exec)).total,1)
  s.denied.add('b.tif');assert.equal((await s.service.query({},s.exec)).total,0);s.denied.delete('b.tif')
  await s.service.refreshPreview('b.tif',s.exec);await rm(join(s.root,'b.tif'));assert.equal((await s.service.query({},s.exec)).total,0)
  await assert.rejects(s.service.query({},{...s.exec,sessionId:'session-b'}),{code:'PERMISSION_DENIED'})
  await assert.rejects(s.service.query({},{...s.exec,workspaceRoot:'/'}),{code:'PERMISSION_DENIED'})
  assert.equal((await s.call({},{})).isError,true)
  s.denied.add('*');await assert.rejects(s.service.query({},s.exec),{code:'PERMISSION_DENIED'})
 }finally{await s.cleanup()}
})
test('strict filters, no caller receipts, traversal/symlinks, producer refusal and bounded budgets',async()=>{
 const s=await setup();try{
  for(const args of [{limit:0},{limit:101},{limit:1.5},{text:'x'.repeat(129)},{cursor:'x'.repeat(513)},{receipt:{trusted:true}},{featureCursor:'abc'}]) assert.equal((await s.call(args)).isError,true,JSON.stringify(args))
  for(const path of ['../a.tif','/a.tif','a//a.tif','.hidden/a.tif','a:foo','a\\foo'])await assert.rejects(s.service.refreshPreview(path,s.exec),{code:'PATH'})
  await symlink(join(s.root,'a.tif'),join(s.root,'alias.tif'));await assert.rejects(s.service.refreshPreview('alias.tif',s.exec),{code:'PATH'})
  await assert.rejects(s.service.refreshPreview('absent.tif',s.exec),{code:'SOURCE_UNAVAILABLE'})
  assert.equal('ingest' in s.service,false);assert.equal((await s.service.query({},s.exec)).total,0)
 }finally{await s.cleanup()}
 const fixtureBytes=(await readFile(new URL('data/byte.tif',import.meta.url))).length
 for(const options of [{maxRecords:1},{maxRecordBytes:1},{maxIndexBytes:1,maxRecordBytes:1},{maxSessionOperations:1},{maxSessionHashBytes:2*fixtureBytes-1,maxQueryHashBytes:2*fixtureBytes-1},{maxSourceBytes:1}]){
  const t=await setup(options);try{
   if(options.maxRecords){await t.service.refreshPreview('a.tif',t.exec);await assert.rejects(t.service.refreshPreview('b.tif',t.exec),{code:'LIMIT_EXCEEDED'})}
   else if(options.maxSessionOperations){await t.service.query({},t.exec);await assert.rejects(t.service.query({},t.exec),{code:'LIMIT_EXCEEDED'})}
   else await assert.rejects(t.service.refreshPreview('a.tif',t.exec),{code:'LIMIT_EXCEEDED'})
  }finally{await t.cleanup()}
 }
})
test('in-flight cancellation, busy refusal and disposal join the producer without publication',async()=>{
 for(const action of ['abort','dispose']){
  let entered,release;const ready=new Promise(r=>entered=r), gate=new Promise(r=>release=r)
  const s=await setup({preview:{async preview(scope,path,signal){entered();await gate;signal.throwIfAborted();throw Error('unreachable')}}})
  try{
   const ac=new AbortController(),pending=s.service.refreshPreview('a.tif',{...s.exec,signal:ac.signal});await ready
   await assert.rejects(s.service.query({},s.exec),{code:'BUSY'})
   let closing
   if(action==='abort')ac.abort();else closing=s.fiber.dispose()
   release();await assert.rejects(pending,{code:action==='abort'?'CANCELLED':'INDEX_UNAVAILABLE'});if(closing)await closing
   if(action==='abort')assert.equal((await s.service.query({},s.exec)).total,0)
  }finally{release();await s.cleanup()}
 }
})
test('missing CRS, extent and fields remain unknown without guessed values',async()=>{
 const s=await setup();try{
  execFileSync(python,['-I','-B','-c','import sys;from osgeo import gdal;gdal.UseExceptions();d=gdal.GetDriverByName("GTiff").Create(sys.argv[1],2,2,1,gdal.GDT_Byte);d.GetRasterBand(1).Fill(7);d=None',join(s.root,'unknown.tif')])
  await s.service.refreshPreview('unknown.tif',s.exec)
  const q=await s.service.query({},s.exec),r=q.items[0];assert.equal(r.raster.crs,null);assert.ok(r.missing.includes('crs'));assert.equal(r.extent.scope,'unknown');assert.equal(r.raster.range.scope,'sampled');assert.equal(r.projections[0].producer.version,null)
  assert.equal((await s.service.query({crs:'EPSG',fieldName:'imaginary'},s.exec)).total,0)
 }finally{await s.cleanup()}
})
test('authorized distinct Sessions cannot share records or cursors; query and Session budgets charge actual bytes',async()=>{
 const s=await setup({authorize:async()=>true,maxSessions:2});try{
  await s.service.refreshPreview('a.tif',s.exec);await s.service.refreshPreview('b.tif',s.exec)
  const p=await s.service.query({limit:1},s.exec),other={...s.exec,sessionId:'session-b'}
  assert.equal((await s.service.query({},other)).total,0)
  await assert.rejects(s.service.query({limit:1,cursor:p.nextCursor},other),{code:'INVALID_CURSOR'})
  await assert.rejects(s.service.query({},{...s.exec,sessionId:'session-c'}),{code:'LIMIT_EXCEEDED'})
 }finally{await s.cleanup()}
 const fixtureBytes=(await readFile(new URL('data/byte.tif',import.meta.url))).length
 const t=await setup({maxQueryHashBytes:2*fixtureBytes,maxSessionHashBytes:6*fixtureBytes,maxSourceBytes:1048576});try{
  await t.service.refreshPreview('a.tif',t.exec);await t.service.refreshPreview('b.tif',t.exec)
  const sizes=await Promise.all(['a.tif','b.tif'].map(async p=>(await readFile(join(t.root,p))).length))
  assert.equal(sizes[0],sizes[1])
  assert.equal(sizes[0],fixtureBytes)
  assert.equal((await t.service.query({limit:1},t.exec)).total,2)
  const queryBound=await setup({maxQueryHashBytes:2*fixtureBytes-1,maxSessionHashBytes:1048576,maxSourceBytes:1048576})
  try { await queryBound.service.refreshPreview('a.tif',queryBound.exec);await queryBound.service.refreshPreview('b.tif',queryBound.exec)
   await assert.rejects(queryBound.service.query({limit:1},queryBound.exec),{code:'LIMIT_EXCEEDED'})
  } finally { await queryBound.cleanup() }
  const sessionBound=await setup({maxQueryHashBytes:2*fixtureBytes,maxSessionHashBytes:6*fixtureBytes-1,maxSourceBytes:1048576})
  try { await sessionBound.service.refreshPreview('a.tif',sessionBound.exec);await sessionBound.service.refreshPreview('b.tif',sessionBound.exec)
   await assert.rejects(sessionBound.service.query({limit:1},sessionBound.exec),{code:'LIMIT_EXCEEDED'})
  } finally { await sessionBound.cleanup() }
 }finally{await t.cleanup()}
})
test('producer mismatch, sidecars and authorization callback failures cannot expose facts',async()=>{
 const s=await setup();try{
  await writeFile(join(s.root,'world.gpkg-wal'),'active');await assert.rejects(s.service.refreshPreview('world.gpkg',s.exec),{code:'SOURCE_UNAVAILABLE'});assert.equal((await s.service.query({},s.exec)).total,0)
 }finally{await s.cleanup()}
 for(const preview of [{async preview(){return {ok:true,value:{}}}},{async preview(){throw Error('/secret/absolute/path')}}]){
  const t=await setup({preview});try{await assert.rejects(t.service.refreshPreview('a.tif',t.exec),e=>['INVALID_PRODUCER_RESULT','SOURCE_UNAVAILABLE'].includes(e.code)&&!e.message.includes('/secret'));assert.equal((await t.service.query({},t.exec)).total,0)}finally{await t.cleanup()}
 }
 const t=await setup({authorize:async()=>{throw Error('/secret')}});try{await assert.rejects(t.service.query({},t.exec),{code:'PERMISSION_DENIED'})}finally{await t.cleanup()}
})
test('deadline aborts acquisition and source changes during production prevent publication',async()=>{
 const s=await setup({timeoutMs:20,preview:{async preview(scope,path,signal){await new Promise(r=>signal.addEventListener('abort',r,{once:true}));signal.throwIfAborted()}}});try{
  await assert.rejects(s.service.refreshPreview('a.tif',s.exec),{code:'TIMEOUT'});assert.equal((await s.service.query({},s.exec)).total,0)
 }finally{await s.cleanup()}
 const preview={async preview(scope,path,signal){const bytes=await readFile(path),sha256=digest(bytes);await writeFile(path,'changed during production');return {ok:true,value:{path,sha256,format:'PNG',layers:[],source:{sessionId:scope.sessionId,callId:null,qc:null}}}}}
 const t=await setup({preview});try{await assert.rejects(t.service.refreshPreview('a.tif',t.exec),{code:'SOURCE_CHANGED'});assert.equal((await t.service.query({},t.exec)).total,0)}finally{await t.cleanup()}
})
test('real producer feature caps remain unchanged and query never automatically expands inspection',async()=>{
 const s=await setup();try{
  execFileSync(python,['-I','-B','-c',`import sys
from osgeo import ogr,osr,gdal
gdal.UseExceptions()
d=ogr.GetDriverByName('GPKG').CreateDataSource(sys.argv[1]);r=osr.SpatialReference();r.ImportFromEPSG(4326);l=d.CreateLayer('points',r,ogr.wkbPoint);l.StartTransaction()
for i in range(2001):
 f=ogr.Feature(l.GetLayerDefn());g=ogr.Geometry(ogr.wkbPoint);g.AddPoint_2D(1,1);f.SetGeometry(g);l.CreateFeature(f)
l.CommitTransaction();d=None`,join(s.root,'many.gpkg')])
  const before=digest(await readFile(join(s.root,'many.gpkg')))
  await assert.rejects(s.service.refreshPreview('many.gpkg',s.exec),{code:'PRODUCER_UNAVAILABLE'})
  await assert.rejects(s.service.refreshValidation('many.gpkg','points',s.exec))
  assert.equal((await s.service.query({},s.exec)).total,0);assert.equal(digest(await readFile(join(s.root,'many.gpkg'))),before)
 }finally{await s.cleanup()}
})
const fixEvidence = {}
async function saveFixEvidence() {
 if(process.env.METADATA_EVIDENCE) await writeFile(join(process.env.METADATA_EVIDENCE,'fix-regressions.json'),JSON.stringify(fixEvidence,null,2)+'\n')
}
test('same-hash two-layer preview and validations retain independently attributed fields and reported extent',async()=>{
 const s=await setup();try{
  execFileSync(python,['-I','-B','-c',`import sys
from osgeo import gdal,ogr
gdal.UseExceptions();gdal.VectorTranslate(sys.argv[2],sys.argv[1],format='GPKG',accessMode='update',layerName='second')
d=ogr.Open(sys.argv[2],1);d.GetLayerByName('second').CreateField(ogr.FieldDefn('SECOND',ogr.OFTString));d=None`,new URL('data/D2-luxembourg.geojson',import.meta.url).pathname,join(s.root,'world.gpkg')])
  const before=digest(await readFile(join(s.root,'world.gpkg')))
  await s.service.refreshPreview('world.gpkg',s.exec)
  const preview=(await s.call({})).value.items[0]
  await s.service.refreshValidation('world.gpkg','countries',s.exec)
  await s.service.refreshValidation('world.gpkg','second',s.exec)
  await s.service.refreshPreview('world.gpkg',s.exec)
  await s.service.refreshValidation('world.gpkg','countries',s.exec)
  const q=await s.call({});assert.equal(q.isError,false,JSON.stringify(q))
  const item=q.value.items[0];assert.equal(q.value.total,1);assert.equal(item.projections.length,3)
  assert.deepEqual(item.layers.map(l=>l.name),['countries','second']);assert.deepEqual(item.extent,preview.extent)
  assert.equal(item.extent.scope,'reported');assert.equal(item.sourceHash,before);assert.equal('producer' in item,false)
  for(const layer of item.layers) assert.ok(layer.fields.some(f=>f.name==='NAME'))
  assert.equal((await s.call({fieldName:'NAME'})).value.total,1);assert.equal((await s.call({fieldName:'SECOND'})).value.total,1)
  for(const p of item.projections) {
   assert.equal(p.sourceHash,item.sourceHash);assert.equal(p.path,item.path)
   if(p.producer.method==='preview'){assert.equal(p.extent.scope,'reported');assert.ok(p.layers.every(l=>l.fields===null))}
   else {assert.equal(p.layers.length,1);assert.ok(p.layers[0].fields);assert.equal(p.extent.scope,'unknown');assert.equal(p.validation.validationStatus,'passed')}
  }
  execFileSync(python,['-I','-B','-c',`import sys
from osgeo import ogr
d=ogr.Open(sys.argv[1],1);d.GetLayerByName('countries').CreateField(ogr.FieldDefn('NEW',ogr.OFTString));d=None`,join(s.root,'world.gpkg')])
  await s.service.refreshPreview('world.gpkg',s.exec)
  const changed=(await s.call({})).value.items[0];assert.notEqual(changed.sourceHash,before)
  assert.equal(changed.projections.length,1);assert.ok(changed.layers.every(l=>l.fields===null))
  assert.equal((await s.call({fieldName:'NAME'})).value.total,0)
  await writeFile(join(s.root,'world.gpkg'),'invalid source')
  await assert.rejects(s.service.refreshPreview('world.gpkg',s.exec));assert.equal((await s.call({})).value.total,0)
  fixEvidence.F1={before:preview,combined:item,changed,failedRefreshTotal:0};await saveFixEvidence()
 }finally{await s.cleanup()}
})
test('actual high-cap validator is refused before invocation; only same-mount bounded deployment is accepted',async()=>{
 for(const producerLimits of [{maxFeatures:100000},{maxFeatures:2000}]) {
  const s=await setup({},python,producerLimits);try{
   execFileSync(python,['-I','-B','-c',`import sys
from osgeo import ogr,osr,gdal
gdal.UseExceptions();d=ogr.GetDriverByName('GPKG').CreateDataSource(sys.argv[1]);r=osr.SpatialReference();r.ImportFromEPSG(4326);l=d.CreateLayer('points',r,ogr.wkbPoint);l.StartTransaction()
for i in range(2001):
 f=ogr.Feature(l.GetLayerDefn());g=ogr.Geometry(ogr.wkbPoint);g.AddPoint_2D(1,1);f.SetGeometry(g);l.CreateFeature(f)
l.CommitTransaction();d=None`,join(s.root,'many.gpkg')])
   let invocations=0;const owner=s.ctx.gisSchemaClean,original=owner.schemaValidate.bind(owner)
   owner.schemaValidate=(...args)=>{invocations++;return original(...args)}
   if(producerLimits.maxFeatures===100000){
    await assert.rejects(s.service.refreshValidation('many.gpkg','points',s.exec),{code:'NOT_IMPLEMENTED'})
    assert.equal(invocations,0);fixEvidence.F2={configuredMaxFeatures:100000,features:2001,invocations,
     sourceHash:digest(await readFile(join(s.root,'many.gpkg'))),deployment:s.deployment,result:'NOT_IMPLEMENTED'}
   }else{
    await s.service.refreshValidation('world.gpkg','countries',s.exec);assert.equal(invocations,1)
    const item=(await s.call({})).value.items[0];assert.equal(item.layers[0].featureCount.value,1)
    fixEvidence.F2.compatible={configuredMaxFeatures:2000,invocations,checkedFeatures:1,sourceHash:item.sourceHash}
    await assert.rejects(s.service.refreshValidation('many.gpkg','points',s.exec));assert.equal(invocations,2)
   }
   await saveFixEvidence()
  }finally{await s.cleanup()}
 }
 for(const validator of [{schemaValidate(){throw Error('unproven service invoked')}},
  {service:{schemaValidate(){throw Error('unproven service invoked')}},deployment:{maxFeatures:2000,maxFields:64,maxFileBytes:16777216}}]){
  const s=await setup({validator});try{
   await assert.rejects(s.service.refreshValidation('world.gpkg','countries',s.exec),{code:'NOT_IMPLEMENTED'})
  }finally{await s.cleanup()}
 }
})
test('combined projection layer and byte ceilings fail closed and discard previous facts',async()=>{
 const s=await setup();try{
  execFileSync(python,['-I','-B','-c',`import sys
from osgeo import ogr,osr,gdal
gdal.UseExceptions();d=ogr.GetDriverByName('GPKG').CreateDataSource(sys.argv[1]);r=osr.SpatialReference();r.ImportFromEPSG(4326)
for i in range(9):
 l=d.CreateLayer('layer'+str(i),r,ogr.wkbPoint);f=ogr.Feature(l.GetLayerDefn());g=ogr.Geometry(ogr.wkbPoint);g.AddPoint_2D(1,1);f.SetGeometry(g);l.CreateFeature(f)
d=None`,join(s.root,'nine.gpkg')])
  for(let i=0;i<8;i++)await s.service.refreshValidation('nine.gpkg','layer'+i,s.exec)
  const q=await s.service.query({},s.exec);assert.equal(q.items[0].layers.length,8);assert.equal(q.items[0].projections.length,8)
  await assert.rejects(s.service.refreshValidation('nine.gpkg','layer8',s.exec),{code:'LIMIT_EXCEEDED'})
  assert.equal((await s.service.query({},s.exec)).total,0)
 }finally{await s.cleanup()}
 const t=await setup({maxRecordBytes:2000});try{
  await t.service.refreshPreview('world.gpkg',t.exec);assert.equal((await t.service.query({},t.exec)).total,1)
  await assert.rejects(t.service.refreshValidation('world.gpkg','countries',t.exec),{code:'LIMIT_EXCEEDED'})
  assert.equal((await t.service.query({},t.exec)).total,0)
 }finally{await t.cleanup()}
})
test('unproven deployment bounds and conflicting producer identities are rejected without retained facts',async()=>{
 for(const bounds of [{maxFeatures:2001},{maxFields:129},{maxFileBytes:16777217},{maxFeatures:0},
  {maxFeatures:NaN},{workspaceRoot:'/different-root'}]){
  let calls=0
  const s=await setup()
  try{
   s.config.validator={deployment:Object.freeze({...s.deployment,...bounds}),service:{schemaValidate(){calls++;throw Error('must not run')}}}
   await assert.rejects(s.service.refreshValidation('world.gpkg','countries',s.exec),{code:'NOT_IMPLEMENTED'})
   assert.equal(calls,0);assert.equal((await s.service.query({},s.exec)).total,0)
  }finally{await s.cleanup()}
 }
 for(const corrupt of [v=>v.sessionId='another-session',v=>v.source.sha256='0'.repeat(64),
  v=>v.source.layer='other',v=>v.schemaReport.checkedFeatures=2]){
  const s=await setup();try{
   await s.service.refreshPreview('world.gpkg',s.exec)
   const owner=s.ctx.gisSchemaClean,original=owner.schemaValidate.bind(owner)
   owner.schemaValidate=async(...args)=>{const v=await original(...args);corrupt(v);return v}
   await assert.rejects(s.service.refreshValidation('world.gpkg','countries',s.exec),e=>['INVALID_PRODUCER_RESULT','SOURCE_CHANGED'].includes(e.code))
   assert.equal((await s.service.query({},s.exec)).total,0)
  }finally{await s.cleanup()}
 }
})
test('failed actual null-geometry validation remains visible after preview without leaking diagnostics',async()=>{
 const s=await setup();try{
  execFileSync(python,['-I','-B','-c',`import sys
from osgeo import ogr,osr,gdal
gdal.UseExceptions();d=ogr.GetDriverByName('GPKG').CreateDataSource(sys.argv[1]);r=osr.SpatialReference();r.ImportFromEPSG(4326);l=d.CreateLayer('nullpoint',r,ogr.wkbPoint);l.CreateFeature(ogr.Feature(l.GetLayerDefn()));f=ogr.Feature(l.GetLayerDefn());g=ogr.Geometry(ogr.wkbPoint);g.AddPoint_2D(1,1);f.SetGeometry(g);l.CreateFeature(f);d=None`,join(s.root,'null.gpkg')])
  const raw=await s.ctx.gisSchemaClean.schemaValidate({input:'null.gpkg',layer:'nullpoint',schema:{}},{...s.exec,callId:'negative-control'})
  assert.equal(raw.success,true);assert.equal(raw.validationStatus,'failed');assert.ok(raw.schemaReport.geometryFindings.length>0)
  await s.service.refreshValidation('null.gpkg','nullpoint',s.exec);await s.service.refreshPreview('null.gpkg',s.exec)
  const q=await s.call({});assert.equal(q.isError,false,JSON.stringify(q));const item=q.value.items[0]
  const p=item.projections.find(p=>p.producer.method==='schemaValidate')
  assert.equal(item.scienceStatus,'UNVERIFIED');assert.equal(p.validation.validationStatus,'failed')
  assert.equal(p.validation.geometryFindings,1);assert.deepEqual(p.validation.kinds,['empty_or_dimension'])
  assert.equal(p.sourceHash,item.sourceHash);assert.equal(p.layers[0].name,'nullpoint')
  assert.equal(JSON.stringify(item).includes(s.root),false);assert.equal(JSON.stringify(item).includes('feature":'),false)
  fixEvidence.F3={raw,indexed:item};await saveFixEvidence()
 }finally{await s.cleanup()}
})
test('packed manifest YAML inserts exactly one disabled row through the real include patch engine',async()=>{
 const {applyEntryPatches}=await import('@deepseek-ai/cordis-plugin-include'),yaml=(await import('js-yaml')).default
 const manifest=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'))
 const patch=yaml.load(await readFile(new URL('../'+manifest.dsh.bundle.patch,import.meta.url),'utf8'))
 const warnings=[],rows=applyEntryPatches([],patch,(...args)=>warnings.push(args))
 assert.deepEqual(warnings,[]);assert.deepEqual(rows,[{id:'gis-metadata-index',name:manifest.name,disabled:true}])
 const enabled=applyEntryPatches(rows,[{id:'gis-metadata-index',disabled:false}],()=>assert.fail('unexpected warning'))
 assert.equal(enabled.length,1);assert.equal(enabled[0].disabled,false)
 fixEvidence.F4={patch,rows,warnings,enabled};await saveFixEvidence()
})
test('real managed preview child is terminated and joined on index cancellation and disposal',async()=>{
 for(const action of ['abort','dispose']){
  const directory=await mkdtemp(join(tmpdir(),'metadata-child-')),launcher=join(directory,'python-gate'),ready=join(directory,'ready')
  await writeFile(launcher,`#!${python}\nimport os,pathlib,sys\npathlib.Path(${JSON.stringify(ready)}).write_text(str(os.getpid()))\nsys.stdin.buffer.read()\n`);await chmod(launcher,0o700)
  let s
  const hostPython = process.env.GIS_HOST_PYTHON
  try{
   s=await setup();process.env.GIS_HOST_PYTHON=launcher;const before=digest(await readFile(join(s.root,'a.tif'))),ac=new AbortController()
   const pending=s.service.refreshPreview('a.tif',{...s.exec,signal:ac.signal})
   let pid;const deadline=Date.now()+10000
   while(!pid&&Date.now()<deadline){try{pid=Number(await readFile(ready,'utf8'))}catch(e){if(e.code!=='ENOENT')throw e}if(!pid)await new Promise(r=>setTimeout(r,10))}
   assert.ok(pid,'managed child did not signal readiness');process.kill(pid,0)
   let closing;if(action==='abort')ac.abort();else closing=s.fiber.dispose()
   await assert.rejects(pending,{code:action==='abort'?'CANCELLED':'INDEX_UNAVAILABLE'});if(closing)await closing
   assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});assert.equal(digest(await readFile(join(s.root,'a.tif'))),before)
   if(action==='abort')assert.equal((await s.service.query({},s.exec)).total,0)
  }finally{
   if(hostPython===undefined)delete process.env.GIS_HOST_PYTHON
   else process.env.GIS_HOST_PYTHON=hostPython
   if(s)await s.cleanup();await rm(directory,{recursive:true,force:true})
  }
 }
})
