/** JSON-LD projection of a completed research run and its archived or referenced data. */
import { createHash } from 'node:crypto'
import {
  redactWorkflowFields, redactWorkflowItemKey, type DagReceiptBundle, type DagReceiptStep,
} from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { object } from './receipt.ts'
import type { Fingerprint } from './packing.ts'

/** Metadata descriptor and its RO-Crate 1.1 context. */
export const crateMetadata = 'ro-crate-metadata.json'
export const crateContext = 'https://w3id.org/ro/crate/1.1/context'
export const crateReceipts = 'receipts/dag-receipts.json'

type Entity = { '@id': string; '@type': string } & Record<string, unknown>
type Member = Fingerprint & { mediaType: string; source?: { path: string; receiptDigest: string } }

/** External data distinguished from members of the ZIP. */
export type ExternalData = {
  path: string
  sha256: string
  sizeBytes: number
  mediaType: string
  evidence: 'recorded-at-execution' | 'measured-at-export'
  producedBy: Set<string>
  usedBy: Set<string>
}

const ref = (id: string) => ({ '@id': id })
const stepRef = (digest: string) => ref('#step-' + digest)
const property = (name: string, value: unknown) => ({ '@type': 'PropertyValue', name, value })

function externalId(file: ExternalData) {
  return 'urn:dsh:workspace-data:' + createHash('sha256').update(file.path + '\0' + file.sha256).digest('hex')
}

function values(fields: Record<string, unknown>) {
  return Object.entries(fields).filter(([, value]) => value !== null && value !== undefined)
    .map(([key, value]) => property(key, value))
}

function inlineResult(id: string, name: string, payload: unknown, fields: Record<string, unknown>): Entity {
  return {
    '@id': id, '@type': 'CreativeWork', name, encodingFormat: 'application/json', text: JSON.stringify(payload),
    subjectOf: ref(crateReceipts), additionalProperty: values(fields),
  }
}

/** Describe archived members, referenced data, and the steps and execution inputs that link them.
 * @param bundle - Portable projection of checked Host receipts, with redacted parameters and metadata.
 * @param members - ZIP members preceding the metadata descriptor.
 * @param external - Data with receipt or export-time byte evidence.
 * @param datePublished - Export timestamp.
 * @returns RO-Crate 1.1 metadata with locally resolvable actions and inline reduction results.
 */
