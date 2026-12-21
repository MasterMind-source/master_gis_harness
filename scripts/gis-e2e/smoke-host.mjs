/** Temporary native GIS deployment for table-driven validation. The table runner also accepts other trusted deployments. */
import {remoteSensingHost} from './remote-sensing.mjs'
import { photoHost } from './photography.mjs'
import { engineHost } from './engines.mjs'
import { geospatialHost } from './geospatial.mjs'
import { analyticsHost } from './analytics.mjs'
import { copyFile, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import * as Policy from '@deepseek-ai/dsh-gis-workbench-policy'
import { createHash, randomUUID } from 'node:crypto'
import { join, posix, resolve, win32 } from 'node:path'
import { pathToFileURL } from 'node:url'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import Typert from '@deepseek-ai/dsh-typert-registry'
import * as Persistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SandboxedFileSystem from '@deepseek-ai/dsh-fs-sandbox'
import { WorkspaceFiles } from '@deepseek-ai/dsh-api-workspace-files'
import { withSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { nativeHost } from '../gis-data-contracts/native-host.mjs'

// These paths are interpreted by the Linux worker, including in an OCI image on Windows.
const worker = { python: '/usr/bin/python3', projDatabase: '/usr/share/proj/proj.db', qgisPrefix: '/usr', grass: '/usr/bin/grass' }

/** Select the host interpreter command, independently of the sandbox entrypoint. */
export function hostPythonCommand(platform = process.platform, env = process.env) {
  return env.GIS_HOST_PYTHON ?? (platform === 'win32' ? 'python.exe' : worker.python)
}

/** Convert repository paths to ESM URLs, preserving directory and Windows drive semantics. */
export function smokeFileUrl(path, { directory = false, platform = process.platform } = {}) {
  const paths = platform === 'win32' ? win32 : posix
  return pathToFileURL(directory ? paths.join(path, paths.sep) : path, { windows: platform === 'win32' })
}

/** Locate configured host files. On Windows, these two solvers use the OCI image's deployments. */
export function smokeHostPaths(lane, platform = process.platform, env = process.env) {
  if (platform === 'win32') {
    const imageRuntime = win32.join(lane, 'image-runtime')
    return {
      regression: win32.resolve(env.GIS_REGRESSION_RUNTIME ?? win32.join(imageRuntime, 'stat-regression')),
      gama: win32.resolve(env.GIS_GAMA_BINARY ?? win32.join(imageRuntime, 'gama-local')),
    }
  }
  return {
    regression: posix.resolve(env.GIS_REGRESSION_RUNTIME ?? '/opt/venvs/stat-regression'),
    gama: posix.resolve(env.GIS_GAMA_BINARY ?? '/usr/bin/gama-local'),
  }
}

export async function smokeHost(lane, after, root = join(lane, 'workspace'), rows) {
  const windows = process.platform === 'win32'
  const wanted = new Set(rows?.flatMap(row => row.tools.map(t => t.name)))
  if (windows && (!rows || wanted.has('hydro.flood_scenario'))) {
    throw new Error('The flood adapter requires a Linux host to configure the GRASS worker path. Select explicit Windows-compatible smoke rows.')
  }
  const python = resolve(execFileSync(hostPythonCommand(), ['-I', '-B', '-X', 'utf8', '-c', 'import sys; print(sys.executable)'], {
    encoding: 'utf8', windowsHide: true, timeout: 5000,
  }).trim())
  const hostPaths = smokeHostPaths(lane)
  await mkdir(root, { recursive:true })
  if (windows) root = await realpath(root)
  await mkdir(join(root, 'runs'))
  const gis = resolve(import.meta.dirname, '../../packages/gis')
  const files = ['style.json','points.csv','wkt.csv','sites.xlsx','later.geojson','observations.json','network.json',
    'before.tif','after.tif','mask.tif','pair.json','dem.tif','cost.tif','runtime.json','a.gpkg','b.gpkg','cut.gpkg','east.gpkg','line.gpkg','bow.gpkg','fine.tif','level.tif','sample.csv']
  const isolated = rows?.every(row=>row.isolated)
  const remote = isolated && rows.every(row=>['G3','G4'].includes(row.group))
  const photo = isolated && rows.every(row=>row.group==='G7')
  const engines = isolated && rows.every(row=>row.group==='G6')
  const geospatial = isolated && rows.every(row=>row.group==='G5')
  if (!isolated) await withSandbox({ root, worker: join(import.meta.dirname, 'fixtures.py'), inputs: [],
    resources: [join(gis, 'io-convert/src/runtime.py')], inputBytes: 1024, outputBytes: 2**23, stdoutBytes: 4096,
    destination: { path: 'assets', directory: true, files } }, AbortSignal.timeout(30000),
  async job => { await job.run({}); await job.readback() })
  async function approved(name) {
    const path = 'assets/' + name
    return { path, sha256: createHash('sha256').update(await readFile(join(root, path))).digest('hex') }
  }
  const ctx = await nativeHost({after}, root)
  await ctx.plugin(Persistence, { root: join(lane, 'sessions'), compression: 'none' })
  await ctx.plugin(SandboxedFileSystem, {cwd: root})
  await ctx.plugin(Typert)
  await ctx.plugin(WorkspaceFiles)
  const limits = {python, maxFileBytes: 2**24, maxOutputBytes: 2**24, maxCells: 262144, timeoutMs: 60000}
  const raster = {...limits, trustedRoots: [root], memoryBytes: 2**31}
  await ctx.plugin(Policy,{workspaceRoot:root})
  const terrain = {...raster, gdalVersion:'3.11.5'}
  const vector = {python, workspaceRoot:root, maxFileBytes:2**24, maxOutputBytes:2**24,
    maxFeatures:1000, maxFields:64, timeoutMs:30000}
  const extra = photo ? await photoHost(root,rows) : engines ? await engineHost(root,lane,rows) : remote ? await remoteSensingHost(root,rows) : geospatial ? await geospatialHost(root) : isolated ? await analyticsHost(root,raster,approved) : {}
  const config = {
    coordinate:{python:worker.python,workspaceRoot:root,projDatabase:worker.projDatabase},
    'vector-overlay':{...vector,qgisPrefix:worker.qgisPrefix,qgisVersion:'3.44.12-Solothurn',gdalVersion:'3.11.5',
      geosVersion:'3.14.1',maxComparisons:10000,qcAbsoluteAreaTolerance:0,qcRelativeAreaTolerance:0},
    'vector-geometry':{...vector,maxVertices:100000,maxTotalVertices:200000,maxMemoryBytes:2**31},
    'raster-statistics':{...raster,maxOutputBytes:1048576,maxZones:256,maxComparisons:1000000},
    'raster-grid':{...raster,maxBands:8,maxTempBytes:2**26,warpMemoryBytes:2**24,gridTolerancePixels:1e-9},
    'raster-classification':{...raster,maxRegions:10000,maxTempBytes:2**26,timeoutMs:30000},
    'terrain-surface-model':terrain,
    'terrain-visibility':terrain,
    'hydro-flood':{...terrain,maxCells:65536,maxFileBytes:2**23,maxOutputBytes:2**23,grassBinary:worker.grass,grassVersion:'8.4.1'},
    'data-workspace':{},
    'io-convert': {...limits, workspaceRoot: root, maxBatchBytes: 2**25, maxFeatures: 1000, runtimeManifest: join(root, 'assets/runtime.json')},
    'map-production': {...raster, python: worker.python, maxZones: 100, qgisPrefix: worker.qgisPrefix, qgisVersion: '3.44.12-Solothurn'},
    'raster-algebra': {...raster, maxTempBytes: 2**26},
    'hydro-watershed': {...raster, gdalVersion: '3.11.5', pyshedsVersion: '0.5'},
    'rs-change': isolated ? {} : {workspaceRoot: root, pairs: [{before: await approved('before.tif'), after: await approved('after.tif'),
      mask: await approved('mask.tif'), declaration: await approved('pair.json')}]},
    'stat-regression': {workspaceRoot: root, runtimeRoot: hostPaths.regression, timeoutMs: 15000},
    'survey-adjustment': isolated ? {} : {workspaceRoot: root, backendPath: hostPaths.gama,
      backendSha256: '1e1a8cf304216a24b56feaf8302a024a8ddf6f4d53c2ff2cf2b2f29c5de7a3a9',
      inputs: [{...await approved('network.json'), source:'W4', sourceVersion:'1', license:'CC0', verticalDatum:'local', heightType:'LOCAL'}]},
    'delivery-export': {workspaceRoot: root, python, maxSourceBytes: 2**24, timeoutMs: 30000},
    ...extra.config,
    'data-preview': {workspaceRoot: root, python},
  }
  for (const [tool,id,file] of [['map.assets.import_maki','map-assets','maki-8.2.0.tgz'],
    ['map.statistics.area_legend','map-statistics','2024_Gaz_state_national.zip']]) {
    if (!wanted.has(tool)) continue
    const {source} = JSON.parse(await readFile(join(gis,id,'src/backend-profile.json'),'utf8'))
    if (process.env.GIS_MAP_INPUTS) await copyFile(join(process.env.GIS_MAP_INPUTS,file),join(root,'assets',file))
    config[id] = {workspaceRoot:root,inputs:[{path:'assets/'+file,sha256:source.sha256}]}
  }
  const variables = {...extra.variables,...(photo || engines || geospatial || remote ? {} : {observationHash:(await approved('observations.json')).sha256})}
  const sessionIds = extra.sessionIds ?? new Map()
  if (wanted.has('project.create')) {
    await mkdir(join(root,'survey'))
    const {default:Storage} = await import('@deepseek-ai/dsh-storage')
    await ctx.plugin(Storage)
    await ctx.plugin(await import('@deepseek-ai/dsh-storage-json'),{root:join(lane,'state')})
    await ctx.plugin(await import('@deepseek-ai/dsh-storage-domain'),{backend:'json'})
    const {default:Workspace} = await import('@deepseek-ai/dsh-workspace')
    await ctx.plugin(Workspace)
    const project = await ctx.workspaceRegistry.create(root,'Field survey')
    variables.project = project.id
    const grants = []
    for (const row of rows.filter(r=>r.tools.some(t=>t.name.startsWith('project.')))) {
      const initiator = randomUUID()
      sessionIds.set(row.id,initiator)
      grants.push({initiator,sessions:[initiator],workspaces:[project.id],roots:['site','newSite']})
    }
    config['project-session'] = {roots:{site:root,newSite:join(root,'survey')},grants,maxResultBytes:32768,maxSessionBytes:4194304,
      maxEvents:2000,maxFileBytes:16777216,maxAssociations:32,maxProjects:16,pageSize:2}
  }
  ctx.baseUrl = smokeFileUrl(lane, { directory: true }).href
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  const entries = []
  for (const [id, options] of Object.entries(config)) {
    if (rows && id !== 'data-preview') {
      const {dshGis} = JSON.parse(await readFile(join(gis,id,'package.json'),'utf8'))
      if (!dshGis.capabilities.some(c => wanted.has(c.tool))) continue
    }
    const plugin = await import(smokeFileUrl(join(gis, id, 'src/index.ts')).href)
    ctx.loader.builtins[id] = plugin.default ?? plugin
    entries.push({id, name: 'cordis:' + id, required: true, config: options})
  }
  // Each solver preflight reserves a worker. Load them sequentially on memory-limited hosts.
  const solvers = new Set(['rs-change', 'stat-regression', 'survey-adjustment'])
  const groups = [entries.filter(entry => !solvers.has(entry.id)),
    ...entries.filter(entry => solvers.has(entry.id)).map(entry => [entry])]
  for (const [index, group] of groups.entries()) {
    const profile = join(lane, index === 0 ? 'cordis.yml' : group[0].id + '.yml')
    await writeFile(profile, JSON.stringify(group))
    await ctx.loader.create({ name:'cordis:include', config:{path:smokeFileUrl(profile).href} })
    await ctx.loader.await()
    await Promise.all([...ctx.loader.entries()].map(entry => entry.fiber?.await()))
  }
  return {ctx, root, variables, sessionIds, state:join(lane,'state/workspace.json')}
}
