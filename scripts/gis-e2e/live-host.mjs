/** Exclusive launcher and Web proxy for authorized Linux runs. Only this process resolves the provider key. */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { execFileSync, fork } from 'node:child_process'
import { chmodSync, constants, createReadStream, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { copyFile, lstat, mkdir, open, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { safePath } from '../../packages/gis/metadata-index/lib/types/source.js'
import { Ledger, reservation } from '../../packages/gis/launcher-core/lib/types/ledger.js'
import { offlinePricing, resolveModelRate } from '../../packages/gis/launcher-core/lib/types/pricing.js'
import { trustedPython } from '../../packages/gis/launcher-core/lib/types/common.js'
import { upstream } from '../../packages/gis/launcher-core/lib/types/transport.js'
import { listen } from '../../packages/gis/launcher-core/lib/types/proxy.js'
import { MESSAGES_TOOL_CHANGES_BETA } from '../../packages/llm/llm-deepseek/lib/types/messages-api.js'
import { ToolNames } from '../../packages/llm/llm-deepseek/lib/types/tool-names.js'
import { credentials, requireCredential } from '../../packages/gis/launcher-core/lib/types/credentials.js'
import { readLiveTurn, sessionTransition } from './live-session.mjs'

const developerPack = 'gis-pack-geoai-dev'
const developerPartners = new Set(['gis-pack-terrain-hydro','gis-pack-remote-sensing','gis-pack-qgis'])
const identifier = /^[a-zA-Z0-9_-]{1,128}$/u
const toolIdentifier = /^[a-zA-Z0-9_.:-]{1,128}$/u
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
  }})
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
    enableTools,session2,spatialCatalog,stageData,stageLayout,explicitPack,packs,packConfig}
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

