/** Bind reviewed frozen calls and constrain approval carry-over to declared parameter ranges. */
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import {
  compileGisWorkflowV2, lookupWorkflowToolContract, WorkflowValidationError,
  type CompiledGisWorkflowV2, type GisWorkflowV2, type WorkflowBudget, type WorkflowExtensionConfig,
} from '@deepseek-ai/dsh-gis-agent-planning'
import { parseWorkflow } from './frozen-workflow.ts'

/** Host declarations absent from the frozen Session prefix. Spatial inputs are keyed by call ID. */
export interface FrozenImportOptions {
  workflowId: string
  name: string
  assetSnapshotDigest: string
  budget: WorkflowBudget
  declarations?: Readonly<Record<string, { declaredCrs: string; declaredUnit: string }>>
}

/**
 * Bind the original reviewed workspace file. The resulting revision still requires approval.
 * @param input - Decoded workflow.v1.json from the reviewed prefix.
 * @param options - Identity, pinned assets, limits and spatial input declarations.
 * @param extensions - Trusted store and signing key settings.
 * @returns A validated revision with explicit edges for consumed output paths.
 */
export function importFrozenWorkflowV1ToV2(input: unknown, options: FrozenImportOptions,
  extensions?: WorkflowExtensionConfig): CompiledGisWorkflowV2 {
  const { binding, steps } = parseWorkflow(input)
  const { workflowId, name, budget, assetSnapshotDigest, declarations } = options
  const nodes: GisWorkflowV2['nodes'] = []
  const edges: GisWorkflowV2['edges'] = []
  const produced = new Map<string, string>()
  for (const [index, step] of steps.entries()) {
    const nodeId = 'step-' + String(index + 1).padStart(10, '0')
    const toolName = step.tool
    const contract = lookupWorkflowToolContract(toolName)
    if (!contract) throw new WorkflowValidationError({ code: 'UNDECLARED_WORKFLOW_CONTRACT', nodeId, toolName })
    let params = z.record(z.string(), z.json()).parse(JSON.parse(JSON.stringify(step.parameters,
      (_key, value: unknown) => value === binding.placeholder ? binding.original : value)))
    for (const port of contract.inputs) {
      const value = params[port.name]
      if (value == null) continue
      let source = typeof value === 'string' ? produced.get(value) : undefined
      if (!source && port.crsPolicy !== 'not_spatial') {
        const declaration = declarations?.[step.callId]
        if (!declaration?.declaredCrs) throw new WorkflowValidationError({ code: 'UNDECLARED_CRS', nodeId, port: port.name })
        if (!declaration.declaredUnit) throw new WorkflowValidationError({ code: 'UNDECLARED_UNIT', nodeId, port: port.name })
        source = nodeId + '-' + port.name
        nodes.push({ kind: 'input', nodeId: source, params: { dataType: port.dataType, value },
          declaredCrs: declaration.declaredCrs, declaredUnit: declaration.declaredUnit })
      }
      if (source) {
        params = Object.fromEntries(Object.entries(params).filter(([key]) => key !== port.name))
        edges.push({ edgeId: nodeId + '-' + port.name, fromNodeId: source, fromPort: 'output', toNodeId: nodeId, toPort: port.name })
      }
    }
    nodes.push({ kind: 'tool', nodeId, toolName, params })
    if (typeof params.output === 'string' && contract.outputs.some(port => port.name === 'output')) {
      produced.set(params.output, nodeId)
    }
  }
  return compileGisWorkflowV2({ schemaVersion: 'gis-workflow.v2', workflowId, name, budget,
    assetSnapshotDigest, revision: 1, nodes, edges }, { extensions })
}

/**
 * Check whether the reviewed revision permits carrying approval forward.
 * @param prior - Previously approved plan.
 * @param next - Proposed successor with validated resource limits.
 * @returns Whether all changes are presentational or expressly allowed by the same reviewed tool.
 */
export function safeRevision(prior: CompiledGisWorkflowV2, next: CompiledGisWorkflowV2): boolean {
  const a = prior.approvalDigests
  const b = next.approvalDigests
  if (a.graphDigest !== b.graphDigest || a.assetSnapshotDigest !== b.assetSnapshotDigest || a.budgetDigest !== b.budgetDigest) {
    return false
  }
  return next.nodePlans.every(({ node, workflowContract }, index) => {
    const before = prior.nodePlans[index]?.node
    if (before?.nodeId !== node.nodeId) return false
    const allowed = workflowContract?.safeAiParamWhitelist
    for (const key of new Set([...Object.keys(before.params), ...Object.keys(node.params)])) {
      const value = node.params[key]
      if (isDeepStrictEqual(before.params[key], value)) continue
      if (!allowed || !Object.hasOwn(allowed, key)) return false
      const range = allowed[key]
      if (!range || (range.enum && !range.enum.some(choice => choice === value))) return false
      if (range.min !== undefined && (typeof value !== 'number' || value < range.min)) return false
      if (range.max !== undefined && (typeof value !== 'number' || value > range.max)) return false
    }
    return true
  })
}
