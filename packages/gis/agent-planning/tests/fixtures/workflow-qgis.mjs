/** Signed copies of the shipped Processing examples and an offline native readback. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { extensionWorkflow } from './workflow-extensions.mjs'

export const qgisTool = 'gis_ext_qgis_processing.run'
const hash = value => createHash('sha256').update(value).digest('hex')

export function installProcessing(store, variant, overrides = {}) {
  const example = new URL(`../../../../../lib/qgis/parcel-${variant}/`, import.meta.url)
  const descriptor = JSON.parse(readFileSync(new URL('descriptor.json', example), 'utf8'))
  const params = JSON.parse(readFileSync(new URL('demo.json', example), 'utf8'))
  const { artifact, kind } = descriptor.contract
  const payload = Object.fromEntries(['adapter.py', artifact].map(path => [path, readFileSync(new URL(`payload/${path}`, example))]))
  const installed = store.install({ ...descriptor, payload, ...overrides })
  const workflow = extensionWorkflow(qgisTool, params)
  Object.assign(workflow.nodes[0], { declaredCrs: 'EPSG:26918', declaredUnit: 'meter' })
  return { ...installed, workflow, expectedBinding: { ...installed.binding, kind }, artifactSha256: hash(payload[artifact]) }
}

export function processingReply(call, item, directory = false) {
  const args = JSON.parse(call.arguments)
  const { extension_id, snapshot_id, manifest_sha256 } = item.expectedBinding
  const readback = { crs: 'EPSG:26918', layer: 'result', featureCount: 3 }
  const file = name => ({ relative_path: name, format: 'gpkg', sha256: hash(name), bytes: 12, readback })
  return {
    tool: qgisTool, pluginVersion: '0.1.0', sessionId: 'session', callId: call.id, success: true, algorithmId: args.algorithmId,
    extension_id, snapshot_id, manifest_sha256, assetSnapshotDigest: snapshot_id, artifact_kind: args.algorithmId,
    artifact_sha256: item.artifactSha256, recipeSha256: item.artifactSha256, recipeId: null,
    backend: { providerId: 'qgis-processing', identity: hash('backend'), schemaHash: hash('schema') },
    parametersHash: hash(call.arguments), qc: { status: 'PASS' }, scientificValidation: 'UNVERIFIED',
    input: { path: args.input, layer: args.layer, sha256: hash(args.input) },
    output: directory
      ? { path: args.output, mode: 'directory', sizeBytes: 24, files: [file('a.gpkg'), file('b.gpkg')] }
      : { path: args.output, sha256: hash(args.output), sizeBytes: 12, ...readback },
  }
}