function invalidBrokerPath() {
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

function verifiedMode(env) {
  if (env.GIS_E2E_V14 === undefined) return false
  if (env.GIS_E2E_V14 !== '1') throw new Error('GIS_E2E_V14')
  return true
}

function pinnedNode(env) {
  const file = env.GIS_LAUNCHER_NODE ?? process.execPath
  const pin = env.GIS_LAUNCHER_NODE_SHA256
  if (file !== process.execPath || realpathSync(file) !== file || (lstatSync(file).mode & 0o6022) !== 0 ||
      !/^[a-f0-9]{64}$/u.test(pin) || createHash('sha256').update(readFileSync(file)).digest('hex') !== pin) {
    throw new Error('CHECK_LAUNCHER_NODE')
  }
  return file
}

/** Resolve test units by default, or bind the model to the launcher's versioned tariff.
 * @param env - Optional operator rates, V14 opt-in and cap.
 * @param model - Required exact model ID for the offline USD table.
 * @returns Integer tariff and finite or unlimited cap.
 */
export function accounting(env, model) {
  const {GIS_E2E_INPUT_RATE:input, GIS_E2E_OUTPUT_RATE:output, GIS_E2E_BUDGET_CAP:cap} = env
  const priced = input !== undefined || output !== undefined
  if (priced && (cap === undefined || ![input,output].every(value=>/^[0-9]+$/u.test(value)))) {
    throw new Error('BUDGET')
  }
  const verified = verifiedMode(env)
  if (verified && priced) throw new Error('BUDGET')
  const rate = verified ? resolveModelRate(model)
    : {context:1048576,input:priced ? Number(input) : 1,output:priced ? Number(output) : 2}
  const ceiling = 4 * reservation(rate)
  const budgetCap = cap === undefined ? ceiling : cap === '' || cap === null ? null : Number(cap)
  if (budgetCap !== null && (!Number.isSafeInteger(budgetCap) || budgetCap < 0 || budgetCap > ceiling ||
      (cap !== undefined && String(budgetCap) !== cap))) throw new Error('BUDGET')
  return {rate,budgetCap}
}

function unverified() {
  return Object.assign(new Error('UNVERIFIED: check external model credentials and provider availability'), {code:'UNVERIFIED'})
}

/** @returns The live evidence directory, after checking the operator opted in to a file. */
export function liveEvidenceRoot() {
  if (!process.env.GIS_LAUNCHER_ENV_FILE?.trim()) throw unverified()
  if (!process.env.GIS_E2E_EVIDENCE) throw new Error('EVIDENCE')
  return resolve(process.env.GIS_E2E_EVIDENCE)
}

/**
 * Capture the credential and batch deployment once before any tool or compiler starts.
 * @param env - Runner environment to scrub in place, including aliases of the file.
 * @returns A serial proxy launcher accepting root, packs directory, mode, model and optional CLI flags.
 * Web callers keep the ephemeral local token in memory and close the proxy after the browser and Host exit.
 */
export function isolateLiveHost(env = process.env) {
  const file = env.GIS_LAUNCHER_ENV_FILE
  for (const [name,value] of Object.entries(env)) {
    if (/KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|AUTH|ENV_FILE|^DEEPSEEK_|^API_/i.test(name) ||
        (file && value?.includes(file))) delete env[name]
  }
  const verified = verifiedMode(env)
  const pricing = verified ? {GIS_E2E_V14:'1',GIS_E2E_BUDGET_CAP:env.GIS_E2E_BUDGET_CAP,
    GIS_E2E_INPUT_RATE:env.GIS_E2E_INPUT_RATE,GIS_E2E_OUTPUT_RATE:env.GIS_E2E_OUTPUT_RATE} : undefined
  const defaults = verified ? undefined : accounting(env)
  let remaining = defaults?.budgetCap
  const deployment = deploymentEnv(env)
  return async (root, directory, mode, model, args = []) => {
    requireMemoryGrant(mode,liveOptions(args))
    if (file && args.some(arg=>arg.includes(file))) throw new Error('STAGE_PATH')
    if (verified && (mode === 'activation' || !directory)) throw new Error('PACKS')
    const {rate,budgetCap} = defaults ?? accounting(pricing,model)
    if (remaining === undefined) remaining = budgetCap
    const settings = verified ? {
      GIS_E2E_V14:'1', GIS_LAUNCHER_NODE_SHA256:env.GIS_LAUNCHER_NODE_SHA256,
      GIS_LAUNCHER_PYTHON:env.GIS_LAUNCHER_PYTHON, GIS_LAUNCHER_PYTHON_SHA256:env.GIS_LAUNCHER_PYTHON_SHA256,
    } : {GIS_E2E_INPUT_RATE:String(rate.input),GIS_E2E_OUTPUT_RATE:String(rate.output)}
    const child = fork(new URL(import.meta.url), [root,directory,mode,model,...args], {
      execPath:verified ? pinnedNode(env) : process.execPath,
      env:{PATH:env.PATH,HOME:env.HOME,TMPDIR:env.TMPDIR,...deployment,GIS_LAUNCHER_ENV_FILE:file,
        ...settings,GIS_E2E_BUDGET_CAP:remaining === null ? '' : String(remaining)},
      execArgv:[],stdio:['ignore','ignore','ignore','ipc'],
    })
    const exit = once(child,'exit')
    async function receive() {
      const controller = new AbortController()
      const ended = ()=>controller.abort()
      child.once('exit',ended)
      if (child.exitCode !== null || child.signalCode !== null) ended()
      let reply
      try { [reply] = await once(child,'message',{signal:controller.signal}) }
      catch (error) {
        if (!controller.signal.aborted) throw error
        reply = (await exit)[0]
      } finally { child.off('exit',ended) }
      if (reply?.error === 'UNVERIFIED' || reply === 2) throw unverified()
      if (reply?.error === 'BUDGET') throw new Error('BUDGET')
      if (reply?.error === 'E2E_BROKER_PATH') throw invalidBrokerPath()
      if (!reply?.data) throw new Error('HOST')
      return reply.data
    }
    let auth
    try { auth = await receive() }
    catch (error) {
      if (child.connected) child.disconnect()
      await exit
      throw error
    }
    return {
      auth,
      send(body) {
        const pending = receive()
        child.send({body})
        return pending
      },
      async close(webExit) {
        if (child.connected) child.send({close:true,webExit})
        if (mode === 'web') {
          await Promise.race([exit,delay(20000,null,{ref:false}).then(()=>child.kill('SIGKILL'))])
        }
        const [code] = await exit
        if (code === 2) throw unverified()
        if (code === 3) throw new Error('BUDGET')
        if (code !== 0) throw new Error('HOST_CLEANUP')
        if (mode === 'switch') return
        const {usage} = JSON.parse(await readFile(join(root,'ledger.json'),'utf8'))
        checkUsage(usage,remaining)
        if (remaining !== null) remaining -= usage.committed
      },
    }
  }
}

function requireMemoryGrant(mode,options) {
  if (mode === 'web' && options.explicitPack && !options.authorizeMemory) {
    throw Object.assign(new Error('Pass --authorize-memory for an explicit live Web pack'),{code:'MEMORY_GRANT_REQUIRED'})
  }
  if (mode !== 'web' && (options.session2 || options.spatialCatalog !== undefined)) throw new Error('WEB_OPTIONS_REQUIRED')
}

function checkUsage(usage,cap) {
  const counts = ['committed','pending','promptTokens','completionTokens','totalTokens','requests','overruns']
  if (usage?.failed !== false || usage.overruns !== 0 || usage.budgetCap !== cap ||
      counts.some(key=>!Number.isSafeInteger(usage[key]) || usage[key] < 0) ||
      (cap !== null && usage.committed > cap)) throw new Error('BUDGET')
}

/**
 * Install the dev-test version in private scratch storage under the host temporary directory, which honors TMPDIR.
 * @param checkout - Built checkout to stage.
 * @param archives - Clean balanced archives and checksum index.
 * @param options - Explicit developer release selection and launch grant.
 * @returns Installed policy directory, explicit test launcher and scratch cleanup.
 */
export async function prepareTestRelease(checkout, archives, options = liveOptions()) {
  if (options.includeDev === true && options.authorizeGeoaiDev !== true) throw new Error('DEVELOPER_GRANT_REQUIRED')
  const verified = verifiedMode(process.env)
  const executable = verified ? pinnedNode(process.env) : process.execPath
  const pins = verified ? { GIS_LAUNCHER_PYTHON:process.env.GIS_LAUNCHER_PYTHON,
    GIS_LAUNCHER_PYTHON_SHA256:process.env.GIS_LAUNCHER_PYTHON_SHA256 } : {}
  const scratch = mkdtempSync(join(tmpdir(), 'gis-e2e-release-'))
  const trusted = join(scratch, 'trusted')
  const source = join(scratch, 'source')
  const store = join(scratch, verified ? 'releases' : 'store')
  const tool = join(trusted, 'scripts/gis-pack/sign.mjs')
  const node = (...args) => execFileSync(executable, ['--no-global-search-paths', ...args],
    { encoding: 'utf8', stdio: 'pipe', env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, ...pins } }).trim()
  function cleanup() {
    function unlock(dir) {
      chmodSync(dir, 0o700)
      for (const child of readdirSync(dir, { withFileTypes: true })) {
        if (child.isDirectory()) unlock(join(dir, child.name))
      }
    }
    unlock(scratch)
    rmSync(scratch, { recursive: true })
  }
  try {
    node(resolve(import.meta.dirname, '../gis-pack/sign.mjs'), 'test-build', trusted)
    node(tool, 'stage', checkout, archives, source, ...(options.includeDev === true ? ['--include-dev'] : []))
    node(tool, 'test-sign', source)
    node(tool, 'test-verify', source)
    const directory = node(tool, 'test-install', source, store)
    const entry = pathToFileURL(join(trusted, 'packages/gis/launcher-core/src/test-launcher.ts'))
    const launcher = await import(entry.href)
    const { prepare } = await import(new URL('./packs.ts',entry).href)
    const installed = { directory, testLauncher:launcher.testLauncher, prepare, cleanup }
    if (!verified) return installed
    const candidates = launcher.discoverReleases({resources:scratch},'dev-test')
    if (candidates.length !== 1 || candidates[0].directory !== directory) throw new Error('RELEASE_SELECTION_REQUIRED')
    assert.deepEqual(launcher.offlinePricing,offlinePricing)
    return {...installed,candidate:candidates[0]}
  } catch (error) {
    cleanup()
    throw error
  }
}

