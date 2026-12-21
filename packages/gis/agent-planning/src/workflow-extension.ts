/** Validate and freeze native arguments for signed workflow extensions. */
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { scientificDataFormat } from '@deepseek-ai/dsh-gis-plugin-catalog/contracts'
import { assertObjectJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import type { WorkflowCreationBackfill } from './workflow-dag-contract.ts'
import { workflowExtensionBindingSchema, workflowQgisProcessingParamsSchema, type WorkflowNodeV2, WorkflowValidationError } from './workflow-schema.ts'
import { qgisProcessingKind, qgisProcessingTool, workflowExtensionIdField, workflowExtensionTool } from './workflow-contracts.ts'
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
type CreationSnapshot = Pick<WorkflowCreationBackfill, 'snapshotId' | 'manifestDigest'> & { capability: string }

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

function validateDescriptor(node: ToolNode, selected: ReturnType<typeof selectWorkflowExtension>, args: Record<string, unknown>,
  parameterField: 'params' | 'parameters'): void {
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
  if (validateJsonSchemaValue(input, args[parameterField] ?? {}).length) refuse(node, 'INVALID_EXTENSION_REQUEST', `params.${parameterField}`)
}

function bindOperator(node: ToolNode, config: WorkflowExtensionConfig | undefined, mode: AccessMode) {
  const {
    capability_tag, extension_id, snapshot_id, expected_manifest_sha256, ...args
  } = parseRequest(node, operatorRequest)
  const selected = resolveSelection(node, {
    kind: 'operator', extensionId: extension_id, capability: capability_tag,
    snapshotId: snapshot_id, manifestDigest: expected_manifest_sha256,
  }, config, mode)
  if (qgisProcessingKind.safeParse(selected.contract.kind).success ||
    selected.capability_tags.some(tag => qgisProcessingKind.safeParse(tag).success)) {
    refuse(node, 'EXTENSION_WRONG_KIND', 'extensionBinding')
  }
  return { selected, args: { ...args, extension_id: selected.extension_id } }
}

// The Processing bridge accepts the exact adapter that refuses generic operator invocation.
const processingAdapterDigest = createHash('sha256')
  .update('def run(request):\n    raise RuntimeError("Use gis_ext_qgis_processing.run")\n').digest('hex')

function bindProcessing(node: ToolNode, config: WorkflowExtensionConfig | undefined, mode: AccessMode) {
  const { snapshot_id, expected_manifest_sha256, extension_id, ...args } = parseRequest(node, workflowQgisProcessingParamsSchema)
  const { algorithmId, input, output } = args
  if (!extension_id && !snapshot_id) refuse(node, 'INVALID_EXTENSION_REQUEST', 'params.extension_id')
  if (input !== undefined && !portableExtensionPath(input)) refuse(node, 'INVALID_EXTENSION_REQUEST', 'params.input')
  if (!portableExtensionPath(output) || (input !== undefined &&
    (input === output || input.startsWith(output + '/') || output.startsWith(input + '/')))) {
    refuse(node, 'INVALID_EXTENSION_REQUEST', 'params.output')
  }
  const selected = resolveSelection(node, {
    kind: 'operator', extensionId: extension_id, snapshotId: snapshot_id, manifestDigest: expected_manifest_sha256,
  }, config, mode)
  const { contract, entrypoint, image_profile, capability_tags, files } = selected
  const { artifact } = contract
  const suffix = algorithmId === 'qgis_script' ? '.py' : '.model3'
  if (contract.kind !== algorithmId || !capability_tags.includes(algorithmId) || image_profile !== 'cpu' ||
    entrypoint.module !== 'adapter' || entrypoint.callable !== 'run' || typeof artifact !== 'string' || artifact === 'adapter.py' ||
    !/^[A-Za-z][A-Za-z0-9_]{0,63}\.(?:py|model3)$/u.test(artifact) || !artifact.endsWith(suffix) || files.length !== 2 ||
    !files.some(file => file.path === artifact && file.size_bytes <= 256 * 1024) ||
    !files.some(file => file.path === 'adapter.py' && file.sha256 === processingAdapterDigest)) {
    refuse(node, 'EXTENSION_WRONG_KIND', 'extensionBinding')
  }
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
 * @param mode - Dispatch requires live execution selection. Pinned compilation defaults to approval resume.
 * @param creation - Authoring pins and requested capability. Requires a new binding to a currently active, approved snapshot.
 */
export function freezeWorkflowExtension(node: ToolNode, config: WorkflowExtensionConfig | undefined,
  requireFrozen: boolean, boundInput = false, mode?: AccessMode, creation?: CreationSnapshot): void {
  const tool = workflowExtensionTool(node.toolName, node.params)
  const binding = node.extensionBinding
  if (!tool) {
    if (binding !== undefined || creation || (node.toolName === qgisProcessingTool &&
      ['extension_id', 'snapshot_id', 'expected_manifest_sha256'].some(key => Object.hasOwn(node.params, key)))) {
      refuse(node, 'EXTENSION_MANIFEST_MISMATCH', 'extensionBinding')
    }
    return
  }
  const { kind } = tool
  const processing = kind === 'qgis_script' || kind === 'qgis_model'
  if (binding && binding.kind !== kind) refuse(node, 'EXTENSION_WRONG_KIND', 'extensionBinding')
  if ((requireFrozen && !binding) || (binding &&
    (node.params.snapshot_id !== binding.snapshot_id ||
      node.params.expected_manifest_sha256 !== binding.manifest_sha256 ||
      node.params[workflowExtensionIdField(kind)] !== binding.extension_id))) {
    refuse(node, 'EXTENSION_MANIFEST_MISMATCH', 'extensionBinding')
  }
  let request = node
  if (creation) {
    const { snapshot_id, expected_manifest_sha256 } = node.params
    if (binding || (snapshot_id !== undefined && snapshot_id !== creation.snapshotId) ||
      (expected_manifest_sha256 !== undefined && expected_manifest_sha256 !== creation.manifestDigest)) {
      refuse(node, 'EXTENSION_MANIFEST_MISMATCH', 'extensionBinding')
    }
    request = { ...node, params: { ...node.params, snapshot_id: creation.snapshotId, expected_manifest_sha256: creation.manifestDigest } }
    mode = 'execution'
  }
  const { selected, args, parameterField } = processing
    ? { ...bindProcessing(request, config, mode ?? (binding ? 'approval-resume' : 'execution')), parameterField: 'parameters' as const }
    : { ...(kind === 'operator' ? bindOperator(request, config, mode) : bindCodec(request, config, boundInput, mode)),
      parameterField: 'params' as const }
  if (creation && (!selected.capability_tags.includes(creation.capability) || (processing && creation.capability !== kind))) {
    refuse(node, 'EXTENSION_MANIFEST_MISMATCH', 'extensionBinding')
  }
  validateDescriptor(node, selected, args, parameterField)
  const { extension_id, snapshot_id, manifest_sha256, image_profile } = selected
  const verified = { extension_id, kind, snapshot_id, manifest_sha256, image_profile }
  const params = extensionJsonObject.parse({ ...args, snapshot_id, expected_manifest_sha256: manifest_sha256 })
  if (binding && (!isDeepStrictEqual(binding, verified) || !isDeepStrictEqual(node.params, params))) {
    refuse(node, 'EXTENSION_MANIFEST_MISMATCH', 'extensionBinding')
  }
  node.extensionBinding = verified
  node.params = params
}
