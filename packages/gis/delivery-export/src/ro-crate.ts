/** Lightweight research archive export from the trusted Host workflow ledger. */
import {
  CsvTableError, csvTableRecords, isSensitiveWorkflowKey, redactWorkflowDimensions, redactWorkflowFields, redactWorkflowItemKey,
  scientificDataFormat, type DagReceiptBundle, type DagReceiptStep,
} from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { withSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'
import { createReadStream } from 'node:fs'
import { extname, join } from 'node:path'
import { z } from 'zod'
import { checkSourcePath, deliverDag, type DeliveryInput } from './delivery.ts'
import type { EngineeringDeliveryRequest } from './engineering.ts'
import type { Config } from './index.ts'
import { deliveryOperation } from './operation.ts'
import { archivePlan, type ArchiveDocument } from './packing.ts'
import { ExportError, object, prepareDagRunDelivery } from './receipt.ts'
import { externalIdentity } from './research-source.ts'
import { crateMetadata, crateReceipts, roCrateMetadata, type ExternalData } from './ro-crate-metadata.ts'

const version = 'ro-crate-v1'
const mib = 2 ** 20
const archiveLimits = { memberBytes: 8 * mib, archiveBytes: 32 * mib,
  documentBytes: mib / 2, overheadBytes: 2 * mib + 65536, requestBytes: 4 * mib }
const maxFiles = 64
const maxReferences = 4096
const shaPattern = /^[a-f0-9]{64}$/
const light = new Map(Object.entries({
  png: 'image/png', svg: 'image/svg+xml', pdf: 'application/pdf', csv: 'text/csv', tsv: 'text/tab-separated-values',
  json: 'application/json', md: 'text/markdown', txt: 'text/plain',
}))
const heavy = new Map(Object.entries({
  tif: 'image/tiff', tiff: 'image/tiff',
  gpkg: 'application/geopackage+sqlite3', parquet: 'application/vnd.apache.parquet', geojson: 'application/geo+json',
}))
const quality = new Set(['map.compliance_check', 'dataset.schema_validate', 'vector.topology.validate', 'three_d.tiles.validate'])
type ResearchItem = DeliveryInput & { size: number | undefined; mediaType: string; source: { path: string; receiptDigest: string } }
type Reference = Omit<ExternalData, 'sha256' | 'sizeBytes' | 'evidence'> & { sha256?: string; sizeBytes?: number }

function checkDocument(payload: string) {
  if (Buffer.byteLength(payload) > archiveLimits.documentBytes) {
    throw new ExportError('MANIFEST_LIMIT', 'keep each research document and inline reduction within 512 KiB')
  }
}

function checkArchiveSize(members: readonly { packagePath: string; sizeBytes: number }[]) {
  // ZIP_STORED uses a local header, a central directory entry and two copies of each member name.
  const bytes = members.reduce((total, member) => total + member.sizeBytes + 76 + 2 * Buffer.byteLength(member.packagePath), 22)
  if (bytes > archiveLimits.archiveBytes) {
    throw new ExportError('OPERATION_LIMIT', 'keep the complete research ZIP within 32 MiB')
  }
}

/** Workflow batch summary rendered by the scheduler's JSON and CSV formatters. */
export interface ResearchBatchSummary {
  /** UTF-8 JSON from workflowBatchSummaryJson. */
  readonly json: string
  /** UTF-8 CSV from workflowBatchSummaryCsv for the same Host summary. */
  readonly csv: string
}

/** Host run, workspace grant and optional batch report for a research archive. */
export interface ResearchRoCrateRequest<S extends DagReceiptStep> extends EngineeringDeliveryRequest<S> {
  /** Trusted Host batch summary for this completed run and revision. */
  readonly batchSummary?: ResearchBatchSummary
}

/** Verified archive, metadata descriptor and measured member fingerprints after publication. */
export type ResearchRoCrateResult = Awaited<ReturnType<typeof runResearchRoCrate>>

const extension = (path: string) => extname(path).slice(1).toLowerCase()
const heavyMediaType = (path: string) => scientificDataFormat(path)?.mediaType ?? heavy.get(extension(path))

function category(ext: string, tool: string | null) {
  if (ext === 'png' || ext === 'svg' || ext === 'pdf') return tool === 'map.statistics.chart' ? 'charts' : undefined
  if (ext === 'md' || ext === 'txt' || (ext === 'json' && tool !== null && quality.has(tool))) return 'reports'
  return 'tables'
}

function *boundFiles(root: unknown): Generator<{ path: string; sha256?: string; sizeBytes?: number }> {
  const pending = [root]
  while (pending.length) {
    const item = pending.pop()
    if (typeof item === 'string' && heavyMediaType(item)) {
      yield { path: item }
    } else if (Array.isArray(item)) {
      for (const value of item) pending.push(value)
    } else if (item && typeof item === 'object') {
      const { path, sha256, sizeBytes } = object(item)
      if (typeof path === 'string' && (heavyMediaType(path) || typeof sha256 === 'string')) {
        if ((sha256 !== undefined && (typeof sha256 !== 'string' || !shaPattern.test(sha256))) ||
          (sizeBytes !== undefined && sizeBytes !== null &&
            (typeof sizeBytes !== 'number' || !Number.isSafeInteger(sizeBytes) || sizeBytes <= 0))) {
          throw new ExportError('RO_CRATE_EXTERNAL', 'check external data evidence in the workflow receipts')
        }
        yield { path, ...(typeof sha256 === 'string' && { sha256 }), ...(typeof sizeBytes === 'number' && { sizeBytes }) }
      } else {
        for (const [key, value] of Object.entries(item)) {
          if (key !== 'csv' || typeof value !== 'string') pending.push(value)
        }
      }
    }
  }
}

function addReference(references: Map<string, Reference>, candidate: Pick<Reference, 'path' | 'sha256' | 'sizeBytes'>,
  digest: string, role: 'producedBy' | 'usedBy') {
  const { path, sha256, sizeBytes } = candidate
  checkSourcePath(path)
  const mediaType = heavyMediaType(path) ?? light.get(extension(path))
  if (mediaType === undefined) throw new ExportError('DAG_FORMAT', 'use an approved data format')
  const ref = references.get(path) ?? { path, mediaType, producedBy: new Set<string>(), usedBy: new Set<string>() }
  if ((ref.sha256 !== undefined && sha256 !== undefined && ref.sha256 !== sha256) ||
    (ref.sizeBytes !== undefined && sizeBytes !== undefined && ref.sizeBytes !== sizeBytes) || sizeBytes === 0) {
    throw new ExportError('DAG_ARTIFACT_MISMATCH', 'check the recorded external data identities')
  }
  if (sha256 !== undefined) ref.sha256 = sha256
  if (sizeBytes !== undefined) ref.sizeBytes = sizeBytes
  ref[role].add(digest)
  references.set(path, ref)
  if (references.size > maxReferences) throw new ExportError('MANIFEST_LIMIT', 'reduce the referenced datasets')
}

function privateBindingNodes(definition: DagReceiptBundle<DagReceiptStep>['dagDefinition']) {
  const downstream = new Map<string, string[]>()
  for (const { fromNodeId, toNodeId } of definition?.edges ?? []) {
    const nodes = downstream.get(fromNodeId) ?? []
    nodes.push(toNodeId)
    downstream.set(fromNodeId, nodes)
  }
  const pending = (definition?.nodes ?? []).filter(({ kind, params }) =>
    kind === 'input' && Object.values(object(object(params.batch).sources)).some(source =>
      Object.values(object(object(source).inputs)).some(field => typeof field === 'string' && isSensitiveWorkflowKey(field))))
    .map(({ nodeId }) => nodeId)
  const affected = new Set<string>()
  for (const id of pending) {
    if (affected.has(id)) continue
    affected.add(id)
    pending.push(...(downstream.get(id) ?? []))
  }
  return affected
}

function portableReceipt(step: DagReceiptStep, privateBindings: boolean, hasDefinition: boolean) {
  const original = object(step.metadata)
  const { inputBindings, ...other } = original
  const metadata = redactWorkflowFields(hasDefinition ? original : other)
  if (!hasDefinition && inputBindings !== undefined) {
    // Only artifact records and execution-time file evidence can locate data for legacy receipts.
    metadata.inputBindings = '[redacted]'
  }
  if (privateBindings) {
    // Historical edge bindings can rename a slot again. Keep only the names when their source used credentials.
    if (metadata.inputBindings !== undefined) {
      metadata.inputBindings = Object.fromEntries(Object.keys(object(metadata.inputBindings)).map(port => [port, '[redacted]']))
    }
    delete metadata.inputFiles
  }
  return { itemKey: redactWorkflowItemKey(step.itemKey), ...(step.metadata !== undefined && { metadata }) }
}

const batchSummaryReport = z.looseObject({
  rows: z.array(z.looseObject({ itemKey: z.string(), dimensions: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])) })),
})