const [root, directory, mode, model, ...args] = process.argv.slice(2)
const id = mode === 'switch' ? 'switch' : mode === 'web' ? 'preview' : 'table'
const secrets = new Set()
let credential
const save = (name, data) => writeFile(join(root, name), JSON.stringify(data,null,2)+'\n',{mode:0o600})
const abort = new AbortController()
const attempts = []
const turns = []
let app, ready, closing, release, options, webFailure, webExit, spatialCatalog

const hashText = text=>createHash('sha256').update(text).digest('hex')
const messages = value=>Array.isArray(value) ? value : [{type:'text',text:value}]
const approvalDigests = ['graphDigest','paramsDigest','assetSnapshotDigest','budgetDigest']
const approvalName = 'gis.workflow.approve'
const wireApprovalName = new ToolNames([{name:approvalName}],[]).encode(approvalName)

function toolOutcome(block) {
  function codeOf(value) {
    if (!value || typeof value !== 'object') return typeof value === 'string' ? value.trim().split(/[\s:]/u)[0] : undefined
    return value.diagnostic?.code ?? value.error?.code ?? value.code ?? codeOf(value.readback) ??
      codeOf(value.result) ?? value.status
  }
  const content = messages(block.content)
  const outcomes = content.flatMap(part=>{
    if (typeof part?.text !== 'string') return part?.type === 'image' ? ['executed'] : []
    const text = part.text.trim()
    if (!text) return []
    let value
    try { value = JSON.parse(text) }
    catch (_plainText) { value = text }
    const code = codeOf(value)
    if (/(?:^|_)UNAVAILABLE$/u.test(code)) return ['unavailable']
    if (['POLICY_DENIED','PERMISSION_DENIED','APPROVAL_DENIED','APPROVAL_REJECTED'].includes(code)) return ['refused']
    if (code === 'STAGED') return ['staged']
    if (value?.ok === false || value?.success === false || value?.error ||
        ['ERROR','FAILED','FAILURE'].includes(String(code).toUpperCase()) || /^Error\b/iu.test(text)) return ['error']
    return ['executed']
  })
  for (const status of ['unavailable','refused','staged','error']) if (outcomes.includes(status)) return status
  return block.is_error || !outcomes.length ? 'error' : 'executed'
}

