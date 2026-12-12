import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Include from '@deepseek-ai/cordis-plugin-include'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { PluginPackages } from '@deepseek-ai/dsh-app-boot'

const name = '@deepseek-ai/dsh-gis-temporal-query'
const tool = 'temporal.query_features'
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const oracle = JSON.parse(readFileSync('oracle.json','utf8'))

test('packed temporal query checks native scope, time windows, pagination and worker exit',async t => {
  const ctx = new Context()
  const checks = []
  const report = {status:'FAIL',package:import.meta.resolve(name),checks}
  t.after(async () => {
    await ctx.fiber.dispose()
    writeFileSync(process.env.GIS_TEMPORAL_HOST_REPORT,JSON.stringify(report,null,2)+'\n')
  })

  const workspace = resolve('workspace')
  const outside = resolve('outside')
  mkdirSync(outside)
  copyFileSync(join(workspace,'events.sqlite'),join(outside,'secret.sqlite'))
  symlinkSync(join(outside,'secret.sqlite'),join(workspace,'alias.sqlite'))
  const events = (id,path=id+'.sqlite') => ({id,path,table:'events',primaryKey:'id',timeField:'observed_at',
    returnFields:['event_id','magnitude','label']})
  const periods = (id,path='periods.sqlite',allowOpenEnd=true) =>
    ({id,path,table:'periods',primaryKey:'id',validFrom:'starts',validTo:'ends',allowOpenEnd,returnFields:['label']})
  const entries = [
    {id:'sessions',name:'@deepseek-ai/dsh-session'},
    {id:'system-prompt',name:'@deepseek-ai/dsh-system-prompt'},
    {id:'tools',name:'@deepseek-ai/dsh-tools'},
    {id:'executor',name:'@deepseek-ai/dsh-tool-executor-native'},
    {id:'subprocess',name:'@deepseek-ai/dsh-subprocess-local'},
    {id:'gis-temporal-query',name,config:{workspaceRoot:workspace,maxRows:10,maxResultBytes:8192,datasets:[
      events('events'),events('events-gpkg','events.gpkg'),events('bad-time'),events('null-time'),events('empty'),events('wide-time'),
      events('large-value'),events('too-many'),events('unapproved'),events('alias'),
      periods('periods'),periods('closed-periods','periods.sqlite',false),periods('bad-range','bad-range.sqlite'),
    ]}},
  ]
  ctx.baseUrl = pathToFileURL(process.cwd()+'/').href
  await ctx.plugin(Loader)
  await ctx.plugin(PluginPackages)
  ctx.loader.builtins.include = Include
  const profile = resolve('cordis.test.yml')
  writeFileSync(profile,JSON.stringify(entries))
  await ctx.loader.create({name:'cordis:include',config:{path:pathToFileURL(profile).href}})
  await ctx.loader.await()
  await Promise.all([...ctx.loader.entries()].filter(entry=>entry.fiber).map(entry=>entry.fiber.await()))
  assert.deepEqual([...ctx.loader.entries()].filter(entry=>entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
    .map(entry=>entry.options.name),[name])
  assert.deepEqual(ctx.tools.schemas().map(item=>item.name),[tool])
  report.toolSchema = ctx.tools.schemas()[0]
  const makeAgent = (id,cwd) => {
    const session=ctx.sessions.create(id,{meta:{cwd}})
    return {id:session.id,session,ctx}
  }
  const agent = makeAgent('temporal-real-workspace',workspace)
  const peer = makeAgent('temporal-peer-workspace',workspace)
  const outsider = makeAgent('temporal-unapproved-workspace',outside)
  let counter=0
  const base = {
    schema_version:'1',dataset_ref:'events',time_field:'observed_at',validity_fields:null,temporal_predicate:'timestamp_in_window',
    window:oracle.window,spatial_filter:null,target_crs:null,output_ref:null,limit:1,cursor:null,
  }
  async function call(patch={}, current=agent,signal=new AbortController().signal) {
    const args={...base,...patch}
    const response=await ctx.tools.execute({agent:current,signal,calls:[
      {type:'tool-call',name:tool,id:'temporal-call-'+(++counter),arguments:JSON.stringify(args)},
    ]})
    assert.equal(response.results.length,1)
    return response.results[0].result
  }
  async function result(patch={}) {
    const reply=await call(patch)
    assert.equal(reply.isError,false,JSON.stringify(reply))
    assert(reply.value)
    return reply.value
  }
  async function refuse(code,patch={},current=agent) {
    const reply=await call(patch,current)
    assert.equal(reply.isError,true,JSON.stringify(reply))
    assert.match(JSON.stringify(reply.content),new RegExp(code))
    assert.equal(reply.value,undefined)
  }
  const first=await result()
  const pages=[first]
  for (let page=first;page.next_cursor;) {
    assert(pages.length < oracle.events)
    page=await result({cursor:page.next_cursor})
    pages.push(page)
  }
  assert.deepEqual(pages.flatMap(page=>page.features.map(feature=>feature.attributes.find(a=>a.field==='event_id').value)),oracle.expected)
  assert(pages.every(page=>page.matched_count===oracle.expected.length && page.returned===1
    && page.dataset_identity.sha256===oracle.localFiles['events.sqlite']
    && page.qc.features_sha256===sha(JSON.stringify(page.features))))
  assert.equal(pages.at(-1).truncated,false)
  assert.equal(pages.at(-1).next_cursor,null)
  assert.equal(first.features[0].time_utc,new Date(oracle.window.start).toISOString().replace(/Z$/,'000Z'))
  assert.equal(first.provenance.backend,'sqlite')
  assert.equal(first.temporal_semantics.interval,'[start,end)')
  const geoPackage = await result({dataset_ref:'events-gpkg',limit:10})
  assert.deepEqual(geoPackage.features,pages.flatMap(page=>page.features))
  assert.equal(geoPackage.dataset_identity.sha256,oracle.localFiles['events.gpkg'])
  checks.push('real USGS events from SQLite and GeoPackage, start inclusion, end exclusion and independent ID order',
    'complete native tool result, SQLite receipt and deterministic page hashes')

  const range={
    dataset_ref:'periods',temporal_predicate:'validity_overlaps',time_field:null,validity_fields:{from:'starts',to:'ends'},
    window:{start:'2025-01-01T19:00:00-05:00',end:'2025-01-03T01:00:00+01:00'},limit:10,
  }
  const overlap=await result(range)
  assert.deepEqual(overlap.features.map(row=>row.id),['4','6','2','5'])
  assert.equal(overlap.features.find(row=>row.id==='4').valid_to_utc,null)
  assert.deepEqual(overlap.temporal_semantics.window_utc,{
    start:'2025-01-02T00:00:00.000000Z',end:'2025-01-03T00:00:00.000000Z',
  })
  const contains=await result({...range,temporal_predicate:'validity_contains_window'})
  assert.deepEqual(contains.features.map(row=>row.id),['4','6','2'])
  const adjacent=await result({...range,window:{start:'2025-01-03T00:00:00Z',end:'2025-01-04T00:00:00Z'}})
  assert.deepEqual(adjacent.features.map(row=>row.id),['4','5','3'])
  const noMatches=await result({dataset_ref:'empty'})
  assert.deepEqual(noMatches.features,[])
  assert.equal(noMatches.matched_count,0)
  await refuse('TEMPORAL_SEMANTICS_UNKNOWN',{...range,dataset_ref:'closed-periods'})
  await refuse('INVALID_INTERVAL',{...range,dataset_ref:'bad-range'})
  await refuse('INVALID_TIME',{dataset_ref:'bad-time'})
  await refuse('INVALID_TIME',{dataset_ref:'null-time'})
  for (const start of ['2025-06-01T00:00:00','2025-06-01T00:00:00-00:00','2025-06-01T00:00:00.0000001Z',
    '2025-02-29T00:00:00Z','2025-05-31T24:00:00Z','2025-06-01T00:00:00+02:60']) {
    await refuse('INVALID_TIME',{window:{...base.window,start}})
  }
  await refuse('INVALID_INTERVAL',{window:{start:base.window.end,end:base.window.start}})
  const micro={dataset_ref:'wide-time',window:{start:'2600-01-01T00:00:00.000001Z',end:'2600-01-01T00:00:00.000003Z'}}
  const tiny=await result(micro)
  const tinyNext=await result({...micro,cursor:tiny.next_cursor})
  assert.deepEqual([tiny.features[0].id,tinyNext.features[0].id],['10','20'])
  checks.push('half-open overlap, containment, adjacent intervals, offsets and explicit open ends',
    'invalid, null, ambiguous and sub-microsecond inputs refused',
    'keyset sort preserves exact microseconds outside the JS safe integer range')

  await refuse('CURSOR_STALE',{cursor:first.next_cursor+'a'})
  await refuse('CURSOR_STALE',{cursor:first.next_cursor},peer)
  await refuse('CURSOR_STALE',{cursor:first.next_cursor,window:{...base.window,start:'2025-06-01T00:00:00Z'}})
  await refuse('DATASET_UNAUTHORIZED',{},outsider)
  await refuse('DATASET_UNAUTHORIZED',{dataset_ref:'../secret.sqlite'})
  await refuse('DATASET_UNAUTHORIZED',{dataset_ref:'alias'})
  await refuse('FIELD_NOT_ALLOWED',{time_field:'observed_at; DROP TABLE events'})
  await refuse('INVALID_SCHEMA',{extra:'open root property'})
  await refuse('INVALID_SCHEMA',{dataset_ref:'unapproved'})
  await refuse('INVALID_SCHEMA',{limit:1001})
  await refuse('QUERY_LIMIT_EXCEEDED',{dataset_ref:'large-value'})
  await refuse('QUERY_LIMIT_EXCEEDED',{dataset_ref:'too-many'})
  await refuse('BACKEND_UNAVAILABLE',{spatial_filter:{geometry_ref:'boundary',predicate:'within'}})
  await refuse('BACKEND_UNAVAILABLE',{output_ref:'results.json'})
  const source=join(workspace,'events.sqlite')
  const original=readFileSync(source)
  copyFileSync(join(workspace,'changed.sqlite'),source)
  await refuse('CURSOR_STALE',{cursor:first.next_cursor})
  writeFileSync(source,original)
  writeFileSync(source+'-wal','pending')
  await refuse('INPUT_CHANGED')
  unlinkSync(source+'-wal')
  checks.push('workspace and source registration, symlink and sidecar refusal',
    'field allowlist, shape, result and feature limits',
    'forged, cross-Session, mismatched and changed-file cursors refused')

  const live = new AbortController()
  const spawn=ctx.subprocess.spawn.bind(ctx.subprocess)
  let child
  ctx.subprocess.spawn=spec=>{
    child=spawn(spec)
    live.abort()
    return child
  }
  const cancelled=await call({},agent,live.signal)
  assert(child)
  assert.equal(cancelled.isError,true)
  assert(await child.waitForExit())
  ctx.subprocess.spawn=spawn
  assert.equal((await result()).status,'ok')
  assert(readdirSync(tmpdir()).every(file=>!file.startsWith('gis-temporal-')))
  for (const [file,digest] of Object.entries(oracle.localFiles)) assert.equal(sha(readFileSync(join(workspace,file))),digest)
  const own=[...ctx.loader.entries()].find(entry=>entry.options.name===name)
  await own.fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(),[])
  checks.push('in-flight cancellation drains real local worker and allows retry',
    'all fixture hashes unchanged after queries and no temporary snapshots remain','tool unregisters on disposal')
  Object.assign(report,{status:'PASS',nativeEntries:entries.map(entry=>entry.name),oracle,pages,
    geoPackage,overlap,contains,adjacent,wideTimePages:[tiny,tinyNext],cancelled:true})
})