function portableSummaryCsv(csv: string): string {
  const records = [...csvTableRecords(csv)]
  const header = records[0]?.cells
  const keyIndex = header?.indexOf('itemKey') ?? -1
  const dimensionsIndex = header?.indexOf('dimensions') ?? -1
  if (keyIndex < 0 || dimensionsIndex < 0) throw new ExportError('ZIP_INVALID')
  let changed = false
  for (const { cells } of records.slice(1)) {
    for (const index of [keyIndex, dimensionsIndex]) {
      const value = cells[index] ?? ''
      const portable = redactWorkflowItemKey(value)
      changed ||= portable !== value
      cells[index] = portable
    }
  }
  return changed ? records.map(({ cells }) => cells.map(cell => '"' + cell.replaceAll('"', '""') + '"').join(','))
    .join('\r\n') + '\r\n' : csv
}

function summaryDocuments(summary: ResearchBatchSummary | undefined): ArchiveDocument[] {
  if (!summary) return []
  checkDocument(summary.json)
  checkDocument(summary.csv)
  try {
    const report = batchSummaryReport.parse(JSON.parse(summary.json))
    let changed = false
    const rows: typeof report.rows = []
    for (const row of report.rows) {
      const itemKey = redactWorkflowItemKey(row.itemKey)
      const dimensions = redactWorkflowDimensions(row.dimensions)
      changed ||= itemKey !== row.itemKey || Object.entries(row.dimensions).some(([key, value]) => dimensions[key] !== value)
      rows.push({ ...row, itemKey, dimensions })
    }
    return [
      { packagePath: 'tables/batch-summary.json', mediaType: 'application/json', role: 'batch-summary',
        payload: changed ? JSON.stringify({ ...report, rows }, null, 2) + '\n' : summary.json },
      { packagePath: 'tables/batch-summary.csv', mediaType: 'text/csv', role: 'batch-summary', payload: portableSummaryCsv(summary.csv) },
    ]
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof CsvTableError || error instanceof z.ZodError) {
      throw new ExportError('ZIP_INVALID', 'regenerate the Host batch summary')
    }
    throw error
  }
}

