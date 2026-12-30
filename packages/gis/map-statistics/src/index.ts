/** Publish statistical charts and thematic legends for the Session workspace. */
import { SandboxError, pinnedPath, runStaged, publishArtifacts } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session'

import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import schema from '@deepseek-ai/schemastery'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import profile from './backend-profile.json' with { type: 'json' }

import { chartParameters, chartRequest, runPattern, type ChartRequest, type ChartSource } from './chart-contract.ts'
import { renderChart } from './chart-runner.ts'
import { chartSourceBytes, ChartSourceError, sourceChart } from './chart-source.ts'
import { classifyAreas } from './classification.ts'
import { readNumericColumn } from './geojson.ts'
import { prepareCartographyOutput } from './output-parent.ts'
import { classifyNumericSeries, classificationLimits, classificationMethods, ClassificationError } from './thematic.ts'

export { readNumericColumn } from './geojson.ts'
export { prepareCartographyOutput } from './output-parent.ts'
export { classifyNumericSeries, classificationMethods, ClassificationError } from './thematic.ts'
export type { ClassificationMethod, ThematicClass } from './thematic.ts'

export const name = 'gis-map-statistics'
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const tool = 'map.statistics.area_legend'
const thematicTool = 'map.statistics.classify'
const chartTool = 'map.statistics.chart'
const vectorPattern = /^assets\/(?:[a-z0-9][a-z0-9_.-]{0,79}\/){0,5}[a-z0-9][a-z0-9_.-]{0,79}\.geojson$/iu
const vectorBytes = 16 * 2 ** 20
const app = dirname(fileURLToPath(import.meta.url))
const { limits, source } = profile
const sourcePattern = /^assets\/(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\/){0,5}2024_Gaz_state_national\.zip$/u
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const jsonBytes = (value: object) => Buffer.from(JSON.stringify(value) + '\n')
const real = (path: string) => realpath(path).catch(() => undefined)
const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameFile = (a: BigIntStats, b: BigIntStats) => sameInode(a, b)
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

