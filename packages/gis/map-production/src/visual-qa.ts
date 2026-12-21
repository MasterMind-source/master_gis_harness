/** Visual QA request limits and readback checks for the atomic cartography receipt. */
import type { InferValue } from '@deepseek-ai/dsh-tools'

const object = { type: 'object', additionalProperties: false } as const
const rounds = { type: 'integer', enum: [1, 2, 3] } as const
const number = { type: 'number', required: true } as const
const text = { type: 'string', required: true } as const
const edges = ['top', 'right', 'bottom', 'left'] as const

/** Optional automatic QA settings. An omitted limit runs up to three rounds. */
export const visualQaOptions = { ...object, properties: { maxRounds: rounds },
  description: 'Run 1 to 3 visual QA rounds (default 3). Adjustments use pre-approved canvas padding only.',
} as const

/** Readback metrics, ordered attempts and published selection. */
export const visualQaSchema = { ...object, required: true, properties: {
  maxRounds: { ...rounds, required: true },
  rounds: { type: 'array', required: true, items: { ...object, properties: {
    round: { ...rounds, required: true },
    pngSha256: text,
    metrics: { ...object, required: true, properties: {
      blankRatio: number,
      edgeClipRatio: number,
      clippedEdges: { type: 'array', required: true, items: { type: 'string', enum: edges } },
      contrastRatio: number,
      labelOverlapRate: number,
    } },
    adjustments: { ...object, required: true, properties: { canvasPaddingMm: { type: 'integer', enum: [1, 2] } } },
  } } },
  selectedRound: { ...rounds, required: true },
  selectedArtifact: { ...object, required: true, properties: {
    file: text, sha256: text, bytes: { type: 'integer', required: true },
  } },
  stopReason: { ...text, enum: ['passed', 'no_improvement', 'max_rounds_reached', 'no_whitelisted_adjustment'] },
} } as const

type VisualQa = InferValue<typeof visualQaSchema>
type Artifact = VisualQa['selectedArtifact']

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
