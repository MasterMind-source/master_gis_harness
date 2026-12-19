/** Publish verified static SVG assets from registry snapshots and the pinned Maki archive. */
import { SandboxError, pinnedPath, runStaged, publishArtifacts, withSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-gis-asset-registry'

import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import schema from '@deepseek-ai/schemastery'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import profile from './backend-profile.json' with { type: 'json' }

import { emptySnapshot, resolveSymbolPin, selectSvgSymbols, snapshotDigest, symbolLimit, symbolSelector } from './symbols.ts'

export { resolveSymbolPin, selectSvgSymbols } from './symbols.ts'
export type { ResolvedSymbol } from './symbols.ts'

export const name = 'gis-map-assets'
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const tool = 'map.assets.import_maki'
const symbolTool = 'map.assets.resolve_symbols'
const app = dirname(fileURLToPath(import.meta.url))
const { limits, source } = profile
const sourcePattern = /^assets\/(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\/){0,5}maki-8\.2\.0\.tgz$/u
const runPattern = /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
const symbolName = z.string().regex(/^[a-z][A-Za-z0-9-]{0,79}$/u)
const hashSpec = z.string().regex(/^[a-f0-9]{64}$/u)
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const jsonBytes = (value: object) => Buffer.from(JSON.stringify(value) + '\n')
const real = (path: string) => realpath(path).catch(() => undefined)
const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameFile = (a: BigIntStats, b: BigIntStats) => sameInode(a, b)
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

const messages = {
  BACKEND_UNAVAILABLE: 'Provide the pinned local CPython and Bubblewrap runtime.',
  BACKEND_FAILED: 'The isolated Maki archive reader failed.',
  PATH_DENIED: 'Use an authorized Maki archive and a writable Session runs directory.',
  INVALID_REQUEST: 'Supply a Maki archive, distinct symbol identifiers when selecting symbols, and a new runs directory.',
  INPUT_CHANGED: 'Restore the published Maki archive with its approved SHA-256.',
  INPUT_FORMAT: 'Use the original Mapbox Maki NPM release archive.',
  LICENSE_MISMATCH: 'The published Maki version or CC0 license text does not match the approved release.',
  UNKNOWN_SYMBOL: 'Choose available symbol names or qualify them with an active pack ID.',
  ASSET_SNAPSHOT_DRIFT: 'Use a verified asset snapshot SHA-256 matching the workflow pin.',
  REGISTRY_UNAVAILABLE: 'Configure the map-assets registry root and load the GIS asset registry.',
  INVALID_SYMBOL_REQUEST: 'Supply distinct SVG selectors and a new runs directory.',
  UNSAFE_SVG: 'The symbol does not match the static SVG path profile.',
  BUDGET_EXCEEDED: 'The archive or symbol exceeds the declared resource budget.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The staged assets failed readback.',
  BUSY: 'Wait for the active operation to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
type ErrorCode = keyof typeof messages
class MapAssetsError extends Error {
  constructor(readonly code: ErrorCode, detail?: string, options?: ErrorOptions) {
    super(code + ': ' + messages[code] + (detail ? ' ' + detail : ''), options)
  }
}
function fail(code: ErrorCode): never { throw new MapAssetsError(code) }

const approval = z.strictObject({ path: z.string().regex(sourcePattern), sha256: z.literal(source.sha256) })
const configSpec = z.strictObject({
  workspaceRoot: z.string().refine(path => isAbsolute(path) && path === resolve(path) && path !== '/'),
  inputs: z.array(approval).max(32).default([]),
  registryRoot: z.string().refine(path => isAbsolute(path) && path === resolve(path) && path !== '/').optional(),
}).refine(config => new Set(config.inputs.map(value => value.path)).size === config.inputs.length)

/** Workspace, optional pinned Maki approvals and optional canonical asset-registry root. */
export interface Config {
  /** Canonical absolute path of the authorized Session workspace. */
  workspaceRoot: string
  /** Approved Maki archives. */
  inputs?: {
    /** Workspace-relative source under assets/. */
    path: string
    /** Lowercase SHA-256 of the approved file bytes. */
    sha256: string
  }[]
  /** Canonical directory of the optional SVG asset registry. */
  registryRoot?: string
}
export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
  inputs: schema.array(schema.object({ path: schema.string().required(), sha256: schema.string().required() })),
  registryRoot: schema.string(),
})
const requestSpec = z.strictObject({
  input: z.string().regex(sourcePattern), output: z.string().regex(runPattern),
  symbols: z.array(symbolName).min(1).max(source.count).optional(),
}).refine(args => !args.symbols || new Set(args.symbols).size === args.symbols.length)
type Request = z.infer<typeof requestSpec>
const symbolRequestSpec = z.strictObject({
  symbols: z.array(z.string().max(305).regex(symbolSelector)).min(1).max(symbolLimit),
  assetSnapshotDigest: z.string().regex(snapshotDigest).optional(), output: z.string().regex(runPattern),
}).refine(args => new Set(args.symbols).size === args.symbols.length)
type SymbolRequest = z.infer<typeof symbolRequestSpec>
const symbolReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ok'), matched: z.int().min(1).max(symbolLimit),
    assetSnapshotDigest: z.string().regex(snapshotDigest) }),
  z.strictObject({ status: z.literal('error'), code: z.enum([
    'ASSET_SNAPSHOT_DRIFT', 'BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'BUDGET_EXCEEDED',
    'INPUT_FORMAT', 'UNKNOWN_SYMBOL', 'UNSAFE_SVG',
  ]) }),
])
const assetSpec = z.strictObject({
  id: symbolName, bytes: z.number().int().positive().max(limits.maxSvgBytes), sha256: hashSpec,
})
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), python: z.literal(profile.python) }),
  z.strictObject({ status: z.literal('error'), code: z.enum([
    'BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'BUDGET_EXCEEDED', 'INPUT_FORMAT', 'LICENSE_MISMATCH', 'UNKNOWN_SYMBOL', 'UNSAFE_SVG',
  ]) }),
  z.strictObject({ status: z.literal('ok'), matched: z.number().int().min(1).max(source.count) }),
])
const resultSpec = z.strictObject({ rows: z.array(assetSpec).min(1).max(source.count) })
type Backend = { python: string }

