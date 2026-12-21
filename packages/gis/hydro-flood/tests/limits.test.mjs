/** Source runner admission and real GRASS checks on a projected 30 m DEM. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import profiles from '../../bundle-manifest/profiles.json' with { type:'json' }
import { FloodRunner } from '../src/runner.ts'

const config = {...profiles.rows['gis-hydro-flood'].config, python:'/usr/bin/python3', trustedRoots:[tmpdir()],
  grassBinary:'/usr/bin/grass',gdalVersion:'3.11.5'}
const backend = join(import.meta.dirname,'../src/backend.py')

test('flood profile admits a 3,600 × 3,600 tile and preserves host resource ceilings', ()=>{
  assert.ok(config.maxCells >= 3600**2)
  for (const [name,value] of Object.entries({
    maxCells:4096**2+1, maxOutputBytes:2**27+1, memoryBytes:2**33+1, timeoutMs:180_001,
  })) assert.throws(()=>new FloodRunner({}, {...config,[name]:value},backend), /CONTRACT/)
})

test('30 m DEM tile preserves the mask, area, depth and datum through sandbox readback', async t=>{
  const root = await mkdtemp(join(tmpdir(),'flood-clip-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  execFileSync(config.python,['-IB','-c',`
import sys
sys.path.insert(0,sys.argv[1])
from dem import CRS, gdal, np
with gdal.GetDriverByName('GTiff').Create('clip.tif',3600,3600,1,gdal.GDT_Float32) as tile:
    tile.SetSpatialRef(CRS)
    tile.SetGeoTransform((500000,30,0,4500000,0,-30))
    tile.SetMetadataItem('VERTICAL_DATUM','EGM2008')
    band = tile.GetRasterBand(1)
    band.SetUnitType('m')
    band.SetNoDataValue(-9999)
    band.Fill(12)
    band.WriteArray(np.full((1024,1024),6,dtype=np.float32))
    band.WriteArray(np.array([[-9999]],dtype=np.float32),3599,3599)
`,import.meta.dirname],{cwd:root})
  const runner = new FloodRunner({}, {...config,trustedRoots:[root]},backend)
  t.after(()=>runner.dispose())
  const crs = 'EPSG:32632'
  const args = {dem:'clip.tif',model:'connected_static_water_level',target_water_level:10,
    vertical_reference:{vertical_unit:'m',vertical_datum:'EGM2008',horizontal_crs:crs,source_ref:'fixture'},
    seed:{x:500015,y:4499985,crs,source_ref:'fixture'},neighbourhood:'eight_connected',
    mask_policy:'preserve_dem_valid_mask',output_dir:'result',resource_profile:'deployment_default'}
  const result = await runner.execute({tool:'hydro.flood_scenario',args},root,new AbortController().signal,
    {sessionId:'clip',callId:'flood'})
  assert.equal(result.scenario.verticalDatum,'EGM2008')
  assert.equal(result.qc.readbackPassed,true)
  assert.equal(result.summary.validCellCount,3600**2 - 1)
  assert.equal(result.summary.wettedCellCount,1024**2)
  assert.equal(result.summary.wettedAreaM2,1024**2 * 900)
  assert.equal(result.summary.maxDepth,4)
})