const messages = {
  BACKEND_UNAVAILABLE: 'Provide the pinned local CPython and Bubblewrap runtime.',
  BACKEND_FAILED: 'The isolated Census Gazetteer reader failed.',
  PATH_DENIED: 'Use an authorized input and a writable Session runs directory.',
  INVALID_REQUEST: 'Supply the approved Gazetteer, ALAND or AWATER, 2 to 12 classes and a new runs directory.',
  INPUT_CHANGED: 'Restore the expected input and verify its SHA-256 before retrying.',
  INPUT_FORMAT: 'Use the original Census 2024 State Gazetteer with complete area fields and unique GEOIDs.',
  BUDGET_EXCEEDED: 'The input falls outside the declared resource budget.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The staged legend failed readback.',
  BUSY: 'Wait for the active operation to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  INVALID_VECTOR: 'Supply an approved GeoJSON FeatureCollection and a numeric property column.',
  INVALID_CHART: 'Check the chart observations, labels, requested formats and destination.',
  CHART_FONT_REQUIRED: 'No chart published. Use an approved renderer with fonts covering all labels (Noto Sans CJK for Chinese), or retry with equivalent supported labels and preserve the original wording in the report.',
  CHART_SCIPY_REQUIRED: 'Gaussian KDE for nonconstant residuals requires SciPy. Select the offline scientific OCI runtime.',
  CHART_QC_FAILED: 'The staged chart failed readback. Check the metadata and requested formats.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
type ErrorCode = keyof typeof messages
class MapStatisticsError extends Error {
  constructor(readonly code: ErrorCode, detail?: string, options?: ErrorOptions) {
    super(code + ': ' + messages[code] + (detail ? ' ' + detail : ''), options)
  }
}
function fail(code: ErrorCode): never { throw new MapStatisticsError(code) }

const approval = z.union([
  z.strictObject({ path: z.string().regex(sourcePattern), sha256: z.literal(source.sha256) }),
  z.strictObject({ path: z.string().regex(vectorPattern), sha256: z.string().regex(/^[a-f0-9]{64}$/u) }),
])
const configSpec = z.strictObject({
  workspaceRoot: z.string().refine(path => isAbsolute(path) && path === resolve(path) && path !== '/'),
  inputs: z.array(approval).max(32).default([]),
}).refine(config => new Set(config.inputs.map(value => value.path)).size === config.inputs.length)

/** Workspace and optional SHA-256 approvals for Census and GeoJSON files. */
export interface Config {
  /** Canonical absolute path of the authorized Session workspace. */
  workspaceRoot: string
  /** Approved Census archives and GeoJSON datasets. */
  inputs?: {
    /** Workspace-relative source under assets/. */
    path: string
    /** Lowercase SHA-256 of the approved file bytes. */
    sha256: string
  }[]
}
export const Config: schema<Config> = schema.object({
  workspaceRoot: schema.string().required(),
  inputs: schema.array(schema.object({ path: schema.string().required(), sha256: schema.string().required() })),
})
const requestSpec = z.strictObject({
  input: z.string().regex(sourcePattern), output: z.string().regex(runPattern),
  field: z.enum(['ALAND', 'AWATER']), classCount: z.number().int().min(2).max(limits.maxClasses),
})
type Request = z.infer<typeof requestSpec>
const thematicOptions = {
  method: z.enum(classificationMethods), k: z.int().min(1).max(classificationLimits.classes),
  nodata: z.number().optional(), output: z.string().regex(runPattern),
}
const thematicSpec = z.union([
  z.strictObject({ ...thematicOptions, values: z.array(z.number().nullable()).max(classificationLimits.observations) }),
  z.strictObject({ ...thematicOptions, input: z.string().regex(vectorPattern), field: z.string().min(1).max(256) }),
])
type ThematicRequest = z.infer<typeof thematicSpec>
const area = z.number().int().min(0).max(limits.maxAreaM2)
const row = z.strictObject({
  geoid: z.string().regex(/^\d{2}$/u), usps: z.string().regex(/^[A-Z]{2}$/u),
  name: z.string().regex(/^[A-Za-z][A-Za-z '.-]{0,59}$/u), ALAND: area, AWATER: area,
})
const workerReply = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), python: z.literal(profile.python) }),
  z.strictObject({
    status: z.literal('error'), code: z.enum(['BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'BUDGET_EXCEEDED', 'INPUT_FORMAT']),
  }),
  z.strictObject({ status: z.literal('ok'), matched: z.literal(source.count) }),
])
const resultSpec = z.strictObject({ rows: z.array(row).length(source.count) })
type Backend = { python: string }

async function stat(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

const readFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

async function openChartDirectory(path: string) {
  const directoryFlags = readFlags | constants.O_DIRECTORY
  let parent = await open('/', directoryFlags)
  try {
    for (const part of path.split('/').filter(Boolean)) {
      const previous = parent
      parent = await open(join('/proc/self/fd', String(previous.fd), part), directoryFlags)
      await previous.close()
    }
    return parent
  } catch (error) {
    await parent.close()
    throw error
  }
}

async function openChartSource(path: string) {
  const parent = await openChartDirectory(dirname(path))
  try {
    return await open(join('/proc/self/fd', String(parent.fd), basename(path)), readFlags)
  } finally { await parent.close() }
}

async function readSnapshot(path: string, expectedHash: string | undefined, signal: AbortSignal, maxBytes: number,
  openFile = (path: string) => open(path, readFlags)) {
  signal.throwIfAborted()
  const entry = await stat(path)
  if (!entry?.isFile() || entry.nlink !== 1n || await real(path) !== path) return fail('PATH_DENIED')
  if (entry.size < 1n || entry.size > maxBytes) return fail('BUDGET_EXCEEDED')
  const file = await openFile(path).catch(() => fail('PATH_DENIED'))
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
    const sha256 = sha(bytes)
    if ((expectedHash !== undefined && sha256 !== expectedHash) ||
        !sameFile(entry, await file.stat({ bigint: true })) || await pinnedPath(file, path) !== path) return fail('INPUT_CHANGED')
    return { bytes, entry, sha256 }
  } finally { await file.close() }
}

