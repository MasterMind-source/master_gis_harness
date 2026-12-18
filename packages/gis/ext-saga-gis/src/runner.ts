import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { algorithmId, digest, backendFiles, fail, hashSyntax, isRecipeError, noData, nodataPolicy, parameters, schemaHash, tool, workerReply, type Args } from './contract.ts'
import type { Config, Dataset } from './index.ts'
const bwrap = '/usr/bin/bwrap'
const python = '/usr/bin/python3'
const prlimit = '/usr/bin/prlimit'
const mv = '/usr/bin/mv'
const worker = fileURLToPath(new URL('./backend.py', import.meta.url))
const sagaVersion = '9.8.0'
const maxOutputBytes = 8_388_608
const maxMemoryBytes = 1_073_741_824
const scratchBytes = 134_217_728
const cpuSeconds = 20
const rasterPath = /^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.tiff?$/u
const reportName = /^[A-Za-z][A-Za-z0-9_-]{0,79}$/u
const prefix = 'gis-ext-saga-gis-'
const keys = Object.keys(backendFiles)

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.nlink === b.nlink && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

async function maybeStat(path: string): Promise<BigIntStats | undefined> {
  try {
    return await lstat(path, { bigint: true })
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

async function readPinned(path: string, maxBytes: number, signal: AbortSignal, expected: BigIntStats) {
  const fd = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const current = await fd.stat({ bigint: true })
    if (!current.isFile() || current.nlink !== 1n || await realpath(`/proc/self/fd/${fd.fd}`) !== path) fail('PATH_DENIED')
    if (!sameFile(expected, current)) fail('INPUT_CHANGED')
    if (current.size > maxBytes) fail('BUDGET_EXCEEDED')
    const data = Buffer.alloc(Number(current.size))
    for (let position = 0; position < data.length;) {
      signal.throwIfAborted()
      const { bytesRead } = await fd.read(data, position, Math.min(262_144, data.length - position), position)
      if (!bytesRead) fail('INPUT_CHANGED')
      position += bytesRead
    }
    if (!sameFile(current, await fd.stat({ bigint: true }))) fail('INPUT_CHANGED')
    return data
  } finally {
    await fd.close()
  }
}

/** Owns admission, one native foreground operation and its publication. */
export class SagaRunner {
  private readonly datasets = new Map<string, Dataset>()
  private readonly lifetime = new AbortController()
  private pending?: Promise<unknown>
  private recoveryRequired = false
  private usageSha256 = ''

  /** @param ctx - native DSH services. @param config - approved raster registry and deployment limits. */
  constructor(private readonly ctx: Context, private readonly config: Config) {
    const { workspaceRoot, datasets, backendRoot, backendHashes, maxInputBytes, maxCells, timeoutMs } = config
    if (process.platform !== 'linux' || process.arch !== 'x64' || !(ctx.subprocess instanceof LocalSubprocessRuntime)) fail('BACKEND_UNAVAILABLE')
    if (!isAbsolute(workspaceRoot) || resolve(workspaceRoot) !== workspaceRoot || workspaceRoot === '/' ||
      !isAbsolute(backendRoot) || resolve(backendRoot) !== backendRoot || backendRoot === '/' ||
      backendRoot === workspaceRoot || backendRoot.startsWith(workspaceRoot + '/') ||
      !datasets.length || datasets.length > 128 || Object.keys(backendHashes).length !== keys.length ||
      !keys.every(key => Object.hasOwn(backendHashes, key) && hashSyntax.test(backendHashes[key] ?? '')) ||
      ![maxInputBytes, maxCells, timeoutMs].every(n => Number.isSafeInteger(n) && n > 0) ||
      maxInputBytes > 16_777_216 || maxCells > 262_144 || timeoutMs > 30_000) fail('INVALID_ARGUMENT')
    for (const dataset of datasets) {
      if (dataset.path.length > 512 || !rasterPath.test(dataset.path) || this.datasets.has(dataset.path) ||
        !hashSyntax.test(dataset.sha256) || !dataset.source.trim() || dataset.source.length > 512 ||
        /[\x00-\x1f\x7f]/u.test(dataset.source)) fail('INVALID_ARGUMENT')
      this.datasets.set(dataset.path, { ...dataset })
    }
  }

  /** Confirm the approved installation and module parameter usage before registering the tool. */
  async preflight(): Promise<void> {
    const root = this.config.workspaceRoot
    if (await realpath(root).catch(() => undefined) !== root || !(await lstat(root)).isDirectory()) fail('PATH_DENIED')
    const signal = AbortSignal.timeout(8000)
    try {
      await Promise.all([bwrap, prlimit, mv, python].map(binary => this.ctx.subprocess.resolveExecutable(binary)))
      await this.verifyInstallation(signal)
      const probe = await this.isolate(root, signal, true)
      if (probe.code !== 0) fail('BACKEND_UNAVAILABLE')
      const raw: unknown = JSON.parse(probe.stdout)
      if (!raw || typeof raw !== 'object' || !('status' in raw) || raw.status !== 'ready' ||
        !('saga' in raw) || raw.saga !== sagaVersion || !('gdal' in raw) || raw.gdal !== '3.11.5' ||
        !('usageSha256' in raw) || typeof raw.usageSha256 !== 'string' || !hashSyntax.test(raw.usageSha256)) fail('BACKEND_UNAVAILABLE')
      this.usageSha256 = raw.usageSha256
    } catch (error) {
      if (isRecipeError(error)) throw error
      fail('BACKEND_UNAVAILABLE')
    }
  }

  /** Abort active work and wait for process and publication settlement. */
  async dispose(): Promise<void> {
    this.lifetime.abort()
    await this.pending?.catch(() => undefined)
  }

  /** @param args - fixed recipe, input, radius and new output name. @param exec - native call context.
   * @returns The verified output and receipt references. */
  async execute(args: Args, exec: ToolRunContext) {
    if (this.recoveryRequired) fail('RECOVERY_REQUIRED')
    if (this.pending) fail('BUSY')
    const pending = this.filter(args, exec)
    this.pending = pending
    try { return await pending }
    finally { delete this.pending }
  }

  private async verifyInstallation(signal: AbortSignal) {
    const root = this.config.backendRoot
    if (await realpath(root).catch(() => undefined) !== root) fail('BACKEND_UNAVAILABLE')
    await Promise.all(Object.entries(backendFiles).map(async ([name, relative]) => {
      const path = join(root, relative)
      const info = await maybeStat(path)
      if (!info?.isFile() || info.nlink !== 1n || await realpath(path).catch(() => undefined) !== path ||
        digest(await readPinned(path, 16_777_216, signal, info)) !== this.config.backendHashes[name]) fail('BACKEND_UNAVAILABLE')
    }))
  }

  private async filter(args: Args, exec: ToolRunContext) {
    if (Object.keys(args).some(key => !Object.hasOwn(parameters, key)) || !Object.is(args.algorithmId, algorithmId) ||
      !Object.is(args.nodataPolicy, nodataPolicy) || !Number.isSafeInteger(args.radiusCells) ||
      args.radiusCells < 1 || args.radiusCells > 5 || args.input.length > 512 ||
      !rasterPath.test(args.input) || !reportName.test(args.outputDir)) fail('INVALID_ARGUMENT')
    const workspace = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || session.id !== exec.agent.id || session.header.cwd !== workspace) fail('PATH_DENIED')
    const checkAccess = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== workspace || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    checkAccess()
    const dataset = this.datasets.get(args.input)
    if (!dataset) fail('PATH_DENIED')
    const startedAt = new Date().toISOString()
    const signal = AbortSignal.any([AbortSignal.timeout(this.config.timeoutMs), exec.signal, this.lifetime.signal])
    const original = join(workspace, dataset.path)
    const parent = join(workspace, 'runs')
    let scratch: string | undefined
    try {
      signal.throwIfAborted()
      const sourceStat = await maybeStat(original)
      const parentStat = await maybeStat(parent)
      if (!sourceStat?.isFile() || sourceStat.nlink !== 1n || await realpath(original).catch(() => undefined) !== original ||
        !parentStat?.isDirectory() || await realpath(parent).catch(() => undefined) !== parent) fail('PATH_DENIED')
      if (await maybeStat(join(parent, args.outputDir))) fail('OUTPUT_EXISTS')
      const source = await readPinned(original, this.config.maxInputBytes, signal, sourceStat)
      if (digest(source) !== dataset.sha256) fail('INPUT_CHANGED')
      await this.verifyInstallation(signal)
      scratch = await mkdtemp(join(tmpdir(), prefix))
      const result = join(scratch, 'filtered.tif')
      const request = JSON.stringify({ radiusCells: args.radiusCells, maxCells: this.config.maxCells })
      await writeFile(join(scratch, 'source.tif'), source, { flag: 'wx', mode: 0o400, signal })
      await writeFile(join(scratch, 'request.json'), request, { flag: 'wx', mode: 0o400, signal })
      await writeFile(result, '', { flag: 'wx', mode: 0o600, signal })
      const resultBefore = await lstat(result, { bigint: true })
      const execution = await this.isolate(scratch, signal, false, result)
      signal.throwIfAborted()
      if (execution.code !== 0) fail('PROCESS_FAILED')
      const raw: unknown = JSON.parse(execution.stdout)
      const parsed = workerReply.safeParse(raw)
      if (!parsed.success) fail('OUTPUT_QC_FAILED')
      const reply = parsed.data
      if (reply.status === 'error') fail(reply.code)
      const resultStat = await lstat(result, { bigint: true })
      if (resultBefore.dev !== resultStat.dev || resultBefore.ino !== resultStat.ino ||
        (await readdir(scratch)).length !== 3 || reply.validCells > reply.sourceValidCells
          || reply.sourceValidCells > reply.grid.rows * reply.grid.cols ||
        reply.grid.rows * reply.grid.cols > this.config.maxCells) fail('OUTPUT_QC_FAILED')
      const raster = await readPinned(result, maxOutputBytes, signal, resultStat)
      if (reply.size !== raster.length || digest(raster) !== reply.hash) fail('OUTPUT_QC_FAILED')
      await rm(scratch, { recursive: true })
      scratch = undefined
      const summary = {
        success: true, tool, algorithmId, nodataPolicy, radiusCells: args.radiusCells, sessionId: String(session.id),
        callId: String(exec.callId),
        grid: reply.grid, validCells: reply.validCells, sourceValidCells: reply.sourceValidCells,
        valueUnit: reply.valueUnit, noData, qc: 'PASS', scientificValidation: 'UNVERIFIED',
      } as const
      const receipt = JSON.stringify({
        ...summary, schemaVersion: 1, plugin: 'gis-ext-saga-gis', pluginVersion: '0.1.0', variant: 'debian-saga-on-fedora43',
        backend: { saga: sagaVersion, packageRevision: '9.8.0+dfsg-1', gdal: reply.gdal, schemaHash,
          usageSha256: this.usageSha256, binaries: this.config.backendHashes },
        input: { ...dataset, sizeBytes: source.length, bandType: 'Float32', noData: reply.sourceNoData },
        parametersHash: digest(JSON.stringify([algorithmId, args.input, args.radiusCells, nodataPolicy, args.outputDir])),
        processing: { region: 'source_grid', method: 'arithmetic_mean', kernel: 'circle',
          sourceCrsRestoredAfterGridReadback: true, edge: 'nodata', mask: 'complete_valid_circle' },
        limits: { inputBytes: this.config.maxInputBytes, cells: this.config.maxCells, wallMs: this.config.timeoutMs,
          memoryBytes: maxMemoryBytes, scratchBytes, cpuSeconds, outputBytes: maxOutputBytes, concurrency: 1 },
        execution: { startedAt, verifiedAt: new Date().toISOString(), exitCode: 0, processExitConfirmed: true },
        artifact: { path: 'filtered.tif', sizeBytes: raster.length, sha256: reply.hash, mediaType: 'image/tiff', bandType: 'Float32' },
      }, null, 2) + '\n'
      await this.publish(parent, parentStat, args.outputDir, raster, receipt, signal, async () => {
        checkAccess()
        const current = await maybeStat(original)
        if (!current || !sameFile(sourceStat, current) || await realpath(original).catch(() => undefined) !== original) fail('INPUT_CHANGED')
      })
      const folder = 'runs/' + args.outputDir
      return { ...summary, output: folder + '/filtered.tif', outputSha256: reply.hash,
        receipt: folder + '/receipt.json', receiptSha256: digest(receipt) }
    } catch (error) {
      if (this.recoveryRequired) fail('RECOVERY_REQUIRED')
      if (signal.aborted) fail(exec.signal.aborted || this.lifetime.signal.aborted ? 'CANCELLED' : 'TIMEOUT')
      if (isRecipeError(error)) throw error
      fail('OUTPUT_QC_FAILED')
    } finally {
      if (scratch && !this.recoveryRequired) await rm(scratch, { recursive: true, force: true }).catch((error: unknown) => {
        this.ctx.logger.warn('Could not remove private SAGA scratch', error)
      })
    }
  }

  private async publish(parent: string, expected: BigIntStats, name: string, raster: Buffer, receipt: string,
    signal: AbortSignal, verify: () => Promise<void>) {
    const root = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    const held = `/proc/${process.pid}/fd/${root.fd}`
    let staged: string | undefined
    try {
      const current = await root.stat({ bigint: true })
      if (current.dev !== expected.dev || current.ino !== expected.ino || await realpath(held) !== parent) fail('PATH_DENIED')
      staged = await mkdtemp(join(held, '.' + prefix))
      for (const [file, content] of [['filtered.tif', raster], ['receipt.json', Buffer.from(receipt)]] as const) {
        const path = join(staged, file)
        await writeFile(path, content, { flag: 'wx', mode: 0o600, signal })
        if (!(await readFile(path, { signal })).equals(content)) fail('OUTPUT_QC_FAILED')
      }
      const identity = await lstat(staged, { bigint: true })
      const target = join(held, name)
      if (await maybeStat(target)) fail('OUTPUT_EXISTS')
      await verify()
      if (await realpath(held) !== parent) fail('PATH_DENIED')
      signal.throwIfAborted()
      // Finish and verify the atomic no-replace rename even if the caller cancels during the commit.
      try {
        const done = await this.runLocal([mv, '--no-copy', '--update=none-fail', '-T', '--', staged, target],
          parent, AbortSignal.timeout(5000))
        const placed = await maybeStat(target)
        if (done.code === 0 && placed?.isDirectory() && placed.dev === identity.dev && placed.ino === identity.ino &&
          await realpath(held) === parent) {
          staged = undefined
          return
        }
        if (done.code !== 0 && placed && (placed.dev !== identity.dev || placed.ino !== identity.ino)) fail('OUTPUT_EXISTS')
      } catch (error) {
        if (isRecipeError(error) && 'code' in error && error.code === 'OUTPUT_EXISTS') throw error
        this.recoveryRequired = true
        fail('RECOVERY_REQUIRED')
      }
      this.recoveryRequired = true
      fail('RECOVERY_REQUIRED')
    } finally {
      if (staged && !this.recoveryRequired) await rm(staged, { recursive: true, force: true }).catch((error: unknown) => {
        this.ctx.logger.warn('Could not remove private SAGA publication staging', error)
      })
      await root.close()
    }
  }

  private async isolate(cwd: string, signal: AbortSignal, probe: boolean, result?: string) {
    const mounts = Object.values(backendFiles)
      .flatMap(path => ['--ro-bind', join(this.config.backendRoot, path), '/saga/' + path])
    return this.runLocal([
      bwrap, '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
      '--dev-bind', '/dev/null', '/dev/null', '--size', String(scratchBytes), '--tmpfs', '/scratch', '--symlink', 'scratch', '/tmp',
      '--dir', '/app', '--ro-bind', worker, '/app/backend.py', ...mounts,
      ...(result ? ['--ro-bind', cwd, '/job', '--bind', result, '/job/filtered.tif'] : []),
      '--chdir', '/scratch', '--remount-ro', '/', '--clearenv', '--setenv', 'HOME', '/scratch', '--setenv', 'TMPDIR', '/scratch',
      '--setenv', 'PATH', '/usr/bin', '--setenv', 'SAGA_TLB', '/saga/tools', '--setenv', 'LD_LIBRARY_PATH', '/saga/lib',
      '--setenv', 'LC_ALL', 'C', '--setenv', 'PROJ_NETWORK', 'OFF', '--setenv', 'GDAL_DRIVER_PATH', 'disable',
      '--setenv', 'GDAL_PAM_ENABLED', 'NO', '--setenv', 'GDAL_DISABLE_READDIR_ON_OPEN', 'EMPTY_DIR',
      '--setenv', 'OPENBLAS_NUM_THREADS', '1', '--setenv', 'OMP_NUM_THREADS', '1',
      prlimit, `--as=${maxMemoryBytes}`, `--cpu=${cpuSeconds}`, `--fsize=${maxOutputBytes}`, '--core=0', '--nofile=64',
      '--', python, '-I', '-B', '/app/backend.py', ...(probe ? ['--probe'] : []),
    ], cwd, signal)
  }

  private async runLocal(argv: string[], cwd: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const env = Object.fromEntries(Object.keys(process.env).map(key => [key, undefined]))
    const handle = this.ctx.subprocess.spawn({ argv, cwd, signal, graceMs: 100, env,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 8192 }, stderr: { maxBytes: 16_384 } },
    })
    const done = handle.done.catch(() => undefined)
    const exited = await handle.waitForExit(AbortSignal.timeout(this.config.timeoutMs + 8000)).catch(() => false)
    if (!exited) {
      handle.terminate()
      this.recoveryRequired = true
      fail('RECOVERY_REQUIRED')
    }
    signal.throwIfAborted()
    const result = await done
    const out = handle.collected.stdout?.readFrom(0)
    const err = handle.collected.stderr?.readFrom(0)
    if (!result || !out || !err || out.lossy || err.lossy) fail('PROCESS_FAILED')
    return { code: result.exitCode, stdout: out.text }
  }
}
