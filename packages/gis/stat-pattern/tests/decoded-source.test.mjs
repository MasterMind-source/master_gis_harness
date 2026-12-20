import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../src/index.ts'

test('a registered decoded polygon layer uses the sci staging worker and retains original evidence', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pattern-decoded-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const workspaceRoot = join(root, 'workspace')
  const backendRoot = join(root, 'deps')
  await mkdir(workspaceRoot)
  await mkdir(backendRoot)
  const path = 'areas.parquet'
  const filename = join(workspaceRoot, path)
  execFileSync('/usr/bin/python3', ['-B', '-c', `
from osgeo import gdal, ogr, osr
import sys
gdal.UseExceptions()
ds = gdal.GetDriverByName('Parquet').Create(sys.argv[1], 0, 0, 0, gdal.GDT_Unknown)
crs = osr.SpatialReference()
crs.ImportFromEPSG(32610)
layer = ds.CreateLayer('areas', crs, ogr.wkbPolygon)
layer.CreateField(ogr.FieldDefn('key', ogr.OFTString))
for i in range(4):
    f = ogr.Feature(layer.GetLayerDefn())
    f.SetField('key', str(i))
    f.SetGeometry(ogr.CreateGeometryFromWkt(f'POLYGON (({i} 0,{i+1} 0,{i+1} 1,{i} 1,{i} 0))'))
    layer.CreateFeature(f)
ds.Close()
`, filename])
  const file = { path, sha256: createHash('sha256').update(await readFile(filename)).digest('hex') }
  const session = { id: 'session', header: { cwd: workspaceRoot } }
  const tools = new Map()
  const disposers = []
  t.after(() => Promise.allSettled(disposers.map(dispose => dispose())))
  const ctx = {
    effect: callback => disposers.push(...callback()),
    tools: { register: tool => { tools.set(tool.name, tool); return () => tools.delete(tool.name) } },
    sessions: { get: () => session },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot }) },
    logger: { warn: () => {} },
  }
  const config = { workspaceRoot, backendRoot, python: '/usr/bin/python3', memoryTierGiB: 2, stagingBytes: 64 * 2 ** 20,
    datasets: [{ id: 'test', path, layer: 'areas', idField: 'key', valueFields: [] }],
    maxSourceBytes: 1024 * 1024, maxFeatures: 16, maxVertices: 256, maxDirectedEdges: 64,
    maxPermutations: 999, defaultPermutations: 999, maxEdgeTraversals: 1_000_000,
    maxOutputBytes: 65536, timeoutMs: 30000 }
  await apply(ctx, config)
  const tool = tools.get('spatial.weights.inspect')
  assert.match(tool.description, /gis_extension_run_operator with capability_tag stat\.pattern/)
  const value = { artifact_kind: 'geoparquet' }
  const request = { input_ref: { value, format: 'geoparquet', files: [file] }, layer: 'areas', id_field: 'key', method: 'queen' }
  const exec = { agent: { id: session.id, session }, callId: 'decoded', signal: AbortSignal.timeout(35000) }
  const response = await tool.execute(request, exec)
  assert.deepEqual(response.decodedSources, [{ ...file, ...value, format: 'geoparquet', metadata: value }])
  assert.equal(response.weights.directed_edges, 6)
  await assert.rejects(tool.execute({ ...request, input_ref: { ...file, artifact_kind: 'parquet' } }, exec),
    { code: 'INVALID_ARTIFACT_KIND' })
  await assert.rejects(tool.execute({ ...request, input_ref: { ...file, ...value, sha256: '0'.repeat(64) } }, exec),
    { code: 'INPUT_CHANGED' })
})