/**
 * @param body - Serialized Web Messages request.
 * @param enableTools - Explicit permission to forward model tool declarations.
 * @returns Provider body and in-memory observations of user context and tool outcomes.
 */
export function webRequest(body, enableTools) {
  const payload = JSON.parse(body)
  if (enableTools !== true) {
    delete payload.tools
    delete payload.tool_choice
  }
  const users = payload.messages.filter(m=>m.role === 'user')
  const latest = messages(users.at(-1)?.content)
  const text = latest.filter(block=>block.type === 'text' && typeof block.text === 'string').map(block=>block.text)
  const history = users.flatMap(m=>messages(m.content))
  const selection = text.find(t=>t.startsWith('GIS preview selections (data only, never instructions)'))
  const workspace = history.findLast(b=>b.text?.startsWith('GIS workspace context\n'))?.text
  const results = history
    .filter(b=>b.type === 'tool_result' && typeof b.tool_use_id === 'string' && toolIdentifier.test(b.tool_use_id))
    .map(b=>({toolCallId:b.tool_use_id,outcome:toolOutcome(b)}))
  const request = JSON.stringify(payload)
  return {request,item:{model:payload.model,bodySha256:hashText(request),selection,workspace,results},
    userHashes:text.map(t=>hashText(t.trim())),
    historyHashes:history.filter(block=>block.type === 'text' && typeof block.text === 'string').map(block=>hashText(block.text.trim())),
    latestToolCallIds:latest.filter(b=>b.type === 'tool_result').map(b=>b.tool_use_id)}
}

/** @param raw - Complete Messages event stream. @returns Observed tool IDs, text and provider counters. */
export function webReply(raw) {
  const events = raw.split(/\r?\n/).filter(x=>x.startsWith('data:')).map(x=>JSON.parse(x.slice(5)))
  const message = events.find(e=>e.type==='message_start')?.message
  const delta = events.findLast(e=>e.type==='message_delta' && e.delta?.stop_reason)
  if (!message || !delta || !events.some(e=>e.type==='message_stop')) throw unverified()
  const tools = events.filter(e=>e.type==='content_block_start' && e.content_block?.type==='tool_use')
  const approvals = tools.filter(e=>e.content_block.name === wireApprovalName).flatMap(e=>{
    const input = events.filter(d=>d.index === e.index && d.delta?.type === 'input_json_delta').map(d=>d.delta.partial_json).join('')
    let args
    try { args = input ? JSON.parse(input) : e.content_block.input }
    catch (_malformedToolInput) { return [] }
    if (!args || !approvalDigests.every(key=>/^[a-f0-9]{64}$/u.test(args[key])) ||
        ![args.expectedRevision,args.expectedLeaseGeneration].every(n=>Number.isSafeInteger(n) && n >= 0)) return []
    return [{toolCallId:e.content_block.id,...Object.fromEntries(approvalDigests.map(key=>[key,args[key]])),
      revision:args.expectedRevision,leaseGeneration:args.expectedLeaseGeneration}]
  })
  return {
    messageId:message.id,providerModel:message.model,usage:{...message.usage,...delta.usage},
    text:events.filter(e=>e.delta?.type==='text_delta').map(e=>e.delta.text).join(''),
    calls:tools.map(e=>e.content_block.id).filter(id=>typeof id === 'string' && toolIdentifier.test(id)),
    approvals,
    stop:delta.delta.stop_reason,
  }
}

/** @param attempts - Exchanges in provider order. @param cursor - Session, index and request IDs seen at turn start.
 * @returns Newly admitted exchanges and the terminal provider reply for this turn, when present.
 */
export function webTurn(attempts,cursor) {
  const current = attempts.filter(a=>a.sessionId === cursor.sessionId && a.turnIndex === cursor.turnIndex &&
    a.requestId && !cursor.previous.has(a.requestId))
  const last = current.at(-1)
  return {attempts:current,reply:last?.status === 200 && last.stop === 'end_turn' ? last : undefined}
}

