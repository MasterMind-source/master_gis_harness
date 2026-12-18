import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { constants,type BigIntStats } from 'node:fs'
import { lstat,mkdir,mkdtemp,open,readdir,realpath,rm,stat,writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname,isAbsolute,join,relative,resolve,sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { artifacts, parameters, schemaId, schemaVersion, workerReply, type BuildArgs } from './contract.ts'
import type { Config, Dataset } from './index.ts'

const app = dirname(fileURLToPath(import.meta.url))
const digest = (data: Uint8Array) => createHash('sha256').update(data).digest('hex')
const fieldName = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/u
const outputName = /^[A-Za-z][A-Za-z0-9_-]{0,79}$/u
const sqliteHeader = Buffer.from('SQLite format 3\x00')
const media = { 'graph.gpkg': 'application/geopackage+sqlite3', 'qc.json': 'application/json', 'manifest.json': 'application/json' }
const messages = {
  SCHEMA_UNSUPPORTED: 'Use the registered GeoPackage and the supported PRENODED graph parameters.',
  PATH_DENIED: 'Use a registered local input and the runs directory in the current writable Session.',
  CRS_UNIT: 'Use an explicit EPSG metre-based projected CRS in XY order.',
  INVALID_GEOMETRY: 'Use finite, simple 2D line parts with unique source IDs and positive length.',
  DIRECTION_UNKNOWN: 'Map every road direction to FWD, REV, BOTH or CLOSED.',
  LEVEL_UNKNOWN: 'Map all levels and use consistent explicit bridge and tunnel flags.',
  AMBIGUOUS_TOPOLOGY: 'Pre-node same-level junctions. Resolve overlap and coordinate-key collisions before building.',
  COST_INVALID: 'Use metres for length or a registered finite positive speed and seconds for time.',
  TURN_MAPPING: 'Use the registered turn declaration. This release accepts UNKNOWN or explicit none, with U-turns allowed.',
  LIMIT_EXCEEDED: 'Reduce the road extent or complexity within the workspace limits.',
  INPUT_CHANGED: 'Use a stable closed GeoPackage without active SQLite companion files.',
  OUTPUT_EXISTS: 'Choose an unused runs directory name.',
  BACKEND_UNAVAILABLE: 'Configure the pinned local QGIS, GDAL and NetworkX environment.',
  QC_FAILED: 'The graph did not pass readback checks.',
  TIMEOUT: 'The graph worker exceeded its deadline.',
  CANCELLED: 'Graph construction was cancelled before publication.',
  PUBLISH_UNKNOWN: 'Inspect the retained staging and destination before retrying.',
  BUSY: 'Wait for the active graph operation to finish.',
} as const
type Code = keyof typeof messages
function fail(code: Code, ids: string[] = []): never {
  const features = ids.length ? ' Source IDs: ' + ids.join(', ') + '.' : ''
  throw Object.assign(new Error(code + ': ' + messages[code] + features), { code })
}

function cleanText(value: string, max: number): boolean {
  return value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/u.test(value)
}

function validRelative(path: string): boolean {
  return cleanText(path, 512) && /^[^:\\]+\.gpkg$/iu.test(path)
    && path.split('/').every(part => part !== '' && part !== '.' && part !== '..')
}

function values(map: Record<string, unknown>, valid: (value: unknown) => boolean): boolean {
  const entries = Object.entries(map)
  return entries.length > 0 && entries.length <= 128
    && entries.every(([key, value]) => cleanText(key, 64) && valid(value))
}
function inside(parent:string,path:string):boolean {
  const suffix=relative(parent,path)
  return suffix==='' || (!isAbsolute(suffix) && suffix!=='..' && !suffix.startsWith('..'+sep))
}
function sameFile(a:BigIntStats,b:BigIntStats):boolean {
  return a.dev===b.dev && a.ino===b.ino && a.size===b.size && a.mtimeNs===b.mtimeNs && a.ctimeNs===b.ctimeNs
}
async function maybeStat(path:string):Promise<BigIntStats|undefined> {
  try { return await lstat(path,{ bigint:true }) }
  catch(error) {
    if (error instanceof Error && 'code' in error && error.code==='ENOENT') return undefined
    throw error
  }
}
async function unchanged(path:string,before:BigIntStats):Promise<void> {
  const current=await maybeStat(path)
  if (!current || !sameFile(current,before) || await realpath(path)!==path) fail('INPUT_CHANGED')
  for (const sidecar of [path+'-wal',path+'-shm',path+'-journal']) {
    if (await maybeStat(sidecar)) fail('INPUT_CHANGED')
  }
}
async function readPinned(path:string,cap:number,signal:AbortSignal,identity?:BigIntStats):Promise<Buffer> {
  signal.throwIfAborted()
  const handle=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    if (await realpath(`/proc/self/fd/${handle.fd}`)!==path) fail('PATH_DENIED')
    const before=await handle.stat({ bigint:true })
    if (!before.isFile() || before.size<1n) fail('SCHEMA_UNSUPPORTED')
    if (identity && !sameFile(identity,before)) fail('INPUT_CHANGED')
    if (before.size>cap) fail('LIMIT_EXCEEDED')
    const data=Buffer.allocUnsafe(Number(before.size))
    let offset=0
    while (offset<data.length) {
      signal.throwIfAborted()
      const { bytesRead }=await handle.read(data,offset,Math.min(262_144,data.length-offset),offset)
      if (!bytesRead) fail('INPUT_CHANGED')
      offset+=bytesRead
    }
    if (!sameFile(before,await handle.stat({ bigint:true }))) fail('INPUT_CHANGED')
    return data
  } finally { await handle.close() }
}


