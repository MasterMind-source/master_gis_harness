/** Host-owned publication and activation of immutable extension snapshots. */
import { chmod, lstat, mkdir, rmdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { activeSchema, selectionSchema, readExtensionActive, extensionRevocationPath, isInspectionMode } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { readExtensionSigningKey } from './extension-key.ts'
import {
  extensionId, extensionManifest, extensionVerificationKey, parseExtensionInput,
  sha256Text, signExtensionManifest, verifyExtensionSnapshot, type ExtensionManifest, type ExtensionSnapshotInput,
} from './extension-manifest.ts'
import { checkSnapshotAccess, RevocationStore, trustDomain, type SnapshotAccess, type TrustDomain } from './revocation.ts'
import { canonical, digest, fingerprint, ReleaseError } from './integrity.ts'
import {
  checkedDirectory, ensurePrivateDirectory, errno, overlaps, publishEntry, replaceMetadata,
  scanPayload, snapshotIO, syncDirectory, withStage, writeNew,
} from './snapshot-fs.ts'

export { extensionRevocationPath }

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

/**
 * The Host pins the domain and revocation authority. Local stores always use extensionRevocationPath(root).
 * Provision that log before publishing to use a revocation key distinct from the local signing key.
 */
export interface ExtensionTrust {
  readonly trustDomain: TrustDomain
  readonly revocations: RevocationStore
}

function identity(manifest: ExtensionManifest, keyFingerprint: string) {
  const { trustDomain, snapshot_id: snapshotId } = manifest.descriptor
  return { trustDomain, snapshotId, keyFingerprint, pluginDigest: manifest.payload_sha256, manifestSha256: digest(manifest) }
}

/** Publishes snapshots and atomically selects a verified snapshot per extension. */
export class ExtensionSnapshotStore {
  readonly #root: string
  readonly #publicKeyPem: string
  readonly #fingerprint: string
  readonly #domain: TrustDomain
  #revocations: RevocationStore | undefined

  /**
   * @param root - Private store path with an existing Host-controlled parent.
   * @param pinnedPublicKeyPem - Independently trusted Ed25519 public SPKI PEM.
   * @param trust - External domain and log. Omit only for a local store with its Host-owned sibling pin.
   */
  constructor(root: string, pinnedPublicKeyPem: string, trust?: ExtensionTrust) {
    this.#root = resolve(root)
    this.#publicKeyPem = pinnedPublicKeyPem
    this.#domain = trust === undefined ? 'local-authoring' : trust.trustDomain
    if (!trustDomain.safeParse(this.#domain).success) throw new ReleaseError('KEY_INVALID')
    this.#fingerprint = fingerprint(extensionVerificationKey(pinnedPublicKeyPem, this.#domain), 'public')
    if (trust !== undefined && (!(trust.revocations instanceof RevocationStore)
      || (this.#domain === 'local-authoring' && trust.revocations.path !== extensionRevocationPath(this.#root))))
      throw new ReleaseError('REVOCATION_INVALID')
    this.#revocations = trust?.revocations
  }

  #log(): RevocationStore {
    return this.#revocations ??= RevocationStore.open(
      extensionRevocationPath(this.#root), extensionVerificationKey(this.#publicKeyPem))
  }

  async #provision(snapshots: string): Promise<void> {
    if (this.#revocations) return
    try {
      await lstat(snapshots)
    } catch (error) {
      if (errno(error) !== 'ENOENT') throw error
      const path = extensionRevocationPath(this.#root)
      const key = extensionVerificationKey(this.#publicKeyPem)
      try {
        RevocationStore.initialize(path, key)
      } catch (failure) {
        if (!(failure instanceof ReleaseError && errno(failure.cause) === 'EEXIST')) throw failure
      }
    }
    this.#log()
  }

  /** Stage, sign and publish a snapshot. An identical already published snapshot is verified and reused.
   * @param input - Extension metadata with Host-authorized approval of the exact payload digest.
   * @param source - Host-controlled payload source, disjoint from the key and store.
   * @param keyDirectory - Dedicated directory provisioned for the pinned signing key.
   * @param recheck - Revalidate external evidence immediately before signing and publication.
   * @returns Verified descriptor, inventory and published paths. Active selections are independent.
   */
  async publishSnapshot(input: ExtensionSnapshotInput, source: string, keyDirectory: string,
    recheck?: () => void): Promise<VerifiedExtensionSnapshot> {
    if (this.#domain !== 'local-authoring') throw new ReleaseError('KEY_INVALID')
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
      await this.#provision(snapshots)
      await ensurePrivateDirectory(snapshots)
      return withStage(snapshots, async (stage) => {
        const files = await scanPayload(sourceRoot, join(stage, 'payload'))
        const manifest = extensionManifest(descriptor, files)
        this.#log().assertNotRevoked(identity(manifest, this.#fingerprint))
        const id = manifest.descriptor.snapshot_id
        const bytes = Buffer.from(canonical(manifest))
        const target = join(snapshots, id)
        try {
          await lstat(target)
        } catch (error) {
          if (errno(error) !== 'ENOENT') throw error
          await writeNew(join(stage, 'manifest.json'), bytes)
          recheck?.()
          await writeNew(join(stage, 'signature.json'), canonical(signExtensionManifest(bytes, key)))
          await chmod(stage, 0o500)
          await syncDirectory(stage)
          recheck?.()
          try {
            await publishEntry(stage, target)
            return { manifest, snapshotDirectory: target, payloadDirectory: join(target, 'payload') }
          } catch (error) {
            // A concurrent publisher can only install a nonempty directory at this digest.
            if (!['EEXIST', 'ENOTEMPTY'].includes(errno(error) ?? '')) throw error
          }
        }
        recheck?.()
        return this.#verifySelection(descriptor.extension_id, id)
      })
    })
  }

  /** Verify the signed payload and check the live selection and revocation log.
   * @param snapshotId - Exact snapshot requested for execution.
   * @returns Paths only for the currently enabled, unrevoked snapshot of its signed extension.
   */
  async verifySnapshot(snapshotId: string): Promise<VerifiedExtensionSnapshot> {
    const verified = await this.#verify(snapshotId)
    const { extension_id } = verified.manifest.descriptor
    const current = selection(await this.readActive(), extension_id)
    checkSnapshotAccess(identity(verified.manifest, this.#fingerprint),
      { mode: 'execution', activeSnapshotId: current?.enabled ? current.snapshot_id : undefined }, this.#log())
    return verified
  }

  /** Inspect a verified snapshot without exposing its payload.
   * @param snapshotId - Pinned snapshot, including disabled or uninstalled versions.
   * @param access - Inspection purpose. Approval requires an independently retained manifest SHA-256.
   * @returns Immutable metadata only. Neither decision grants execution or returns a payload path.
   */
  async inspectSnapshot(snapshotId: string, access: Exclude<SnapshotAccess, { mode: 'execution' }>): Promise<
    Readonly<ReturnType<typeof checkSnapshotAccess> & { extensionId: string; version: string; reviewDigest: string }>
  > {
    const { manifest } = await this.#verify(snapshotId)
    if (!isInspectionMode(access.mode)) throw new ReleaseError('APPROVAL_REQUIRED')
    const evidence = checkSnapshotAccess(identity(manifest, this.#fingerprint), access, this.#log())
    const { extension_id, version, approval } = manifest.descriptor
    return Object.freeze({ ...evidence, extensionId: extension_id, version, reviewDigest: approval.review_digest })
  }

  async #verify(snapshotId: string): Promise<VerifiedExtensionSnapshot> {
    if (!sha256Text.safeParse(snapshotId).success) throw new ReleaseError('INVALID_MANIFEST')
    const snapshotDirectory = join(this.#root, 'snapshots', snapshotId)
    try {
      const manifest = await verifyExtensionSnapshot(snapshotDirectory, this.#publicKeyPem, this.#domain)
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
    return readExtensionActive(this.#root)
  }

  /** Resolve an enabled selection and verify that its snapshot belongs to the requested extension.
   * @param id - Extension to resolve.
   * @returns One verified pinned snapshot, or undefined for a missing or disabled selection.
   */
  async resolveActive(id: string): Promise<VerifiedExtensionSnapshot | undefined> {
    this.#checkId(id)
    const current = selection(await this.readActive(), id)
    if (!current?.enabled) return
    const verified = await this.verifySnapshot(current.snapshot_id)
    if (verified.manifest.descriptor.extension_id !== id) throw new ReleaseError('INVALID_ACTIVE')
    return verified
  }

  /** Select a verified snapshot, pushing the displaced snapshot onto rollback history.
   * @param id - Extension to select.
   * @param snapshotId - Snapshot SHA-256 belonging to this extension.
   * @param enabled - Whether active resolution should return the new selection. Defaults to true.
   * @param recheck - Revalidate external evidence before committing the selection.
   * @returns Committed selection. Concurrent writers receive ACTIVE_BUSY.
   */
  async activate(id: string, snapshotId: string, enabled = true, recheck?: () => void): Promise<ExtensionSelection> {
    return this.#update(id, async (current) => {
      await this.#verifySelection(id, snapshotId)
      if (current?.snapshot_id === snapshotId) return current.enabled === enabled ? current : { ...current, enabled }
      return {
        snapshot_id: snapshotId, enabled,
        previous_snapshot_ids: current ? [current.snapshot_id, ...current.previous_snapshot_ids] : [],
      }
    }, recheck)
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
    const snapshot = await this.#verify(snapshotId)
    this.#log().assertNotRevoked(identity(snapshot.manifest, this.#fingerprint))
    if (snapshot.manifest.descriptor.extension_id !== id) throw new ReleaseError('INVALID_ACTIVE')
    return snapshot
  }

  async #update(id: string, update: (current: ExtensionSelection | undefined) => Promise<ExtensionSelection>,
    recheck?: () => void): Promise<ExtensionSelection>
  async #update(id: string, update: (current: ExtensionSelection | undefined) => undefined): Promise<undefined>
  async #update(id: string, update: (current: ExtensionSelection | undefined) => Promise<ExtensionSelection> | undefined,
    recheck?: () => void) {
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
        await replaceMetadata(join(this.#root, 'active.json'), canonical({ ...state, extensions }), recheck)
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
