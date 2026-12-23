/** Managed GDAL/OGR provider worker with bounded receipts. @module */
import { SandboxError, withSandbox, withWorkspace } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'

import { readFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, posix, resolve, sep } from 'node:path'
import { hasRecipe, resolveRecipe, validRegistryRoot } from './recipes.ts'
import type { Config } from './index.ts'
import { parameters, parseReceipt, providerTool, type CallIdentity, type Receipt, type Request } from './schema.ts'

const ceilings = {
  maxFileBytes: 536_870_912, maxFeatures: 1_000_000, maxCells: 100_000_000,
  maxOutputBytes: 536_870_912, memoryBytes: 4_294_967_296, timeoutMs: 180_000,
}
function failure(code: string, message: string): Error { return Object.assign(new Error(`${code}: ${message}`), { code }) }

export class GdalOgrRunner {
  private readonly lifetime = new AbortController()
  private pending: Promise<Receipt> | undefined
  private disposed = false
  private unknownExit = false
  private readonly options: Config

  constructor(_ctx: Context, config: Config, private readonly backend: string) {

    if (!validRegistryRoot(config.assetRegistryRoot) || !posix.isAbsolute(config.python) || posix.resolve(config.python) !== config.python
      || !isAbsolute(config.workspaceRoot) || resolve(config.workspaceRoot) !== config.workspaceRoot
      || !/^\d+\.\d+\.\d+$/.test(config.gdalVersion)) throw failure('CONTRACT', 'Configure canonical Python, workspaceRoot and GDAL version')
    for (const key of Object.keys(ceilings) as (keyof typeof ceilings)[]) {
      const value = config[key]
      if (!Number.isSafeInteger(value) || value <= 0 || value > ceilings[key]) throw failure('CONTRACT', `Invalid host budget ${key}`)
    }
    this.options = Object.assign({}, config)
  }

  async execute(request: Request, root: string, caller: AbortSignal, identity: CallIdentity): Promise<Receipt> {
    if (this.disposed || this.unknownExit) throw failure('BACKEND_UNAVAILABLE', 'GDAL/OGR worker is unavailable')
    if (this.pending) throw failure('BUSY', 'Wait for the active GDAL/OGR call to finish')
    const pending = this.run(request, root, caller, identity)
    this.pending = pending
    try { return await pending } catch (error) {
      if (SandboxError.requiresInspection(error)) this.unknownExit = true
      throw error
    } finally {
      if (this.pending === pending) this.pending = undefined
    }
  }

  private async run(request: Request, root: string, caller: AbortSignal, identity: CallIdentity): Promise<Receipt> {
    if (!isAbsolute(root) || resolve(root) !== root) throw failure('WORKSPACE_REQUIRED', 'Session workspace must be an absolute canonical directory')
    const workspace = resolve(root)
    const configured = resolve(this.options.workspaceRoot)
    if (workspace !== configured && !workspace.startsWith(configured + sep)) throw failure('PATH_DENIED', 'Session workspace is outside the configured workspaceRoot')
    const signal = AbortSignal.any([caller, this.lifetime.signal, AbortSignal.timeout(this.options.timeoutMs)])
    if (isAborted(signal)) throw failure(caller.aborted ? 'CANCELLED' : 'TIMEOUT', 'GDAL/OGR call was interrupted')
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
      && (west >= east || south >= north)) throw failure('INVALID_PARAMETERS', 'Use ordered clip bounds')
    if (operation.output === null && request.format !== undefined) {
      throw failure('INVALID_ARGUMENT', `${selected.job.algorithm} is read-only. Omit format and output.`)
    }
    if (Object.keys(request).some(key => !Object.hasOwn(parameters, key))
      || selected.job.algorithm !== request.algorithm_id || request.bands !== undefined || request.target_crs !== undefined
      || request.resampling !== undefined || (request.format !== undefined && request.format !== operation.output)) {
      throw failure('INVALID_ARGUMENT', 'Use the selected algorithm ID and supply recipe options in params')
    }
    const input = dataPath(request.input, operation.source === 'raster' ? /\.tiff?$/iu : /\.gpkg$/iu)
    if (operation.source === 'vector' ? !layerSyntax.test(request.layer ?? '') : request.layer !== undefined) {
      throw failure('INVALID_ARGUMENT', 'Supply a layer only for a vector recipe')
    }
    let cutline: string | undefined
    if (operation.cutline) {
      cutline = dataPath(request.cutline, /\.gpkg$/iu)
      if (!layerSyntax.test(request.cutlineLayer ?? '')) throw failure('INVALID_ARGUMENT', 'Select a cutline layer')
    } else if (request.cutline !== undefined || request.cutlineLayer !== undefined) {
      throw failure('INVALID_ARGUMENT', 'This recipe has no cutline')
    }
    const output = operation.output ? dataPath(request.output, operation.output === 'GTiff' ? /\.tiff?$/iu : /\.gpkg$/iu) : undefined
    if (output === input || (output && output === cutline) || (!operation.output && request.output !== undefined)) {
      throw failure('PATH_DENIED', 'Choose a fresh output path for write recipes')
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
        throw failure('OUTPUT_QC_FAILED', 'Recipe receipt disagrees with sandbox readback')
      }
      if (output) await job.readback()
      return result
    })
  }

  private parseReply(text: string, request: Request, identity: CallIdentity): Receipt {
    let value: unknown
    try { value = JSON.parse(text) } catch { throw failure('CONTRACT', 'GDAL/OGR worker returned invalid JSON') }
    if (value && typeof value === 'object' && 'success' in value && value.success === false) {
      const refusal = value as { code?: unknown; message?: unknown }
      if (typeof refusal.code !== 'string' || typeof refusal.message !== 'string' || !/^[A-Z_]{1,40}$/.test(refusal.code)) {
        throw failure('CONTRACT', 'Invalid GDAL/OGR refusal')
      }
      throw failure(refusal.code, refusal.message)
    }
    return parseReceipt(value, request, identity, this.options)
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

function dataPath(value: unknown, extension: RegExp): string {
  if (typeof value !== 'string' || value.length > 512 || !extension.test(value)
    || !value.split('/').every(part => /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}$/u.test(part) && !part.endsWith('.')
      && !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(part))) {
    throw failure('PATH_DENIED', 'Use a portable Session-relative path for the selected recipe format')
  }
  return value
}
