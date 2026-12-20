/** Broker admission and artifact-bound evidence for this plugin. */
const text = { type: 'string', required: true } as const

/** CPU-only admission for a serial native computation. */
export const governance = { workload: 'vector_heavy', cpuThreads: 1 } as const

/** Fields added to the legacy native result. */
export const receiptFields = {
  success: { type: 'boolean', required: true, const: true },
  receiptVersion: { ...text, const: 'gis.receipt.v2' },
  output: { type: 'object', additionalProperties: false, properties: {
    path: text, sha256: text, sizeBytes: { type: 'integer', required: true }, mediaType: text,
  } },
  verifiedFacts: { type: 'array', required: true, items: {
    type: 'object', additionalProperties: false, properties: {
      name: text, value: { type: 'number', required: true }, unit: text, definition: text,
      formulaVersion: text, sourceField: text, readbackHash: text,
    },
  } },
  deliveryCard: text,
} as const

type Metric = readonly [name: string, value: number, unit: string, definition: string, sourceField: string]

/**
 * Bind readback metrics to the exact bytes prepared for atomic publication.
 * @param sha256 - Digest of the verified statistics document.
 * @param metrics - Ordered, finite readings from that artifact.
 * @returns Receipt fields with stable fact ordering and formatting.
 */
export function artifactReceipt(sha256: string, metrics: readonly Metric[]) {
  const verifiedFacts = metrics.map(([name, value, unit, definition, sourceField]) => ({
    name, value, unit, definition, sourceField, formulaVersion: '1', readbackHash: sha256,
  }))
  return { success: true as const, receiptVersion: 'gis.receipt.v2' as const, verifiedFacts,
    deliveryCard: verifiedFacts.map(fact => `${fact.name}=${fact.value} ${fact.unit} (${fact.definition})`).join('\n') }
}
