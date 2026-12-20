/** Versioned GIS workflow port, authority and resource declarations. */
import { z } from 'zod'
import generated from './workflow-contracts.generated.ts'

/** Exact port and parameter names in a workflow declaration. */
export const portName = z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_-]*$/u)

/** Scalar artifact type or a homogeneous collection of that type. */
export const portDataType = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]*(?:\[\])?$/u)

/** Coordinate or scalar units supported by the workflow format. */
export const workflowUnit = z.enum(['meter', 'degree', 'pixel', 'unitless'])

const port = z.strictObject({
  name: portName,
  dataType: portDataType,
  crsPolicy: z.enum(['projected', 'geographic', 'same_as_input', 'any_declared', 'not_spatial']),
  unitPolicy: z.enum([...workflowUnit.options, 'same_as_input', 'any_declared']),
  required: z.boolean().optional(),
  sameAsInput: portName.optional(),
  crsFromParam: portName.optional(),
  crsChoices: z.array(z.string().min(1)).min(1).optional(),
  unavailableWithParam: portName.optional(),
}).refine(value => value.crsPolicy !== 'not_spatial' || (
  value.crsFromParam === undefined && value.crsChoices === undefined
))

const parameterRange = z.strictObject({
  min: z.number().optional(),
  max: z.number().optional(),
  enum: z.array(z.union([z.string(), z.number(), z.boolean()])).min(1).readonly().optional(),
}).refine(({ min, max, enum: choices }) => (min !== undefined || max !== undefined || choices !== undefined)
  && (min === undefined || max === undefined || min <= max))

/** Validates reviewed declarations before a compiler uses them as tool semantics. */
export const workflowToolContractSchema = z.strictObject({
  toolName: z.string().min(1),
  contractVersion: z.string().min(1),
  inputs: z.array(port),
  outputs: z.array(port),
  sideEffects: z.enum(['read_only', 'workspace_write', 'external_io']),
  authScope: z.enum(['none', 'workspace', 'session_tool', 'network_approved']),
  // ResourceBroker's WorkloadClass values.
  resourceClass: z.enum(['geoai_train', 'geoai_eval', 'raster_heavy', 'vector_heavy',
    'pointcloud_3d', 'photogrammetry', 'qgis_render', 'standard']),
  idempotent: z.boolean(),
  safeAiParamWhitelist: z.record(portName, parameterRange).optional(),
}).refine(({ inputs, outputs, sideEffects, authScope }) => {
  const names = new Set(inputs.map(input => input.name))
  if (names.size !== inputs.length || new Set(outputs.map(output => output.name)).size !== outputs.length) return false
  if (sideEffects !== 'read_only' && authScope === 'none') return false
  if (sideEffects === 'external_io' && authScope !== 'network_approved') return false
  return [...inputs, ...outputs].every(port => port.sameAsInput === undefined || names.has(port.sameAsInput))
    && inputs.every(port => port.sameAsInput !== port.name)
})

/** A workflow port and its required type, CRS, unit and optional port conditions. */
export type WorkflowPortContract = z.infer<typeof port>

/** Reviewed semantics for one exact tool name. Declared authority still requires runtime authorization. */
export type WorkflowToolContract = z.infer<typeof workflowToolContractSchema>

/** @param toolName - Exact registered name. @returns Stable dispatch owner and signed descriptor kind. */
export function workflowExtensionTool(toolName: string) {
  if (toolName === 'gis_extension_run_operator') return { pluginId: 'gis-plugin-activation', kind: 'operator' } as const
  if (toolName === 'gis_format_decode') return { pluginId: 'gis-io-convert', kind: 'codec' } as const
}

/**
 * Look up the reviewed workflow declaration for a canonical GIS tool.
 * @param toolName - Exact registered tool name.
 * @returns A detached declaration, or undefined for a tool without a workflow contract.
 */
export function lookupWorkflowToolContract(toolName: string): WorkflowToolContract | undefined {
  // Snapshot tools keep the same approval contract when the inventory gains their static registrations.
  if (workflowExtensionTool(toolName)) return {
    toolName, contractVersion: '0.1.0', inputs: [],
    outputs: [{ name: 'result', dataType: 'json', crsPolicy: 'not_spatial', unitPolicy: 'unitless' }],
    sideEffects: 'workspace_write', authScope: 'workspace', resourceClass: 'standard', idempotent: false,
  }
  if (!Object.hasOwn(generated, toolName)) return
  return structuredClone(generated[toolName as keyof typeof generated])
}
