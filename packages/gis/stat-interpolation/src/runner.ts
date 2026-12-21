import { artifactReceipt, governance } from './v8.ts'
/** Serialized lifecycle ownership for the native local GDAL worker. */
import { withWorkspace } from '@deepseek-ai/dsh-gis-sandbox-runner'
import type { Context } from '@deepseek-ai/cordis'
import type { InferArgs, ToolRunContext } from '@deepseek-ai/dsh-tools'

import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readFile, realpath, readdir } from 'node:fs/promises'

import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import { decodedReference } from './decoded-source.ts'
import { parameters, receiptSchema, validateRequest, type PublishedReceipt, type Receipt, type Request } from './schema.ts'

const ceiling = {
  maxFileBytes: 128 * 2 ** 20,
  maxSamples: 8192,
  maxCells: 2_000_000,
  maxHullChecks: 50_000_000,
  memoryBytes: 4 * 2 ** 30,
  maxOutputBytes: 8 * 2 ** 20,
  timeoutMs: 180_000,
}
function failure(code: string, message: string): Error {
  return Object.assign(new Error(`INTERPOLATION_${code}: ${message}`), { code })
}
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function inside(root: string, path: string) {
  const rel = relative(root, path)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

const workerSchema = valueSchemaSpecToJsonSchema(receiptSchema)

function validReceipt(value: unknown, request: Request, maxSamples: number): value is Receipt {
  if (validateJsonSchemaValue(workerSchema, value).length) return false
  const { cv, coverage, validCells, totalCells } = value as Receipt
  const { metrics, per_fold: folds } = cv
  if (
    cv.unit !== request.valueUnit || cv.folds !== request.validation.folds || folds.length !== cv.folds ||
    metrics.test_count > maxSamples || metrics.predicted_count < 1 || coverage !== metrics.coverage ||
    totalCells < 1 || totalCells > ceiling.maxCells || validCells < 0 || validCells > totalCells
  ) return false
  for (const m of [metrics, ...folds]) {
    if (
      m.test_count < 1 || m.predicted_count < 0 || m.unpredicted_count < 0 ||
      m.predicted_count + m.unpredicted_count !== m.test_count || m.coverage !== m.predicted_count / m.test_count
    ) return false
    if (m.predicted_count === 0) {
      if (m.rmse !== null || m.mae !== null || m.bias !== null) return false
    } else if (m.rmse === null || m.mae === null || m.bias === null || m.mae < 0 || m.rmse < 0) return false
  }
  return folds.every((f, i) => f.fold_id === i && f.train_count > 0 && f.train_count + f.test_count === metrics.test_count)
    && folds.reduce((sum, f) => sum + f.test_count, 0) === metrics.test_count
    && folds.reduce((sum, f) => sum + f.predicted_count, 0) === metrics.predicted_count
}

function matchesValidation(raw: unknown, cv: Receipt['cv']): boolean {
  if (!object(raw) || !Array.isArray(raw.per_fold) || raw.per_fold.length !== cv.folds) return false
  return raw.scheme === cv.scheme && raw.unit === cv.unit && raw.folds === cv.folds
    && isDeepStrictEqual(raw.metrics, cv.metrics)
    && raw.per_fold.every((item: unknown, index: number) => {
      if (!object(item)) return false
      const { blocks, ...summary } = item
      return Array.isArray(blocks) && isDeepStrictEqual(summary, cv.per_fold[index])
    })
}

/** Native tools, Session file service, sandbox and managed subprocess provider. */
/** @param config - interpreter, authorized roots and finite budgets. */
export class InterpolationRunner {
  private readonly lifetime = new AbortController()
  private pending: Promise<unknown> | undefined
  private unavailable = false
  private readonly options: import('./index.ts').Config
  private readonly worker = fileURLToPath(new URL('./backend.py', import.meta.url))

  constructor(
    private readonly ctx: Context,
    config: import('./index.ts').Config,
  ) {

    if (
      !isAbsolute(config.python) ||
      resolve(config.python) !== config.python ||
      config.python.includes('\0') ||
      !config.trustedRoots.length ||
      config.trustedRoots.some(root => !isAbsolute(root) || root === sep || resolve(root) !== root || root.includes('\0'))
    )
      throw failure('CONTRACT', 'Configure an absolute interpreter and canonical trusted roots')
    for (const key of Object.keys(ceiling) as (keyof typeof ceiling)[]) {
      const value = config[key]
      if (!Number.isSafeInteger(value) || value <= 0 || value > ceiling[key])
        throw failure('CONTRACT', `Invalid finite budget ${key}`)
    }
    if (config.maxFileBytes < 72 || config.maxSamples < 3 || config.memoryBytes < 1_073_741_824)
      throw failure('CONTRACT', 'Input, sample and memory budgets are outside supported limits')
    this.options = Object.assign({}, config, { trustedRoots: [...config.trustedRoots] })
  }

  /** @param args - the single registered spatial.interpolate request. @param exec - native call context and cancellation. */
  execute(args: InferArgs<typeof parameters>, exec: ToolRunContext): Promise<PublishedReceipt> {
    if (this.lifetime.signal.aborted || this.unavailable || this.pending)
      return Promise.reject(failure('CONTRACT', 'Runner is disposed or already processing one call'))
    const pending = this.run(args, exec)
    this.pending = pending
    void pending
      .finally(() => {
        if (this.pending === pending) this.pending = undefined
      })
      .catch(() => {})
    return pending
  }

  private async run(args: InferArgs<typeof parameters>, exec: ToolRunContext): Promise<PublishedReceipt> {
    const session = exec.agent?.session,
      root = session?.header.cwd
    if (!session || session.id !== exec.agent.id || !root || !isAbsolute(root) || resolve(root) !== root)
      throw failure('PATH', 'An authenticated Session workspace is required')
    const policy = this.ctx.sandboxPolicy.resolve({ session })
    if (policy.mode === 'read-only' || policy.workspaceRoot !== root)
      throw failure('PATH', 'Session write authorization does not cover its workspace')
    const decoded = typeof args.input === 'string' ? undefined : decodedReference(args.input)
    const request = validateRequest({ ...args, input: decoded?.path ?? args.input }, this.options.maxCells)
    const output = resolve(root, request.outputDir)
    if (!inside(root, output) || inside(output, resolve(root, request.input)))
      throw failure('PATH', 'Input and output paths must be distinct Session descendants')
    if ((await realpath(root)) !== root) throw failure('PATH', 'Session root must be canonical and not a symlink')
    const source = await this.checkedPath(root, request.input, false)
    const before = await lstat(source)
    if (!before.isFile() || before.size > this.options.maxFileBytes)
      throw failure('PATH', 'Input must be a bounded regular point dataset')
    await this.checkedParent(root, request.outputDir)
    try {
      await lstat(output)
      throw failure('OUTPUT_EXISTS', 'Choose a new output directory')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const runId = randomUUID()
    const limits = {
      maxFileBytes: this.options.maxFileBytes,
      maxSamples: this.options.maxSamples,
      maxCells: this.options.maxCells,
      maxHullChecks: this.options.maxHullChecks,
      memoryBytes: Math.min(this.options.memoryBytes, (this.options.memoryTierGiB ?? 4) * 2 ** 30),
    }
    const context = {
      sessionId: session.id,
      callId: exec.callId,
      tool: 'spatial.interpolate' as const,
      plugin: 'gis-stat-interpolation' as const,
    }
    const timeout = AbortSignal.timeout(this.options.timeoutMs),
      signal = AbortSignal.any([exec.signal, this.lifetime.signal, timeout])
    const check = () => {
      if (signal.aborted)
        throw failure(
          exec.signal.aborted || this.lifetime.signal.aborted ? 'CANCELLED' : 'TIMEOUT',
          'Operation stopped. Inspect the output directory before retrying.',
        )
    }
    const sourceStat = await this.ctx.workspaceFiles.stat(
      { sessionId: session.id, workspaceRoot: root },
      source,
      signal,
    )
    if (sourceStat.absolutePath !== source || sourceStat.bytes !== before.size)
      throw failure('INPUT_CHANGED', 'Session file service reported a different source')
    const inputHash = createHash('sha256')
    for (let offset = 0; offset < before.size; offset += 65_536) {
      check()
      const length = Math.min(before.size - offset, 65_536)
      const chunk = await this.ctx.workspaceFiles.readBytes(
        { sessionId: session.id, workspaceRoot: root },
        source,
        { range: { offset, length } },
        signal,
      )
      if (
        chunk.absolutePath !== source ||
            chunk.offset !== offset ||
            chunk.data.length !== length ||
            chunk.version !== sourceStat.version
      )
        throw failure('INPUT_CHANGED', 'Cannot obtain a versioned bounded Session source snapshot')
      inputHash.update(chunk.data)
    }
    check()
    const snapshotHash = inputHash.digest('hex')
    if (decoded && decoded.sha256 !== snapshotHash) throw failure('INPUT_CHANGED', 'Decoded input SHA-256 differs')
    return await withWorkspace({ governance, exactBytes: true, worker: this.worker, fields: ['input'], target: 'outputDir', directory: true,
      stdoutBytes: this.options.maxOutputBytes,
      ...(this.options.memoryTierGiB != null && { memoryTierGiB: this.options.memoryTierGiB }),
      ...(this.options.stagingBytes != null && { stagingBytes: this.options.stagingBytes }),
    }, { request, root, trustedRoots: this.options.trustedRoots, limits, runId, context,
      sourceVersion: sourceStat.version, ...(decoded && { decodedSources: [decoded] }) }, signal, async (text, staged) => {
      check()
      const value: unknown = JSON.parse(text)
      if (object(value) && value.status === 'error') {
        if (typeof value.code !== 'string' || !/^[A-Z_]{1,40}$/.test(value.code) || typeof value.message !== 'string')
          throw failure('CONTRACT', 'Worker refusal is malformed')
        throw failure(value.code, value.message.slice(0, 256))
      }
      if (!validReceipt(value, request, this.options.maxSamples) || value.runId !== runId)
        throw failure('CONTRACT', 'Worker returned an invalid interpolation receipt')
      for (const key of ['prediction', 'summary', 'validation', 'manifest'] as const) {
        if (
          typeof value[key] !== 'string' ||
          !value[key].startsWith(`${request.outputDir}/`) ||
          (value[key]).split('/').includes('..')
        )
          throw failure('CONTRACT', 'Worker returned an invalid output path')
      }
      const { sourceSha256, manifestSha256 } = value
      if (
        typeof sourceSha256 !== 'string' ||
        !/^[0-9a-f]{64}$/.test(sourceSha256) ||
        typeof manifestSha256 !== 'string' ||
        !/^[0-9a-f]{64}$/.test(manifestSha256)
      ) {
        throw failure('CONTRACT', 'Worker returned an invalid hash')
      }
      check()
      const evidence = await this.verifyOutputs(await realpath(staged), request.outputDir, value, snapshotHash)
      const after = await this.ctx.workspaceFiles.stat({ sessionId: session.id, workspaceRoot: root }, source, signal)
      if (after.version !== sourceStat.version || after.bytes !== sourceStat.bytes || after.absolutePath !== source) {

        throw failure('INPUT_CHANGED', 'Source changed during interpolation')
      }
      const currentPolicy = this.ctx.sandboxPolicy.resolve({ session })
      if (currentPolicy.mode === 'read-only' || currentPolicy.workspaceRoot !== root)
        throw failure('PATH', 'Session write authorization changed before publication')
      return { ...value, ...evidence, ...context, ...(decoded && { decodedSources: [decoded] }), pluginVersion: '0.2.2-rc.1' }
    })
  }

  private async checkedParent(root: string, rel: string): Promise<void> {
    let cursor = root
    for (const part of rel.split('/').slice(0, -1)) {
      cursor = join(cursor, part)
      const stat = await lstat(cursor)
      if (!stat.isDirectory() || stat.isSymbolicLink() || (await realpath(cursor)) !== cursor)
        throw failure('PATH', 'Output parent contains a symlink or non-directory')
    }
  }

  private async checkedPath(root: string, rel: string, _output: boolean): Promise<string> {
    if (
      !rel ||
      rel.length > 1024 ||
      isAbsolute(rel) ||
      /[\\:|\0]/.test(rel) ||
      rel.split('/').some(p => !p || p === '.' || p === '..')
    )
      throw failure('PATH', 'Use a safe Session-relative path')
    let cursor = root
    for (const [i, part] of rel.split('/').entries()) {
      cursor = join(cursor, part)
      const stat = await lstat(cursor)
      if (stat.isSymbolicLink() || (i < rel.split('/').length - 1 && !stat.isDirectory()))
        throw failure('PATH', 'Input path contains a symlink or non-directory')
    }
    return cursor
  }

  private async verifyOutputs(
    root: string,
    name: string,
    receipt: Receipt,
    snapshotHash: string,
  ) {
    const directory = root, names = ['prediction.tif', 'summary.json', 'validation.json', 'run-manifest.json']
    if ((await realpath(directory)) !== directory) throw failure('OUTPUT_QC', 'Output directory moved through a symlink')
    const children = await readdir(directory)
    if (children.length !== names.length || names.some(n => !children.includes(n)))
      throw failure('OUTPUT_QC', 'Output directory is incomplete or contains unexpected files')
    const manifestBytes = await readFile(join(directory, 'run-manifest.json'))
    if (createHash('sha256').update(manifestBytes).digest('hex') !== receipt.manifestSha256)
      throw failure('OUTPUT_QC', 'Manifest hash changed after publication')
    const manifest = JSON.parse(manifestBytes.toString('utf8')) as Record<string, unknown>
    if (
      typeof manifest.source !== 'object' ||
      manifest.source === null ||
      typeof manifest.outputs !== 'object' ||
      manifest.backend === undefined
    )
      throw failure('OUTPUT_QC', 'Manifest lacks source, output hashes or backend')
    const grid = manifest.grid
    if (!object(grid) || typeof grid.width !== 'number' || typeof grid.height !== 'number'
      || grid.width * grid.height !== receipt.totalCells)
      throw failure('OUTPUT_QC', 'Grid denominator differs from the manifest')
    const source = manifest.source as Record<string, unknown>
    if (source.sha256 !== receipt.sourceSha256 || source.sha256After !== source.sha256)
      throw failure('INPUT_CHANGED', 'Worker source hashes do not match')
    const outputs = manifest.outputs
    if (!Array.isArray(outputs) || outputs.length !== 3) throw failure('OUTPUT_QC', 'Manifest output index is invalid')
    const expected = new Set([receipt.prediction, receipt.summary, receipt.validation])
    if (!Object.is(expected.size, 3) || receipt.manifest !== `${name}/run-manifest.json`
      || receipt.prediction !== `${name}/prediction.tif` || receipt.summary !== `${name}/summary.json`
      || receipt.validation !== `${name}/validation.json`) throw failure('OUTPUT_QC', 'Unexpected worker output path')
    let primary: { path: string; sha256: string; sizeBytes: number; mediaType: string } | undefined
    let counts: { valid: number; nodata: number } | undefined
    let validationEvidence: Pick<PublishedReceipt, 'metricFacts' | 'validationSha256'> | undefined
    for (const entry of outputs) {
      if (
        !object(entry) ||
        typeof entry.path !== 'string' ||
        !expected.delete(entry.path) ||
        typeof entry.sizeBytes !== 'number' ||
        !Number.isSafeInteger(entry.sizeBytes) ||
        entry.sizeBytes < 1
      )
        throw failure('OUTPUT_QC', 'Invalid manifest output record')
      const path = resolve(directory, entry.path.slice(name.length + 1))
      const rel = relative(directory, path)
      if (!rel || rel.startsWith(`..${sep}`) || isAbsolute(rel))
        throw failure('OUTPUT_QC', 'Output path escaped its published directory')
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const before = await handle.stat({ bigint: true })
        if (!before.isFile() || before.size !== BigInt(entry.sizeBytes))
          throw failure('OUTPUT_QC', 'Output size differs from its manifest')
        const hash = createHash('sha256'),
          buffer = Buffer.alloc(65536)
        const validation = rel === 'validation.json'
        const summary = rel === 'summary.json'
        const metadata = validation || summary
        if (validation && (entry.sizeBytes > 2 ** 20 || entry.path !== receipt.validation))
          throw failure('OUTPUT_QC', 'Invalid validation file reference or size')
        if (metadata && entry.sizeBytes > 2 ** 20) throw failure('OUTPUT_QC', 'Invalid metadata size')
        const bytes = metadata ? Buffer.alloc(entry.sizeBytes) : undefined
        let offset = 0
        while (offset < Number(before.size)) {
          const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, Number(before.size) - offset), offset)
          if (!bytesRead) throw failure('OUTPUT_QC', 'Published output truncated during verification')
          if (bytes) buffer.copy(bytes, offset, 0, bytesRead)
          hash.update(buffer.subarray(0, bytesRead))
          offset += bytesRead
        }
        const sha256 = hash.digest('hex')
        if (sha256 !== entry.sha256) throw failure('OUTPUT_QC', 'Output hash differs from its manifest')
        if (rel === 'prediction.tif') primary = { path: entry.path, sha256, sizeBytes: entry.sizeBytes, mediaType: 'image/tiff' }
        const after = await handle.stat({ bigint: true })
        if (
          before.dev !== after.dev ||
          before.ino !== after.ino ||
          before.size !== after.size ||
          before.mtimeNs !== after.mtimeNs
        )
          throw failure('OUTPUT_QC', 'Output changed during verification')
        if (bytes && validation) {
          const raw: unknown = JSON.parse(bytes.toString('utf8'))
          if (!object(raw) || !matchesValidation(raw, receipt.cv) || typeof raw.dataset !== 'string'
            || typeof raw.split !== 'string' || !/^[a-f0-9]{64}$/u.test(raw.dataset) || !/^[a-f0-9]{64}$/u.test(raw.split))
            throw failure('OUTPUT_QC', 'CV metrics or sample identities differ from the validation record')
          const { dataset, split } = raw
          validationEvidence = {
            validationSha256: sha256,
            metricFacts: ([
              ['rmse', 'Root mean squared error on predicted spatial holdouts'],
              ['mae', 'Mean absolute error on predicted spatial holdouts'],
              ['bias', 'Mean prediction minus observation on predicted spatial holdouts'],
            ] as const).map(([name, definition]) => ({
              dataset, split, name, definition, unit: receipt.cv.unit, formulaVersion: '1', sourceField: 'cv.metrics.' + name,
            })),
          }
        }
        if (bytes && summary) {
          const raw: unknown = JSON.parse(bytes.toString('utf8'))
          if (!object(raw) || !object(raw.mask) || !isDeepStrictEqual(raw.grid, grid)
            || raw.mask.valid_cells !== receipt.validCells || raw.mask.nodata_cells !== receipt.totalCells - receipt.validCells)
            throw failure('OUTPUT_QC', 'Raster counts differ from summary.json')
          counts = { valid: receipt.validCells, nodata: receipt.totalCells - receipt.validCells }
        }
      } finally {
        await handle.close()
      }
    }
    if (expected.size || !validationEvidence || !primary || !counts) throw failure('OUTPUT_QC', 'Incomplete output readback')
    if (snapshotHash !== receipt.sourceSha256)
      throw failure('INPUT_CHANGED', 'Session snapshot digest does not match the worker input')
    return { ...validationEvidence, ...artifactReceipt(primary, [
      ['validCells', counts.valid, 'cells', 'Predicted cells reopened from GeoTIFF', 'validCells'],
      ['nodataCells', counts.nodata, 'cells', 'NoData cells reopened from GeoTIFF', 'totalCells-validCells'],
    ]) }
  }

  /** Abort active execution and wait until its process exits. */
  async dispose(): Promise<void> {
    this.lifetime.abort()
    await Promise.allSettled([this.pending])
  }
}
