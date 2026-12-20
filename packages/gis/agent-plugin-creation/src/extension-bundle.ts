/** Portable bundle transfer with local trial and review on import. */
import { lstat, readdir, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { checkCandidatePayloadLimits, extensionManifestByteLimit } from './extension-audit.ts'
import { mountPublishedExtension, publishReviewedExtension, type ExtensionConfirmation, type ExtensionInstallTarget,
  type InstalledExtension } from './extension-install.ts'
import {
  extensionVerificationKey, parseExtensionManifest, verifyExtensionManifestSignature, verifyManifestPayload,
  type ExtensionBundleIdentity, type ExtensionCandidate,
} from './extension-manifest.ts'
import { runExtensionTrial, type ExtensionTrialRequest, type TrialReceipt } from './extension-trial.ts'
import { canonical, ReleaseError, sha } from './integrity.ts'
import {
  checkedDirectory, containsPath, errno, overlaps, publishEntry, readMetadata, scanPayload, snapshotIO,
  syncDirectory, withStage, writeNew,
} from './snapshot-fs.ts'
import { ExtensionSnapshotStore } from './snapshot-store.ts'

const signatureFile = 'signature.json'
const publicKeyFile = 'public_key.pem'
const detachedMetadataLimit = 4096

/** A locally pinned snapshot and a new export directory under a Host-controlled parent. */
export interface ExportExtensionBundleRequest {
  readonly storeRoot: string
  readonly pinnedPublicKeyPem: string
  readonly snapshotId: string
  readonly destination: string
}

/** Export the verified manifest, detached signature, public SPKI key and exact payload.
 * @param request - Local trust pin, snapshot ID and unused destination outside the store.
 * @returns The absolute path of the exported directory. The exporter uses public data only.
 */
export async function exportExtensionBundle(request: ExportExtensionBundleRequest): Promise<string> {
  const storeRoot = resolve(request.storeRoot)
  const destination = resolve(request.destination)
  const parent = dirname(destination)
  const key = extensionVerificationKey(request.pinnedPublicKeyPem)
  const store = new ExtensionSnapshotStore(storeRoot, request.pinnedPublicKeyPem)
  if (overlaps(destination, storeRoot)) throw new ReleaseError('INVALID_BUNDLE')
  return snapshotIO(async () => {
    const snapshot = await store.verifySnapshot(request.snapshotId)
    const manifest = canonical(snapshot.manifest)
    const signature = await readMetadata(join(snapshot.snapshotDirectory, signatureFile), { maxBytes: detachedMetadataLimit })
    verifyExtensionManifestSignature(Buffer.from(manifest), signature, key)
    await checkedDirectory(parent)
    await requireUnusedDestination(destination)
    return withStage(parent, async (stage) => {
      await scanPayload(snapshot.payloadDirectory, join(stage, 'payload'), snapshot.manifest.files)
      await writeNew(join(stage, 'manifest.json'), manifest)
      await writeNew(join(stage, signatureFile), signature)
      await writeNew(join(stage, publicKeyFile), key.export({ format: 'pem', type: 'spki' }).toString())
      await syncDirectory(stage)
      await requireUnusedDestination(destination)
      try {
        await publishEntry(stage, destination)
      } catch (error) {
        if (['EEXIST', 'ENOTEMPTY'].includes(errno(error) ?? '')) throw new ReleaseError('BUNDLE_EXISTS', error)
        throw error
      }
      return destination
    })
  })
}

async function requireUnusedDestination(destination: string): Promise<void> {
  try {
    await lstat(destination)
  } catch (error) {
    if (errno(error) === 'ENOENT') return
    throw error
  }
  throw new ReleaseError('BUNDLE_EXISTS')
}

/** Evidence presented to the human reviewer after the new local run. */
export interface ExtensionImportReview {
  readonly descriptor: ExtensionCandidate
  readonly bundleIdentity: ExtensionBundleIdentity
  readonly trial: Extract<TrialReceipt, { passed: true }>
}

/** External bundle, local trial sample and Host-mediated human decision. */
export interface ImportExtensionBundleRequest extends ExtensionInstallTarget {
  readonly bundleDirectory: string
  readonly trial: Readonly<Pick<ExtensionTrialRequest, 'params' | 'inputs' | 'signal'>>
  /** Resolve with the human's explicit decision after reviewing the fresh trial evidence. */
  readonly requestApproval: (review: ExtensionImportReview) => Promise<ExtensionConfirmation | undefined>
}

/** Verify and stage a bundle, run the candidate offline, then seek human approval for local signing.
 * @param request - Bundle location, Host-supplied trial inputs, approval callback and local install paths.
 * @returns The locally signed snapshot and committed selection. Import requires a new authenticated Host approval each time.
 */
export async function importExternalExtensionBundle(request: ImportExtensionBundleRequest): Promise<InstalledExtension> {
  const bundle = resolve(request.bundleDirectory)
  const storeRoot = resolve(request.storeRoot)
  const keyDirectory = resolve(request.keyDirectory)
  const { enabled, requestApproval, trial: sample } = request
  if (typeof requestApproval !== 'function') throw new ReleaseError('APPROVAL_REQUIRED')
  if (overlaps(bundle, storeRoot) || overlaps(bundle, keyDirectory)) throw new ReleaseError('INVALID_BUNDLE')
  if (overlaps(storeRoot, keyDirectory)) throw new ReleaseError('KEY_INVALID')
  const published = await snapshotIO(async () => {
    const temporaryParent = await realpath(tmpdir())
    if ([bundle, storeRoot, keyDirectory].some(path => containsPath(path, temporaryParent)))
      throw new ReleaseError('INVALID_BUNDLE')
    await checkedDirectory(bundle)
    return withStage(temporaryParent, async (stage) => {
      const source = join(stage, 'payload')
      const { descriptor, identity } = await stageBundle(bundle, source)
      const trial = await runExtensionTrial({ ...sample, source, descriptor })
      if (!trial.passed) throw new ReleaseError('TRIAL_REJECTED', trial.error)
      const approval = await requestApproval({ descriptor: structuredClone(descriptor), bundleIdentity: { ...identity }, trial })
      if (!approval) throw new ReleaseError('APPROVAL_REQUIRED')
      sample.signal?.throwIfAborted()
      return publishReviewedExtension({ source, descriptor, trial, approval, storeRoot, keyDirectory }, identity)
    })
  })
  sample.signal?.throwIfAborted()
  return mountPublishedExtension(published, enabled)
}

async function stageBundle(bundle: string, source: string): Promise<{
  descriptor: ExtensionCandidate
  identity: ExtensionBundleIdentity
}> {
  const names = (await readdir(bundle)).sort().join('/')
  const signed = names === 'manifest.json/payload/public_key.pem/signature.json'
  if (!signed && names !== 'manifest.json/payload') throw new ReleaseError('INVALID_BUNDLE')
  const bytes = await readMetadata(join(bundle, 'manifest.json'), { maxBytes: extensionManifestByteLimit })
  const manifest = parseExtensionManifest(bytes)
  let keyFingerprint = null
  if (signed) {
    const pem = await readMetadata(join(bundle, publicKeyFile), { maxBytes: detachedMetadataLimit })
    const signature = await readMetadata(join(bundle, signatureFile), { maxBytes: detachedMetadataLimit })
    keyFingerprint = verifyExtensionManifestSignature(bytes, signature, extensionVerificationKey(pem.toString('utf8'))).key_fingerprint
  }
  checkCandidatePayloadLimits(manifest.files)
  await verifyManifestPayload(manifest, join(bundle, 'payload'), source)
  if ((await readdir(bundle)).sort().join('/') !== names) throw new ReleaseError('INVALID_BUNDLE')
  const { snapshot_id, approval: _approval, ...descriptor } = manifest.descriptor
  return {
    descriptor,
    identity: { snapshot_id, manifest_sha256: sha(bytes), key_fingerprint: keyFingerprint },
  }
}
