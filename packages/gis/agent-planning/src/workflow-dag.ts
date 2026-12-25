/** Cordis tool entry point for the Stage 1 workflow slot. */
import type { Context } from '@deepseek-ai/cordis'
import { emitReceiptV2, receiptV2Fields } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { defineTool, ToolArgsError, type ParameterSchemaSpec, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { workflowDagRequests, type WorkflowDagAction, type WorkflowDagInput, type WorkflowDagOperations } from './workflow-dag-contract.ts'
import { gisWorkflowV2Schema, workflowCsvBatchExample } from './workflow-schema.ts'

/** Canonical V8 slot ID. */
export const name = 'gis-workflow-dag'
/** Workflow operations are available where the scheduler and tools are mounted. */
export const inject = ['tools', 'gisWorkflowDagTools']

const version = '0.1.0'
const text = { type: 'string', required: true } as const
const object = { type: 'object', required: true, additionalProperties: true } as const
const workflowShape = gisWorkflowV2Schema.shape
const csvGuidance = 'Use csv or rows per source. Map file ports to path columns and resource ports to resource columns. ' +
  'Use params.batch.outputs for distinct sample output paths.'

function workflowParameter(csvExample: string) {
  return {
    ...object,
    description: [
      `Set schemaVersion to "${workflowShape.schemaVersion.value}". Required fields are ${Object.keys(workflowShape).join(', ')}.`,
      'Set revision to 1 for a new graph. ' +
      'Pin the current assetSnapshotDigest from gis.asset.list when the review needs an asset snapshot. ' +
      `Use "none" for an unpinned graph. Budget fields are ${Object.keys(workflowShape.budget.shape).join(', ')}.`,
      'Each node has nodeId, kind and params. Tool nodes add toolName. Input, output and fan_out nodes use params.dataType. ' +
      'Label spatial inputs with declaredCrs and declaredUnit when the tool requires them.',
      'Each edge has edgeId, fromNodeId, fromPort, toNodeId and toPort. Connect tool ports by name. ' +
      'An input node emits output and an output node receives input.',
      csvExample,
      csvGuidance,
      'A reduce node summarizes a batch. ' +
      'Connect fan_out.output to the tool input port, then connect the tool value port to reduce.input. ' +
      'For a numeric field set strategy to numeric-summary, strategyVersion to 2 and valueField to the field name. ' +
      'The reduce node exposes summary and chart ports.',
      'For scientific datasets, gis_format_decode accepts input_path, emits value as JSON and emits artifact_ref as workspace-file. ' +
      'GeoParquet returns row_count in value. Connect reduce.chart to map.statistics.chart.chart to render a summary. ' +
      'The chart tool emits outputs as chart-artifact[].',
    ].join(' '),
  }
}

const createWorkflow = workflowParameter(
  `For a CSV file batch, use these nodes and edges with the workflow fields above. \`${JSON.stringify(workflowCsvBatchExample)}\``,
)
const workflow = workflowParameter('For a CSV file batch, use workspace-file[] on the input node and workspace-file on fan_out. ' +
  'Set params.batch with keyFields and sources. Each source declares columns and inputs. See the example in gis.workflow.create.')
const run = { runId: text }
const fence = {
  ...run, expectedRevision: { type: 'integer', required: true },
  expectedLeaseGeneration: { type: 'integer', required: true },
} as const
const output = {
  schema: { type: 'object', additionalProperties: false, properties: {
    ...receiptV2Fields,
    plugin: { ...text, const: name }, pluginVersion: { ...text, const: version }, tool: text,
    success: { type: 'boolean', required: true }, callId: text,
    sessionId: { oneOf: [{ type: 'string' }, { type: 'null' }], required: true }, readback: object,
  } },
  render: (_args: unknown, value: object) => [{ type: 'text' as const, text: JSON.stringify(value) }],
} as const

/** Register nine workflow operations in the owning Cordis scope.
 * @param ctx - Scoped tool registry and workflow scheduler.
 */
export function apply(ctx: Context): void {
  const operations: WorkflowDagOperations = ctx.gisWorkflowDagTools
  function dispatch<K extends WorkflowDagAction>(action: K, input: WorkflowDagInput<K>, execution: ToolRunContext) {
    return operations[action](input, execution)
  }

  function register(action: WorkflowDagAction, description: string, parameters: ParameterSchemaSpec) {
    const parser = workflowDagRequests[action]
    ctx.effect(() => ctx.tools.register(defineTool({
      name: `gis.workflow.${action}`,
      description, parameters, output,
      async execute(input, execution) {
        const parsed = parser.safeParse(input)
        if (!parsed.success) throw new ToolArgsError(parsed.error.issues.map(issue => issue.path.join('.') + ' ' + issue.message))
        const { ok, readback } = await dispatch(action, parsed.data, execution)
        const identity = {
          plugin: name, pluginVersion: version, tool: execution.name, success: ok,
          callId: execution.callId, sessionId: execution.agent?.session.id ?? null,
        } as const
        return emitReceiptV2({ ...identity, readback })
      },
    })))
  }

  register('create', 'Compile a GIS workflow and create a run awaiting approval. Use the returned digests and fence values ' +
    'to request approval, then queue the approved run.', { workflow: createWorkflow })
  register('validate', 'Check a GIS workflow for CRS, unit and tool contract errors. Compare dirty nodes with an existing run when supplied.',
    { workflow, runId: { type: 'string' } })
  register('import_v1', 'Import a reviewed workflow.v1 document with explicit asset, budget and spatial declarations.',
    { workflow: object, options: object })
  register('approve', 'Request human approval of the four reviewed digests for the exact run revision.',
    { ...fence, graphDigest: text, paramsDigest: text, assetSnapshotDigest: text, budgetDigest: text })
  register('run', 'Queue an approved workflow to run serially when the Session is idle.', fence)
  register('run_node', 'Queue one approved node with completed dependencies. Reuse verified clean results.',
    { ...fence, nodeId: text })
  register('control', 'Pause, resume or cancel a workflow run.',
    { ...fence, action: { ...text, enum: ['pause', 'resume', 'cancel'] } })
  register('propose_revision', 'Submit one bounded AI revision with its rationale. Unsafe edits require a new human approval.',
    { ...fence, workflow, rationale: text })
  register('status', 'Inspect workflow progress, approval digests and any recorded refusal.', run)
}
