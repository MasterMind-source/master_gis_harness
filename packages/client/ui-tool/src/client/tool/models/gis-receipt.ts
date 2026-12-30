/** Read user-facing facts from recorded GIS results. */
import type { LocaleKeysOf } from '@deepseek-ai/dsh-client-ui-slots'
import { pathPartsOf } from '@deepseek-ai/dsh-util-workspace-path'
import { detailRecord, nonempty } from './detail-model-shared.ts'

type GisKey = LocaleKeysOf<'gisTool'>
type Receipt = Record<string, unknown>

function record(value: unknown): Receipt {
  return detailRecord(value) ? value : {}
}

function records(value: unknown): Receipt[] {
  return Array.isArray(value) ? value.filter(detailRecord) : []
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function count(value: unknown): value is number {
  return finite(value) && Number.isSafeInteger(value) && value >= 0
}

const receiptStatuses = {
  STAGED: 'status.STAGED',
  UNAVAILABLE: 'status.UNAVAILABLE',
  STALE_SNAPSHOT: 'status.STALE_SNAPSHOT',
  STEP_REQUIRED: 'status.STEP_REQUIRED',
  draft: 'status.draft',
  awaiting_approval: 'status.awaiting_approval',
  approved: 'status.ready',
  ready: 'status.ready',
  running: 'status.runningWorkflow',
  queued: 'status.queued',
  paused: 'status.paused',
  cancelled: 'status.cancelled',
  completed: 'status.completed',
  failed: 'status.failed',
} as const satisfies Record<string, GisKey>

const fields = [
  'returned', 'total', 'featureCount', 'pairs', 'unmatched', 'layerCount', 'selectedFeatureCount',
  'placedLabelCount', 'pageCount', 'fileCount', 'sizeBytes', 'completedNodes', 'totalNodes',
  'artifactCount', 'completed', 'reused', 'skipped', 'failed', 'aborted', 'scriptMetricRows',
  'sampleCount', 'accuracy', 'macroF1', 'miou', 'f1', 'rmse', 'mae', 'pearsonR',
  'areaM2', 'basinCells', 'width', 'height', 'crs',
] as const

/**
 * Read bounded summary fields from the GIS receipts used in the chat stream.
 * @param result - Parsed recorded result.
 * @returns Localizable result facts, paths, and any recorded operation status.
 */
export function gisReceiptSummary(result: Receipt): {
  facts: { label: GisKey; value: string }[]
  paths: string[]
  status: GisKey | undefined
} {
  const readback = record(result.readback)
  const output = record(result.output)
  const manifest = record(result.manifest)
  const metrics = record(result.metrics)
  const counts = record(readback.counts ?? result.counts)
  const values = new Map<string, unknown>()
  for (const fact of records(result.verifiedFacts)) {
    if (nonempty(fact.name) && finite(fact.value)) values.set(fact.name, fact.value)
  }
  for (const source of [metrics, output, manifest, record(result.grid), record(result.area), readback, counts, result]) {
    for (const [key, value] of Object.entries(source)) {
      if (finite(value) || nonempty(value)) values.set(key, value)
    }
  }
  const aliases = {
    featureCount: output.featureCount ?? output.count ?? metrics.output_rows,
    unmatched: metrics.unmatched_a,
    pageCount: Array.isArray(manifest.pages) ? manifest.pages.length : undefined,
    fileCount: Array.isArray(manifest.files) ? manifest.files.length : undefined,
    skipped: counts.skipped_business_error,
  }
  for (const [key, value] of Object.entries(aliases)) {
    if (finite(value) && !values.has(key)) values.set(key, value)
  }
  const facts = fields.flatMap((key) => {
    const value = key === 'crs' && typeof output.crsAuthority === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,15}:[0-9]{1,9}$/.test(output.crsAuthority)
      ? output.crsAuthority : values.get(key)
    if ((key === 'completedNodes' || key === 'totalNodes') && !count(value)) return []
    return (key === 'crs' ? nonempty(value) : finite(value)) ? [{ label: `field.${key}` as const, value: String(value) }] : []
  }).slice(0, 10)
  const paths = [...new Set([
    output.path, result.path,
    ...records(result.outputs).slice(0, 3).map(row => row.path),
    ...records(result.items).slice(0, 3).map(row => row.path),
    result.outputDir,
  ].filter(nonempty))].slice(0, 3)

  const run = record(readback.run)
  const state = result.status ?? run.state ?? readback.state ?? result.state
  const status: GisKey | undefined = result.success === false || result.ok === false ? 'status.error'
    : (readback.queued === true || run.queued === true) ? 'status.queued'
      : typeof state === 'string' && Object.hasOwn(receiptStatuses, state)
        ? receiptStatuses[state as keyof typeof receiptStatuses] : undefined
  return { facts, paths, status }
}

