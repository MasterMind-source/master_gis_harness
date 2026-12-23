/** Dispatch a validated decode to a package-owned decoder or an approved offline codec. */
import { lstat, realpath } from 'node:fs/promises'
import { dirname, extname, isAbsolute, join, resolve } from 'node:path'
import { assertObjectJsonSchema, validateJsonSchemaValue } from '@deepseek-ai/dsh-tools'
import { publishArtifacts, SandboxError, usesOci, withSandbox, type Sandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { z } from 'zod'
import { CodecSnapshotStore, containsPrivateKey, leafName, readRegular, sha256, within } from './codec-snapshot.ts'
import { FormatDecodeError } from './format-decode-error.ts'
import { checkDecodeSelectors, resolveDecodeRequest, type ResolvedFormatDecodeRequest } from './format-decode-request.ts'
import { officialScientificCodec } from './scientific-decode.ts'

/** Trusted signing configuration. Each missing field can be supplied by the Host environment. */
export interface FormatDecodeExtensionConfig {
  /** Extension store root. Falls back to GIS_EXTENSION_STORE_ROOT. */
  storeRoot?: string
  /** Path to the trusted public key. Falls back to GIS_EXTENSION_PUBLIC_KEY_PATH. */
  publicKeyPath?: string
  /** Independently configured signing domain. Defaults to local authoring. */
  trustDomain?: 'release' | 'dev-test' | 'local-authoring'
  /** Independent revocation authority PEM. Required for release and dev-test. */
  revocationPublicKeyPath?: string
}

/** Verified file evidence with a workspace-relative path when published. */
export interface FormatDecodeFile {
  path: string
  size_bytes: number
  sha256: string
}

/** Built-in result after readback, cleanup and any requested publication. */
interface BuiltinFormatDecodeResult {
  format: string
  value: Record<string, z.core.util.JSONType>
  files: FormatDecodeFile[]
}

/** Evidence returned by an approved offline codec. */
export interface CodecDecodeResult extends BuiltinFormatDecodeResult {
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

/** Verified built-in or custom output after sandbox settlement and any requested publication. */
export type FormatDecodeResult = BuiltinFormatDecodeResult | CodecDecodeResult

/**
 * Package-owned decoder for one format. It must reject unresolved metadata choices,
 * enforce the resolved limits, and verify all files before exclusive publication.
 * @param request - Explicit selectors, canonical format, workspace-relative paths and resolved limits.
 * @param cwd - Authorized canonical Session workspace.
 * @param signal - Deadline and plugin or caller cancellation.
 * @returns Verified result after cleanup and any requested publication.
 */
export type BuiltinFormatDecoder = (
  request: ResolvedFormatDecodeRequest & { format: string }, cwd: string, signal: AbortSignal,
) => Promise<BuiltinFormatDecodeResult>

interface Options {
  workspaceRoot: string
  maxFileBytes: number
  maxOutputBytes: number
  timeoutMs: number
  extensions?: FormatDecodeExtensionConfig
}

const resultFile = 'result.json'
const maxResultBytes = 2 ** 20
const maxFiles = 128
const worker = join(import.meta.dirname, 'format-decode.py')
const workerResult = z.strictObject({
  value: z.record(z.string(), z.json()),
  files: z.array(leafName).max(maxFiles).refine((names) => {
    const folded = names.map(name => name.toLowerCase())
    return !folded.includes(resultFile) && new Set(folded).size === names.length
  }),
})

function resolveStore(config: FormatDecodeExtensionConfig | undefined): CodecSnapshotStore | undefined {
  const root = config?.storeRoot ?? process.env.GIS_EXTENSION_STORE_ROOT
  const key = config?.publicKeyPath ?? process.env.GIS_EXTENSION_PUBLIC_KEY_PATH
  const domain = config?.trustDomain ?? process.env.GIS_EXTENSION_TRUST_DOMAIN
  const authority = config?.revocationPublicKeyPath ?? process.env.GIS_EXTENSION_REVOCATION_PUBLIC_KEY_PATH
  if (root === undefined && key === undefined && domain === undefined && authority === undefined) return
  if (!root || !key) throw new FormatDecodeError('INVALID_EXTENSION_CONFIG')
  return new CodecSnapshotStore(root, key, domain, authority)
}

function objectSchema(schema: unknown) {
  if (Buffer.byteLength(JSON.stringify(schema)) > 8192) throw new FormatDecodeError('EXTENSION_SNAPSHOT_INVALID')
  try {
    assertObjectJsonSchema(schema)
    return schema
  } catch (error) {
    throw new FormatDecodeError('EXTENSION_SNAPSHOT_INVALID', error)
  }
}

type Outputs = Awaited<ReturnType<Sandbox['run']>>['outputs']
type Snapshot = NonNullable<Awaited<ReturnType<CodecSnapshotStore['select']>>>

async function readOutput(job: Sandbox, name: string, record: Outputs[string], signal: AbortSignal): Promise<Buffer> {
  try {
    const bytes = await readRegular(join(job.output, name), record.bytes, signal)
    if (bytes.length !== record.bytes || sha256(bytes) !== record.sha256) throw new SandboxError('OUTPUT_CHANGED')
    return bytes
  } catch (error) {
    signal.throwIfAborted()
    throw new SandboxError('OUTPUT_CHANGED', undefined, error)
  }
}

function parseResult(raw: Buffer, schema: ReturnType<typeof objectSchema> | undefined) {
  try {
    const result = workerResult.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)))
    if ((schema && validateJsonSchemaValue(schema, result.value).length) || containsPrivateKey(JSON.stringify(result.value))) {
      throw new SandboxError('OUTPUT_QC_FAILED')
    }
    return result
  } catch (error) {
    throw new SandboxError('OUTPUT_QC_FAILED', undefined, error)
  }
}

