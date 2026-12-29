/** Private policy snapshots and compare-and-swap updates shared by launcher processes. */
import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fchmodSync, fstatSync, linkSync, lstatSync, openSync, renameSync,
  rmSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { createPrivateFile, readPrivate, record, Refusal, units, windowsStorage } from './common.ts'
import { resolveModelRate, resolveVisionModelRate, webSearchPolicy, type Rate, type WebSearch } from './pricing.ts'

const defaults = { probeTimeoutMs: 30_000, startupTimeoutMs: 60_000, concurrency: 4, minBytes: 2 ** 30,
  publicDatasetDownloadPolicy: 'bounded-auto' } as const
const maxPolicyBytes = 16 * 2 ** 20

/** Authorization setting passed to the GIS Host for public dataset downloads. */
export type LauncherDatasetDownloadPolicy = 'bounded-auto' | 'ask'

type PolicySettings = {
  rates: Record<string, Rate>
  webSearch?: WebSearch
  visionModels?: string[]
  semanticQa?: ReturnType<typeof mapPolicy>
  publicDatasetDownloadPolicy: LauncherDatasetDownloadPolicy
  budgetCap: number | null
  concurrency: number
  minBytes: number
  probeTimeoutMs: number
  startupTimeoutMs: number
}
type PolicySnapshot = { revision: string; policy: PolicySettings }

function timeoutMs(value: unknown, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1_000 || value > 600_000) {
    throw new Refusal('INVALID_TIMEOUT')
  }
  return value
}

/** Parse the saved policy, or use an empty policy before first-run setup.
 * @param source - Verified UTF-8 policy text, if present.
 * @returns Unvalidated policy fields.
 */
export function parsePolicy(source: string | undefined): Record<string, unknown> {
  try { return record(JSON.parse(source ?? '{}')) }
  catch { throw new Refusal('INVALID_POLICY') }
}

/** Validate the settings shared by the policy editor and the launcher runtime.
 * @param input - Parsed first-run or saved policy fields.
 * @returns Validated settings and effective defaults, excluding the release binding.
 */
export function policySettings(input: Record<string, unknown>): PolicySettings {
  const publicDatasetDownloadPolicy = input.publicDatasetDownloadPolicy === undefined
    ? defaults.publicDatasetDownloadPolicy : input.publicDatasetDownloadPolicy
  if (publicDatasetDownloadPolicy !== 'bounded-auto' && publicDatasetDownloadPolicy !== 'ask') {
    throw new Refusal('INVALID_PUBLIC_DATASET_DOWNLOAD_POLICY')
  }
  const rates = Object.fromEntries(Object.entries(record(input.rates ?? {})).map(([model, value]) =>
    [model, resolveModelRate(model, record(value))] as const))
  const models = input.visionModels === undefined ? [] : input.visionModels
  if (!Array.isArray(models)) throw new Refusal('INVALID_POLICY')
  const visionModels = models.map((model: unknown) => {
    if (typeof model !== 'string') throw new Refusal('INVALID_MODEL')
    resolveVisionModelRate(model, rates)
    return model
  })
  return {
    ...(input.webSearch !== undefined && { webSearch: webSearchPolicy(input.webSearch, rates) }),
    ...(input.visionModels !== undefined && { visionModels }),
    ...(input.semanticQa !== undefined && { semanticQa: mapPolicy(input.semanticQa, visionModels, rates) }),
    publicDatasetDownloadPolicy,
    rates, budgetCap: input.budgetCap == null ? null : units(input.budgetCap),
    concurrency: units(input.concurrency === undefined ? defaults.concurrency : input.concurrency, 1),
    minBytes: units(input.minBytes === undefined ? defaults.minBytes : input.minBytes),
    probeTimeoutMs: timeoutMs(input.probeTimeoutMs, defaults.probeTimeoutMs),
    startupTimeoutMs: timeoutMs(input.startupTimeoutMs, defaults.startupTimeoutMs),
  }
}

