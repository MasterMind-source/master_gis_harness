/** Publish a versioned receipt for one approved Landsat product metadata file. */
import { publishArtifacts, SandboxError } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import schema from '@deepseek-ai/schemastery'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, open, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import { canonicalRegistry, ProfileError, profileFields, profileSelection, selectProfile, verifyProfile } from './profiles.ts'
import { interpret, MetadataError, profile } from './metadata.ts'

/** Logical owner of the Landsat product metadata tool. */
export const name = 'gis-rs-products'
/** Native services used for Session authorization and tool registration. */
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const tool = 'rs.inspect_landsat_product'
const version = '0.1.0'
const sourceLimit = 64 * 1024
const timeoutMs = 5000
const safeId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u
const sourcePath = /^assets\/(?:[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}\/){0,5}[a-zA-Z0-9][a-zA-Z0-9_.-]{0,96}\.json$/u
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const json = (value: object) => Buffer.from(JSON.stringify(value, null, 2) + '\n')
const canonical = (path: string) => isAbsolute(path) && path === resolve(path) && path !== '/'
const real = (path: string) => realpath(path).catch(() => undefined)
const sameIdentity = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameInput = (a: BigIntStats, b: BigIntStats) => sameIdentity(a, b) &&
  a.size === b.size && a.nlink === b.nlink && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

const errors = {
  PATH_DENIED: 'Use an approved MTL reference in its writable Session workspace.',
  INVALID_REQUEST: 'Choose a registered product and an unused receipt name.',
  INPUT_CHANGED: 'Restore the approved MTL file digest and identity before retrying.',
  LIMIT_EXCEEDED: 'Choose an MTL JSON document no larger than 64 KiB.',
  OUTPUT_CONFLICT: 'Choose an unused receipt name.',
  OUTPUT_QC_FAILED: 'The locally staged receipt could not be verified or published.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
  OUTCOME_UNKNOWN: 'The output directory changed during publication. Inspect the workspace before retrying.',
  CANCELLED: 'The metadata inspection stopped before publication.',
  TIMEOUT: 'The metadata inspection deadline expired before publication.',
  BACKEND_UNAVAILABLE: 'Use the Linux Host with descriptor-backed file operations.',
} as const

class ProductError extends Error {
  constructor(readonly code: keyof typeof errors, detail?: string) {
    super(code + ': ' + errors[code] + (detail ? ' ' + detail : ''))
  }
}
const fail = (code: keyof typeof errors): never => { throw new ProductError(code) }

const approval = z.strictObject({
  id: z.string().regex(safeId),
  path: z.string().regex(sourcePath),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  source: z.string().min(1).max(500).regex(/^[^\p{Cc}]+$/u),
  license: z.string().min(1).max(160).regex(/^[^\p{Cc}]+$/u),
})
const configSpec = z.strictObject({
  assetRegistryRoot: z.string().refine(canonicalRegistry).optional(),
  workspaceRoot: z.string().refine(canonical),
  datasets: z.array(approval).min(1).max(64),
}).refine(config => new Set(config.datasets.map(item => item.id)).size === config.datasets.length)

/** Deployment workspace and operator-approved original MTL paths and hashes. */
export type Config = z.infer<typeof configSpec>

/** Bind registered dataset references to pinned MTL JSON originals. */
export const Config = schema.object({
  assetRegistryRoot: schema.string(),
  workspaceRoot: schema.string().required(),
  datasets: schema.array(schema.object({
    id: schema.string().required(), path: schema.string().required(), sha256: schema.string().required(),
    source: schema.string().required(), license: schema.string().required(),
  })).required(),
})

