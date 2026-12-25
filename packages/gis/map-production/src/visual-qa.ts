/** Visual QA request limits and readback checks for the atomic cartography receipt. */
import type { InferValue } from '@deepseek-ai/dsh-tools'
import { visualQaReadback } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'

const object = { type: 'object', additionalProperties: false } as const
const rounds = { type: 'integer', enum: [1, 2, 3] } as const
const number = { type: 'number', required: true } as const
const integer = { type: 'integer', required: true } as const
const boolean = { type: 'boolean', required: true } as const
const text = { type: 'string', required: true } as const
const edges = ['top', 'right', 'bottom', 'left'] as const
const modes = ['smart', 'even', 'all'] as const
const maxAtlasPages = 24
const maxAtlasQaBytes = 128 * 1024
const pageCaps = Array.from({ length: maxAtlasPages }, (_, i) => i + 1)

/** Optional automatic QA settings. An omitted limit runs up to three rounds. */
export const visualQaOptions = { ...object, properties: { maxRounds: rounds },
  description: 'Run 1 to 3 visual QA rounds (default 3). Adjustments use pre-approved canvas padding only.',
} as const

/** Atlas sampling options. All-page QA uses the independent page and byte limits. */
export const atlasQaPolicyOptions = { ...object, properties: {
  mode: { type: 'string', enum: modes, default: 'smart' },
  maxPages: { type: 'integer', enum: pageCaps, default: 3 },
}, description: 'Inspect first/middle/last (smart), evenly spaced pages (even), or every page (all). '
  + 'maxPages caps smart and even. All allows up to 24 pages and 128 KiB for Atlas QA previews and the production manifest.',
} as const

const metrics = { ...object, required: true, properties: {
  blankRatio: number,
  edgeClipRatio: number,
  clippedEdges: { type: 'array', required: true, items: { type: 'string', enum: edges } },
  contrastRatio: number,
  labelOverlapRate: number,
} } as const
const artifactSchema = { ...object, required: true, properties: { file: text, sha256: text, bytes: integer } } as const
const atlas = { ...object, properties: {
  mode: { ...text, enum: modes },
  maxPages: integer,
  totalPageCount: integer,
  coverage: { ...object, required: true, properties: { inspectedPageCount: integer, ratio: number, complete: boolean } },
  pages: { type: 'array', required: true, items: { ...object, properties: {
    pageIndex: integer, pageNumber: integer, artifact: artifactSchema, metrics,
  } } },
  passed: boolean,
} } as const

/** Readback metrics, ordered attempts and published selection. */
export const visualQaSchema = { ...object, required: true, properties: {
  maxRounds: { ...rounds, required: true },
  rounds: { type: 'array', required: true, items: { ...object, properties: {
    round: { ...rounds, required: true },
    pngSha256: text,
    metrics,
    adjustments: { ...object, required: true, properties: { canvasPaddingMm: { type: 'integer', enum: [1, 2] } } },
  } } },
  selectedRound: { ...rounds, required: true },
  selectedArtifact: artifactSchema,
  stopReason: { ...text, enum: ['passed', 'no_improvement', 'max_rounds_reached', 'no_whitelisted_adjustment'] },
  atlas,
} } as const

type VisualQa = InferValue<typeof visualQaSchema>
type Artifact = VisualQa['selectedArtifact']
type AtlasPolicy = Required<InferValue<typeof atlasQaPolicyOptions>>
type ObservedFiles = Record<string, { sha256: string; bytes: number }>

/**
 * @param value - Optional tool argument.
 * @returns Resolved sampling policy, or undefined for unsupported options.
 */
export function resolveAtlasQaPolicy(value: unknown): AtlasPolicy | undefined {
  if (value === undefined) return { mode: 'smart', maxPages: 3 }
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => key !== 'mode' && key !== 'maxPages')) return
  const mode = 'mode' in value ? value.mode : 'smart'
  const maxPages = 'maxPages' in value ? value.maxPages : 3
  if ((mode === 'smart' || mode === 'even' || mode === 'all')
    && typeof maxPages === 'number' && pageCaps.includes(maxPages)) return { mode, maxPages }
}

/**
 * @param policy - Approved sampling settings.
 * @param total - Atlas page count.
 * @param projectedBytes - Atlas QA preview bytes and serialized summary bytes.
 * @returns Explicit refusal code when all-page QA cannot run within its limits.
 */
export function atlasQaLimitError(policy: AtlasPolicy, total: number, projectedBytes = 0) {
  if (policy.mode !== 'all') return
  if (total > maxAtlasPages) return 'ATLAS_QA_PAGE_LIMIT'
  if (projectedBytes > maxAtlasQaBytes) return 'ATLAS_QA_BUDGET_EXCEEDED'
}

