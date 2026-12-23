/** Optional GIS plugin with a managed local backend. @module */
import type { Context } from '@deepseek-ai/cordis'
import { withSandbox, SandboxError, type Sandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import { realpath } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { extensionPaths, resolveCustom, type TrialMount } from './custom.ts'
import {
  builtinAssetSnapshotDigest, coreProcessingAlgorithms, customSelection, extendedAssetSnapshotDigest, failure,
  processingAlgorithms, processingParameters, resolveProcessingRecipe,
} from './recipes.ts'

export { builtinAssetSnapshotDigest, extendedAssetSnapshotDigest } from './recipes.ts'

export const name = 'gis-ext-qgis-processing'
export const inject = ['tools', 'sandboxPolicy']
const tool = 'gis_ext_qgis_processing.run'

/** Host deployment settings for this plugin. */
export interface Config {
  /** Authorized root for Session files. */
  workspaceRoot: string
  /** Python executable for the configured worker. */
  python: string
  /** Optional legacy spelling for the system bubblewrap path. */
  bubblewrap?: string
  /** Path to the approved executable. */
  executable: string
  /** Expected SHA-256 digest of the executable. */
  executableSha256: string
  /** Required backend version. */
  backendVersion: string
  /** Canonical root of a GIS asset registry enabled for recipe packs. */
  assetRegistryRoot?: string
  /** Host-owned directory containing active.json and signed snapshots. */
  extensionStoreRoot?: string
  /** Independently pinned Ed25519 public PEM outside the store. */
  extensionPublicKeyPath?: string
  /** Host-selected signing domain. Defaults to local-authoring. */
  extensionTrustDomain?: 'release' | 'dev-test' | 'local-authoring'
  /** Pinned revocation authority. Local stores may use their signing key. */
  extensionRevocationPublicKeyPath?: string
}

export const Config: z<Config> = z.object({
  workspaceRoot: z.string().required(),
  python: z.string().required(),
  bubblewrap: z.string(),
  executable: z.string().required(),
  executableSha256: z.string().required(),
  backendVersion: z.string().required(),
  assetRegistryRoot: z.string(),
  extensionStoreRoot: z.string(),
  extensionPublicKeyPath: z.string(),
  extensionTrustDomain: z.union(['release', 'dev-test', 'local-authoring']),
  extensionRevocationPublicKeyPath: z.string(),
})

interface RoutePolicy {
  revision(sessionId: string, name: string): number | null | undefined
  execute<T>(sessionId: string, name: string, revision: number, args: unknown, token: string, call: () => Promise<T>): Promise<T>
}

type JsonField = string | number | boolean | null | JsonField[] | { [key: string]: JsonField }
type ProcessingRequest = Awaited<ReturnType<typeof resolveProcessingRecipe | typeof resolveCustom>>
type Artifact = { sha256: string; bytes: number }

function field(value: JsonField | undefined, key: string): JsonField | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value[key]
}

function verifyOutput(output: JsonField | undefined, request: ProcessingRequest, artifacts: Record<string, Artifact>) {
  if (field(output, 'path') !== request.output) return false
  if (!request.directoryFiles) {
    const artifact = artifacts[request.outputName]
    return !!artifact && Object.keys(artifacts).length === 1 && field(output, 'sha256') === artifact.sha256
      && field(output, 'sizeBytes') === artifact.bytes
  }
  const files = field(output, 'files')
  if (field(output, 'mode') !== 'directory' || !Array.isArray(files)
    || files.length !== request.directoryFiles.length || Object.keys(artifacts).length !== files.length) return false
  let bytes = 0
  for (const { relativePath, format } of request.directoryFiles) {
    const artifact = artifacts[relativePath]
    const matches = files.filter(file => field(file, 'relative_path') === relativePath)
    const [entry] = matches
    const readback = field(entry, 'readback')
    if (!artifact || matches.length !== 1 || field(entry, 'format') !== format
      || field(entry, 'sha256') !== artifact.sha256 || field(entry, 'bytes') !== artifact.bytes
      || !readback || typeof readback !== 'object' || Array.isArray(readback)) return false
    bytes += artifact.bytes
  }
  return field(output, 'sizeBytes') === bytes
}

