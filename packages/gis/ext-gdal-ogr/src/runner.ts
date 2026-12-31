/** Managed GDAL/OGR provider worker with bounded receipts. @module */
import { SandboxError, withSandbox, withWorkspace } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'

import { readFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, posix, resolve, sep } from 'node:path'
import { GdalOgrError as Failure, hasRecipe, resolveRecipe, validRegistryRoot } from './recipes.ts'
import type { Config } from './index.ts'
import { parameters, parseReceipt, providerTool, type CallIdentity, type Receipt, type Request } from './schema.ts'

const ceilings = {
  maxFileBytes: 536_870_912, maxFeatures: 1_000_000, maxCells: 100_000_000,
  maxOutputBytes: 536_870_912, memoryBytes: 4_294_967_296, timeoutMs: 180_000,
}
export class GdalOgrRunner {
  private readonly lifetime = new AbortController()
  private pending: Promise<Receipt> | undefined
  private disposed = false
  private unknownExit = false
  private readonly options: Config

  constructor(_ctx: Context, config: Config, private readonly backend: string) {

    if (!validRegistryRoot(config.assetRegistryRoot) || !posix.isAbsolute(config.python) || posix.resolve(config.python) !== config.python
      || !isAbsolute(config.workspaceRoot) || resolve(config.workspaceRoot) !== config.workspaceRoot
      || !/^\d+\.\d+\.\d+$/.test(config.gdalVersion)) throw new Failure('CONTRACT', 'Configure canonical Python, workspaceRoot and GDAL version')
    for (const key of Object.keys(ceilings) as (keyof typeof ceilings)[]) {
      const value = config[key]
      if (!Number.isSafeInteger(value) || value <= 0 || value > ceilings[key]) throw new Failure('CONTRACT', `Invalid host budget ${key}`)
    }
    this.options = Object.assign({}, config)
  }

  /** Run a tool call and report refusals without exposing host paths.
   * @param request - GDAL/OGR tool arguments.
   * @param root - Session workspace.
   * @param caller - Caller cancellation signal.
   * @param identity - Session and tool call identity.
   * @returns Verified receipt after settlement.
   */
  async execute(request: Request, root: string, caller: AbortSignal, identity: CallIdentity): Promise<Receipt> {
    if (this.disposed || this.unknownExit) throw new Failure('BACKEND_UNAVAILABLE', 'GDAL/OGR worker is unavailable')
    if (this.pending) throw new Failure('BUSY', 'Wait for the active GDAL/OGR call to finish')
    const pending = this.run(request, root, caller, identity)
    this.pending = pending
    try { return await pending } catch (error) {
      if (SandboxError.requiresInspection(error)) this.unknownExit = true
      if (error instanceof Failure) throw error
      if (error instanceof SandboxError) throw sandboxFailure(error, request)
      if ((caller.aborted && error === caller.reason) || (this.lifetime.signal.aborted && error === this.lifetime.signal.reason)) {
        throw new Failure('CANCELLED', 'GDAL/OGR call was interrupted')
      }
      if (error instanceof DOMException && error.name === 'TimeoutError') {
        throw new Failure('TIMEOUT', 'GDAL/OGR call was interrupted')
      }
      throw new Failure('BACKEND_ERROR', 'GDAL/OGR could not complete the operation. Check the workspace and runtime.')
    } finally {
      if (this.pending === pending) this.pending = undefined
    }
  }

