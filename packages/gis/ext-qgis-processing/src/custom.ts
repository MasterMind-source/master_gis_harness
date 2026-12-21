/** Authenticate a frozen Processing selection and audit its exact bytes before sandbox admission. */
import { execFile } from 'node:child_process'
import { createHash, createPublicKey } from 'node:crypto'
import { isAbsolute, join, resolve, sep } from 'node:path'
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

/** @param selection - Checked Session paths, parameters and immutable pin.
 * @param paths - Host-owned verification settings.
 * @param signal - Request lifetime.
 * @returns The signed mount and the exact artifact identity to verify again in the worker.
 */
export async function resolveCustom(selection: Selection, paths: ReturnType<typeof extensionPaths>, signal: AbortSignal) {
  if (!paths) throw failure('CAPABILITY_NOT_APPROVED', 'Configure a Processing extension store and public key')
  const { extension_id, snapshot_id, algorithmId: kind } = selection
  try {
    signal.throwIfAborted()
    const publicKeyPem = (await assetBytes(paths.key, 4096)).toString('utf8')
    const { trustDomain } = paths
    const publicKey = verifier.extensionVerificationKey(publicKeyPem, trustDomain)
    const keyFingerprint = createHash('sha256').update(publicKey.export({ format: 'der', type: 'spki' })).digest('hex')
    const revocationPublicKeyPem = paths.revocationKey === paths.key ? publicKeyPem
      : (await assetBytes(paths.revocationKey, 4096)).toString('utf8')
    const liveRevocations = () => {
      try {
        return verifier.RevocationReader.open(verifier.extensionRevocationPath(paths.root),
          createPublicKey(revocationPublicKeyPem))
      } catch (cause) {
        throw failure('EXTENSION_REVOCATION_INVALID', 'Verify the pinned Processing revocation log and checkpoint', cause)
      }
    }
    const selectionMap = (await verifier.readExtensionActive(paths.root)).extensions
    const current = Object.hasOwn(selectionMap, extension_id) ? selectionMap[extension_id] : undefined
    if (!current?.enabled || current.snapshot_id !== snapshot_id || !verifier.sha256Text.safeParse(snapshot_id).success) {
      throw failure('EXTENSION_NOT_ACTIVE', 'Select the currently enabled snapshot')
    }
    const snapshotDirectory = join(paths.root, 'snapshots', snapshot_id)
    const payloadDirectory = join(snapshotDirectory, 'payload')
    const manifest = await verifier.verifyExtensionSnapshot(snapshotDirectory, publicKeyPem, trustDomain)
    const { descriptor, files, payload_sha256 } = manifest
    if (descriptor.extension_id !== extension_id || descriptor.snapshot_id !== snapshot_id)
      throw failure('EXTENSION_SNAPSHOT_INVALID', 'Check the signed snapshot identity')
    liveRevocations().assertNotRevoked({ trustDomain, keyFingerprint, snapshotId: snapshot_id, pluginDigest: payload_sha256 })
    const bytes = await assetBytes(join(snapshotDirectory, 'manifest.json'), 16 * 2 ** 20)
    if (!isDeepStrictEqual(JSON.parse(bytes.toString('utf8')), manifest)) {
      throw failure('EXTENSION_SNAPSHOT_INVALID', 'Manifest changed during review')
    }
    const manifest_sha256 = createHash('sha256').update(bytes).digest('hex')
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
    const { extensions } = await verifier.readExtensionActive(paths.root)
    const row = Object.hasOwn(extensions, extension_id) ? extensions[extension_id] : undefined
    const evidence = verifier.checkSnapshotAccess({
      trustDomain, keyFingerprint, snapshotId: snapshot_id, manifestSha256: manifest_sha256, pluginDigest: payload_sha256,
    }, { mode: 'execution', activeSnapshotId: row?.enabled ? row.snapshot_id : undefined }, liveRevocations())
    if (!usesOci()) throw failure('BACKEND_UNAVAILABLE', 'Set GIS_SANDBOX_MODE=L1_OCI for offline Processing extensions')
    return {
      ...selection, sourceName: 'source.gpkg', outputName: 'result.gpkg', directoryFiles: undefined,
      overlay: undefined, pack: undefined, recipeId: undefined, assetSnapshotDigest: snapshot_id, recipeSha256: artifact_sha256,
      resources: [audit, runtime],
      mount: { snapshotDirectory, snapshot_id, publicKeyPem, manifest_sha256,
        trust: { trustDomain, keyFingerprint, revocationPublicKeyPem, revocationCheckpoint: evidence.checkpoint } },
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