/** Export a lightweight RO-Crate 1.1 ZIP for a completed workflow.
 * Reductions and their source references use frozen receipt evidence.
 * Limit refusal leaves the destination absent. The ZIP allows 64 members and 32 MiB.
 * Each generated document and inline reduction is limited to 512 KiB.
 * Legacy receipts without a DAG definition expose file evidence separately from redacted input bindings.
 * @param ctx - Host file and sandbox policy providers.
 * @param settings - Local delivery configuration.
 * @param request - Host run, scheduler verifier, Session, destination and optional batch summary.
 * @returns Archive and member fingerprints after exclusive publication.
 */
export function exportResearchRoCrate<S extends DagReceiptStep>(
  ctx: Context, settings: Config, request: ResearchRoCrateRequest<S>,
): Promise<ResearchRoCrateResult> {
  return runResearchRoCrate(ctx, settings, request, withSandbox)
}

/** Run a research archive transaction with the provided ZIP worker runner.
 * @param ctx - Host file and policy providers.
 * @param settings - Local delivery configuration.
 * @param request - Authorized export request.
 * @param runSandbox - Worker transaction and exclusive publisher.
 * @returns Archive, RO-Crate descriptor and member fingerprints.
 */
export async function runResearchRoCrate<S extends DagReceiptStep>(
  ctx: Context, settings: Config, request: ResearchRoCrateRequest<S>, runSandbox: typeof withSandbox,
) {
  const { host, session, runId, verifyStep, output, batchSummary } = request
  const { config, start } = deliveryOperation(ctx, settings)
  const operation = start(session, request.signal)
  operation.policy()
  const prepared = prepareDagRunDelivery(host, session.id, runId, verifyStep, operation.signal)
  const { bundle } = prepared
  const { dagDefinition } = bundle
  let hasReductions = false
  for (const step of bundle.receipts) {
    operation.tick()
    const reduce = object(object(step.metadata).reduce)
    if (reduce.outputs === undefined) continue
    hasReductions = true
    checkDocument(JSON.stringify(reduce.outputs))
  }
  const privateBindings = privateBindingNodes(dagDefinition)
  // Archived digests still identify the checked Host receipts when their fields are redacted.
  const portable = {
    ...bundle,
    ...(dagDefinition && { dagDefinition: {
      ...dagDefinition, nodes: dagDefinition.nodes.map(node => ({ ...node, params: redactWorkflowFields(node.params) })),
    } }),
    receipts: bundle.receipts.map((step) => {
      const { batchSource } = object(step.metadata)
      const affected = privateBindings.has(step.stepId) || (typeof batchSource === 'string' && privateBindings.has(batchSource))
      return { ...step, ...portableReceipt(step, affected, dagDefinition !== undefined) }
    }),
  }
  const documents = [...summaryDocuments(batchSummary), {
    packagePath: crateReceipts, mediaType: 'application/json', role: 'dag-receipts', payload: JSON.stringify(portable) + '\n',
  }]
  for (const doc of documents) checkDocument(doc.payload)
  const items: ResearchItem[] = []
  const index = new Map<string, number>()
  const references = new Map<string, Reference>()
  for (const step of bundle.receipts) {
    operation.tick()
    for (const file of step.outputArtifacts) {
      checkSourcePath(file.path)
      const ext = extension(file.path)
      const mediaType = light.get(ext)
      const folder = mediaType && category(ext, step.toolName)
      if (!folder || !mediaType) {
        const { path, sha256, sizeBytes } = file
        addReference(references, { path, sha256, ...(sizeBytes !== null && { sizeBytes }) }, step.receiptDigest, 'producedBy')
        continue
      }
      if (items.length + documents.length + 1 >= maxFiles) {
        throw new ExportError('DAG_FILE_COUNT', 'keep the research ZIP within 64 files including generated documents')
      }
      if (index.has(file.path)) throw new ExportError('DUPLICATE', 'give each archived output a distinct path')
      const serial = String(items.length + 1).padStart(3, '0')
      index.set(file.path, items.length)
      items.push({ path: file.path, sha256: file.sha256, size: file.sizeBytes ?? undefined, mediaType,
        source: { path: file.path, receiptDigest: step.receiptDigest }, packagePath: folder + '/artifact-' + serial + '.' + ext })
    }
  }
  checkArchiveSize([
    ...items.map(item => ({ packagePath: item.packagePath, sizeBytes: item.size ?? 0 })),
    ...documents.map(doc => ({ packagePath: doc.packagePath, sizeBytes: Buffer.byteLength(doc.payload) })),
    { packagePath: crateMetadata, sizeBytes: 0 },
  ])
  const nodes = new Map(portable.dagDefinition?.nodes.map(node => [node.nodeId, node]))
  for (const step of portable.receipts) {
    const metadata = object(step.metadata)
    const node = nodes.get(step.stepId)
    const literals = node?.inputPorts.filter(port => port !== 'csv' || typeof node.params[port] !== 'string')
      .map(port => node.params[port])
    for (const file of boundFiles([literals, metadata.inputBindings, metadata.inputFiles])) {
      operation.tick()
      const slot = index.get(file.path)
      const included = slot === undefined ? undefined : items[slot]
      if (included) {
        if ((file.sha256 !== undefined && included.sha256 !== file.sha256) ||
          (file.sizeBytes !== undefined && included.size !== undefined && file.sizeBytes !== included.size)) {
          throw new ExportError('DAG_ARTIFACT_MISMATCH')
        }
      } else addReference(references, file, step.receiptDigest, 'usedBy')
    }
  }
  if (hasReductions && [...references.values()].some(file => file.sha256 === undefined || file.sizeBytes === undefined)) {
    throw new ExportError('RO_CRATE_EXTERNAL', 'supply frozen digest and size evidence for each referenced dataset')
  }
  return deliverDag(ctx, config, {
    ...operation, items, output, archiveLimits, current: prepared.current,
    async plan(entries, task) {
      const external: ExternalData[] = []
      for (const file of references.values()) {
        const identity = await externalIdentity(operation.scope.workspaceRoot, file, () => {
          operation.tick()
          task.signal.throwIfAborted()
        })
        external.push({ ...file, ...identity })
      }
      const members = entries.map(({ packagePath, mediaType, source, sha256, sizeBytes }) =>
        ({ packagePath, mediaType, source, sha256, sizeBytes }))
      const plan = archivePlan(version, members, documents, crateMetadata,
        files => roCrateMetadata(portable, files, external, new Date().toISOString()), 'application/ld+json')
      checkDocument(plan.manifest)
      checkArchiveSize(plan.expected)
      const checked = await prepared.measure(({ path }, _step, signal) => {
        const slot = index.get(path)
        if (slot === undefined) throw new ExportError('DAG_ARTIFACT_MISMATCH')
        return createReadStream(join(task.input, `member-${slot}`), { signal, highWaterMark: 65536 })
      }, task.signal, (file, step) => {
        const slot = index.get(file.path)
        return slot !== undefined && items[slot]?.source.receiptDigest === step.receiptDigest
      })
      for (const [i, { source, sha256, sizeBytes }] of members.entries()) {
        const actual = checked.artifacts[i]
        if (!actual || actual.path !== source.path || actual.receiptDigest !== source.receiptDigest ||
          actual.sizeBytes !== sizeBytes || actual.sha256 !== sha256) {
          throw new ExportError('DAG_ARTIFACT_MISMATCH')
        }
      }
      prepared.current()
      return plan
    },
  }, runSandbox)
}
