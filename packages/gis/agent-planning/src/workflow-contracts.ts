/** Versioned GIS workflow port, authority and resource declarations. */
import { z } from 'zod'
import cartography from './workflow-cartography.json' with { type: 'json' }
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
  crsFromParam: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_-]*(?:\.[a-zA-Z_][a-zA-Z0-9_-]*)?$/u).optional(),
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

/** Classified business outcomes eligible for explicit skip approval. */
export const workflowReduceBusinessCode = z.enum([
  'BUSINESS_DATA_EMPTY', 'BUSINESS_VALIDATION_FAILED', 'BUSINESS_NO_VALID_PIXELS', 'BUSINESS_RULE_REJECTED',
])

/** Approved strategy parameters. The skip list is a canonical set and all-skipped results require opt-in. */
export const workflowReduceParamsSchema = z.strictObject({
  strategy: z.literal('numeric-summary'),
  strategyVersion: z.literal([1, 2]),
  valueField: portName.refine(name => !Object.hasOwn(Object.prototype, name)).optional(),
  skipPolicy: z.strictObject({
    skipBusinessErrors: z.array(workflowReduceBusinessCode).refine(codes => new Set(codes).size === codes.length)
      .transform(codes => codes.sort()).default([]),
    allowAllSkipped: z.boolean().default(false),
  }).default(() => ({ skipBusinessErrors: [], allowAllSkipped: false })),
}).transform(({ valueField, ...params }) => ({ ...params, ...(valueField !== undefined && { valueField }) }))

/** Normalized reduce configuration with an exact strategy version and explicit skip policy. */
export type WorkflowReduceParams = z.output<typeof workflowReduceParamsSchema>

/** The native tool for both built-in and signed custom Processing. */
export const qgisProcessingTool = 'gis_ext_qgis_processing.run'

/** Signed Processing artifact kinds supported by the native QGIS provider. */
export const qgisProcessingKind = z.enum(['qgis_script', 'qgis_model'])

/** @param toolName - Exact registered name. @param params - Authored or frozen tool arguments.
 * @returns Dispatch owner and workflow binding kind when the invocation uses a signed extension.
 */
export function workflowExtensionTool(toolName: string, params?: Readonly<Record<string, unknown>>) {
  if (toolName === 'gis_extension_run_operator') return { pluginId: 'gis-plugin-activation', kind: 'operator' } as const
  if (toolName === 'gis_format_decode') return { pluginId: 'gis-io-convert', kind: 'codec' } as const
  if (toolName === qgisProcessingTool) {
    const kind = qgisProcessingKind.safeParse(params?.algorithmId)
    if (kind.success) return { pluginId: 'gis-ext-qgis-processing', kind: kind.data } as const
  }
}

/** @param kind - Workflow binding kind. @returns The native argument carrying its extension ID. */
export function workflowExtensionIdField(kind: NonNullable<ReturnType<typeof workflowExtensionTool>>['kind']) {
  return kind === 'codec' ? 'codec_extension_id' : 'extension_id'
}

function customProcessingContract(contract: WorkflowToolContract): WorkflowToolContract {
  return {
    ...contract, contractVersion: 'custom-processing.1',
    inputs: [{ name: 'input', dataType: 'vector', required: true, crsPolicy: 'projected', unitPolicy: 'meter' }],
    outputs: [
      { name: 'output', dataType: 'vector', crsPolicy: 'same_as_input', unitPolicy: 'same_as_input', sameAsInput: 'input' },
      { name: 'files', dataType: 'workspace-file[]', crsPolicy: 'not_spatial', unitPolicy: 'unitless' },
      { name: 'receipt_ref', dataType: 'receipt-ref', crsPolicy: 'not_spatial', unitPolicy: 'unitless' },
    ],
  }
}

const cartographyContracts = new Map(Object.values(cartography).flatMap(group =>
  Object.entries(group).map(([tool, declaration]) => [tool, workflowToolContractSchema.parse(declaration)] as const)))