/** Owns decode calls and the package's built-in decoder table for one plugin lifetime. */
export class FormatDecoder {
  readonly #store: CodecSnapshotStore | undefined
  readonly #builtins: ReadonlyMap<string, BuiltinFormatDecoder>
  readonly #lifetime = new AbortController()
  readonly #pending = new Set<Promise<FormatDecodeResult>>()

  /** @param options - Trusted workspace, deadline and sandbox sizing. @param builtins - Package-owned decoders by format. */
  constructor(private readonly options: Options, builtins?: ReadonlyMap<string, BuiltinFormatDecoder>) {
    this.#store = resolveStore(options.extensions)
    this.#builtins = builtins ?? new Map(officialScientificCodec.formats.map(format => [
      format, (request, cwd, signal) =>
        officialScientificCodec.decode(request, cwd, options, signal, path => this.#store?.allowsWorkspacePath(path) !== false),
    ]))
  }

  /** @param input - Tool arguments. @param cwd - Session workspace. @param caller - Caller cancellation.
   * @returns Verified decode result after cleanup and any requested publication.
   */
  async decode(input: unknown, cwd: string | undefined, caller: AbortSignal): Promise<FormatDecodeResult> {
    const signal = AbortSignal.any([caller, this.#lifetime.signal, AbortSignal.timeout(this.options.timeoutMs)])
    const pending = this.#decode(input, cwd, signal)
    this.#pending.add(pending)
    try {
      return await pending
    } finally {
      this.#pending.delete(pending)
    }
  }

  /** Cancel outstanding decode calls and await their sandbox cleanup. */
  async dispose(): Promise<void> {
    this.#lifetime.abort()
    await Promise.allSettled(this.#pending)
  }

  async #decode(input: unknown, cwd: string | undefined, signal: AbortSignal): Promise<FormatDecodeResult> {
    signal.throwIfAborted()
    const request = resolveDecodeRequest(input)
    if (!cwd || !isAbsolute(cwd) || resolve(cwd) !== cwd || !within(resolve(this.options.workspaceRoot), cwd)
      || this.#store?.allowsWorkspaceRoot(cwd) === false) throw new FormatDecodeError('WORKSPACE_REQUIRED')
    const root = await checkedWorkspace(cwd)
    for (const path of [request.input_path, request.output_dir, request.output_path]) {
      if (path !== undefined && this.#store?.allowsWorkspacePath(join(cwd, path)) === false) {
        throw new FormatDecodeError('PATH_DENIED')
      }
    }
    const { format, extension_id, capability_tag, snapshot_id, expected_manifest_sha256, params } = request
    const custom = [extension_id, capability_tag, snapshot_id, expected_manifest_sha256, params].some(value => value !== undefined)
    if (format && !custom && !/\.zarr\.zip$/iu.test(request.input_path)) {
      const builtin = this.#builtins.get(format)
      if (builtin) return builtin({ ...request, format }, cwd, signal)
    }
    if (!this.#store && custom) throw new FormatDecodeError('EXTENSIONS_NOT_CONFIGURED')
    const codec = await this.#store?.select({
      extension_id, capability: capability_tag ?? format, snapshot_id, expected_manifest_sha256,
    }, signal)
    if (!codec) throw new FormatDecodeError(custom ? 'EXTENSION_NOT_ACTIVE' : 'UNSUPPORTED_FORMAT')
    const resolvedFormat = format ?? capability_tag ?? (codec.capability_tags.length === 1 ? codec.capability_tags[0] : undefined)
    if (!resolvedFormat) throw new FormatDecodeError('AMBIGUOUS_FORMAT_REQUEST', undefined, ['format', 'capability_tag'])
    checkDecodeSelectors(resolvedFormat, request.selectors)
    return this.#runCodec(request, resolvedFormat, codec, cwd, root, signal)
  }

  async #runCodec(request: ResolvedFormatDecodeRequest, format: string, codec: Snapshot, cwd: string,
    root: Awaited<ReturnType<typeof checkedWorkspace>>, signal: AbortSignal): Promise<CodecDecodeResult> {
    const { input_path, output_path, output_dir, params = {}, selectors } = request
    const inputSchema = objectSchema(codec.schema)
    const outputSchema = codec.contract.output_schema === undefined ? undefined : objectSchema(codec.contract.output_schema)
    if (validateJsonSchemaValue(inputSchema, params).length) {
      const required = (inputSchema.required ?? []).filter(field => /^[A-Za-z_][A-Za-z0-9_]{0,47}$/u.test(field))
        .slice(0, 12).map(field => ({ field, type: inputSchema.properties?.[field]?.type ?? null }))
      throw new FormatDecodeError('INVALID_CODEC_PARAMS', undefined, ['params'], { required })
    }
    const suffix = extname(input_path)
    const name = 'source' + (/^\.[A-Za-z0-9]{1,16}$/u.test(suffix) ? suffix : '')
    const staged = '/input/' + name
    const invocation = {
      entrypoint: codec.entrypoint,
      request: {
        protocol: 'gis.extension.invoke.v1',
        kind: 'codec',
        params,
        inputs: { source: staged },
        output_dir: '/output',
        decode: { ...selectors, format, input_path: staged },
      },
    }
    const encoded = JSON.stringify(invocation)
    if (Buffer.byteLength(encoded) > 2 ** 20 || containsPrivateKey(encoded)) {
      throw new FormatDecodeError('INVALID_FORMAT_REQUEST', undefined, ['params'])
    }
    const image = codec.image_profile === 'sci' ? 'sci' : 'gis-oci-cpu'
    const oci = usesOci(image)
    const target = output_path ?? output_dir
    const destination = target === undefined ? undefined : await checkedDestination(cwd, target)
    const started = performance.now()
    const { maxFileBytes, maxOutputBytes } = this.options
    const { value, files, products } = await withSandbox({
      root: cwd, worker, image,
      inputs: [{ name, path: input_path, maxBytes: maxFileBytes }],
      inputBytes: maxFileBytes, outputBytes: Math.min(maxOutputBytes, selectors.max_decompressed_bytes), stdoutBytes: 8192,
      extensionSnapshot: codec.mount,
    }, signal, async (job) => {
      const { outputs } = await job.run(invocation)
      const json = Object.hasOwn(outputs, resultFile) ? outputs[resultFile] : undefined
      if (!json || json.bytes > maxResultBytes || Object.keys(outputs).length > maxFiles + 1) {
        throw new SandboxError('OUTPUT_QC_FAILED')
      }
      await job.readback()
      const raw = await readOutput(job, resultFile, json, signal)
      const checked = parseResult(raw, outputSchema)
      if (Object.keys(outputs).length !== checked.files.length + 1) throw new SandboxError('OUTPUT_QC_FAILED')
      if (output_path !== undefined && checked.files.length !== 1) throw new FormatDecodeError('INVALID_CODEC_OUTPUT')
      const published: [string, Buffer][] = output_dir === undefined ? [] : [[resultFile, raw]]
      const files: FormatDecodeFile[] = []
      for (const name of checked.files) {
        const record = Object.hasOwn(outputs, name) ? outputs[name] : undefined
        if (!record?.bytes) throw new SandboxError('OUTPUT_QC_FAILED')
        if (output_dir !== undefined || output_path !== undefined) published.push([name, await readOutput(job, name, record, signal)])
        files.push({
          path: output_path ?? (output_dir === undefined ? name : output_dir + '/' + name),
          size_bytes: record.bytes, sha256: record.sha256,
        })
      }
      if (output_path === undefined) return { value: checked.value, files, products: Object.fromEntries(published) }
      const [product] = published
      if (!product) throw new FormatDecodeError('INVALID_CODEC_OUTPUT')
      return { value: checked.value, files, products: product[1] }
    })
    if (destination) {
      await publishArtifacts(cwd, destination.path, products, signal, async () => {
        signal.throwIfAborted()
        const current = await checkedWorkspace(destination.parent, 'PATH_DENIED')
        if (current.dev !== destination.identity.dev || current.ino !== destination.identity.ino) {
          throw new SandboxError('PATH_CHANGED')
        }
      }, root)
    }
    return {
      value, files, format, extension_id: codec.extension_id, snapshot_id: codec.snapshot_id,
      manifest_sha256: codec.manifest_sha256, image: codec.image_profile,
      sandbox: {
        backend: oci ? 'L1_OCI' : 'L1_BWRAP', image: image === 'sci' ? 'gis-oci-sci:v9' : oci ? 'gis-oci-cpu:v7' : 'cpu',
        network: 'none', exitCode: 0, durationMs: Math.round(performance.now() - started), readback_verified: true,
      },
    }
  }
}

async function checkedWorkspace(cwd: string, code: 'WORKSPACE_REQUIRED' | 'PATH_DENIED' = 'WORKSPACE_REQUIRED') {
  try {
    const info = await lstat(cwd, { bigint: true })
    if (info.isDirectory() && await realpath(cwd) === cwd) return info
  } catch (error) {
    throw new FormatDecodeError(code, error)
  }
  throw new FormatDecodeError(code)
}

async function checkedDestination(cwd: string, path: string) {
  const absolute = join(cwd, path)
  const parent = dirname(absolute)
  const identity = await checkedWorkspace(parent, 'PATH_DENIED')
  try {
    await lstat(absolute)
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return { path, parent, identity }
    throw new FormatDecodeError('PATH_DENIED', error)
  }
  throw new SandboxError('OUTPUT_EXISTS')
}
