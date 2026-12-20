/** Trusted deployment for independent analytical sessions and their pinned inputs. */
import { readPhoto } from './photography.mjs'
import { readEngine } from './engines.mjs'
import {readRemoteSensing} from './remote-sensing.mjs'
import {readGeospatial} from './geospatial.mjs'
import assert from 'node:assert/strict'
import {createReadStream} from 'node:fs'
import {createHash} from 'node:crypto'
import {copyFile, mkdir, readFile, realpath, writeFile} from 'node:fs/promises'
import {join, resolve} from 'node:path'
import {withSandbox} from '@deepseek-ai/dsh-gis-sandbox-runner'

export async function analyticsHost(root, raster, approved) {
  const times = [0,1,2,3]
  const files = ['sites.gpkg','areas.gpkg','tracks.gpkg','roads.gpkg','events.sqlite','observations.json',
    'training.json','validation.json','training.csv','validation.csv','prediction.tif','scene.tif','declared.json',
    ...times.flatMap(i=>['epoch'+i+'.tif','qa'+i+'.tif'])]
  await withSandbox({root,worker:join(import.meta.dirname,'analytics.py'),inputs:[],inputBytes:1024,
    outputBytes:2**23,stdoutBytes:4096,destination:{path:'assets',directory:true,files}},AbortSignal.timeout(30000),
  async job=>{await job.run({}); await job.readback()})
  const network = resolve(process.env.GIS_NETWORK_RUNTIME ?? '/runtime')
  const host = {workspaceRoot:root}
  const config = {
    'stat-interpolation':{...raster,maxOutputBytes:2**23,maxSamples:256,maxHullChecks:1000000},
    'stat-pattern':{...host,backendRoot:'/opt/venvs/stat-pattern',datasets:[
      {id:'areas',path:'assets/areas.gpkg',layer:'areas',idField:'code',valueFields:['score']}]},
    'temporal-query':{...host,datasets:[{id:'events',path:'assets/events.sqlite',table:'events',primaryKey:'id',
      timeField:'observed_at',returnFields:['score']}]},
    'time-cube':{...host,backendRoot:'/opt/venvs/time-cube',
      assets:times.map(i=>({id:'epoch'+i,path:'assets/epoch'+i+'.tif',band:1,acquiredAt:'2024-01-0'+(i+1)+'T00:00:00Z',
        qaId:'qa'+i,variable:'temperature',unit:'K',measurementKind:'intensive'})),
      masks:times.map(i=>({id:'qa'+i,path:'assets/qa'+i+'.tif',rule:'1 valid, 0 excluded'}))},
    trajectory:{...host,gdalVersion:'3.11.5',datasets:[{id:'tracks',path:'assets/tracks.gpkg',layer:'samples',
      row_id:'row_id',object_id:'object_id',observed_at:'observed_at',epsg:32650,bounds:[499000,3999000,501000,4001000]}]},
    'network-build':{...host,backendRoot:network,datasets:[{path:'assets/roads.gpkg',layer:'roads',idField:'source_id',
      levelField:'road_level',directionField:'travel_dir',licenseRef:'CC0',acquiredAt:'2024-01-01T00:00:00Z',
      sourceUrl:'urn:gis:synthetic:roads',sourceSha256:(await approved('roads.gpkg')).sha256,turnsStatus:'EXPLICIT_NONE_DECLARED'}]},
    'network-route':{...host,runtimeRoot:network},'network-access':{...host,runtimeRoot:network},
  }
  async function reference(name) {
    const {path,sha256} = await approved(name)
    return {ref:path,sha256}
  }
  const declared = JSON.parse(await readFile(join(root,'assets/declared.json')))
  const variables = {training:await reference('training.json'),validation:await reference('validation.json'),
    prediction:await reference('prediction.tif'),declared:{...declared.declaration,evidence:await reference('declared.json')}}
  return {config,variables}
}

export async function bindArtifacts(host,record) {
  const {variables,root} = host
  switch (record.name) {
    case 'spatial.regression.prepare_from_samples':
      variables.prepared = record.readback.data
      variables.unknown = record.readback.assumptions
      break
    case 'spatial.regression.fit':
      if (record.args.output_name === 'model') {
        const {output} = record.members.find(m=>m.output.path===record.readback.receipt_ref)
        variables.model = {ref:output.path,sha256:output.sha256}
      }
      break
    case 'network.build':
      await mkdir(join(root,'assets/graph'))
      for (const file of ['manifest.json','graph.gpkg','qc.json']) {
        await copyFile(join(root,'runs/graph',file),join(root,'assets/graph',file))
      }
      variables.graphHash = record.output.sha256
  }
}

