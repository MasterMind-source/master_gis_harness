/** Shared parser for the opaque viewer channel and authenticated preview issuer. */
import { z } from 'zod'
import type { QgisSelectionIdentity } from './types.ts'

const fid = z.union([z.int(), z.string().refine(value =>
  /^(?:0|-?[1-9][0-9]{0,18})$/u.test(value) && BigInt.asIntN(64, BigInt(value)) === BigInt(value))])

const qgisFields = {
  revision: z.int().nonnegative(),
  layerId: z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/u),
  dataDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  fid,
  fids: z.array(fid).min(1).max(8).optional(),
}

function uniqueIds({ fid, fids }: QgisSelectionIdentity) {
  if (!fids) return true
  const ids = new Set(fids.map(String))
  return ids.size === fids.length && ids.has(String(fid))
}

/** A hit can carry up to eight distinct selected features including its primary FID. */
export const qgisIntent = z.strictObject({ kind: z.literal('qgis'), ...qgisFields }).refine(uniqueIds)
const identity = z.strictObject(qgisFields).refine(uniqueIds)

/** Reject ambiguous feature IDs before issuing a preview intent.
 * @param input - Feature identity from a Studio frame.
 * @returns A preview intent or null for a malformed or ambiguous selection.
 */
export function qgisClickBack(input: unknown): ({ kind: 'qgis' } & QgisSelectionIdentity) | null {
  const result = identity.safeParse(input)
  return result.success ? { kind: 'qgis', ...result.data } : null
}