export function roCrateMetadata<S extends DagReceiptStep>(
  bundle: DagReceiptBundle<S>, members: Member[], external: ExternalData[], datePublished: string,
) {
  const files: Entity[] = members.map(member => ({
    '@id': member.packagePath, '@type': 'File', name: member.packagePath,
    encodingFormat: member.mediaType, contentSize: String(member.sizeBytes),
    additionalProperty: values({
      sha256: member.sha256, workspacePath: member.source?.path, receiptDigest: member.source?.receiptDigest,
    }),
  }))
  const data: Entity[] = external.map(file => ({
    '@id': externalId(file), '@type': 'File', name: file.path, encodingFormat: file.mediaType,
    contentSize: String(file.sizeBytes),
    additionalProperty: values({ workspacePath: file.path, sha256: file.sha256, hashEvidence: file.evidence,
      receiptDigest: [...new Set([...file.producedBy, ...file.usedBy])] }),
  }))
  const software = new Map<string, Entity>()
  const inputs = new Map<string, string[]>()
  const outputs = new Map<string, string[]>()
  const inline: Entity[] = []
  const observations = new Map<string, string[]>()
  const reductions = new Map<string, Map<string, string>>()
  const put = (index: Map<string, string[]>, digest: string, id: string) => {
    const list = index.get(digest) ?? []
    list.push(id)
    index.set(digest, list)
  }
  for (const member of members) {
    if (member.source) put(outputs, member.source.receiptDigest, member.packagePath)
  }
  for (const file of external) {
    const id = externalId(file)
    for (const digest of file.producedBy) put(outputs, digest, id)
    for (const digest of file.usedBy) put(inputs, digest, id)
  }
  for (const step of bundle.receipts) {
    const reduce = object(object(step.metadata).reduce)
    const { receiptDigest } = step
    if (!Object.hasOwn(reduce, 'outputs')) continue
    const ports = new Map<string, string>()
    reductions.set(receiptDigest, ports)
    const result = object(reduce.outputs)
    for (const [port, payload] of Object.entries(result)) {
      const id = '#reduce-' + receiptDigest + '-' + port
      ports.set(port, id)
      inline.push(inlineResult(id, 'Reduction ' + port, payload, { port, receiptDigest }))
    }
    const rows = object(result.table).rows
    const completed = Array.isArray(rows) ? rows.map(object).filter(row => row.status === 'completed') : []
    for (const [index, digest] of step.upstreamReceiptDigests.entries()) {
      const id = '#observation-' + receiptDigest + '-' + String(index)
      inline.push(inlineResult(id, 'Keyed reduction input', completed[index], {
        port: reduce.fromPort, receiptDigest: digest, reductionReceiptDigest: receiptDigest,
      }))
      put(observations, digest, id)
      put(inputs, receiptDigest, id)
    }
  }
  const nodes = new Map(bundle.dagDefinition?.nodes.map(node => [node.nodeId, node]))
  const byDigest = new Map(bundle.receipts.map(step => [step.receiptDigest, step.stepId]))
  const incoming = new Map<string, { fromNodeId: string; fromPort: string }[]>()
  for (const edge of bundle.dagDefinition?.edges ?? []) {
    const edges = incoming.get(edge.toNodeId) ?? []
    edges.push(edge)
    incoming.set(edge.toNodeId, edges)
  }
  const actions: Entity[] = bundle.receipts.map((step) => {
    const metadata = object(step.metadata)
    const reduceInput = object(metadata.reduce)
    const node = nodes.get(step.stepId)
    const params = reduceInput.params ?? (node &&
      redactWorkflowFields({ ...node.params, ...object(metadata.inputBindings), ...object(metadata.outputTargets) }))
    const env = []
    if (step.toolName !== null) {
      const id = '#tool-' + encodeURIComponent(step.toolName)
      software.set(id, { '@id': id, '@type': 'SoftwareApplication', name: step.toolName })
      env.push(ref(id))
    }
    if (typeof metadata.imageDigest === 'string') {
      const id = '#image-' + encodeURIComponent(metadata.imageDigest)
      software.set(id, {
        '@id': id, '@type': 'SoftwareApplication', name: 'Container image', identifier: metadata.imageDigest,
      })
      env.push(ref(id))
    }
    const extension = object(metadata.extensionSnapshot)
    if (typeof extension.snapshot_id === 'string') {
      const id = '#extension-' + encodeURIComponent(extension.snapshot_id)
      software.set(id, {
        '@id': id, '@type': 'SoftwareApplication', name: extension.extension_id, additionalProperty: values(extension),
      })
      env.push(ref(id))
    }
    const { receiptDigest } = step
    const upstreamData = reductions.has(receiptDigest) ? [] : step.upstreamReceiptDigests.flatMap((digest) => {
      const ports = reductions.get(digest)
      if (!ports) return outputs.get(digest) ?? []
      if (!bundle.dagDefinition) return [...ports.values()]
      return (incoming.get(step.stepId) ?? []).flatMap((edge) => {
        const id = edge.fromNodeId === byDigest.get(digest) ? ports.get(edge.fromPort) : undefined
        return id === undefined ? [] : [id]
      })
    })
    return {
      ...stepRef(receiptDigest), '@type': 'CreateAction', name: step.stepId, actionStatus: ref('http://schema.org/CompletedActionStatus'),
      instrument: env, result: [
        ...(outputs.get(receiptDigest) ?? []), ...(observations.get(receiptDigest) ?? []),
        ...(reductions.get(receiptDigest)?.values() ?? []),
      ].map(ref),
      object: [...new Set([...(inputs.get(receiptDigest) ?? []), ...upstreamData])].map(ref),
      subjectOf: ref(crateReceipts), isBasedOn: step.upstreamReceiptDigests.map(stepRef),
      additionalProperty: values({
        runId: step.runId, itemKey: redactWorkflowItemKey(step.itemKey), executionSeq: step.executionSeq,
        revision: step.revision, attempt: step.attempt,
        dagDigest: step.dagDigest, inputDigest: 'inputDigest' in step ? step.inputDigest : undefined,
        params, paramsDigest: 'paramsDigest' in step ? step.paramsDigest : undefined,
        receiptDigest, upstreamReceiptDigests: step.upstreamReceiptDigests,
        batchInputDigest: metadata.batchInputDigest, nodeFingerprint: metadata.nodeFingerprint,
        sampleFingerprint: metadata.sampleFingerprint, assetSnapshotDigests: metadata.assetSnapshotDigests,
        randomSeed: metadata.randomSeed, imageDigest: metadata.imageDigest,
        fanOutNodeId: reduceInput.fanOutNodeId, batchNodeId: reduceInput.batchNodeId,
        parentNodeId: reduceInput.parentNodeId, fromPort: reduceInput.fromPort, skippedBatchItems: metadata.skippedBatchItems,
      }),
    }
  })
  return {
    '@context': crateContext,
    '@graph': [
      { '@id': crateMetadata, '@type': 'CreativeWork', about: ref('./'), conformsTo: ref('https://w3id.org/ro/crate/1.1') },
      { '@id': './', '@type': 'Dataset', name: 'GIS workflow ' + bundle.workflowId,
        description: 'Research outputs and execution evidence from a completed GIS workflow.',
        datePublished, license: ref('#license'), hasPart: [...files, ...data].map(entity => ref(entity['@id'])),
        mentions: actions.map(action => ref(action['@id'])),
        additionalProperty: values({
          runId: bundle.runId, workflowId: bundle.workflowId, revision: bundle.revision, dagDigest: bundle.dagDigest,
          dagDefinition: bundle.dagDefinition, state: bundle.state, receiptCount: bundle.receipts.length,
        }),
      },
      { '@id': '#license', '@type': 'CreativeWork', name: 'License information unavailable' },
      ...files, ...data, ...inline, ...actions, ...software.values(),
    ],
  }
}
