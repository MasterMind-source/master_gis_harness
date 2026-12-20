/** Resolve static SVGs and freeze their bytes from the selected registry generation. */
import { AssetRegistry, type AssetSnapshot } from '@deepseek-ai/dsh-gis-asset-registry'
import { resolveSymbolPin, selectSvgSymbols } from '@deepseek-ai/dsh-gis-map-assets'
import { resolveQgisAssets, StudioError, type XmlAssetReference } from '@deepseek-ai/dsh-gis-qgis-studio'
import { CartographyError } from '@deepseek-ai/dsh-gis-map-styling'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'

const empty: AssetSnapshot = { schemaVersion: 1, activePacks: [],
  assetSnapshotDigest: createHash('sha256').update('{"schemaVersion":1,"activePacks":[]}\n').digest('hex') }

/**
 * @param root - Configured registry root, or undefined for builtin assets.
 * @param requested - Optional caller snapshot pin.
 * @param workflow - Trusted workflow invocation metadata.
 * @param selectors - Unique SVG identifiers in the compiled styles.
 * @param signal - Cartography call lifetime.
 * @returns A canonical index and verified SVG files for sandbox staging.
 */
export async function freezeSymbols(root: string | undefined, requested: string | undefined, workflow: unknown,
  selectors: string[], signal: AbortSignal) {
  const selected = resolveSymbolPin(requested, workflow)
  if (!selected) throw new CartographyError('ASSET_SNAPSHOT_DRIFT', 'Use the asset snapshot pinned by the workflow.')
  try {
    const registry = selected.builtinOnly ? undefined : root
    const snapshot = registry ? await new AssetRegistry(registry).verifySnapshot(selected.pin) : empty
    const { assetSnapshotDigest, activePacks } = snapshot
    if (selected.pin && selected.pin !== assetSnapshotDigest) {
      throw new CartographyError('ASSET_SNAPSHOT_DRIFT', 'Configure the registry containing the pinned symbol snapshot.')
    }
    const rows = selectSvgSymbols(snapshot, selectors)
    if (!rows) throw new CartographyError('UNKNOWN_SYMBOL', 'Choose an SVG in the pinned snapshot.')
    const files: { name: string; bytes: Buffer }[] = []
    for (const [i, row] of rows.entries()) {
      signal.throwIfAborted()
      if (row.bytes < 1 || row.bytes > 12000) throw new CartographyError('BUDGET_EXCEEDED', 'Each SVG must fit in 12000 bytes.')
      if (!registry || row.packId === null) continue
      const path = join(registry, 'snapshots', assetSnapshotDigest, 'assets', row.packId, row.path)
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const info = await handle.stat()
        if (!info.isFile() || info.nlink !== 1 || info.size !== row.bytes) throw new Error('SVG file changed.')
        const buffer = Buffer.alloc(row.bytes + 1)
        let size = 0
        while (size < buffer.length) {
          const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size)
          if (bytesRead === 0) break
          size += bytesRead
        }
        const bytes = buffer.subarray(0, size)
        if (size !== row.bytes || createHash('sha256').update(bytes).digest('hex') !== row.sha256) {
          throw new Error('SVG hash changed.')
        }
        files.push({ name: `symbol-${i}.svg`, bytes })
      } finally {
        await handle.close()
      }
    }
    return { assetSnapshotDigest, rows, files,
      index: JSON.stringify({ schemaVersion: 1, assetSnapshotDigest, activePacks }) + '\n' }
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof CartographyError) throw error
    throw new CartographyError('ASSET_SNAPSHOT_DRIFT', 'The pinned symbol snapshot could not be verified.', { cause: error })
  }
}

/**
 * @param root - Operator-configured registry location.
 * @param refs - Renderer and template references, paired with their sandbox input names.
 * @param pin - Optional request-wide snapshot restriction.
 * @param signal - Cartography call lifetime.
 * @returns Frozen document bytes, filenames and manifest metadata.
 */
export async function freezeCartographyAssets(root: string | undefined,
  refs: readonly { ref: XmlAssetReference; target: string; name: string; format: 'qml' | 'qpt' }[],
  pin: string | undefined, signal: AbortSignal) {
  try {
    const documents = await resolveQgisAssets(root, refs, { snapshotDigest: pin, signal })
    return refs.map(({ name, target, format }, index) => {
      const resolved = documents[index]
      if (!resolved) throw new CartographyError('ASSET_SNAPSHOT_DRIFT', 'The selected registry documents could not be verified.')
      const { document, ...metadata } = resolved
      return { name, bytes: Buffer.from(document), metadata: { target, format, ...metadata } }
    })
  } catch (error) {
    if (error instanceof StudioError) throw new CartographyError('ASSET_SNAPSHOT_DRIFT', error.message, { cause: error })
    throw error
  }
}
