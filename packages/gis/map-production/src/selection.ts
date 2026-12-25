/** Canonical Studio click-back identity matched to the requested layer snapshot. */

const digest = /^[a-f0-9]{64}$/u
const layerId = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/u
const fid = /^(?:0|-?[1-9][0-9]{0,18})$/u
const detailFeatureLimit = 32

/** Detail feature limit accepted by cartography and the preview selection policy. */
export interface SelectionPolicy {
  maxDetailFeatures?: number
}

/**
 * Resolve the feature limit used when applying a verified selection.
 * @param policy - Host selection policy or undefined for the default.
 * @returns The allowed count, or undefined for an invalid limit.
 */
export function selectionFeatureLimit(policy?: SelectionPolicy): number | undefined {
  const limit = policy?.maxDetailFeatures === undefined ? 8 : policy.maxDetailFeatures
  return Number.isInteger(limit) && limit >= 1 && limit <= detailFeatureLimit ? limit : undefined
}

/** Studio revision, layer ID and data digest captured with a renderable source binding. */
export interface LayerSnapshot {
  revision: number
  layerId: string
  dataDigest: string
}

/** A Studio feature selection with an optional set containing its primary FID. */
export interface Selection extends LayerSnapshot {
  fid: string | number
  fids?: (string | number)[]
}

function canonicalFid(value: string | number) {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? String(value) : undefined
  return fid.test(value) && BigInt.asIntN(64, BigInt(value)) === BigInt(value) ? value : undefined
}

/**
 * @param snapshot - The target binding's independently supplied Studio snapshot.
 * @param selection - Viewer click-back identity.
 * @param policy - Host selection policy for applying feature details.
 * @returns Unique signed 64-bit feature IDs in numeric order if the complete snapshot matches.
 */
export function selectedFeatures(
  snapshot: LayerSnapshot | undefined, selection: Selection, policy?: SelectionPolicy,
): string[] | undefined {
  if (!snapshot || !Number.isSafeInteger(selection.revision) || selection.revision < 0
    || !layerId.test(selection.layerId) || !digest.test(selection.dataDigest)
    || snapshot.revision !== selection.revision || snapshot.layerId !== selection.layerId
    || snapshot.dataDigest !== selection.dataDigest) return undefined
  const primary = canonicalFid(selection.fid)
  const values = selection.fids ?? [selection.fid]
  const limit = selectionFeatureLimit(policy)
  if (limit === undefined || primary === undefined || values.length < 1 || values.length > limit) return undefined
  const selected = new Set<string>()
  for (const value of values) {
    const id = canonicalFid(value)
    if (id === undefined || selected.has(id)) return undefined
    selected.add(id)
  }
  if (!selected.has(primary)) return undefined
  return [...selected].sort((a, b) => a === b ? 0 : BigInt(a) < BigInt(b) ? -1 : 1)
}
