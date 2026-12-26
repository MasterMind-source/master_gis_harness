/** Freeze approved registry documents before sending them to a QGIS worker. */
import { execFile } from 'node:child_process'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { assetMetadata, assetReference, StudioError } from './protocol.ts'

const digest = assetMetadata.shape.snapshot_digest
const document = z.strictObject({ ...assetMetadata.shape, document: z.string() })

/** An active or historically approved asset selected by filename stem or pack-qualified path. */
export type XmlAssetReference = z.input<typeof assetReference>
/** Identity of the exact checked document applied by QGIS. */
export type XmlAssetMetadata = z.output<typeof assetMetadata>

/** Path to the packaged Qt binding helpers staged with the production worker.
 * @internal
 */
export const qgisAssetBindings = fileURLToPath(new URL('../workers/asset_bindings.py', import.meta.url))

/** Path to the packaged single-page layout revision helper for sandbox resources. */
export const qgisLayoutRevisionWorker = fileURLToPath(new URL('../workers/layout_revision.py', import.meta.url))

/** @param root - Operator-configured registry path. @returns Whether it is a canonical absolute path. */
export function isRegistryRoot(root: string): boolean {
  return isAbsolute(root) && root !== sep && resolve(root) === root && !root.includes('\0')
}

/**
 * Read each reference from one captured activation chain. A missing or refused document fails the batch.
 * @param root - Operator-configured registry location.
 * @param requests - References and the required XML format, in result order.
 * @param options - Trusted request-wide snapshot restriction and cancellation.
 * @returns Checked XML text and the exact identity of each selected file.
 */
export async function resolveQgisAssets(root: string | undefined,
  requests: readonly { ref: XmlAssetReference; format: 'qml' | 'qpt' }[],
  options: { snapshotDigest?: unknown; signal?: AbortSignal | undefined } = {},
): Promise<z.output<typeof document>[]> {
  if (!requests.length) return []
  if (!root || !isRegistryRoot(root)) throw new StudioError('ASSET_REGISTRY_REQUIRED')
  const pin = options.snapshotDigest === undefined ? undefined : digest.safeParse(options.snapshotDigest)
  if (pin && !pin.success) throw new StudioError('ASSET_REFUSED')
  const selection = requests.map(({ ref, format }) => {
    const parsed = assetReference.safeParse(ref)
    if (!parsed.success) throw new StudioError('ASSET_REFUSED')
    const { assetId, asset_id, version, snapshotDigest, snapshot_id } = parsed.data
    const id = assetId ?? asset_id
    const snapshot = snapshotDigest ?? snapshot_id
    if (!id || (assetId && asset_id && assetId !== asset_id)
      || (snapshotDigest && snapshot_id && snapshotDigest !== snapshot_id)
      || (pin && snapshot && pin.data !== snapshot)) throw new StudioError('ASSET_REFUSED')
    return { id, version, snapshot: pin?.data ?? snapshot, format }
  })
  try {
    options.signal?.throwIfAborted()
    const registry = fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-gis-asset-registry/package.json'))
    const helper = fileURLToPath(new URL('../workers/resolve_assets.py', import.meta.url))
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = execFile(process.env.GIS_HOST_PYTHON ?? '/usr/bin/python3',
        ['-IB', helper, root, join(registry, '../host')],
        { signal: options.signal, timeout: 15000, killSignal: 'SIGKILL', maxBuffer: 24 * 1024 * 1024 },
        (error, output) => {
          if (error) reject(new StudioError('ASSET_REFUSED', { cause: error }))
          else resolve(output)
        })
      child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EPIPE') reject(error)
      })
      child.stdin?.end(JSON.stringify(selection))
    })
    const reply = z.discriminatedUnion('ok', [
      z.strictObject({ ok: z.literal(true), documents: z.array(document).length(selection.length) }),
      z.strictObject({ ok: z.literal(false), code: z.enum(['ASSET_NOT_FOUND', 'ASSET_REFUSED']) }),
    ]).parse(JSON.parse(stdout))
    if (!reply.ok) throw new StudioError(reply.code)
    return reply.documents
  } catch (cause) {
    options.signal?.throwIfAborted()
    if (cause instanceof StudioError) throw cause
    throw new StudioError('ASSET_REFUSED', { cause })
  }
}
