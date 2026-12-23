/** Authenticate a frozen Processing selection and audit its exact bytes before sandbox admission. */
import { execFile } from 'node:child_process'
import { createHash, createPublicKey } from 'node:crypto'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import * as verifier from '@deepseek-ai/dsh-gis-sandbox-runner'
import { usesOci, type TrustDomain } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { assetBytes, failure, type customSelection } from './recipes.ts'

// The Python adapter refuses generic operator invocation.
const adapter = 'def run(request):\n    raise RuntimeError("Use gis_ext_qgis_processing.run")\n'
const adapterDigest = createHash('sha256').update(adapter).digest('hex')
const audit = fileURLToPath(new URL('./audit.py', import.meta.url))
const runtime = fileURLToPath(new URL('./custom.py', import.meta.url))
type Selection = NonNullable<ReturnType<typeof customSelection>>

interface Settings {
  workspaceRoot: string
  extensionStoreRoot?: string
  extensionPublicKeyPath?: string
  extensionTrustDomain?: TrustDomain
  extensionRevocationPublicKeyPath?: string
}

/** @param settings - Trusted deployment paths outside the writable Session.
 * @returns The configured store, signing domain and public key paths, or undefined when disabled.
 */
export function extensionPaths(settings: Settings) {
  const { workspaceRoot, extensionStoreRoot: root, extensionPublicKeyPath: key,
    extensionTrustDomain, extensionRevocationPublicKeyPath } = settings
  if (root === undefined && key === undefined && extensionTrustDomain === undefined
    && extensionRevocationPublicKeyPath === undefined) return
  const trustDomain = extensionTrustDomain ?? 'local-authoring'
  const revocationKey = extensionRevocationPublicKeyPath ?? (trustDomain === 'local-authoring' ? key : undefined)
  if (!root || !key || !revocationKey || !['release', 'dev-test', 'local-authoring'].includes(trustDomain)
    || [root, key, revocationKey].some(path => !isAbsolute(path) || resolve(path) !== path || path === sep
    || path === workspaceRoot || path.startsWith(workspaceRoot + sep))
    || workspaceRoot.startsWith(root + sep) || [key, revocationKey].some(path => path === root || path.startsWith(root + sep))) {
    throw failure('BACKEND_UNAVAILABLE', 'Configure an extension store and pinned signing and revocation keys outside the workspace')
  }
  return { root, key, trustDomain, revocationKey }
}

function auditBytes(kind: string, data: Buffer, signal: AbortSignal) {
  return new Promise<void>((accept, reject) => {
    const child = execFile('/usr/bin/python3', ['-I', '-B', '-S', audit, kind],
      { env: {}, signal, timeout: 5000, maxBuffer: 1024 }, (cause, stdout) => {
        if (cause || stdout !== 'OK\n') {
          reject(failure('EXTENSION_AUDIT_FAILED', 'Check the Processing script imports or model children and bindings', cause))
        } else accept()
      })
    child.stdin?.on('error', reject).end(data)
  })
}

/** The authoring Host signs a grant for one private snapshot and its own revocation log. */
export interface TrialMount extends verifier.ExtensionSnapshotMount {
  manifest_sha256: string
  trialAuthorization: string
  trust: {
    trustDomain: 'local-authoring'
    keyFingerprint: string
    revocationPublicKeyPem: string
    revocationCheckpoint: verifier.RevocationCheckpoint
  }
}

async function readSelection(root: string, extensionId: string) {
  const { extensions } = await verifier.readExtensionActive(root)
  return Object.hasOwn(extensions, extensionId) ? extensions[extensionId] : undefined
}

/** @param selection - Checked paths, parameters and immutable pin.
 * @param paths - Host-owned store settings or a signed private trial mount.
 * @param signal - Request lifetime.
 * @returns The signed mount and the exact artifact identity to verify again in the worker.
 * @throws A selected, authenticated snapshot reports EXTENSION_REVOKED even when disabled.
 */
