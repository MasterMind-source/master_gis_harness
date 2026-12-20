/** Pinned G3 and G4 windows. Each deployment owns a private copy of its approved inputs. */
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {createReadStream} from 'node:fs'
import {copyFile, mkdir} from 'node:fs/promises'
import {dirname,join,resolve,basename} from 'node:path'
import thematic from './g4-inputs.json' with {type:'json'}
import inventory from './g3-inputs.json' with {type:'json'}
import {gisCapability} from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'

export async function remoteSensingHost(root,rows) {
  assert.equal(rows.length,1)
  const [{id,tools,group}]=rows
  const plugin=gisCapability(tools[0].name).id.slice(4)
  const app=group==='G4'
  const {directory,config,wavelength}=(app ? thematic : inventory)[id]
  const runs=resolve(app ? process.env.GIS_G4_INPUTS : process.env.GIS_G3_INPUTS)
  async function stage(node) {
    if (!node || typeof node!=='object') return
    if (node.path) {
      let source=join(runs,directory,'inputs',node.path)
      if (id==='geohazard' || id==='wildfire') {
        source=join(runs,directory,'inputs/originals',basename(node.path))
      } else if (id==='products' || id==='radiometry') {
        source=join(runs,inventory['time-series'].directory,'inputs/originals',basename(node.path))
      } else if (id==='lidar' && node.path.endsWith('.h5') || id==='thermal' && node.path.startsWith('assets/site/')) {
        source=join(runs,directory,'inputs/originals',basename(node.path))
      } else if (id==='sar' && node.path.endsWith('.tif')) {
        const band=node.path.endsWith('power.tif') ? 'VV' : 'mask'
        source=join(runs,directory,'inputs/originals','OPERA_L2_RTC-S1_T001-000288-IW3_20240110T181405Z_20240410T013737Z_S1A_30_v1.0_'+band+'.tif')
      }
      const target=join(root,node.path)
      await mkdir(dirname(target),{recursive:true})
      await copyFile(source,target)
      const hash=createHash('sha256')
      for await (const bytes of createReadStream(target)) hash.update(bytes)
      assert.equal(hash.digest('hex'),node.sha256)
    }
    for (const child of Object.values(node)) await stage(child)
  }
  await stage(config)
  await stage(wavelength)
  return {config:{[plugin]:{workspaceRoot:root,...config}}}
}

/** Verify the complete publication and return the primary file for the numerical checks. */
export async function readRemoteSensing(record,receipt,file) {
  const {workbench,verifiedFacts,deliveryCard,receiptVersion,...native}=receipt
  const {args,name}=record
  const ref=native.receiptRef ?? native.receipt_ref
  const product=name==='rs.inspect_landsat_product'
  const spectrum=name==='spectral.match_angle'
  const dir=args.output ?? args.outputDir ?? 'runs/'+args.output_name
  assert.equal(ref,product ? dir+'.json' : spectrum ? dir : dir+'/receipt.json')
  const doc=await file(ref,native.receiptSha256 ?? native.receipt_sha256)
  assert.equal(doc.session_id ?? doc.sessionId,record.sessionId)
  assert.equal(doc.call_id ?? doc.callId,record.callId)
  assert.equal(doc.tool,name)
  assert.equal(doc.plugin,record.plugin)
  assert.equal(doc.execution.state,'completed')
  assert(!Object.values(doc.qc).includes('FAIL'))
  if (product) {
    assert.equal(doc.qc.metadata_consistency,'PASS')
    assert.equal(doc.output.ref,ref)
    assert.equal(doc.input.sha256,native.input_sha256)
    assert.equal(doc.metadata.product_id,native.product_id)
    for (const [key,value] of Object.entries(native.grid)) assert.equal(doc.metadata.grid[key],value)
    return ref
  }
  const app=record.plugin.startsWith('gis-rs-app-')
  if (app) {
    assert.deepEqual(doc.parameters,args)
    assert.equal(doc.qc.structural ?? doc.qc.engineering,'PASS')
    const inputs=doc.inputs ?? [doc.input]
    const {config,wavelength}=thematic[record.plugin.slice('gis-rs-app-'.length)]
    const expected=new Map()
    function collect(node) {
      if (!node || typeof node!=='object') return
      if (node.path) expected.set(node.path,node.sha256)
      for (const child of Object.values(node)) collect(child)
    }
    collect([config,wavelength])
    assert.equal(inputs.length,expected.size)
    for (const input of inputs) {
      assert.equal(input.sha256,expected.get(input.ref))
      assert(expected.delete(input.ref))
    }
    if (native.summaryRef) assert.equal(native.summaryRef,dir+'/summary.json')
  }
  if (!app || !native.summaryRef) for (const [key,value] of Object.entries(native)) {
    if (key!=='schema_id' && key!=='receiptSha256') assert.deepEqual(doc[key],value)
  }
  if (spectrum) return ref
  assert.equal(doc.execution.exitCode,0)
  if (!app) assert.equal(doc.qc.structural,'PASS')
  const primary=app ? Object.keys(doc.outputs).find(key=>key!=='summary.json') ?? 'summary.json' : {
    'raster.registration.evaluate':'diagnostic.json',
    'raster.quality_mask':'quality-state.tif',
    'raster.radiometry.decode_surface_reflectance':'reflectance.tif',
    'raster.texture.glcm_contrast':'contrast.tif',
    'raster.reference_mask.prepare':'reference-mask.tif',
    'raster.classification.agreement':'agreement.json',
    'raster.detect_template':'detections.csv',
    'raster.segment_regions':'segments.tif',
    'raster.change_detect':'delta.tif',
    'raster.time_series.summarize':'slope.tif',
    'lidar.gedi.rx_waveform':'waveform.csv',
    'raster.sar.gamma0_to_db':'gamma0-db.tif',
    'raster.thermal.decode_surface_temperature':'temperature.tif',
  }[name]
  const summary=primary==='diagnostic.json' ? primary : 'summary.json'
  assert(doc.outputs[summary] && doc.outputs[primary])
  for (const [key,item] of Object.entries(doc.outputs)) {
    assert.match(item.sha256,/^[a-f0-9]{64}$/)
    assert(Number.isSafeInteger(item.bytes) && item.bytes>0)
    const data=await file(dir+'/'+key,item.sha256,item.bytes)
    if (key!==summary) continue
    if (!workbench && key==='diagnostic.json') {
      // Registration hashes the diagnostic before adding the receipt fields.
      const {success,tool,plugin,pluginVersion,sessionId,callId,output,...diagnostic}=native
      assert.deepEqual(data,diagnostic)
    } else assert.deepEqual(data,workbench ? native : receipt)
  }
  return dir+'/'+primary
}
