/** Live launch flags, deployment settings and workspace staging. */
import { constants, existsSync, lstatSync, realpathSync } from 'node:fs'
import { copyFile, lstat, mkdir, open, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { compilePacks, compose } from '../../packages/gis/bundle-manifest/packs.mjs'
import profiles from '../../packages/gis/bundle-manifest/profiles.json' with {type:'json'}
import { policySettings } from '../../packages/gis/launcher-core/lib/types/policy-store.js'
import { reservation, resolveModelRate } from '../../packages/gis/launcher-core/lib/types/pricing.js'
import { safePath } from '../../packages/gis/metadata-index/lib/types/source.js'

const developerPack = 'gis-pack-geoai-dev'
/** The CLI profile used by both the launcher supervisor and Web automation. */
export const liveProfile = 'gis-core'
const developerPartners = new Set(['gis-pack-terrain-hydro','gis-pack-remote-sensing','gis-pack-qgis'])
/** Accepted live Session IDs. */
export const identifier = /^[a-zA-Z0-9_-]{1,128}$/u
const rasterClassification = 'gis-raster-classification'
const spatialDb = 'gis-spatial-db'
const spatialCatalogName = 'spatial-db-catalog.json'

/** @param args - Runner flags. Use --pack with a name or archive basename and --pack-config with a JSON object.
 * @returns Per-launch choices, the explicit memory grant and the private deployment object.
 */
export function liveOptions(args = []) {
  const {values} = parseArgs({args,options:{
    'include-dev':{type:'boolean'}, 'authorize-geoai-dev':{type:'boolean'},
    'enable-tools':{type:'boolean'}, 'authorize-memory':{type:'boolean'}, 'stage-data':{type:'string'}, 'stage-layout':{type:'string'},
    pack:{type:'string',multiple:true}, 'pack-config':{type:'string'},
    'session-2':{type:'boolean'}, 'spatial-db-catalog':{type:'string'},
    'vision-model':{type:'string',multiple:true},
  }})
  const visionModels = values['vision-model'] ?? []
  if (visionModels.length && !isDeepStrictEqual(visionModels,['deepseek-flash'])) throw new Error('VISION_POLICY')
  const includeDev = values['include-dev'] === true
  const authorizeGeoaiDev = values['authorize-geoai-dev'] === true
  if (includeDev !== authorizeGeoaiDev) throw new Error('Pair --include-dev with --authorize-geoai-dev')
  const stageData = values['stage-data']
  if (stageData !== undefined && !stageData.trim()) throw new Error('STAGE_SOURCE')
  const stageLayout = values['stage-layout'] ?? 'data'
  if (!['data','assets'].includes(stageLayout) || (stageLayout === 'assets' && !stageData)) throw new Error('STAGE_PATH')
  const explicitPack = values.pack !== undefined
  const packs = (values.pack ?? []).map(value=>{
    const name = value.replace(/\.dspack$/u,'')
    const id = name.startsWith('gis-pack-') ? name : 'gis-pack-'+name
    if (!/^gis-pack-[a-z0-9-]{1,80}$/u.test(id) ||
        !existsSync(new URL('../../packages/gis/bundle-manifest/packs/'+id+'.pack.json',import.meta.url))) {
      throw new Error('PACK_SET_INVALID')
    }
    return id
  })
  const regular = packs.filter(id=>id !== developerPack)
  if (new Set(packs).size !== packs.length || regular.length > 1 ||
      (includeDev ? regular.some(id=>!developerPartners.has(id)) : packs.includes(developerPack))) {
    throw new Error('PACK_SET_INVALID')
  }
  if (includeDev && !packs.includes(developerPack)) packs.push(developerPack)
  if (!packs.length) packs.push('gis-pack-workbench-all')
  let packConfig
  if (values['pack-config'] !== undefined) {
    // Accept a deployment object from the host operator, with no caller-selected file path.
    try { packConfig = JSON.parse(values['pack-config']) }
    catch { throw new Error('UNSAFE_PACK_CONFIG') }
    if (!packConfig || typeof packConfig !== 'object' || Array.isArray(packConfig)) throw new Error('UNSAFE_PACK_CONFIG')
  }
  const enableTools = values['enable-tools'] === true
  const session2 = values['session-2'] === true
  const spatialCatalog = values['spatial-db-catalog']
  if (spatialCatalog !== undefined && (!enableTools || !spatialCatalog.trim() ||
      !packs.some(id=>id === 'gis-pack-vector-data' || id === 'gis-pack-workbench-all'))) throw new Error('SPATIAL_DB_CATALOG')
  return {includeDev,authorizeGeoaiDev,authorizeMemory:values['authorize-memory'] === true,
    enableTools,session2,visionModels,spatialCatalog,stageData,stageLayout,explicitPack,packs,packConfig}
}

/** @param selectedPacks - Actual launch patch choices, empty for the unpatched core profile.
 * @param authorizeGeoaiDev - Separate launch grant.
 * @returns The single CLI profile, requested packs and expanded physical mounts including foundation.
 */
export function launchMetadata(selectedPacks,authorizeGeoaiDev = false) {
  const {enabledPacks,revision} = compose(compilePacks(profiles.deferredRemote),selectedPacks,authorizeGeoaiDev)
  return {cliProfile:liveProfile,selectedPacks:[...selectedPacks],mountedPacks:enabledPacks,packRevision:revision}
}

/** @param env - Verified runner settings with an optional Host map review envelope.
 * @param model - Exact priced route. @param options - Explicit image and memory grants.
 * @returns Launcher policy fields and the canonical Web Host environment. No image grant by default.
 */
export function visionPolicy(env,model,options) {
  const {visionModels} = options
  const source = env.GIS_MAP_SEMANTIC_QA
  if (!visionModels.length && source === undefined) return {policy:{},env:{}}
  if (!verifiedMode(env) || !options.authorizeMemory || model !== 'deepseek-flash' ||
      !isDeepStrictEqual(visionModels,[model])) throw new Error('VISION_POLICY')
  const rate = resolveModelRate(model)
  const reservationNanoUsd = reservation(rate)
  try {
    const envelope = source === undefined ? undefined : JSON.parse(source)
    const {semanticQa} = policySettings({rates:{[model]:rate},visionModels,semanticQa:envelope?.policy})
    if (source === undefined) return {policy:{visionModels},env:{}}
    const canonical = {policy:semanticQa,reservationNanoUsd}
    if (!semanticQa || !options.enableTools || semanticQa.maxCostNanoUsd < reservationNanoUsd ||
        !isDeepStrictEqual(envelope,canonical)) throw new Error('VISION_POLICY')
    return {policy:{visionModels,semanticQa},env:{GIS_MAP_SEMANTIC_QA:JSON.stringify(canonical)}}
  } catch (_invalidPolicy) {
    // A parser diagnostic can contain operator input.
    throw new Error('VISION_POLICY')
  }
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** @param root - Canonical private Web launch root. @param options - Parsed live deployment options.
 * @returns Complete tool rows for the pack compiler, which replaces configured thematic rows wholesale.
 */
export function webPackConfig(root,{packConfig,spatialCatalog}) {
  if (packConfig === undefined && spatialCatalog === undefined) return
  const config = {...packConfig}
  const workspace = join(root,'work')
  if (Object.hasOwn(config,rasterClassification)) {
    if (!isObject(config[rasterClassification])) throw new Error('UNSAFE_PACK_CONFIG')
    config[rasterClassification] = {python:'/usr/bin/python3',trustedRoots:[workspace],maxFileBytes:2**24,
      maxCells:262144,maxRegions:10000,maxTempBytes:2**26,memoryBytes:2**31,timeoutMs:30000,
      ...config[rasterClassification]}
  }
  if (spatialCatalog !== undefined) {
    if (Object.hasOwn(config,spatialDb) && !isObject(config[spatialDb])) throw new Error('UNSAFE_PACK_CONFIG')
    config[spatialDb] = {python:'/usr/bin/python3',runtimeRoot:workspace,timeoutMs:30000,...config[spatialDb],
      workspaceRoot:workspace,catalog:join(root,spatialCatalogName)}
  }
  return config
}

/** @param path - Operator-supplied spatial DB catalog with empty Session allowlists.
 * @returns Parsed template. Data paths and layer metadata are retained for the spatial DB plugin to validate.
 */
export async function readSpatialCatalog(path) {
  const canonical = resolve(path)
  if (await realpath(canonical) !== canonical) throw new Error('SPATIAL_DB_CATALOG')
  const handle = await open(canonical,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.nlink !== 1 || (process.getuid && info.uid !== process.getuid()) ||
        (info.mode & 0o077) !== 0 || info.size > 1048576) throw new Error('SPATIAL_DB_CATALOG')
    const catalog = JSON.parse(await handle.readFile('utf8'))
    if (catalog?.version !== 1 || !isObject(catalog.datasets) || !Object.keys(catalog.datasets).length ||
        Object.entries(catalog.datasets).some(([id,dataset])=>!/^[a-z][a-z0-9_-]{0,63}$/u.test(id) ||
          !isObject(dataset) || !Array.isArray(dataset.sessionIds) || dataset.sessionIds.length !== 0)) {
      throw new Error('SPATIAL_DB_CATALOG')
    }
    return catalog
  } finally { await handle.close() }
}

/** @param root - Private Web launch root. @param catalog - Validated catalog template.
 * @param sessionId - Live Session ID read from the Web conversation before submitting Turn 1.
 * @returns The Session and dataset IDs authorized by the private runtime copy.
 */
export async function bindSpatialCatalog(root,catalog,sessionId) {
  if (typeof sessionId !== 'string' || !identifier.test(sessionId)) throw new Error('SPATIAL_DB_SESSION')
  const datasets = Object.fromEntries(Object.entries(catalog.datasets).map(([id,dataset])=>[id,{...dataset,sessionIds:[sessionId]}]))
  const text = JSON.stringify({...catalog,datasets})+'\n'
  if (Buffer.byteLength(text) > 1048576) throw new Error('SPATIAL_DB_CATALOG')
  await writeFile(join(root,spatialCatalogName),text,{mode:0o600,flag:'wx'})
  return {sessionId,datasets:Object.keys(datasets)}
}

/** @param root - Canonical private instance root. @param config - Host deployment object.
 * @returns The exclusively created deployment file for the signed pack compiler.
 */
export async function writePackConfig(root,config) {
  if (config === undefined) return
  const info = await lstat(root)
  if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid()) ||
      (info.mode & 0o077) !== 0 || await realpath(root) !== root) throw new Error('UNSAFE_PACK_CONFIG')
  const file = join(root,'pack-config.json')
  await writeFile(file,JSON.stringify(config)+'\n',{mode:0o600,flag:'wx'})
  return file
}

