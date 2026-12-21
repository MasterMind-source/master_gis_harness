/** Validate and freeze the native arguments for the operator and codec workflow tools. */
import { isDeepStrictEqual } from 'node:util'
import { scientificDataFormat } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { assertObjectJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { workflowExtensionBindingSchema, type WorkflowNodeV2, WorkflowValidationError } from './workflow-schema.ts'
import { workflowExtensionTool } from './workflow-contracts.ts'
import {
  extensionJsonObject, extensionTag, portableExtensionPath, selectWorkflowExtension, WorkflowExtensionError,
  type WorkflowExtensionConfig,
} from './workflow-extension-store.ts'

const { extension_id, snapshot_id, manifest_sha256 } = workflowExtensionBindingSchema.shape
const lookupFields = {
  extension_id: extension_id.optional(),
  capability_tag: extensionTag.optional(),
  snapshot_id: snapshot_id.optional(),
  expected_manifest_sha256: manifest_sha256.optional(),
  params: extensionJsonObject.optional(),
}
const workspacePath = z.string().max(4096).refine(portableExtensionPath)
const leafName = z.string().regex(/^[\w-][\w.-]{0,127}$/u).refine(portableExtensionPath)
const operatorRequest = z.strictObject({
  ...lookupFields,
  inputs: z.record(leafName, workspacePath).optional(),
  output_dir: workspacePath.optional(),
}).superRefine((request, ctx) => {
  if ((request.extension_id && request.capability_tag)
    || (!request.extension_id && !request.capability_tag && !request.snapshot_id)) {
    ctx.addIssue({ code: 'custom', path: ['extension_id'], message: 'Select one operator' })
  }
  const names = Object.keys(request.inputs ?? {})
  if (names.length > 128 || new Set(names.map(name => name.toLowerCase())).size !== names.length) {
    ctx.addIssue({ code: 'custom', path: ['inputs'], message: 'Use distinct input names' })
  }
})

const maxDecodedBytes = 512 * 2 ** 20
const scalarText = z.string().min(1).max(256).refine(value => value.isWellFormed() && value.trim() === value && !/\p{Cc}/u.test(value))
const dimensions = z.int().positive().max(1_000_000)
const targetGrid = z.strictObject({
  bounds: z.tuple([z.number(), z.number(), z.number(), z.number()]),
  width: dimensions,
  height: dimensions,
}).refine(({ bounds: [west, south, east, north], width, height }) =>
  west < east && south < north && width * height <= maxDecodedBytes)

const codecRequest = z.strictObject({
  ...lookupFields,
  capability_tag: scalarText.optional(),
  codec_extension_id: extension_id.optional(),
  codec_params: extensionJsonObject.optional(),
  input_path: workspacePath.optional(),
  output_dir: workspacePath.optional(),
  output_path: workspacePath.optional(),
  format: z.string().regex(/^[a-z][a-z0-9_.+-]{0,127}$/u).optional(),
  variable: scalarText.optional(),
  time_slice: z.union([z.int().nonnegative(), z.iso.datetime(), z.literal('none')]).optional(),
  level: z.union([z.number(), z.literal('none')]).optional(),
  crs: z.string().regex(/^[A-Z][A-Z0-9_-]{0,31}:[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u).optional(),
  qa_mask: z.strictObject({
    variable: scalarText,
    accepted_values: z.array(z.int()).min(1).max(256).refine(values => new Set(values).size === values.length),
  }).optional(),
  target_grid: z.union([targetGrid, z.literal('native')]).optional(),
  max_decompressed_bytes: z.int().positive().max(maxDecodedBytes).optional(),
  max_chunks: z.int().positive().max(65_536).optional(),
}).superRefine((request, ctx) => {
  for (const [first, second] of [
    ['output_dir', 'output_path'], ['codec_extension_id', 'extension_id'], ['params', 'codec_params'],
  ] as const) {
    if (request[first] !== undefined && request[second] !== undefined) {
      ctx.addIssue({ code: 'custom', path: [second], message: 'Specify one field' })
    }
  }
  const source = request.input_path
  for (const field of ['output_dir', 'output_path'] as const) {
    const path = request[field]
    if (path !== undefined && source !== undefined &&
      (path === source || source.startsWith(path + '/') || path.startsWith(source + '/'))) {
      ctx.addIssue({ code: 'custom', path: [field], message: 'Output overlaps the input' })
    }
  }
})

const multidimensional = new Set(['netcdf', 'hdf5', 'zarr'])

type ToolNode = Extract<WorkflowNodeV2, { kind: 'tool' }>
type Decode = z.infer<typeof codecRequest>
type Select = Parameters<typeof selectWorkflowExtension>[1]
type AccessMode = Parameters<typeof selectWorkflowExtension>[2]

function refuse(node: ToolNode, code: WorkflowExtensionError['code'], path?: string, cause?: unknown): never {
  throw new WorkflowValidationError({ code, nodeId: node.nodeId, toolName: node.toolName, ...(path && { path }) }, { cause })
}

function parseRequest<T>(node: ToolNode, schema: z.ZodType<T>): T {
  const parsed = schema.safeParse(node.params)
  if (!parsed.success) refuse(node, 'INVALID_EXTENSION_REQUEST', ['params', ...(parsed.error.issues[0]?.path ?? [])].join('.'))
  return parsed.data
}

function resolveSelection(node: ToolNode, selector: Select, config: WorkflowExtensionConfig | undefined, mode: AccessMode) {
  if (selector.snapshotId !== undefined && selector.manifestDigest === undefined) {
    refuse(node, 'INVALID_EXTENSION_REQUEST', 'params.expected_manifest_sha256')
  }
  try {
    return selectWorkflowExtension(config, selector, mode)
  } catch (error) {
    if (error instanceof WorkflowExtensionError) refuse(node, error.code, 'extensionBinding', error)
    throw error
  }
}

function checkDecodeAxes(node: ToolNode, request: Decode, ...formats: (string | undefined)[]): void {
  if (!formats.some(format => format !== undefined && multidimensional.has(format))) return
  const missing = ['variable', 'time_slice', 'level', 'crs', 'target_grid'].find(field => !Object.hasOwn(request, field))
  if (missing) refuse(node, 'AMBIGUOUS_FORMAT_REQUEST', 'params.' + missing)
}

function validateDescriptor(node: ToolNode, selected: ReturnType<typeof selectWorkflowExtension>, params: unknown): void {
  const { schema, contract } = selected
  const checked = (shape: unknown) => {
    if (Buffer.byteLength(JSON.stringify(shape)) > 8192) throw new WorkflowExtensionError('EXTENSION_SNAPSHOT_INVALID')
    assertObjectJsonSchema(shape)
    return shape
  }
  let input: ReturnType<typeof checked>
  try {
    input = checked(schema)
    if (contract.output_schema !== undefined) checked(contract.output_schema)
  } catch (cause) {
    refuse(node, 'EXTENSION_SNAPSHOT_INVALID', 'extensionBinding', cause)
  }
  if (validateJsonSchemaValue(input, params ?? {}).length) refuse(node, 'INVALID_EXTENSION_REQUEST', 'params.params')
}

function bindOperator(node: ToolNode, config: WorkflowExtensionConfig | undefined, mode: AccessMode) {
  const {
    capability_tag, extension_id, snapshot_id, expected_manifest_sha256, ...args
  } = parseRequest(node, operatorRequest)
  const selected = resolveSelection(node, {
    kind: 'operator', extensionId: extension_id, capability: capability_tag,
    snapshotId: snapshot_id, manifestDigest: expected_manifest_sha256,
  }, config, mode)
  return { selected, args: { ...args, extension_id: selected.extension_id } }
}

function bindCodec(node: ToolNode, config: WorkflowExtensionConfig | undefined, boundInput: boolean, mode: AccessMode) {
  const { extension_id, codec_extension_id, snapshot_id, expected_manifest_sha256, codec_params, ...args } =
    parseRequest(node, codecRequest)
  if (boundInput && args.input_path !== undefined) {
    throw new WorkflowValidationError({ code: 'DUPLICATE_INPUT_BINDING', nodeId: node.nodeId, port: 'input_path' })
  }
  if (!boundInput && args.input_path === undefined) refuse(node, 'INVALID_EXTENSION_REQUEST', 'params.input_path')
  if (boundInput && args.format === undefined) refuse(node, 'AMBIGUOUS_FORMAT_REQUEST', 'params.format')
  const path = args.input_path
  const detected = path === undefined ? undefined : scientificDataFormat(path)?.format
  const format = args.format ?? detected
  const id = codec_extension_id ?? extension_id
  if (!format && !args.capability_tag && !id && !snapshot_id) refuse(node, 'AMBIGUOUS_FORMAT_REQUEST', 'params.format')
  checkDecodeAxes(node, args, format, detected)
  const selected = resolveSelection(node, {
    kind: 'codec', extensionId: id, capability: args.capability_tag ?? format,
    snapshotId: snapshot_id, manifestDigest: expected_manifest_sha256,
  }, config, mode)
  const decodedFormat = format ?? args.capability_tag ??
    (selected.capability_tags.length === 1 ? selected.capability_tags[0] : undefined)
  if (!decodedFormat) refuse(node, 'AMBIGUOUS_FORMAT_REQUEST', 'params.format')
  checkDecodeAxes(node, args, decodedFormat)
  const params = args.params ?? codec_params
  return { selected, args: { ...args, ...(params !== undefined && { params }), codec_extension_id: selected.extension_id } }
}

/** @param node - Authored tool node or previously frozen invocation. @param config - Trusted store paths.
 * @param requireFrozen - Require exact saved metadata and arguments before reading a snapshot.
 * @param boundInput - Codec path supplied by an incoming edge. Its format must be explicit at approval.
 * @param mode - Require the live execution selection at dispatch.
 */
export function freezeWorkflowExtension(node: ToolNode, config: WorkflowExtensionConfig | undefined,
  requireFrozen: boolean, boundInput = false, mode?: AccessMode): void {
  const tool = workflowExtensionTool(node.toolName)
  const binding = node.extensionBinding
  if (!tool) {
    if (binding !== undefined) refuse(node, 'EXTENSION_MANIFEST_MISMATCH', 'extensionBinding')
    return
  }
  if ((requireFrozen && !binding) || (binding &&
    (node.params.snapshot_id !== binding.snapshot_id || node.params.expected_manifest_sha256 !== binding.manifest_sha256
      || node.params[tool.kind === 'operator' ? 'extension_id' : 'codec_extension_id'] !== binding.extension_id))) {
    refuse(node, 'EXTENSION_MANIFEST_MISMATCH', 'extensionBinding')
  }
  const { selected, args } = tool.kind === 'operator' ? bindOperator(node, config, mode) : bindCodec(node, config, boundInput, mode)
  validateDescriptor(node, selected, args.params)
  const { extension_id, kind, snapshot_id, manifest_sha256, image_profile } = selected
  const verified = { extension_id, kind, snapshot_id, manifest_sha256, image_profile }
  const params = extensionJsonObject.parse({ ...args, snapshot_id, expected_manifest_sha256: manifest_sha256 })
  if (binding && (!isDeepStrictEqual(binding, verified) || !isDeepStrictEqual(node.params, params))) {
    refuse(node, 'EXTENSION_MANIFEST_MISMATCH', 'extensionBinding')
  }
  node.extensionBinding = verified
  node.params = params
}