  private async run(request: Request, root: string, caller: AbortSignal, identity: CallIdentity): Promise<Receipt> {
    if (!isAbsolute(root) || resolve(root) !== root) throw new Failure('WORKSPACE_REQUIRED', 'Path: open a Session with a configured workspace.')
    const workspace = resolve(root)
    const configured = resolve(this.options.workspaceRoot)
    if (workspace !== configured && !workspace.startsWith(configured + sep)) {
      throw new Failure('PATH_DENIED', 'Path: open a Session in an authorized workspace.')
    }
    const signal = AbortSignal.any([caller, this.lifetime.signal, AbortSignal.timeout(this.options.timeoutMs)])
    if (isAborted(signal)) throw new Failure(caller.aborted ? 'CANCELLED' : 'TIMEOUT', 'GDAL/OGR call was interrupted')
    if (request.algorithm_id === 'ogr.translate.vector' && /\.csv$/iu.test(request.input)) {
      throw new Failure('PATH_DENIED', 'Vector translation requires a GeoPackage layer. To attach an attribute CSV to GeoJSON or GeoPackage, '
        + 'use schema-clean. Run dataset.schema_validate, then dataset.attributes.clean with join. For UTF-8 CSV with confirmed EPSG:4326 coordinates '
        + 'check gis_io_convert.batch and use only composite.inputs, composite.output and composite.options {longitude, latitude} or {wkt}. '
        + 'If blocked, request a prepared spatial GeoPackage. Preserve the original.')
    }
    if (hasRecipe(request) || request.cutline !== undefined || request.cutlineLayer !== undefined
      || !legacyAlgorithms.has(request.algorithm_id)) {
      return this.runRecipe(request, workspace, signal, identity)
    }
    return withWorkspace({ worker: this.backend, fields: ['input'], target: 'output', stdoutBytes: Math.max(1_048_576, this.options.maxOutputBytes) },
      { tool: providerTool, request, root: workspace, limits: this.options, context: identity },
      signal, text => this.parseReply(text, request, identity))
  }

  private async runRecipe(request: Request, root: string, signal: AbortSignal, identity: CallIdentity): Promise<Receipt> {
    const selected = await resolveRecipe(request, request.algorithm_id, this.options.assetRegistryRoot)
    const { operation } = selected
    const { west, south, east, north } = selected.job.values
    if (typeof west === 'number' && typeof east === 'number' && typeof south === 'number' && typeof north === 'number'
      && (west >= east || south >= north)) {
      throw new Failure('INVALID_PARAMETERS', 'Parameters: set west below east and south below north in params.')
    }
    if (operation.output === null && request.format !== undefined) {
      throw new Failure('INVALID_ARGUMENT', `${selected.job.algorithm} is read-only. Omit format and output.`)
    }
    if (Object.keys(request).some(key => !Object.hasOwn(parameters, key))
      || selected.job.algorithm !== request.algorithm_id || request.bands !== undefined || request.target_crs !== undefined
      || request.resampling !== undefined) {
      throw new Failure('INVALID_ARGUMENT', 'Parameters: use the selected algorithm_id and supply declared recipe options in params.')
    }
    if (operation.output && request.format !== undefined && request.format !== operation.output) {
      throw new Failure('INVALID_ARGUMENT', `Format: set format to ${operation.output} or omit it.`)
    }
    const input = dataPath(request.input, 'input', operation.source === 'vector' ? 'GPKG' : 'GTiff')
    if (operation.source === 'vector') {
      checkLayer(request.layer, 'layer')
    } else if (request.layer !== undefined) {
      throw new Failure('INVALID_ARGUMENT', 'Layer: omit layer for raster input.')
    }
    let cutline: string | undefined
    if (operation.cutline) {
      cutline = dataPath(request.cutline, 'cutline', 'GPKG')
      checkLayer(request.cutlineLayer, 'cutlineLayer')
    } else if (request.cutline !== undefined) {
      throw new Failure('INVALID_ARGUMENT', 'Path: omit cutline for this recipe.')
    } else if (request.cutlineLayer !== undefined) {
      throw new Failure('INVALID_ARGUMENT', 'Layer: omit cutlineLayer for this recipe.')
    }
    const output = operation.output ? dataPath(request.output, 'output', operation.output) : undefined
    if (output && (output === input || output === cutline)) {
      throw new Failure('PATH_DENIED', 'Path: choose an output path distinct from input and cutline.')
    }
    if (!operation.output && request.output !== undefined) {
      throw new Failure('PATH_DENIED', 'Path: omit output for a read-only recipe.')
    }
    const sourceAlias = operation.source === 'raster' ? 'source.tif' : 'source.gpkg'
    const maxBytes = this.options.maxFileBytes
    const artifacts = new Map<string, Buffer>([['recipes.json', selected.definitions]])
    if (selected.pack) {
      artifacts.set('snapshot.json', selected.pack.index)
      artifacts.set('recipe.json', selected.pack.bytes)
      artifacts.set('resolver.py', await readFile(selected.pack.python, { signal }))
    }
    const jobBytes = JSON.stringify({ tool: providerTool, request, recipeJob: selected.job,
      root: '/output/.workspace', limits: this.options, context: identity })
    const paths = { [sourceAlias]: input, ...(cutline && { 'cutline.gpkg': cutline }),
      ...Object.fromEntries([...artifacts.keys()].map(file => [file, '.gis-ext-gdal-ogr-assets/' + file])) }
    return withSandbox({
      root, worker: this.backend, python: this.options.python, resources: [join(dirname(this.backend), 'recipe_worker.py')],
      workspace: { paths, invocation: 'job', ...(output && { target: output }) },
      inputs: [{ path: input, name: sourceAlias, maxBytes, exactBytes: operation.source === 'vector' },
        ...(cutline ? [{ path: cutline, name: 'cutline.gpkg', maxBytes, exactBytes: true }] : [])],
      inputBytes: (cutline ? 2 : 1) * maxBytes + Buffer.byteLength(jobBytes)
        + [...artifacts.values()].reduce((sum, file) => sum + file.length, 0),
      outputBytes: Math.max(2 ** 20, this.options.maxOutputBytes), stdoutBytes: 65536,
      memoryBytes: this.options.memoryBytes,
      ...(output && { destination: { path: output, directory: false, files: [basename(output)] } }),
    }, signal, async (job) => {
      await job.prepare('job.json', jobBytes)
      for (const [file, bytes] of artifacts) await job.prepare(file, bytes)
      const reply = await job.run({})
      const result = this.parseReply(reply.stdout, request, identity)
      const inputRecord = job.inputs[sourceAlias]
      const published = output && reply.outputs[basename(output)]
      const recorded = result.outputs[0]
      if (result.recipeAlgorithm !== selected.job.algorithm || result.assetSnapshotDigest !== selected.job.assetSnapshotDigest
        || result.recipeSha256 !== selected.job.recipeSha256 || !inputRecord || result.input.sha256 !== inputRecord.sha256
        || (output ? (!recorded || !published || recorded.path !== output || recorded.sha256 !== published.sha256
          || recorded.sizeBytes !== published.bytes || Object.keys(reply.outputs).length !== 1)
          : Object.keys(reply.outputs).length !== 0)) {
        throw new Failure('OUTPUT_QC_FAILED', 'Recipe receipt disagrees with sandbox readback')
      }
      if (output) await job.readback()
      return result
    })
  }

