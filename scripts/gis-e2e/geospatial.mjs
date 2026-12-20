/** Local, pinned G5 deployment. Only the registered sample files enter the Session workspace. */
import inputs from './g5-inputs.json' with {type:'json'}
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {copyFile, mkdir, readFile} from 'node:fs/promises'
import {dirname, join, resolve} from 'node:path'

const hash = bytes => createHash('sha256').update(bytes).digest('hex')

export async function geospatialHost(root) {
  const dir = resolve(process.env.GIS_G5_INPUTS)
  const config = structuredClone(inputs)
  for (const entry of Object.values(config)) entry.workspaceRoot = root
  config['3d-analysis'].runtimeRoot = join(dir,'approved')
  config['gnss-processing'].runtimeRoot = join(dir,'georinex')
  config['survey-adjustment'].backendPath = join(dir,'gama-local')
  config['ext-rtklib'].backendPath = join(dir,'rnx2rtkp')
  async function stage(path, digest) {
    const target = join(root,path)
    await mkdir(dirname(target),{recursive:true})
    await copyFile(join(dir,'workspace',path),target)
    assert.equal(hash(await readFile(target)),digest)
  }
  for (const {datasets=[],surfaces=[],inputs=[]} of Object.values(config)) {
    for (const item of [...datasets,...surfaces,...inputs]) {
      if (item.observation) {
        for (const file of [item.observation,item.navigation]) await stage(file.path,file.sha256)
      } else if (item.mappingPath) {
        await stage(item.mappingPath,item.mappingSha256)
        await stage(join(dirname(item.mappingPath),'observations.json'),item.observationsSha256)
      } else {
        await stage(item.path,item.sha256 ?? item.revision)
        for (const file of item.contents ?? item.resources ?? []) await stage(join(dirname(item.path),file.uri),file.sha256)
      }
    }
  }
  return {config}
}

/** Match each disk receipt to its invocation, then reopen the entire publication. */
export async function readGeospatial(record, receipt, file) {
  const {workbench, verifiedFacts, deliveryCard, receiptVersion, ...native} = receipt
  const {name, args} = record
  const surface = name === 'three_d.convert_surface'
  const dir = surface ? 'assets/'+args.output_dir : name === 'gnss.inspect_observation' ? dirname(native.receiptRef)
    : name === 'gis_ext_pdal.run' ? 'runs/'+args.output : args.output ?? (args.output_dir.startsWith('runs/') ? args.output_dir : 'runs/'+args.output_dir)
  assert.match(dir,/^(?:runs|assets)\/[\w-]+$/)
  const ref = dir+'/receipt.json'
  assert.equal(native.receiptRef ?? native.receipt_ref ?? native.receipt ?? native.artifact_ref+'/receipt.json',ref)
  const doc = await file(ref,native.receiptSha256)
  assert.equal(doc.callId ?? doc.call_id,record.callId)
  assert.equal(doc.sessionId ?? doc.session_id,record.sessionId)
  assert.equal(doc.tool ?? doc.tool_id,name)
  if (doc.plugin) assert.equal(doc.plugin,record.plugin)
  const files = surface ? {'surface.glb':doc} : doc.artifact ? {[doc.artifact.path]:doc.artifact}
    : doc.outputs ?? Object.fromEntries(doc.artifacts.map(a=>[a.name,a]))
  const disk = new Map()
  for (const [path,entry] of Object.entries(files)) {
    const sha = typeof entry === 'string' ? entry : entry.sha256
    assert.match(sha,/^[0-9a-f]{64}$/)
    disk.set(path,await file(dir+'/'+path,sha,entry.bytes ?? entry.sizeBytes))
  }
  if (disk.has('summary.json')) assert.deepEqual(disk.get('summary.json'),workbench ? native : receipt)
  let primary
  switch (name) {
    case 'three_d.analyze':
      primary = 'result.json'
      assert.equal(disk.get(primary).distance_m,native.distance_m)
      break
    case 'three_d.convert':
      primary = 'model.json'
      assert.equal(files[primary].sha256,native.model_revision)
      assert.deepEqual(disk.get(primary).counts,native.counts)
      assert.equal(disk.get(primary).geometry.sha256,files['geometry.bin'].sha256)
      break
    case 'three_d.convert_surface':
      primary = 'surface.glb'
      for (const key of ['vertexCount','triangleCount','originM','sha256','sourceSha256','sourceCrs']) assert.deepEqual(doc[key],native[key])
      break
    case 'three_d.scene.compose': {
      primary = 'scene.json'
      const scene = disk.get(primary)
      assert.equal(scene.layers.length,native.counts.layers)
      assert.equal(scene.layers.filter(layer=>layer.visible).length,native.counts.visibleLayers)
      assert.equal(scene.resources.length,native.counts.resources)
      for (const resource of scene.resources) assert.equal(files[resource.uri].sha256,resource.sha256)
      break
    }
    case 'three_d.twin.project_state':
      primary = 'projection.json'
      assert.deepEqual(disk.get(primary).counts,native.counts)
      break
    case 'three_d.tiles.validate':
      primary = 'report.json'
      for (const [key,value] of Object.entries(disk.get(primary).counts)) assert.equal(native.counts[key],value)
      break
    case 'mesh.clean_triangles':
      primary = 'mesh.obj'
      assert.equal(disk.get(primary).faces,native.statistics.outputFaces)
      assert.equal(disk.get(primary).vertices,native.statistics.outputVertices)
      break
    case 'gis_ext_pdal.run':
      primary = 'statistics.json'
      assert.equal(disk.get(primary).pointCount,native.pointCount)
      assert.deepEqual(disk.get(primary).statistics,native.statistics)
      break
    case 'geodesy.reference.geoid18_height':
      primary = 'summary.json'
      assert.equal(native.ellipsoidHeightM-native.geoidHeightM,native.orthometricHeightM)
      break
    default:
      primary = {'gnss.inspect_observation':'inspection.json','survey.adjust_network':'adjustment.json',
        'survey.setout_points':'setout.json','ext.rtklib.submit':'positions.json'}[name]
      assert.deepEqual(disk.get(primary).statistics,native.statistics)
  }
  assert(disk.has(primary))
  return dir+'/'+primary
}
