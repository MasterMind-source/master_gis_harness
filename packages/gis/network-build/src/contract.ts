import type { InferArgs, ParameterSchemaSpec, ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import { receiptFields } from './v8.ts'
import { z } from 'zod'
import profile from './backend-profile.json' with { type: 'json' }

const string = { type: 'string', required: true } as const
const integer = { type: 'integer', required: true } as const
const number = { type: 'number', required: true } as const
const boolean = { type: 'boolean', required: true } as const
const nullableString = { oneOf: [{ type: 'string' }, { type: 'null' }], required: true } as const
const valueMap = {
  type: 'object', additionalProperties: true, required: true,
  description: 'Flat levels.valueMap from each raw road_level string to a canonical integer string (-99 to 99), e.g. {"0":"0"}. Use positive levels for bridges and negative for tunnels. Set bridgeField and tunnelField to the registered 0/1 column names or null when absent.',
} as const

export const schemaId = 'gis-harness/network-graph'
export const schemaVersion = '1.0'
export const toolName = 'network.build'
export const artifacts = ['graph.gpkg', 'qc.json', 'manifest.json'] as const
export const parameters = {
  input: { ...string, description: 'Registered relative GeoPackage path.' },
  layer: string,
  sourceIdField: string,
  outputDir: { ...string, description: 'Unused directory name in the Session runs directory.' },
  topology: {
    type: 'object', additionalProperties: false, required: true,
    properties: {
      mode: { ...string, const: 'PRENODED' },
      snapToleranceM: { ...number, const: 0 },
      coordinatePrecisionM: number,
    },
  },
  levels: {
    type: 'object', additionalProperties: false, required: true,
    properties: { levelField: string, bridgeField: nullableString, tunnelField: nullableString, valueMap },
  },
  direction: {
    type: 'object', additionalProperties: false, required: true,
    properties: { field: string, valueMap: { ...valueMap, description: 'Map every source value to FWD, REV, BOTH or CLOSED.' } },
  },
  cost: {
    type: 'object', additionalProperties: false, required: true,
    properties: {
      metric: { ...string, enum: ['length', 'time'] },
      unit: { ...string, enum: ['m', 's'] },
      speedField: nullableString,
      speedUnit: { oneOf: [{ type: 'string', enum: ['km/h', 'm/s'] }, { type: 'null' }], required: true },
      interpolation: { ...string, const: 'uniform_per_arc' },
    },
  },
  turns: {
    type: 'object', additionalProperties: false, required: true,
    properties: {
      status: { ...string, enum: ['EXPLICIT_NONE_DECLARED', 'UNKNOWN'] },
      input: { type: 'null', required: true },
      layer: { type: 'null', required: true },
      uTurn: { ...string, const: 'ALLOW' },
    },
  },
  limits: {
    type: 'object', additionalProperties: false, required: true,
    properties: { maxInputBytes: integer, maxFeatures: integer, maxNodes: integer, maxArcs: integer, timeoutMs: integer },
  },
} as const satisfies ParameterSchemaSpec

export type BuildArgs = InferArgs<typeof parameters>

/** Successful graph construction and its artifact-bound receipt. */
export const output = {
  type: 'object', additionalProperties: false,
  properties: {
    ...receiptFields,
    tool: { ...string, const: toolName }, plugin: { ...string, const: 'gis-network-build' }, pluginVersion: string,
    sessionId: string, callId: string, manifest_path: string,
    status: { ...string, const: 'SUCCEEDED' },
    graph: {
      type: 'object', additionalProperties: false, required: true,
      properties: {
        schema_id: { ...string, const: schemaId }, schema_version: { ...string, const: schemaVersion },
        graph_id: string, manifest_path: string, manifest_sha256: string,
      },
    },
    artifacts: {
      type: 'array', required: true, items: {
        type: 'object', additionalProperties: false, properties: { path: string, sha256: string, bytes: integer, media_type: string },
      },
    },
    qc: {
      type: 'object', additionalProperties: false, required: true,
      properties: {
        structural: { ...string, const: 'PASS' }, scientific: { ...string, const: 'UNVERIFIED' },
        weak_components: integer, strong_components: integer, dangling_nodes: integer, disconnected: boolean,
        limitations: { type: 'array', items: { type: 'string' }, required: true },
      },
    },
    receipt: {
      type: 'object', additionalProperties: false, required: true,
      properties: { call_id: string, session_id: string },
    },
  },
} as const satisfies ValueSchemaSpec

const count = z.number().int().nonnegative()
const checksum = z.string().regex(/^[a-f0-9]{64}$/u)
const networkx = z.string().regex(new RegExp(`^${profile.networkxReleasePattern}$`, 'u'))

/** Readiness reply identifies the exact NetworkX release loaded by the worker. */
export const workerProbe = z.strictObject({ status: z.literal('ready'), networkx })
export const workerReply = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'), networkx, graph_id: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
    qc: z.strictObject({
      structural: z.literal('PASS'), scientific: z.literal('UNVERIFIED'),
      weak_components: count, strong_components: count, dangling_nodes: count, disconnected: z.boolean(),
      limitations: z.array(z.string().max(160)).max(8),
    }),
    artifacts: z.array(z.strictObject({
      name: z.enum(artifacts), sha256: checksum, bytes: count.positive(),
    })).length(artifacts.length),
  }),
  z.strictObject({
    status: z.literal('error'),
    code: z.enum([
      'SCHEMA_UNSUPPORTED', 'CRS_UNIT', 'INVALID_GEOMETRY', 'DIRECTION_UNKNOWN', 'LEVEL_UNKNOWN',
      'AMBIGUOUS_TOPOLOGY', 'COST_INVALID', 'TURN_MAPPING', 'LIMIT_EXCEEDED', 'INPUT_CHANGED', 'BACKEND_UNAVAILABLE', 'QC_FAILED',
    ]),
    feature_ids: z.array(z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/u)).max(2),
  }),
])