async function stat(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function snapshot(path: string, expectedHash: string, target: string, signal: AbortSignal) {
  signal.throwIfAborted()
  const entry = await stat(path)
  if (!entry?.isFile() || entry.nlink !== 1n || await real(path) !== path) return fail('PATH_DENIED')
  if (entry.size < 1n || entry.size > limits.maxInputBytes) return fail('BUDGET_EXCEEDED')
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => fail('PATH_DENIED'))
  try {
    if (await pinnedPath(file, path) !== path || !sameFile(entry, await file.stat({ bigint: true }))) {
      return fail('INPUT_CHANGED')
    }
    const bytes = Buffer.alloc(Number(entry.size))
    for (let cursor = 0; cursor < bytes.length;) {
      signal.throwIfAborted()
      const { bytesRead } = await file.read(bytes, cursor, Math.min(bytes.length - cursor, 1024 * 1024), cursor)
      if (!bytesRead) return fail('INPUT_CHANGED')
      cursor += bytesRead
    }
    if (sha(bytes) !== expectedHash || !sameFile(entry, await file.stat({ bigint: true }))) return fail('INPUT_CHANGED')
    await writeFile(target, bytes, { flag: 'wx', mode: 0o400, signal })
    return entry
  } finally { await file.close() }
}

class Runner {
  private readonly lifetime = new AbortController()
  private pending?: Promise<unknown>
  private uncertain = false

  constructor(private readonly ctx: Context, private readonly config: z.output<typeof configSpec>) {}

  private async worker(stage: string, signal: AbortSignal, probe = false) {
    const stdout = await runStaged({ worker: join(app, 'backend.py'), root: join(stage, 'input'),
      output: join(stage, 'result'), probe, stdoutBytes: limits.maxReplyBytes }, signal)
    let value: unknown
    try { value = JSON.parse(stdout) } catch { return fail('OUTPUT_QC_FAILED') }
    const parsed = workerReply.safeParse(value)
    if (!parsed.success) return fail('OUTPUT_QC_FAILED')
    if (parsed.data.status === 'error') return fail(parsed.data.code)
    if (parsed.data.status === 'ready') return parsed.data
    const resultPath = join(stage, 'result', 'records.json')
    const info = await stat(resultPath)
    if (!info?.isFile() || info.nlink !== 1n || info.size > limits.maxResultBytes || await real(resultPath) !== resultPath) {
      return fail('OUTPUT_QC_FAILED')
    }
    const records: unknown = JSON.parse(await readFile(resultPath, { encoding: 'utf8', signal }))
    const result = resultSpec.safeParse(records)
    if (!result.success || result.data.rows.length !== parsed.data.matched) return fail('OUTPUT_QC_FAILED')
    return { status: 'ok' as const, ...result.data }
  }

