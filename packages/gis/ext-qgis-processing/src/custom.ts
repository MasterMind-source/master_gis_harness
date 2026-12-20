/** Authenticate a frozen Processing selection and audit its exact bytes before sandbox admission. */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { usesOci } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { assetBytes, failure, type customSelection } from './recipes.ts'

// The v1 Python entry point must refuse generic operator invocation.
const adapter = 'def run(request):\n    raise RuntimeError("Use gis_ext_qgis_processing.run")\n'
const adapterDigest = createHash('sha256').update(adapter).digest('hex')
const audit = fileURLToPath(new URL('./audit.py', import.meta.url))
const runtime = fileURLToPath(new URL('./custom.py', import.meta.url))
type Selection = NonNullable<ReturnType<typeof customSelection>>

interface Settings {
  workspaceRoot: string
  extensionStoreRoot?: string
  extensionPublicKeyPath?: string
}

/** @param settings - Trusted deployment paths outside the writable Session.
 * @returns A paired store and verification key, or undefined when disabled.
 */
export function extensionPaths(settings: Settings) {
  const { workspaceRoot, extensionStoreRoot: root, extensionPublicKeyPath: key } = settings
  if (root === undefined && key === undefined) return
  if (!root || !key || [root, key].some(path => !isAbsolute(path) || resolve(path) !== path || path === sep
    || path === workspaceRoot || path.startsWith(workspaceRoot + sep))
    || workspaceRoot.startsWith(root + sep) || key === root || key.startsWith(root + sep)) {
    throw failure('BACKEND_UNAVAILABLE', 'Configure a separate extension store and pinned public key outside the workspace')
  }
  return { root, key }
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
  const verifier = await import('@deepseek-ai/dsh-gis-agent-plugin-creation').catch((cause: unknown) => {
    throw failure('BACKEND_UNAVAILABLE', 'Install the GIS extension snapshot verifier', cause)
  })
  try {
    signal.throwIfAborted()
    const publicKeyPem = (await assetBytes(paths.key, 4096)).toString('utf8')
    const store = new verifier.ExtensionSnapshotStore(paths.root, publicKeyPem)
    const active = await store.resolveActive(extension_id)
    if (!active || active.manifest.descriptor.snapshot_id !== snapshot_id) {
      throw failure('EXTENSION_NOT_ACTIVE', 'Select the currently enabled snapshot')
    }
    const { manifest: { descriptor, files }, snapshotDirectory, payloadDirectory } = active
    const bytes = await assetBytes(join(snapshotDirectory, 'manifest.json'), 16 * 2 ** 20)
    if (!isDeepStrictEqual(JSON.parse(bytes.toString('utf8')), active.manifest)) {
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
    if (!usesOci()) throw failure('BACKEND_UNAVAILABLE', 'Set GIS_SANDBOX_MODE=L1_OCI for offline Processing extensions')
    return {
      ...selection, sourceName: 'source.gpkg', outputName: 'result.gpkg', directoryFiles: undefined,
      overlay: undefined, pack: undefined, recipeId: undefined, assetSnapshotDigest: snapshot_id, recipeSha256: artifact_sha256,
      resources: [audit, runtime],
      mount: { snapshotDirectory, snapshot_id, publicKeyPem, manifest_sha256 },
      custom: { snapshot_id, manifest_sha256, extension_id, artifact_kind: kind, artifact_sha256, artifact },
    }
  } catch (cause) {
    signal.throwIfAborted()
    if (cause instanceof Error && 'code' in cause && typeof cause.code === 'string'
      && ['EXTENSION_NOT_ACTIVE', 'CAPABILITY_NOT_APPROVED', 'EXTENSION_AUDIT_FAILED', 'BACKEND_UNAVAILABLE'].includes(cause.code)) {
      throw cause
    }
    throw failure('EXTENSION_SNAPSHOT_INVALID', 'Verify the approved snapshot, Ed25519 key and payload inventory', cause)
  }
}