function verifyReceipt(receipt: Record<string, JsonField>, request: ProcessingRequest,
  sessionId: string, callId: string, backendVersion: string, executableSha256: string,
  source: { sha256: string; sourceSha256: string }, artifacts: Record<string, Artifact>,
  overlay?: { sha256: string; sourceSha256: string }) {
  const { input, output, qc, backend, overlayInput } = receipt
  if (receipt.success !== true || receipt.tool !== tool || receipt.sessionId !== sessionId || receipt.callId !== callId
    || receipt.algorithmId !== request.algorithmId || receipt.assetSnapshotDigest !== request.assetSnapshotDigest
    || receipt.recipeSha256 !== request.recipeSha256 || receipt.recipeId !== (request.recipeId ?? null)
    || field(backend, 'providerId') !== 'qgis-processing' || field(backend, 'version') !== backendVersion
    || field(backend, 'identity') !== executableSha256 || field(qc, 'status') !== 'PASS'
    || field(input, 'sha256') !== source.sha256 || field(input, 'path') !== request.input
    || field(input, 'layer') !== (request.inputLayer ?? null)
    || ('custom' in request && (Object.entries(request.custom).some(([name, value]) => receipt[name] !== value)
      || typeof field(output, 'crs') !== 'string' || typeof field(output, 'featureCount') !== 'number'
      || typeof field(output, 'layer') !== 'string'))
    || !verifyOutput(output, request, artifacts)
    || (request.overlay ? !overlay || field(overlayInput, 'sha256') !== overlay.sha256
      || field(overlayInput, 'path') !== request.overlay.path || field(overlayInput, 'layer') !== request.overlay.layer
      : overlayInput !== undefined)) {
    throw failure('BACKEND_ERROR', 'Missing verified QGIS Processing output')
  }
  if (input && typeof input === 'object' && !Array.isArray(input)) input.sha256 = source.sourceSha256
  if (overlayInput && typeof overlayInput === 'object' && !Array.isArray(overlayInput) && overlay) {
    overlayInput.sha256 = overlay.sourceSha256
  }
  return receipt
}

const worker = fileURLToPath(new URL('./backend.py', import.meta.url))
type Backend = Pick<Config, 'executable' | 'executableSha256' | 'backendVersion'>

function validBackend(config: Backend) {
  return /^\/usr\/bin\/qgis_process(?:-bin)?$/.test(config.executable)
    && /^[0-9a-f]{64}$/.test(config.executableSha256) && /^[A-Za-z0-9.-]{1,80}$/.test(config.backendVersion)
}

async function runProcessing(job: Sandbox, request: ProcessingRequest, args: object, config: Backend,
  sessionId: string, callId: string, trial?: { source: { sha256: string; sourceSha256: string }; onComputed: () => void }) {
  const custom = 'custom' in request ? request.custom : undefined
  const message = { args, custom, executable: config.executable, executableSha256: config.executableSha256,
    version: config.backendVersion, sessionId, callId,
    assetSnapshotDigest: request.assetSnapshotDigest, builtinDigest: builtinAssetSnapshotDigest,
    recipeSha256: request.recipeSha256, recipePackId: request.pack?.packId, parameters: request.parameters }
  let reply = await job.run(message)
  trial?.onComputed()
  let result: unknown = JSON.parse(reply.stdout)
  if (custom && result && typeof result === 'object' && 'computed' in result && result.computed === true) {
    reply = await job.run(message, ['verify'])
    result = JSON.parse(reply.stdout)
  } else if (custom && !(result && typeof result === 'object' && 'status' in result && result.status === 'error')) {
    throw failure('BACKEND_ERROR', 'Processing extension did not finish computation')
  }
  if (result && typeof result === 'object' && 'status' in result && result.status === 'error'
    && 'code' in result && typeof result.code === 'string' && 'message' in result
    && /^[A-Z_]{1,40}$/.test(result.code) && typeof result.message === 'string') {
    throw failure(result.code, result.message.slice(0, 256))
  }
  const source = trial?.source ?? job.inputs[request.sourceName]
  if (!result || Array.isArray(result) || typeof result !== 'object' || !source) {
    throw failure('BACKEND_ERROR', 'Worker returned an invalid receipt')
  }
  const receipt = verifyReceipt(result as Record<string, JsonField>, request, sessionId, callId,
    config.backendVersion, config.executableSha256, source, reply.outputs, job.inputs['overlay.gpkg'])
  return { receipt, outputs: reply.outputs }
}

