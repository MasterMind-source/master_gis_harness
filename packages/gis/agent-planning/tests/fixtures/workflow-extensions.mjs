/** Local Ed25519 fixtures using the same v1 bytes as the extension publisher. */
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { extensionRevocationPath, RevocationStore } from '@deepseek-ai/dsh-gis-agent-plugin-creation'

const canonical = value => JSON.stringify(value, (_key, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
    : item)
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

export function extensionFixture(root) {
  const extensions = { storeRoot: join(root, 'store'), publicKeyPath: join(root, 'public.pem') }
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const key_fingerprint = hash(publicKey.export({ type: 'spki', format: 'der' }))
  mkdirSync(join(extensions.storeRoot, 'snapshots'), { recursive: true })
  writeFileSync(extensions.publicKeyPath, publicKey.export({ type: 'spki', format: 'pem' }))
  const log = extensionRevocationPath(extensions.storeRoot)
  RevocationStore.initialize(log, publicKey)
  const revoke = target => RevocationStore.open(log, publicKey).revoke(target, privateKey)

  function install({
    extension_id = 'sample-extension', kind = 'operator', version = '1', image_profile = 'cpu',
    capability_tags = kind === 'operator' ? ['measure'] : ['netcdf'], signed = true, trustDomain = 'local-authoring',
    schema = { type: 'object', properties: { scale: { type: 'integer', enum: [1, 2] } }, required: ['scale'], additionalProperties: false },
    contract = {}, entrypoint = { runtime: 'python', module: 'run', callable: 'main' },
    payload = { 'run.py': Buffer.from('# fixture version ' + version + '\n') },
  } = {}) {
    const files = Object.keys(payload).sort().map(path => ({ path, size_bytes: payload[path].length, sha256: hash(payload[path]) }))
    const payload_sha256 = hash(canonical(files))
    const timestamp = '2026-12-14T00:00:00Z'
    const descriptor = {
      extension_id, kind, version, image_profile, capability_tags, schema, trustDomain, contract, created_at: timestamp, entrypoint,
      approval: { approved_by: 'reviewer', approved_at: timestamp, review_digest: 'a'.repeat(64), payload_sha256 },
    }
    const snapshot_id = hash(canonical({ descriptor, payload_sha256 }))
    const bytes = Buffer.from(canonical({
      format: 'gis.extension.snapshot.v1', descriptor: { ...descriptor, snapshot_id }, files, payload_sha256,
    }))
    const manifest_sha256 = hash(bytes)
    const path = join(extensions.storeRoot, 'snapshots', snapshot_id)
    mkdirSync(join(path, 'payload'), { recursive: true })
    for (const file of files) writeFileSync(join(path, 'payload', file.path), payload[file.path])
    writeFileSync(join(path, 'manifest.json'), bytes)
    if (signed) writeFileSync(join(path, 'signature.json'), canonical({
      algorithm: 'Ed25519', key_fingerprint, manifest_sha256, signature: sign(null, bytes, privateKey).toString('hex'),
    }))
    return { binding: { extension_id, kind, snapshot_id, manifest_sha256, image_profile }, path }
  }

  function activate(...items) {
    const rows = items.map(({ binding, enabled = true }) =>
      [binding.extension_id, { snapshot_id: binding.snapshot_id, enabled, previous_snapshot_ids: [] }])
    const staged = join(extensions.storeRoot, 'staged.json')
    writeFileSync(staged, canonical({ format: 'gis.extension.active.v1', extensions: Object.fromEntries(rows) }))
    renameSync(staged, join(extensions.storeRoot, 'active.json'))
  }

  return { extensions, install, activate, revoke }
}

export const extensionWorkflow = (toolName, params, nodeId = 'extension') => ({
  schemaVersion: 'gis-workflow.v2', workflowId: 'signed-extensions', revision: 1, name: 'Signed extensions',
  assetSnapshotDigest: 'none',
  budget: { maxNodes: 12, maxWallClockSec: 20, maxCpuThreads: 1, maxRamMiB: 128, allowGpu: false, maxFanOutItems: 3 },
  nodes: [{ kind: 'tool', nodeId, toolName, params }], edges: [],
})

export function inspectingDispatch(invoke) {
  const agent = {
    id: 'session', session: { id: 'session', header: {} }, model: { current: () => ({}) },
    runMaintenance: task => task(new AbortController().signal),
  }
  const grant = new AbortController()
  const ctx = {
    agents: { get: () => agent, withInitiator: (_agent, task) => task() },
    get(name) { if (name === 'gisPluginActivation') return { workflowAdmission: async () => () => true } },
    tools: {
      resolve: async () => ({ dispose() {} }),
      executable: () => true,
      async execute({ calls: [call], toolSet, signal }) {
        toolSet.gisWorkflow.confirmPolicy(grant.signal)
        if (!await toolSet.recheck(call.name, signal)) return { results: [] }
        const value = await invoke(call, toolSet.gisWorkflow)
        return { results: [{ callId: call.id, result: { isError: false, value } }] }
      },
    },
    logger: () => ({ info() {} }),
  }
  return { ctx, agent }
}

export function extensionReceipt(binding) {
  const { extension_id, snapshot_id, manifest_sha256, image_profile } = binding
  return {
    extension_id, snapshot_id, manifest_sha256, image: image_profile, value: { measure: 1 }, files: [],
    sandbox: { backend: 'L1_BWRAP', network: 'none', exitCode: 0, readback_verified: true },
  }
}
