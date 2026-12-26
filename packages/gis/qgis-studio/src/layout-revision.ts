/** Single-page layout deltas exchanged between semantic QA and the candidate worker. */
import { z } from 'zod'

function rejectNonJsonObject(value: unknown, ctx: z.RefinementCtx): unknown {
  if (typeof value === 'object' && value !== null) {
    const prototype: unknown = Object.getPrototypeOf(value)
    // Zod's strict object parser skips an own __proto__ key.
    if ((prototype !== Object.prototype && prototype !== null) || Object.hasOwn(value, '__proto__')) {
      ctx.addIssue({ code: 'custom', message: 'Expected a plain JSON object with allowed fields.' })
    }
  }
  return value
}

const positionDelta = z.number().min(-20).max(20).exactOptional()
const sizeDelta = z.number().min(-10).max(10).exactOptional()
const operation = z.preprocess(rejectNonJsonObject, z.strictObject({
  itemId: z.uuid().length(36).describe('UUID of an item in the frozen baseline layout.'),
  dxMm: positionDelta,
  dyMm: positionDelta,
  dwMm: sizeDelta,
  dhMm: sizeDelta,
  fontSizeDeltaPt: z.number().min(-4).max(4).exactOptional(),
}).refine(
  ({ dxMm, dyMm, dwMm, dhMm, fontSizeDeltaPt }) =>
    [dxMm, dyMm, dwMm, dhMm, fontSizeDeltaPt].some(delta => delta !== undefined && delta !== 0),
  { message: 'Specify at least one nonzero delta.' },
))

/** Strict JSON for a single-page candidate. Item IDs are unique regardless of case. */
export const layoutRevisionSchema = z.preprocess(rejectNonJsonObject, z.strictObject({
  baseDigest: z.string().length(64).regex(/^[a-f0-9]+$/u).describe('Lowercase SHA-256 digest of the frozen baseline.'),
  revision: z.int().positive().describe('Revision of the frozen baseline.'),
  layoutId: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/u).describe('ID of the frozen baseline layout.'),
  operations: z.array(operation).min(1).max(32).refine(
    operations => new Set(operations.map(({ itemId }) => itemId.toLowerCase())).size === operations.length,
    { message: 'Each item may appear only once.' },
  ),
}))

/** Deltas from the baseline for one item. A missing delta leaves that component unchanged. */
export type LayoutRevisionOperation = z.output<typeof operation>

/** Candidate changes and the baseline identity against which they must be applied. */
export type LayoutRevision = z.output<typeof layoutRevisionSchema>

/**
 * Parse a candidate revision. The worker checks the baseline binding, page bounds, and applied geometry.
 * @param value - Untrusted decoded JSON.
 * @returns The validated revision. Invalid input throws a Zod error.
 */
export function validateLayoutRevision(value: unknown): LayoutRevision {
  return layoutRevisionSchema.parse(value)
}
