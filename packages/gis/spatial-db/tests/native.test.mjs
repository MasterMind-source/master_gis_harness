import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { execFileSync } from 'node:child_process'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import Tools from '@deepseek-ai/dsh-tools'
import * as Native from '@deepseek-ai/dsh-tool-executor-native'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import * as Plugin from '../lib/index.js'
const python = process.env.GIS_SPATIAL_DB_PYTHON || '/usr/bin/python3'
const make = (root) => execFileSync(python, ['-I', '-c', `import hashlib,json,sys
from osgeo import ogr,osr
root=sys.argv[1]; path=root+'/data.gpkg'; d=ogr.GetDriverByName('GPKG').CreateDataSource(path); s=osr.SpatialReference(); s.ImportFromEPSG(4326); l=d.CreateLayer('records',srs=s,geom_type=ogr.wkbPoint,options=['SPATIAL_INDEX=NO'])
for n,t in [('name',ogr.OFTString),('score',ogr.OFTInteger64)]: l.CreateField(ogr.FieldDefn(n,t))
for fid,name,score in [(2,'b',2),(1,'a',None)]:
 f=ogr.Feature(l.GetLayerDefn()); f.SetFID(fid); f.SetField('name',name); f.SetFieldNull('score') if score is None else f.SetField('score',score); g=ogr.Geometry(ogr.wkbPoint); g.AddPoint_2D(fid,1); f.SetGeometry(g); l.CreateFeature(f)
d=None; data=open(path,'rb').read(); c={'version':1,'root':root,'datasets':{'approved':{'path':'data.gpkg','sha256':hashlib.sha256(data).hexdigest(),'revision':'rev1','sessionIds':['session-1'],'layers':{'records':{'table':'records','primaryKey':'fid','columns':{'name':'text','score':'int64'}}}}}}; open(root+'/catalog.json','w').write(json.dumps(c))`, root], { encoding: 'utf8' })
test('native Cordis registration, real GDAL query and unload', async () => {
 const root = await mkdtemp(join(tmpdir(), 'gis-spatial-db-native-')); make(root)
 const ctx = new Context()
 try {
  await ctx.plugin(SystemPrompt); await ctx.plugin(Tools); await ctx.plugin(Native); await ctx.plugin(LocalSubprocessRuntime)
  const fiber = ctx.plugin(Plugin, { python, catalog: join(root, 'catalog.json'), workspaceRoot: root, runtimeRoot: root, timeoutMs: 30000 }); await fiber
  assert.equal(ctx.tools.schemas().filter(x => x.name === 'gis_spatial_db.query').length, 1)
  const agent = { id: 'session-1', session: { id: 'session-1', header: { cwd: root } } }; const signal = new AbortController().signal
  const result = await ctx.tools.execute({ agent, signal, calls: [{ type: 'tool-call', id: 'native-1', name: 'gis_spatial_db.query', arguments: JSON.stringify({ datasetRef:'approved', layerRef:'records', columns:['name','score'], filters:[], limit:10, output:'rows.json' }) }] })
  assert.equal(result.results[0].result.isError, false, JSON.stringify(result))
  assert.deepEqual(result.results[0].result.value.rows, [{ name:'a', score:null }, { name:'b', score:'2' }])
  assert.equal((await readFile(join(root, 'rows.json'), 'utf8')).includes('sourceHash'), true)
  await fiber.dispose(); assert.equal(ctx.tools.schemas().filter(x => x.name === 'gis_spatial_db.query').length, 0)
 } finally { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})
