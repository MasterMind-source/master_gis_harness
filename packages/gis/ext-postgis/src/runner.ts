import type { Context } from '@deepseek-ai/cordis'
import { LocalSubprocessRuntime } from '@deepseek-ai/dsh-subprocess-local'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { digest, fail, hashSyntax, isRecipeError, parameters, queryId, reference, schemaHash, srid, tool, workerReply, type Args } from './contract.ts'
import type { Config } from './index.ts'

const bwrap = '/usr/bin/bwrap'
const python = '/usr/bin/python3'
const prlimit = '/usr/bin/prlimit'
const mv = '/usr/bin/mv'
const worker = fileURLToPath(new URL('./backend.py', import.meta.url))
const prefix = 'gis-ext-postgis-'
const outputName = /^[A-Za-z][A-Za-z0-9_-]{0,79}$/u
const socketName = /^\.s\.PGSQL\.([0-9]{1,5})$/u
const timeoutCode = 'TIMEOUT'
const cancelCode = 'CANCELLED'

async function maybeStat(path: string) {
  try {
    return await lstat(path, { bigint: true })
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined
    throw error
  }
}

function sameInode(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino
}

/** Owns the approved socket, one read-only PostgreSQL operation and atomic publication. */
export class PostgisRunner {
  private readonly lifetime = new AbortController()
  private readonly port: number
  private socket?: BigIntStats
  private identity?: { backend: { postgres: number; postgis: string; driver: string; libpq: number }; templateHash: string }
  private pending?: Promise<unknown>
  private recoveryRequired = false

  /** @param ctx - native DSH services. @param config - trusted socket, relation and dataset identity. */
  constructor(private readonly ctx: Context, private readonly config: Config) {
    const { workspaceRoot, socketPath, connectionRef, datasetRef, datasetRevision, datasetSha256, relationOid, timeoutMs } = config
    const port = Number(socketName.exec(basename(socketPath))?.[1])
    if (process.platform !== 'linux' || process.arch !== 'x64' || !(ctx.subprocess instanceof LocalSubprocessRuntime)) fail('BACKEND_UNAVAILABLE')
    if (!isAbsolute(workspaceRoot) || resolve(workspaceRoot) !== workspaceRoot || workspaceRoot === '/' ||
      !isAbsolute(socketPath) || resolve(socketPath) !== socketPath || socketPath.startsWith(workspaceRoot + '/') ||
      !Number.isSafeInteger(port) || port < 1 || port > 65_535 ||
      ![connectionRef, datasetRef, datasetRevision].every(value => reference.test(value)) ||
      !hashSyntax.test(datasetSha256) || !Number.isSafeInteger(relationOid) || relationOid < 1 || relationOid > 4_294_967_295 ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 12_000) fail('INVALID_ARGUMENT')
    this.port = port
  }

  /** Confirm database, role, file scope and point snapshot before registering the tool. */
  async preflight() {
    const root = this.config.workspaceRoot
    if (await realpath(root).catch(() => undefined) !== root || !(await lstat(root)).isDirectory()) fail('PATH_DENIED')
    try {
      await Promise.all([bwrap, prlimit, mv, python].map(binary => this.ctx.subprocess.resolveExecutable(binary)))
      this.socket = await this.verifySocket()
      const probe = await this.runJob({ mode: 'probe' }, AbortSignal.timeout(7000))
      if (probe.status !== 'ready') fail('BACKEND_UNAVAILABLE')
      this.identity = { backend: probe.backend, templateHash: probe.templateHash }
    } catch (error) {
      if (isRecipeError(error)) throw error
      fail('BACKEND_UNAVAILABLE')
    }
  }

  /** Abort ongoing work and await transaction and publication settlement. */
  async dispose() {
    this.lifetime.abort()
    await this.pending?.catch(() => undefined)
  }

  /** @param args - the bounded point query. @param exec - native runtime call context.
   * @returns Verified point IDs and same-call artifact references. */
  async execute(args: Args, exec: ToolRunContext) {
    if (this.recoveryRequired) fail('RECOVERY_REQUIRED')
    if (this.pending) fail('BUSY')
    const pending = this.query(args, exec)
    this.pending = pending
    try { return await pending }
    finally { delete this.pending }
  }

  private async verifySocket() {
    const path = this.config.socketPath
    const current = await maybeStat(path)
    if (!current?.isSocket() || await realpath(path).catch(() => undefined) !== path ||
      (this.socket && !sameInode(current, this.socket))) fail('BACKEND_UNAVAILABLE')
    return current
  }