/** Prepare a one-shot offline Processing computation and independent OGR readback without publication.
 * @param grant - Host-signed trial mount. The runner rechecks the grant and revocations before execution.
 * @param sample - Host-selected layer, backend pins and digest of the prepared source.gpkg.
 * @param signal - Trial deadline and cancellation.
 * @returns Trusted worker resources and the verifier for the same sandbox.
 */
export async function prepareCustomTrial(grant: TrialMount, sample: Backend & {
  layer: string
  sha256: string
  extension_id: string
  algorithmId: string
  parameters: Record<string, JsonField>
}, signal: AbortSignal): Promise<{
  worker: string
  resources: string[]
  run: (job: Sandbox, onComputed: () => void) => ReturnType<typeof runProcessing>
}> {
  if (!validBackend(sample)) throw failure('BACKEND_UNAVAILABLE', 'Pin the Processing executable and version')
  const args = { algorithmId: sample.algorithmId, extension_id: sample.extension_id, snapshot_id: grant.snapshot_id,
    input: 'source.gpkg', output: 'result.gpkg', layer: sample.layer, parameters: sample.parameters }
  const selection = customSelection(args)
  if (!selection) throw failure('CAPABILITY_NOT_APPROVED', 'Select a Processing script or model')
  const request = await resolveCustom(selection, grant, signal)
  const source = { sha256: sample.sha256, sourceSha256: sample.sha256 }
  return {
    worker, resources: request.resources,
    run: (job: Sandbox, onComputed: () => void) =>
      runProcessing(job, request, args, sample, 'trial', grant.snapshot_id, { source, onComputed }),
  }
}

