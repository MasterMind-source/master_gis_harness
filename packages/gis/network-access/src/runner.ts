import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import profile from './backend-profile.json' with { type: 'json' }
import { parameters, pluginId, toolName, type AccessRequest } from './contract.ts'
import type { Config } from './index.ts'

const app = dirname(fileURLToPath(import.meta.url))
const limits = profile.limits
const appFiles = ['backend.py', 'backend-profile.json'] as const
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
// Keep long graph identifiers within the independent output byte budget.
const compact = (value: unknown) => Buffer.from(JSON.stringify(value) + '\n')
const json = (value: unknown) => Buffer.from(JSON.stringify(value, null, 2) + '\n')
const codeText = {
  INVALID_SCHEMA: 'Supply the facility node, direction, output mode, graph reference and limits.',
  PATH_DENIED: 'Use authorized regular files under Session assets and an existing writable runs directory.',
  GRAPH_SCHEMA_UNSUPPORTED: 'Supply a gis-harness/network-graph@1.0 bundle and its declared companion files.',
  GRAPH_HASH_MISMATCH: 'Use the registered manifest and unchanged companion file hashes.',
  GRAPH_QC_FAILED: 'The graph or result did not pass structural checks.',
  FACILITY_UNKNOWN: 'Use a facility node ID contained in the graph.',
  TURN_RULES_UNKNOWN: 'Supply a graph with an explicit no-turn-restrictions declaration.',
  TURN_RESTRICTIONS_UNSUPPORTED: 'This worker requires empty turn restrictions and ALLOW U-turns.',
  THRESHOLD_INVALID: 'Use 1–32 distinct finite positive thresholds within the cost budget.',
  UNIT_MISMATCH: 'Use the cost unit declared by the graph.',
  COST_INVALID: 'Use finite bounded costs and positive arc lengths.',
  NEGATIVE_WEIGHT: 'Reachability requires nonnegative edge weights.',
  LIMIT_EXCEEDED: 'Reduce the graph or result to the approved size budget.',
  BACKEND_UNAVAILABLE: 'Use the approved NetworkX, Python and SQLite runtime.',
  BACKEND_FAILED: 'The isolated reachability worker failed.',
  QC_FAILED: 'The output did not pass readback checks.',
  OUTPUT_CONFLICT: 'Choose an unused output name.',
  CANCELLED: 'The call stopped before publication.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
  TIMEOUT: 'The reachability query exceeded its wall-clock limit.',
  OUTCOME_UNKNOWN: 'Inspect the retained attempt before retrying.',
  BUSY: 'Wait for the active reachability query to finish.',
} as const

type Code = keyof typeof codeText
class AccessError extends Error {
  constructor(readonly code: Code, receipt?: string) {
    super(code + ': ' + codeText[code] + (receipt ? ' ' + receipt : ''))
  }
}
function fail(code: Code): never { throw new AccessError(code) }