/** @returns The broker path error shared by the runner and proxy. */
export function invalidBrokerPath() {
  return Object.assign(new Error('Set GIS_RESOURCE_BROKER_DB to an absolute path in a private batch directory outside the launch root'),
    {code:'E2E_BROKER_PATH'})
}

/**
 * @param env - Trusted runner or proxy environment.
 * @param root - Launch root for GIS Hosts, which require a broker outside their evidence and workspace.
 * @returns Validated deployment settings for the proxy and its GIS Hosts.
 */
export function deploymentEnv(env,root) {
  const {GIS_QGIS_PROCESSING_SHA256:digest,GIS_SCIENTIFIC_MEMORY_TIER_GIB:tier,GIS_RESOURCE_BROKER_DB:broker} = env
  if (digest !== undefined && (typeof digest !== 'string' || !/^[0-9a-f]{64}$/u.test(digest))) {
    throw new Error('INVALID_QGIS_DIGEST')
  }
  if (tier !== undefined && tier !== '6') throw new Error('INVALID_SCIENTIFIC_MEMORY_TIER')
  if (broker !== undefined || root !== undefined) {
    if (typeof broker !== 'string' || !isAbsolute(broker) || resolve(broker) !== broker ||
        broker === join(homedir(),'.local','state','dsh-gis','resource-broker.sqlite') ||
        (root !== undefined && (broker === root || broker.startsWith(root + sep)))) throw invalidBrokerPath()
    const dir = dirname(broker)
    const info = lstatSync(dir,{throwIfNoEntry:false})
    if (!info?.isDirectory() || (process.getuid && info.uid !== process.getuid()) ||
        (info.mode & 0o077) !== 0 || realpathSync(dir) !== dir) throw invalidBrokerPath()
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      const file = lstatSync(broker + suffix,{throwIfNoEntry:false})
      if (file && (!file.isFile() || file.nlink !== 1 || (process.getuid && file.uid !== process.getuid()))) throw invalidBrokerPath()
    }
  }
  return {...(digest && {GIS_QGIS_PROCESSING_SHA256:digest}),...(tier && {GIS_SCIENTIFIC_MEMORY_TIER_GIB:tier}),
    ...(broker && {GIS_RESOURCE_BROKER_DB:broker})}
}

