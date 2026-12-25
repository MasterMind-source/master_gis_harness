/** Host-authorized release of a candidate that passed an offline trial. */
import { resolve } from 'node:path'
import { z } from 'zod'
import { validateExtensionCandidate } from './extension-audit.ts'
import { initializeExtensionSigningKey } from './extension-key.ts'
import { inspectExtensionPayload, parseExtensionInput, type ExtensionBundleIdentity,
  type ExtensionCandidate, type ExtensionPublicKey } from './extension-manifest.ts'
import { consumeTrialReceipt, verifyTrialReceipt, type TrialReceipt } from './extension-trial.ts'
import { canonical, ReleaseError } from './integrity.ts'
import { containsPrivateKey, overlaps } from './snapshot-fs.ts'
import type { RevocationStore } from './revocation.ts'
import { ExtensionSnapshotStore, type ExtensionSelection, type VerifiedExtensionSnapshot } from './snapshot-store.ts'

const approvalText = z.string().trim().max(4096).refine(value => value.isWellFormed() && !/\p{Cc}/u.test(value))
const confirmationSchema = z.strictObject({
  confirmed: z.literal(true),
  approvedBy: approvalText.refine(value => value.length > 0),
  approvalNote: approvalText.optional(),
})

/** A decision supplied by the trusted Host after authenticating the human reviewer. */
export interface ExtensionConfirmation {
  readonly confirmed: boolean
  readonly approvedBy: string
  readonly approvalNote?: string
}

/** Host-controlled store paths and initial selection. */
export interface ExtensionInstallTarget {
  readonly storeRoot: string
  readonly keyDirectory: string
  /** Select the snapshot disabled when false. Defaults to true. */
  readonly enabled?: boolean
}

/** The candidate, live trial and explicit human decision for a local release. */
export interface ConfirmExtensionRequest extends ExtensionInstallTarget {
  readonly source: string
  readonly descriptor: ExtensionCandidate
  readonly trial: TrialReceipt
  readonly approval: ExtensionConfirmation
  /** Revalidate live authority and the original evidence before signing, publishing and selecting. */
  readonly recheck?: () => void | Promise<void>
  /** Use the Host-provisioned trust anchor and shared writer without provisioning replacement keys. */
  readonly trust?: { publicKey: ExtensionPublicKey; revocations: RevocationStore }
  /** Require this selection under the writer lock. Null requires no existing selection. */
  readonly expectedSnapshotId?: string | null
  /** Record the durable snapshot ID before attempting selection. */
  readonly onPublished?: (snapshotId: string) => void
}

/** Published snapshot, local public identity and committed selection. */
export interface InstalledExtension {
  readonly snapshot: VerifiedExtensionSnapshot
  readonly selection: ExtensionSelection
  readonly publicKey: ExtensionPublicKey
}

type SourceReview = { identity: ExtensionBundleIdentity; recheck: () => void }
type PublishedExtension = Omit<InstalledExtension, 'selection'> & {
  store: ExtensionSnapshotStore
  recheck: ConfirmExtensionRequest['recheck']
  expectedSnapshotId: string | null | undefined
}

/** Publish and select the precise candidate reviewed by a human after a passing offline trial.
 * @param request - Host decision, original trial receipt, candidate and local install paths.
 * @returns The local signed snapshot and its committed selection. A selection failure can leave an inactive snapshot.
 * @throws After proof consumption, any retry requires a new trial. Reconcile PUBLICATION_UNKNOWN before retrying.
 */
export async function confirmAndMountExtension(request: ConfirmExtensionRequest): Promise<InstalledExtension> {
  const enabled = request.enabled
  return mountPublishedExtension(await publishReviewedExtension(request), enabled)
}

/** @param request - Host-authorized release of a candidate.
 * @param review - Original signed identity and live source verification for an import.
 * @returns The local signed snapshot and the store that published it.
 */
export async function publishReviewedExtension(
  request: Omit<ConfirmExtensionRequest, 'trial'> & { readonly trial?: TrialReceipt },
  review?: SourceReview,
): Promise<PublishedExtension> {
  const { trial, trust, expectedSnapshotId, onPublished } = request
  const recheck = review?.recheck ?? request.recheck
  const approval = confirmationSchema.safeParse(request.approval)
  if (!approval.success || containsPrivateKey(canonical(approval.data))) throw new ReleaseError('APPROVAL_REQUIRED')
  const descriptor = validateExtensionCandidate(request.descriptor)
  const source = resolve(request.source)
  const storeRoot = resolve(request.storeRoot)
  const keyDirectory = resolve(request.keyDirectory)
  if (overlaps(source, keyDirectory) || overlaps(storeRoot, keyDirectory)) throw new ReleaseError('KEY_INVALID')
  if (overlaps(source, storeRoot)) throw new ReleaseError('INVALID_PAYLOAD')
  const { payload_sha256 } = await inspectExtensionPayload(source)
  if (!trial || !verifyTrialReceipt(trial, descriptor, payload_sha256)) throw new ReleaseError('AUDIT_REQUIRED')
  consumeTrialReceipt(trial)
  const input = parseExtensionInput({
    ...descriptor,
    approval: {
      approved_by: approval.data.approvedBy,
      approved_at: new Date().toISOString(),
      review_digest: trial.trial_digest,
      payload_sha256,
      ...(approval.data.approvalNote ? { approval_note: approval.data.approvalNote } : {}),
      ...(review === undefined ? {} : { external_bundle: review.identity }),
    },
  })
  const publicKey = trust?.publicKey ?? await initializeExtensionSigningKey(keyDirectory, storeRoot)
  const store = new ExtensionSnapshotStore(storeRoot, publicKey.pem,
    trust && { trustDomain: publicKey.trustDomain, revocations: trust.revocations })
  const snapshot = await store.publishSnapshot(input, source, keyDirectory, recheck)
  onPublished?.(snapshot.manifest.descriptor.snapshot_id)
  return { store, snapshot, publicKey, recheck, expectedSnapshotId }
}

/** @param published - Local snapshot signed after a passing trial and human approval.
 * @param enabled - Whether the snapshot should resolve immediately.
 * @returns The published snapshot and its committed selection.
 */
export async function mountPublishedExtension({ store, snapshot, publicKey, recheck, expectedSnapshotId }: PublishedExtension,
  enabled?: boolean): Promise<InstalledExtension> {
  const { extension_id, snapshot_id } = snapshot.manifest.descriptor
  const selection = await store.activate(extension_id, snapshot_id, enabled, recheck, expectedSnapshotId)
  return { snapshot, selection, publicKey }
}
