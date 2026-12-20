/** Engineering archive assembly from an authorized Host workflow run. */
import type { DagReceiptArtifact, DagReceiptBundle, DagReceiptStep, DagStepVerifier } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { SandboxError, withSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { extname, join } from 'node:path'
import { checkSourcePath, deliver, type DeliveryInput } from './delivery.ts'
import type { Config } from './index.ts'
import { deliveryOperation, type DeliverySession } from './operation.ts'
import { archivePlan } from './packing.ts'
import { ExportError, prepareDagRunDelivery } from './receipt.ts'

const version = 'engineering-v1'
const maxFiles = 128
const formats = new Map(Object.entries({
  gpkg: 'application/geopackage+sqlite3', tif: 'image/tiff', tiff: 'image/tiff', geojson: 'application/geo+json',
  parquet: 'application/vnd.apache.parquet', csv: 'text/csv', tsv: 'text/tab-separated-values',
  json: 'application/json', md: 'text/markdown', txt: 'text/plain', xml: 'application/xml',
  png: 'image/png', svg: 'image/svg+xml', pdf: 'application/pdf',
}))
const cartography = new Set([
  'map.export_layout', 'map.layout.render', 'map.atlas.export', 'map.produce', 'map.produce_cartography',
  'map.labeling.render', 'map.create_style', 'map.styling.export', 'map.statistics.area_legend',
])
const quality = new Set(['map.compliance_check', 'dataset.schema_validate', 'vector.topology.validate', 'three_d.tiles.validate'])
const visualFormats = new Set(['png', 'svg', 'pdf'])
type Category = 'results' | 'maps' | 'charts' | 'reports'
type EngineeringItem = DeliveryInput & {
  mediaType: string
  category: Category
  source: Pick<DagReceiptStep, 'stepId' | 'itemKey' | 'toolName' | 'receiptDigest'> &
    Pick<DagReceiptArtifact, 'publicationState'> & { recordedPath: string }
}

function category(tool: string | null, extension: string): Category {
  if (tool !== null && quality.has(tool)) return 'reports'
  if (visualFormats.has(extension)) return tool === 'map.statistics.chart' ? 'charts' : 'maps'
  return tool !== null && cartography.has(tool) && ['json', 'tif', 'tiff'].includes(extension) ? 'maps' : 'results'
}

/** Trusted Host inputs to one engineering archive export. */
export interface EngineeringDeliveryRequest<S extends DagReceiptStep> {
  /** Active Session holding the workspace write grant. */
  readonly session: DeliverySession
  /** Workflow service that authorizes the run against its owning Session. */
  readonly host: { exportRunReceipts(sessionId: DeliverySession['id'], runId: string): DagReceiptBundle<S> }
  /** Completed Host run to export. */
  readonly runId: string
  /** Scheduler step receipt verifier. */
  readonly verifyStep: DagStepVerifier<S>
  /** New workspace-relative ZIP leaf. */
  readonly output: string
  /** Caller cancellation. */
  readonly signal: AbortSignal
}

/** Prepare the authorized engineering inputs and a plan that measures their sealed bytes.
 * @param ctx - Host file and policy providers.
 * @param settings - Local delivery configuration.
 * @param request - Completed run and workspace grant.
 * @returns Config and transaction requirements for the shared ZIP writer.
 */
function prepareEngineeringDelivery<S extends DagReceiptStep>(
  ctx: Context, settings: Config, request: EngineeringDeliveryRequest<S>,
) {
  const { host, session, runId, verifyStep, output } = request
  const { config, start } = deliveryOperation(ctx, settings)
  const operation = start(session, request.signal)
  operation.policy()
  const prepared = prepareDagRunDelivery(host, session.id, runId, verifyStep, operation.signal)
  const { receipts, ...run } = prepared.bundle
  const receiptHash = createHash('sha256')
  const items: EngineeringItem[] = []
  const memberIndex = new Map<string, number>()
  for (const step of receipts) {
    operation.tick()
    receiptHash.update(step.receiptDigest)
    const { stepId, itemKey, toolName, receiptDigest } = step
    for (const artifact of step.outputArtifacts) {
      const { path, sizeBytes, sha256, publicationState } = artifact
      checkSourcePath(path)
      const extension = extname(path).slice(1).toLowerCase()
      const mediaType = formats.get(extension)
      if (mediaType === undefined) throw new ExportError('DAG_FORMAT', 'use an approved engineering file format')
      if (items.length >= maxFiles) throw new ExportError('DAG_FILE_COUNT', 'reduce the number of workflow outputs')
      if (memberIndex.has(path)) throw new ExportError('DUPLICATE', 'give each workflow output a distinct path')
      const folder = category(toolName, extension)
      const number = String(items.length + 1).padStart(3, '0')
      memberIndex.set(path, items.length)
      items.push({
        path, size: sizeBytes ?? undefined, sha256, packagePath: `${folder}/artifact-${number}.${extension}`, mediaType,
        category: folder, source: { recordedPath: path, stepId, itemKey, toolName, receiptDigest, publicationState },
      })
    }
  }
  if (items.length === 0) throw new ExportError('DAG_NO_FILES', 'complete a workflow that publishes files')

  const verification = {
    ...run, receiptCount: receipts.length, orderedReceiptDigestsSha256: receiptHash.digest('hex'),
    artifactCount: items.length, byteIntegrity: 'VERIFIED', independentQc: 'NOT_VERIFIED',
  }
  const documents = [{
    packagePath: 'reports/receipt-verification.json', mediaType: 'application/json', role: 'receipt-verification', category: 'reports',
    payload: JSON.stringify(verification) + '\n',
  }]
  return {
    config,
    job: {
      ...operation, output, items, current: prepared.current,
      async plan(entries: readonly (EngineeringItem & { sizeBytes: number })[], task: { input: string; signal: AbortSignal }) {
        const checked = await prepared.measure(({ path }, _step, signal) => {
          const index = memberIndex.get(path)
          if (index === undefined) throw new ExportError('DAG_ARTIFACT_MISMATCH')
          return createReadStream(join(task.input, `member-${index}`), { signal, highWaterMark: 65536 })
        }, task.signal)
        const measured = entries.map(({ packagePath, mediaType, category, source, sizeBytes }, index) => {
          const actual = checked.artifacts[index]
          if (!actual || actual.path !== source.recordedPath || actual.receiptDigest !== source.receiptDigest ||
            actual.sizeBytes !== sizeBytes) throw new ExportError('DAG_ARTIFACT_MISMATCH')
          return { packagePath, mediaType, category, source, sha256: actual.sha256, sizeBytes: actual.sizeBytes }
        })
        prepared.current()
        return archivePlan(version, measured, documents, 'manifest.json', entries => ({
          schemaId: 'gis-harness/delivery-manifest', schemaVersion: 3, version, qc: 'unverified', verification, entries,
        }))
      },
    },
  }
}

/** Publish a completed Host run as a verified engineering ZIP.
 * @param ctx - Host workspace file and sandbox policy providers.
 * @param settings - Local delivery policy.
 * @param request - Host run, scheduler verifier, authorized Session and destination.
 * @returns Published archive and member fingerprints. Failure before commit leaves the destination absent.
 */
export function exportEngineeringDelivery<S extends DagReceiptStep>(
  ctx: Context, settings: Config, request: EngineeringDeliveryRequest<S>,
) {
  return runEngineeringDelivery(ctx, settings, request, withSandbox)
}

/** Run the engineering transaction with a ZIP worker runner.
 * @param ctx - Host file and policy providers.
 * @param settings - Local delivery policy.
 * @param request - Trusted run and authorized destination.
 * @param runSandbox - Worker runner and exclusive publisher.
 * @returns Archive and member fingerprints after publication.
 */
export async function runEngineeringDelivery<S extends DagReceiptStep>(
  ctx: Context, settings: Config, request: EngineeringDeliveryRequest<S>, runSandbox: typeof withSandbox,
) {
  const { config, job } = prepareEngineeringDelivery(ctx, settings, request)
  try {
    return await deliver(ctx, config, job, runSandbox)
  } catch (error) {
    if (error instanceof ExportError) throw error
    if (error instanceof SandboxError && error.code === 'INPUT_CHANGED') {
      throw new ExportError('DAG_ARTIFACT_MISMATCH', 'compare the delivery bytes with the workflow receipt')
    }
    if (error instanceof SandboxError && error.code === 'PROCESS_FAILED') {
      throw new ExportError('ZIP_INVALID', 'check the structure of each engineering source before retrying')
    }
    job.tick()
    throw error
  }
}
