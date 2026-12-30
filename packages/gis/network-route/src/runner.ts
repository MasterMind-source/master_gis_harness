import { artifactReceipt, governance } from './v8.ts'
import { SandboxError, pinnedPath, usesOci, runStaged, publishArtifacts } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'

import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import profile from './backend-profile.json' with { type: 'json' }
import { parameters, pluginId, toolName, type RouteRequest } from './contract.ts'
import type { Config } from './index.ts'

const app = dirname(fileURLToPath(import.meta.url))
const limits = profile.limits

const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const json = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n')
const codeText = {
  INVALID_SCHEMA: 'Supply declared node IDs, objective, graph reference and limits.',
  PATH_DENIED: 'Use authorized regular files under Session assets and an existing writable runs directory.',
  GRAPH_SCHEMA_UNSUPPORTED: 'Supply a gis-harness/network-graph@1.0 bundle and its declared companion files.',
  GRAPH_HASH_MISMATCH: 'Use the registered manifest and unchanged companion file hashes.',
  GRAPH_QC_FAILED: 'The graph or route did not pass structural checks.',
  ENDPOINT_UNKNOWN: 'Use node IDs contained in the graph.',
  TURN_RULES_UNKNOWN: 'Supply a graph with an explicit no-turn-restrictions declaration.',
  TURN_BACKEND_UNAVAILABLE: 'This route worker requires empty turn restrictions and ALLOW U-turns.',
  NO_PATH: 'The destination is unreachable from the origin in the directed graph.',
  UNIT_MISMATCH: 'Use the objective, weight field and unit declared by the graph.',
  COST_INVALID: 'Use finite bounded costs and positive arc lengths.',
  NEGATIVE_WEIGHT: 'This route requires nonnegative edge weights.',
  LIMIT_EXCEEDED: 'Reduce the graph or route to the approved size budget.',
  BACKEND_UNAVAILABLE: 'Use the approved NetworkX, Python and SQLite runtime.',
  BACKEND_FAILED: 'The isolated route worker failed.',
  QC_FAILED: 'The output did not pass readback checks.',
  OUTPUT_CONFLICT: 'Choose an unused output name.',
  CANCELLED: 'The call stopped before publication.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
  TIMEOUT: 'The route exceeded its wall-clock limit.',
  OUTCOME_UNKNOWN: 'Inspect the retained attempt before retrying.',
  BUSY: 'Wait for the active route to finish.',
} as const

type Code = keyof typeof codeText
class RouteError extends Error {
  constructor(readonly code: Code, receipt?: string) {
    super(code + ': ' + codeText[code] + (receipt ? ' ' + receipt : ''))
  }
}
function fail(code: Code): never { throw new RouteError(code) }

const digest = z.string().regex(/^[0-9a-f]{64}$/u)
const nodeId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u)
const manifestPath = /^(?:assets\/(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,63}\/){1,5}|runs\/[A-Za-z][A-Za-z0-9_-]{0,79}\/)manifest\.json$/u
const cost = z.number().min(0)
const graphFile = {
  sha256: digest,
  bytes: z.number().int().positive(),
}
const manifestFiles = z.object({ files: z.strictObject({
  graph: z.strictObject({ ...graphFile, path: z.literal('graph.gpkg') }),
  qc: z.strictObject({ ...graphFile, path: z.literal('qc.json') }),
}) })
const arc = z.strictObject({
  arc_id: nodeId, parallel_key: nodeId, u: nodeId, v: nodeId,
  direction: z.enum(['FWD', 'REV']), cost, length_m: z.number().positive(), source_id: z.string().min(1).max(512),
  part_index: z.number().int().min(0), segment_index: z.number().int().min(0),
})
const networkx = z.enum([profile.networkx, profile.ociNetworkx])
const results = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), networkx,
    python: z.literal(profile.python), sqlite: z.literal(profile.sqlite) }),
  z.strictObject({ status: z.literal('error'), code: z.enum(Object.keys(codeText) as [Code, ...Code[]]) }),
  z.strictObject({
    status: z.literal('ok'), networkx, graph_id: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    source_sha256: digest, source_license: z.string().min(1).max(512), source_url: z.string().min(1).max(512),
    crs: z.string().regex(/^EPSG:[1-9][0-9]{1,7}$/u), nodes: z.array(nodeId).max(limits.routeArcs + 1),
    arcs: z.array(arc).max(limits.routeArcs), total_cost: cost, unit: z.enum(['m', 's']),
    graph_nodes: z.number().int().min(1).max(limits.nodes), graph_arcs: z.number().int().min(0).max(limits.arcs),
  }),
])