/** Owns authorized snapshots, the isolated worker and publication. */
export class NetworkRunner {
  private readonly lifetime = new AbortController()
  private readonly datasets = new Map<string, Dataset>()
  private pending?: Promise<unknown>
  private unknownExit = false

  /** @param ctx - native Host services. @param config - approved datasets and budgets. */
  constructor(private readonly ctx: Context, private readonly config: Config) {
    const { workspaceRoot, backendRoot, datasets } = config
    if (process.platform !== 'linux' || process.arch !== 'x64'
      || !(ctx.subprocess instanceof LocalSubprocessRuntime)) fail('BACKEND_UNAVAILABLE')
    if (![workspaceRoot, backendRoot].every(path => isAbsolute(path) && path !== '/' && resolve(path) === path)
      || inside(workspaceRoot, backendRoot) || inside(backendRoot, workspaceRoot)
      || datasets.length < 1 || datasets.length > 128) fail('SCHEMA_UNSUPPORTED')
    for (const entry of datasets) {
      const fields = [entry.layer, entry.idField, entry.levelField, entry.directionField,
        entry.bridgeField, entry.tunnelField, entry.speedField]
      const key = entry.path + '\0' + entry.layer
      if (!validRelative(entry.path) || this.datasets.has(key)
        || !fields.every(field => field === undefined || fieldName.test(field))
        || Boolean(entry.speedUnit) !== Boolean(entry.speedField)
        || !cleanText(entry.licenseRef, 256) || !cleanText(entry.sourceUrl, 512)
        || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/u.test(entry.acquiredAt)
        || !Number.isFinite(Date.parse(entry.acquiredAt))
        || entry.sourceSha256 !== undefined && !/^[a-f0-9]{64}$/u.test(entry.sourceSha256)) fail('SCHEMA_UNSUPPORTED')
      this.datasets.set(key, { ...entry })
    }
  }

  /** Verify native execution and the backend version before registering the tool. */
  async preflight(): Promise<void> {
    for (const path of [this.config.workspaceRoot, this.config.backendRoot]) {
      if (await realpath(path) !== path || !(await stat(path)).isDirectory()) fail('BACKEND_UNAVAILABLE')
    }
    await Promise.all(['/usr/bin/python3', '/usr/bin/bwrap', '/usr/bin/mv'].map(path => this.ctx.subprocess.resolveExecutable(path)))
    const stage = await mkdtemp(join(tmpdir(), 'gis-network-build-'))
    try {
      const probe = await this.worker(stage, AbortSignal.timeout(this.config.timeoutMs), true)
      if (!z.strictObject({ status: z.literal('ready') }).safeParse(probe).success) fail('BACKEND_UNAVAILABLE')
    } finally {
      if (!this.unknownExit) await rm(stage, { recursive: true, force: true })
    }
  }

