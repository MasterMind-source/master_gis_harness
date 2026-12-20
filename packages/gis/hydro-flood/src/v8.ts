/** Workflow and receipt declarations for checked native output. */
/** Flood depth and mask rasters share the projected metre grid of the DEM. */
export const workflowContract = {
  toolName: 'hydro.flood_scenario', contractVersion: '1',
  inputs: [
    { name: 'dem', dataType: 'raster', crsPolicy: 'projected', unitPolicy: 'meter', required: true },
  ],
  outputs: [
    { name: 'output', dataType: 'raster', crsPolicy: 'same_as_input', unitPolicy: 'meter', sameAsInput: 'dem' },
    { name: 'wetMask', dataType: 'raster-mask', crsPolicy: 'same_as_input', unitPolicy: 'same_as_input', sameAsInput: 'dem' },
  ],
  sideEffects: 'workspace_write', authScope: 'workspace', resourceClass: 'raster_heavy', idempotent: false,
} as const

/** Resource broker budget for the single-threaded native recipe. */
export const governance = { workload: workflowContract.resourceClass, cpuThreads: 1 } as const

const text = { type: 'string', required: true } as const

/** Artifact-bound evidence fields returned after semantic readback. */
export const evidenceFields = {
  receiptVersion: { ...text, const: 'gis.receipt.v2' },
  verifiedFacts: { type: 'array', required: true, items: { type: 'object', additionalProperties: false, properties: {
    name: text, value: { oneOf: [{ type: 'number' }, { type: 'boolean' }], required: true },
    unit: text, definition: text, formulaVersion: { ...text, const: '1' }, sourceField: text, readbackHash: text,
  } } },
  deliveryCard: text,
} as const


/**
 * Format measurements from the checked raster readback.
 * @param sha256 - Digest checked against the staged primary raster by the sandbox.
 * @param measurements - Fact name, measured value, unit, definition and readback field.
 * @returns Deterministic v2 evidence.
 */
export function rasterEvidence(sha256: string,
  measurements: readonly (readonly [string, number | boolean, string, string, string])[]) {
  const verifiedFacts = measurements.map(([name, value, unit, definition, sourceField]) =>
    ({ name, value, unit, definition, sourceField, formulaVersion: '1' as const, readbackHash: sha256 }))
  return {
    receiptVersion: 'gis.receipt.v2' as const, verifiedFacts,
    deliveryCard: verifiedFacts.map((fact) => {
      const unit = typeof fact.value === 'boolean' ? '' : ' ' + fact.unit
      return `${fact.name}=${fact.value}${unit} (${fact.definition})`
    }).join('\n'),
  }
}