const safeRealpath = (path: string) => realpath(path).catch(() => undefined)
const canonicalRoot = (path: string) => isAbsolute(path) && path === resolve(path) && path !== '/'
const contains = (parent: string, child: string) => {
  const rel = relative(parent, child)
  return !rel || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
}
const sameIdentity = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameBytes = (a: BigIntStats, b: BigIntStats) => sameIdentity(a, b) && a.nlink === b.nlink
  && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
async function statEntry(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function snapshot(workspace: string, ref: { ref: string; sha256: string }, limit: number, signal: AbortSignal, destination?: string) {
  signal.throwIfAborted()
  const path = join(workspace, ref.ref)
  const entry = await statEntry(path)
  if (!entry?.isFile() || entry.nlink !== 1n || await safeRealpath(path) !== path) fail('PATH_DENIED')
  if (entry.size > limit) fail('LIMIT_EXCEEDED')
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => fail('PATH_DENIED'))
  try {
    if (await pinnedPath(fd, path) !== path || !sameBytes(entry, await fd.stat({ bigint: true }))) fail('GRAPH_HASH_MISMATCH')
    // Stream the graph into private staging. Only small JSON inputs stay in memory.
    const target = destination ? await open(destination, 'wx', 0o400) : undefined
    try {
      const hash = createHash('sha256')
      const bytes = Buffer.alloc(65_536)
      const chunks: Buffer[] = []
      let size = 0
      while (size <= Number(entry.size)) {
        signal.throwIfAborted()
        const { bytesRead } = await fd.read(bytes, 0, Math.min(bytes.length, Number(entry.size) - size + 1), size)
        if (!bytesRead) break
        size += bytesRead
        if (size > Number(entry.size)) fail('GRAPH_HASH_MISMATCH')
        const chunk = bytes.subarray(0, bytesRead)
        hash.update(chunk)
        if (target) await target.writeFile(chunk, { signal })
        else chunks.push(Buffer.from(chunk))
      }
      if (size !== Number(entry.size) || !sameBytes(entry, await fd.stat({ bigint: true }))
        || hash.digest('hex') !== ref.sha256) fail('GRAPH_HASH_MISMATCH')
      return { body: Buffer.concat(chunks), entry, path, ref: { ...ref, bytes: size } }
    } finally { await target?.close() }
  } finally { await fd.close() }
}

function fileContract(bytes: Uint8Array) {
  try {
    const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    return manifestFiles.parse(value).files
  } catch {
    fail('GRAPH_SCHEMA_UNSUPPORTED')
  }
}

/** Own one routing worker and publish its artifacts as one directory. */
export class RouteRunner {
  private readonly shutdown = new AbortController()
  private pending?: Promise<unknown>
  private unknownExit = false
  private workerSha256 = ''

  constructor(private readonly ctx: Context, private readonly config: Config) {
    const { workspaceRoot, runtimeRoot, timeoutMs } = config

    if (!canonicalRoot(workspaceRoot) || !canonicalRoot(runtimeRoot)
      || contains(workspaceRoot, runtimeRoot) || contains(runtimeRoot, workspaceRoot)) fail('PATH_DENIED')
    if (!Number.isInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 15_000) fail('INVALID_SCHEMA')
  }

  async preflight() {
    for (const root of usesOci() ? [this.config.workspaceRoot] : [this.config.workspaceRoot, this.config.runtimeRoot]) {
      if (await safeRealpath(root) !== root || !(await statEntry(root))?.isDirectory()) fail('PATH_DENIED')
    }

    this.workerSha256 = sha(await readFile(join(app, 'backend.py')))
    const stage = await mkdtemp(join(tmpdir(), 'gis-network-route-'))
    try {
      const reply = await this.worker(stage, AbortSignal.timeout(this.config.timeoutMs), true)
      if (reply.status !== 'ready') fail('BACKEND_UNAVAILABLE')
    } finally {
      if (!this.unknownExit) await this.remove(stage)
    }
  }

  async dispose() {
    this.shutdown.abort()
    await this.pending?.catch(() => undefined)
  }

  async execute(args: RouteRequest, exec: ToolRunContext) {
    if (this.unknownExit) fail('OUTCOME_UNKNOWN')
    if (this.pending) fail('BUSY')
    const pending = this.route(args, exec)
    this.pending = pending
    try {
      const result = await pending
      if (exec.signal.aborted) throw new RouteError('OUTPUT_COMMITTED', result.receipt_ref)
      return result
    } finally { delete this.pending }
  }