  private async query(args: Args, exec: ToolRunContext) {
    const [east, north] = args.center
    if (Object.keys(args).some(key => !Object.hasOwn(parameters, key)) ||
      !Object.is(args.queryId, queryId) || !Object.is(args.srid, srid) || !reference.test(args.datasetRef) ||
      args.center.length !== 2 || typeof east !== 'number' || typeof north !== 'number' ||
      !Number.isFinite(east) || !Number.isFinite(north) || east < 100_000 || east > 900_000 || north < 0 || north > 10_000_000 ||
      !Number.isFinite(args.radiusM) || args.radiusM <= 0 || args.radiusM > 10_000 ||
      !Number.isSafeInteger(args.limit) || args.limit < 1 || args.limit > 1000 || !outputName.test(args.output)) fail('INVALID_ARGUMENT')
    if (args.datasetRef !== this.config.datasetRef) fail('DATASET_NOT_APPROVED')
    const root = this.config.workspaceRoot
    const session = exec.agent?.session
    if (!session || session.id !== exec.agent.id || session.header.cwd !== root) fail('PATH_DENIED')
    const checkAccess = () => {
      const policy = this.ctx.sandboxPolicy.resolve({ session })
      if (this.ctx.sessions.get(session.id) !== session || policy.workspaceRoot !== root || policy.mode === 'read-only') fail('PATH_DENIED')
    }
    checkAccess()
    const identity = this.identity
    if (!identity) fail('BACKEND_UNAVAILABLE')
    const parent = join(root, 'runs')
    const parentInfo = await maybeStat(parent)
    if (!parentInfo?.isDirectory() || await realpath(parent).catch(() => undefined) !== parent) fail('PATH_DENIED')
    if (await maybeStat(join(parent, args.output))) fail('OUTPUT_EXISTS')
    const startedAt = new Date().toISOString()
    const signal = AbortSignal.any([AbortSignal.timeout(this.config.timeoutMs), exec.signal, this.lifetime.signal])
    const interrupted = () => exec.signal.aborted || this.lifetime.signal.aborted ? cancelCode : timeoutCode
    if (isAborted(signal)) fail(interrupted())
    const reply = await this.runJob({ mode: 'query', center: args.center, radiusM: args.radiusM, limit: args.limit }, signal)
    if (reply.status === 'error') {
      if (reply.code === 'REMOTE_STATE_UNKNOWN') this.recoveryRequired = true
      fail(reply.code === 'CANCELLED' ? interrupted() : reply.code)
    }
    if (isAborted(signal)) fail(interrupted())
    if (reply.status !== 'ok' || reply.ids.length > args.limit || reply.ids.length > reply.checkedPoints ||
      (reply.truncated && (reply.ids.length !== args.limit || reply.checkedPoints <= args.limit))) fail('OUTPUT_QC_FAILED')
    let last = -(1n << 63n) - 1n
    for (const id of reply.ids) {
      const number = BigInt(id)
      if (number <= last || number >= 1n << 63n) fail('OUTPUT_QC_FAILED')
      last = number
    }
    const summary = {
      success: true, tool, queryId, sessionId: String(session.id), callId: String(exec.callId),
      connectionRef: this.config.connectionRef, datasetRef: args.datasetRef, datasetRevision: this.config.datasetRevision,
      srid, unit: 'm', matchedIds: reply.ids, returnedCount: reply.ids.length, truncated: reply.truncated,
      checkedPoints: reply.checkedPoints, qc: 'PASS', scientificValidation: 'UNVERIFIED',
    } as const
    const matches = JSON.stringify({
      schemaVersion: 1, matchedIds: summary.matchedIds, returnedCount: summary.returnedCount, truncated: summary.truncated,
    }, null, 2) + '\n'
    const outputSha256 = digest(matches)
    const receipt = JSON.stringify({
      ...summary, schemaVersion: 1, plugin: 'gis-ext-postgis', pluginVersion: '0.1.0', variant: 'local-unix-peer-fedora43',
      backend: identity.backend, schemaHash, templateHash: identity.templateHash, relationOid: this.config.relationOid,
      orderedPointsSha256: this.config.datasetSha256,
      parametersHash: digest(JSON.stringify([queryId, args.datasetRef, srid, args.center, args.radiusM, args.limit])),
      snapshot: { isolation: 'REPEATABLE READ READ ONLY', startedAt, completedAt: new Date().toISOString(), rollbackConfirmed: true },
      limits: { wallMs: this.config.timeoutMs, statementMs: 3000, lockMs: 1800, points: 10_000, ids: 1000, concurrency: 1 },
      artifact: { path: 'matches.json', sha256: outputSha256, sizeBytes: Buffer.byteLength(matches), mediaType: 'application/json' },
    }, null, 2) + '\n'
    try {
      await this.publish(parent, parentInfo, args.output, matches, receipt, signal, checkAccess)
    } catch (error) {
      if (isRecipeError(error)) throw error
      if (isAborted(signal)) fail(interrupted())
      fail('OUTPUT_QC_FAILED')
    }
    const folder = 'runs/' + args.output
    return { ...summary, output: folder + '/matches.json', outputSha256,
      receipt: folder + '/receipt.json', receiptSha256: digest(receipt) }
  }

