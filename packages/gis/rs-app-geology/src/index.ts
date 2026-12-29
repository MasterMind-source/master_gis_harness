/** Measure the fixed 2.2 µm Al–OH feature of an approved USGS reference spectrum. */
import { SandboxError, pinnedPath, runStaged, publishArtifacts } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from '@deepseek-ai/dsh-session'

import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import schema from '@deepseek-ai/schemastery'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { canonicalRegistry, checkProfileReply, ProfileError, profileFields, selectProfile, type SelectedProfile } from './profiles.ts'

export const name = 'gis-rs-app-geology'
export const inject = ['tools', 'sessions', 'sandboxPolicy']
const tool = 'geology.swir.aloh_depth'
const app = dirname(fileURLToPath(import.meta.url))
const sourcePattern = /^assets\/(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\/){0,5}s07_AV14_[A-Za-z0-9][A-Za-z0-9_.()+-]{0,120}_AREF\.txt$/u
const runPattern = /^runs\/[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
const jsonBytes = (value: object) => Buffer.from(JSON.stringify(value) + '\n')
const real = (path: string) => realpath(path).catch(() => undefined)
const sameInode = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino
const sameFile = (a: BigIntStats, b: BigIntStats) => sameInode(a, b)
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs

const messages = {
  BACKEND_UNAVAILABLE: 'Provide the pinned local CPython runtime.',
  BACKEND_FAILED: 'The isolated USGS spectrum reader failed.',
  PATH_DENIED: 'Use an approved USGS spectrum and a writable Session runs directory.',
  INVALID_REQUEST: 'Supply an approved mineral AREF text spectrum and a new runs directory.',
  INPUT_CHANGED: 'Restore the spectrum and wavelength axis with the approved SHA-256.',
  INPUT_FORMAT: 'Use the original 224-channel USGS AVIRIS14 AREF text format.',
  GRID_MISMATCH: 'Use the original USGS AVIRIS14a axis in micrometres.',
  VALUE_OUT_OF_RANGE: 'Use relative reflectance from zero to two or the published deleted-channel sentinel.',
  BUDGET_EXCEEDED: 'The input exceeds the declared resource budget.',
  OUTPUT_CONFLICT: 'Choose an unused runs directory.',
  OUTPUT_QC_FAILED: 'The staged spectrum results failed readback.',
  BUSY: 'Wait for the active operation to finish.',
  TIMEOUT: 'The operation deadline expired before publication.',
  CANCELLED: 'The operation stopped before publication.',
  OUTCOME_UNKNOWN: 'Worker exit or publication could not be verified. Inspect the workspace before retrying.',
  OUTPUT_COMMITTED: 'Publication completed before cancellation settled. Read the receipt.',
} as const
type ErrorCode = keyof typeof messages
class GeologyError extends Error {
  constructor(readonly code: ErrorCode, detail?: string) {
    super(code + ': ' + messages[code] + (detail ? ' ' + detail : ''))
  }
}
function fail(code: ErrorCode): never { throw new GeologyError(code) }

const hashSpec = z.string().regex(/^[a-f0-9]{64}$/u)
const spectrumApproval = z.strictObject({ path: z.string().regex(sourcePattern), sha256: hashSpec })
const configSpec = z.strictObject({
  assetRegistryRoot: z.string().refine(canonicalRegistry).optional(),
  workspaceRoot: z.string().refine(path => isAbsolute(path) && path === resolve(path) && path !== '/'),
  inputs: z.array(spectrumApproval).min(1).max(32),
}).refine(config => new Set(config.inputs.map(value => value.path)).size === config.inputs.length)

/** Approves exact published text spectra for the specified Session workspace. */
export type Config = Omit<z.infer<typeof configSpec>, 'assetRegistryRoot'> & {
  /** Registry directory for installed dataset profiles. Omit for the builtin profile. */
  assetRegistryRoot?: string
}
export const Config: schema<Config> = schema.object({
  assetRegistryRoot: schema.string(),
  workspaceRoot: schema.string().required(),
  inputs: schema.array(schema.object({ path: schema.string().required(), sha256: schema.string().required() })).required(),
})
const requestSpec = z.strictObject({ input: z.string().regex(sourcePattern), output: z.string().regex(runPattern) })
type Request = z.infer<typeof requestSpec>
const bandSpec = z.strictObject({
  band: z.number().int().min(0).max(223), wavelengthUm: z.number().min(2).max(2.4),
  reflectance: z.number().min(0).max(2).nullable(),
})
const rowSpec = bandSpec.extend({
  continuum: z.number().min(0.0099).max(2.0001).nullable(),
  depth: z.number().min(-200).max(1).nullable(),
})
type Backend = { python: string }

async function stat(path: string) {
  try { return await lstat(path, { bigint: true }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

interface OperationState {
  lifetime: AbortController
  pending?: Promise<unknown>
  uncertain: boolean
}

function createAdapter(profile: SelectedProfile['profile']) {
  const { limits } = profile

  const workerReply = z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('ready'), python: z.literal(profile.python) }),
    z.strictObject({ status: z.literal('error'), code: z.enum([
      'BACKEND_UNAVAILABLE', 'BACKEND_FAILED', 'BUDGET_EXCEEDED', 'INPUT_FORMAT', 'GRID_MISMATCH', 'VALUE_OUT_OF_RANGE',
    ]) }),
    z.strictObject({
      status: z.literal('ok'), record: z.number().int().positive(), header: z.string().min(1).max(180),
      left: bandSpec, right: bandSpec, rows: z.array(rowSpec).length(4),
    }),
  ])

  async function snapshot(path: string, expectedHash: string, target: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const entry = await stat(path)
    if (!entry?.isFile() || entry.nlink !== 1n || await real(path) !== path) return fail('PATH_DENIED')
    if (entry.size < 1n || entry.size > limits.maxInputBytes) return fail('BUDGET_EXCEEDED')
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch(() => fail('PATH_DENIED'))
    try {
      if (await pinnedPath(file, path) !== path || !sameFile(entry, await file.stat({ bigint: true }))) {
        return fail('INPUT_CHANGED')
      }
      const bytes = Buffer.alloc(Number(entry.size))
      for (let cursor = 0; cursor < bytes.length;) {
        signal.throwIfAborted()
        const { bytesRead } = await file.read(bytes, cursor, Math.min(bytes.length - cursor, 1024 * 1024), cursor)
        if (!bytesRead) return fail('INPUT_CHANGED')
        cursor += bytesRead
      }
      if (sha(bytes) !== expectedHash || !sameFile(entry, await file.stat({ bigint: true }))) return fail('INPUT_CHANGED')
      await writeFile(target, bytes, { flag: 'wx', mode: 0o400, signal })
      return entry
    } finally { await file.close() }
  }

  class Runner {
    constructor(private readonly ctx: Context, private readonly config: Omit<Config, 'assetRegistryRoot'>,
      private readonly selection: SelectedProfile, private readonly state: OperationState) {}

    private async worker(stage: string, signal: AbortSignal, probe = false) {
      await this.selection.stage(join(stage, 'input'), signal)
      const stdout = await runStaged({ worker: join(app, 'backend.py'), root: join(stage, 'input'),
        args: probe ? ['--probe'] : [], request: this.selection.ticket,
        stdoutBytes: 8192 }, signal)
      let value: unknown
      try { value = JSON.parse(stdout) } catch { return fail('OUTPUT_QC_FAILED') }
      checkProfileReply(value)
      const parsed = workerReply.safeParse(value)
      if (!parsed.success) return fail('OUTPUT_QC_FAILED')
      if (parsed.data.status === 'error') return fail(parsed.data.code)
      return parsed.data
    }

    private async stage() {
      const stage = await mkdtemp(join(tmpdir(), name + '-'))
      try {
        await mkdir(join(stage, 'input'), { mode: 0o700 })
        return stage
      } catch (error) {
        await this.remove(stage)
        throw error
      }
    }

    private async remove(path: string) {
      await rm(path, { recursive: true, force: true }).catch(() => { this.ctx.logger.warn('Could not clear geology staging') })
    }

    async preflight() {
      const root = this.config.workspaceRoot
      if (await real(root) !== root || !(await stat(root))?.isDirectory()) return fail('PATH_DENIED')

      const stage = await this.stage()
      try {
        const reply = await this.worker(stage, AbortSignal.timeout(limits.timeoutMs), true)
        if (reply.status !== 'ready') return fail('BACKEND_UNAVAILABLE')
        return { python: reply.python }
      } finally {
        if (!this.state.uncertain) await this.remove(stage)
      }
    }

    async execute(request: Request, exec: ToolRunContext, backend: Backend) {
      const root = this.config.workspaceRoot
      const session = exec.agent?.session
      if (!session || exec.agent.id !== session.id || session.header.cwd !== root) return fail('PATH_DENIED')
      const authorize = () => {
        const policy = this.ctx.sandboxPolicy.resolve({ session })
        if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== root || policy.mode === 'read-only') {
          fail('PATH_DENIED')
        }
      }
      authorize()
      const approved = this.config.inputs.find(entry => entry.path === request.input)
      if (!approved) return fail('PATH_DENIED')
      const parent = join(root, 'runs')
      const target = basename(request.output)
      const parentIdentity = await stat(parent)
      if (!parentIdentity?.isDirectory() || await real(parent) !== parent) return fail('PATH_DENIED')
      if (await stat(join(parent, target))) return fail('OUTPUT_CONFLICT')
      const timeout = AbortSignal.timeout(limits.timeoutMs)
      const signal = AbortSignal.any([timeout, exec.signal, this.state.lifetime.signal])
      const stage = await this.stage()
      try {
        const startedAt = new Date().toISOString()
        const sourcePath = join(root, approved.path)
        const wavePath = join(root, profile.waveFile)
        const spectrum = await snapshot(sourcePath, approved.sha256, join(stage, 'input', 'source.txt'), signal)
        const axis = await snapshot(wavePath, profile.waveSha256, join(stage, 'input', 'wavelength.txt'), signal)
        const reply = await this.worker(stage, signal)
        if (reply.status !== 'ok') return fail('OUTPUT_QC_FAILED')
        const { left, right, rows } = reply
        if (left.band !== profile.left || right.band !== profile.right ||
            rows.some((row, index) => row.band !== profile.center[index])) return fail('OUTPUT_QC_FAILED')
        const available = rows.flatMap(row => row.depth === null ? [] : [{ ...row, depth: row.depth }])
        const peak = available.length === rows.length
          ? available.reduce((deepest, row) => row.depth > deepest.depth ? row : deepest)
          : null
        const summary = {
          schema_id: 'gis-harness/usgs-aloh-depth-result@1.0',
          status: peak ? 'MEASURED' : 'INCOMPLETE_SUPPORT',
          dataset: 'USGS Spectral Library', version: '7', grid: 'AVIRIS-Classic-2014-224',
          record: reply.record, feature: '2.2 µm Al–OH', validCenterChannels: available.length,
          peakBand: peak?.band ?? null, peakWavelengthUm: peak?.wavelengthUm ?? null, peakDepth: peak?.depth ?? null,
          samplesRef: request.output + '/absorption.json', receiptRef: request.output + '/receipt.json', scienceStatus: 'UNVERIFIED',
        }
        const samples = {
          schema_id: 'gis-harness/usgs-aloh-depth-samples@1.0', record: reply.record, header: reply.header,
          indexBase: 0, wavelengthUnit: 'µm', reflectanceUnit: '1', depthUnit: '1',
          left, right, rows,
        }
        const products = { 'absorption.json': jsonBytes(samples), 'summary.json': jsonBytes(summary) }
        const receipt = jsonBytes({
          ...summary, schema_id: 'gis-harness/usgs-aloh-depth-receipt@1.0', plugin: name, pluginVersion: '0.1.0', tool,
          ...(this.selection.evidence && { datasetProfile: this.selection.evidence }),
          callId: String(exec.callId), sessionId: String(session.id), parameters: request,
          datasetSource: {
            doi: '10.5066/F7RR1WDJ', collection: 'ASCIIdata_splib07b_cvAVIRISc2014',
            officialCatalogue: 'https://data.usgs.gov/datacatalog/data/USGS%3A5807a2a2e4b0841e59e3a18d',
            attribution: 'Kokaly et al. (2017), U.S. Geological Survey', license: 'US_PUBLIC_DOMAIN',
          },
          inputs: [
            { role: 'spectrum', ref: approved.path, member: basename(approved.path),
              sha256: approved.sha256, bytes: Number(spectrum.size) },
            { role: 'wavelength', ref: profile.waveFile, member: basename(profile.waveFile),
              sha256: profile.waveSha256, bytes: Number(axis.size) },
          ],
          method: { id: 'linear-shoulder-depth@1.0', left: profile.left, right: profile.right, center: profile.center,
            minShoulder: profile.minShoulder, deletedChannel: profile.deleted, depth: '1 - reflectance / linear continuum',
            peakPolicy: 'maximum signed depth over all center channels, earliest channel on a tie' },
          backend: { ...backend, variant: profile.variant },
          execution: { state: 'completed', exitCode: 0, startedAt, verifiedAt: new Date().toISOString(), limits,
            taskId: process.env.GIS_TASK_ID ?? null, runId: process.env.GIS_TASK_RUN_ID ?? null,
            attemptId: process.env.GIS_TASK_ATTEMPT_ID ?? null },
          qc: { engineering: 'PASS', scientific: 'UNVERIFIED' },
          limitations: ['Fixed AVIRIS-Classic 2014 reference grid', 'Local measurement only',
            'Mineral labels, abundance and map accuracy require independent geology evidence'],
          outputs: Object.fromEntries(Object.entries(products).map(([file, bytes]) => [file, { bytes: bytes.length, sha256: sha(bytes) }])),
        })
        await this.publish(parent, parentIdentity, target, { ...products, 'receipt.json': receipt }, signal, async () => {
          authorize()
          for (const [path, entry] of [[sourcePath, spectrum], [wavePath, axis]] as const) {
            const current = await stat(path)
            if (!current || !sameFile(current, entry) || await real(path) !== path) fail('INPUT_CHANGED')
          }
        })
        if (signal.aborted) throw new GeologyError('OUTPUT_COMMITTED', summary.receiptRef)
        return summary
      } catch (error) {
        if (SandboxError.requiresInspection(error)) {
          this.state.uncertain = true
          throw error
        }
        if (error instanceof SandboxError && (error.code !== 'CANCELLED' || !signal.aborted)) throw error
        if (error instanceof GeologyError || error instanceof ProfileError) throw error
        if (signal.aborted) {
          const timedOut = timeout.aborted && !exec.signal.aborted && !this.state.lifetime.signal.aborted
          return fail(timedOut ? 'TIMEOUT' : 'CANCELLED')
        }
        return fail('OUTPUT_QC_FAILED')
      } finally {
        if (!this.state.uncertain) await this.remove(stage)
      }
    }

    private async publish(parent: string, approved: BigIntStats, output: string, products: Record<string, Buffer>,
      signal: AbortSignal, verify: () => Promise<void>) {
      await publishArtifacts(parent, output, products, signal, verify, approved)
    }
  }

  return { Runner }
}