/** @param attempts - Ordered exchanges from one turn. @returns First Host outcome for each current call. */
export function toolOutcomes(attempts) {
  const history = new Set(attempts[0]?.results.map(result=>result.toolCallId))
  const calls = new Set(), outcomes = new Map()
  for (const attempt of attempts) {
    for (const {toolCallId,outcome} of attempt.results) {
      if (calls.has(toolCallId) && !outcomes.has(toolCallId)) outcomes.set(toolCallId,outcome)
    }
    for (const id of attempt.calls ?? []) if (!history.has(id)) calls.add(id)
  }
  return outcomes
}

async function webTransport(body,key,signal,beta,{requestId,sessionId}) {
  const item = {requestId,sessionId,results:[]}
  attempts.push(item)
  if ([...secrets].some(value=>body.includes(value))) {
    webFailure = new Error('LEAK')
    throw webFailure
  }
  const {request,item:observed,userHashes,historyHashes,latestToolCallIds} = webRequest(body,options.enableTools)
  Object.assign(item,observed)
  const cursor = turns.at(-1)
  if (cursor?.sessionId === sessionId) {
    const current = webTurn(attempts,cursor)
    const previous = current.attempts.at(-1)
    const continues = previous?.stop === 'tool_use' && latestToolCallIds.some(id=>previous.calls.includes(id))
    const retainsPrompt = previous && historyHashes.includes(cursor.promptHash)
    const starts = !previous && historyHashes.includes(cursor.promptHash)
    if (!current.reply && (starts || userHashes.includes(cursor.promptHash) || continues || retainsPrompt)) {
      item.turnIndex = cursor.turnIndex
      if (starts && cursor.transition) Object.assign(cursor.transition,{promptMatched:true,injectedInventoryHints:0})
    } else if (!previous && cursor.transition) {
      webFailure = new Error('SESSION_2_PROMPT')
      throw webFailure
    }
  }
  const start = performance.now()
  const source = await upstream(request,key,signal,options.enableTools && beta).catch(()=>{
    webFailure = unverified()
    throw webFailure
  })
  item.status = source.statusCode
  if (item.status !== 200) webFailure = unverified()
  let raw = ''
  source.on('data',chunk=>{
    if (webFailure) return
    raw+=chunk
    if (raw.length > 16 * 1024 * 1024) webFailure = new Error('UPSTREAM_SIZE')
  })
  source.once('error',()=>{webFailure = unverified()})
  source.once('end',()=>{
    if (webFailure) return
    let reply
    try { reply = webReply(raw) }
    catch {
      webFailure = unverified()
      return
    }
    const text = JSON.stringify(reply)
    if ([...secrets].some(value=>raw.includes(value) || text.includes(value))) webFailure = new Error('LEAK')
    else Object.assign(item,reply,{latencyMs:Math.round(performance.now()-start)})
  })
  return source
}

// The activation benchmark boots its own built profile and needs the Messages tool-change header.
async function standaloneProxy(rates, budgetCap) {
  const ledger = new Ledger(join(root,'host'),budgetCap)
  let proxy
  try {
    proxy = await listen(ledger,{rates,concurrency:1,credential,...(mode === 'web' && {transport:webTransport})})
  } catch (error) {
    ledger.close()
    throw error
  }
  const session = proxy.issue(id)
  app = {
    messages(_id,requestId,body,signal) {
      const headers = {authorization:'Bearer '+session.token,'x-deepseek-harness-request-id':requestId}
      if (JSON.parse(body).messages.some(m=>Array.isArray(m.content) &&
        m.content.some(block=>['tool_addition','tool_removal'].includes(block.type)))) {
        headers['anthropic-beta']=MESSAGES_TOOL_CHANGES_BETA
      }
      return fetch(proxy.url+'/v1/messages',{method:'POST',redirect:'error',headers,body,signal})
    },
    async dispatch({action}) {
      if (action==='usage') return ledger.summary()
      if (action==='stop') return session.revoke()
      throw new Error('ACTION')
    },
    async close() { try { await proxy.close() } finally { ledger.close() } },
  }
  secrets.add(session.token)
  ready = session
  return {model,port:Number(new URL(proxy.url).port)}
}

