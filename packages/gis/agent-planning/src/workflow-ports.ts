/** Resolve the types and coordinate declarations of connected workflow ports. */
import { portDataType, workflowReducePorts, workflowUnit, type WorkflowPortContract, type WorkflowToolContract } from './workflow-contracts.ts'
import { WorkflowValidationError, type WorkflowDiagnostic, type WorkflowEdgeV2, type WorkflowNodeV2 } from './workflow-schema.ts'

type Unit = (typeof workflowUnit.options)[number]
type Crs = { id: string; kind: 'projected' | 'geographic'; unit: 'meter' | 'degree' }

/** Resolved data type and coordinate declaration for a connected port. */
export interface WorkflowPortValue {
  readonly dataType: string
  readonly crs?: Crs
  readonly unit: Unit
}

/** @param node - Affected workflow node. @param code - Stable diagnostic category.
 * @param fields - Additional affected port, edge or parameter coordinates.
 * @returns No value because validation stops at the diagnostic.
 */
export function failWorkflow(node: WorkflowNodeV2, code: WorkflowDiagnostic['code'],
  fields: Omit<WorkflowDiagnostic, 'nodeId' | 'toolName' | 'code'> = {}): never {
  throw new WorkflowValidationError({
    code, nodeId: node.nodeId, ...(node.kind === 'tool' ? { toolName: node.toolName } : {}), ...fields,
  })
}

function findCrs(id: string): Crs | undefined {
  if (id === 'EPSG:4326' || id === 'EPSG:4269' || id === 'EPSG:4258') return { id, kind: 'geographic', unit: 'degree' }
  if (id === 'EPSG:3857' || id === 'EPSG:26918' || /^EPSG:32[67](?:0[1-9]|[1-5][0-9]|60)$/u.test(id)) {
    return { id, kind: 'projected', unit: 'meter' }
  }
}

function declaredCrs(node: WorkflowNodeV2, port: WorkflowPortContract, isLiteral: boolean): Crs | undefined {
  const parameter = port.crsFromParam
  const raw = parameter === undefined ? (isLiteral ? node.declaredCrs : undefined)
    : parameter.split('.').reduce<unknown>((value, key) =>
      value && typeof value === 'object' && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined,
    node.params)
  if (raw === undefined && !isLiteral && parameter === undefined) return
  const id = typeof raw === 'number' && Number.isSafeInteger(raw) ? `EPSG:${raw}` : raw
  const crs = typeof id === 'string' ? findCrs(id) : undefined
  if (!crs) failWorkflow(node, 'UNDECLARED_CRS', { port: port.name, ...(parameter ? { path: parameter } : {}) })
  return crs
}

function declaredUnit(node: WorkflowNodeV2, port: string): Unit {
  const unit = workflowUnit.safeParse(node.declaredUnit)
  if (!unit.success) failWorkflow(node, 'UNDECLARED_UNIT', { port })
  return unit.data
}

function inheritedPort(port: WorkflowPortContract, inputs: ReadonlyMap<string, WorkflowPortValue>) {
  if (port.crsPolicy !== 'same_as_input' && port.unitPolicy !== 'same_as_input') return
  if (port.sameAsInput !== undefined) return inputs.get(port.sameAsInput)
  const candidates = [...inputs].filter(([name, value]) =>
    name !== port.name && (port.crsPolicy === 'not_spatial' || value.crs !== undefined))
  if (candidates.length === 1) return candidates[0]?.[1]
}

