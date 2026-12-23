/** Verify GIS measurements against producer readback before combining execution projections. */
import {
  emitReceiptV2, gisCapability, matchesReceiptV2, nativeFacts, renderVerifiedFacts, verifiedNativeReceipt, type VerifiedFact,
} from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { canonicalHash, compare } from './canonical.ts'
import { WorkflowExecutionError } from './workflow-error.ts'

type Source = 'content' | 'value'
type Fields = Record<string, unknown>

/** Invocation to which a verified receipt must belong. */
export interface WorkflowFactContext {
  toolName: string
  sessionId: string
  callId: string
  assetSnapshotDigest?: string
  /** Bytes obtained through the Session filesystem for a native result's separate readback. */
  nativeReadback?: Uint8Array
  /** Approved reprojection destination in native and Session-relative form. */
  reprojectOutput?: { absolutePath: string; relativePath: string }
}

const artifact = z.object({
  path: z.string().min(1).refine(path => !/[\\:\0]/u.test(path) && path.split('/').every(part => part && part !== '.' && part !== '..')),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  sizeBytes: z.int().nonnegative().optional(), mediaType: z.string().optional(),
  crs: z.string().optional(), crsWkt: z.string().optional(), layer: z.string().optional(),
  metadata: z.record(z.string(), z.json()).optional(),
})

/** Producer-verified measurements and published file claims. File access still requires reauthorization. */
export interface WorkflowEvidence {
  verified: boolean
  diagnostic?: 'MISSING_VERIFIED_FACTS' | 'INVALID_VERIFIED_FACTS'
  sources: Source[]
  verifiedFacts: (VerifiedFact & { sources: Source[] })[]
  artifacts: z.infer<typeof artifact>[]
  receiptDigests: string[]
}