function mapPolicy(value: unknown, models: string[], rates: PolicySettings['rates']) {
  const row = record(value)
  const { model } = row
  if (row.allowImageEgress !== true || typeof model !== 'string' || !models.includes(model)) {
    throw new Refusal('VISION_MODEL_REQUIRED')
  }
  const rate = resolveVisionModelRate(model, rates)
  const maxOutputTokens = units(row.maxOutputTokens, 1)
  if (maxOutputTokens > rate.context) throw new Refusal('CONTEXT_EXCEEDED')
  return {
    allowImageEgress: true, provider: 'deepseek-official', model, maxOutputTokens,
    timeoutMs: timeoutMs(row.timeoutMs, defaults.probeTimeoutMs),
    maxDimension: units(row.maxDimension, 1), maxPixels: units(row.maxPixels, 1),
    maxPngBytes: units(row.maxPngBytes, 1), maxCostNanoUsd: units(row.maxCostNanoUsd, 1),
  }
}

function revision(source: string | undefined) {
  return createHash('sha256').update(source ?? '').digest('hex')
}

function tightenLegacyPolicy(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    const mode = info.mode & 0o7777
    if (!info.isFile() || info.uid !== process.getuid?.() || info.nlink !== 1
      || (mode & 0o600) !== 0o600 || (mode & ~0o644) !== 0) {
      throw new Refusal('INVALID_POLICY')
    }
    if (mode !== 0o600) fchmodSync(fd, 0o600)
  } finally { closeSync(fd) }
}

function publish(path: string, source: string, replace: boolean) {
  if (Buffer.byteLength(source) > maxPolicyBytes) throw new Refusal('INVALID_POLICY')
  if (process.platform === 'win32') {
    windowsStorage({ op: 'write', path, data: Buffer.from(source), replace })
    return
  }
  const temp = path + '.' + randomUUID()
  try {
    createPrivateFile(temp, source)
    if (replace) renameSync(temp, path)
    else linkSync(temp, path)
  } finally { rmSync(temp, { force: true }) }
}

/** Open policy storage in an initialized private launcher root.
 * POSIX policies created with read access for other users have their permissions tightened
 * before reading if the launcher user owns the file and other users have no write access.
 * Writers use an exclusive lock file. If a writer dies while holding it, writes remain
 * blocked until the host operator reconciles the file after confirming the writer exited.
 * @param root - Launcher data directory already secured by instance storage.
 * @returns Policy reads, first-run publication and revision-checked updates.
 */
export function policyStore(root: string): {
  readSource: () => string | undefined
  get(): PolicySnapshot
  configure(fields: Record<string, unknown>): string
  update(expected: unknown, input: unknown): PolicySnapshot & { effectScope: 'launcher-restart' }
} {
  const path = join(root, 'policy.json')
  const lock = path + '.lock'

  function readSource() {
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (!info) return undefined
    if (!info.isFile()) throw new Refusal('INVALID_POLICY')
    if (process.platform !== 'win32' && (info.mode & 0o7777) !== 0o600) tightenLegacyPolicy(path)
    return readPrivate(path, 'INVALID_POLICY', maxPolicyBytes)
  }

  function withLock<T>(write: () => T): T {
    try { createPrivateFile(lock, '') }
    catch { throw new Refusal('POLICY_LOCK_UNAVAILABLE', 503) }
    try { return write() }
    finally {
      try { unlinkSync(lock) }
      catch { throw new Refusal('POLICY_WRITE_STATE_UNKNOWN', 503) }
    }
  }

  return {
    readSource,
    get() {
      const source = readSource()
      return { revision: revision(source), policy: policySettings(parsePolicy(source)) }
    },
    configure(fields: Record<string, unknown>) {
      return withLock(() => {
        if (readSource() !== undefined) throw new Refusal('POLICY_ALREADY_CONFIGURED')
        const source = JSON.stringify(fields) + '\n'
        publish(path, source, false)
        return source
      })
    },
    update(expected: unknown, input: unknown) {
      if (typeof expected !== 'string' || !/^[a-f0-9]{64}$/u.test(expected)) throw new Refusal('INVALID_POLICY_REVISION')
      const patch = record(input)
      if (Object.entries(patch).some(([key, value]) => !Object.hasOwn(defaults, key) || value === undefined)) {
        throw new Refusal('INVALID_POLICY')
      }
      return withLock(() => {
        const source = readSource()
        if (revision(source) !== expected) throw new Refusal('POLICY_REVISION_MISMATCH', 409)
        if (source === undefined) throw new Refusal('POLICY_NOT_CONFIGURED')
        const fields = { ...parsePolicy(source), ...patch }
        const policy = policySettings(fields)
        const next = JSON.stringify(fields) + '\n'
        if (next !== source) publish(path, next, true)
        return { revision: revision(next), policy, effectScope: 'launcher-restart' as const }
      })
    },
  }
}