function validatePort(node: WorkflowNodeV2, port: WorkflowPortContract, value: WorkflowPortValue,
  inputs: ReadonlyMap<string, WorkflowPortValue>, edgeId?: string) {
  const at = { port: port.name, ...(edgeId === undefined ? {} : { edgeId }) }
  const fileBackedChart = node.kind === 'tool' && node.toolName === 'map.statistics.chart'
    && port.name === 'sourcePath' && value.dataType === 'workspace-file'
  if (port.dataType !== value.dataType && !fileBackedChart) failWorkflow(node, 'TYPE_MISMATCH', at)
  const inherited = inheritedPort(port, inputs)
  const { crs } = value
  if (port.crsPolicy === 'not_spatial') {
    if (crs) failWorkflow(node, 'CRS_MISMATCH', at)
  } else {
    if (!crs || (port.crsPolicy === 'same_as_input' && !inherited?.crs)) failWorkflow(node, 'UNDECLARED_CRS', at)
    const parameter = declaredCrs(node, port, false)
    if ((parameter && parameter.id !== crs.id) || (port.crsChoices && !port.crsChoices.includes(crs.id))
      || (port.crsPolicy === 'same_as_input' && inherited?.crs?.id !== crs.id)
      || (port.crsPolicy === 'projected' && crs.kind !== 'projected')
      || (port.crsPolicy === 'geographic' && crs.kind !== 'geographic')) failWorkflow(node, 'CRS_MISMATCH', at)
  }
  const expectedUnit = port.unitPolicy === 'same_as_input' ? inherited?.unit : port.unitPolicy
  if (expectedUnit === undefined) failWorkflow(node, 'UNDECLARED_UNIT', at)
  if ((crs && (value.unit === 'meter' || value.unit === 'degree') && value.unit !== crs.unit)
    || (expectedUnit !== 'any_declared' && expectedUnit !== value.unit)) failWorkflow(node, 'UNIT_MISMATCH', at)
}

function checkNodeDeclaration(node: WorkflowNodeV2, port: WorkflowPortContract, value: WorkflowPortValue, edgeId?: string) {
  const at = { port: port.name, ...(edgeId === undefined ? {} : { edgeId }) }
  if (node.declaredCrs !== undefined) {
    const crs = findCrs(node.declaredCrs)
    if (!crs) failWorkflow(node, 'UNDECLARED_CRS', at)
    if (crs.id !== value.crs?.id) failWorkflow(node, 'CRS_MISMATCH', at)
  }
  if (node.declaredUnit !== undefined && declaredUnit(node, port.name) !== value.unit) {
    failWorkflow(node, 'UNIT_MISMATCH', at)
  }
}

function resolveValue(node: WorkflowNodeV2, port: WorkflowPortContract, inherited?: WorkflowPortValue): WorkflowPortValue {
  const inheritedCrs = port.crsPolicy === 'same_as_input' ? inherited?.crs : undefined
  const crs = port.crsPolicy === 'not_spatial' ? undefined : (inheritedCrs ?? declaredCrs(node, port, true))
  const inheritedUnit = port.unitPolicy === 'same_as_input' ? inherited?.unit : undefined
  const unit = port.unitPolicy === 'any_declared' || port.unitPolicy === 'same_as_input'
    ? inheritedUnit ?? declaredUnit(node, port.name)
    : port.unitPolicy
  return { dataType: port.dataType, ...(crs ? { crs } : {}), unit }
}

function structuralPorts(node: WorkflowNodeV2) {
  const dataType = portDataType.safeParse(node.params.dataType)
  if (!dataType.success || (node.kind === 'fan_out' && dataType.data.endsWith('[]'))) {
    failWorkflow(node, 'INVALID_WORKFLOW', { path: 'params.dataType' })
  }
  const spatial = node.declaredCrs !== undefined || /^(?:vector|raster|raster-band|raster-mask|point-table)(?:\[\])?$/u.test(dataType.data)
  const output: WorkflowPortContract = {
    name: 'output', dataType: dataType.data, crsPolicy: spatial ? 'any_declared' : 'not_spatial',
    unitPolicy: spatial || node.declaredUnit !== undefined ? 'any_declared' : 'unitless',
  }
  const input: WorkflowPortContract = {
    ...output, name: 'input', required: true,
    dataType: node.kind === 'fan_out' ? `${dataType.data}[]` : dataType.data,
  }
  return { inputs: node.kind === 'input' ? [] : [input], outputs: node.kind === 'output' ? [] : [output] }
}

function available(node: WorkflowNodeV2, port: WorkflowPortContract) {
  return port.unavailableWithParam === undefined || !Object.hasOwn(node.params, port.unavailableWithParam)
}

/**
 * Describe ports offered by an authored node, including those without bindings.
 * @param node - Authored node.
 * @param contract - Reviewed tool declaration, absent for structural nodes.
 * @returns Visible ports with their declared data, coordinate and unit policies.
 */