async function entry(path: string) {
  try {
    return await lstat(path, { bigint: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function snapshot(root: string, approved: z.infer<typeof approval>, signal: AbortSignal) {
  const path = join(root, approved.path)
  const before = await entry(path)
  if (!before?.isFile() || before.nlink !== 1n || await real(path) !== path) return fail('PATH_DENIED')
  if (before.size < 1n || before.size > sourceLimit) return fail('LIMIT_EXCEEDED')
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(() => fail('PATH_DENIED'))
  try {
    if (await real('/proc/self/fd/' + String(handle.fd)) !== path || !sameInput(await handle.stat({ bigint: true }), before)) {
      return fail('INPUT_CHANGED')
    }
    const bytes = Buffer.alloc(Number(before.size) + 1)
    let count = 0
    while (count < bytes.length) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(bytes, count, bytes.length - count, count)
      if (bytesRead === 0) break
      count += bytesRead
    }
    const body = bytes.subarray(0, count)
    if (count !== Number(before.size) || sha(body) !== approved.sha256 ||
        !sameInput(await handle.stat({ bigint: true }), before)) return fail('INPUT_CHANGED')
    return { path, identity: before, body }
  } finally {
    await handle.close()
  }
}

const requestSpec = z.strictObject({
  ...profileSelection, dataset_ref: z.string().regex(safeId), output_name: z.string().regex(safeId),
})

async function inspect(ctx: Context, config: Config, request: z.infer<typeof requestSpec>, exec: ToolRunContext, lifetime: AbortSignal) {
  const { dataset_ref: datasetRef, output_name: outputName } = request
  const root = config.workspaceRoot
  const session = exec.agent?.session
  if (!session || exec.agent.id !== session.id || session.header.cwd !== root) return fail('PATH_DENIED')
  const authorize = () => {
    const policy = ctx.sandboxPolicy.resolve({ session })
    if (ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== root || policy.mode === 'read-only') fail('PATH_DENIED')
  }
  authorize()
  const approved = config.datasets.find(dataset => dataset.id === datasetRef)
  if (!approved) return fail('PATH_DENIED')
  if (!safeId.test(outputName)) return fail('INVALID_REQUEST')
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = AbortSignal.any([exec.signal, lifetime, timeout])
  const started = new Date().toISOString()
  try {
    signal.throwIfAborted()
    const file = await snapshot(root, approved, signal)
    const selected = await selectProfile(request, config.assetRegistryRoot, signal)
    if (selected.evidence) await verifyProfile(selected, signal)
    const { metadata, unmapped } = interpret(file.body, selected.settings)
    const profileId = selected.evidence?.profilePack ? selected.evidence.profileId : profile
    const filename = outputName + '.json'
    const receipt_ref = 'runs/' + filename
    const receipt = json({
      schema_id: 'gis-harness/landsat-product-metadata-receipt@1.0',
      plugin: name, plugin_version: version, tool, profile: profileId, ...selected.evidence, dataset_ref: approved.id,
      session_id: String(session.id), call_id: String(exec.callId),
      runtime: { name: 'Node.js', version: process.versions.node },
      input: { ref: approved.path, source: approved.source, license: approved.license, sha256: approved.sha256, bytes: file.body.length },
      output: { ref: receipt_ref, metadata_sha256: sha(json(metadata)) },
      metadata, unmapped,
      execution: { state: 'completed', started_at: started, verified_at: new Date().toISOString(), source_limit: sourceLimit, timeout_ms: timeoutMs },
      qc: { metadata_consistency: 'PASS', raster_verification: 'UNVERIFIED', scientific: 'UNVERIFIED' },
    })
    const parent = join(root, 'runs')
    const approvedParent = await entry(parent)
    if (!approvedParent?.isDirectory() || await real(parent) !== parent) return fail('PATH_DENIED')
    if (await entry(join(parent, filename))) return fail('OUTPUT_CONFLICT')
    await publishArtifacts(parent, filename, receipt, signal, async () => {
      authorize()
      const current = await entry(file.path)
      if (!current || !sameInput(current, file.identity) || await real(file.path) !== file.path) fail('INPUT_CHANGED')
    }, approvedParent)
    if (signal.aborted) throw new ProductError('OUTPUT_COMMITTED', receipt_ref)
    return {
      status: 'SUCCEEDED', profile: profileId, dataset_ref: approved.id, receipt_ref, receipt_sha256: sha(receipt),
      input_sha256: approved.sha256,
      product_id: metadata.product_id, level: metadata.level, platform: metadata.platform, sensor: metadata.sensor,
      acquired_utc: metadata.acquired_utc, processing_software: metadata.processing_software,
      grid: { epsg: metadata.grid.epsg, width: metadata.grid.width, height: metadata.grid.height,
        pixel_size_m: metadata.grid.pixel_size_m },
      reflectance_bands: metadata.reflectance.map(({ band, role, scale, offset }) => ({ band, role, scale, offset })),
      surface_temperature: metadata.temperature === null ? 'ABSENT_IN_PRODUCT' : 'DECLARED_IN_METADATA',
      cloud_cover_percent: metadata.quality.cloud_cover_percent,
      raster_verification: 'UNVERIFIED', scientific_validation: 'UNVERIFIED',
    }
  } catch (error) {
    if (error instanceof ProductError || error instanceof MetadataError || error instanceof ProfileError) throw error
    if (SandboxError.requiresInspection(error)) throw error
    if (error instanceof SandboxError && error.code === 'OUTPUT_CONFLICT') return fail('OUTPUT_CONFLICT')
    if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
    if (signal.aborted) return fail(timeout.aborted && !exec.signal.aborted && !lifetime.aborted ? 'TIMEOUT' : 'CANCELLED')
    return fail('OUTPUT_QC_FAILED')
  }
}

/** Register the metadata tool, and drain active file operations when the Host disposes the plugin. */
export async function apply(ctx: Context, config: Config) {
  if (process.platform !== 'linux' || !(await stat('/proc/self/fd').catch(() => undefined))?.isDirectory()) return fail('BACKEND_UNAVAILABLE')
  const verified = configSpec.safeParse(config)
  if (!verified.success) return fail('INVALID_REQUEST')
  const root = verified.data.workspaceRoot
  if (await real(root) !== root || !(await entry(root))?.isDirectory()) return fail('PATH_DENIED')
  const lifetime = new AbortController()
  const pending = new Set<Promise<unknown>>()
  const registration = defineTool({
    name: tool,
    description: 'Read a registered Landsat 8 Collection 2 Level-2 MTL JSON and publish a versioned product metadata receipt. Band availability describes the metadata declarations.',
    parameters: {
      ...profileFields,
      dataset_ref: { type: 'string', required: true, description: 'Operator-approved original Landsat metadata reference' },
      output_name: { type: 'string', required: true, description: 'Unused receipt basename under Session runs' },
    },
    output: { schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      const request = requestSpec.safeParse(args)
      if (!request.success) return fail('INVALID_REQUEST')
      const call = inspect(ctx, verified.data, request.data, exec, lifetime.signal)
      pending.add(call)
      try { return await call } finally { pending.delete(call) }
    },
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(registration)
    return async () => {
      unregister()
      lifetime.abort()
      await Promise.allSettled(pending)
    }
  })
}
