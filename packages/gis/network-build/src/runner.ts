import { artifactReceipt, governance } from './v8.ts'
import { SandboxError, pinnedPath, usesOci, runStaged, publishArtifacts } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'

import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { constants,type BigIntStats } from 'node:fs'
import { lstat,mkdir,mkdtemp,open,readdir,realpath,rm,stat,writeFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { tmpdir } from 'node:os'
import { dirname,isAbsolute,join,relative,resolve,sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { artifacts, parameters, schemaId, schemaVersion, toolName, workerProbe, workerReply, type BuildArgs } from './contract.ts'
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
  LEVEL_UNKNOWN: 'Set levels.levelField to the registered column (e.g. road_level) and levels.valueMap to a flat string map like {"0":"0","1":"1","-1":"-1"}. Map every value. Use registered bridgeField/tunnelField flags (0/1), with positive bridge and negative tunnel levels.',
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
function fail(code: Code, ids: string[] = [], message: string = messages[code]): never {
  const features = ids.length ? ' Source IDs: ' + ids.join(', ') + '.' : ''
  throw Object.assign(new Error(code + ': ' + message + features), { code })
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
    if (await pinnedPath(handle, path)!==path) fail('PATH_DENIED')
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
  private probedNetworkx?: string

  /** @param ctx - native Host services. @param config - approved datasets and budgets. */
  constructor(private readonly ctx: Context, private readonly config: Config) {
    const { workspaceRoot, backendRoot, datasets } = config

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
        || new Date(entry.acquiredAt).toISOString().replace('.000Z', 'Z') !== entry.acquiredAt
        || entry.sourceSha256 !== undefined && !/^[a-f0-9]{64}$/u.test(entry.sourceSha256)) fail('SCHEMA_UNSUPPORTED')
      this.datasets.set(key, { ...entry })
    }
  }

  /** Verify worker startup and bind builds to the exact NetworkX release before registering the tool. */
  async preflight(): Promise<void> {
    for (const path of usesOci() ? [this.config.workspaceRoot] : [this.config.workspaceRoot, this.config.backendRoot]) {
      if (await realpath(path) !== path || !(await stat(path)).isDirectory()) fail('BACKEND_UNAVAILABLE')
    }

    const stage = await mkdtemp(join(tmpdir(), 'gis-network-build-'))
    try {
      const probe = workerProbe.safeParse(await this.worker(stage, AbortSignal.timeout(this.config.timeoutMs), true))
      if (!probe.success) fail('BACKEND_UNAVAILABLE')
      this.probedNetworkx = probe.data.networkx
    } finally {
      if (!this.unknownExit) await rm(stage, { recursive: true, force: true })
    }
  }

  /** Abort active work and wait for its managed process and filesystem operations. */
  async dispose(): Promise<void> {
    this.lifetime.abort()
    await this.pending?.catch(() => undefined)
  }

  /**
   * Reject a NetworkX version mismatch with `BACKEND_UNAVAILABLE` before publishing artifacts.
   * @param args - graph request.
   * @param exec - current tool and Session context.
   * @returns The published graph receipt.
   */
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
      || dataset.directionField !== args.direction.field) {
      fail('PATH_DENIED', [], `Use ${dataset.idField} for source IDs, ${dataset.levelField} for levels,`
        + ` ${dataset.bridgeField ?? 'null'} for bridges, ${dataset.tunnelField ?? 'null'} for tunnels,`
        + ` and ${dataset.directionField} for directions.`)
    }
    if (args.turns.status !== dataset.turnsStatus) fail('TURN_MAPPING')
    const { coordinatePrecisionM } = args.topology
    if (!Number.isFinite(coordinatePrecisionM) || coordinatePrecisionM < 0.000001 || coordinatePrecisionM > 1) fail('SCHEMA_UNSUPPORTED')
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
      if (result.networkx !== this.probedNetworkx) fail('BACKEND_UNAVAILABLE')
      const files = await this.readOutputs(join(stage, 'out'), result.artifacts, signal)
      const outputDir = 'runs/' + args.outputDir
      const published = result.artifacts.map(item => ({
        path: outputDir + '/' + item.name, sha256: item.sha256, bytes: item.bytes, media_type: media[item.name],
      }))
      const manifest = files.get('manifest.json')
      const graphFile = result.artifacts.find(item => item.name === 'graph.gpkg')
      const qcFile = files.get('qc.json')
      if (!manifest || !graphFile || !qcFile) fail('QC_FAILED')
      const manifestReadback = z.object({
        graph_id: z.string(), source: z.object({ sha256: z.string() }),
        files: z.object({ graph: z.object({ path: z.literal('graph.gpkg'), sha256: z.string(), bytes: z.number() }),
          qc: z.object({ path: z.literal('qc.json'), sha256: z.string(), bytes: z.number() }) }),
        counts: z.object({ nodes: z.int().positive(), arcs: z.int().positive(), weak_components: z.int().positive(),
          strong_components: z.int().positive(), turns: z.literal(0) }),
      }).parse(JSON.parse(manifest.toString('utf8')))
      const { counts } = manifestReadback
      const qcReadback = z.object({ structural: z.literal('PASS'), readback: z.literal(true),
        weak_components: z.int().positive(), strong_components: z.int().positive(), dangling_nodes: z.int().nonnegative(),
        disconnected: z.boolean(), counts: z.record(z.string(), z.int().nonnegative()),
      }).parse(JSON.parse(qcFile.toString('utf8')))
      if (manifestReadback.graph_id !== result.graph_id || manifestReadback.source.sha256 !== sourceHash
        || manifestReadback.files.graph.sha256 !== graphFile.sha256 || manifestReadback.files.graph.bytes !== graphFile.bytes
        || manifestReadback.files.qc.sha256 !== digest(qcFile) || manifestReadback.files.qc.bytes !== qcFile.length
        || !isDeepStrictEqual(counts, qcReadback.counts)
        || qcReadback.weak_components !== result.qc.weak_components || qcReadback.strong_components !== result.qc.strong_components
        || qcReadback.dangling_nodes !== result.qc.dangling_nodes || qcReadback.disconnected !== result.qc.disconnected
        || counts.strong_components > counts.nodes || counts.weak_components > counts.strong_components
        || counts.weak_components !== qcReadback.weak_components || counts.strong_components !== qcReadback.strong_components
        || qcReadback.disconnected !== (counts.weak_components > 1)) fail('QC_FAILED')
      const evidence = artifactReceipt({
        path: outputDir + '/graph.gpkg', sha256: graphFile.sha256, sizeBytes: graphFile.bytes,
        mediaType: media['graph.gpkg'],
      }, [
        ['nodes', counts.nodes, 'nodes', 'Graph nodes reopened from GeoPackage', 'counts.nodes'],
        ['arcs', counts.arcs, 'arcs', 'Directed arcs reopened from GeoPackage', 'counts.arcs'],
        ['weakComponents', counts.weak_components, 'components', 'Weakly connected components', 'qc.weak_components'],
        ['strongComponents', counts.strong_components, 'components', 'Strongly connected components', 'qc.strong_components'],
      ])
      await this.publish(parent, approved, args.outputDir, files, signal, async () => {
        await unchanged(sourcePath, before)
        verifyAccess()
      })
      return {
        ...evidence, tool: toolName as typeof toolName, plugin: 'gis-network-build' as const, pluginVersion: '0.1.0' as const,
        callId: receipt.call_id, sessionId: receipt.session_id, manifest_path: outputDir + '/manifest.json',
        status: 'SUCCEEDED' as const,
        graph: {
          schema_id: schemaId, schema_version: schemaVersion, graph_id: result.graph_id,
          manifest_path: outputDir + '/manifest.json', manifest_sha256: digest(manifest),
        } as const,
        artifacts: published, qc: result.qc, receipt,
      }
    } catch (error) {
      if (SandboxError.requiresInspection(error)) {
        this.unknownExit = true
        throw error
      }
      if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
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
    await publishArtifacts(parent, output, Object.fromEntries(data), signal, verify, approved)
  }

  private async worker(stage: string, signal: AbortSignal, probe: boolean): Promise<unknown> {
    const stdout = await runStaged({ governance, deployment: { kind: 'deps', root: this.config.backendRoot },
      worker: join(app, 'backend.py'), root: stage,
      output: join(stage, 'out'), outputBytes: this.config.maxOutputBytes, probe, stdoutBytes: 32_768, cwd: 'scratch' }, signal)
    signal.throwIfAborted()
    return JSON.parse(stdout)
  }

}
