import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { digest, fail, isRecipeError, parameters, pipeline, recipeId, schemaHash, toolName, type Args } from './contract.ts'
import type { Config, Dataset } from './index.ts'
import { inspectLas, verifyStats } from './las.ts'

const pdal = '/usr/bin/pdal'
const library = '/usr/lib64/libpdalcpp.so.19'
const bwrap = '/usr/bin/bwrap'
const prlimit = '/usr/bin/prlimit'
const mv = '/usr/bin/mv'
const version = '2.9.3'
const maxMetadataBytes = 1_048_576
const maxMemoryBytes = 536_870_912
const digestPattern = /^[a-f0-9]{64}$/u
const relativeLas = /^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.las$/u
const reportName = /^[A-Za-z][A-Za-z0-9_-]{0,79}$/u
const prefix = 'gis-ext-pdal-'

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

/** Owns one local recipe call, scratch space, process lifetime and publication. */
export class PdalRunner {
  private readonly datasets = new Map<string, Dataset>()
  private readonly lifetime = new AbortController()
  private pending?: Promise<unknown>
  private recoveryRequired = false
  private driverSha256 = ''

  /** @param ctx - native host services. @param config - approved local deployment. */
  constructor(private readonly ctx: Context, private readonly config: Config) {
    const { workspaceRoot, datasets, binarySha256, librarySha256, maxInputBytes, maxPoints, timeoutMs } = config
    if (process.platform !== 'linux' || process.arch !== 'x64' || !(ctx.subprocess instanceof LocalSubprocessRuntime)) fail('BACKEND_UNAVAILABLE')
    if (!isAbsolute(workspaceRoot) || resolve(workspaceRoot) !== workspaceRoot || workspaceRoot === '/' ||
      datasets.length < 1 || datasets.length > 128 || ![binarySha256, librarySha256].every(hash => digestPattern.test(hash)) ||
      ![maxInputBytes, maxPoints, timeoutMs].every(n => Number.isSafeInteger(n) && n > 0) ||
      maxInputBytes > 67_108_864 || maxPoints > 1_000_000 || timeoutMs > 30_000) fail('INVALID_ARGUMENT')
    for (const dataset of datasets) {
      if (dataset.path.length > 512 || !relativeLas.test(dataset.path) || this.datasets.has(dataset.path) ||
        !digestPattern.test(dataset.sha256) || !dataset.source.trim() ||
        dataset.source.length > 512 || /[\x00-\x1f\x7f]/u.test(dataset.source)) fail('INVALID_ARGUMENT')
      this.datasets.set(dataset.path, { ...dataset })
    }
  }

  /** Checks the approved installation inside the same network-disabled namespace used for calls. */
  async preflight(): Promise<void> {
    const root = this.config.workspaceRoot
    if (await realpath(root).catch(() => undefined) !== root || !(await lstat(root)).isDirectory()) fail('PATH_DENIED')
    const signal = AbortSignal.timeout(5000)
    try {
      await Promise.all([bwrap, prlimit, pdal, mv].map(binary => this.ctx.subprocess.resolveExecutable(binary)))
      await this.verifyInstallation(signal)
      const versionReply = await this.isolated(root, signal, ['--version'])
      if (versionReply.code !== 0 || !versionReply.stdout.split('\n').some(line => line.trim() === `pdal ${version} (git-version: Release)`)) fail('BACKEND_UNAVAILABLE')
      const drivers = await this.isolated(root, signal, ['--drivers'])
      const names = new Set(drivers.stdout.split('\n').map(line => line.trim().split(/\s+/u)[0]))
      if (drivers.code !== 0 || !pipeline.pipeline.every(stage => names.has(stage.type))) fail('BACKEND_UNAVAILABLE')
      this.driverSha256 = digest(drivers.stdout)
    } catch (error) {
      if (isRecipeError(error)) throw error
      fail('BACKEND_UNAVAILABLE')
    }
  }

  /** Abort the active call and await process and scratch settlement. */
  async dispose(): Promise<void> {
    this.lifetime.abort()
    await this.pending?.catch(() => undefined)
  }