async function snapshot(path: string, expectedHash: string, target: string, signal: AbortSignal, maxBytes: number = limits.maxInputBytes) {
  const { bytes, entry } = await readSnapshot(path, expectedHash, signal, maxBytes)
  await writeFile(target, bytes, { flag: 'wx', mode: 0o400, signal })
  return entry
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
    await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear map-statistics staging') })
  }

  async preflight() {
    const root = this.config.workspaceRoot
    if (await real(root) !== root || !(await stat(root))?.isDirectory()) return fail('PATH_DENIED')

    if (!this.config.inputs.some(entry => sourcePattern.test(entry.path))) return undefined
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

  async execute(request: Request | ThematicRequest | ChartRequest, exec: ToolRunContext, backend?: Backend) {
    if (this.uncertain) return fail('OUTCOME_UNKNOWN')
    if (this.pending) return fail('BUSY')
    const call = this.summarize(request, exec, backend)
    this.pending = call
    try { return await call } finally { delete this.pending }
  }

  private async summarize(request: Request | ThematicRequest | ChartRequest, exec: ToolRunContext, backend?: Backend) {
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
    const isChart = 'chart' in request || 'source' in request
    const chartParent = () => {
      try {
        return prepareCartographyOutput(root, request.output)
      } catch (error) {
        if (error instanceof SandboxError && error.code === 'OUTPUT_EXISTS') return fail('OUTPUT_CONFLICT')
        return fail('PATH_DENIED')
      }
    }
    using chartOutput = isChart && process.platform === 'linux' ? chartParent() : undefined
    const parentIdentity = await stat(parent)
    if (!parentIdentity?.isDirectory() || await real(parent) !== parent) return fail('PATH_DENIED')
    if (await stat(join(parent, target))) return fail('OUTPUT_CONFLICT')
    const timeout = AbortSignal.timeout(limits.timeoutMs)
    const signal = AbortSignal.any([timeout, exec.signal, this.lifetime.signal])
    const stage = await this.stage()
    try {
      if (isChart) {
        const resolved = 'source' in request ? await this.resolveChartSource(root, request.source, signal) : { chart: request.chart }
        const rendered = await renderChart({ ...request, ...resolved }, join(app, 'chart-worker.py'), stage, signal)
        if ('error' in rendered) return fail(rendered.error)
        const { metadata, chartMetadata, outputs, products } = rendered
        const { n, metrics, groups, method } = metadata.summary
        const { sourceArtifact } = metadata
        const result = {
          schema_id: 'gis-harness/statistical-chart-receipt@1.0', plugin: name, tool: chartTool,
          callId: String(exec.callId), sessionId: String(session.id),
          chartType: metadata.chartType, title: metadata.title, chartMetadata, outputs,
          summary: { n, ...(metrics && { metrics }), ...(groups && { groups }), ...(method && { method }) },
          inputSha256: metadata.inputSha256,
          ...(sourceArtifact && { sourceArtifact }),
          renderer: { ...metadata.renderer, ...rendered.execution, network: 'none' },
          qc: { status: 'PASSED', readbackPassed: true }, receiptRef: request.output + '/receipt.json',
        }
        await this.publish(root, parentIdentity, request.output, { ...products, 'receipt.json': jsonBytes(result) }, signal, async () => {
          authorize()
          if ('recheck' in resolved) await resolved.recheck()
          chartOutput?.verify()
        })
        if (signal.aborted) throw new MapStatisticsError('OUTPUT_COMMITTED', result.receiptRef)
        return result
      }
      if ('method' in request) {
        let values: readonly (number | null)[]
        let inputSha256: string
        let recheck: (() => Promise<void>) | undefined
        if ('values' in request) {
          values = request.values
          inputSha256 = sha(Buffer.from(JSON.stringify(values)))
        } else {
          if (!approved) return fail('PATH_DENIED')
          const path = join(root, approved.path)
          const local = join(stage, 'input', 'layer.geojson')
          const entry = await snapshot(path, approved.sha256, local, signal, vectorBytes)
          inputSha256 = approved.sha256
          let geojson: unknown
          const bytes = await readFile(local, { signal })
          if (sha(bytes) !== inputSha256) return fail('INPUT_CHANGED')
          try { geojson = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
          catch (error) {
            throw new MapStatisticsError('INVALID_VECTOR', undefined, { cause: error })
          }
          values = readNumericColumn(geojson, request.field)
          recheck = async () => {
            const current = await stat(path)
            if (!current || !sameFile(current, entry) || await real(path) !== path) fail('INPUT_CHANGED')
          }
        }
        signal.throwIfAborted()
        const { method, k, nodata, output: directory } = request
        const { assignments, ...legend } = classifyNumericSeries(values, { method, k, ...(nodata !== undefined && { nodata }) })
        const summary = { schema_id: 'gis-harness/thematic-legend@1.0', ...legend, inputSha256,
          ...(nodata !== undefined && { nodata }),
          ...('field' in request && { input: request.input, field: request.field }),
          legendRef: directory + '/legend.json', tableRef: directory + '/assignments.tsv', receiptRef: directory + '/receipt.json',
        }
        const legendBytes = jsonBytes(summary)
        const tableBytes = Buffer.from('ROW_INDEX\tCLASS_INDEX\n' +
          assignments.map((value, i) => `${i + 1}\t${value ?? ''}\n`).join(''))
        const output = { path: summary.legendRef, sha256: sha(legendBytes), sizeBytes: legendBytes.length, mediaType: 'application/json' }
        const facts = [
          ['validCount', summary.validCount, 'observations', 'Finite observations classified'],
          ['missingCount', summary.missingCount, 'observations', 'Observations excluded'],
          ['actualClasses', summary.actualClasses, 'classes', 'Published intervals'],
          ...(summary.gvf === undefined ? [] : [['gvf', summary.gvf, '1', 'Fraction of variance explained by Fisher–Jenks']] as const),
        ] as const
        const verifiedFacts = facts.map(([name, value, unit, definition]) =>
          ({ name, value, unit, definition, formulaVersion: '1', sourceField: name, readbackHash: output.sha256 }))
        const result = {
          ...summary, output, success: true as const, plugin: name, pluginVersion: '0.1.0', tool: thematicTool,
          callId: String(exec.callId), sessionId: String(session.id), receiptVersion: 'gis.receipt.v2' as const,
          execution: { state: 'completed', exitCode: 0 }, qc: { status: 'PASSED', readbackPassed: true },
          verifiedFacts, deliveryCard: verifiedFacts.map(f => `${f.name}=${f.value} ${f.unit} (${f.definition})`).join('\n'),
        }
        await this.publish(root, parentIdentity, request.output, {
          'legend.json': legendBytes, 'assignments.tsv': tableBytes,
          'receipt.json': jsonBytes({ ...result, outputs: {
            'legend.json': { bytes: legendBytes.length, sha256: output.sha256 },
            'assignments.tsv': { bytes: tableBytes.length, sha256: sha(tableBytes) },
          } }),
        }, signal, async () => { authorize(); await recheck?.() })
        if (signal.aborted) throw new MapStatisticsError('OUTPUT_COMMITTED', summary.receiptRef)
        return result
      }
      if (!backend || !approved) return fail('PATH_DENIED')
      const startedAt = new Date().toISOString()
      const sourcePath = join(root, approved.path)
      const entry = await snapshot(sourcePath, approved.sha256, join(stage, 'input', 'gazetteer.zip'), signal)
      if (Number(entry.size) !== source.bytes) return fail('INPUT_CHANGED')
      const reply = await this.worker(stage, signal)
      if (reply.status !== 'ok' || reply.rows.some((row, index) => (reply.rows[index - 1]?.geoid ?? '') >= row.geoid)
        || new Set(reply.rows.map(row => row.usps)).size !== source.count) return fail('OUTPUT_QC_FAILED')
      const { output, field, classCount } = request
      const { assignments, classes, minimumM2, maximumM2, areaSumM2 } = classifyAreas(reply.rows, field, classCount)
      if (classes.reduce((total, item) => total + item.count, 0) !== reply.rows.length
        || classes.reduce((total, item) => total + item.areaSumM2, 0) !== areaSumM2) return fail('OUTPUT_QC_FAILED')
      const summary = {
        schema_id: 'gis-harness/census-area-legend@1.0', dataset: source.dataset, version: source.version, field,
        method: 'EQUAL_INTERVAL', unit: 'm2', displayUnit: 'km2', requestedClasses: classCount, actualClasses: classes.length,
        recordCount: reply.rows.length, minimumM2, maximumM2, areaSumM2, classes,
        legendRef: output + '/legend.json', tableRef: output + '/assignments.tsv', receiptRef: output + '/receipt.json',
        scienceStatus: 'NOT_ASSESSED',
      }
      const header = 'GEOID\tUSPS\tNAME\tALAND_M2\tAWATER_M2\tCLASS_INDEX'
      const rows = assignments.map(row => [row.geoid, row.usps, row.name, row.ALAND, row.AWATER, row.classIndex].join('\t'))
      const products = {
        'legend.json': jsonBytes(summary), 'assignments.tsv': Buffer.from([header, ...rows].join('\n') + '\n'),
      }
      const receipt = jsonBytes({
        schema_id: 'gis-harness/census-area-legend-receipt@1.0', plugin: name, pluginVersion: '0.1.0', tool,
        callId: String(exec.callId), sessionId: String(session.id), parameters: request,
        input: { ...source, ref: request.input },
        method: { id: 'exact-equal-interval-area@1.0', bounds: 'Lower inclusive, upper exclusive except the final upper bound',
          missing: 'Reject incomplete source records', equalValues: 'Keep equal values together; constant data yields one class',
          precision: 'Rational thresholds in m2 and display labels in km2 rounded half up to three decimals' },
        backend: { ...backend, variant: profile.variant, reader: 'CPython zipfile and csv', classifier: 'Node.js BigInt' },
        execution: { state: 'completed', exitCode: 0, startedAt, verifiedAt: new Date().toISOString(), limits,
          taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null,
          attemptId: process.env.GIS_TASK_ATTEMPT_ID ?? null },
        qc: { engineering: 'PASS', countsAndArea: 'CONSERVE', scientific: 'NOT_ASSESSED' },
        limitations: [
          'Tabulates published area attributes for thematic map legends',
          'Geometry, significance and measurement accuracy are outside the operation',
        ],
        outputs: Object.fromEntries(Object.entries(products).map(([file, bytes]) => [file, { bytes: bytes.length, sha256: sha(bytes) }])),
      })
      await this.publish(root, parentIdentity, request.output, { ...products, 'receipt.json': receipt }, signal, async () => {
        authorize()
        const current = await stat(sourcePath)
        if (!current || !sameFile(current, entry) || await real(sourcePath) !== sourcePath) fail('INPUT_CHANGED')
      })
      if (signal.aborted) throw new MapStatisticsError('OUTPUT_COMMITTED', summary.receiptRef)
      const bytes = products['legend.json']
      return { ...summary, output: { path: summary.legendRef, sha256: sha(bytes), sizeBytes: bytes.length } }
    } catch (error) {
      if (SandboxError.requiresInspection(error)) {
        this.uncertain = true
        throw error
      }
      if (error instanceof MapStatisticsError || error instanceof ClassificationError || error instanceof ChartSourceError) throw error
      if (signal.aborted) return fail(timeout.aborted && !exec.signal.aborted && !this.lifetime.signal.aborted ? 'TIMEOUT' : 'CANCELLED')
      if (isChart && error instanceof SandboxError && error.code !== 'OUTPUT_QC_FAILED') throw error
      if (isChart) {
        throw new MapStatisticsError('CHART_QC_FAILED', undefined, { cause: error })
      }
      return fail('OUTPUT_QC_FAILED')
    } finally {
      if (!this.uncertain) await this.remove(stage)
    }
  }

  private async resolveChartSource(root: string, source: ChartSource, signal: AbortSignal) {
    const path = join(root, source.path)
    const { bytes, entry, sha256 } = await readSnapshot(path, source.sha256, signal, chartSourceBytes, openChartSource)
    return {
      chart: sourceChart(bytes, source),
      sourceArtifact: { path: source.path, sha256, sizeBytes: bytes.length },
      recheck: async () => {
        const current = await stat(path)
        if (!current || !sameFile(current, entry) || await real(path) !== path) fail('INPUT_CHANGED')
      },
    }
  }

  private async publish(root: string, approved: BigIntStats, output: string, products: Record<string, Buffer>,
    signal: AbortSignal, verify: () => void | Promise<void>) {
    await publishArtifacts(root, output, products, signal, async () => {
      const parent = await stat(dirname(join(root, output)))
      if (parent?.dev !== approved.dev || parent.ino !== approved.ino) throw new SandboxError('PATH_CHANGED')
      await verify()
    })
  }
}

/**
 * Register the statistical chart and legend tools. Disposal awaits the current operation.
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
    description: 'Build an exact equal-interval map legend and a FIPS-keyed area table from the 2024 Census State Gazetteer.',
    parameters: {
      input: { type: 'string', required: true, description: 'Approved original 2024 Census State Gazetteer ZIP under assets' },
      field: {
        type: 'string', enum: ['ALAND', 'AWATER'], required: true, description: 'Published land or water area attribute in square metres',
      },
      classCount: { type: 'number', required: true, description: 'Requested number of equal-width classes, integer from 2 to 12' },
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
  const thematic = defineTool({
    name: thematicTool,
    description: 'Classify a numeric series or an approved GeoJSON property column and publish a thematic legend.',
    parameters: {
      values: {
        type: 'array', items: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        description: 'Numeric series with null for missing observations',
      },
      input: { type: 'string', description: 'Approved GeoJSON FeatureCollection under assets, used with field' },
      field: { type: 'string', description: 'Exact numeric feature property, used with input' },
      method: { type: 'string', enum: classificationMethods, required: true, description: 'Classification method' },
      k: { type: 'integer', required: true, description: 'Requested class count from 1 to 12' },
      nodata: { type: 'number', description: 'Numeric missing-data sentinel' },
      output: { type: 'string', required: true, description: 'A new runs/name in the Session workspace' },
    },
    output: { schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    execute(args, exec) {
      const request = thematicSpec.safeParse(args)
      if (!request.success) throw new ClassificationError('INVALID_REQUEST',
        'Choose values or an approved input and field, a method, 1 to 12 classes and a new runs directory.')
      return runner.execute(request.data, exec)
    },
  })
  const charts = defineTool({
    name: chartTool,
    description: 'Render a statistical chart offline and save verified PNG, SVG or PDF files. If labels lack glyphs, use a CJK-capable renderer or equivalent supported labels.',
    parameters: chartParameters,
    output: { schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      const request = chartRequest.safeParse(args)
      if (!request.success) {
        const issue = request.error.issues[0]
        throw new MapStatisticsError('INVALID_CHART', issue?.path.join('.'))
      }
      return runner.execute(request.data, exec)
    },
    presentCall(args) {
      return { card: 'generic', title: args.title, rawInput: args.output }
    },
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(registration)
    const unregisterThematic = ctx.tools.register(thematic)
    const unregisterCharts = ctx.tools.register(charts)
    return async () => { unregisterCharts(); unregisterThematic(); unregister(); await runner.dispose() }
  })
}