function record(value: unknown): value is Fields {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function conflict(): never {
  throw new WorkflowExecutionError('CONFLICTING_VERIFIED_FACTS')
}

function cardOf(row: Fields): Fields | undefined {
  if ('verifiedFacts' in row || row.receiptVersion === 'gis.receipt.v2') return row
  if (record(row.evidence) && row.evidence.receiptVersion === 'gis.receipt.v2') return row.evidence
}

function* payloads(value: unknown): Generator<Fields> {
  if (typeof value === 'string') {
    const raw = value.trim()
    if (raw.startsWith('{') || raw.startsWith('[')) {
      let parsed: unknown
      try { parsed = JSON.parse(raw) }
      catch (_notJson) { /* Prose can precede fenced receipts. */ }
      if (parsed !== undefined) {
        yield* payloads(parsed)
        return
      }
    }
    const fences = value.matchAll(/```(?:json)?\s*([\s\S]*?)```/giu)
    for (const [, text] of fences) {
      if (!text) continue
      let parsed: unknown
      try { parsed = JSON.parse(text) }
      catch (_invalidJson) { continue }
      yield* payloads(parsed)
    }
  } else if (Array.isArray(value)) {
    for (const item of value) yield* payloads(item)
  } else if (record(value)) {
    if (cardOf(value)) {
      yield value
      return
    }
    if ('tool' in value || 'output' in value || 'success' in value || 'status' in value || 'error' in value) yield value
    for (const key of ['text', 'json', 'data', 'payload', 'receipt', 'receipts', 'result', 'value', 'structuredContent', 'content']) {
      if (Object.hasOwn(value, key)) yield* payloads(value[key])
    }
  }
}

function outputs(row: Fields): unknown[] {
  const items: unknown[] = []
  if (record(row.output) && 'path' in row.output) {
    const crs = record(row.grid) ? row.grid.crs : undefined
    items.push({ ...(typeof crs === 'string' ? { crs } : {}), ...row.output })
  }
  // Native workbench hashes cover the entire native record. Direct v2 producers
  // bind extra artifact groups only for the flow and basin readbacks.
  const profile = gisCapability(row.tool)?.profile
  const groups = row.workbench || (!row.receiptVersion && gisCapability(row.tool)?.receiptVersion !== 2)
    ? [row.artifacts, row.outputs, row.files]
    : profile === 'flow' || profile === 'basin' ? [row.artifacts] : []
  for (const group of groups) {
    if (Array.isArray(group)) {
      for (const file of group) items.push(file)
    }
    else if (record(group)) items.push(...Object.values(group))
  }
  if (row.tool === 'map.statistics.chart' && row.workbench) items.push(row.chartMetadata)
  const image = record(row.output) ? row.output.image : undefined
  const prepared = record(row.prepared) ? row.prepared : undefined
  return items.map((file) => {
    if (!record(file) || !image || !prepared || file.path !== image) return file
    return { ...file, sizeBytes: file.sizeBytes ?? file.size, crsWkt: prepared.crsWkt ?? undefined }
  })
}

function mutatesSnapshot(tool: string) {
  return tool === 'gis.asset.activate' || tool === 'gis.asset.rollback'
}

function validReceipt(row: Fields, context: WorkflowFactContext): row is Fields & { verifiedFacts: VerifiedFact[] } {
  const owner = gisCapability(context.toolName)
  if (!owner || !Array.isArray(row.verifiedFacts) || !row.verifiedFacts.length) return false
  const identity = { tool: context.toolName, plugin: owner.id, sessionId: context.sessionId, callId: context.callId }
  const dispatch = row.workbench ?? row
  if (!record(dispatch) || Object.entries(identity).some(([key, value]) => dispatch[key] !== value)) return false
  if (mutatesSnapshot(context.toolName)) {
    if (!context.assetSnapshotDigest || context.assetSnapshotDigest === 'none'
      || row.beforeSnapshotDigest !== context.assetSnapshotDigest || typeof row.afterSnapshotDigest !== 'string'
      || row.afterSnapshotDigest !== row.assetSnapshotDigest || row.receiptVersion !== 'gis.receipt.v2') return false
  } else if (context.assetSnapshotDigest && context.assetSnapshotDigest !== 'none' && row.assetSnapshotDigest !== undefined
    && row.assetSnapshotDigest !== context.assetSnapshotDigest) return false
  if (row.receiptVersion === 'gis.receipt.v2') return matchesReceiptV2(row)
  if (row.receiptVersion !== undefined) return false
  const { verifiedFacts, deliveryCard, workbench: _dispatch, ...native } = row
  let expected = nativeFacts(native, identity)
  if (!expected && owner.receiptVersion === 2 && row.workbench === undefined) {
    try { expected = emitReceiptV2(native).verifiedFacts }
    catch (_invalidReadback) { return false }
  }
  return !!expected && isDeepStrictEqual(expected, verifiedFacts)
    && (deliveryCard === undefined || deliveryCard === renderVerifiedFacts(expected))
}

/**
 * Recompute v2 cards and structured measurements, including workbench cards over native values.
 * Reprojection cards may omit PROJ metadata rows. The workflow checks the reported file against its approved destination.
 * @param toolResult - Both projections of one settled tool invocation.
 * @param context - Expected tool and live Session invocation identifiers.
 * @returns Deterministic evidence or an explicit unverified diagnostic.
 * @throws WorkflowExecutionError when either projection contradicts the other.
 */
export function extractVerifiedFacts(toolResult: { content?: unknown; value?: unknown; isError?: boolean },
  context: WorkflowFactContext): WorkflowEvidence {
  const unverified = (diagnostic: NonNullable<WorkflowEvidence['diagnostic']>): WorkflowEvidence =>
    ({ verified: false, diagnostic, sources: [], verifiedFacts: [], artifacts: [], receiptDigests: [] })
  if (toolResult.isError) return unverified('INVALID_VERIFIED_FACTS')
  const facts = new Map<string, WorkflowEvidence['verifiedFacts'][number]>()
  const artifacts = new Map<string, z.infer<typeof artifact>>()
  const digests = new Set<string>()
  const sources = new Set<Source>()
  const claims = new Map<string, unknown>()
  function claim(key: string, value: unknown) {
    if (value === undefined) return
    if (claims.has(key) && !isDeepStrictEqual(claims.get(key), value)) conflict()
    claims.set(key, value)
  }
  let invalid = false
  const rows = (['content', 'value'] as const).flatMap(source =>
    Array.from(payloads(toolResult[source]), row => ({ source, row })))
  if (!rows.some(({ row }) => cardOf(row))) {
    return unverified('MISSING_VERIFIED_FACTS')
  }
  for (const { source, row } of rows) {
    const card = cardOf(row)
    if (card || row.tool === context.toolName) {
      for (const [key, value] of Object.entries(row)) {
        if (key === 'verifiedFacts' || key === 'deliveryCard' || key === 'receiptVersion') continue
        if (key === 'engine' && context.toolName === 'vector.reproject' && record(value) && record(value.operation)) {
          const { databaseMetadata, ...operation } = value.operation
          claim('readback:engine.operation.databaseMetadata', databaseMetadata)
          claim('readback:engine', { ...value, operation })
        } else {
          claim('readback:' + key, value)
        }
      }
    }
    const execution = record(row.execution) ? row.execution : {}
    const failed = [row, execution].some((state) => {
      return state.success === false || state.error !== undefined ||
        (state.exitCode !== undefined && state.exitCode !== 0) ||
        [state.status, state.state].some(value => typeof value === 'string' && /^(failed|error|aborted|cancelled|denied)$/iu.test(value))
    })
    if (failed || row.success === true || card) claim('succeeded', !failed)
    if (failed) invalid = true
    if (!card) continue
    if (Array.isArray(card.verifiedFacts)) {
      for (const fact of card.verifiedFacts) {
        if (record(fact) && typeof fact.name === 'string') claim('metric:' + fact.name, fact)
      }
    }
    const owner = gisCapability(context.toolName)
    const identity = owner ? { tool: context.toolName, plugin: owner.id, sessionId: context.sessionId, callId: context.callId } : undefined
    const native = identity && row.workbench === undefined &&
      (!context.assetSnapshotDigest || context.assetSnapshotDigest === 'none' || row.assetSnapshotDigest === undefined
        || row.assetSnapshotDigest === context.assetSnapshotDigest)
      ? verifiedNativeReceipt(row, identity, context.nativeReadback) : undefined
    const checked = native ?? (card === row && validReceipt(row, context)
      ? { verifiedFacts: row.verifiedFacts, artifacts: outputs(row) } : undefined)
    if (!checked) {
      invalid = true
      continue
    }
    sources.add(source)
    digests.add(canonicalHash(row))
    for (const fact of checked.verifiedFacts) {
      const prior = facts.get(fact.name)
      if (!prior) facts.set(fact.name, { ...fact, sources: [source] })
      else if (!prior.sources.includes(source)) prior.sources.push(source)
    }
    for (const item of checked.artifacts) {
      const destination = context.toolName === 'vector.reproject' ? context.reprojectOutput : undefined
      const fileClaim = destination && record(item) && item.path === destination.absolutePath
        ? { ...item, path: destination.relativePath } : item
      const result = artifact.safeParse(fileClaim)
      if (!result.success || (destination && result.data.path !== destination.relativePath)) {
        invalid = true
        continue
      }
      const file = result.data
      const previous = artifacts.get(file.path)
      if (previous && previous.sha256 !== file.sha256) conflict()
      artifacts.set(file.path, { ...previous, ...file })
    }
  }
  if (mutatesSnapshot(context.toolName) && sources.size !== 2) invalid = true
  if (invalid || !facts.size) return unverified('INVALID_VERIFIED_FACTS')
  return {
    verified: true, sources: [...sources], receiptDigests: [...digests].sort(),
    verifiedFacts: [...facts.values()].sort((a, b) => compare(a.name, b.name)),
    artifacts: [...artifacts.values()].sort((a, b) => compare(a.path, b.path)),
  }
}