export async function resolveCustom(selection: Selection, paths: ReturnType<typeof extensionPaths> | TrialMount, signal: AbortSignal) {
  if (!paths) throw failure('CAPABILITY_NOT_APPROVED', 'Configure a Processing extension store and public key')
  const { extension_id, snapshot_id, algorithmId: kind } = selection
  try {
    signal.throwIfAborted()
    if (!verifier.sha256Text.safeParse(snapshot_id).success)
      throw failure('EXTENSION_NOT_ACTIVE', 'Select the currently enabled snapshot')
    const trial = 'trialAuthorization' in paths
    const selected = trial ? undefined : await readSelection(paths.root, extension_id)
    const publicKeyPem = trial ? paths.publicKeyPem : (await assetBytes(paths.key, 4096)).toString('utf8')
    const trustDomain = trial ? 'local-authoring' : paths.trustDomain
    const publicKey = verifier.extensionVerificationKey(publicKeyPem, trustDomain)
    const keyFingerprint = verifier.extensionIntegrity.fingerprint(publicKey, 'public')
    const revocationPublicKeyPem = trial ? paths.trust.revocationPublicKeyPem : paths.revocationKey === paths.key
      ? publicKeyPem : (await assetBytes(paths.revocationKey, 4096)).toString('utf8')
    const snapshotDirectory = trial ? paths.snapshotDirectory : join(paths.root, 'snapshots', snapshot_id)
    const logRoot = trial ? snapshotDirectory : paths.root
    const liveRevocations = () => {
      try {
        return verifier.RevocationReader.open(verifier.extensionRevocationPath(logRoot), createPublicKey(revocationPublicKeyPem),
          trial ? paths.trust.revocationCheckpoint : undefined)
      } catch (cause) {
        throw failure('EXTENSION_REVOCATION_INVALID', 'Verify the pinned Processing revocation log and checkpoint', cause)
      }
    }
    if (trial) {
      const root = dirname(snapshotDirectory)
      const grant = { schema: 'gis.extension.trial.v1', root, manifest_sha256: paths.manifest_sha256,
        checkpoint: paths.trust.revocationCheckpoint }
      if (!basename(root).startsWith('.stage-') || basename(snapshotDirectory) !== snapshot_id || paths.snapshot_id !== snapshot_id
        || paths.trust.trustDomain !== trustDomain || paths.trust.keyFingerprint !== keyFingerprint
        || !verifier.extensionIntegrity.authentic(grant, paths.trialAuthorization, publicKey))
        throw failure('CAPABILITY_NOT_APPROVED', 'Use a signed private Processing trial grant')
    } else if (selected?.snapshot_id !== snapshot_id) {
      throw failure('EXTENSION_NOT_ACTIVE', 'Select the currently enabled snapshot')
    }
    const payloadDirectory = join(snapshotDirectory, 'payload')
    const manifest = await verifier.verifyExtensionSnapshot(snapshotDirectory, publicKeyPem, trustDomain)
    const { descriptor, files, payload_sha256 } = manifest
    if (descriptor.extension_id !== extension_id || descriptor.snapshot_id !== snapshot_id)
      throw failure('EXTENSION_SNAPSHOT_INVALID', 'Check the signed snapshot identity')
    liveRevocations().assertNotRevoked({ trustDomain, keyFingerprint, snapshotId: snapshot_id, pluginDigest: payload_sha256 })
    if (!trial && !selected?.enabled) throw failure('EXTENSION_NOT_ACTIVE', 'Select the currently enabled snapshot')
    const bytes = await assetBytes(join(snapshotDirectory, 'manifest.json'), 16 * 2 ** 20)
    if (!isDeepStrictEqual(JSON.parse(bytes.toString('utf8')), manifest)) {
      throw failure('EXTENSION_SNAPSHOT_INVALID', 'Manifest changed during review')
    }
    const manifest_sha256 = createHash('sha256').update(bytes).digest('hex')
    if (trial && (descriptor.approval.approved_by !== 'trial-only' || paths.manifest_sha256 !== manifest_sha256))
      throw failure('CAPABILITY_NOT_APPROVED', 'Use the exact trial snapshot')
    const artifact = descriptor.contract.artifact
    const file = files.find(entry => entry.path === artifact)
    const suffix = kind === 'qgis_script' ? '.py' : '.model3'
    if (descriptor.kind !== 'operator' || descriptor.image_profile !== 'cpu' || descriptor.contract.kind !== kind
      || !descriptor.capability_tags.includes(kind) || descriptor.entrypoint.module !== 'adapter'
      || !files.some(entry => entry.path === 'adapter.py' && entry.sha256 === adapterDigest)
      || descriptor.entrypoint.callable !== 'run' || files.length !== 2 || !file || typeof artifact !== 'string'
      || !/^[a-zA-Z][a-zA-Z0-9_]{0,63}\.(py|model3)$/u.test(artifact) || !artifact.endsWith(suffix) || artifact === 'adapter.py') {
      throw failure('CAPABILITY_NOT_APPROVED', 'Use a signed CPU Processing artifact and its adapter')
    }
    verifier.extensionInvocation(descriptor, selection.parameters, ['source.gpkg'])
    const data = await assetBytes(join(payloadDirectory, artifact), 256 * 1024)
    const artifact_sha256 = createHash('sha256').update(data).digest('hex')
    if (artifact_sha256 !== file.sha256) throw failure('EXTENSION_SNAPSHOT_INVALID', 'Processing artifact changed during review')
    await auditBytes(kind, data, signal)
    const current = trial ? undefined : await readSelection(paths.root, extension_id)
    const mount = trial ? paths : {
      snapshotDirectory, snapshot_id, publicKeyPem, manifest_sha256,
      trust: { trustDomain, keyFingerprint, revocationPublicKeyPem,
        revocationCheckpoint: verifier.checkSnapshotAccess({
          trustDomain, keyFingerprint, snapshotId: snapshot_id, manifestSha256: manifest_sha256, pluginDigest: payload_sha256,
        }, { mode: 'execution', activeSnapshotId: current?.enabled ? current.snapshot_id : undefined }, liveRevocations()).checkpoint },
    }
    if (!usesOci()) throw failure('BACKEND_UNAVAILABLE', 'Set GIS_SANDBOX_MODE=L1_OCI for offline Processing extensions')
    return {
      ...selection, sourceName: 'source.gpkg', outputName: 'result.gpkg', directoryFiles: undefined,
      overlay: undefined, pack: undefined, recipeId: undefined, assetSnapshotDigest: snapshot_id, recipeSha256: artifact_sha256,
      resources: [audit, runtime],
      mount,
      custom: { snapshot_id, manifest_sha256, extension_id, artifact_kind: kind, artifact_sha256, artifact },
    }
  } catch (cause) {
    signal.throwIfAborted()
    if (cause instanceof verifier.ReleaseError) {
      if (cause.code === 'REVOKED') throw failure('EXTENSION_REVOKED', 'Select an approved Processing snapshot that has not been revoked', cause)
      if (cause.code === 'ACTIVE_NOT_FOUND') throw failure('EXTENSION_NOT_ACTIVE', 'Select the currently enabled snapshot', cause)
      if (cause.code === 'REVOCATION_INVALID' || cause.code === 'REVOCATION_IO') {
        throw failure('EXTENSION_REVOCATION_INVALID', 'Verify the pinned Processing revocation log and checkpoint', cause)
      }
    }
    if (cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
      && ['EXTENSION_NOT_ACTIVE', 'CAPABILITY_NOT_APPROVED', 'EXTENSION_AUDIT_FAILED', 'BACKEND_UNAVAILABLE',
        'EXTENSION_REVOCATION_INVALID'].includes(cause.code)) {
      throw cause
    }
    throw failure('EXTENSION_SNAPSHOT_INVALID', 'Verify the approved snapshot, Ed25519 key and payload inventory', cause)
  }
}
