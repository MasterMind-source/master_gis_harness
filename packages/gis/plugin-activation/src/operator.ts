/** Business operator tool, v1 worker invocation, and verified result publication. */
import { lstat } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { assertObjectJsonSchema, validateJsonSchemaValue, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { publishArtifacts, SandboxError, usesOci, withSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { z } from 'zod'
import {
  ApprovedExtensionError, ApprovedExtensionStore, containsPrivateKey, digestText, extensionId, leafName,
  portablePath, readRegular, sha256, tagText,
} from './approved-extensions.ts'

const maxArtifacts = 128
const maxResultBytes = 2 ** 20
const maxRequestBytes = 2 ** 20
const resultFile = 'result.json'
const worker = join(import.meta.dirname, '../host/operator.py')
const workspacePath = z.string().max(4096).refine(portablePath)
const requestSchema = z.strictObject({
  extension_id: extensionId.optional(), capability_tag: tagText.optional(),
  snapshot_id: digestText.optional(), expected_manifest_sha256: digestText.optional(),
  inputs: z.record(leafName, workspacePath).optional(),
  params: z.record(z.string(), z.json()).optional(),
  output_dir: workspacePath.optional(),
}).refine(request => (request.extension_id === undefined) !== (request.capability_tag === undefined))

/** Operator selector, optional immutable pins, JSON parameters, and workspace file paths. */
export type OperatorRequest = z.infer<typeof requestSchema>

/** Verified file evidence. Path is Session-relative on publication, or a scratch name otherwise. */
export interface OperatorFile {
  path: string
  size_bytes: number
  sha256: string
}

/** Verified operator result after sandbox settlement and any exclusive output publication. */
export interface OperatorResult {
  value: Record<string, z.core.util.JSONType>
  files: OperatorFile[]
  extension_id: string
  snapshot_id: string
  manifest_sha256: string
  image: 'cpu' | 'sci'
  sandbox: {
    backend: 'L1_BWRAP' | 'L1_OCI'
    image: 'cpu' | 'gis-oci-cpu:v7' | 'gis-oci-sci:v9'
    network: 'none'
    exitCode: 0
    durationMs: number
    readback_verified: true
  }
}

/** Optional operator settings validated after Cordis configuration resolves. */
export const operatorConfigSchema = z.strictObject({
  storeRoot: z.string().min(1).optional(),
  publicKeyPath: z.string().min(1).optional(),
  trustDomain: z.enum(['release', 'dev-test', 'local-authoring']).optional(),
  revocationPublicKeyPath: z.string().min(1).optional(),
  maxInputBytes: z.number().int().positive().optional(),
  maxOutputBytes: z.number().int().positive().optional(),
  timeoutMs: z.number().int().positive().max(2 ** 31 - 1).optional(),
})

/** Trusted Cordis configuration for the store, signing trust, and per-call budgets. */
export type ApprovedExtensionConfig = z.infer<typeof operatorConfigSchema>

const workerResult = z.strictObject({
  value: z.record(z.string(), z.json()),
  files: z.array(leafName).max(maxArtifacts)
    .refine(names => !names.some(name => name.toLowerCase() === resultFile) && uniqueNames(names)),
})

function uniqueNames(names: readonly string[]): boolean {
  return names.length === new Set(names.map(name => name.toLowerCase())).size
}

/** @param config - Trusted Cordis settings, with optional environment fallback.
 * @returns Resolved settings when configured, or undefined when all settings are absent.
 */
export function resolveOperatorConfig(config?: ApprovedExtensionConfig) {
  const store = config?.storeRoot ?? process.env.GIS_EXTENSION_STORE_ROOT
  const key = config?.publicKeyPath ?? process.env.GIS_EXTENSION_PUBLIC_KEY_PATH
  const domain = config?.trustDomain ?? process.env.GIS_EXTENSION_TRUST_DOMAIN
  const authority = config?.revocationPublicKeyPath ?? process.env.GIS_EXTENSION_REVOCATION_PUBLIC_KEY_PATH
  if (store === undefined && key === undefined && domain === undefined && authority === undefined
    && Object.values(config ?? {}).every(value => value === undefined)) return
  if (!store || !key) throw new ApprovedExtensionError('INVALID_EXTENSION_CONFIG')
  return {
    store: new ApprovedExtensionStore(store, key, domain, authority),
    inputBytes: config?.maxInputBytes ?? 512 * 2 ** 20,
    outputBytes: config?.maxOutputBytes ?? 16 * 2 ** 20,
    timeoutMs: config?.timeoutMs ?? 120_000,
  }
}

function objectSchema(schema: unknown) {
  if (Buffer.byteLength(JSON.stringify(schema)) > 8192) throw new ApprovedExtensionError('EXTENSION_SNAPSHOT_INVALID')
  try {
    assertObjectJsonSchema(schema)
  } catch (error) {
    throw new ApprovedExtensionError('EXTENSION_SNAPSHOT_INVALID', error)
  }
  return schema
}

/** @param config - Verified deployment settings.
 * @param input - Tool arguments from a model or trusted caller.
 * @param cwd - Authorized Session workspace, when available.
 * @param cancellation - Caller and plugin lifetime cancellation.
 * @returns Verified result after sandbox settlement and any requested publication.
 */
export async function executeOperator(config: NonNullable<ReturnType<typeof resolveOperatorConfig>>, input: unknown,
  cwd: string | undefined, cancellation: AbortSignal): Promise<OperatorResult> {
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(config.timeoutMs)])
  signal.throwIfAborted()
  const parsed = requestSchema.safeParse(input)
  if (!parsed.success) throw new ApprovedExtensionError('INVALID_EXTENSION_REQUEST', parsed.error)
  if (!cwd || !isAbsolute(cwd) || resolve(cwd) !== cwd || !config.store.allowsWorkspaceRoot(cwd)) {
    throw new ApprovedExtensionError('EXTENSION_WORKSPACE_REQUIRED')
  }
  const { output_dir, params = {}, inputs = {} } = parsed.data
  const sources = Object.entries(inputs)
  const paths = Object.values(inputs)
  if (output_dir !== undefined) paths.push(output_dir)
  if (sources.length > maxArtifacts || !uniqueNames(Object.keys(inputs))
    || paths.some(path => !config.store.allowsWorkspacePath(join(cwd, path)))) {
    throw new ApprovedExtensionError('EXTENSION_PATH_DENIED')
  }
  const selected = await config.store.operator(parsed.data, signal)
  const outputSchema = selected.contract.output_schema === undefined ? undefined : objectSchema(selected.contract.output_schema)
  if (validateJsonSchemaValue(objectSchema(selected.schema), params).length) {
    throw new ApprovedExtensionError('INVALID_EXTENSION_REQUEST')
  }

  const invocation = {
    entrypoint: selected.entrypoint,
    request: {
      protocol: 'gis.extension.invoke.v1', kind: 'operator', params,
      inputs: Object.fromEntries(sources.map(([name]) => [name, '/input/' + name])),
      output_dir: '/output',
    },
  }
  const requestText = JSON.stringify(invocation)
  if (Buffer.byteLength(requestText) > maxRequestBytes || containsPrivateKey(requestText)) {
    throw new ApprovedExtensionError('INVALID_EXTENSION_REQUEST')
  }

  const image = selected.image_profile === 'sci' ? 'sci' : 'gis-oci-cpu'
  const oci = usesOci(image)
  const workspace = output_dir === undefined ? undefined : await lstat(cwd, { bigint: true })
  if (workspace && !workspace.isDirectory()) throw new ApprovedExtensionError('EXTENSION_WORKSPACE_REQUIRED')
  const started = performance.now()
  const result = await withSandbox({
    root: cwd, worker, image,
    inputs: sources.map(([name, path]) => ({ name, path, maxBytes: config.inputBytes })),
    inputBytes: config.inputBytes, outputBytes: config.outputBytes, stdoutBytes: 8192,
    extensionSnapshot: selected.mount,
  }, signal, async (job) => {
    const { outputs } = await job.run(invocation)
    const json = Object.hasOwn(outputs, resultFile) ? outputs[resultFile] : undefined
    if (!json || json.bytes > maxResultBytes || Object.keys(outputs).length > maxArtifacts + 1) {
      throw new SandboxError('OUTPUT_QC_FAILED')
    }
    await job.readback()
    async function readVerified(name: string, record: NonNullable<typeof json>): Promise<Buffer> {
      try {
        const bytes = await readRegular(join(job.output, name), record.bytes, signal)
        if (bytes.length !== record.bytes || sha256(bytes) !== record.sha256) throw new SandboxError('OUTPUT_CHANGED')
        return bytes
      } catch (error) {
        signal.throwIfAborted()
        throw new SandboxError('OUTPUT_CHANGED', undefined, error)
      }
    }
    const raw = await readVerified(resultFile, json)
    const checked = parseResult(raw)
    if (outputSchema && validateJsonSchemaValue(outputSchema, checked.value).length
      || Object.keys(outputs).length !== checked.files.length + 1) throw new SandboxError('OUTPUT_QC_FAILED')

    const files: OperatorFile[] = []
    const artifacts: [string, Buffer][] = [[resultFile, raw]]
    for (const name of checked.files) {
      const record = Object.hasOwn(outputs, name) ? outputs[name] : undefined
      if (!record || !record.bytes) throw new SandboxError('OUTPUT_QC_FAILED')
      if (output_dir !== undefined) artifacts.push([name, await readVerified(name, record)])
      files.push({
        path: output_dir === undefined ? name : output_dir + '/' + name,
        size_bytes: record.bytes, sha256: record.sha256,
      })
    }
    return { value: checked.value, files, artifacts }
  })
  const durationMs = Math.round(performance.now() - started)
  if (output_dir !== undefined) {
    await publishArtifacts(cwd, output_dir, Object.fromEntries(result.artifacts), signal, () => {
      signal.throwIfAborted()
    }, workspace)
  }
  return {
    value: result.value, files: result.files, extension_id: selected.extension_id, snapshot_id: selected.snapshot_id,
    manifest_sha256: selected.manifest_sha256, image: selected.image_profile,
    sandbox: {
      backend: oci ? 'L1_OCI' : 'L1_BWRAP', image: image === 'sci' ? 'gis-oci-sci:v9' : oci ? 'gis-oci-cpu:v7' : 'cpu',
      network: 'none', exitCode: 0, durationMs, readback_verified: true,
    },
  }
}

