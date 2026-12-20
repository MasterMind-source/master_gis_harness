/** Host-owned publication and activation of immutable extension snapshots. */
import { chmod, lstat, mkdir, rmdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { readExtensionSigningKey } from './extension-key.ts'
import {
  extensionId, extensionManifest, extensionVerificationKey, parseCanonical, parseExtensionInput,
  sha256Text, signExtensionManifest, verifyExtensionSnapshot, type ExtensionManifest, type ExtensionSnapshotInput,
} from './extension-manifest.ts'
import { canonical, fingerprint, ReleaseError } from './integrity.ts'
import {
  checkedDirectory, ensurePrivateDirectory, errno, overlaps, publishEntry, readMetadata, replaceMetadata,
  scanPayload, snapshotIO, syncDirectory, withStage, writeNew,
} from './snapshot-fs.ts'

const selectionSchema = z.strictObject({
  snapshot_id: sha256Text,
  enabled: z.boolean(),
  previous_snapshot_ids: z.array(sha256Text).readonly(),
}).readonly()

const activeSchema = z.strictObject({
  format: z.literal('gis.extension.active.v1'),
  extensions: z.record(extensionId, selectionSchema).readonly(),
}).readonly()

/** Selected snapshot, enablement, and rollback history in newest-first order. */
export type ExtensionSelection = z.infer<typeof selectionSchema>
/** One atomic view of the extension selections. */
export type ExtensionActiveState = z.infer<typeof activeSchema>
/** Verified snapshot and the path of its payload for a Host-controlled copy. */
export interface VerifiedExtensionSnapshot {
  readonly manifest: ExtensionManifest
  readonly snapshotDirectory: string
  readonly payloadDirectory: string
}

function selection(state: ExtensionActiveState, id: string): ExtensionSelection | undefined {
  if (Object.hasOwn(state.extensions, id)) return state.extensions[id]
}

/** Publishes snapshots and atomically selects a verified snapshot per extension. */
export class ExtensionSnapshotStore {
  readonly #root: string
  readonly #publicKeyPem: string
  readonly #fingerprint: string

  /**
   * @param root - Private store path with an existing Host-controlled parent.
   * @param pinnedPublicKeyPem - Independently trusted Ed25519 public SPKI PEM.
   */
  constructor(root: string, pinnedPublicKeyPem: string) {
    this.#root = resolve(root)
    this.#publicKeyPem = pinnedPublicKeyPem
    this.#fingerprint = fingerprint(extensionVerificationKey(pinnedPublicKeyPem), 'public')
  }

  /** Stage, sign and publish a snapshot. An identical already published snapshot is verified and reused.
   * @param input - Extension metadata with Host-authorized approval of the exact payload digest.
   * @param source - Host-controlled payload source, disjoint from the key and store.
   * @param keyDirectory - Dedicated directory provisioned for the pinned signing key.
   * @returns Verified descriptor, inventory and published paths. Active selections are independent.
   */
  async publishSnapshot(input: ExtensionSnapshotInput, source: string, keyDirectory: string): Promise<VerifiedExtensionSnapshot> {
    const descriptor = parseExtensionInput(input)
    const sourceRoot = resolve(source)
    const keyRoot = resolve(keyDirectory)
    if (overlaps(keyRoot, this.#root) || overlaps(keyRoot, sourceRoot)) throw new ReleaseError('KEY_INVALID')
    if (overlaps(sourceRoot, this.#root)) throw new ReleaseError('INVALID_PAYLOAD')
    return snapshotIO(async () => {
      await checkedDirectory(sourceRoot)
      const key = await readExtensionSigningKey(keyRoot)
      if (fingerprint(key, 'private') !== this.#fingerprint) throw new ReleaseError('KEY_INVALID')
      await checkedDirectory(dirname(this.#root))
      await ensurePrivateDirectory(this.#root)
      const snapshots = join(this.#root, 'snapshots')
      await ensurePrivateDirectory(snapshots)
      return withStage(snapshots, async (stage) => {
        const files = await scanPayload(sourceRoot, join(stage, 'payload'))
        const manifest = extensionManifest(descriptor, files)
        const id = manifest.descriptor.snapshot_id
        const bytes = Buffer.from(canonical(manifest))
        const target = join(snapshots, id)
        try {
          await lstat(target)
        } catch (error) {
          if (errno(error) !== 'ENOENT') throw error
          await writeNew(join(stage, 'manifest.json'), bytes)
          await writeNew(join(stage, 'signature.json'), canonical(signExtensionManifest(bytes, key)))
          await chmod(stage, 0o500)
          await syncDirectory(stage)
          try {
            await publishEntry(stage, target)
            return { manifest, snapshotDirectory: target, payloadDirectory: join(target, 'payload') }
          } catch (error) {
            // A concurrent publisher can only install a nonempty directory at this digest.
            if (!['EEXIST', 'ENOTEMPTY'].includes(errno(error) ?? '')) throw error
          }
        }
        return this.verifySnapshot(id)
      })
    })
  }

  /** Verify the stored snapshot with the pinned public key and check the payload inventory.
   * @param snapshotId - Pinned snapshot SHA-256 from a descriptor or active selection.
   * @returns A verified snapshot independent of current enablement or activation.
   */
  async verifySnapshot(snapshotId: string): Promise<VerifiedExtensionSnapshot> {
    if (!sha256Text.safeParse(snapshotId).success) throw new ReleaseError('INVALID_MANIFEST')
    const snapshotDirectory = join(this.#root, 'snapshots', snapshotId)
    try {
      const manifest = await verifyExtensionSnapshot(snapshotDirectory, this.#publicKeyPem)
      if (manifest.descriptor.snapshot_id !== snapshotId) throw new ReleaseError('INVALID_MANIFEST')
      return { manifest, snapshotDirectory, payloadDirectory: join(snapshotDirectory, 'payload') }
    } catch (error) {
      if (error instanceof ReleaseError && error.code === 'SNAPSHOT_IO' && errno(error.cause) === 'ENOENT')
        throw new ReleaseError('SNAPSHOT_NOT_FOUND', error)
      throw error
    }
  }

  /** Read the committed selection file. Invalid state rejects the read.
   * @returns A validated selection map, empty before the first activation.
   */
  async readActive(): Promise<ExtensionActiveState> {
    return snapshotIO(async () => {
      let bytes: Buffer
      try {
        await checkedDirectory(this.#root)
        bytes = await readMetadata(join(this.#root, 'active.json'), { replaceable: true })
      } catch (error) {
        if (errno(error) !== 'ENOENT') throw error
        return activeSchema.parse({ format: 'gis.extension.active.v1', extensions: {} })
      }
      return parseCanonical(bytes, activeSchema, 'INVALID_ACTIVE')
    })
  }

  /** Resolve an enabled selection and verify that its snapshot belongs to the requested extension.
   * @param id - Extension to resolve.
   * @returns One verified pinned snapshot, or undefined for a missing or disabled selection.
   */
  async resolveActive(id: string): Promise<VerifiedExtensionSnapshot | undefined> {
    this.#checkId(id)
    const current = selection(await this.readActive(), id)
    if (current?.enabled) return this.#verifySelection(id, current.snapshot_id)
  }

  /** Select a verified snapshot, pushing the displaced snapshot onto rollback history.
   * @param id - Extension to select.
   * @param snapshotId - Snapshot SHA-256 belonging to this extension.
   * @param enabled - Whether active resolution should return the new selection. Defaults to true.
   * @returns Committed selection. Concurrent writers receive ACTIVE_BUSY.
   */
  async activate(id: string, snapshotId: string, enabled = true): Promise<ExtensionSelection> {
    return this.#update(id, async (current) => {
      await this.#verifySelection(id, snapshotId)
      if (current?.snapshot_id === snapshotId) return current.enabled === enabled ? current : { ...current, enabled }
      return {
        snapshot_id: snapshotId, enabled,
        previous_snapshot_ids: current ? [current.snapshot_id, ...current.previous_snapshot_ids] : [],
      }
    })
  }

  /** Change enablement and verify the selected snapshot before enabling it.
   * @param id - Previously activated extension.
   * @param enabled - Whether active resolution should return the selection.
   * @returns Committed selection with its existing rollback history.
   */
  async setEnabled(id: string, enabled: boolean): Promise<ExtensionSelection> {
    return this.#update(id, async (current) => {
      if (!current) throw new ReleaseError('ACTIVE_NOT_FOUND')
      if (enabled) await this.#verifySelection(id, current.snapshot_id)
      return current.enabled === enabled ? current : { ...current, enabled }
    })
  }

  /** Restore a verified prior selection while preserving enablement.
   * @param id - Previously activated extension with rollback history.
   * @param snapshotId - Explicit history entry. Omit to restore the most recent predecessor.
   * @returns Committed selection with history older than the restored entry.
   */
  async rollback(id: string, snapshotId?: string): Promise<ExtensionSelection> {
    return this.#update(id, async (current) => {
      if (!current) throw new ReleaseError('ROLLBACK_UNAVAILABLE')
      const history = current.previous_snapshot_ids
      const index = snapshotId === undefined ? 0 : history.indexOf(snapshotId)
      const target = history[index]
      if (!target) throw new ReleaseError('ROLLBACK_UNAVAILABLE')
      await this.#verifySelection(id, target)
      return { ...current, snapshot_id: target, previous_snapshot_ids: history.slice(index + 1) }
    })
  }

  /** Remove an extension selection and its history. Published snapshots stay available for existing pins.
   * @param id - Extension to uninstall.
   * @returns Whether an existing selection was removed.
   */
  async uninstall(id: string): Promise<boolean> {
    let removed = false
    await this.#update(id, (current) => {
      removed = current !== undefined
      return undefined
    })
    return removed
  }

  #checkId(id: string): void {
    if (!extensionId.safeParse(id).success) throw new ReleaseError('INVALID_ACTIVE')
  }

  async #verifySelection(id: string, snapshotId: string): Promise<VerifiedExtensionSnapshot> {
    const snapshot = await this.verifySnapshot(snapshotId)
    if (snapshot.manifest.descriptor.extension_id !== id) throw new ReleaseError('INVALID_ACTIVE')
    return snapshot
  }

  async #update(id: string, update: (current: ExtensionSelection | undefined) => Promise<ExtensionSelection>): Promise<ExtensionSelection>
  async #update(id: string, update: (current: ExtensionSelection | undefined) => undefined): Promise<undefined>
  async #update(id: string, update: (current: ExtensionSelection | undefined) => Promise<ExtensionSelection> | undefined) {
    this.#checkId(id)
    return snapshotIO(async () => {
      await checkedDirectory(dirname(this.#root))
      await ensurePrivateDirectory(this.#root)
      const lock = join(this.#root, '.active.lock')
      try {
        await mkdir(lock, { mode: 0o700 })
      } catch (error) {
        if (errno(error) === 'EEXIST') throw new ReleaseError('ACTIVE_BUSY', error)
        throw error
      }
      try {
        const state = await this.readActive()
        const current = selection(state, id)
        const proposed = await update(current)
        if (proposed === current) return current
        const next = proposed === undefined ? undefined : selectionSchema.parse(proposed)
        const { [id]: _previous, ...others } = state.extensions
        const extensions = next === undefined ? others : { ...others, [id]: next }
        await replaceMetadata(join(this.#root, 'active.json'), canonical({ ...state, extensions }))
        return next
      } finally {
        try {
          await rmdir(lock)
        } catch (error) {
          throw new ReleaseError('PUBLICATION_UNKNOWN', error)
        }
      }
    })
  }
}