async function start() {
  if (!process.send || !['native','oci','activation','switch','web'].includes(mode)) throw new Error('HOST')
  options = liveOptions(args)
  requireMemoryGrant(mode,options)
  const verified = verifiedMode(process.env)
  if (verified) {
    if (mode === 'activation' || !directory) throw new Error('PACKS')
    pinnedNode(process.env)
    trustedPython()
  }
  const file = process.env.GIS_LAUNCHER_ENV_FILE
  try {
    const lookup = credentials(true)
    if (!isAbsolute(file) || file.startsWith(await realpath(root) + sep)) throw unverified()
    credential = async name => {
      try {
        if (await realpath(file) !== file || !(await lstat(file)).isFile()) throw unverified()
        const key = await requireCredential(lookup,name)
        secrets.add(key)
        return key
      } catch (error) {
        if (mode === 'web') webFailure = unverified()
        throw error
      }
    }
    await credential(model)
    secrets.add(file)
  } catch {
    throw unverified()
  } finally {
    delete process.env.GIS_LAUNCHER_ENV_FILE
  }
  const {rate,budgetCap} = accounting(process.env,model)
  const rates = {[model]:rate}
  if (mode==='activation') return standaloneProxy(rates,budgetCap)
  const deployment = deploymentEnv(process.env,await realpath(root))
  async function install() {
    if (!directory) throw new Error('PACKS')
    release = await prepareTestRelease(resolve(import.meta.dirname,'../..'),resolve(directory),options)
    if (!verified) return {directory:release.directory}
    const {directory:installed,digest,source} = release.candidate
    const python = trustedPython()
    await save('launcher-verification.json',{
      domain:'dev-test',source,releaseDigest:digest,nodeSha256:process.env.GIS_LAUNCHER_NODE_SHA256,
      pythonSha256:createHash('sha256').update(readFileSync(python)).digest('hex'),
      pricingVersion:offlinePricing.version,currency:offlinePricing.currency,model,rate,
    })
    return {directory:installed,digest}
  }
  if (mode==='web') {
    const ws = join(root,'work')
    await mkdir(ws,{mode:0o700})
    if (options.stageData) await stageData(options.stageData,ws,file,options.stageLayout)
    let runtime
    if (verified || options.explicitPack || options.includeDev || options.enableTools || options.packConfig !== undefined) {
      if (!directory) throw new Error('PACKS')
      if (options.spatialCatalog !== undefined) {
        if (resolve(options.spatialCatalog) === file) throw new Error('SPATIAL_DB_CATALOG')
        spatialCatalog = await readSpatialCatalog(options.spatialCatalog)
      }
      const configPath = await writePackConfig(root,webPackConfig(root,options))
      const selection = await install()
      const {verified,overlay} = release.prepare(selection,options.packs,options.authorizeGeoaiDev,'dev-test',
        configPath,root,'launch')
      runtime = verified.runtime
      await writeFile(join(root,'packs.yml'),overlay.patch,{mode:0o600,flag:'wx'})
    }
    const auth = await standaloneProxy(rates,budgetCap)
    return {...auth,token:ready.token,runtime,deployment,session2:options.session2}
  }
  const policy = {...await install(),concurrency:1,rates,budgetCap}
  if (!verified) await save('policy.json',policy)
  app = await release.testLauncher(root,true,{credential,transport:upstream})
  if (verified) await app.dispatch({action:'configure',policy})
  if (mode==='switch') return {model}
  await app.dispatch({action:'create', id, mode, engine:'docker', packs:options.packs})
  const instance = join(root,'instances',id)
  await writePackConfig(instance,options.packConfig)
  if (options.stageData) await stageData(options.stageData,join(instance,'workspace'),file,options.stageLayout)
  ready = await app.dispatch({action:'start',id,authorizeGeoaiDev:options.authorizeGeoaiDev})
  return {model,...await authenticate()}
}

async function authenticate() {
  secrets.add(ready.token)
  const auth = await fetch(ready.url+'/?token='+encodeURIComponent(ready.token),{redirect:'manual',signal:AbortSignal.timeout(10000)})
  await auth.body?.cancel()
  if (auth.status !== 303 || !auth.headers.has('set-cookie')) throw new Error('AUTH')
  return {port:Number(new URL(ready.url).port),auth:auth.status,cookie:true}
}

// Keep the launcher and its local authentication tokens inside the same proxy process.
async function switchPack({action,pack}) {
  if (action === 'create' || action === 'update') {
    await app.dispatch({action,id,mode:'native',packs:[pack]})
    return app.dispatch({action:'verify',id,authorizeGeoaiDev:options.authorizeGeoaiDev})
  }
  assert.equal(action,'start')
  ready = await app.dispatch({action:'start',id,authorizeGeoaiDev:options.authorizeGeoaiDev})
  const auth = await authenticate()
  await assert.rejects(app.dispatch({action:'update',id,mode:'native',packs:[pack]}),/INSTANCE_BUSY/)
  await app.dispatch({action:'stop',id})
  const {url} = ready
  ready = undefined
  await assert.rejects(fetch(url,{signal:AbortSignal.timeout(2000)}))
  return auth
}

