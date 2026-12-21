/** Exercise the deployed budgets through the source engine and both native QC passes. */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import profiles from '../../bundle-manifest/profiles.json' with { type:'json' }
import { GeometryEngine } from '../src/engine.ts'

const config = { ...profiles.rows['gis-vector-geometry'].config, python:'/usr/bin/python3', workspaceRoot:tmpdir() }

test('vector profile keeps hard ceilings for files, features, vertices, memory and time', () => {
  for (const [name,value] of Object.entries({
    maxFeatures:20_001, maxVertices:100_001, maxTotalVertices:2_000_001, maxFileBytes:2**26+1,
    maxOutputBytes:2**26+1, maxMemoryBytes:2**31+1, timeoutMs:300_001,
  })) assert.throws(()=>new GeometryEngine({...config,[name]:value}), /CONFIG/)
})

test('4,096 parcels retain full area and buffered features while receipt details stay bounded', async t=>{
  const root = await mkdtemp(join(tmpdir(),'urban-geometry-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  execFileSync(config.python,['-IB','-c',`
import sys
sys.path.insert(0, sys.argv[1])
from fixture import make
parcels = []
for i in range(4096):
    x, y = 580000 + (i % 64)*30, 4500000 + (i // 64)*30
    parcels.append(f'POLYGON (({x} {y},{x+10} {y},{x+10} {y+20},{x} {y+20},{x} {y}))')
make(sys.argv[2], 'parcels', parcels, epsg=32618)
`,import.meta.dirname,root])
  const exec = {workspaceRoot:root,sessionId:'urban',callId:'measure',signal:new AbortController().signal}
  const source = {input:'parcels.gpkg',layer:'features'}
  const args = {...source,output:'areas.gpkg',measurementMode:'planar_projected',unit:'metre',measures:['area'],includePerFeature:true}
  const engine = new GeometryEngine({...config,workspaceRoot:root})
  t.after(()=>engine.dispose())
  const measured = await engine.process('measure',args,exec)
  assert.equal(measured.report.totals.area_m2,4096*200)
  assert.equal(measured.report.returned,1000)
  assert.equal(measured.report.perFeature.length,1000)
  assert.equal(measured.report.truncated,true)
  assert.equal(measured.report.skipped,0)
  assert.equal(measured.output.count,4096)
  assert.ok(Buffer.byteLength(JSON.stringify(measured)) < 983040)
  const buffered = await engine.process('buffer',{...source,output:'buffer.gpkg',distance_m:2},{...exec,callId:'buffer'})
  assert.equal(buffered.output.count,4096)
  assert.equal(buffered.qc.validGeometry,true)
  assert.ok(buffered.report.areaM2 > measured.report.totals.area_m2)
  for (const limit of [{maxFeatures:4095},{maxTotalVertices:20479}]) {
    const small = new GeometryEngine({...config,workspaceRoot:root,...limit})
    try {
      await assert.rejects(small.process('measure',{...args,output:'refused.gpkg'},exec),/LIMIT/)
    } finally { await small.dispose() }
  }
})