  private async stage() {
    const stage = await mkdtemp(join(tmpdir(), name + '-'))
    try {
      await mkdir(join(stage, 'input'), { mode: 0o700 })
      await mkdir(join(stage, 'result'), { mode: 0o700 })
      return stage
    } catch (error) {
      await this.remove(stage)
      throw error
    }
  }

  private async remove(path: string) {
    await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear Maki staging') })
  }

  async preflight() {
    const root = this.config.workspaceRoot
    if (await real(root) !== root || !(await stat(root))?.isDirectory()) return fail('PATH_DENIED')

    const registryRoot = this.config.registryRoot
    if (registryRoot && (await real(registryRoot) !== registryRoot || !(await stat(registryRoot))?.isDirectory())) {
      return fail('REGISTRY_UNAVAILABLE')
    }
    const stage = await this.stage()
    try {
      const reply = await this.worker(stage, AbortSignal.timeout(limits.timeoutMs), true)
      if (reply.status !== 'ready') return fail('BACKEND_UNAVAILABLE')
      return { python: reply.python }
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }

  async dispose() {
    this.lifetime.abort()
    await this.pending?.catch(() => undefined)
  }

  async execute(request: Request | SymbolRequest, exec: ToolRunContext, backend: Backend) {
    if (this.uncertain) return fail('OUTCOME_UNKNOWN')
    if (this.pending) return fail('BUSY')
    const call = this.summarize(request, exec, backend)
    this.pending = call
    try { return await call } finally { delete this.pending }
  }

  private async summarize(request: Request | SymbolRequest, exec: ToolRunContext, backend: Backend) {
    const root = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || exec.agent.id !== session.id || session.header.cwd !== root) return fail('PATH_DENIED')
    const authorize = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== root || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    authorize()
    const approved = 'input' in request ? this.config.inputs.find(entry => entry.path === request.input) : undefined
    if ('input' in request && !approved) return fail('PATH_DENIED')
    const parent = join(root, 'runs')
    const target = basename(request.output)
    const parentIdentity = await stat(parent)
    if (!parentIdentity?.isDirectory() || await real(parent) !== parent) return fail('PATH_DENIED')
    if (await stat(join(parent, target))) return fail('OUTPUT_CONFLICT')
    const timeout = AbortSignal.timeout(limits.timeoutMs)
    const signal = AbortSignal.any([timeout, exec.signal, this.lifetime.signal])
    let stage: string | undefined
    try {
      if (!('input' in request)) {
        const { result, products } = await this.resolveSymbols(request, exec, signal)
        await this.publish(parent, parentIdentity, target, products, signal, authorize)
        if (signal.aborted) throw new MapAssetsError('OUTPUT_COMMITTED', result.receiptRef)
        return result
      }
      if (!approved) return fail('PATH_DENIED')
      stage = await this.stage()
      const startedAt = new Date().toISOString()
      const sourcePath = join(root, approved.path)
      const entry = await snapshot(sourcePath, approved.sha256, join(stage, 'input', 'maki.tgz'), signal)
      if (Number(entry.size) !== source.bytes) return fail('INPUT_CHANGED')
      const selection = request.symbols?.toSorted() ?? null
      await writeFile(join(stage, 'input', 'request.json'), jsonBytes({ symbols: selection }), { flag: 'wx', mode: 0o400, signal })
      const reply = await this.worker(stage, signal)
      if (reply.status !== 'ok' || reply.rows.length !== (selection?.length ?? source.count)) return fail('OUTPUT_QC_FAILED')
      if (reply.rows.some((row, index) => (reply.rows[index - 1]?.id ?? '') >= row.id
        || (selection && row.id !== selection[index]))) return fail('OUTPUT_QC_FAILED')

      const result = join(stage, 'result')
      const readProduct = async (filename: string, max: number, expected: string) => {
        const path = join(result, filename)
        const info = await stat(path)
        if (!info?.isFile() || info.nlink !== 1n || info.size > max || await real(path) !== path) return fail('OUTPUT_QC_FAILED')
        const bytes = await readFile(path, { signal })
        if (bytes.length !== Number(info.size) || sha(bytes) !== expected) return fail('OUTPUT_QC_FAILED')
        return bytes
      }
      const products: Record<string, Buffer> = {}
      for (const item of reply.rows) {
        const filename = item.id + '.svg'
        products[filename] = await readProduct(filename, limits.maxSvgBytes, item.sha256)
        if (products[filename].length !== item.bytes) return fail('OUTPUT_QC_FAILED')
      }
      products['LICENSE.txt'] = await readProduct('LICENSE.txt', limits.maxLicenseBytes, source.licenseSha256)

      const { output } = request
      const summary = {
        schema_id: 'gis-harness/maki-import-result@1.0', collection: source.package, version: source.version,
        license: source.license, availableSymbols: source.count, importedSymbols: reply.rows.length,
        symbols: reply.rows.map(row => row.id), width: source.width, height: source.height,
        manifestRef: output + '/manifest.json', licenseRef: output + '/LICENSE.txt', receiptRef: output + '/receipt.json',
        standardStatus: 'UNASSESSED',
      }
      products['manifest.json'] = jsonBytes({
        ...summary, schema_id: 'gis-harness/maki-asset-manifest@1.0',
        source: { ...source, ref: request.input },
        assets: reply.rows.map(row => ({
          ...row, ref: output + '/' + row.id + '.svg', sourceUri: source.sourceBase + row.id + '.svg',
          revision: source.revision, author: source.author, license: source.license, licenseRef: source.licenseRef,
          redistribution: source.redistribution, format: 'image/svg+xml', width: source.width, height: source.height,
          formatRef: 'https://www.w3.org/TR/SVG11/paths.html', standardRef: null, jurisdiction: null,
        })),
      })
      const receipt = jsonBytes({
        schema_id: 'gis-harness/maki-import-receipt@1.0', plugin: name, pluginVersion: '0.1.0', tool,
        callId: String(exec.callId), sessionId: String(session.id), parameters: request,
        input: { ...source, ref: request.input },
        method: { id: 'maki-8.2.0-static-path-svg@1.0', license: 'Pinned package metadata and license SHA-256',
          svg: 'SVG namespace, 15 px viewport, one static path, original bytes' },
        backend: { ...backend, variant: profile.variant, reader: 'CPython tarfile and XML' },
        execution: { state: 'completed', exitCode: 0, startedAt, verifiedAt: new Date().toISOString(), limits,
          taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null,
          attemptId: process.env.GIS_TASK_ATTEMPT_ID ?? null },
        qc: { engineering: 'PASS', statutoryStandard: 'UNASSESSED' },
        outputs: Object.fromEntries(Object.entries(products).map(([file, bytes]) => [file, { bytes: bytes.length, sha256: sha(bytes) }])),
      })
      await this.publish(parent, parentIdentity, target, { ...products, 'receipt.json': receipt }, signal, async () => {
        authorize()
        const current = await stat(sourcePath)
        if (!current || !sameFile(current, entry) || await real(sourcePath) !== sourcePath) fail('INPUT_CHANGED')
      })
      if (signal.aborted) throw new MapAssetsError('OUTPUT_COMMITTED', summary.receiptRef)
      const bytes = products['manifest.json']
      return { ...summary, output: { path: summary.manifestRef, sha256: sha(bytes), sizeBytes: bytes.length } }
    } catch (error) {
      if (SandboxError.requiresInspection(error)) {
        this.uncertain = true
        throw error
      }
      if (error instanceof MapAssetsError) throw error
      if (signal.aborted) return fail(timeout.aborted && !exec.signal.aborted && !this.lifetime.signal.aborted ? 'TIMEOUT' : 'CANCELLED')
      return fail('OUTPUT_QC_FAILED')
    } finally {
      if (stage && !this.uncertain) await this.remove(stage)
    }
  }