const digest = z.string().regex(/^[0-9a-f]{64}$/u)
const nodeId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/u)
const manifestPath = /^assets\/(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,63}\/){1,5}manifest\.json$/u
const cost = z.number().min(0)
const graphFile = {
  sha256: digest,
  bytes: z.number().int().positive(),
}
const manifestFiles = z.object({ files: z.strictObject({
  graph: z.strictObject({ ...graphFile, path: z.literal('graph.gpkg') }),
  qc: z.strictObject({ ...graphFile, path: z.literal('qc.json') }),
}) })
const reachableNode = z.strictObject({ node_id: nodeId, cost })
const results = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), networkx: z.literal(profile.networkx),
    python: z.literal(profile.python), sqlite: z.literal(profile.sqlite) }),
  z.strictObject({ status: z.literal('error'), code: z.enum(Object.keys(codeText) as [Code, ...Code[]]) }),
  z.strictObject({
    status: z.literal('ok'), graph_id: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    source_sha256: digest, source_license: z.string().min(1).max(512), source_url: z.string().min(1).max(512),
    crs: z.string().regex(/^EPSG:[1-9][0-9]{1,7}$/u),
    nodes: z.array(reachableNode).min(1).max(limits.nodes),
    weak_components: z.number().int().min(1).max(limits.nodes), unit: z.enum(['m', 's']),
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
    if (await safeRealpath('/proc/self/fd/' + String(fd.fd)) !== path || !sameBytes(entry, await fd.stat({ bigint: true }))) fail('GRAPH_HASH_MISMATCH')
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

/** Own one reachability worker and publish its artifacts as one directory. */
export class AccessRunner {
  private readonly shutdown = new AbortController()
  private pending?: Promise<unknown>
  private unknownExit = false
  private workerSha256 = ''

  constructor(private readonly ctx: Context, private readonly config: Config) {
    const { workspaceRoot, runtimeRoot, timeoutMs } = config
    if (process.platform !== 'linux' || process.arch !== 'x64'
      || !(ctx.subprocess instanceof LocalSubprocessRuntime)) fail('BACKEND_UNAVAILABLE')
    if (!canonicalRoot(workspaceRoot) || !canonicalRoot(runtimeRoot)
      || contains(workspaceRoot, runtimeRoot) || contains(runtimeRoot, workspaceRoot)) fail('PATH_DENIED')
    if (!Number.isInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 15_000) fail('INVALID_SCHEMA')
  }

  async preflight() {
    for (const root of [this.config.workspaceRoot, this.config.runtimeRoot]) {
      if (await safeRealpath(root) !== root || !(await statEntry(root))?.isDirectory()) fail('PATH_DENIED')
    }
    await Promise.all(['/usr/bin/bwrap', '/usr/bin/python3', '/usr/bin/mv']
      .map(binary => this.ctx.subprocess.resolveExecutable(binary)))
    this.workerSha256 = sha(await readFile(join(app, 'backend.py')))
    const stage = await mkdtemp(join(tmpdir(), 'gis-network-access-'))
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

  async execute(args: AccessRequest, exec: ToolRunContext) {
    if (this.unknownExit) fail('OUTCOME_UNKNOWN')
    if (this.pending) fail('BUSY')
    const pending = this.access(args, exec)
    this.pending = pending
    try {
      const result = await pending
      if (exec.signal.aborted) throw new AccessError('OUTPUT_COMMITTED', result.receipt_ref)
      return result
    } finally { delete this.pending }
  }

  private async access(args: AccessRequest, exec: ToolRunContext) {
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
      || !nodeId.safeParse(args.facility.nodeId).success
      || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u.test(args.outputName)
      || !Number.isInteger(args.limits.timeoutMs) || args.limits.timeoutMs < 500 || args.limits.timeoutMs > 15_000
      || !Number.isInteger(args.limits.maxVisitedNodes) || args.limits.maxVisitedNodes < 1
      || args.limits.maxVisitedNodes > limits.nodes
      || !Number.isInteger(args.limits.maxOutputNodes) || args.limits.maxOutputNodes < 1
      || args.limits.maxOutputNodes > limits.nodes) fail('INVALID_SCHEMA')
    const thresholdValues = args.thresholds.map(item => item.value)
    if (thresholdValues.length < 1 || thresholdValues.length > limits.thresholds
      || thresholdValues.some(value => !(value > 0 && value <= limits.thresholdCost))
      || new Set(thresholdValues).size !== thresholdValues.length) fail('THRESHOLD_INVALID')
    if (args.thresholds.some(item => item.unit !== args.thresholds[0]?.unit)) fail('UNIT_MISMATCH')
    const parent = join(workspaceRoot, 'runs')
    const approved = await statEntry(parent)
    if (!approved?.isDirectory() || await safeRealpath(parent) !== parent) fail('PATH_DENIED')
    if (await statEntry(join(parent, args.outputName))) fail('OUTPUT_CONFLICT')
    const deadline = Math.min(timeoutMs, args.limits.timeoutMs)
    const signal = AbortSignal.any([exec.signal, this.shutdown.signal, AbortSignal.timeout(deadline)])
    const started = new Date().toISOString()
    const stage = await mkdtemp(join(tmpdir(), 'gis-network-access-'))
    try {
      const manifest = await snapshot(workspaceRoot, { ref: args.graphManifest, sha256: args.graphManifestSha256 },
        limits.jsonBytes, signal)
      const files = fileContract(manifest.body)
      const inputDir = dirname(args.graphManifest)
      const graph = await snapshot(workspaceRoot, { ref: join(inputDir, files.graph.path), sha256: files.graph.sha256 },
        limits.graphBytes, signal, join(stage, 'graph.gpkg'))
      const qc = await snapshot(workspaceRoot, { ref: join(inputDir, files.qc.path), sha256: files.qc.sha256 }, limits.jsonBytes, signal)
      if (graph.ref.bytes !== files.graph.bytes || qc.body.length !== files.qc.bytes) fail('GRAPH_HASH_MISMATCH')
      const request = json({ facility: args.facility.nodeId, direction: args.direction, thresholds: args.thresholds,
        max_visited_nodes: args.limits.maxVisitedNodes, max_output_nodes: args.limits.maxOutputNodes, files })
      for (const [name, bytes] of Object.entries({
        'manifest.json': manifest.body, 'qc.json': qc.body, 'request.json': request,
      })) await writeFile(join(stage, name), bytes, { flag: 'wx', mode: 0o400, signal })
      const reply = await this.worker(stage, signal)
      if (reply.status !== 'ok' || reply.graph_nodes > args.limits.maxVisitedNodes) fail('QC_FAILED')
      const cutoff = Math.max(...thresholdValues)
      const { nodes } = reply
      if (nodes.length > args.limits.maxOutputNodes || nodes.length > reply.graph_nodes
        || reply.weak_components > reply.graph_nodes || reply.unit !== args.thresholds[0]?.unit
        || new Set(nodes.map(node => node.node_id)).size !== nodes.length
        || nodes.find(node => node.node_id === args.facility.nodeId)?.cost !== 0
        || nodes.some((node, i) => {
          const previous = nodes[i - 1]
          return node.cost > cutoff || (previous && (node.cost < previous.cost
            || (node.cost === previous.cost && node.node_id < previous.node_id)))
        })) fail('QC_FAILED')
      const thresholds = args.thresholds.map(item => ({ ...item,
        reachable_node_count: nodes.filter(node => node.cost <= item.value).length }))
      const dir = 'runs/' + args.outputName
      const summary = {
        schema_id: 'gis-harness/network-access-result@1.0', status: 'SUCCEEDED',
        call_id: String(exec.callId), session_id: String(session.id), graph_id: reply.graph_id,
        facility_node_id: args.facility.nodeId, direction: args.direction, unit: reply.unit,
        node_count: nodes.length, graph_disconnected: reply.weak_components > 1, thresholds,
        scientific_validation: 'UNVERIFIED', access_ref: dir + '/access.json', receipt_ref: dir + '/receipt.json',
      } as const
      const limitations = [
        'Reachability uses static costs on the supplied directed graph. Road access and travel accuracy are unverified.',
        'The graph declares no turn restrictions. Output describes node reachability.',
      ]
      const semantics = { network: 'NETWORK_NODE_REACHABILITY', edges: 'NONE', coverage: 'NONE',
        threshold_boundary: 'INCLUSIVE', cost_unit: reply.unit } as const
      const products = {
        'access.json': compact({ ...summary, graph_schema: 'gis-harness/network-graph@1.0', crs: reply.crs,
          semantics, nodes, limitations }),
        'qc.json': json({ schema_id: 'gis-harness/network-access-qc@1.0', structural: 'PASS', scientific: 'UNVERIFIED',
          graph_nodes: reply.graph_nodes, graph_arcs: reply.graph_arcs, weak_components: reply.weak_components,
          node_costs: 'PASS', turn_policy: 'EXPLICIT_NONE_DECLARED' }),
      }
      const receipt = json({ schema_id: 'gis-harness/network-access-receipt@1.0', plugin: pluginId, plugin_version: '0.1.0',
        tool: toolName, call_id: summary.call_id, session_id: summary.session_id, graph_id: reply.graph_id,
        graph_schema: 'gis-harness/network-graph@1.0', crs: reply.crs, facility_node_id: args.facility.nodeId,
        direction: args.direction, thresholds, semantics,
        inputs: { manifest: manifest.ref, graph: graph.ref, qc: qc.ref, source_sha256: reply.source_sha256,
          source_url: reply.source_url, source_license: reply.source_license },
        backend: { name: 'NetworkX', version: profile.networkx, python: profile.python, sqlite: profile.sqlite,
          method: 'single_source_dijkstra_path_length_with_cutoff', worker_sha256: this.workerSha256,
          profile_sha256: sha(await readFile(join(app, 'backend-profile.json'))) },
        returned: nodes.length, truncated: false, limitations,
        execution: { state: 'completed', exit_code: 0, started_at: started, verified_at: new Date().toISOString(),
          timeout_ms: deadline, max_visited_nodes: args.limits.maxVisitedNodes, max_output_nodes: args.limits.maxOutputNodes, limits },
        outputs: Object.fromEntries(Object.entries(products).map(([name, bytes]) => [name, { sha256: sha(bytes), bytes: bytes.length }])),
      })
      await this.publish(parent, approved, args.outputName, { ...products, 'receipt.json': receipt }, signal, async () => {
        verifyAccess()
        for (const input of [manifest, graph, qc]) {
          const current = await statEntry(input.path)
          if (!current || !sameBytes(current, input.entry) || await safeRealpath(input.path) !== input.path) fail('GRAPH_HASH_MISMATCH')
        }
      })
      return summary
    } catch (error) {
      if (this.unknownExit) fail('OUTCOME_UNKNOWN')
      if (signal.aborted) fail(exec.signal.aborted || this.shutdown.signal.aborted ? 'CANCELLED' : 'TIMEOUT')
      if (error instanceof AccessError) throw error
      fail('QC_FAILED')
    } finally {
      if (!this.unknownExit) await this.remove(stage)
    }
  }

  private async remove(path: string) {
    await rm(path, { recursive: true, force: true }).catch(() => {
      this.ctx.logger.warn('Access could not remove private staging')
    })
  }

  private async publish(parent: string, approved: BigIntStats, output: string,
    products: Record<string, Buffer>, signal: AbortSignal, verify: () => Promise<void>) {
    let remaining = limits.outputBytes
    const root = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    const held = `/proc/${process.pid}/fd/${root.fd}`
    let staged: string | undefined
    try {
      if (!sameIdentity(await root.stat({ bigint: true }), approved) || await safeRealpath(held) !== parent) fail('PATH_DENIED')
      staged = await mkdtemp(join(held, '.gis-network-access-'))
      const directory = await statEntry(staged)
      if (!directory?.isDirectory()) fail('PATH_DENIED')
      for (const [name, bytes] of Object.entries(products)) {
        remaining -= bytes.length
        if (remaining < 0) fail('LIMIT_EXCEEDED')
        const path = join(staged, name)
        await writeFile(path, bytes, { flag: 'wx', mode: 0o600, signal })
        if (!(await readFile(path, { signal })).equals(bytes)) fail('QC_FAILED')
      }
      const target = join(held, output)
      await verify()
      if (await safeRealpath(held) !== parent) fail('PATH_DENIED')
      if (await statEntry(target)) fail('OUTPUT_CONFLICT')
      signal.throwIfAborted()
      // Wait for the exclusive rename once it has started, even if the call is cancelled.
      try {
        const done = await this.runLocal(['/usr/bin/mv', '--no-copy', '--update=none-fail', '-T', '--', staged, target],
          parent, AbortSignal.timeout(this.config.timeoutMs))
        const placed = await statEntry(target)
        if (done.exitCode === 0 && placed?.isDirectory() && sameIdentity(directory, placed)
          && await safeRealpath(held) === parent) return
        if (done.exitCode !== 0 && placed && !sameIdentity(directory, placed)) fail('OUTPUT_CONFLICT')
      } catch (error) {
        if (error instanceof AccessError && error.code === 'OUTPUT_CONFLICT') throw error
      }
      this.unknownExit = true
      fail('OUTCOME_UNKNOWN')
    } finally {
      if (staged && !this.unknownExit) await this.remove(staged)
      await root.close()
    }
  }

  private async worker(stage: string, signal: AbortSignal, probe = false) {
    const runtime = this.config.runtimeRoot
    if (await safeRealpath(runtime) !== runtime || !(await statEntry(runtime))?.isDirectory()) fail('BACKEND_UNAVAILABLE')
    const argv = [
      '/usr/bin/bwrap', '--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--dev', '/dev', '--proc', '/proc', '--dir', '/app', '--ro-bind', stage, '/input', '--ro-bind', runtime, '/runtime',
      ...appFiles.flatMap(name => ['--ro-bind', join(app, name), '/app/' + name]),
      '--clearenv', '--setenv', 'LC_ALL', 'C',
      '--chdir', '/input', '/usr/bin/python3', '-I', '-S', '-B', '/app/backend.py', ...(probe ? ['--probe'] : []),
    ]
    const { exitCode, stdout } = await this.runLocal(argv, stage, signal)
    signal.throwIfAborted()
    if (exitCode !== 0) fail('BACKEND_FAILED')
    const reply = results.safeParse(JSON.parse(stdout))
    if (!reply.success) fail('QC_FAILED')
    if (reply.data.status === 'error') fail(reply.data.code)
    return reply.data
  }

  private async runLocal(argv: string[], cwd: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const handle = this.ctx.subprocess.spawn({ argv, cwd, signal, graceMs: 100, env: {},
      stdio: { stdin: 'ignore', stdout: { maxBytes: limits.stdoutBytes }, stderr: { maxBytes: 4096 } } })
    const [done, exited] = await Promise.allSettled([handle.done, handle.waitForExit()])
    if (exited.status !== 'fulfilled' || !exited.value) {
      handle.terminate()
      this.unknownExit = true
      fail('OUTCOME_UNKNOWN')
    }
    const stream = handle.collected.stdout?.readFrom(0)
    if (done.status !== 'fulfilled' || !stream || stream.lossy) {
      signal.throwIfAborted()
      fail('BACKEND_FAILED')
    }
    return { exitCode: done.value.exitCode, stdout: stream.text }
  }
}