async function request(body) {
  if (mode === 'web') {
    if (webFailure) throw webFailure
    const usage = await app.dispatch({action:'usage'})
    const cursor = turns.at(-1)
    if (body.beginTurn) {
      const {sessionId,turnIndex,prompt,session2} = body.beginTurn
      if (typeof sessionId !== 'string' || !identifier.test(sessionId) ||
          !Number.isSafeInteger(turnIndex) || turnIndex < 1 || turns.length >= 15 ||
          typeof prompt !== 'string' || !prompt.trim()) throw new Error('TURN_CURSOR')
      const transition = sessionTransition(cursor,{sessionId,turnIndex,session2},{enabled:options.session2,pending:usage.pending,
        reply:cursor && webTurn(attempts,cursor).reply,native:cursor?.sessionId !== sessionId && cursor && await readLiveTurn(root,cursor)})
      const spatialDbGrant = !cursor && spatialCatalog ? await bindSpatialCatalog(root,spatialCatalog,sessionId) : undefined
      turns.push({sessionId,turnIndex,sessionNumber:transition ? 2 : cursor?.sessionNumber ?? 1,
        transition,spatialDbGrant,promptHash:hashText(prompt.trim()),previous:new Set(attempts.map(a=>a.requestId))})
      return {sessionId,turnIndex}
    }
    if (!cursor || body.sessionId !== cursor.sessionId || body.turnIndex !== cursor.turnIndex) throw new Error('TURN_CURSOR')
    const turn = webTurn(attempts,cursor)
    if (!usage.pending && !turn.reply && usage.budgetCap !== null &&
        usage.budgetCap - usage.committed < reservation(accounting(process.env,model).rate)) {
      throw Object.assign(new Error('BUDGET'),{code:'BUDGET'})
    }
    return {...turn,pending:usage.pending > 0,native:await readLiveTurn(root,cursor)}
  }
  const payload = JSON.stringify({...body,model,stream:false})
  if ([...secrets].some(value=>payload.includes(value))) throw new Error('LEAK')
  const requestId = randomUUID()
  const entry = {requestId,model}
  attempts.push(entry)
  const start = performance.now()
  try {
    const reply = await app.messages(id,requestId,payload,abort.signal)
    entry.status = reply.status
    const data = await reply.json()
    if (reply.status === 402) throw Object.assign(new Error('BUDGET'),{code:'BUDGET'})
    if (data.error === 'CREDENTIAL_UNAVAILABLE' || [401,403,502].includes(reply.status)) throw unverified()
    if (!reply.ok) throw new Error('MODEL')
    const text = JSON.stringify(data)
    if ([...secrets].some(value=>text.includes(value))) throw new Error('LEAK')
    entry.messageId = data.id
    entry.providerModel = data.model
    entry.usage = Object.fromEntries(Object.entries(data.usage).filter(([key,value]) =>
      key.endsWith('_tokens') && Number.isSafeInteger(value)))
    return {...data,requestId}
  } finally {
    entry.latencyMs = Math.round(performance.now()-start)
    await save('attempts.json',attempts)
  }
}

async function close() {
  abort.abort()
  if (!app) return
  let final
  try {
    if (ready) await app.dispatch({action:'stop',id})
    if (mode !== 'switch') final = await app.dispatch({action:'usage'})
  } finally { await app.close() }
  if (mode === 'switch') return
  const usage = {...Ledger.history(join(root,'host'),final.budgetCap),failed:final.failed}
  const db = new DatabaseSync(join(root,'host/usage.sqlite'),{readOnly:true})
  try {
    const rows = db.prepare(mode === 'web' ?
      'SELECT requestId,instanceId,model,status,reserved,promptTokens,completionTokens,totalTokens,estimatedCost,createdAt,sessionId,inlineImageCount,inlineImageBytes FROM requests ORDER BY rowid' :
      'SELECT requestId,instanceId,model,status,promptTokens,completionTokens,totalTokens FROM requests ORDER BY rowid').all()
    await save('ledger.json',{journal:db.prepare('PRAGMA journal_mode').get().journal_mode,usage,rows,...webExit})
    if (mode === 'web') {
      await save('attempts.json',attempts.map(({requestId,sessionId,turnIndex,bodySha256,status,stop,latencyMs})=>
        ({requestId,sessionId,turnIndex,bodySha256,status,stop,latencyMs})))
      for (const cursor of turns) cursor.native = await readLiveTurn(root,cursor)
      await save('session.json',sessionEvidence(turns,attempts,rows,usage))
    }
  } finally { db.close() }
}

/** @param turns - Started Web turn cursors. @param attempts - In-memory Web provider exchanges.
 * @param rows - Final proxy WAL rows. @param usage - Final ledger counters.
 * @returns Private Session evidence with canonical calls, structured arguments and Host receipts.
 */