  /** Abort active work and wait for its managed process and filesystem operations. */
  async dispose(): Promise<void> {
    this.lifetime.abort()
    await this.pending?.catch(() => undefined)
  }

  /** @param args - graph request. @param exec - current tool and Session context. @returns the published graph receipt. */
  async execute(args: BuildArgs, exec: ToolRunContext) {
    if (this.unknownExit) fail('PUBLISH_UNKNOWN')
    if (this.pending) fail('BUSY')
    const pending = this.build(args, exec)
    this.pending = pending
    try { return await pending }
    finally { delete this.pending }
  }

  private request(args: BuildArgs) {
    if (Object.keys(args).some(key => !Object.hasOwn(parameters, key)) || !outputName.test(args.outputDir)) fail('SCHEMA_UNSUPPORTED')
    const dataset = this.datasets.get(args.input + '\0' + args.layer)
    if (!dataset) fail('PATH_DENIED')
    if (dataset.idField !== args.sourceIdField || dataset.levelField !== args.levels.levelField
      || (dataset.bridgeField ?? null) !== args.levels.bridgeField || (dataset.tunnelField ?? null) !== args.levels.tunnelField
      || dataset.directionField !== args.direction.field) fail('PATH_DENIED')
    if (args.turns.status !== dataset.turnsStatus) fail('TURN_MAPPING')
    const { coordinatePrecisionM } = args.topology
    if (coordinatePrecisionM < 0.000001 || coordinatePrecisionM > 1) fail('SCHEMA_UNSUPPORTED')
    if (!values(args.levels.valueMap, level => typeof level === 'string' && /^(?:0|-?[1-9]\d?)$/u.test(level))) fail('LEVEL_UNKNOWN')
    if (!values(args.direction.valueMap, direction => direction === 'FWD' || direction === 'REV' || direction === 'BOTH' || direction === 'CLOSED')) fail('DIRECTION_UNKNOWN')
    const { cost } = args
    const costApproved = cost.metric === 'length'
      ? cost.unit === 'm' && cost.speedField === null && cost.speedUnit === null
      : cost.unit === 's' && cost.speedField !== null && cost.speedUnit !== null
        && cost.speedField === dataset.speedField && cost.speedUnit === dataset.speedUnit
    if (!costApproved) fail('COST_INVALID')
    if (Object.values(args.limits).some(value => !Number.isSafeInteger(value) || value < 1)) fail('LIMIT_EXCEEDED')
    const limits = {
      maxInputBytes: Math.min(this.config.maxInputBytes, args.limits.maxInputBytes),
      maxFeatures: Math.min(this.config.maxFeatures, args.limits.maxFeatures),
      maxNodes: Math.min(this.config.maxNodes, args.limits.maxNodes),
      maxArcs: Math.min(this.config.maxArcs, args.limits.maxArcs),
      timeoutMs: Math.min(this.config.timeoutMs, args.limits.timeoutMs),
      maxOutputBytes: this.config.maxOutputBytes,
      maxVertices: this.config.maxVertices,
      maxIntersectionChecks: this.config.maxIntersectionChecks,
    }
    const rules = { topology: args.topology, levels: args.levels, direction: args.direction, cost, turns: args.turns, limits }
    return { dataset, limits, rules }
  }

  private async build(args: BuildArgs, exec: ToolRunContext) {
    const workspace = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || session.id !== exec.agent.id || session.header.cwd !== workspace) fail('PATH_DENIED')
    const verifyAccess = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== workspace || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    verifyAccess()
    const { dataset, limits, rules } = this.request(args)
    const parent = join(workspace, 'runs')
    const approved = await maybeStat(parent)
    if (!approved?.isDirectory() || await realpath(parent).catch(() => undefined) !== parent) fail('PATH_DENIED')
    const destination = join(parent, args.outputDir)
    if (await maybeStat(destination)) fail('OUTPUT_EXISTS')

