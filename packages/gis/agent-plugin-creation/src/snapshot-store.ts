/** Host-owned publication and activation of immutable extension snapshots. */
import type { KeyObject } from 'node:crypto'
import { chmod, lstat, mkdir, rmdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { activeSchema, selectionSchema, readExtensionActive, extensionRevocationPath, isInspectionMode } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { readExtensionSigningKey } from './extension-key.ts'
import {
  extensionId, extensionManifest, extensionVerificationKey, parseExtensionInput,
  sha256Text, signExtensionManifest, verifyExtensionSnapshot, type ExtensionManifest, type ExtensionSnapshotInput,
} from './extension-manifest.ts'
import {
  checkSnapshotAccess, RevocationReader, RevocationStore, trustDomain,
  type RevocationCheckpoint, type SnapshotAccess, type TrustDomain,
} from './revocation.ts'
import { canonical, digest, fingerprint, ReleaseError } from './integrity.ts'
import {
  checkedDirectory, ensurePrivateDirectory, errno, overlaps, publishEntry, replaceMetadata,
  scanPayload, snapshotIO, syncDirectory, windowsEntry, withStage, writeNew,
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

/** Bounded public summary of a committed extension selection. */
export interface ExtensionInventoryEntry {
  readonly extensionId: string
  readonly displayName: string
  readonly source: 'authored' | 'imported' | 'published'
  readonly trustDomain: TrustDomain
  readonly snapshotId: string
  readonly installed: boolean
  /** The signed snapshot passed verification and is eligible to be enabled. */
  readonly ready: boolean
  readonly enabled: boolean
  /** The selection resolves for execution through the store. Workers start on demand. */
  readonly mounted: boolean
  readonly revoked: boolean
  readonly createdAt: string
  readonly approvedAt: string
}

const inventoryBytes = 1024 * 1024

function selection(state: ExtensionActiveState, id: string): ExtensionSelection | undefined {
  if (Object.hasOwn(state.extensions, id)) return state.extensions[id]
}

/**
 * The Host pins the domain and revocation authority. Local stores always use extensionRevocationPath(root).
 * Provision that log before publishing to use a revocation key distinct from the local signing key.
 */
export interface ExtensionTrust<Reader extends RevocationReader = RevocationStore> {
  readonly trustDomain: TrustDomain
  /** Host-owned reader shared by reference with other callers of the same log. */
  readonly revocations: Reader
}

function identity(manifest: ExtensionManifest, keyFingerprint: string) {
  const { trustDomain, snapshot_id: snapshotId } = manifest.descriptor
  return { trustDomain, snapshotId, keyFingerprint, pluginDigest: manifest.payload_sha256, manifestSha256: digest(manifest) }
}

type Recheck = () => void | Promise<void>
type SelectionGuard = { expectedSnapshotId: string; recheck: Recheck }
type SelectionUpdate = (
  current: ExtensionSelection | undefined,
  verify: (snapshotId: string) => Promise<void>,
) => Promise<ExtensionSelection>

/** Publishes snapshots and atomically selects a verified snapshot per extension. */
export class ExtensionSnapshotStore {
  readonly #root: string
  readonly #publicKeyPem: string
  readonly #fingerprint: string
  readonly #domain: TrustDomain
  #revocations: RevocationReader | undefined

  /**
   * @param root - Private store path with an existing Host-controlled parent.
   * @param pinnedPublicKeyPem - Independently trusted Ed25519 public SPKI PEM.
   * @param trust - Domain and shared revocation reader. Omit only for a local store with its Host-owned sibling pin.
   */
  constructor(root: string, pinnedPublicKeyPem: string, trust?: ExtensionTrust<RevocationReader>) {
    this.#root = resolve(root)
    this.#publicKeyPem = pinnedPublicKeyPem
    this.#domain = trust === undefined ? 'local-authoring' : trust.trustDomain
    if (!trustDomain.safeParse(this.#domain).success) throw new ReleaseError('KEY_INVALID')
    this.#fingerprint = fingerprint(extensionVerificationKey(pinnedPublicKeyPem, this.#domain), 'public')
    if (trust !== undefined && (!(trust.revocations instanceof RevocationReader)
      || (this.#domain === 'local-authoring' && trust.revocations.path !== extensionRevocationPath(this.#root))))
      throw new ReleaseError('REVOCATION_INVALID')
    this.#revocations = trust?.revocations
  }

  #log(): RevocationReader {
    return this.#revocations ??= RevocationReader.open(
      extensionRevocationPath(this.#root), extensionVerificationKey(this.#publicKeyPem))
  }

  /** Verify and adopt the durable checkpoint on the store's reader, including any shared reader.
   * @returns The verified checkpoint. Ordinary snapshot operations use the current pin.
   * @throws A failed refresh leaves the existing pin in place.
   */
  refreshRevocations(): RevocationCheckpoint {
    return this.#log().refreshCheckpoint()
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
    recheck?: Recheck): Promise<VerifiedExtensionSnapshot> {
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
          await recheck?.()
          this.#log().assertNotRevoked(identity(manifest, this.#fingerprint))
          await writeNew(join(stage, 'signature.json'), canonical(signExtensionManifest(bytes, key)))
          if (process.platform !== 'win32') {
            await chmod(stage, 0o500)
            await syncDirectory(stage)
          }
          await recheck?.()
          this.#log().assertNotRevoked(identity(manifest, this.#fingerprint))
          try {
            await publishEntry(stage, target)
            return { manifest, snapshotDirectory: target, payloadDirectory: join(target, 'payload') }
          } catch (error) {
            // A concurrent publisher can only install a nonempty directory at this digest.
            if (!['EEXIST', 'ENOTEMPTY'].includes(errno(error) ?? '')) throw error
          }
        }
        await recheck?.()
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
    Readonly<ReturnType<typeof checkSnapshotAccess> & {
      extensionId: string
      version: string
      reviewDigest: string
      source: ExtensionInventoryEntry['source']
      createdAt: string
      approvedAt: string
    }>
  > {
    const { manifest } = await this.#verify(snapshotId)
    if (!isInspectionMode(access.mode)) throw new ReleaseError('APPROVAL_REQUIRED')
    const evidence = checkSnapshotAccess(identity(manifest, this.#fingerprint), access, this.#log())
    const { extension_id, version, approval, created_at } = manifest.descriptor
    const source = approval.external_bundle ? 'imported' : evidence.trustDomain === 'local-authoring' ? 'authored' : 'published'
    return Object.freeze({ ...evidence, extensionId: extension_id, version, reviewDigest: approval.review_digest,
      source, createdAt: new Date(created_at).toISOString(), approvedAt: new Date(approval.approved_at).toISOString() })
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

  /** Discover installed extensions, including disabled and revoked selections.
   * @returns Frozen summaries in extension ID order. The signed ID also serves as the display name.
   * @throws An invalid selection, failed audit or result over 1 MiB rejects the inventory.
   */
  async readInventory(): Promise<readonly ExtensionInventoryEntry[]> {
    const { extensions } = await this.readActive()
    const rows: ExtensionInventoryEntry[] = []
    let bytes = 2
    for (const [id, { snapshot_id, enabled }] of Object.entries(extensions).sort(([a], [b]) => a.localeCompare(b, 'en'))) {
      const { extensionId, source, trustDomain, snapshotId, revoked, createdAt, approvedAt } =
        await this.inspectSnapshot(snapshot_id, { mode: 'historical-audit' })
      if (extensionId !== id) throw new ReleaseError('INVALID_ACTIVE')
      const row = Object.freeze({
        extensionId, displayName: extensionId, source, trustDomain, snapshotId,
        installed: true, ready: !revoked, enabled, mounted: enabled && !revoked, revoked, createdAt, approvedAt,
      })
      bytes += Buffer.byteLength(JSON.stringify(row)) + Number(rows.length > 0)
      if (bytes > inventoryBytes) throw new ReleaseError('AUDIT_UNAVAILABLE')
      rows.push(row)
    }
    return Object.freeze(rows)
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
   * @param expectedSnapshotId - Require this prior selection under lock, or null for a first installation.
   * Omit for unconditional selection.
   * @returns Committed selection. Concurrent writers receive ACTIVE_BUSY.
   */
  async activate(id: string, snapshotId: string, enabled = true, recheck?: Recheck,
    expectedSnapshotId?: string | null): Promise<ExtensionSelection> {
    return this.#update(id, async (current, verify) => {
      await verify(snapshotId)
      if (current?.snapshot_id === snapshotId) return current.enabled === enabled ? current : { ...current, enabled }
      return {
        snapshot_id: snapshotId, enabled,
        previous_snapshot_ids: current ? [current.snapshot_id, ...current.previous_snapshot_ids] : [],
      }
    }, recheck, expectedSnapshotId)
  }

  /** Change enablement and verify the selected snapshot before enabling it.
   * @param id - Previously activated extension.
   * @param enabled - Whether active resolution should return the selection.
   * @param guard - Optional approved current snapshot and last authorization before commit.
   * @returns Committed selection with its existing rollback history.
   */
  async setEnabled(id: string, enabled: boolean, guard?: SelectionGuard): Promise<ExtensionSelection> {
    return this.#update(id, async (current, verify) => {
      if (!current) throw new ReleaseError('ACTIVE_NOT_FOUND')
      if (enabled) await verify(current.snapshot_id)
      return current.enabled === enabled ? current : { ...current, enabled }
    }, guard?.recheck, guard?.expectedSnapshotId)
  }

  /** Restore a verified prior selection while preserving enablement.
   * @param id - Previously activated extension with rollback history.
   * @param snapshotId - Explicit history entry. Omit to restore the most recent predecessor.
   * @param guard - Optional approved current snapshot and last authorization before commit.
   * @returns Committed selection with history older than the restored entry.
   */
  async rollback(id: string, snapshotId?: string, guard?: SelectionGuard): Promise<ExtensionSelection> {
    return this.#update(id, async (current, verify) => {
      if (!current) throw new ReleaseError('ROLLBACK_UNAVAILABLE')
      const history = current.previous_snapshot_ids
      const index = snapshotId === undefined ? 0 : history.indexOf(snapshotId)
      const target = history[index]
      if (!target) throw new ReleaseError('ROLLBACK_UNAVAILABLE')
      await verify(target)
      return { ...current, snapshot_id: target, previous_snapshot_ids: history.slice(index + 1) }
    }, guard?.recheck, guard?.expectedSnapshotId)
  }

  /** Append a local snapshot ban under the active writer lock. Keep the selection for audit and revocation precedence.
   * @param id - Selected extension.
   * @param expectedSnapshotId - Exact snapshot approved for revocation.
   * @param authority - Host revocation key for this store's shared writer.
   * @param recheck - Final Host authorization under the lock.
   * @returns Verified checkpoint after the append. Reconcile PUBLICATION_UNKNOWN before further changes.
   */
  async revoke(id: string, expectedSnapshotId: string, authority: KeyObject, recheck: Recheck): Promise<RevocationCheckpoint> {
    const writer = this.#log()
    if (!(writer instanceof RevocationStore) || this.#domain !== 'local-authoring') throw new ReleaseError('REVOCATION_INVALID')
    await this.#update(id, async (current) => {
      if (!current) throw new ReleaseError('ACTIVE_NOT_FOUND')
      const snapshot = await this.#verifySelection(id, current.snapshot_id)
      await recheck()
      writer.assertNotRevoked(identity(snapshot.manifest, this.#fingerprint))
      try {
        writer.revoke({ by: 'snapshotId', value: current.snapshot_id, trustDomain: this.#domain }, authority)
        this.refreshRevocations()
      } catch (cause) {
        throw new ReleaseError('PUBLICATION_UNKNOWN', cause)
      }
      return current
    }, undefined, expectedSnapshotId)
    return writer.checkpoint
  }

  /** Remove the approved selection and its rollback pointers. Published snapshots and revocation records remain available for audit.
   * @param id - Extension to uninstall.
   * @param expectedSnapshotId - Exact selected snapshot, checked under the active writer lock.
   * @param recheck - Optional final Host authorization under the same lock.
   * @returns True after the selection was removed.
   * @throws INVALID_ACTIVE if the pin is missing, invalid or stale. Reconcile PUBLICATION_UNKNOWN before retrying.
   */
  async uninstall(id: string, expectedSnapshotId: string, recheck?: Recheck): Promise<boolean> {
    if (!sha256Text.safeParse(expectedSnapshotId).success) throw new ReleaseError('INVALID_ACTIVE')
    await this.#update(id, () => undefined, recheck, expectedSnapshotId)
    return true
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

  async #update(id: string, update: SelectionUpdate,
    recheck?: Recheck, expectedSnapshotId?: string | null): Promise<ExtensionSelection>
  async #update(id: string, update: () => undefined,
    recheck: Recheck | undefined, expectedSnapshotId: string): Promise<undefined>
  async #update(id: string, update: SelectionUpdate | ((current: ExtensionSelection | undefined) => undefined),
    recheck?: Recheck, expectedSnapshotId?: string | null) {
    this.#checkId(id)
    return snapshotIO(async () => {
      await checkedDirectory(dirname(this.#root))
      await ensurePrivateDirectory(this.#root)
      const lock = join(this.#root, '.active.lock')
      try {
        if (process.platform === 'win32')
          windowsEntry({ op: 'write', path: lock, data: Buffer.alloc(0), replace: false })
        else await mkdir(lock, { mode: 0o700 })
      } catch (error) {
        if (errno(error) === 'EEXIST') throw new ReleaseError('ACTIVE_BUSY', error)
        throw error
      }
      try {
        const state = await this.readActive()
        const current = selection(state, id)
        if (expectedSnapshotId !== undefined && (current?.snapshot_id ?? null) !== expectedSnapshotId)
          throw new ReleaseError('INVALID_ACTIVE')
        let verified: ReturnType<typeof identity> | undefined
        const proposed = await update(current, async (snapshotId) => {
          const snapshot = await this.#verifySelection(id, snapshotId)
          verified = identity(snapshot.manifest, this.#fingerprint)
        })
        // The Host may adopt a newer revocation checkpoint during its final authorization.
        const beforeCommit = async () => {
          await recheck?.()
          if (verified) this.#log().assertNotRevoked(verified)
        }
        if (proposed === current) {
          if (recheck) await beforeCommit()
          return current
        }
        const next = proposed === undefined ? undefined : selectionSchema.parse(proposed)
        const { [id]: _previous, ...others } = state.extensions
        const extensions = next === undefined ? others : { ...others, [id]: next }
        await replaceMetadata(join(this.#root, 'active.json'), canonical({ ...state, extensions }), beforeCommit)
        return next
      } finally {
        try {
          if (process.platform === 'win32')
            windowsEntry({ op: 'remove', path: lock, directory: false, recursive: false, optional: false })
          else await rmdir(lock)
        } catch (error) {
          throw new ReleaseError('PUBLICATION_UNKNOWN', error)
        }
      }
    })
  }
}