  private async runJob(job: object, signal: AbortSignal) {
    await this.verifySocket()
    const scratch = await mkdtemp(join(tmpdir(), prefix))
    const cancelPath = join(scratch, 'cancel')
    let cancelWrite: Promise<void> | undefined
    const onAbort = () => { cancelWrite = writeFile(cancelPath, '1', { flag: 'r+' }).catch(() => undefined) }
    try {
      await writeFile(cancelPath, '0', { flag: 'wx', mode: 0o600 })
      await writeFile(join(scratch, 'request.json'), JSON.stringify({
        ...job, port: this.port, relationOid: this.config.relationOid,
        datasetRevision: this.config.datasetRevision, datasetSha256: this.config.datasetSha256,
      }), { flag: 'wx', mode: 0o400 })
      signal.addEventListener('abort', onAbort, { once: true })
      if (isAborted(signal)) onAbort()
      const handle = this.ctx.subprocess.spawn({
        argv: [bwrap, '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
          '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64',
          '--symlink', 'usr/sbin', '/sbin', '--ro-bind', '/etc/ld.so.cache', '/etc/ld.so.cache',
          '--dev-bind', '/dev/null', '/dev/null', '--proc', '/proc', '--remount-ro', '/proc',
          '--size', '16777216', '--tmpfs', '/tmp', '--ro-bind', worker, '/app/backend.py',
          '--ro-bind', scratch, '/job', '--ro-bind', this.config.socketPath, '/pg/.s.PGSQL.' + String(this.port),
          '--chdir', '/tmp', '--remount-ro', '/', '--clearenv', '--setenv', 'PATH', '/usr/bin',
          '--setenv', 'HOME', '/tmp', '--setenv', 'TMPDIR', '/tmp', '--setenv', 'LC_ALL', 'C.UTF-8',
          prlimit, '--as=536870912', '--cpu=10', '--fsize=1048576', '--core=0', '--nofile=64',
          '--', python, '-I', '-B', '/app/backend.py'],
        cwd: scratch, graceMs: 100, env: Object.fromEntries(Object.keys(process.env).map(key => [key, undefined])),
        stdio: { stdin: 'ignore', stdout: { maxBytes: 65_536 }, stderr: { maxBytes: 16_384 } },
      })
      const done = handle.done.catch(() => undefined)
      const exited = await handle.waitForExit(AbortSignal.timeout(17_000)).catch(() => false)
      if (!exited) {
        handle.terminate()
        const stopped = await handle.waitForExit(AbortSignal.timeout(2000)).catch(() => false)
        this.recoveryRequired = true
        fail(stopped ? 'REMOTE_STATE_UNKNOWN' : 'RECOVERY_REQUIRED')
      }
      const result = await done
      const out = handle.collected.stdout?.readFrom(0)
      let raw: unknown
      try { raw = out && !out.lossy && JSON.parse(out.text) }
      catch { raw = undefined }
      const reply = workerReply.safeParse(raw)
      if (!result || result.exitCode !== 0 || !reply.success) {
        this.recoveryRequired = true
        fail('REMOTE_STATE_UNKNOWN')
      }
      await this.verifySocket()
      return reply.data
    } finally {
      signal.removeEventListener('abort', onAbort)
      await cancelWrite
      if (!this.recoveryRequired) await rm(scratch, { recursive: true, force: true }).catch((error: unknown) => {
        this.ctx.logger.warn('Could not remove private PostGIS scratch', error)
      })
    }
  }

  private async publish(parent: string, expected: BigIntStats, name: string, matches: string, receipt: string,
    signal: AbortSignal, verify: () => void) {
    const root = await open(parent, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    const held = `/proc/${process.pid}/fd/${root.fd}`
    let staged: string | undefined
    try {
      const current = await root.stat({ bigint: true })
      if (current.dev !== expected.dev || current.ino !== expected.ino || await realpath(held) !== parent) fail('PATH_DENIED')
      staged = await mkdtemp(join(held, '.' + prefix))
      for (const [file, content] of [['matches.json', Buffer.from(matches)], ['receipt.json', Buffer.from(receipt)]] as const) {
        const path = join(staged, file)
        await writeFile(path, content, { flag: 'wx', mode: 0o600, signal })
        if (!(await readFile(path, { signal })).equals(content)) fail('OUTPUT_QC_FAILED')
      }
      const identity = await lstat(staged, { bigint: true })
      const target = join(held, name)
      if (await maybeStat(target)) fail('OUTPUT_EXISTS')
      verify()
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
        this.ctx.logger.warn('Could not remove private PostGIS publication staging', error)
      })
      await root.close()
    }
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
    if (!result || !out || !err || out.lossy || err.lossy) fail('OUTPUT_QC_FAILED')
    return { code: result.exitCode, stdout: out.text }
  }
}

function isAborted(signal: AbortSignal): boolean { return signal.aborted }
