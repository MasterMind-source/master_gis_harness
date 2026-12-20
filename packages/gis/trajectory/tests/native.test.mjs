import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { PluginPackages } from '@deepseek-ai/dsh-app-boot'

const packageName='@deepseek-ai/dsh-gis-trajectory'
const tool='trajectory.prepare'
const oracle=JSON.parse(readFileSync('oracle.json','utf8'))
const sha=data=>createHash('sha256').update(data).digest('hex')
const columns={row_id:'row_id',object_id:'object_id',observed_at:'observed_at'}
const table=text=>text.trimEnd().split('\n').slice(1).map(line=>line.split(','))
const utc=value=>value.replace(/Z$/u,'.000000Z')

test('published prepare tool operates on a real projected track and preserves every observation',async t=>{
  const ctx=new Context()
  const checks=[]
  const report={status:'FAIL',package:import.meta.resolve(packageName),checks}
  t.after(async ()=>{
    await ctx.fiber.dispose()
    writeFileSync(process.env.GIS_TRAJECTORY_HOST_REPORT,JSON.stringify(report,null,2)+'\n')
  })
  const workspace=resolve('workspace')
  const outside=resolve('outside')
  mkdirSync(outside)
  symlinkSync(join(workspace,'noaa.gpkg'),join(outside,'external.gpkg'))
  symlinkSync(join(outside,'external.gpkg'),join(workspace,'alias.gpkg'))
  const makeDataset=(id,bounds=oracle.bounds)=>({
    id,path:id+'.gpkg',layer:'samples',...columns,epsg:32618,bounds,
  })
  const entries=[
    {id:'sessions',name:'@deepseek-ai/dsh-session'},
    {id:'session-projection',name:'@deepseek-ai/dsh-session-projection'},
    {id:'system-prompt',name:'@deepseek-ai/dsh-system-prompt'},
    {id:'tools',name:'@deepseek-ai/dsh-tools'},
    {id:'executor',name:'@deepseek-ai/dsh-tool-executor-native'},
    {id:'subprocess',name:'@deepseek-ai/dsh-subprocess-local'},
    {id:'sandbox-policy',name:'@deepseek-ai/dsh-sandbox-policy',config:{workspaceRoot:workspace,mode:'workspace-write'}},
    {id:'gis-trajectory',name:packageName,config:{workspaceRoot:workspace,gdalVersion:'3.11.5',maxRows:30,maxSegments:25,datasets:[
      ...Object.keys(oracle.files).map(file=>makeDataset(file.slice(0,-5))),makeDataset('alias'),
    ]}},
  ]
  ctx.baseUrl=pathToFileURL(process.cwd()+'/').href
  await ctx.plugin(Loader)
  await ctx.plugin(PluginPackages)
  ctx.loader.builtins.include=Include
  const profile=resolve('cordis.test.yml')
  writeFileSync(profile,JSON.stringify(entries))
  await ctx.loader.create({name:'cordis:include',config:{path:pathToFileURL(profile).href}})
  await ctx.loader.await()
  await Promise.all([...ctx.loader.entries()].filter(entry=>entry.fiber).map(entry=>entry.fiber.await()))
  assert.deepEqual([...ctx.loader.entries()].filter(entry=>entry.options.name.startsWith('@deepseek-ai/dsh-gis-'))
    .map(entry=>entry.options.name),[packageName])
  const registered=ctx.tools.schemas()
  assert.deepEqual(registered.map(schema=>schema.name),[tool])
  report.toolSchema=registered[0]
  const newAgent=(cwd,id)=>{
    const session=ctx.sessions.create(id,{meta:{cwd}})
    return {id:session.id,session,ctx}
  }
  const agent=newAgent(workspace,'trajectory-fixture')
  const denied=newAgent(outside,'trajectory-other')
  const frozen=newAgent(workspace,'trajectory-read-only')
  await frozen.session.append('sandbox/mode',{mode:'read-only'})
  let id=0
  const request={
    schema_version:'1',input_ref:'noaa',layer:'samples',fields:columns,
    duplicate_policy:'reject',max_gap_seconds:3600,outlier_policy:{mode:'flag_only'},output_dir:'noaa-prepared',
  }
  async function call(patch={},actor=agent,signal=new AbortController().signal) {
    const result=await ctx.tools.execute({agent:actor,signal,calls:[
      {id:'prepare-'+(++id),type:'tool-call',name:tool,arguments:JSON.stringify({...request,...patch})},
    ]})
    assert.equal(result.results.length,1)
    return result.results[0].result
  }
  async function successful(patch={}) {
    const result=await call(patch)
    assert.equal(result.isError,false,JSON.stringify(result))
    const value=result.value
    assert(value)
    assert.equal(value.tool_id,tool)
    assert.equal(value.status,'SUCCEEDED')
    assert.equal(value.scientific_status,'UNVERIFIED')
    assert.equal(value.qc.readback,true)
    assert.equal(value.algorithm_identity.gdal,'3.11.5')
    assert(value.algorithm_identity.proj)
    const out=join(workspace,value.output_dir)
    assert.deepEqual(readdirSync(out).sort(),['audit.csv','manifest.json','prepared.gpkg','qc.json','segments.csv'])
    for (const artifact of value.artifacts) {
      const bytes=readFileSync(join(workspace,artifact.path))
      assert.equal(bytes.length,artifact.bytes)
      assert.equal(sha(bytes),artifact.sha256)
    }
    const manifest=JSON.parse(readFileSync(join(out,'manifest.json'),'utf8'))
    assert.equal(manifest.run_id,value.run_id)
    assert.equal(manifest.source.sha256,value.input_identities[0].sha256)
    assert.deepEqual(manifest.summary,value.summary)
    assert.equal(manifest.crs.epsg,32618)
    assert.deepEqual(manifest.crs.axis_order,['easting','northing'])
    assert.equal(manifest.crs.unit,'metre')
    assert.equal(JSON.parse(readFileSync(join(out,'qc.json'),'utf8')).status,'PASS')
    const modelText=JSON.parse(result.content[0].text)
    const manifestArtifact = value.artifacts.find(artifact => artifact.path === modelText.manifest)
    assert.deepEqual(modelText.output, { path: manifestArtifact.path, sha256: manifestArtifact.sha256,
      sizeBytes: manifestArtifact.bytes, mediaType: 'application/json' })
    assert(!Object.hasOwn(modelText,'artifacts'))
    assert(!Object.hasOwn(modelText,'input_identities'))
    const db=new DatabaseSync(join(out,'prepared.gpkg'),{readOnly:true})
    const points=db.prepare('SELECT point_id,object_id,segment_id,observed_at_utc,source_row_id,quality_flags FROM prepared_points ORDER BY fid').all()
    assert.equal(db.prepare('SELECT srs_id FROM gpkg_geometry_columns').get().srs_id,32618)
    db.close()
    const audit=table(readFileSync(join(out,'audit.csv'),'utf8'))
    const segments=table(readFileSync(join(out,'segments.csv'),'utf8'))
    return {value,manifest,modelText,points,audit,segments}
  }
  async function refuse(code,patch={},actor=agent) {
    const result=await call({output_dir:'refused',...patch},actor)
    assert.equal(result.isError,true,JSON.stringify(result))
    assert.match(JSON.stringify(result.content),new RegExp(code))
    assert.equal(result.value,undefined)
    assert(!readdirSync(workspace).includes('refused'))
    return result
  }

  const noaa=await successful()
  const expected=oracle.observed_rows
  assert.deepEqual(noaa.value.summary,{
    input_rows:expected.length,points:expected.length,objects:1,segments:1,collapsed:0,singletons:0,reordered:true,
  })
  assert.deepEqual(noaa.points.map(point=>[point.source_row_id,point.observed_at_utc]),expected.map(row=>[row.row_id,utc(row.utc)]))
  assert.deepEqual(noaa.audit.map(row=>row[1]),expected.map(row=>row.row_id).reverse())
  assert.equal(noaa.value.input_identities[0].sha256,oracle.files['noaa.gpkg'])
  assert.equal(noaa.segments[0][4],String(expected.length))
  checks.push('all NOAA rows checked and published, exact equal-to-gap observations remain together',
    'readback GeoPackage metadata, row lineage, bytes and receipt hashes',
    'native Tool renders only a bounded summary')

  const options={input_ref:'controls',duplicate_policy:'collapse_exact',max_gap_seconds:60}
  const micro=await successful({...options,output_dir:'control-prepared'})
  assert.deepEqual(micro.value.summary,{input_rows:5,points:4,objects:2,segments:3,collapsed:1,singletons:2,reordered:true})
  assert.deepEqual(micro.points.map(row=>row.source_row_id),['r1','r2','r3','r4'])
  assert.deepEqual(micro.points.map(row=>row.segment_id),['s000001','s000001','s000002','s000003'])
  assert.equal(micro.points[2].observed_at_utc,'2025-01-01T00:02:00.000001Z')
  assert.equal(micro.points[0].quality_flags,'DUPLICATE_COLLAPSED')
  assert.deepEqual(micro.audit.find(row=>row[1]==='r1b').slice(3),[
    '2024-12-31T19:00:00-05:00','2025-01-01T00:00:00.000000Z','p000001','s000001','COLLAPSE','EXACT_DUPLICATE',
  ])
  assert.equal(micro.segments[1][5],'GAP')
  checks.push('UTC offsets, microseconds, exact duplicate lineage, independent objects and singleton preservation')

  await refuse('DUPLICATE_TIMESTAMP_CONFLICT',{...options,duplicate_policy:'reject'})
  report.duplicateRefusal=await refuse('DUPLICATE_TIMESTAMP_CONFLICT',{...options,input_ref:'conflict'})
  await refuse('DUPLICATE_ROW_ID',{input_ref:'duplicate-id'})
  await refuse('INVALID_TIME',{input_ref:'bad-time'})
  await refuse('INVALID_TIME',{input_ref:'bad-date'})
  await refuse('CRS_UNSUPPORTED',{input_ref:'unprojected'})
  await refuse('CRS_UNSUPPORTED',{input_ref:'outside-bounds'})
  await refuse('GEOMETRY_INVALID',{input_ref:'point-z'})
  await refuse('BUDGET_EXCEEDED',{input_ref:'row-budget'})
  await refuse('FIELD_NOT_ALLOWED',{fields:{...columns,observed_at:'row_id'}})
  await refuse('UNAUTHORIZED_DATASET',{input_ref:'../external.gpkg'})
  await refuse('UNAUTHORIZED_DATASET',{input_ref:'alias'})
  await refuse('UNAUTHORIZED_DATASET',{},denied)
  await refuse('UNAUTHORIZED_DATASET',{},frozen)
  await refuse('INVALID_SCHEMA',{max_gap_seconds:0.0000001})
  await refuse('INVALID_SCHEMA',{extra:'refuse extra keys'})
  await refuse('OUTPUT_EXISTS',{output_dir:'noaa-prepared'})
  const source=join(workspace,'noaa.gpkg')
  writeFileSync(source+'-wal','active journal')
  await refuse('INPUT_CHANGED')
  unlinkSync(source+'-wal')
  checks.push('invalid source IDs, frozen and outside Sessions, unavailable fields and symlink refused',
    'bad times, row and timestamp conflicts, degree CRS, 3D, out-of-region points and excess rows refused',
    'existing output and active database sidecars refused')

  const spawn=ctx.subprocess.spawn.bind(ctx.subprocess)
  const cancel=new AbortController()
  let exited
  ctx.subprocess.spawn=spec=>{
    const child=spawn(spec)
    if (spec.argv[0].endsWith('/bwrap')) {
      exited=child.waitForExit()
      cancel.abort()
    }
    return child
  }
  const aborted=await call({output_dir:'cancelled'},agent,cancel.signal)
  assert(exited)
  assert.equal(aborted.isError,true)
  assert(await exited)
  assert(!readdirSync(workspace).includes('cancelled'))
  const original=readFileSync(source)
  ctx.subprocess.spawn=spec=>{
    const child=spawn(spec)
    if (spec.argv[0].endsWith('/bwrap')) void child.waitForExit().then(()=>writeFileSync(source,Buffer.concat([original,Buffer.of(0)])))
    return child
  }
  await refuse('INPUT_CHANGED')
  writeFileSync(source,original)
  ctx.subprocess.spawn=spec=>{
    if (spec.argv[0].endsWith('/mv')) mkdirSync(join(workspace,'race'))
    return spawn(spec)
  }
  await refuse('OUTPUT_EXISTS',{output_dir:'race'})
  assert.deepEqual(readdirSync(join(workspace,'race')),[])
  ctx.subprocess.spawn=spawn
  await successful({output_dir:'after-retry'})
  assert(readdirSync(tmpdir()).every(file=>!file.startsWith('gis-trajectory-')))
  assert(readdirSync(workspace).every(file=>!file.startsWith('.gis-trajectory-')))
  for (const [file,digest] of Object.entries(oracle.files)) assert.equal(sha(readFileSync(join(workspace,file))),digest)
  const own=[...ctx.loader.entries()].find(entry=>entry.options.name===packageName)
  await own.fiber.dispose()
  assert.deepEqual(ctx.tools.schemas(),[])
  checks.push('real worker abort settles with no partial directory, input mutation fails before publication',
    'atomic publication protects a concurrent empty destination, retry succeeds',
    'unchanged input hashes, safe staging cleanup and tool removal')
  Object.assign(report,{status:'PASS',oracle,noaa,micro,checks,nativeEntries:entries.map(entry=>entry.name)})
})