/**
 * @param total - Atlas page count after checking the export and QA limits.
 * @param policy - Approved sampling settings.
 * @returns Ordered zero-based indices.
 */
export function atlasQaPageIndices(total: number, policy: AtlasPolicy): number[] {
  const count = Math.min(total, policy.maxPages)
  if (policy.mode === 'all') return Array.from({ length: total }, (_, i) => i)
  if (count <= 1) return Array.from({ length: count }, (_, i) => i)
  if (policy.mode === 'smart') return count === 2 ? [0, total - 1] : [0, Math.floor((total - 1) / 2), total - 1]
  return Array.from({ length: count }, (_, i) => Math.floor(i * (total - 1) / (count - 1)))
}

/**
 * @param pageIndex - Zero-based index of an inspected Atlas page.
 * @returns The published PNG filename.
 */
export function atlasQaFilename(pageIndex: number) {
  return pageIndex === 0 ? 'atlas-preview.png' : `atlas-qa-${String(pageIndex + 1).padStart(3, '0')}.png`
}

/**
 * @param qa - Optional Atlas evidence in the production manifest.
 * @param policy - Approved sampling settings.
 * @param total - Number of pages in the verified plan.
 * @param outputs - Sandbox readback identities of the published files.
 * @returns Whether every required page was independently read back.
 */
export function matchesAtlasQa(qa: VisualQa['atlas'], policy: AtlasPolicy, total: number, outputs: ObservedFiles): boolean {
  if (total === 0) return qa === undefined
  return qa !== undefined && qa.mode === policy.mode && qa.maxPages === policy.maxPages && qa.totalPageCount === total
    && visualQaReadback.shape.atlas.unwrap().safeParse(qa).success
    && qa.pages.every(({ pageIndex, artifact }) => {
      const observed = outputs[atlasQaFilename(pageIndex)]
      return observed?.bytes === artifact.bytes && observed.sha256 === artifact.sha256
    })
}

/**
 * @param value - Options from the tool execution boundary.
 * @returns The approved round limit, or undefined for invalid limits or adjustment requests.
 */
export function visualQaRoundLimit(value: unknown): 1 | 2 | 3 | undefined {
  if (value === undefined) return 3
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => key !== 'maxRounds')) return
  const limit = 'maxRounds' in value ? value.maxRounds : 3
  if (limit === 1 || limit === 2 || limit === 3) return limit
}

/**
 * @param qa - Receipt fields already checked against the visual QA schema.
 * @param artifact - Expected PNG with sandbox readback identity.
 * @param maxRounds - Approved round limit.
 * @param allowPadding - Whether the preview comes from a declarative page.
 * @returns Whether attempts, stopping point and selected artifact agree with the approved QA policy.
 */
export function matchesVisualQa(qa: VisualQa, artifact: Artifact, maxRounds: number, allowPadding: boolean): boolean {
  const { rounds, selectedArtifact, selectedRound, stopReason } = qa
  if (qa.maxRounds !== maxRounds || rounds.length < 1 || rounds.length > maxRounds
    || selectedArtifact.file !== artifact.file || selectedArtifact.sha256 !== artifact.sha256
    || selectedArtifact.bytes !== artifact.bytes || selectedArtifact.bytes <= 0) return false

  let best = Infinity
  let selected = 0
  for (const [i, entry] of rounds.entries()) {
    const { blankRatio, edgeClipRatio, clippedEdges, contrastRatio, labelOverlapRate } = entry.metrics
    const previous = rounds[i - 1]
    if (entry.round !== i + 1 || !/^[a-f0-9]{64}$/u.test(entry.pngSha256)
      || [blankRatio, edgeClipRatio, labelOverlapRate].some(ratio => ratio < 0 || ratio > 1)
      || contrastRatio < 1 || contrastRatio > 21
      || clippedEdges.join() !== edges.filter(edge => clippedEdges.includes(edge)).join()
      || (clippedEdges.length === 0) !== (edgeClipRatio === 0)
      || entry.adjustments.canvasPaddingMm !== (previous ? i : undefined)
      || (previous && (!allowPadding || previous.metrics.edgeClipRatio === 0))) return false

    const penalty = Math.max(0, blankRatio - 0.995) + edgeClipRatio
      + Math.max(0, 1.5 - contrastRatio) / 1.5 + labelOverlapRate
    const improved = penalty < best
    if (improved) {
      best = penalty
      selected = entry.round
    }
    if (i < rounds.length - 1 && (!improved || penalty === 0)) return false
  }
  const expected = best === 0 ? 'passed' : selected !== rounds.length ? 'no_improvement'
    : rounds.length === maxRounds ? 'max_rounds_reached' : 'no_whitelisted_adjustment'
  return stopReason === expected && selectedRound === selected
    && rounds[selected - 1]?.pngSha256 === artifact.sha256
}

export { visualQaFacts } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