  private async resolveSymbols(request: SymbolRequest, exec: ToolRunContext, signal: AbortSignal) {
    signal.throwIfAborted()
    const workflow = exec.toolSet && 'gisWorkflow' in exec.toolSet ? exec.toolSet.gisWorkflow : undefined
    const selection = resolveSymbolPin(request.assetSnapshotDigest, workflow)
    if (!selection) return fail('ASSET_SNAPSHOT_DRIFT')
    let { pin } = selection
    const registryRoot = selection.builtinOnly ? undefined : this.config.registryRoot
    let selected = emptySnapshot
    if (registryRoot) {
      const service = this.ctx.get('gisAssetRegistry')
      if (!service) return fail('REGISTRY_UNAVAILABLE')
      try {
        const active = pin === undefined ? await service.registry.getActiveSnapshot() : undefined
        pin = active?.assetSnapshotDigest ?? pin
        if (!pin) return fail('ASSET_SNAPSHOT_DRIFT')
        signal.throwIfAborted()
        const resolver = await service.openSnapshot(pin)
        selected = active ?? await service.registry.verifySnapshot(resolver.assetSnapshotDigest)
        if (resolver.assetSnapshotDigest !== selected.assetSnapshotDigest) return fail('ASSET_SNAPSHOT_DRIFT')
      } catch (error) {
        signal.throwIfAborted()
        throw new MapAssetsError('ASSET_SNAPSHOT_DRIFT', undefined, { cause: error })
      }
    }
    if (pin && pin !== selected.assetSnapshotDigest) return fail('ASSET_SNAPSHOT_DRIFT')
    const rows = selectSvgSymbols(selected, request.symbols)
    if (!rows) return fail('UNKNOWN_SYMBOL')
    if (rows.some(row => row.bytes < 1 || row.bytes > limits.maxSvgBytes)) return fail('BUDGET_EXCEEDED')
    const { assetSnapshotDigest, activePacks } = selected
    const index = jsonBytes({ schemaVersion: selected.schemaVersion, assetSnapshotDigest, activePacks })
    const payload = jsonBytes({ assetSnapshotDigest, symbols: rows.map(row => row.id) })
    const inputs = rows.flatMap((row, i) => row.packId === null ? [] : [{
      path: ['snapshots', assetSnapshotDigest, 'assets', row.packId, row.path].join('/'),
      name: `symbol-${i}.svg`, maxBytes: row.bytes, sha256: row.sha256, exactBytes: true,
    }])
    const bytes = rows.reduce((total, row) => total + row.bytes, 0)
    const products = await withSandbox({
      root: this.config.workspaceRoot, ...(registryRoot && { sourceRoot: registryRoot }),
      worker: join(app, 'backend.py'), resources: [join(app, 'backend-profile.json'), join(app, 'symbol_worker.py')],
      inputs, inputBytes: bytes + payload.length + index.length, stdoutBytes: limits.maxReplyBytes,
      outputBytes: bytes + limits.maxSymbolResultBytes, image: 'gis-oci-cpu',
    }, signal, async (job) => {
      await job.prepare('snapshot.json', index)
      await job.prepare('symbol-request.json', payload)
      const { stdout, outputs } = await job.run({}, ['--resolve-symbols'])
      const status = symbolReply.safeParse(JSON.parse(stdout))
      if (!status.success) return fail('OUTPUT_QC_FAILED')
      if (status.data.status === 'error') return fail(status.data.code)
      if (status.data.assetSnapshotDigest !== assetSnapshotDigest) return fail('ASSET_SNAPSHOT_DRIFT')
      if (status.data.matched !== rows.length || Object.keys(outputs).length !== rows.length + 1
        || !outputs['records.json'] || outputs['records.json'].bytes > limits.maxSymbolResultBytes) return fail('OUTPUT_QC_FAILED')
      await job.readback()
      const records: unknown = JSON.parse(await readFile(join(job.output, 'records.json'), { encoding: 'utf8', signal }))
      if (!isDeepStrictEqual(records, { assetSnapshotDigest, rows })) return fail('OUTPUT_QC_FAILED')
      const products: Record<string, Buffer> = {}
      for (const [i, row] of rows.entries()) {
        const filename = `symbol-${i}.svg`
        const output = outputs[filename]
        if (!output || output.sha256 !== row.sha256 || output.bytes !== row.bytes) return fail('OUTPUT_QC_FAILED')
        const data = await readFile(join(job.output, filename), { signal })
        if (data.length !== row.bytes || sha(data) !== row.sha256) return fail('OUTPUT_QC_FAILED')
        products[filename] = data
      }
      return products
    }).catch((error: unknown) => {
      if (error instanceof SandboxError && error.code === 'INPUT_CHANGED') {
        throw new MapAssetsError('ASSET_SNAPSHOT_DRIFT', undefined, { cause: error })
      }
      throw error
    })
    const directory = request.output
    const manifest = {
      schema_id: 'gis-harness/svg-symbol-manifest@1.0', assetSnapshotDigest,
      assets: rows.map((row, i) => ({ ...row, ref: `${directory}/symbol-${i}.svg` })),
      importedSymbols: rows.length, activePackCount: activePacks.length,
      manifestRef: directory + '/manifest.json', receiptRef: directory + '/receipt.json',
    }
    const manifestBytes = jsonBytes(manifest)
    const output = { path: manifest.manifestRef, sha256: sha(manifestBytes), sizeBytes: manifestBytes.length, mediaType: 'application/json' }
    const verifiedFacts = [
      { name: 'importedSymbols', value: rows.length, unit: 'symbols', definition: 'Published static SVG symbols' },
      { name: 'activePackCount', value: activePacks.length, unit: 'packs', definition: 'Active packs in the verified snapshot' },
    ].map(f => ({ ...f, formulaVersion: '1', sourceField: f.name, readbackHash: output.sha256 }))
    const result = {
      ...manifest, output, success: true as const, tool: symbolTool, plugin: name, pluginVersion: '0.1.0',
      callId: String(exec.callId), sessionId: String(exec.agent?.session.id), receiptVersion: 'gis.receipt.v2' as const,
      execution: { state: 'completed', exitCode: 0 }, qc: { status: 'PASSED', readbackPassed: true },
      verifiedFacts, deliveryCard: verifiedFacts.map(f => `${f.name}=${f.value} ${f.unit} (${f.definition})`).join('\n'),
    }
    products['manifest.json'] = manifestBytes
    products['receipt.json'] = jsonBytes({ ...result,
      outputs: Object.fromEntries(Object.entries(products).map(([file, data]) => [file, { bytes: data.length, sha256: sha(data) }])),
    })
    return { result, products }
  }