  private parseReply(text: string, request: Request, identity: CallIdentity): Receipt {
    let value: unknown
    try { value = JSON.parse(text, publicWorkerField) } catch { throw new Failure('CONTRACT', 'GDAL/OGR worker returned invalid JSON') }
    if (value && typeof value === 'object') {
      if ('error' in value) throw SandboxError.fromDiagnostic(value.error)
      if ('success' in value && value.success === false) {
        throw workerFailure('code' in value ? value.code : undefined, request)
      }
    }
    try { return parseReceipt(value, request, identity, this.options) } catch {
      throw new Failure('CONTRACT', 'Invalid GDAL/OGR provider receipt')
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.lifetime.abort()
    await Promise.allSettled([this.pending])
  }
}

function isAborted(signal: AbortSignal): boolean { return signal.aborted }

const legacyAlgorithms = new Set(['gdal.info.raster', 'gdal.translate.raster', 'gdal.warp.raster', 'ogr.translate.vector'])
const layerSyntax = /^[A-Za-z][A-Za-z0-9_]{0,62}$/u
const examples = { GTiff: { input: 'data/input.tif', output: 'out/result.tif' },
  GPKG: { input: 'data/input.gpkg', output: 'out/result.gpkg' } } as const
const cutlineExample = 'data/mask.gpkg'
type Format = keyof typeof examples

function checkLayer(value: unknown, field: 'layer' | 'cutlineLayer'): void {
  if (typeof value !== 'string' || !layerSyntax.test(value)) {
    throw new Failure('INVALID_ARGUMENT', `Layer: set ${field} to an existing GeoPackage layer name such as ${field === 'layer' ? 'roads' : 'mask'}. Use a letter first, then letters, digits or underscores (up to 63 characters).`)
  }
}

function dataPath(value: unknown, field: 'input' | 'output' | 'cutline', format: Format): string {
  const example = field === 'cutline' ? cutlineExample : examples[format][field]
  if (typeof value !== 'string' || value.length > 512
    || !value.split('/').every(part => /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}$/u.test(part) && !part.endsWith('.')
      && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(part))) {
    throw new Failure('PATH_DENIED', `Path: use a portable workspace-relative ${field} such as \`${example}\`.`)
  }
  const extension = format === 'GTiff' ? /\.tiff?$/iu : /\.gpkg$/iu
  if (!extension.test(value)) {
    if (field === 'input' && /\.geojson$/iu.test(value)) {
      throw new Failure('PATH_DENIED', 'GDAL/OGR vector recipes take GeoPackage. For GeoJSON and an optional attribute CSV, use schema-clean directly. '
        + 'Use dataset.schema_validate with the exact layer and optional table, then dataset.attributes.clean to write a fresh .gpkg '
        + 'in an existing directory. Pass join when attaching CSV attributes. Use the resulting GeoPackage for vector recipes and GeoTIFF for raster recipes.')
    }
    throw new Failure('PATH_DENIED', `Format: use ${format} for ${field} with a matching extension, such as \`${example}\`.`)
  }
  return value
}

