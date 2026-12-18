/** Temporary native GIS deployment for W4. The table runner also accepts other trusted deployments. */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import Typert from '@deepseek-ai/dsh-typert-registry'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { LocalFileSystem } from '@deepseek-ai/dsh-fs-local'
import { WorkspaceFiles } from '@deepseek-ai/dsh-api-workspace-files'
import { withSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { nativeHost } from '../gis-data-contracts/native-host.mjs'

export async function smokeHost(lane, after, root = join(lane, 'workspace')) {
  await mkdir(root, { recursive:true })
  await mkdir(join(root, 'runs'))
  const gis = resolve(import.meta.dirname, '../../packages/gis')
  const files = ['style.json','points.csv','wkt.csv','sites.xlsx','later.geojson','observations.json','network.json',
    'before.tif','after.tif','mask.tif','pair.json','dem.tif','cost.tif','runtime.json']
  await withSandbox({ root, worker: join(import.meta.dirname, 'fixtures.py'), inputs: [],
    resources: [join(gis, 'io-convert/src/runtime.py')], inputBytes: 1024, outputBytes: 2**23, stdoutBytes: 4096,
    destination: { path: 'assets', directory: true, files } }, AbortSignal.timeout(30000),
  async job => { await job.run({}); await job.readback() })
  async function approved(name) {
    const path = 'assets/' + name
    return { path, sha256: createHash('sha256').update(await readFile(join(root, path))).digest('hex') }
  }
  const ctx = await nativeHost({after}, root)
  await ctx.plugin(Persistence, { root: join(lane, 'sessions'), compression: 'none' })
  await ctx.plugin(LocalFileSystem, {cwd: root})
  await ctx.plugin(Typert)
  await ctx.plugin(WorkspaceFiles)
  const python = '/usr/bin/python3'
  const limits = {python, maxFileBytes: 2**24, maxOutputBytes: 2**24, maxCells: 262144, timeoutMs: 60000}
  const raster = {...limits, trustedRoots: [root], memoryBytes: 2**31}
  const config = {
    'io-convert': {...limits, workspaceRoot: root, maxBatchBytes: 2**25, maxFeatures: 1000, runtimeManifest: join(root, 'assets/runtime.json')},
    'map-production': {...raster, maxZones: 100, qgisPrefix: '/usr', qgisVersion: '3.44.12-Solothurn'},
    'raster-algebra': {...raster, maxTempBytes: 2**26},
    'hydro-watershed': {...raster, gdalVersion: '3.11.5', pyshedsVersion: '0.5'},
    'rs-change': {workspaceRoot: root, pairs: [{before: await approved('before.tif'), after: await approved('after.tif'),
      mask: await approved('mask.tif'), declaration: await approved('pair.json')}]},
    'stat-regression': {workspaceRoot: root, runtimeRoot: resolve(process.env.GIS_REGRESSION_RUNTIME ?? '/opt/venvs/stat-regression'), timeoutMs: 15000},
    'survey-adjustment': {workspaceRoot: root, backendPath: resolve(process.env.GIS_GAMA_BINARY ?? '/usr/bin/gama-local'),
      backendSha256: '1e1a8cf304216a24b56feaf8302a024a8ddf6f4d53c2ff2cf2b2f29c5de7a3a9',
      inputs: [{...await approved('network.json'), source:'W4', sourceVersion:'1', license:'CC0', verticalDatum:'local', heightType:'LOCAL'}]},
    'delivery-export': {workspaceRoot: root, python, maxSourceBytes: 2**24, timeoutMs: 30000},
    'data-preview': {workspaceRoot: root, python},
  }
  ctx.baseUrl = pathToFileURL(lane + '/').href
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const entries = []
  for (const [id, options] of Object.entries(config)) {
    const plugin = await import(join(gis, id, 'src/index.ts'))
    ctx.loader.builtins[id] = plugin.default ?? plugin
    entries.push({id, name: 'cordis:' + id, required: true, config: options})
  }
  const profile = join(lane, 'cordis.yml')
  await writeFile(profile, JSON.stringify(entries))
  await ctx.loader.create({ name:'cordis:include', config:{path:pathToFileURL(profile).href} })
  await ctx.loader.await()
  await Promise.all([...ctx.loader.entries()].map(entry => entry.fiber?.await()))
  return {ctx, root, variables:{observationHash:(await approved('observations.json')).sha256}}
}