  /** @param args - closed recipe parameters. @param exec - native Session and cancellation.
   * @returns Verified statistics and an immutable receipt reference. */
  async execute(args: Args, exec: ToolRunContext) {
    if (this.recoveryRequired) fail('RECOVERY_REQUIRED')
    if (this.pending) fail('BUSY')
    const pending = this.statistics(args, exec)
    this.pending = pending
    try {
      return await pending
    } finally {
      delete this.pending
    }
  }

  private async verifyInstallation(signal: AbortSignal) {
    const hashes = await Promise.all([pdal, library].map(async file => digest(await readFile(file, { signal }))))
    if (hashes[0] !== this.config.binarySha256 || hashes[1] !== this.config.librarySha256) fail('BACKEND_UNAVAILABLE')
  }

  private async statistics(args: Args, exec: ToolRunContext) {
    if (Object.keys(args).some(key => !Object.hasOwn(parameters, key)) || !Object.is(args.recipeId, recipeId) ||
      args.input.length > 512 || !relativeLas.test(args.input) || !reportName.test(args.output)) fail('INVALID_ARGUMENT')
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
    const deadline = AbortSignal.timeout(this.config.timeoutMs)
    const signal = AbortSignal.any([deadline, exec.signal, this.lifetime.signal])
    const source = join(workspace, dataset.path)
    const parent = join(workspace, 'runs')
    let scratch: string | undefined
    try {
      signal.throwIfAborted()
      const original = await maybeStat(source)
      const targetParent = await maybeStat(parent)
      if (!original?.isFile() || original.nlink !== 1n || await realpath(source).catch(() => undefined) !== source ||
        !targetParent?.isDirectory() || await realpath(parent).catch(() => undefined) !== parent) fail('PATH_DENIED')
      if (await maybeStat(join(parent, args.output))) fail('OUTPUT_EXISTS')
      const bytes = await readPinned(source, this.config.maxInputBytes, signal, original)
      if (digest(bytes) !== dataset.sha256) fail('INPUT_CHANGED')
      const las = await inspectLas(bytes, this.config.maxPoints, signal)
      await this.verifyInstallation(signal)
      scratch = await mkdtemp(join(tmpdir(), prefix))
      await writeFile(join(scratch, 'source.las'), las.snapshot, { flag: 'wx', mode: 0o400, signal })
      await writeFile(join(scratch, 'pipeline.json'), JSON.stringify(pipeline), { flag: 'wx', mode: 0o400, signal })
      const metadataPath = join(scratch, 'metadata.json')
      await writeFile(metadataPath, '', { flag: 'wx', mode: 0o600, signal })
      const before = await lstat(metadataPath, { bigint: true })
      const reply = await this.isolated(scratch, signal, ['pipeline', '/job/pipeline.json', '--stream', '--metadata', '/job/metadata.json'], metadataPath)
      signal.throwIfAborted()
      if (reply.code !== 0) fail('PROCESS_FAILED')
      const after = await lstat(metadataPath, { bigint: true })
      if (after.dev !== before.dev || after.ino !== before.ino || after.size < 1n ||
        (await readdir(scratch)).length !== 3) fail('OUTPUT_QC_FAILED')
      const metadata = await readPinned(metadataPath, maxMetadataBytes, signal, after)
      const raw: unknown = JSON.parse(metadata.toString('utf8'))
      const statistics = verifyStats(raw, las)
      await rm(scratch, { recursive: true })
      scratch = undefined
      const report = {
        schemaVersion: 1, success: true, tool: toolName, recipeId,
        callId: String(exec.callId), sessionId: String(session.id), pointCount: las.count,
        ...las.reference, statistics, qc: 'PASS', scientificValidation: 'UNVERIFIED',
      } as const
      const stats = JSON.stringify(report, null, 2) + '\n'
      const receipt = JSON.stringify({
        ...report, plugin: 'gis-ext-pdal', pluginVersion: '0.1.0', variant: 'local-fedora43',
        backend: {
          name: 'PDAL', version, binarySha256: this.config.binarySha256, librarySha256: this.config.librarySha256,
          driverSha256: this.driverSha256, schemaHash, stream: true, snapshotSha256: digest(las.snapshot),
        },
        input: { ...dataset, sizeBytes: bytes.length, pointFormat: las.format, scales: las.scales, offsets: las.offsets, axes: ['easting', 'northing', 'source Z'], verticalReference: 'UNKNOWN' },
        parametersHash: digest(JSON.stringify([args.recipeId, args.input, args.output])),
        limits: { inputBytes: this.config.maxInputBytes, points: this.config.maxPoints, wallMs: this.config.timeoutMs,
          memoryBytes: maxMemoryBytes, metadataBytes: maxMetadataBytes, concurrency: 1 },
        execution: { startedAt, verifiedAt: new Date().toISOString(), exitCode: 0, processExitConfirmed: true },
        verification: { method: 'las-integer-sum-pdal-decimal-v1', comparedAxes: ['X', 'Y', 'Z'], count: las.count },
        artifact: { path: 'statistics.json', sizeBytes: Buffer.byteLength(stats), sha256: digest(stats), mediaType: 'application/json' },
      }, null, 2) + '\n'
      await this.publish(parent, targetParent, args.output, stats, receipt, signal, async () => {
        checkAccess()
        const current = await maybeStat(source)
        if (!current || !sameFile(original, current) || await realpath(source).catch(() => undefined) !== source) fail('INPUT_CHANGED')
      })
      const { schemaVersion: _schemaVersion, ...result } = report
      return { ...result, receipt: `runs/${args.output}/receipt.json`, receiptSha256: digest(receipt) }
    } catch (error) {
      if (this.recoveryRequired) fail('RECOVERY_REQUIRED')
      if (signal.aborted) fail(exec.signal.aborted || this.lifetime.signal.aborted ? 'CANCELLED' : 'TIMEOUT')
      if (isRecipeError(error)) throw error
      fail('OUTPUT_QC_FAILED')
    } finally {
      if (scratch && !this.recoveryRequired) await rm(scratch, { recursive: true, force: true }).catch((error: unknown) => {
        this.ctx.logger.warn('Could not remove private PDAL scratch', error)
      })
    }
  }