const fanOutFields = ['total', 'completed', 'succeeded', 'reused', 'skipped', 'failed', 'aborted', 'running', 'pending'] as const

function fanOutFacts(value: unknown) {
  const progress = record(value)
  const total = progress.total
  return fanOutFields.flatMap((key) => {
    const value = progress[key]
    return count(value) && (!count(total) || value <= total) ? [{ label: `fanOut.${key}` as const, value }] : []
  })
}

function recordedDuration(receipt: Receipt): unknown {
  if (receipt.verified === false || receipt.dirty === true) return undefined
  const verified = receipt.verifiedFacts
  const facts = Array.isArray(verified) ? verified : record(verified).facts ?? verified
  const entries = records(facts).filter(fact => fact.name === 'durationMs')
  if (entries.length > 0) {
    const [entry] = entries
    return entries.length === 1 && (entry?.unit === undefined || entry.unit === 'ms') ? entry?.value : undefined
  }
  const sandbox = record(receipt.sandbox)
  return record(facts).durationMs ?? receipt.elapsedMs ?? receipt.durationMs
    ?? (sandbox.readback_verified === true ? sandbox.durationMs : undefined)
}

/**
 * Read stage, recorded timing, and blockers from a settled receipt. Fan-out rows carry sample counts for their own node.
 * @param result - Parsed recorded result.
 * @returns Displayable evidence when the receipt contains it.
 */
export function gisExecutionReadback(result: Receipt): {
  stage: string | undefined
  elapsedMs: number | undefined
  blocker: string | undefined
  fanOut: { nodeId: string | undefined; facts: ReturnType<typeof fanOutFacts> }[]
} {
  const readback = record(result.readback)
  const run = record(readback.run)
  const stage = readback.stage ?? result.stage
  const duration = recordedDuration(readback) ?? recordedDuration(run) ?? recordedDuration(result)
  const diagnostic = record(readback.diagnostic ?? result.diagnostic)
  const error = readback.error ?? run.error ?? result.error
  const blocker = [
    readback.blockerReason, result.blockerReason,
    diagnostic.summary, diagnostic.message, diagnostic.remediation, diagnostic.code,
    record(error).message, record(error).code, error,
  ].find(nonempty)
  const summary = fanOutFacts(readback.fanOutProgress ?? result.fanOutProgress)
  const fanOut = summary.length > 0 ? [{ nodeId: undefined, facts: summary }]
    : records(readback.nodes ?? result.nodes).flatMap((node) => {
      const facts = fanOutFacts(node.fanOutProgress)
      return nonempty(node.nodeId) && facts.length > 0 ? [{ nodeId: node.nodeId, facts }] : []
    })
  return {
    stage: nonempty(stage) ? stage : undefined,
    elapsedMs: finite(duration) && duration >= 0 ? duration : undefined,
    blocker,
    fanOut,
  }
}

const stopReasons = ['passed', 'no_improvement', 'max_rounds_reached', 'no_whitelisted_adjustment'] as const
const edges = ['top', 'right', 'bottom', 'left'] as const