function parseResult(raw: Buffer) {
  try {
    const parsed = workerResult.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)))
    if (containsPrivateKey(JSON.stringify(parsed.value))) throw new SandboxError('OUTPUT_QC_FAILED')
    return parsed
  } catch (error) {
    throw new SandboxError('OUTPUT_QC_FAILED', undefined, error)
  }
}

/** @param run - Service-owned operator invocation with teardown-aware cancellation.
 * @returns The workbench tool registered for configured hosts.
 */
export function operatorTool(
  run: (args: unknown, cwd: string | undefined, signal: AbortSignal) => Promise<OperatorResult>,
): ToolDefinition {
  return {
    name: 'gis_extension_run_operator',
    description: 'Run an approved GIS operator offline. Choose its extension ID or a unique capability tag. Supply a snapshot ID to pin the currently enabled version.',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        extension_id: { type: 'string', description: 'Approved operator identifier.' },
        capability_tag: { type: 'string', description: 'Exact capability tag used in place of an extension ID.' },
        snapshot_id: { type: 'string', description: 'Immutable snapshot SHA-256 from approved extension discovery.' },
        expected_manifest_sha256: { type: 'string', description: 'Expected SHA-256 of the signed manifest.' },
        inputs: { type: 'object', additionalProperties: { type: 'string' }, description: 'Input aliases mapped to Session-relative file paths.' },
        params: { type: 'object', additionalProperties: true, description: 'Operator parameters matching its descriptor schema.' },
        output_dir: { type: 'string', description: 'New directory relative to the Session workspace. Omit for value and file digests only.' },
      },
    },
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        required: ['value', 'files', 'extension_id', 'snapshot_id', 'manifest_sha256', 'image', 'sandbox'],
        properties: {
          value: { type: 'object', additionalProperties: true },
          files: { type: 'array', items: {
            type: 'object', additionalProperties: false, required: ['path', 'size_bytes', 'sha256'],
            properties: { path: { type: 'string' }, size_bytes: { type: 'integer' }, sha256: { type: 'string' } },
          } },
          extension_id: { type: 'string' }, snapshot_id: { type: 'string' }, manifest_sha256: { type: 'string' },
          image: { type: 'string', enum: ['cpu', 'sci'] },
          sandbox: {
            type: 'object', additionalProperties: false,
            required: ['backend', 'image', 'network', 'exitCode', 'durationMs', 'readback_verified'],
            properties: {
              backend: { type: 'string', enum: ['L1_BWRAP', 'L1_OCI'] }, image: { type: 'string' },
              network: { type: 'string', const: 'none' }, exitCode: { type: 'integer', const: 0 },
              durationMs: { type: 'integer' }, readback_verified: { type: 'boolean', const: true },
            },
          },
        },
      },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    execute: (args, exec) => run(args, exec.agent?.session.header.cwd, exec.signal),
  }
}