/** @returns Detached declarations for the collected input and the three inline outputs. */
export function workflowReducePorts(): { inputs: WorkflowPortContract[]; outputs: WorkflowPortContract[] } {
  const inlineChart = cartographyContracts.get('map.statistics.chart')?.inputs.find(port => port.name === 'chart')
  if (!inlineChart) throw new Error('Missing map.statistics.chart inline chart port')
  return {
    inputs: [{ name: 'input', dataType: 'json[]', crsPolicy: 'not_spatial', unitPolicy: 'unitless', required: true }],
    outputs: [
      { ...inlineChart },
      { name: 'summary', dataType: 'reduce-summary', crsPolicy: 'not_spatial', unitPolicy: 'unitless' },
      { name: 'table', dataType: 'reduce-table', crsPolicy: 'not_spatial', unitPolicy: 'unitless' },
    ],
  }
}

const projectedRecipes = new Set(['native:buffer', 'native:centroids', 'gdal:slope', 'gdal:cliprasterbymasklayer'])
const overlayRecipes = new Set(['native:clip', 'native:intersection', 'gdal:cliprasterbymasklayer'])
const vectorRecipes = new Set([
  'native:buffer', 'native:centroids', 'native:clip', 'native:dissolve', 'native:fixgeometries', 'native:intersection',
  'native:reprojectlayer',
])
const rasterRecipes = new Set(['gdal:slope', 'gdal:cliprasterbymasklayer'])

function processingContract(contract: WorkflowToolContract, params: Readonly<Record<string, unknown>>): WorkflowToolContract | undefined {
  const recipe = params.algorithmId
  const custom = qgisProcessingKind.safeParse(recipe)
  if (custom.success) return customProcessingContract(contract)
  if (typeof recipe !== 'string' || !vectorRecipes.has(recipe) && !rasterRecipes.has(recipe)) return
  const raster = rasterRecipes.has(recipe)
  const dataType = raster ? 'raster' : 'vector'
  const inputs: WorkflowPortContract[] = [{
    name: 'input', dataType, required: true, crsPolicy: projectedRecipes.has(recipe) ? 'projected' : 'any_declared',
    unitPolicy: projectedRecipes.has(recipe) ? 'meter' : 'any_declared',
  }]
  if (overlayRecipes.has(recipe)) inputs.push({
    name: 'overlay', dataType: 'vector', required: true, crsPolicy: 'same_as_input', unitPolicy: 'same_as_input', sameAsInput: 'input',
  })
  const output: WorkflowPortContract = recipe === 'native:reprojectlayer' ? {
    name: 'output', dataType, crsPolicy: 'any_declared', unitPolicy: 'any_declared', crsFromParam: 'parameters.TARGET_CRS',
  } : { name: 'output', dataType, crsPolicy: 'same_as_input', unitPolicy: 'same_as_input', sameAsInput: 'input' }
  return { ...contract, inputs, outputs: [output] }
}

/**
 * Look up the reviewed workflow declaration for a canonical GIS tool.
 * @param toolName - Exact registered tool name.
 * @param params - Authored parameters when selecting the QGIS Processing recipe ports.
 * @returns A detached declaration, or undefined for a tool without a workflow contract.
 */
export function lookupWorkflowToolContract(
  toolName: string, params?: Readonly<Record<string, unknown>>,
): WorkflowToolContract | undefined {
  const extension = workflowExtensionTool(toolName)
  if (extension) {
    const port = (name: string, dataType: string): WorkflowPortContract =>
      ({ name, dataType, crsPolicy: 'not_spatial', unitPolicy: 'unitless' })
    return {
      toolName, contractVersion: '0.2.0',
      inputs: extension.kind === 'codec'
        ? [{ ...port('input_path', 'workspace-file'), required: true }]
        : [{ ...port('input', 'workspace-file'), unavailableWithParam: 'inputs' }, port('inputs', 'json')],
      outputs: [port('result', 'json'), port('value', 'json'), port('files', 'workspace-file[]'),
        port('artifact_ref', 'workspace-file'), port('receipt_ref', 'receipt-ref')],
      sideEffects: 'workspace_write', authScope: 'workspace', resourceClass: 'standard', idempotent: false,
    }
  }
  const map = cartographyContracts.get(toolName)
  if (map) {
    const contract = structuredClone(map)
    return toolName === qgisProcessingTool && params !== undefined ? processingContract(contract, params) : contract
  }
  if (!Object.hasOwn(generated, toolName)) return
  return structuredClone(generated[toolName as keyof typeof generated])
}