/**
 * Copy public cache files before startup. Linux directory descriptors pin both sides of each copy.
 * @param source - Operator cache directory, which may itself be hidden.
 * @param workspace - Existing private instance workspace.
 * @param excluded - External credential file that must remain outside the cache.
 * @param layout - Workspace destination, either data or assets.
 * @returns New data or assets directory. A failed copy removes only the directory it created.
 */
export async function stageData(source, workspace, excluded, layout = 'data') {
  if (!['data','assets'].includes(layout)) throw new Error('STAGE_PATH')
  if ([source,workspace].some(path=>!path.trim() || path.split(/[\\/]/u).includes('..'))) throw new Error('STAGE_PATH')
  const src = resolve(source), ws = resolve(workspace)
  if (ws.split(sep).some(part=>part.startsWith('.')) || await realpath(ws) !== ws || await realpath(src) !== src ||
      src === sep || src === ws || ws.startsWith(src+sep) || src.startsWith(ws+sep) || excluded?.startsWith(src+sep)) {
    throw new Error('STAGE_PATH')
  }
  const {O_DIRECTORY,O_NOFOLLOW,O_NONBLOCK,COPYFILE_EXCL} = constants
  const metadata = new Set(['.zarray','.zgroup','.zattrs','.zmetadata','zarr.json'])
  const pinned = handle=>'/proc/self/fd/'+handle.fd
  async function directory(path, action) {
    const dir = await open(path,O_DIRECTORY | O_NOFOLLOW)
    try { return await action(pinned(dir)) }
    finally { await dir.close() }
  }
  async function copy(from,to,prefix,inZarr = false) {
    for (const entry of await readdir(from,{withFileTypes:true})) {
      const path = prefix+'/'+entry.name
      // The equal-length replacement keeps safePath's ancestor and total-length checks.
      if (inZarr && entry.isFile() && metadata.has(entry.name)) safePath(prefix+'/'+entry.name.replace(/^\./u,'_'))
      else safePath(path)
      const input = join(from,entry.name), output = join(to,entry.name)
      if (entry.isDirectory()) {
        await mkdir(output,{mode:0o700})
        await directory(input,child=>directory(output,target=>copy(child,target,path,inZarr || entry.name.endsWith('.zarr'))))
      } else {
        if (!entry.isFile()) throw new Error('STAGE_SOURCE')
        const handle = await open(input,O_NOFOLLOW | O_NONBLOCK)
        try {
          const stat = await handle.stat()
          if (!stat.isFile() || stat.nlink !== 1) throw new Error('STAGE_SOURCE')
          await copyFile(pinned(handle),output,COPYFILE_EXCL)
        } finally { await handle.close() }
      }
    }
  }
  await directory(src,from=>directory(ws,async parent=>{
    if (await realpath(from) !== src || await realpath(parent) !== ws) throw new Error('STAGE_PATH')
    const dest = join(parent,layout)
    await mkdir(dest,{mode:0o700})
    try { await directory(dest,to=>copy(from,to,layout)) }
    catch (error) {
      await rm(dest,{recursive:true,force:true})
      throw error
    }
  }))
  return join(ws,layout)
}

/** @param env - Runner or proxy environment. @returns Whether verified live pricing and releases are required. */
export function verifiedMode(env) {
  if (env.GIS_E2E_V14 === undefined) return false
  if (env.GIS_E2E_V14 !== '1') throw new Error('GIS_E2E_V14')
  return true
}

/** @returns The public error for unavailable live credentials or provider. */
export function unverified() {
  return Object.assign(new Error('UNVERIFIED: check external model credentials and provider availability'), {code:'UNVERIFIED'})
}

/** @param mode - Requested live mode. @param options - Parsed per-launch choices.
 * @param verified - Whether this launch uses the verified USD tariff and release.
 */
export function requireMemoryGrant(mode,options,verified = false) {
  if ((verified || mode === 'web' || options.includeDev || options.visionModels.length) && !options.authorizeMemory) {
    throw Object.assign(new Error('Pass --authorize-memory for the live launch'),{code:'MEMORY_GRANT_REQUIRED'})
  }
  if (options.session2 && !options.enableTools) throw new Error('WEB_TURNS_REQUIRE_TOOLS')
  if (mode !== 'web' && (options.session2 || options.spatialCatalog !== undefined)) throw new Error('WEB_OPTIONS_REQUIRED')
}