interface VisualQa {
  selectedRound: 1 | 2 | 3
  lastAttemptedRound: number
  stopReason: typeof stopReasons[number]
  rounds: {
    round: number
    blankRatio: number
    edgeClipRatio: number
    clippedEdges: (typeof edges[number])[]
    contrastRatio: number
    labelOverlapRate: number
  }[]
  file: 'layout.png' | 'atlas-preview.png'
  pngPath: string | undefined
}

function isStopReason(value: unknown): value is typeof stopReasons[number] {
  return stopReasons.some(reason => value === reason)
}

function isEdge(value: unknown): value is typeof edges[number] {
  return edges.some(edge => value === edge)
}

function unitRatio(value: unknown): value is number {
  return finite(value) && value >= 0 && value <= 1
}

/**
 * Read the production manifest's QA rounds and selected PNG.
 * @param result - Parsed map.produce_cartography receipt.
 * @returns Renderable QA data, or undefined for an absent or malformed QA record.
 */
export function visualQaReadback(result: Receipt): VisualQa | undefined {
  const qa = record(record(result.manifest).visualQa)
  const artifact = record(qa.selectedArtifact)
  const { maxRounds, selectedRound, stopReason } = qa
  const { file, sha256, bytes } = artifact
  if ((maxRounds !== 1 && maxRounds !== 2 && maxRounds !== 3)
    || (selectedRound !== 1 && selectedRound !== 2 && selectedRound !== 3)
    || !isStopReason(stopReason) || (file !== 'layout.png' && file !== 'atlas-preview.png')
    || !nonempty(sha256) || !/^[a-f0-9]{64}$/u.test(sha256) || !finite(bytes) || !Number.isSafeInteger(bytes) || bytes <= 0
    || !Array.isArray(qa.rounds) || qa.rounds.length > maxRounds
    || qa.rounds.length < selectedRound) return

  const rounds = []
  for (const [index, entry] of qa.rounds.entries()) {
    if (!detailRecord(entry) || entry.round !== index + 1 || !nonempty(entry.pngSha256)
      || !/^[a-f0-9]{64}$/u.test(entry.pngSha256)
      || (entry.round === selectedRound && entry.pngSha256 !== sha256)) return
    const { blankRatio, edgeClipRatio, clippedEdges, contrastRatio, labelOverlapRate } = record(entry.metrics)
    if (!unitRatio(blankRatio) || !unitRatio(edgeClipRatio) || !unitRatio(labelOverlapRate)
      || !finite(contrastRatio) || contrastRatio < 1 || contrastRatio > 21
      || !Array.isArray(clippedEdges) || clippedEdges.length > edges.length || !clippedEdges.every(isEdge)) return
    rounds.push({ round: entry.round, blankRatio, edgeClipRatio, clippedEdges, contrastRatio, labelOverlapRate })
  }
  const lastAttemptedRound = rounds.at(-1)?.round
  if (lastAttemptedRound === undefined || (selectedRound !== lastAttemptedRound) !== (stopReason === 'no_improvement')) return

  const path = record(result.output).path
  const manifestPath = typeof path === 'string' ? pathPartsOf(path) : undefined
  // The producer publishes the selected PNG next to the recorded production manifest.
  const pngPath = manifestPath?.name === 'production.json' ? manifestPath.directory + file : undefined
  return { selectedRound, lastAttemptedRound, stopReason, rounds, file, pngPath }
}

const capabilityReasons = {
  active: 'cap.active',
  deferred: 'cap.activation',
  pack_inactive: 'cap.packInactive',
  preset_required: 'cap.presetRequired',
  selected: 'cap.selectedPack',
  policy_forbidden: 'cap.forbidden',
  policy_denied: 'cap.forbidden',
  dev_authorization_required: 'cap.authorization',
  dev_auth_required: 'cap.authorization',
  unobserved: 'cap.unknown',
  not_probed: 'cap.notProbed',
  runtime_unavailable: 'cap.unavailable',
  unavailable: 'cap.unavailable',
  ambiguous: 'cap.ambiguous',
  missing: 'cap.missing',
} as const satisfies Record<string, GisKey>