  private async publish(parent: string, approved: BigIntStats, output: string, products: Record<string, Buffer>,
    signal: AbortSignal, verify: () => void | Promise<void>) {
    await publishArtifacts(parent, output, products, signal, verify, approved)
  }
}

/**
 * Probe the pinned SVG worker and register the archive and snapshot tools. Disposal awaits the current operation.
 * @param ctx - Native DSH services required by the adapter.
 * @param config Deployment workspace and archive approvals.
 * @returns A promise that resolves after registration or rejects an invalid deployment.
 */
export async function apply(ctx: Context, config: Config) {

  const verified = configSpec.safeParse(config)
  if (!verified.success) return fail('INVALID_REQUEST')
  const runner = new Runner(ctx, verified.data)
  const backend = await runner.preflight()
  const registration = defineTool({
    name: tool,
    description: 'Import selected or all static SVG symbols from a verified Mapbox Maki 8.2.0 archive with a license and receipt.',
    parameters: {
      input: { type: 'string', required: true, description: 'Approved original Maki 8.2.0 NPM archive under assets' },
      symbols: { type: 'array', items: { type: 'string' }, description: 'Symbol identifiers without .svg. Omit to import the full collection' },
      output: { type: 'string', required: true, description: 'A new runs/name in the Session workspace' },
    },
    output: { schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute(args, exec) {
      const request = requestSpec.safeParse(args)
      if (!request.success) return fail('INVALID_REQUEST')
      return runner.execute(request.data, exec, backend)
    },
  })
  const symbols = defineTool({
    name: symbolTool,
    description: 'Resolve and publish static SVG symbols from active asset packs and builtin defaults.',
    parameters: {
      symbols: { type: 'array', items: { type: 'string' }, required: true,
        description: 'SVG IDs without .svg. Use pack:path for a specific pack or @builtin:path for a builtin.' },
      assetSnapshotDigest: { type: 'string', description: 'Full asset snapshot SHA-256. Omit for the active snapshot unless the workflow pins one.' },
      output: { type: 'string', required: true, description: 'A new runs/name in the Session workspace' },
    },
    output: { schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute(args, exec) {
      const request = symbolRequestSpec.safeParse(args)
      if (!request.success) return fail('INVALID_SYMBOL_REQUEST')
      return runner.execute(request.data, exec, backend)
    },
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(registration)
    const unregisterSymbols = ctx.tools.register(symbols)
    return async () => { unregisterSymbols(); unregister(); await runner.dispose() }
  })
}