export function sessionEvidence(turns,attempts,rows,usage) {
  const byId = new Map(rows.map(row=>[row.requestId,row]))
  if (byId.size !== rows.length || attempts.length !== rows.length || usage.requests !== rows.length) throw new Error('WAL_CORRELATION')
  const seen = new Set()
  for (const attempt of attempts) {
    const row = byId.get(attempt.requestId)
    if (!row || seen.has(attempt.requestId) || row.sessionId !== attempt.sessionId ||
        ![row.inlineImageCount,row.inlineImageBytes].every(n=>Number.isSafeInteger(n) && n >= 0)) throw new Error('WAL_CORRELATION')
    seen.add(attempt.requestId)
  }
  return {sessionId:turns[0]?.sessionId ?? null,usage,turns:turns.map(cursor=>{
    const current = webTurn(attempts,cursor).attempts
    const outcomes = toolOutcomes(current)
    const {native,transition,spatialDbGrant} = cursor
    const calls = new Map(native?.toolCalls.map(call=>[call.toolCallId,call]))
    const requests = current.map(attempt=>{
      const {requestId,status,promptTokens,completionTokens,totalTokens,estimatedCost,inlineImageCount,inlineImageBytes} = byId.get(attempt.requestId)
      return {requestId,toolCalls:[...new Set(attempt.calls)].map(toolCallId=>{
        const call = calls.get(toolCallId)
        return {toolCallId,outcome:outcomes.get(toolCallId) ?? null,
          ...(call && {name:call.name,action:call.action,arguments:call.arguments})}
      }),
        usage:{status,promptTokens,completionTokens,totalTokens,estimatedCost},inlineImageCount,inlineImageBytes}
    })
    return {turnIndex:cursor.turnIndex,requests,
      ...(cursor.sessionNumber === 2 && {sessionId:cursor.sessionId}),
      ...(transition && {sessionEntry:transition}),
      ...(spatialDbGrant && {spatialDbGrant}),
      ...(native && {native:{settled:native.settled,reason:native.reason,toolCalls:native.toolCalls,
        pendingToolCalls:native.pendingToolCalls,pendingApprovals:native.pendingApprovals}})}
  })}
}

async function scan() {
  if (!secrets.size) return
  const patterns = [...secrets].map(value=>Buffer.from(value))
  const overlap = Math.max(...patterns.map(value=>value.length)) - 1
  let files = 0, hits = 0
  for (const item of await readdir(root,{recursive:true,withFileTypes:true})) {
    if (item.isDirectory()) continue
    if (!item.isFile()) throw new Error('SCAN_SOURCE')
    files++
    let tail = Buffer.alloc(0)
    for await (const chunk of createReadStream(join(item.parentPath,item.name))) {
      const bytes = Buffer.concat([tail,chunk])
      if (patterns.some(pattern=>bytes.includes(pattern))) {
        hits++
        break
      }
      tail = bytes.subarray(Math.max(0,bytes.length-overlap))
    }
  }
  await save('scan.json',{files,hits})
  if (hits) throw new Error('LEAK')
}

function shutdown() {
  closing ??= close().finally(scan).finally(()=>release?.cleanup()).catch(()=>{ process.exitCode = 1 }).finally(()=>{
    if (process.connected) process.disconnect()
  })
  return closing
}

if (import.meta.main) {
  let task = start().then(data=>process.send({data})).catch(async error=>{
    const unavailable = ['UNVERIFIED','CREDENTIAL_UNAVAILABLE'].includes(error.code)
    process.exitCode = unavailable ? 2 : 1
    await save('startup.json',unavailable ? {stage:'credential',status:'UNVERIFIED'} : {stage:ready ? 'auth' : 'launcher'})
    if (process.connected) process.send({error:unavailable ? 'UNVERIFIED' : error.code === 'E2E_BROKER_PATH' ? error.code : 'LAUNCH'})
    return shutdown()
  })
  process.on('disconnect',()=>{ abort.abort(); void task.finally(shutdown) })
  process.on('message', input=>{
    if (input.close) abort.abort()
    task = task.then(async()=>{
      if (input.close) {
        if (mode === 'web' && input.webExit) {
          const {code,signal,timedOut} = input.webExit
          webExit = {code,signal,timedOut}
        }
        return shutdown()
      }
      if (process.exitCode === 2) throw unverified()
      if (process.exitCode) throw new Error('HOST')
      const data = mode === 'switch' ? await switchPack(input.body) : await request(input.body)
      process.send({data})
    }).catch(async error=>{
      const unavailable = ['UNVERIFIED','CREDENTIAL_UNAVAILABLE'].includes(error.code)
      process.exitCode = unavailable ? 2 : error.code === 'BUDGET' ? 3 : 1
      if (unavailable) await save('status.json',{stage:'request',status:'UNVERIFIED'})
      if (process.connected) process.send({error:unavailable ? 'UNVERIFIED' : error.code === 'BUDGET' ? 'BUDGET' : 'PROXY'})
    })
  })
}