export function describeWorkflowPorts(node: WorkflowNodeV2, contract: WorkflowToolContract | undefined): {
  inputs: WorkflowPortContract[]
  outputs: WorkflowPortContract[]
} {
  if (node.kind === 'tool' && !contract) failWorkflow(node, 'UNDECLARED_WORKFLOW_CONTRACT')
  const { inputs, outputs } = contract ?? (node.kind === 'reduce' ? workflowReducePorts() : structuralPorts(node))
  return {
    inputs: inputs.filter(port => available(node, port)),
    outputs: outputs.filter(port => available(node, port)),
  }
}

/**
 * Validate a node's bindings and resolve its connected output declarations.
 * @param node - Authored node being compiled.
 * @param contract - Validated tool declaration, absent for structural nodes.
 * @param incoming - One edge per bound input.
 * @param outgoing - Edges that consume output ports.
 * @param source - Look up a validated upstream port by edge.
 * @returns Resolved output descriptions used by downstream nodes.
 */
export function resolveWorkflowPorts(node: WorkflowNodeV2, contract: WorkflowToolContract | undefined,
  incoming: ReadonlyMap<string, WorkflowEdgeV2>, outgoing: readonly WorkflowEdgeV2[],
  source: (edge: WorkflowEdgeV2) => WorkflowPortValue | undefined): Map<string, WorkflowPortValue> {
  const { inputs, outputs } = describeWorkflowPorts(node, contract)
  for (const [name, edge] of incoming) {
    if (!inputs.some(port => port.name === name)) {
      failWorkflow(node, 'UNKNOWN_PORT', { port: name, edgeId: edge.edgeId })
    }
  }
  const values = new Map<string, WorkflowPortValue>()
  for (const port of inputs) {
    const edge = incoming.get(port.name)
    const literal = contract !== undefined && Object.hasOwn(node.params, port.name)
    if (edge) {
      if (literal) failWorkflow(node, 'DUPLICATE_INPUT_BINDING', { port: port.name, edgeId: edge.edgeId })
      const value = source(edge)
      if (!value) failWorkflow(node, 'UNKNOWN_PORT', { port: edge.fromPort, edgeId: edge.edgeId })
      values.set(port.name, value)
    } else if (literal && node.params[port.name] !== null) {
      const value = resolveValue(node, port)
      if (port.crsPolicy !== 'not_spatial') {
        if (node.declaredUnit === undefined) failWorkflow(node, 'UNDECLARED_UNIT', { port: port.name })
        checkNodeDeclaration(node, port, value)
      }
      values.set(port.name, value)
    } else if (port.required) {
      failWorkflow(node, 'MISSING_REQUIRED_INPUT', { port: port.name })
    }
  }
  for (const port of inputs) {
    const value = values.get(port.name)
    if (!value) continue
    validatePort(node, port, value, values, incoming.get(port.name)?.edgeId)
    if (!contract) checkNodeDeclaration(node, port, value, incoming.get(port.name)?.edgeId)
  }

  const resolved = new Map<string, WorkflowPortValue>()
  const consumers = new Map(outgoing.map(edge => [edge.fromPort, edge]))
  for (const port of outputs) {
    const edge = consumers.get(port.name)
    const spatialDeclaration = port.crsPolicy !== 'not_spatial'
      && (node.kind === 'input' || node.declaredCrs !== undefined || node.declaredUnit !== undefined)
    if (!edge && !port.crsFromParam && !spatialDeclaration && node.kind !== 'reduce') continue
    const passthrough = !contract ? values.get('input') : undefined
    const inherited = inheritedPort(port, values)
    const value = passthrough ? { ...passthrough, dataType: port.dataType } : resolveValue(node, port, inherited)
    validatePort(node, port, value, values, edge?.edgeId)
    if (!contract || value.crs) checkNodeDeclaration(node, port, value, edge?.edgeId)
    resolved.set(port.name, value)
  }
  for (const edge of outgoing) {
    if (!resolved.has(edge.fromPort)) failWorkflow(node, 'UNKNOWN_PORT', { port: edge.fromPort, edgeId: edge.edgeId })
  }
  return resolved
}
