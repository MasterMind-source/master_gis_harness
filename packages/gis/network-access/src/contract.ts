import type { InferArgs, ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { receiptFields } from './v8.ts'

export const pluginId = 'gis-network-access'
export const toolName = 'network.access'
const text = { required: true, type: 'string' } as const
const integer = { required: true, type: 'integer' } as const
const number = { required: true, type: 'number' } as const
const unit = { ...text, enum: ['m', 's'] } as const
const direction = { ...text, enum: ['OUTBOUND', 'INBOUND'] } as const
const threshold = { type: 'object', additionalProperties: false, properties: { value: number, unit } } as const
const summary = {
  type: 'object', additionalProperties: false,
  properties: { ...threshold.properties, reachable_node_count: integer },
} as const

export const parameters = {
  graphManifest: { ...text, description: 'Authorized assets graph or a graph built under Session runs.' },
  graphManifestSha256: { ...text, description: 'SHA-256 of the authorized graph manifest.' },
  facility: {
    required: true, type: 'object', additionalProperties: false,
    properties: { nodeId: { ...text, description: 'Set facility.nodeId to the exact nodes.node_id from graph.gpkg for the facility location and level. Inspect the nodes layer first. Never use probe or a road source ID.' } },
  },
  direction,
  thresholds: { required: true, type: 'array', items: threshold,
    description: '1–32 distinct positive cost thresholds in the graph unit.' },
  outputMode: {
    required: true, type: 'object', additionalProperties: false,
    properties: { edges: { ...text, enum: ['NONE', 'FRACTIONS'],
      description: 'FRACTIONS includes bounded directed arc intervals from 0 to 1 for each threshold.' }, coverage: { ...text, const: 'NONE' },
    mergeFacilities: { type: 'boolean', required: true, const: false } },
  },
  limits: {
    required: true, type: 'object', additionalProperties: false,
    properties: {
      maxVisitedNodes: { ...integer, description: 'Maximum node count admitted in a graph with at most 64000 directed arcs, 1–24000.' },
      maxOutputNodes: { ...integer, description: 'Maximum nodes returned across all thresholds within the 2 MiB output budget, 1–24000.' },
      timeoutMs: { ...integer, description: 'Requested wall-clock limit in milliseconds, 500–15000.' },
    },
  },
  outputName: { ...text, description: 'Unused directory name under the Session runs directory.' },
} as const satisfies ParameterSchemaSpec

export type AccessRequest = InferArgs<typeof parameters>
export const output = {
  type: 'object', additionalProperties: false,
  properties: {
    ...receiptFields,
    tool: { ...text, const: toolName }, plugin: { ...text, const: pluginId }, pluginVersion: text,
    sessionId: text, callId: text,
    schema_id: { ...text, const: 'gis-harness/network-access-result@1.0' },
    status: { ...text, const: 'SUCCEEDED' },
    call_id: text, session_id: text, graph_id: text, facility_node_id: text, direction, unit,
    node_count: integer, graph_disconnected: { type: 'boolean', required: true },
    thresholds: { type: 'array', required: true, items: summary },
    access_ref: text, receipt_ref: text, scientific_validation: { ...text, const: 'UNVERIFIED' },
  },
} as const satisfies ValueSchemaSpec