/** Register the scoped tool and wait for its managed process to exit on disposal. */
export function apply(ctx: Context, config: Config): void {
  if (!isAbsolute(config.workspaceRoot) || resolve(config.workspaceRoot) !== config.workspaceRoot
    || (config.bubblewrap !== undefined && config.bubblewrap !== '/usr/bin/bwrap')
    || (config.assetRegistryRoot !== undefined && (!isAbsolute(config.assetRegistryRoot)
      || resolve(config.assetRegistryRoot) !== config.assetRegistryRoot || config.assetRegistryRoot === '/'))
    || config.workspaceRoot === '/' || !validBackend(config)) {
    throw failure('BACKEND_UNAVAILABLE', 'Configure a canonical workspace and image paths and an approved backend version and SHA-256')
  }
  const paths = extensionPaths(config)
  const lifetime = new AbortController()
  let current: Promise<unknown> | undefined
  ctx.effect(() => {
    const unregister = ctx.tools.register(defineTool({
      name: tool,
      description: 'Run a bounded QGIS Processing recipe and publish a verified file or hydrology directory.',
      parameters: {
        algorithmId: { type: 'string', enum: paths ? [...processingAlgorithms, 'qgis_script', 'qgis_model'] : processingAlgorithms,
          required: true },
        ...(paths ? {
          extension_id: { type: 'string', description: 'Active extension for qgis_script or qgis_model' },
          snapshot_id: { type: 'string', description: 'Exact signed extension snapshot SHA-256' },
        } : {}),
        input: { type: 'string', required: true, description: 'Session-relative input GeoPackage or GeoTIFF' },
        layer: { type: 'string', description: 'Explicit GeoPackage layer' },
        allParts: { type: 'boolean', const: false, description: 'Legacy centroids option' },
        output: { type: 'string', required: true,
          description: 'New Session-relative directory for hydro:watershed_bundle or hydro:flow_routing. '
            + 'Other recipes take a new GeoPackage or GeoTIFF path.' },
        overlay: { type: 'string',
          description: 'Session-relative GeoPackage for overlays, joins, masks, zonal statistics and raster sampling' },
        overlayLayer: { type: 'string', description: 'Explicit layer in the overlay GeoPackage' },
        recipeId: { type: 'string', description: 'Recipe ID in the pinned asset registry snapshot' },
        assetSnapshotDigest: { type: 'string', description: `Exact snapshot SHA-256. Core recipes (${coreProcessingAlgorithms.join(', ')}) `
          + `use ${builtinAssetSnapshotDigest}. `
          + `Distributed recipes use ${extendedAssetSnapshotDigest}. Historical catalog digests require reapproval.` },
        parameters: { type: 'object', additionalProperties: true,
          description: `QGIS parameter values for ${processingParameters}. Vector DISTANCE is in metres. `
            + (paths ? 'Use DISTANCE for qgis_script and no parameters for qgis_model. ' : '')
            + 'Fill nodata DISTANCE is in pixels. '
            + 'TARGET_CRS uses EPSG:<code>. PROJWIN is xmin,xmax,ymin,ymax in the raster CRS. '
            + 'EXPRESSION accepts a quoted field compared with a number or a single-quoted literal, '
            + 'or a field followed by IS NULL or IS NOT NULL. Grid extent and CRS come from the input layer. '
            + 'STREAM_THRESHOLD counts contributing cells including the stream cell. INCLUDE_OUTLETS adds outlet points.' },
      },
      output: { schema: { type: 'object', additionalProperties: true },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        const session = exec.agent?.session
        const root = session?.header.cwd
        if (!session || exec.agent.id !== session.id || root !== config.workspaceRoot) {
          throw failure('PATH_DENIED', 'An authenticated Session in the configured workspace is required')
        }
        const route = ctx.get('gisRoutePolicy') as RoutePolicy | undefined
        const revision = route?.revision(session.id, tool)
        if (route && typeof revision !== 'number') throw failure('ROUTE_DENIED', 'QGIS task route denied native execution')
        const policy = ctx.sandboxPolicy.resolve({ session })
        if (policy.workspaceRoot !== root || policy.mode === 'read-only' || await realpath(root) !== root) {
          throw failure('PATH_DENIED', 'Session policy does not cover the canonical workspace')
        }
        const timeoutMs = 30_000
        if (current || lifetime.signal.aborted) throw failure('BACKEND_UNAVAILABLE', 'Wait for the worker or inspect an unconfirmed exit')
        const deadline = AbortSignal.timeout(timeoutMs)
        const signal = AbortSignal.any([exec.signal, lifetime.signal, deadline])
        const run = async (request: ProcessingRequest) => {
          const maxBytes = 16 * 2 ** 20
          const destination = request.directoryFiles
            ? { path: request.output, directory: true, files: request.directoryFiles.map(file => file.relativePath) }
            : { path: request.output, directory: false, files: [request.outputName] }
          try {
            return await withSandbox({
              ...('mount' in request ? { extensionSnapshot: request.mount } : {}),
              root, worker, python: config.python, resources: request.resources,
              inputs: [{ path: request.input, name: request.sourceName, maxBytes },
                ...request.overlay ? [{ path: request.overlay.path, name: 'overlay.gpkg', maxBytes }] : []],
              inputBytes: 2 * maxBytes + (request.pack ? request.pack.index.length + request.pack.recipe.length : 0),
              outputBytes: maxBytes, stdoutBytes: 65536,
              destination,
            }, signal, async (job) => {
              if (request.pack) {
                await job.prepare('snapshot.json', request.pack.index)
                await job.prepare('recipe.json', request.pack.recipe)
              }
              const { receipt } = await runProcessing(job, request, args, config, session.id, exec.callId)
              return receipt
            })
          } catch (error) {
            if (error instanceof SandboxError
              && ['CLEANUP_FAILED', 'OUTCOME_UNKNOWN', 'PUBLICATION_UNKNOWN'].includes(error.code)) throw error
            if (signal.aborted) throw failure(deadline.aborted ? 'TIMEOUT' : 'CANCELLED', 'Processing stopped before publication')
            throw error
          }
        }
        const pending = (async () => {
          const selection = customSelection(args)
          const request = selection
            ? await resolveCustom(selection, paths, signal)
            : await resolveProcessingRecipe(args, config.assetRegistryRoot)
          const dispatch = () => run(request)
          return route && typeof revision === 'number'
            ? route.execute(session.id, tool, revision, args, exec.callId, dispatch)
            : dispatch()
        })()
        current = pending
        try { return await pending } finally { current = undefined }
      },
    }))
    return async () => {
      unregister()
      lifetime.abort()
      await current?.catch(() => {})
    }
  })
}