  private async publish(parent: string, expected: BigIntStats, name: string, stats: string, receipt: string,
    signal: AbortSignal, verify: () => Promise<void>) {
    const root = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    const held = `/proc/${process.pid}/fd/${root.fd}`
    let staged: string | undefined
    try {
      const current = await root.stat({ bigint: true })
      if (current.dev !== expected.dev || current.ino !== expected.ino || await realpath(held) !== parent) fail('PATH_DENIED')
      staged = await mkdtemp(join(held, '.' + prefix))
      for (const [file, content] of [['statistics.json', stats], ['receipt.json', receipt]] as const) {
        const path = join(staged, file)
        await writeFile(path, content, { flag: 'wx', mode: 0o600, signal })
        if (await readFile(path, { encoding: 'utf8', signal }) !== content) fail('OUTPUT_QC_FAILED')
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
        this.ctx.logger.warn('Could not remove private PDAL publication staging', error)
      })
      await root.close()
    }
  }

  private async isolated(cwd: string, signal: AbortSignal, args: string[], metadata?: string) {
    return this.runLocal([
      bwrap, '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
      '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--dev-bind', '/dev/null', '/dev/null',
      ...(metadata ? ['--ro-bind', cwd, '/job', '--bind', metadata, '/job/metadata.json', '--chdir', '/job'] : ['--chdir', '/']),
      '--remount-ro', '/', '--clearenv', '--setenv', 'HOME', '/nonexistent', '--setenv', 'LC_ALL', 'C',
      '--setenv', 'PROJ_NETWORK', 'OFF', '--setenv', 'GDAL_DRIVER_PATH', 'disable',
      '--setenv', 'PDAL_DRIVER_PATH', '/nonexistent', '--setenv', 'OMP_NUM_THREADS', '1',
      prlimit, `--as=${maxMemoryBytes}`, '--cpu=30', `--fsize=${maxMetadataBytes}`, '--core=0', '--nofile=64', '--',
      pdal, ...args,
    ], cwd, signal)
  }

  private async runLocal(argv: string[], cwd: string, signal: AbortSignal) {
    signal.throwIfAborted()
    const env = Object.fromEntries(Object.keys(process.env).map(key => [key, undefined]))
    const handle = this.ctx.subprocess.spawn({ argv, cwd, signal, graceMs: 100, env,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 65_536 }, stderr: { maxBytes: 8192 } },
    })
    const done = handle.done.catch(() => undefined)
    const rangeDeadline = AbortSignal.timeout(this.config.timeoutMs + 5000)
    const exited = await handle.waitForExit(rangeDeadline).catch(() => false)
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