  private async route(args: RouteRequest, exec: ToolRunContext) {
    const { workspaceRoot, timeoutMs } = this.config
    const session = exec.agent?.session
    if (!session || exec.agent.id !== session.id || session.header.cwd !== workspaceRoot) fail('PATH_DENIED')
    const verifyAccess = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== workspaceRoot
        || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    verifyAccess()
    if (!manifestPath.test(args.graphManifest)) fail('PATH_DENIED')
    if (Object.keys(args).some(key => !Object.hasOwn(parameters, key))
      || !digest.safeParse(args.graphManifestSha256).success
      || !nodeId.safeParse(args.origin.nodeId).success || !nodeId.safeParse(args.destination.nodeId).success
      || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(args.outputName)
      || !Number.isInteger(args.limits.timeoutMs) || args.limits.timeoutMs < 500 || args.limits.timeoutMs > 15_000
      || !Number.isInteger(args.limits.maxVisitedNodes) || args.limits.maxVisitedNodes < 1
      || args.limits.maxVisitedNodes > limits.nodes) fail('INVALID_SCHEMA')
    const parent = join(workspaceRoot, 'runs')
    const approved = await statEntry(parent)
    if (!approved?.isDirectory() || await safeRealpath(parent) !== parent) fail('PATH_DENIED')
    if (await statEntry(join(parent, args.outputName))) fail('OUTPUT_CONFLICT')
    const deadline = Math.min(timeoutMs, args.limits.timeoutMs)
    const signal = AbortSignal.any([exec.signal, this.shutdown.signal, AbortSignal.timeout(deadline)])
    const started = new Date().toISOString()
    const stage = await mkdtemp(join(tmpdir(), 'gis-network-route-'))
    try {
      const manifest = await snapshot(workspaceRoot, { ref: args.graphManifest, sha256: args.graphManifestSha256 },
        limits.jsonBytes, signal)
      const files = fileContract(manifest.body)
      const inputDir = dirname(args.graphManifest)
      const graph = await snapshot(workspaceRoot, { ref: join(inputDir, files.graph.path), sha256: files.graph.sha256 },
        limits.graphBytes, signal, join(stage, 'graph.gpkg'))
      const qc = await snapshot(workspaceRoot, { ref: join(inputDir, files.qc.path), sha256: files.qc.sha256 }, limits.jsonBytes, signal)
      if (graph.ref.bytes !== files.graph.bytes || qc.body.length !== files.qc.bytes) fail('GRAPH_HASH_MISMATCH')
      const request = json({ origin: args.origin.nodeId, destination: args.destination.nodeId, objective: args.objective,
        max_visited_nodes: args.limits.maxVisitedNodes, files })
      for (const [name, bytes] of Object.entries({
        'manifest.json': manifest.body, 'qc.json': qc.body, 'request.json': request,
      })) await writeFile(join(stage, name), bytes, { flag: 'wx', mode: 0o400, signal })
      const reply = await this.worker(stage, signal)
      if (reply.status !== 'ok' || reply.graph_nodes > args.limits.maxVisitedNodes) fail('QC_FAILED')
      if (reply.nodes.length !== reply.arcs.length + 1 || reply.nodes[0] !== args.origin.nodeId
        || reply.nodes.at(-1) !== args.destination.nodeId || reply.unit !== args.objective.unit
        || reply.arcs.some((arc, i) => arc.u !== reply.nodes[i] || arc.v !== reply.nodes[i + 1])) fail('QC_FAILED')
      const total = reply.arcs.reduce((sum, arc) => sum + arc.cost, 0)
      if (Math.abs(total - reply.total_cost) > Math.max(1e-10, 1e-12 * total)) fail('QC_FAILED')

      const dir = 'runs/' + args.outputName
      const summary = {
        schema_id: 'gis-harness/network-route-result@1.0', status: 'SUCCEEDED',
        call_id: String(exec.callId), session_id: String(session.id), graph_id: reply.graph_id,
        metric: args.objective.metric, unit: reply.unit, node_count: reply.nodes.length, arc_count: reply.arcs.length,
        total_cost: reply.total_cost, scientific_validation: 'UNVERIFIED',
        route_ref: dir + '/route.json', receipt_ref: dir + '/receipt.json',
      } as const
      const limitations = [
        'Static costs over the supplied directed arcs. Traffic, access and travel accuracy are unverified.',
        'The graph declares no turn restrictions. The worker does not infer road or turn permissions.',
      ]
      const products = {
        'route.json': json({ ...summary, graph_schema: 'gis-harness/network-graph@1.0', crs: reply.crs,
          node_ids: reply.nodes, arcs: reply.arcs, objective: args.objective, limitations }),
        'qc.json': json({ schema_id: 'gis-harness/network-route-qc@1.0', structural: 'PASS', scientific: 'UNVERIFIED',
          graph_nodes: reply.graph_nodes, graph_arcs: reply.graph_arcs, continuity: 'PASS', cost_sum: 'PASS',
          turn_policy: 'EXPLICIT_NONE_DECLARED' }),
      }
      const primaryPath = join(stage, 'route.json')
      await writeFile(primaryPath, products['route.json'], { flag: 'wx', mode: 0o600, signal })
      const primary = await readFile(primaryPath, { signal })
      if (!primary.equals(products['route.json'])) fail('QC_FAILED')
      products['route.json'] = primary
      const readback = z.object({ node_ids: z.array(nodeId), arcs: z.array(arc), total_cost: cost })
        .parse(JSON.parse(primary.toString('utf8')))
      if (readback.arcs.length !== summary.arc_count || readback.node_ids.length !== summary.node_count
        || readback.arcs.some((step, i) => step.u !== readback.node_ids[i] || step.v !== readback.node_ids[i + 1])
        || Math.abs(readback.total_cost - total) > Math.max(1e-10, 1e-12 * total)) fail('QC_FAILED')
      const evidence = artifactReceipt({
        path: summary.route_ref, sha256: sha(primary),
        sizeBytes: primary.length, mediaType: 'application/json',
      }, [
        ['totalCost', readback.total_cost, reply.unit, 'Cost of traversed directed arcs', 'total_cost'],
        ['arcs', readback.arcs.length, 'arcs', 'Traversed directed arcs', 'arcs.length'],
      ])
      const receipt = json({ ...evidence, schema_id: 'gis-harness/network-route-receipt@1.0', plugin: pluginId, plugin_version: '0.1.0',
        tool: toolName, call_id: summary.call_id, session_id: summary.session_id, graph_id: reply.graph_id,
        pluginVersion: '0.1.0', callId: summary.call_id, sessionId: summary.session_id,
        graph_schema: 'gis-harness/network-graph@1.0', crs: reply.crs, objective: args.objective,
        origin: args.origin.nodeId, destination: args.destination.nodeId,
        inputs: { manifest: manifest.ref, graph: graph.ref, qc: qc.ref, source_sha256: reply.source_sha256,
          source_url: reply.source_url, source_license: reply.source_license },
        backend: { name: 'NetworkX', version: reply.networkx, python: profile.python, sqlite: profile.sqlite,
          method: 'single_source_dijkstra', worker_sha256: this.workerSha256,
          profile_sha256: sha(await readFile(join(app, 'backend-profile.json'))) },
        returned: reply.arcs.length, truncated: false, limitations,
        execution: { state: 'completed', exit_code: 0, started_at: started, verified_at: new Date().toISOString(),
          timeout_ms: deadline, max_visited_nodes: args.limits.maxVisitedNodes, limits },
        outputs: Object.fromEntries(Object.entries(products).map(([name, bytes]) => [name, { sha256: sha(bytes), bytes: bytes.length }])),
      })
      await this.publish(parent, approved, args.outputName, { ...products, 'receipt.json': receipt }, signal, async () => {
        verifyAccess()
        for (const input of [manifest, graph, qc]) {
          const current = await statEntry(input.path)
          if (!current || !sameBytes(current, input.entry) || await safeRealpath(input.path) !== input.path) fail('GRAPH_HASH_MISMATCH')
        }
      })
      return { ...summary, ...evidence, tool: toolName as typeof toolName, plugin: pluginId as typeof pluginId, pluginVersion: '0.1.0',
        sessionId: summary.session_id, callId: summary.call_id }
    } catch (error) {
      if (SandboxError.requiresInspection(error)) {
        this.unknownExit = true
        throw error
      }
      if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
      if (this.unknownExit) fail('OUTCOME_UNKNOWN')
      if (signal.aborted) fail(exec.signal.aborted || this.shutdown.signal.aborted ? 'CANCELLED' : 'TIMEOUT')
      if (error instanceof RouteError) throw error
      fail('QC_FAILED')
    } finally {
      if (!this.unknownExit) await this.remove(stage)
    }
  }

  private async remove(path: string) {
    await rm(path, { recursive: true, force: true }).catch(() => {
      this.ctx.logger.warn('Route could not remove private staging')
    })
  }

  private async publish(parent: string, approved: BigIntStats, output: string,
    products: Record<string, Buffer>, signal: AbortSignal, verify: () => Promise<void>) {
    if (Object.values(products).reduce((n, file) => n + file.length, 0) > limits.outputBytes) fail('LIMIT_EXCEEDED')
    await publishArtifacts(parent, output, products, signal, verify, approved)
  }

  private async worker(stage: string, signal: AbortSignal, probe = false) {
    const stdout = await runStaged({ governance, deployment: { kind: 'runtime', root: this.config.runtimeRoot },
      worker: join(app, 'backend.py'), root: stage,
      probe, stdoutBytes: limits.stdoutBytes, cwd: 'input' }, signal)
    signal.throwIfAborted()
    const reply = results.safeParse(JSON.parse(stdout))
    if (!reply.success) fail('QC_FAILED')
    if (reply.data.status === 'error') fail(reply.data.code)
    if (reply.data.networkx !== (usesOci() ? profile.ociNetworkx : profile.networkx)) fail('BACKEND_UNAVAILABLE')
    return reply.data
  }

}
