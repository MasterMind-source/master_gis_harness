import type { InferArgs, ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'

export const pluginId = 'gis-network-route'
export const toolName = 'network.route'
const text = { required: true, type: 'string' } as const
const number = { required: true, type: 'number' } as const
const endpoint = { required: true, type: 'object', additionalProperties: false, properties: { nodeId: text } } as const

export const parameters = {
  graphManifest: { ...text, description: 'Authorized assets/<graph>/manifest.json.' },
  graphManifestSha256: { ...text, description: 'SHA-256 of the authorized graph manifest.' },
  origin: endpoint,
  destination: endpoint,
  objective: {
    required: true, type: 'object', additionalProperties: false,
    properties: {
      metric: { ...text, enum: ['length', 'time'] }, unit: { ...text, enum: ['m', 's'] },
      weightField: { ...text, enum: ['length_m', 'cost'] }, turnPolicy: { ...text, const: 'REJECT_IF_PRESENT' },
    },
  },
  limits: {
    required: true, type: 'object', additionalProperties: false,
    properties: {
      maxVisitedNodes: { ...number, description: 'Graph admission limit, 1–24000 nodes. At most 64000 directed arcs per graph and 4096 arcs per route.' },
      timeoutMs: { ...number, description: 'Requested wall-clock limit in milliseconds, 500–15000.' },
    },
  },
  outputName: { ...text, description: 'Unused directory name under the Session runs directory.' },
} as const satisfies ParameterSchemaSpec

export type RouteRequest = InferArgs<typeof parameters>
export const output = {
  type: 'object', additionalProperties: false,
  properties: {
    schema_id: { ...text, const: 'gis-harness/network-route-result@1.0' },
    status: { ...text, const: 'SUCCEEDED' },
    call_id: text, session_id: text, graph_id: text,
    metric: { ...text, enum: ['length', 'time'] }, unit: { ...text, enum: ['m', 's'] },
    node_count: number, arc_count: number, total_cost: number,
    route_ref: text, receipt_ref: text, scientific_validation: { ...text, const: 'UNVERIFIED' },
  },
} as const satisfies ValueSchemaSpec