    const receipt = { call_id: String(exec.callId), session_id: String(session.id) }
    const signal = AbortSignal.any([exec.signal, this.lifetime.signal, AbortSignal.timeout(limits.timeoutMs)])
    const stage = await mkdtemp(join(tmpdir(), 'gis-network-build-'))
    try {
      const sourcePath = join(workspace, dataset.path)
      const before = await maybeStat(sourcePath)
      if (!before?.isFile() || await realpath(sourcePath).catch(() => undefined) !== sourcePath) fail('PATH_DENIED')
      await unchanged(sourcePath, before)
      const source = await readPinned(sourcePath, limits.maxInputBytes, signal, before)
      await unchanged(sourcePath, before)
      if (!source.subarray(0, sqliteHeader.length).equals(sqliteHeader) || source.toString('ascii',68,72) !== 'GPKG') fail('SCHEMA_UNSUPPORTED')
      const sourceHash = digest(source)
      await Promise.all([
        mkdir(join(stage, 'out'), { mode: 0o700 }),
        writeFile(join(stage, 'source.gpkg'), source, { flag: 'wx', mode: 0o400, signal }),
        writeFile(join(stage, 'job.json'), JSON.stringify({
          dataset, rules, receipt: { ...receipt, created_at: new Date().toISOString() }, sourceHash,
        }), { flag: 'wx', mode: 0o400, signal }),
      ])
      const response = workerReply.safeParse(await this.worker(stage, signal, false))
      if (!response.success) fail('QC_FAILED')
      const result = response.data
      if (result.status === 'error') fail(result.code, result.feature_ids)
      const files = await this.readOutputs(join(stage, 'out'), result.artifacts, signal)
      const outputDir = 'runs/' + args.outputDir
      const published = result.artifacts.map(item => ({
        path: outputDir + '/' + item.name, sha256: item.sha256, bytes: item.bytes, media_type: media[item.name],
      }))
      const manifest = files.get('manifest.json')
      if (!manifest || (JSON.parse(manifest.toString('utf8')) as { graph_id?: unknown } | null)?.graph_id !== result.graph_id) fail('QC_FAILED')
      await this.publish(parent, approved, args.outputDir, files, signal, async () => {
        await unchanged(sourcePath, before)
        verifyAccess()
      })
      return {
        status: 'SUCCEEDED' as const,
        graph: {
          schema_id: schemaId, schema_version: schemaVersion, graph_id: result.graph_id,
          manifest_path: outputDir + '/manifest.json', manifest_sha256: digest(manifest),
        } as const,
        artifacts: published, qc: result.qc, receipt,
      }
    } catch (error) {
      if (this.unknownExit) fail('PUBLISH_UNKNOWN')
      if (signal.aborted) fail(exec.signal.aborted || this.lifetime.signal.aborted ? 'CANCELLED' : 'TIMEOUT')
      if (error instanceof Error && 'code' in error && typeof error.code === 'string' && Object.hasOwn(messages, error.code)) throw error
      fail('QC_FAILED')
    } finally {
      if (!this.unknownExit) await rm(stage, { recursive: true, force: true }).catch((error: unknown) => {
        this.ctx.logger.warn('network build could not remove its private staging directory', error)
      })
    }
  }

  private async readOutputs(out:string,index:ReadonlyArray<{ name:string;sha256:string;bytes:number }>,signal:AbortSignal) {
    const names=await readdir(out)
    if (names.length!==artifacts.length || new Set(index.map(file=>file.name)).size!==artifacts.length
      || !artifacts.every(name=>names.includes(name))) fail('QC_FAILED')
    const files=new Map<string,Buffer>()
    let total=0
    for (const item of index) {
      const bytes=await readPinned(join(out,item.name),this.config.maxOutputBytes-total,signal)
      if (digest(bytes)!==item.sha256 || bytes.length!==item.bytes) fail('QC_FAILED')
      total+=bytes.length
      files.set(item.name,bytes)
    }
    return files
  }

  private async publish(parent:string,approved:BigIntStats,output:string,data:ReadonlyMap<string,Buffer>,signal:AbortSignal,
    verify:()=>Promise<void>) {
    const root=await open(parent,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW)
    const held=`/proc/${process.pid}/fd/${root.fd}`
    let staged:string|undefined
    try {
      const opened=await root.stat({ bigint:true })
      if (opened.dev!==approved.dev || opened.ino!==approved.ino || await realpath(held)!==parent) fail('PATH_DENIED')
      staged=await mkdtemp(join(held,'.gis-network-build-'))
      for (const [name,bytes] of data) await writeFile(join(staged,name),bytes,{ flag:'wx',mode:0o600,signal })
      const target=join(held,output)
      const directory=await lstat(staged,{ bigint:true })
      if (!directory.isDirectory() || await realpath(held)!==parent) fail('PATH_DENIED')
      if (await maybeStat(target)) fail('OUTPUT_EXISTS')
      await verify()
      if (await realpath(held)!==parent) fail('PATH_DENIED')
      signal.throwIfAborted()
      // Settle the atomic rename before honoring any further cancellation.
      const done=await this.runLocal(['/usr/bin/mv','--no-copy','--update=none-fail','-T','--',staged,target],
        parent,AbortSignal.timeout(this.config.timeoutMs)).catch(()=>{
        this.unknownExit=true
        fail('PUBLISH_UNKNOWN')
      })
      const placed=await maybeStat(target).catch(()=>{
        this.unknownExit=true
        fail('PUBLISH_UNKNOWN')
      })
      if (done.exitCode===0 && placed?.isDirectory() && placed.dev===directory.dev && placed.ino===directory.ino
        && await realpath(held).catch(()=>undefined)===parent) return
      if (done.exitCode!==0 && placed && (placed.dev!==directory.dev || placed.ino!==directory.ino)) fail('OUTPUT_EXISTS')
      this.unknownExit=true
      fail('PUBLISH_UNKNOWN')
    } finally {
      if (staged && !this.unknownExit) await rm(staged,{ recursive:true,force:true }).catch((error: unknown)=>{
        this.ctx.logger.warn('time cube could not remove workspace staging',error)
      })
      await root.close().catch((error: unknown)=>{ this.ctx.logger.warn('time cube could not close its workspace descriptor',error) })
    }
  }

  private async worker(stage: string, signal: AbortSignal, probe: boolean): Promise<unknown> {
    const argv = [
      '/usr/bin/bwrap', '--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--dir', '/app',
      '--ro-bind', this.config.backendRoot, '/deps', '--ro-bind', stage, '/job',
      ...['backend.py', 'backend-profile.json', 'requirements.lock', 'graph-contract.json']
        .flatMap(name => ['--ro-bind', join(app, name), '/app/' + name]),
      ...(probe ? [] : ['--bind', join(stage, 'out'), '/job/out']),
      '--chdir', '/job', '--clearenv', '--setenv', 'HOME', '/tmp', '--setenv', 'XDG_CACHE_HOME', '/tmp',
      '--setenv', 'QT_QPA_PLATFORM', 'offscreen', '--setenv', 'PROJ_NETWORK', 'OFF',
      '--setenv', 'GDAL_DRIVER_PATH', 'disable', '--setenv', 'OGR_SQLITE_LOAD_EXTENSIONS', '',
      '--setenv', 'GDAL_PAM_ENABLED', 'NO', '--setenv', 'OGR_CURRENT_DATE', '2000-01-01T00:00:00.000Z',
      '/usr/bin/python3', '-I', '-S', '-B', '/app/backend.py', ...(probe ? ['--probe'] : []),
    ]
    const { exitCode, stdout } = await this.runLocal(argv, stage, signal)
    signal.throwIfAborted()
    if (exitCode !== 0) fail('BACKEND_UNAVAILABLE')
    return JSON.parse(stdout)
  }

  private async runLocal(argv:string[],cwd:string,signal:AbortSignal) {
    const handle=this.ctx.subprocess.spawn({ argv,cwd,signal,graceMs:100,env:{},
      stdio:{ stdin:'ignore',stdout:{ maxBytes:32_768 },stderr:{ maxBytes:8192 } } })
    const [done,exit]=await Promise.allSettled([handle.done,handle.waitForExit()])
    if (exit.status!=='fulfilled' || !exit.value) {
      handle.terminate()
      this.unknownExit=true
      fail('PUBLISH_UNKNOWN')
    }
    const stream=handle.collected.stdout?.readFrom(0)
    if (done.status!=='fulfilled' || !stream || stream.lossy) {
      signal.throwIfAborted()
      fail('BACKEND_UNAVAILABLE')
    }
    return { exitCode:done.value.exitCode,stdout:stream.text }
  }
}
