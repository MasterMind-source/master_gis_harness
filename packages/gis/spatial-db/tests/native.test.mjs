import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import '../../sandbox-runner/tests/isolated-broker.mjs'
import { mkdtemp, readFile, rm, writeFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir, userInfo } from 'node:os'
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
  const fiber = ctx.plugin(Plugin, { python, bubblewrap: '/usr/bin/bwrap', catalog: join(root, 'catalog.json'), workspaceRoot: root, runtimeRoot: root, timeoutMs: 30000 }); await fiber
  assert.equal(ctx.tools.schemas().filter(x => x.name === 'gis_spatial_db.query').length, 1)
  const agent = { id: 'session-1', session: { id: 'session-1', header: { cwd: root } } }; const signal = new AbortController().signal
  const result = await ctx.tools.execute({ agent, signal, calls: [{ type: 'tool-call', id: 'native-1', name: 'gis_spatial_db.query', arguments: JSON.stringify({ datasetRef:'approved', layerRef:'records', columns:['name','score'], filters:[], limit:10, output:'rows.json' }) }] })
  assert.equal(result.results[0].result.isError, false, JSON.stringify(result))
  assert.deepEqual(result.results[0].result.value.rows, [{ name:'a', score:null }, { name:'b', score:'2' }])
  const artifact = await readFile(join(root, 'rows.json'), 'utf8')
  assert.equal(artifact.includes('sourceHash'), true)
  assert.equal((await stat(join(root, 'rows.json'))).mode & 0o777, 0o600)
  assert.equal(createHash('sha256').update(artifact).digest('hex'),result.results[0].result.value.artifact.sha256)
  assert.equal(Buffer.byteLength(artifact),result.results[0].result.value.artifact.sizeBytes)
  const invalid = JSON.parse(JSON.stringify(result.results[0].result.value)); invalid.extra = true
  await assert.rejects(() => import('../lib/types/result.js').then(m => m.validateResult(invalid, {})), /OUTPUT_QC_FAILED/)
  const overwrite = await ctx.tools.execute({ agent, signal, calls: [{ type: 'tool-call', id: 'native-2', name: 'gis_spatial_db.query', arguments: JSON.stringify({ datasetRef:'approved', layerRef:'records', columns:['name'], filters:[], limit:10, output:'rows.json' }) }] })
  assert.equal(overwrite.results[0].result.isError, true)
  assert.match(overwrite.results[0].result.error.message, /OUTPUT_EXISTS/)
  const outside = await mkdtemp(join(tmpdir(), 'gis-spatial-db-denied-'))
  try {
   const denied = { id: 'session-1', session: { id: 'session-1', header: { cwd: outside } } }
   const refused = await ctx.tools.execute({ agent: denied, signal, calls: [{ type:'tool-call', id:'outside', name:'gis_spatial_db.query', arguments: JSON.stringify({ datasetRef:'approved',layerRef:'records',columns:['name'],filters:[],limit:1,output:'outside.json' }) }] })
   assert.equal(refused.results[0].result.isError, true); assert.equal(await readFile(join(root,'rows.json'),'utf8'),artifact)
  } finally { await rm(outside,{recursive:true,force:true}) }
  const cancelled = new AbortController(); cancelled.abort()
  await ctx.tools.execute({ agent, signal:cancelled.signal, calls:[{type:'tool-call',id:'cancelled',name:'gis_spatial_db.query',arguments:JSON.stringify({datasetRef:'approved',layerRef:'records',columns:['name'],filters:[],limit:1,output:'cancelled.json'})}] }).catch(error => { assert.match(String(error), /abort|cancel/i) })
  await assert.rejects(stat(join(root,'cancelled.json')), {code:'ENOENT'})
  await fiber.dispose(); assert.equal(ctx.tools.schemas().filter(x => x.name === 'gis_spatial_db.query').length, 0)
  const next = ctx.plugin(Plugin, { python, bubblewrap:'/usr/bin/bwrap', catalog: join(root,'catalog.json'), workspaceRoot:root, runtimeRoot:root, timeoutMs:30000 }); await next
  assert.equal(ctx.tools.schemas().filter(x => x.name === 'gis_spatial_db.query').length, 1); await next.dispose()
 } finally { await ctx.fiber.dispose(); await rm(root, { recursive: true, force: true }) }
})

test('Linux namespace hides host files and denies network; live GDAL worker cancellation joins', async () => {
 const root = await mkdtemp(join(tmpdir(),'gis-spatial-db-isolation-'))
 const ctx = new Context()
 try {
  await ctx.plugin(LocalSubprocessRuntime)
  const hostHome = userInfo().homedir
  assert.equal((await stat(hostHome)).isDirectory(), true)
  const probe = join(root,'probe.py')
  await writeFile(probe, `import json,os,socket,sys,resource,time
_, as_hard = resource.getrlimit(resource.RLIMIT_AS)
as_limit = 768 * 1024**2
if as_hard != resource.RLIM_INFINITY:
    as_limit = min(as_limit, as_hard)
resource.setrlimit(resource.RLIMIT_AS, (as_limit, as_limit))
resource.setrlimit(resource.RLIMIT_NPROC,(0,0))
from osgeo import ogr
assert not os.path.exists(${JSON.stringify(process.cwd())})
assert not os.path.exists(${JSON.stringify(hostHome)})
assert not os.path.exists('/etc/passwd')
try:
 open('/input/forbidden','w'); raise AssertionError('writable input')
except OSError: pass
try:
 socket.create_connection(('1.1.1.1',443),timeout=0.2); raise AssertionError('network escaped')
except OSError: pass
try:
 os.fork(); raise AssertionError('fork escaped')
except OSError: pass
print('ready',flush=True)
g=ogr.Geometry(ogr.wkbPoint); g.AddPoint_2D(1,1)
while True:
 x=g.Buffer(0.5); x.Area()
`)
  const { QueryRunner } = await import('../lib/types/runner.js')
  const unavailable = new QueryRunner(ctx,{python,bubblewrap:'/usr/bin/false',catalog:join(root,'catalog.json'),workspaceRoot:root,runtimeRoot:root,timeoutMs:10000},fileURLToPath(new URL('../lib/backend.py',import.meta.url)))
  await assert.rejects(unavailable.preflight(), /BACKEND_UNAVAILABLE/)
  const { sandboxArgv } = await import('../lib/types/sandbox.js')
  for (const stop of ['abort','dispose']) {
  const abort = new AbortController()
  const h=ctx.subprocess.spawn({ argv:sandboxArgv({python,bubblewrap:'/usr/bin/bwrap'},probe,root,root),cwd:'/',signal:abort.signal,graceMs:100,stdio:{stdin:{data:''},stdout:'pipe',stderr:{maxBytes:4096}} })
  await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(new Error('readiness missing')),10000);h.stdout.once('data',data=>{clearTimeout(timer); assert.match(data.toString(),/ready/);resolve()});h.done.then(()=>{clearTimeout(timer);reject(new Error('worker exited before readiness'))},reject)})
  if (stop === 'abort') abort.abort(); else await ctx.fiber.dispose()
  const outcome=await h.done
  assert.equal(await h.waitForExit(),true); assert.notEqual(outcome.exitCode,0)
  }
 } finally { await ctx.fiber.dispose(); await rm(root,{recursive:true,force:true}) }
})
