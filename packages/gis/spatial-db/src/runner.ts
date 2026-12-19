/** Managed worker for bounded queries on immutable GeoPackage copies. @module */
import { withSandbox } from '@deepseek-ai/dsh-gis-sandbox-runner'

import { validateResult, filterHash } from './result.ts'
import { createHash } from 'node:crypto'
import { readFile, lstat, realpath } from 'node:fs/promises'
import { isAbsolute, resolve, sep } from 'node:path'

import type { Context } from '@deepseek-ai/cordis'

import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { Config } from './index.ts'
import { recipeFields, recipeResources, resolveRecipe, validRegistryRoot } from './recipes.ts'

const queryFields = new Set(['datasetRef', 'layerRef', 'columns', 'filters', 'limit', 'output', ...Object.keys(recipeFields)])

/** Owns at most one query and joins its worker before cleanup. */
export class QueryRunner {
  private busy = false
  private disposed = false
  private active: Promise<void> | undefined
  private readonly lifetime = new AbortController()
  constructor(_ctx: Context, private readonly config: Config, private readonly backend: string) {

    if (![config.python, config.catalog, config.workspaceRoot, config.runtimeRoot, backend].every(isAbsolute)) {
      throw new Error('CONFIG_INVALID: absolute deployment paths required')
    }
    if (!validRegistryRoot(config.assetRegistryRoot)) throw new Error('CONFIG_INVALID: absolute canonical asset registry root required')
    if (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 1 || config.timeoutMs > 30000) {
      throw new Error('CONFIG_INVALID: timeout must be 1..30000 ms')
    }
  }
  /** Refuse registration unless the real namespace and installed GDAL can start within limits. */
  async preflight(): Promise<void> {
    await withSandbox({ root: this.config.workspaceRoot, worker: this.backend, inputs: [], inputBytes: 1,
      outputBytes: 16777216, stdoutBytes: 4096, memoryBytes: 768 * 1024 * 1024,
    }, AbortSignal.timeout(this.config.timeoutMs), async (job) => {
      const result = JSON.parse((await job.run({}, ['--preflight'])).stdout) as {
        ready: unknown
        rssKiB: number
        addressSpaceBytes: number
      }
      if (result.ready !== true || result.rssKiB > 768 * 1024 || result.addressSpaceBytes !== 768 * 1024 * 1024) {
        throw new Error('BACKEND_UNAVAILABLE: GDAL preflight failed')
      }
    })
  }
  /**
   * @param request - attribute and optional Recipe parameters.
   * @param identity - Native Session identity and cancellation.
   * @returns validated result or stable refusal.
   */
  async query(request: unknown, identity: {
    sessionId: string
    callId: string
    cwd: string | undefined
    signal: AbortSignal
  }): Promise<JsonValue> {
    if (this.busy || this.disposed) throw new Error('QUERY_BUSY: query service unavailable')
    const { promise, resolve: settle } = Promise.withResolvers<void>()
    this.busy = true
    this.active = promise
    try {
      if (!identity.cwd || !identity.sessionId) throw new Error('WORKSPACE_REQUIRED: authenticated Session workspace required')
      identity.signal.throwIfAborted()
      this.lifetime.signal.throwIfAborted()
      const workspace = resolve(identity.cwd), allowed = await realpath(this.config.workspaceRoot)
      if (workspace !== allowed && !workspace.startsWith(allowed + sep)) throw new Error('PATH_DENIED: workspace outside configured root')
      const ws = await lstat(workspace)
      if (!ws.isDirectory() || ws.isSymbolicLink()) throw new Error('PATH_DENIED: workspace must be a real directory')
      const catalogText = await readFile(this.config.catalog, 'utf8')
      if (Buffer.byteLength(catalogText) > 1048576) throw new Error('DATASET_NOT_APPROVED: catalog size limit')
      const catalog = JSON.parse(catalogText) as Record<string, unknown>
      if (!request || typeof request !== 'object') throw new Error('INVALID_ARGUMENT: query object required')
      const q0 = request as Record<string, unknown>
      if (Object.keys(q0).some(key => !queryFields.has(key))) throw new Error('INVALID_ARGUMENT: undeclared query field')
      const sourceEntry = (catalog.datasets as Record<string, Record<string, unknown>> | undefined)?.[String(q0.datasetRef)]
      if (!sourceEntry || !Array.isArray(sourceEntry.sessionIds) || !sourceEntry.sessionIds.includes(identity.sessionId)) {
        throw new Error('AUTHORIZATION_DENIED: dataset unavailable')
      }
      const sourcePath = sourceEntry.path
      if (typeof sourcePath !== 'string' || !/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*[.]gpkg$/.test(sourcePath)) {
        throw new Error('PATH_DENIED: invalid catalog path')
      }
      const outputName = q0.output
      if (typeof outputName !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}\.json$/.test(outputName)) {
        throw new Error('INVALID_ARGUMENT: invalid output name')
      }
      if (typeof sourceEntry.sha256 !== 'string') throw new Error('DATASET_CHANGED: missing source digest')
      const signal = AbortSignal.any([identity.signal, this.lifetime.signal, AbortSignal.timeout(this.config.timeoutMs)])
      const recipe = await resolveRecipe(q0, this.config.assetRegistryRoot)
      const pack = recipe?.pack
      return await withSandbox({ root: workspace, sourceRoot: this.config.runtimeRoot, worker: this.backend,
        inputs: [{ path: sourcePath, name: 'source.gpkg', maxBytes: 16777216, sha256: sourceEntry.sha256, exactBytes: true }],
        destination: { path: outputName, directory: false, files: ['rows.json'] },
        inputBytes: 33554432, outputBytes: 16777216, stdoutBytes: 2097152, memoryBytes: 768 * 1024 * 1024,
        ...(recipe && { resources: [...recipeResources, ...(pack ? [pack.python] : [])] }),
      }, signal, async (job) => {
        const source = job.inputs['source.gpkg']
        if (!source) throw new Error('DATASET_CHANGED: missing source snapshot')
        const entry: Record<string, unknown> = { ...sourceEntry, path: 'source.gpkg', sha256: source.sha256 }
        const catalogSafe = { ...catalog, root: '/input', datasets: { [String(q0.datasetRef)]: entry } }
        const payload = { catalog: catalogSafe, request, sessionId: identity.sessionId, callId: identity.callId, private: '/tmp',
          ...(recipe && { recipeJob: recipe.job }) }
        if (Buffer.byteLength(JSON.stringify(payload)) > 1048576) throw new Error('INVALID_ARGUMENT: request exceeds limit')
        if (pack) {
          await job.prepare('snapshot.json', pack.index)
          await job.prepare('recipe.json', pack.bytes)
        }
        const stdout = { text: (await job.run(payload)).stdout }
        const result = JSON.parse(stdout.text) as Record<string, unknown>
        if (result.success !== true) throw new Error(`${typeof result.code === 'string' ? result.code : 'QUERY_FAILED'}: query refused`)
        if (result.sessionId !== identity.sessionId || result.callId !== identity.callId || result.tool !== 'gis_spatial_db.query') {
          throw new Error('QUERY_FAILED: worker identity mismatch')
        }
        const basePayload = JSON.stringify(result)
        const artifactHash = createHash('sha256').update(basePayload).digest('hex')
        const artifact = {
          path: outputName, sha256: artifactHash, sizeBytes: Buffer.byteLength(basePayload), mediaType: 'application/json',
        }
        const q = q0
        const layers = entry.layers as Record<string, { columns: Record<string, unknown> }>
        const layer = layers[String(q.layerRef)]
        if (!layer) throw new Error('DATASET_NOT_APPROVED: layer unavailable')
        const validated = validateResult({ ...result, artifact }, {
          sessionId: identity.sessionId, callId: identity.callId, request: q, entry, types: layer.columns,
          backendHash: createHash('sha256').update(await readFile(this.backend)).digest('hex'), filterDigest: filterHash(q.filters),
          artifactHash, artifactBytes: Buffer.byteLength(basePayload), recipe: recipe?.job,
        })
        identity.signal.throwIfAborted()
        this.lifetime.signal.throwIfAborted()
        if (Buffer.byteLength(JSON.stringify(validated)) > 1048576) throw new Error('BUDGET_EXCEEDED: result too large')
        await job.artifact('rows.json', basePayload)
        return validated
      })
    } finally {
      this.busy = false
      this.active = undefined
      settle()
    }
  }
  /** Stop active work and join its managed process before provider disposal. */
  async dispose(): Promise<void> { this.disposed = true; this.lifetime.abort(); await this.active }
}