const capabilityActions = {
  use: 'cap.use',
  activate_next_step: 'cap.tools',
  switch_pack_and_restart: 'cap.launcher',
  select_preset_before_first_turn: 'cap.presets',
  check_exact_tool: 'cap.checkExact',
  respect_policy: 'cap.policy',
  request_separate_dev_authorization: 'cap.dev',
  refresh_discovery: 'cap.refresh',
  run_doctor: 'cap.doctor',
  check_runtime: 'cap.runtime',
  request_creation_mode: 'cap.creation',
} as const satisfies Record<string, GisKey>

function lookup<T extends GisKey>(labels: Record<string, T>, key: unknown): T | undefined {
  return typeof key === 'string' && Object.hasOwn(labels, key) ? labels[key] : undefined
}

function legacyCapabilityLabel(row: Receipt): GisKey | undefined {
  switch (row.status) {
    case 'available': return row.mode === 'activation' ? 'cap.activation' : 'cap.active'
    case 'forbidden': return row.reason === 'separate-authorization' ? 'cap.authorization' : 'cap.forbidden'
    case 'unknown': return 'cap.unknown'
    case 'unavailable': return 'cap.unavailable'
    case 'missing': return 'cap.missing'
    default: return undefined
  }
}

/**
 * Summarize exact capability gaps and the two recorded tool lists.
 * @param result - Parsed discovery or thematic tool-selection result.
 * @returns Guidance paired by request position and capability, with status readback for older receipts.
 */
export function capabilityReadback(result: Receipt): {
  admitted: string[] | undefined
  active: string[] | undefined
  candidates: string[]
  gaps: {
    capability: string
    label: GisKey
    nextAction: (typeof capabilityActions)[keyof typeof capabilityActions] | undefined
    recommendedPacks: string[]
    recommendedPresets: string[]
    blocker: string | undefined
  }[]
} {
  const list = (value: unknown): string[] | undefined => Array.isArray(value) ? value.filter(nonempty) : undefined
  const candidates = records(result.candidateCapabilities).map(row => row.id).filter(nonempty)
  const guidance: unknown[] = Array.isArray(result.capabilityGuidance) ? result.capabilityGuidance : []
  const requests: unknown[] = Array.isArray(result.capabilityGaps) ? result.capabilityGaps : []
  const gaps = requests.flatMap((row, index) => {
    if (!detailRecord(row) || !nonempty(row.capability)) return []
    const legacyLabel = legacyCapabilityLabel(row)
    if (!legacyLabel) return []
    const advice = record(guidance[index])
    const reason = lookup(capabilityReasons, advice.reasonCode)
    const matched = advice.capability === row.capability && reason !== undefined
      && (row.status === 'missing') === (advice.reasonCode === 'missing')
      && (row.status === 'missing') === (advice.nextAction === 'request_creation_mode')
    const runtime = record(row.runtime)
    const label = matched ? reason : legacyLabel
    return [{
      capability: row.capability,
      label,
      nextAction: matched ? lookup(capabilityActions, advice.nextAction) : undefined,
      recommendedPacks: matched
        ? [...new Set((list(advice.recommendedPacks) ?? []).filter(id => /^gis-pack-[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(id)))]
        : [],
      recommendedPresets: matched ? [...new Set(list(advice.recommendedPresets))] : [],
      blocker: label === 'cap.unavailable' || label === 'cap.notProbed'
        ? [runtime.remediation, runtime.reasonCode].find(nonempty) : undefined,
    }]
  })
  return {
    admitted: list(result.admittedTools),
    active: result.status === 'STAGED' ? list(result.active) : undefined,
    candidates: [...new Set(candidates)],
    gaps: [...new Map(gaps.map(row => [row.capability, row])).values()],
  }
}
