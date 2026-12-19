/** Select SVG files from a verified asset snapshot and trusted builtin symbols. */
import { createHash } from 'node:crypto'
import type { AssetSnapshot } from '@deepseek-ai/dsh-gis-asset-registry/types'
import profile from './backend-profile.json' with { type: 'json' }

const segment = '[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}'
export const symbolSelector = new RegExp('^(?:(?:@builtin|[a-z0-9][a-z0-9_-]{0,63}):)?' + segment + '(?:/' + segment + ')*$', 'u')
export const snapshotDigest = /^[a-f0-9]{64}$/u
export const symbolLimit = 256

/** @param bytes - Bytes included in an asset manifest.
 * @returns The full lowercase SHA-256.
 */
export function symbolSha256(bytes: string | Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/** Registry snapshot used by a builtin-only invocation. */
export const emptySnapshot: AssetSnapshot = {
  schemaVersion: 1, assetSnapshotDigest: symbolSha256('{"schemaVersion":1,"activePacks":[]}\n'), activePacks: [],
}

/**
 * Reconcile an explicit request pin with a trusted workflow invocation.
 * @param requested - Optional full snapshot SHA-256 from the caller.
 * @param workflow - Workflow invocation metadata, or undefined for an interactive call.
 * @returns The selected pin and builtin-only setting, or undefined on drift or malformed input.
 */
export function resolveSymbolPin(requested: string | undefined, workflow: unknown):
  { pin: string | undefined; builtinOnly: boolean } | undefined {
  if (requested !== undefined && !snapshotDigest.test(requested)) return undefined
  if (workflow === undefined) return { pin: requested, builtinOnly: false }
  if (!workflow || typeof workflow !== 'object' || !('assetSnapshotDigest' in workflow)) return undefined
  const digest = workflow.assetSnapshotDigest
  if (digest === 'none') {
    if (requested && requested !== emptySnapshot.assetSnapshotDigest) return undefined
    return { pin: emptySnapshot.assetSnapshotDigest, builtinOnly: true }
  }
  if (typeof digest !== 'string' || !snapshotDigest.test(digest) || (requested && requested !== digest)) return undefined
  return { pin: digest, builtinOnly: false }
}

/** Verified file metadata with the caller's requested identifier. */
export interface ResolvedSymbol {
  id: string
  packId: string | null
  packDigest: string | null
  path: string
  sha256: string
  bytes: number
}

/** Resolve qualified symbols and prefer active packs for unqualified names.
 * @param snapshot - Verified registry snapshot, or the builtin-only empty snapshot.
 * @param ids - Unique, qualified or unqualified SVG selectors.
 * @returns Selections in identifier order, with a missing identifier reported as undefined.
 */
export function selectSvgSymbols(snapshot: AssetSnapshot, ids: readonly string[]): ResolvedSymbol[] | undefined {
  const catalog = new Map<string, Omit<ResolvedSymbol, 'id'>>()
  for (const pack of snapshot.activePacks) {
    if (pack.kind !== 'symbol-pack') continue
    for (const file of pack.files) {
      if (!file.path.toLowerCase().endsWith('.svg')) continue
      const key = file.path.slice(0, -4)
      const row = { packId: pack.packId, packDigest: pack.packDigest, path: file.path, sha256: file.sha256, bytes: file.size }
      catalog.set(pack.packId + ':' + key, row)
      if (!catalog.has(key)) catalog.set(key, row)
    }
  }
  for (const [id, text] of Object.entries(profile.builtinSymbols)) {
    const row = { packId: null, packDigest: null, path: id + '.svg', sha256: symbolSha256(text), bytes: Buffer.byteLength(text) }
    catalog.set('@builtin:' + id, row)
    if (!catalog.has(id)) catalog.set(id, row)
  }
  const rows: ResolvedSymbol[] = []
  for (const id of [...ids].sort()) {
    const row = catalog.get(id)
    if (!row) return undefined
    rows.push({ id, ...row })
  }
  return rows
}