/**
 * Probe the pinned spectrum reader and register one tool. Disposal awaits the current operation.
 * @param ctx - Native DSH services required by the adapter.
 * @param config Deployment workspace and pinned tile approvals.
 * @returns A promise that resolves after registration or rejects an invalid deployment.
 */
export async function apply(ctx: Context, config: Config) {
  const verified = configSpec.safeParse(config)
  if (!verified.success) return fail('INVALID_REQUEST')
  const state: OperationState = { lifetime: new AbortController(), uncertain: false }
  const { data: approvedConfig } = verified
  const defaults = await selectProfile({}, undefined, state.lifetime.signal)
  const baseline = createAdapter(defaults.profile)
  const backend = await new baseline.Runner(ctx, approvedConfig, defaults, state).preflight()
  const registration = defineTool({
    name: tool,
    description: 'Measure signed 2.2 micrometre Al-OH absorption depth in an approved USGS AVIRIS-Classic 2014 ' +
      'reference spectrum. Reports peak depth, coverage and a receipt.',
    parameters: {
      ...profileFields,
      input: { type: 'string', required: true, description: 'Approved USGS AVIRIS14 mineral AREF text spectrum under assets' },
      output: { type: 'string', required: true, description: 'A new runs/name in the Session workspace' },
    },
    output: { schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(args, exec) {
      if (state.uncertain) return fail('OUTCOME_UNKNOWN')
      if (state.pending) return fail('BUSY')
      const { profileId, profilePack, assetSnapshotDigest, ...parameters } = args
      const run = async () => {
        const signal = AbortSignal.any([exec.signal, state.lifetime.signal])
        const selection = await selectProfile({ profileId, profilePack, assetSnapshotDigest }, approvedConfig.assetRegistryRoot, signal)
        const adapter = createAdapter(selection.profile)
        const request = requestSpec.safeParse(parameters)
        if (!request.success) return fail('INVALID_REQUEST')
        return new adapter.Runner(ctx, approvedConfig, selection, state).execute(request.data, exec, backend)
      }
      const pending = run()
      state.pending = pending
      try { return await pending } finally { delete state.pending }
    },
  })
  ctx.effect(() => {
    const unregister = ctx.tools.register(registration)
    return async () => {
      unregister()
      state.lifetime.abort()
      await state.pending?.catch(() => undefined)
    }
  })
}
