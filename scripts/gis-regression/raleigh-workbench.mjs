import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import { createAssistantMessage, createToolResultMessage } from '@deepseek-ai/dsh-llm'

const lane = process.cwd()
const workspace = join(lane, 'workspace')
const load = async name => JSON.parse(await readFile(join(workspace,name),'utf8'))
const save = (name, value) => writeFile(join(workspace,name), JSON.stringify(value,null,2)+'\n')
const oracle = await load('oracle.json')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const ctx = new Context()
const deployment = { python:'/usr/bin/python3', trustedRoots:[workspace], maxCells:50000, maxZones:12, maxComparisons:200000,
  maxFileBytes:16777216, maxOutputBytes:8388608, memoryBytes:2147483648, timeoutMs:45000 }
const gdal = { ...deployment, gdalVersion:'3.11.5' }
const qgis = { ...deployment, qgisPrefix:'/usr',qgisVersion:'3.44.12-Solothurn' }
const entries = ['session','session-projection','system-prompt','tools','tool-executor-native','subprocess-local',
  'typert-registry'].map(id => ({ id, name:'@deepseek-ai/dsh-'+id }))
entries.push(
  { id:'sandbox-policy', name:'@deepseek-ai/dsh-sandbox-policy', config:{ workspaceRoot:workspace,mode:'workspace-write' } },
  { id:'local-files', name:'@deepseek-ai/dsh-fs-local', config:{cwd:workspace} },
  { id:'workspace-files', name:'@deepseek-ai/dsh-api-workspace-files' },
  { id:'session-persistence-jsonl', name:'@deepseek-ai/dsh-session-persistence-jsonl', config:{root:join(lane,'sessions'),compression:'none'} },
)
const plugins = {
  'terrain-derivatives':gdal, 'terrain-surface-model':gdal, 'terrain-visibility':gdal, 'raster-statistics':deployment,
  'map-styling':{trustedRoots:[workspace]}, 'map-production':qgis, 'map-layout':qgis, 'map-compliance':qgis,
  'hydro-flood':{...gdal,grassBinary:'/usr/bin/grass',grassVersion:'8.4.1'},
  'data-preview':{python:deployment.python,workspaceRoot:workspace},
  'stat-interpolation':{...deployment,maxSamples:64,maxCells:10000,maxHullChecks:400000,timeoutMs:30000},
  'ext-gdal-ogr':{...gdal,workspaceRoot:workspace,maxFeatures:3000},
  'delivery-export':{python:deployment.python,workspaceRoot:workspace,maxSourceBytes:16777216,timeoutMs:30000},
}
{
  const flow = {...gdal,python:process.env.GIS_FLOW_PYTHON,pyshedsVersion:'0.5'}
  Object.assign(plugins, {'hydro-terrainflow':flow,'hydro-watershed':flow})
}
for (const [id,config] of Object.entries(plugins)) entries.push({ id, name:'@deepseek-ai/dsh-gis-'+id, config })
assert(process.env.GIS_EVIDENCE_PACKAGE, 'Session evidence package configured')
entries.push({ id:'session-evidence', name:process.env.GIS_EVIDENCE_PACKAGE, config:{
  maxSessionBytes:4194304,maxEvents:1000,maxNodes:128,maxPageSize:20,maxResultBytes:65536,
  maxParameterBytes:4096,maxStringBytes:512,maxHashBytes:16777216,hashChunkBytes:65536,maxDepth:8,
} })
await save('../profile.json',entries)
const results = {}
let writer
try {
  ctx.baseUrl = pathToFileURL(lane+'/').href
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  await ctx.loader.create({name:'cordis:include',config:{path:pathToFileURL(join(lane,'profile.json')).href}})
  await ctx.loader.await()
  await Promise.all([...ctx.loader.entries()].map(entry => entry.fiber?.await()))
  const session = ctx.sessions.create('raleigh-terrain-planning',{ meta:{cwd:workspace} })
  const agent = { id:session.id,session,ctx }
  writer = await ctx.sessionPersistence.create(session.header)
  await writer.flush()
  session.append('turn/start',{turn:1})
  session.append('step/start',{turn:1,step:1})
  async function call(name,args,validate = async () => {}, caseId = name, expectedError) {
    const callId = 'raleigh-'+caseId
    try {
      assert(ctx.tools.schemas().some(tool => tool.name === name), 'tool registered')
      const argumentsJson = JSON.stringify(args)
      const item = {type:'tool-call',id:callId,name,arguments:argumentsJson}
      const time0 = Date.now()
      const stream = [{type:'tool-call-chunks',time0,index:0,id:callId,name,dt:[],args:[argumentsJson]},
        {type:'chunk',time0,chunk:{type:'finish',reason:{kind:'tool-calls'}}}]
      session.append('assistant/message',{turn:1,step:1,stream,
        message:createAssistantMessage({source:{provider:'test-driver',model:'deterministic'},content:[item]})},{surfaceOp:'append'})
      session.append('tool/call',{turn:1,step:1,callId,name,arguments:argumentsJson})
      const reply = await ctx.tools.execute({ agent,signal:AbortSignal.timeout(65000),calls:[item] })
      const result = reply.results[0].result
      session.append('tool/result',{turn:1,step:1,message:createToolResultMessage({
        callId,content:result.content,isError:result.isError,
      })},{surfaceOp:'append'})
      await ctx.sessions.flush(session)
      results[caseId] = {status:'FAIL',args,result}
      if (expectedError) {
        assert.equal(result.isError,true)
        assert.match(JSON.stringify(result.content),expectedError)
        results[caseId].status = 'PASS'
        return
      }
      assert.equal(result.isError,false,JSON.stringify(result.content))
      for (const output of [result.value.output,result.value.report, ...Object.values(result.value.outputs ?? {}),
          ...Object.values(result.value.artifacts ?? {})]) {
        if (output?.path && output.sha256) assert.equal(sha(await readFile(join(workspace,output.path))),output.sha256)
      }
      await validate(result.value)
      results[caseId].status = 'PASS'
      console.log(caseId,'PASS')
      return result.value
    } catch (error) {
      results[caseId] = {...results[caseId], status:'FAIL', args,error:String(error)}
      console.log(caseId,'FAIL',String(error))
    } finally { await save('../results.json',results) }
  }
  await call('terrain.derive',{dem:'dem.tif',operation:'slope',output:'slope.tif',vertical_unit_to_metre:1},value => {
    assert.deepEqual(value.grid.geotransform,oracle.sourceTransform)
    assert.equal(value.domain.validCells,94*94)
  })
  await call('terrain.derive',{dem:'geographic.tif',operation:'slope',output:'geographic-slope.tif',vertical_unit_to_metre:1},
    undefined,'terrain-crs-refusal',/CRS/)
  await call('gis_ext_gdal_ogr.run',{algorithm_id:'gdal.info.raster',input:'dem.tif'},value => {
    assert.equal(value.info.width,96)
    assert.equal(value.info.height,96)
    assert.equal(value.info.crs,'EPSG:26918')
  })
  await call('spatial.interpolate',{input:'elevation-samples.gpkg',outputDir:'dem-idw',layer:'samples',valueField:'elevation_m',method:'idw',
    crs:'EPSG:26918',extent:[168000,3963200,168960,3964160],cellSize:10,valueUnit:'m',
    observationSupport:'Sixteen pixel centres sampled from the same 10 m USGS 3DEP snapshot',
    duplicatePolicy:'reject',missingPolicy:'reject',missingSentinels:[],extrapolation:'inside_hull_only',
    idw:{power:2,neighbors:2,maxPoints:12,radius:960},validation:{scheme:'spatial_block',folds:4,blockSize:240,seed:0}},
  async value => {
    assert.ok(value.validCells>0 && value.validCells<oracle.cells)
    assert.equal(sha(await readFile(join(workspace,value.manifest))),value.manifestSha256)
  })
  await call('terrain.surface_model',{dem:'dem.tif',operation:'volume_to_plane',backend:'gdal_raster_api',output:'volumes.json',
    baseline_z_m:oracle.waterLevel,area_unit:'square_metre'},value => {
    assert.equal(value.result.validCells,oracle.cells)
    assert.ok(Math.abs(value.result.fillVolumeM3-oracle.abovePlane)<1e-7)
    assert.ok(Math.abs(value.result.cutVolumeM3-oracle.belowPlane)<1e-7)
  })
  await call('terrain.visibility',{dem:'dem.tif',operation:'line_of_sight',backend:'gdal_viewshed',output:'visibility.json',
    observer:{x:168105,y:3964055,height_m:2},target:{x:168805,y:3963355,height_m:2}},
  value => { assert.ok(value.result.samples > 1); assert.deepEqual(value.grid.geotransform,oracle.sourceTransform) })
  const stats = await call('raster.zonal_statistics',{raster:'dem.tif',zones:'tiles.gpkg',zoneLayer:'analysis_tiles',
    zoneIdField:'tile_id',bands:[1],output:'zone-stats.json',statistics:['count','mean'],weighting:'COVERAGE_FRACTION',
    boundaryRule:'EXACT_COVERAGE',nodataPolicy:'EXCLUDE_DECLARED_NODATA_AND_MASK'},value => {
    assert.equal(value.results.length,4)
    for (const row of value.results) {
      assert.equal(row.count,48*48)
      assert.ok(Math.abs(row.mean-oracle.tileMeans[row.zoneId]) < 1e-8)
    }
  })
  const style = await call('map.create_style',{upperBounds:[oracle.waterLevel],output:'elevation-style.json',
    classes:[{label:'Below median',color:'#13537b'},{label:'Above median',color:'#d2924b'}],
    noData:{label:'No elevation',color:'#877485'}})
  const thematic = style && await call('map.produce',{raster:'dem.tif',overlay:'tiles.gpkg',overlayLayer:'analysis_tiles',
    style:'elevation-style.json',title:'Raleigh USGS terrain review',output:'thematic.png'})
  if (style) {
    const current = await load('elevation-style.json')
    await save('legacy-style.json',{schemaVersion:1,breaks:current.upperBounds,labels:current.classes.map(row=>row.label),
      colors:current.classes.map(row=>row.color),noData:current.noData})
    await call('map.produce',{raster:'dem.tif',style:'legacy-style.json',title:'Raleigh USGS legacy style',output:'legacy-map.png'},
      undefined,'map-legacy-style')
    await save('invalid-style.json',{...current,classes:[{label:'Too few',color:'#111111'}]})
    await call('map.produce',{raster:'dem.tif',style:'invalid-style.json',title:'Invalid style control',output:'invalid-style.png'},
      undefined,'map-style-refusal',/STYLE/)
  }
  const layout = stats && style && await call('map.export_layout',{zones:'tiles.gpkg',zoneLayer:'analysis_tiles',zoneIdField:'tile_id',
    statistics:'zone-stats.json',style:'elevation-style.json',band:1,output:'tile-layout.png'})
  if (layout) await call('gis.delivery.export',{path:'tile-layout.png',callId:'raleigh-map.export_layout',
    statisticsCallId:'raleigh-raster.zonal_statistics',styleCallId:'raleigh-map.create_style',output:'raleigh-delivery.zip'})
  if (thematic) {
    const png = await readFile(join(workspace,'thematic.png'))
    await save('map-metadata.json',{schemaVersion:1,source:'USGS 3DEP',crs:'EPSG:26918'})
    await save('map-rules.json',{schemaVersion:1,ruleSetId:'planning-technical-check',rules:[
      {id:'source',category:'technical',type:'metadata_required',field:'source'},
      {id:'dimensions',category:'technical',type:'png_dimensions',expected:{width:png.readUInt32BE(16),height:png.readUInt32BE(20)}},
    ]})
    await call('map.compliance_check',{map:'thematic.png',metadata:'map-metadata.json',rules:'map-rules.json'},
      value => assert.equal(value.summary.technicalStatus,'PASS'))
  }
  await call('hydro.flood_scenario',{model:'connected_static_water_level',dem:'dem.tif',target_water_level:oracle.waterLevel,
    vertical_reference:{vertical_unit:'m',vertical_datum:'Source DEM vertical reference',horizontal_crs:'EPSG:26918',source_ref:'USGS 3DEP'},
    seed:{...oracle.lowPoint,source_ref:'Lowest valid cell centre in USGS 3DEP crop'},neighbourhood:'eight_connected',
    mask_policy:'preserve_dem_valid_mask',output_dir:'flood',resource_profile:'deployment_default'})
  {
    await call('hydro.terrainflow',{dem:'geographic.tif',vertical_unit_to_metre:1,output_dir:'flow-geographic'},
      undefined,'flow-crs-refusal',/CRS/)
    await call('hydro.terrainflow',{dem:'dem.tif',vertical_unit_to_metre:1,output_dir:'flow-full'},
      undefined,'flow-raleigh-full-refusal',/UNRESOLVED_FLOW/)
    const flow = await call('hydro.terrainflow',{dem:'northwest.tif',vertical_unit_to_metre:1,output_dir:'flow'})
    if (flow) {
      const selectOutlet = [
        'import json, sys',
        'from osgeo import gdal',
        'import numpy as np',
        'flow = gdal.Open(sys.argv[1]); accumulation = gdal.Open(sys.argv[2]).ReadAsArray()',
        'terminal = flow.ReadAsArray() == 0',
        'assert terminal.any()',
        'y,x = np.unravel_index(np.argmax(np.where(terminal, accumulation, 0)), terminal.shape)',
        'x0,dx,_,y0,_,dy = flow.GetGeoTransform()',
        'print(json.dumps(dict(x=x0+(x+0.5)*dx,y=y0+(y+0.5)*dy,crs="EPSG:26918")))',
      ].join('\n')
      const outlet = JSON.parse(execFileSync('/usr/bin/python3',['-I','-B','-c',selectOutlet,
        join(workspace,flow.artifacts.direction.path),join(workspace,flow.artifacts.accumulation.path)],{encoding:'utf8'}))
      await call('hydro.watershed',{flow_bundle:'flow/manifest.json',outlet,snap_max_distance_m:0,output_dir:'watershed'},
        value => assert.ok(value.area.basinCells>1))
    }
  }
  const service = ctx.get('gisDataPreview')
  assert(service, 'preview service registered')
  {
    const scope = {sessionId:session.id,workspaceRoot:workspace}
    const signal = AbortSignal.timeout(15000)
    const meta = await service.inspect(scope,'dem.tif',{kind:'metadata'},signal)
    assert.equal(meta.ok,true,JSON.stringify(meta))
    const view = await service.inspect(scope,'dem.tif',{kind:'raster',revision:meta.value.revision,band:1},signal)
    assert.equal(view.ok,true,JSON.stringify(view))
    assert.deepEqual(view.value.range,oracle.range)
    const nyc = await service.inspect(scope,'nyc-review-web-layers.gpkg',{kind:'metadata'},signal)
    assert.equal(nyc.ok,true,JSON.stringify(nyc))
    assert.equal(nyc.value.totalLayers,5)
    const layer = nyc.value.layers.findIndex(item => item.featureCount === 106)
    assert.ok(layer >= 0)
    const page = await service.inspect(scope,'nyc-review-web-layers.gpkg',{kind:'vector',revision:nyc.value.revision,layer,offset:100,window:null},signal)
    assert.equal(page.ok,true,JSON.stringify(page))
    assert.equal(page.value.rows.length,6)
    const thumb = await service.preview(scope,'nyc-review-web-layers.gpkg',signal)
    assert.equal(thumb.ok,true,JSON.stringify(thumb))
    results['gis-data-preview'] = {status:'PASS',layers:nyc.value.layers,tailRows:page.value.rows.length,
      elevationRange:view.value.range,thumbnailSha256:thumb.value.sha256,format:thumb.value.format}
    await save('../results.json',results)
  }
  const failures = Object.entries(results).filter(([,value]) => value.status !== 'PASS')
  assert.deepEqual(failures.map(([name]) => name),[])
} finally {
  await writer?.close()
  await ctx.fiber.dispose()
}
