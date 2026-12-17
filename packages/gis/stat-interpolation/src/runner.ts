/** Serialized lifecycle ownership for the native local GDAL worker. */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdtemp, open, readFile, realpath, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { validateJsonSchemaValue, valueSchemaSpecToJsonSchema } from '@deepseek-ai/dsh-tools'
import { receiptSchema, validateRequest, type Receipt, type Request } from './schema.ts'

const ceiling = {
  maxFileBytes: 128 * 2 ** 20,
  maxSamples: 8192,
  maxCells: 2_000_000,
  maxHullChecks: 50_000_000,
  memoryBytes: 4 * 2 ** 30,
  maxOutputBytes: 8 * 2 ** 20,
  timeoutMs: 180_000,
}
type FailureCode = 'CONTRACT' | 'PATH' | 'SYMLINK' | 'INPUT_CHANGED' | 'OUTPUT_EXISTS' | 'CANCELLED' | 'TIMEOUT'
function failure(code: FailureCode | string, message: string): Error {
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

function matchesValidation(bytes: Buffer, cv: Receipt['cv']): boolean {
  const raw: unknown = JSON.parse(bytes.toString('utf8'))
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
    if (process.platform !== 'linux' || !(ctx.subprocess instanceof LocalSubprocessRuntime))
      throw failure('CONTRACT', 'Requires Linux managed subprocess runtime')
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
    this.options = { ...config, trustedRoots: [...config.trustedRoots] }
  }

  /** @param args - the single registered spatial.interpolate request. @param exec - native call context and cancellation. */
  execute(args: Record<string, unknown>, exec: ToolRunContext): Promise<Receipt> {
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

  private async run(args: Record<string, unknown>, exec: ToolRunContext): Promise<Receipt> {
    const session = exec.agent?.session,
      root = session?.header.cwd
    if (!session || session.id !== exec.agent?.id || !root || !isAbsolute(root) || resolve(root) !== root)
      throw failure('PATH', 'An authenticated Session workspace is required')
    const policy = this.ctx.sandboxPolicy.resolve({ session })
    if (policy.mode === 'read-only' || policy.workspaceRoot !== root)
      throw failure('PATH', 'Session write authorization does not cover its workspace')
    const request = validateRequest(args, this.options.maxCells)
    const output = resolve(root, request.outputDir)
    if (!inside(root, output) || inside(output, resolve(root, request.input)))
      throw failure('PATH', 'Input and output paths must be distinct Session descendants')
    if ((await realpath(root)) !== root) throw failure('PATH', 'Session root must be canonical and not a symlink')
    const source = await this.checkedPath(root, request.input, false)
    const before = await lstat(source)
    if (!before.isFile() || before.size > this.options.maxFileBytes)
      throw failure('PATH', 'GeoPackage must be a bounded regular file')
    await this.checkedParent(root, request.outputDir)
    try {
      await lstat(output)
      throw failure('OUTPUT_EXISTS', 'Choose a new output directory')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    const directory = await mkdtemp(join(tmpdir(), 'gis-stat-interpolation-'))
    let quiescent = true
    try {
      const jobPath = join(directory, 'job.json'),
        runId = randomUUID()
      const limits = {
        maxFileBytes: this.options.maxFileBytes,
        maxSamples: this.options.maxSamples,
        maxCells: this.options.maxCells,
        maxHullChecks: this.options.maxHullChecks,
        memoryBytes: this.options.memoryBytes,
      }
      const context = {
        sessionId: session.id,
        callId: exec.callId,
        tool: 'spatial.interpolate',
        plugin: 'gis-stat-interpolation',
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
      const snapshot = await open(join(directory, 'source-reference.bin'), 'wx', 0o400)
      try {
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
          await snapshot.writeFile(chunk.data, { signal })
        }
      } finally {
        await snapshot.close()
      }
      await writeFile(
        jobPath,
        JSON.stringify({
          request,
          root,
          trustedRoots: this.options.trustedRoots,
          limits,
          runId,
          context,
          sourceSnapshot: 'source-reference.bin',
          sourceVersion: sourceStat.version,
        }),
        { flag: 'wx', mode: 0o600 },
      )
      check()
      const handle = this.ctx.subprocess.spawn({
        argv: [this.options.python, '-I', '-B', this.worker, '--job', jobPath],
        cwd: directory,
        signal,
        graceMs: 100,
        stdio: { stdin: 'ignore', stdout: { maxBytes: this.options.maxOutputBytes }, stderr: { maxBytes: 4096 } },
        env: {
          HOME: directory,
          TMPDIR: directory,
          XDG_CACHE_HOME: directory,
          LANG: 'C',
          LC_ALL: 'C',
          GDAL_CONFIG_FILE: '/dev/null',
          GDAL_DRIVER_PATH: 'disable',
          GDAL_PYTHON_DRIVER_PATH: 'disable',
          GDAL_PAM_ENABLED: 'NO',
          PROJ_NETWORK: 'OFF',
          OPENBLAS_NUM_THREADS: '1',
          OMP_NUM_THREADS: '1',
          PYTHONPATH: '',
          PYTHONNOUSERSITE: '1',
        },
      })
      quiescent = false
      const [done, exit] = await Promise.allSettled([handle.done, handle.waitForExit()])
      if (exit.status !== 'fulfilled' || !exit.value) {
        this.unavailable = true
        handle.terminate()
        throw failure('PROCESS', 'Worker exit is unknown; retain host evidence and inspect outputs')
      }
      quiescent = true
      check()
      const stdout = handle.collected.stdout?.readFrom(0)
      if (
        done.status !== 'fulfilled' ||
        done.value.exitCode !== 0 ||
        !stdout ||
        stdout.lossy ||
        Buffer.byteLength(stdout.text) > this.options.maxOutputBytes
      )
        throw failure('PROCESS', 'Managed worker did not return a bounded complete receipt')
      const value: unknown = JSON.parse(stdout.text)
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
          (value[key] as string).split('/').includes('..')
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
      await this.verifyOutputs(root, request.outputDir, value, inputHash.digest('hex'))
      const after = await this.ctx.workspaceFiles.stat({ sessionId: session.id, workspaceRoot: root }, source, exec.signal)
      if (after.version !== sourceStat.version || after.bytes !== sourceStat.bytes || after.absolutePath !== source) {
        await this.removePublishedOutput(root, request.outputDir, runId)
        throw failure('INPUT_CHANGED', 'Source changed during interpolation')
      }
      return value
    } finally {
      if (quiescent) await rm(directory, { recursive: true, force: true })
    }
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

  private async removePublishedOutput(root: string, name: string, runId: string): Promise<void> {
    const directory = resolve(root, name)
    try {
      const stat = await lstat(directory)
      if (!stat.isDirectory() || stat.isSymbolicLink() || (await realpath(directory)) !== directory) return
      const manifestPath = join(directory, 'run-manifest.json')
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { run_id?: unknown }
      if (manifest.run_id !== runId) return
      await rm(directory, { recursive: true, force: false })
    } catch {
      // Preserve the output if ownership cannot be proven. The caller reports the input change.
    }
  }

  private async verifyOutputs(
    root: string,
    name: string,
    receipt: Receipt,
    snapshotHash: string,
  ): Promise<void> {
    const directory = resolve(root, name),
      names = ['prediction.tif', 'summary.json', 'validation.json', 'run-manifest.json']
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
    let validationChecked = false
    for (const entry of outputs) {
      if (
        !object(entry) ||
        typeof entry.path !== 'string' ||
        !entry.path.startsWith(`${name}/`) ||
        typeof entry.sizeBytes !== 'number' ||
        !Number.isSafeInteger(entry.sizeBytes) ||
        entry.sizeBytes < 1
      )
        throw failure('OUTPUT_QC', 'Invalid manifest output record')
      const path = resolve(root, entry.path)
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
        if (validation && (entry.sizeBytes > 2 ** 20 || entry.path !== receipt.validation))
          throw failure('OUTPUT_QC', 'Invalid validation file reference or size')
        const bytes = validation ? Buffer.alloc(entry.sizeBytes) : undefined
        let offset = 0
        while (offset < Number(before.size)) {
          const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, Number(before.size) - offset), offset)
          if (!bytesRead) throw failure('OUTPUT_QC', 'Published output truncated during verification')
          if (bytes) buffer.copy(bytes, offset, 0, bytesRead)
          hash.update(buffer.subarray(0, bytesRead))
          offset += bytesRead
        }
        if (hash.digest('hex') !== entry.sha256) throw failure('OUTPUT_QC', 'Output hash differs from its manifest')
        const after = await handle.stat({ bigint: true })
        if (
          before.dev !== after.dev ||
          before.ino !== after.ino ||
          before.size !== after.size ||
          before.mtimeNs !== after.mtimeNs
        )
          throw failure('OUTPUT_QC', 'Output changed during verification')
        if (bytes) {
          if (!matchesValidation(bytes, receipt.cv)) throw failure('OUTPUT_QC', 'CV metrics differ from validation.json')
          validationChecked = true
        }
      } finally {
        await handle.close()
      }
    }
    if (!validationChecked) throw failure('OUTPUT_QC', 'Missing validation receipt')
    if (snapshotHash !== receipt.sourceSha256)
      throw failure('INPUT_CHANGED', 'Session snapshot digest does not match the worker input')
  }

  /** Abort active execution and wait until its process exits. */
  async dispose(): Promise<void> {
    this.lifetime.abort()
    await Promise.allSettled([this.pending])
  }
}