// Treat all worker strings as untrusted, including WKT names and QC messages.
// Keep relative file records intact even when a workspace directory is named "tmp".
function publicWorkerField(key: string, value: unknown): unknown {
  if (typeof value !== 'string') return value
  if (key === 'path' && !value.startsWith('/') && !/[:\\]/u.test(value)) return value
  return value.replace(/(?:[A-Za-z]:[/\\]|\\|(?<![A-Za-z0-9_.-])\/(?!\s)|\/(?:tmp|home|var\/tmp|output)\/)[^"]*/gu, '[redacted]')
}

function workerFailure(code: unknown, request: Request): Error {
  switch (code) {
    case 'PATH_DENIED':
    case 'OUTPUT_EXISTS':
    case 'INPUT_BUSY':
    case 'PATH_CHANGED':
      return sandboxFailure(new SandboxError(code), request)
    case 'LAYER_REQUIRED':
      return new Failure(code, 'Layer: set layer to a name present in the GeoPackage.')
    case 'FORMAT_UNSUPPORTED':
      if (!legacyAlgorithms.has(request.algorithm_id) || hasRecipe(request)) {
        return new Failure(code, request.algorithm_id.startsWith('ogr.')
          ? 'Format: use a readable single-file GeoPackage such as `data/input.gpkg`.'
          : 'Format: use a readable single-file GeoTIFF such as `data/input.tif`.')
      }
      return new Failure(code, 'GDAL/OGR could not complete the operation.')
    case 'INVALID_PARAMETERS':
      return new Failure(code, request.params && 'band' in request.params
        ? 'Parameter band: select a band present in input, starting at 1.'
        : 'Parameters: use the selected recipe parameter names, types and bounds.')
    case 'ASSET_SNAPSHOT_DRIFT':
    case 'BACKEND_ERROR':
    case 'BUDGET_EXCEEDED':
    case 'CAPABILITY_NOT_APPROVED':
    case 'CRS_REQUIRED':
    case 'INPUT_CHANGED':
    case 'INVALID_ARGUMENT':
    case 'NOT_FOUND':
    case 'OUTPUT_QC_FAILED':
    case 'PARAMETER_UNSUPPORTED':
    case 'VERSION_UNSUPPORTED':
    case 'WORKSPACE_REQUIRED':
      return new Failure(code, 'GDAL/OGR could not complete the operation. Check the workspace and runtime.')
    default:
      return new Failure('CONTRACT', 'Invalid GDAL/OGR refusal')
  }
}

function sandboxFailure(error: SandboxError, request: Request): Error {
  const inputFormat = request.algorithm_id.startsWith('ogr.') ? 'GPKG' : 'GTiff'
  switch (error.code) {
    case 'PATH_DENIED':
      return new Failure(error.code, `Path: use an accessible workspace-relative input such as \`${examples[inputFormat].input}\`. For writes, use an existing output directory and a fresh filename.`)
    case 'OUTPUT_EXISTS': {
      const outputFormat = request.algorithm_id === 'gdal.contour.vector' ? 'GPKG' : inputFormat
      return new Failure(error.code, `Path: choose an unused output such as \`${examples[outputFormat].output}\`.`)
    }
    case 'INPUT_BUSY':
      return new Failure(error.code, 'Path: close other writers to the input GeoPackage and checkpoint it before retrying.')
    case 'PATH_CHANGED':
      return new Failure(error.code, 'Path: check that the input and output locations are stable before retrying.')
    default:
      return error
  }
}
