/** Portable bundle transfer with local trial and review on import. */
import { lstat, readdir, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { RevocationReader } from '@deepseek-ai/dsh-gis-sandbox-runner'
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
import { ExtensionSnapshotStore, type ExtensionTrust } from './snapshot-store.ts'

const signatureFile = 'signature.json'
const publicKeyFile = 'public_key.pem'
const detachedMetadataLimit = 4096

/** A locally pinned snapshot and a new export directory under a Host-controlled parent. */
export interface ExportExtensionBundleRequest {
  readonly storeRoot: string
  readonly pinnedPublicKeyPem: string
  readonly trust?: ExtensionTrust
  readonly snapshotId: string
  readonly destination: string
}

/** Export an active, unrevoked snapshot's verified manifest, detached signature, public SPKI key and exact payload.
 * @param request - Local trust pin, snapshot ID and unused destination outside the store.
 * @returns The absolute path of the exported directory. The exporter uses public data only.
 */
export async function exportExtensionBundle(request: ExportExtensionBundleRequest): Promise<string> {
  const storeRoot = resolve(request.storeRoot)
  const destination = resolve(request.destination)
  const parent = dirname(destination)
  const domain = request.trust?.trustDomain ?? 'local-authoring'
  const key = extensionVerificationKey(request.pinnedPublicKeyPem, domain)
  const store = new ExtensionSnapshotStore(storeRoot, request.pinnedPublicKeyPem, request.trust)
  if (overlaps(destination, storeRoot)) throw new ReleaseError('INVALID_BUNDLE')
  return snapshotIO(async () => {
    const snapshot = await store.verifySnapshot(request.snapshotId)
    const manifest = canonical(snapshot.manifest)
    const signature = await readMetadata(join(snapshot.snapshotDirectory, signatureFile), { maxBytes: detachedMetadataLimit })
    verifyExtensionManifestSignature(Buffer.from(manifest), signature, key, domain)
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
  /** A nonlocal import requires the independent publisher or fixture domain and its revocation log. */
  readonly sourceTrust?: ExtensionTrust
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
      const { descriptor, identity, recheck } = await stageBundle(bundle, source, request.sourceTrust)
      const trial = await runExtensionTrial({ ...sample, source, descriptor })
      if (!trial.passed) throw new ReleaseError('TRIAL_REJECTED', trial.error)
      recheck()
      const approval = await requestApproval({ descriptor: structuredClone(descriptor), bundleIdentity: { ...identity }, trial })
      if (!approval) throw new ReleaseError('APPROVAL_REQUIRED')
      sample.signal?.throwIfAborted()
      recheck()
      return publishReviewedExtension({ source, descriptor, trial, approval, storeRoot, keyDirectory }, { identity, recheck })
    })
  })
  sample.signal?.throwIfAborted()
  return mountPublishedExtension(published, enabled)
}

async function stageBundle(bundle: string, source: string, trust?: ExtensionTrust): Promise<{
  descriptor: ExtensionCandidate
  identity: ExtensionBundleIdentity
  recheck: () => void
}> {
  const names = (await readdir(bundle)).sort().join('/')
  const signed = names === 'manifest.json/payload/public_key.pem/signature.json'
  if (!signed && names !== 'manifest.json/payload') throw new ReleaseError('INVALID_BUNDLE')
  const bytes = await readMetadata(join(bundle, 'manifest.json'), { maxBytes: extensionManifestByteLimit })
  const manifest = parseExtensionManifest(bytes)
  const { snapshot_id, approval: _approval, trustDomain, ...descriptor } = manifest.descriptor
  if (trustDomain !== (trust?.trustDomain ?? 'local-authoring') || (!signed && trust !== undefined))
    throw new ReleaseError('INVALID_BUNDLE')
  // Keep the original signed bytes and Host authority private across the asynchronous human decision.
  let recheck: () => void = () => { /* Unsigned local imports have no signer or source log. */ }
  let keyFingerprint = null
  if (signed) {
    const pem = await readMetadata(join(bundle, publicKeyFile), { maxBytes: detachedMetadataLimit })
    const signature = await readMetadata(join(bundle, signatureFile), { maxBytes: detachedMetadataLimit })
    const key = extensionVerificationKey(pem.toString('utf8'), trustDomain)
    keyFingerprint = verifyExtensionManifestSignature(bytes, signature, key, trustDomain).key_fingerprint
    const signedIdentity = { trustDomain, snapshotId: snapshot_id, keyFingerprint, pluginDigest: manifest.payload_sha256 }
    let log: RevocationReader | undefined = trust?.revocations
    if (trust !== undefined && !(log instanceof RevocationReader)) throw new ReleaseError('REVOCATION_INVALID')
    log?.assertNotRevoked(signedIdentity)
    recheck = () => {
      const verified = verifyExtensionManifestSignature(bytes, signature, key, trustDomain)
      if (verified.key_fingerprint !== signedIdentity.keyFingerprint) throw new ReleaseError('SIGNATURE_INVALID')
      if (log) {
        log = log.refresh()
        log.assertNotRevoked(signedIdentity)
      }
    }
  }
  checkCandidatePayloadLimits(manifest.files)
  await verifyManifestPayload(manifest, join(bundle, 'payload'), source)
  if ((await readdir(bundle)).sort().join('/') !== names) throw new ReleaseError('INVALID_BUNDLE')
  return {
    descriptor, recheck,
    identity: { trustDomain, snapshot_id, manifest_sha256: sha(bytes), key_fingerprint: keyFingerprint },
  }
}