/** Reopen each declared member, including outputs referenced by a separate manifest. */
export async function readAnalytical(root, record, receipt, text, reopen, group) {
  const {name,args,callId} = record
  const session = record.sessionId
  const members = []
  async function file(path,sha256,sizeBytes) {
    assert.match(path,/^[\w.-]+(?:\/[\w.-]+)*$/)
    assert(!path.split('/').includes('..'))
    const full = join(root,path)
    assert.equal(await realpath(full),full)
    const hash = createHash('sha256')
    let length = 0
    for await (const chunk of createReadStream(full)) {
      hash.update(chunk)
      length += chunk.length
    }
    const actual = hash.digest('hex')
    if (sha256 !== undefined) assert.equal(actual,sha256)
    if (sizeBytes !== undefined) assert.equal(length,sizeBytes)
    const output = {path,sha256:actual,sizeBytes:length}
    const result = {output,readback:await reopen(output)}
    members.push(result)
    return result.readback
  }
  function identity(doc) {
    assert.equal(doc.session_id ?? doc.sessionId,session)
    assert.equal(doc.call_id ?? doc.callId,callId)
  }
  const main = async (dir,manifest,hash)=>file(dir+'/'+manifest,hash)
  let primary
  if (group === 'G3' || group === 'G4') primary = await readRemoteSensing(record,receipt,file)
  else if (group === 'G5') primary = await readGeospatial(record,receipt,file)
  else if (group === 'G6') primary = await readEngine(record,receipt,file)
  else if (group === 'G7') primary = await readPhoto(root,record,receipt,text,file)
  else switch (name) {
    case 'spatial.weights.inspect':
    case 'temporal.query_features': {
      primary = 'runs/'+name+'.json'
      await writeFile(join(root,primary),text,{flag:'wx',mode:0o600})
      await file(primary,createHash('sha256').update(text).digest('hex'))
      record.artifactSource = 'persisted tool/result'
      break
    }
    case 'spatial.pattern.analyze': {
      primary = args.output_name
      assert.equal(receipt.receipt_path,primary)
      const doc = await file(primary,receipt.output.sha256,receipt.output.sizeBytes)
      identity(doc)
      assert.deepEqual(doc.analysis,receipt.analysis)
      break
    }
    case 'spatial.interpolate': {
      primary = args.outputDir+'/prediction.tif'
      const doc = await main(args.outputDir,'run-manifest.json',receipt.manifestSha256)
      identity(doc)
      assert.equal(doc.source.sha256,receipt.sourceSha256)
      assert.deepEqual(doc.parameters,args)
      for (const item of doc.outputs) await file(item.path,item.sha256,item.sizeBytes)
      assert.equal(members.find(m=>m.output.path===primary).readback.cells,receipt.validCells)
      break
    }
    case 'trajectory.prepare':
    case 'cube.aggregate_rasters': {
      const cube = name==='cube.aggregate_rasters'
      const dir = (cube?'runs/':'')+args.output_dir
      primary = dir+(cube?'/cube.nc':'/prepared.gpkg')
      const doc = await main(dir,'manifest.json')
      identity(doc)
      assert.deepEqual(doc.summary,receipt.summary)
      for (const item of doc.artifacts) await file(dir+'/'+item.name,item.sha256,item.bytes)
      if (cube) {
        const qa = members.find(m=>m.output.path===dir+'/qa.tif').readback
        const nc = members.find(m=>m.output.path===primary).readback
        assert.equal(nc.bins,doc.time_axis.bins)
        assert.deepEqual(nc.support,qa.stats.map(b=>b.values))
        for (const [i,key] of ['n_total','n_valid','n_excluded_qa','n_nodata'].entries()) {
          assert.equal(doc.summary[key],qa.sums.filter((_,j)=>j%4===i).reduce((a,b)=>a+b,0))
        }
      }
      break
    }
    case 'network.build': {
      const dir = 'runs/'+args.outputDir
      primary = dir+'/manifest.json'
      const doc = await file(primary,receipt.graph.manifest_sha256)
      identity(doc.receipt)
      assert.equal(doc.graph_id,receipt.graph.graph_id)
      for (const item of Object.values(doc.files)) await file(dir+'/'+item.path,item.sha256,item.bytes)
      break
    }
    case 'spatial.regression.prepare_from_samples':
    case 'spatial.regression.validate': {
      primary = receipt.receipt_ref
      const doc = await file(primary,receipt.receipt_sha256)
      identity(doc)
      const refs = doc.residuals ? [doc.residuals] : [doc.data,doc.encoding,doc.assumptions.evidence]
      for (const item of refs) await file(item.ref,item.sha256,item.bytes)
      break
    }
    case 'spatial.regression.fit':
    case 'network.route':
    case 'network.access': {
      const dir = 'runs/'+(args.output_name ?? args.outputName)
      primary = receipt.route_ref ?? receipt.access_ref ?? receipt.fit_ref
      const doc = await file(receipt.receipt_ref)
      identity(doc)
      assert.equal(doc.tool,name)
      for (const [key,item] of Object.entries(doc.outputs)) await file(dir+'/'+key,item.sha256,item.bytes)
      const detail = members.find(m=>m.output.path===primary).readback
      for (const [key,value] of Object.entries(detail)) {
        if (Object.hasOwn(receipt,key)) assert.deepEqual(value,receipt[key])
      }
      break
    }
    default: throw new Error('Unknown analytical result')
  }
  if (receipt.output?.sha256) {
    const published = members.find(m=>m.output.path===receipt.output.path)
    assert.equal(published?.output.sha256,receipt.output.sha256)
    assert.equal(published.output.sizeBytes,receipt.output.sizeBytes)
  }
  const result = members.find(m=>m.output.path===primary)
  assert(result)
  return {...result,members:members.filter(m=>m!==result)}
}
