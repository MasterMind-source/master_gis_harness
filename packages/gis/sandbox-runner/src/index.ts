/** Host transactions own admission, sandbox exit, readback and one exclusive commit. */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, realpath, statfs, writeFile, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

/** All paths and program choices originate in the trusted adapter. */
export interface SandboxSpec {
  root: string
  sourceRoot?: string
  worker: string
  resources?: string[]
  deployment?: {
    kind: 'runtime' | 'approved' | 'deps' | 'wheels' | 'otb' | 'saga' | 'whitebox' | 'code'
    root: string
    files?: readonly string[]
    venv?: 'time-cube' | 'stat-pattern' | 'stat-regression'
  }
  checks?: Record<string, string>
  postgis?: { socket: string; port: number }
  workspace?: { paths: Record<string, string>; target?: string; invocation: 'job' | 'positional' | 'raster' }
  cwd?: 'input' | 'scratch'
  grassCrs?: string
  python?: string
  inputs: {
    path: string
    name: string
    maxBytes: number
    sha256?: string
    executable?: boolean
    exactBytes?: boolean
    sameMount?: boolean
  }[]
  inputBytes: number
  outputBytes: number
  stdoutBytes: number
  memoryBytes?: number
  image?: 'gis-oci-cpu' | 'gis-oci-saga' | 'gis-oci-gpu'
  destination?: { path: string; directory: boolean; files: string[] }
}

interface Frozen {
  bytes: number
  sha256: string
  sourceSha256: string
  identity: { device: number; inode: number; byteSize: number; modifiedMs: number; changedMs: number }
}

interface Reply {
  stdout: string
  outputs: Record<string, { bytes: number; sha256: string; device: number; inode: number }>
}

/** A subsequent run reopens the first run's outputs read-only for independent QC. */
export interface Sandbox {
  input: string
  output: string
  inputs: Record<string, Frozen>
  /**
   * Add a derived input before the first worker starts.
   * @param name - Unused input filename.
   * @param content - Bytes or UTF-8 text included in the input budget.
   * @returns Resolves after the write and hash calculation.
   */
  prepare(name: string, content: string | Buffer): Promise<void>
  /**
   * @param request - JSON input sent to the worker.
   * @param args - Adapter-owned worker switches, empty by default.
   * @returns Captured stdout and verified output identities after worker exit.
   */
  run(request: object, args?: string[]): Promise<Reply>
  /** @returns Resolves after a separate read-only consumer verifies every staged byte. */
  readback(): Promise<void>
  /** @returns Recomputed SHA-256 values for the pinned originals, keyed by sandbox name. */
  sourceHashes(): Promise<Record<string, string>>
  /**
   * @param name - Unused filename from the declared output set.
   * @param content - Adapter-generated report or receipt after computation.
   * @returns Resolves when staged. Publication requires a successful callback.
   */
  artifact(name: string, content: string | Buffer): Promise<void>
}

/** Host refusal. Unknown publication or failed cleanup requires operator inspection. */
export class SandboxError extends Error {
  /** @param code - Host refusal or settlement status. */
  constructor(readonly code: string) {
    super(code + ' — GIS sandbox transaction failed. Check the dataset, destination and runtime before retrying.')
  }

  /**
   * Identify uncertain cleanup or publication outcomes.
   * @param error - Failure escaping an adapter operation.
   * @returns Whether an operator must inspect publication or cleanup before reuse.
   */
  static requiresInspection(error: unknown): boolean {
    return error instanceof SandboxError && ['PUBLICATION_UNKNOWN', 'OUTCOME_UNKNOWN', 'CLEANUP_FAILED'].includes(error.code)
  }
}

const helper = fileURLToPath(new URL('../host/runner.py', import.meta.url))

/**
 * Reject paths replaced since authorization.
 * @param handle - Open source or parent held by the authorizing adapter.
 * @param path - Canonical path expected to name the held object.
 * @returns The path only while the named and held file identities agree.
 */
export async function pinnedPath(handle: FileHandle, path: string): Promise<string | undefined> {
  const held = await handle.stat({ bigint: true })
  const named = await lstat(path, { bigint: true })
  if (named.isSymbolicLink() || named.dev !== held.dev || named.ino !== held.ino) return undefined
  return realpath(path)
}

/**
 * Resolve the platform default when no mode is configured.
 * @returns Whether the selected worker will use the image's runtime files.
 */
export function usesOci(): boolean {
  return (process.env.GIS_SANDBOX_MODE ?? (process.platform === 'linux' ? 'L1_BWRAP' : 'L1_OCI')) === 'L1_OCI'
}

/**
 * Keep pinned handles until the adapter has verified the complete result. A rejected
 * callback never commits. Cancellation stops at the exclusive commit decision.
 * @param spec - Approved worker, inputs, output set and budgets.
 * @param signal - Combined deadline, disposal and caller cancellation.
 * @param inspect - Adapter that prepares derived inputs, invokes the worker and verifies its receipt.
 * @returns The verified result after publication and cleanup.
 */
export async function withSandbox<T>(spec: SandboxSpec, signal: AbortSignal, inspect: (job: Sandbox) => Promise<T>): Promise<T> {
  return transaction(spec, signal, inspect, false)
}

async function transaction<T>(
  spec: SandboxSpec, signal: AbortSignal, inspect: (job: Sandbox) => Promise<T>, artifactsOnly: boolean,
): Promise<T> {
  signal.throwIfAborted()
  const mode = process.env.GIS_SANDBOX_MODE ?? (process.platform === 'linux' ? 'L1_BWRAP' : 'L1_OCI')
  const engine = process.env.GIS_OCI_ENGINE ?? 'docker'
  const python = spec.python ?? '/usr/bin/python3'
  if (!['L1_BWRAP', 'L1_OCI'].includes(mode) || !['docker', 'podman'].includes(engine)
    || !/^\/usr\/bin\/python3(?:\.\d+)?$/.test(python)
    || ![spec.inputBytes, spec.outputBytes, spec.stdoutBytes, spec.memoryBytes ?? 1].every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new SandboxError('CONFIG')
  }
  const env: NodeJS.ProcessEnv = {}
  for (const key of ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'TEMP', 'TMP', 'XDG_RUNTIME_DIR', 'LOCALAPPDATA', 'APPDATA']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  const host = process.env.GIS_HOST_PYTHON ?? (process.platform === 'win32' ? 'python.exe' : '/usr/bin/python3')
  const child = spawn(host, ['-I', '-B', '-u', helper], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const closed = new Promise<number | null>(resolve => child.once('close', resolve))
  let failed = false
  child.on('error', () => { failed = true })
  child.stdin.on('error', () => { failed = true })
  const stop = () => {
    if (!child.stdin.writableEnded) child.stdin.end()
  }
  signal.addEventListener('abort', stop, { once: true })
  let claim: { folder: string; device: string; inode: string } | undefined
  async function receive<R>(): Promise<R> {
    const response = await lines.next()
    if (failed || response.done) throw new SandboxError('OUTCOME_UNKNOWN')
    const data: unknown = JSON.parse(response.value)
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new SandboxError('OUTCOME_UNKNOWN')
    if ('error' in data) {
      throw new SandboxError(typeof data.error === 'string' && /^[A-Z_]{1,48}$/.test(data.error) ? data.error : 'OUTCOME_UNKNOWN')
    }
    return data as R
  }
  function send<R>(message: object): Promise<R> {
    signal.throwIfAborted()
    child.stdin.write(JSON.stringify(message) + '\n')
    return receive<R>()
  }
  try {
    const admitted = await send<{ claim: NonNullable<typeof claim> }>({
      image: 'gis-oci-cpu', memoryBytes: 2 ** 31, ...spec, mode, engine, python, artifactsOnly,
    })
    claim = admitted.claim
    const { folder, inputs, groups } = await receive<{ folder: string; groups: Record<string, string>; inputs: Sandbox['inputs'] }>()
    const input = join(folder, 'input')
    const output = join(folder, 'output')
    const generated = Object.create(null) as Record<string, string>
    const expected = Object.create(null) as Record<string, string>
    let inputBytes = Object.values(inputs).reduce((sum, file) => sum + file.bytes, 0)
    let outputBytes = 0
    let started = artifactsOnly
    async function add(dir: string, name: string, content: string | Buffer, hashes: Record<string, string>) {
      const components = name.split('/')
      const filename = components.at(-1)
      if (!filename || !components.every(part => /^[\w-][\w.-]*$/.test(part))) throw new SandboxError('PATH_DENIED')
      let target = dir
      if (components.length > 1) {
        const group = components[0]
        if (!artifactsOnly || components.length !== 2 || !group || !Object.hasOwn(groups, group) || !groups[group]) throw new SandboxError('PATH_DENIED')
        target = groups[group]
      }
      if (started === (dir === input)) throw new SandboxError('INVALID_PHASE')
      const size = Buffer.byteLength(content)
      if (dir === input) inputBytes += size
      else outputBytes += size
      if (inputBytes > spec.inputBytes || outputBytes > spec.outputBytes) throw new SandboxError('BUDGET_EXCEEDED')
      const disk = await statfs(dir)
      if (disk.bavail * disk.bsize < size + (dir === input ? spec.outputBytes : 0)) throw new SandboxError('DISK_FULL')
      await writeFile(join(target, filename), content, { flag: 'wx', mode: dir === input && process.platform !== 'win32' ? 0o400 : 0o600, signal })
      hashes[name] = createHash('sha256').update(content).digest('hex')
    }
    const value = await inspect({
      input, output, inputs,
      prepare: (name, data) => add(input, name, data, generated),
      artifact: (name, data) => add(output, name, data, expected),
      async readback() {
        await send({ op: 'run', request: {}, args: [], generated, readback: true })
      },
      async sourceHashes() {
        return send<Record<string, string>>({ op: 'sourceHashes' })
      },
      async run(request, args = []) {
        started = true
        const result = await send<Reply>({ op: 'run', request, args, generated })
        outputBytes = Object.values(result.outputs).reduce((sum, file) => sum + file.bytes, 0)
        for (const [name, entry] of Object.entries(result.outputs)) expected[name] = entry.sha256
        return result
      },
    })
    if (spec.destination) await send({ op: 'validate', expected, files: spec.destination.files })
    signal.throwIfAborted()
    signal.removeEventListener('abort', stop)
    const final = await send<{ done: unknown }>({ op: spec.destination ? 'commit' : 'close' })
    if (final.done !== true) throw new SandboxError('OUTCOME_UNKNOWN')
    return value
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
    if (await closed !== 0) {
      if (claim) {
        const recovery = spawn(host, ['-I', '-B', helper, '--recover'], { env, windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] })
        const recovered = new Promise<boolean>((resolve) => {
          recovery.on('error', () => { resolve(false) })
          recovery.stdin.on('error', () => { resolve(false) })
          recovery.once('close', (code) => { resolve(code === 0) })
        })
        recovery.stdin.end(JSON.stringify({ ...claim, mode, engine }))
        if (!await recovered) throw new SandboxError('CLEANUP_FAILED')
      }
      throw new SandboxError('OUTCOME_UNKNOWN')
    }
    const remaining = await lines.next()
    if (!remaining.done) {
      const message: unknown = JSON.parse(remaining.value)
      if (message && typeof message === 'object' && 'error' in message && message.error === 'CLEANUP_FAILED') {
        throw new SandboxError('CLEANUP_FAILED')
      }
    }
  }
}

/**
 * Publish verified adapter-generated artifacts with the same exclusive commit as worker output.
 * @param root - Authorized parent.
 * @param path - Relative destination.
 * @param products - Complete directory contents with at most one subdirectory level, or a single file.
 * @param signal - Deadline and cancellation.
 * @param verify - Recheck access and input identities immediately before validation.
 * @param parent - Parent identity observed during authorization.
 * @returns Resolves after exclusive publication and cleanup.
 */
export async function publishArtifacts(root: string, path: string, products: Record<string, Buffer | string> | Buffer,
  signal: AbortSignal, verify: () => void | Promise<void>, parent?: { dev: bigint; ino: bigint }): Promise<void> {
  const files = Buffer.isBuffer(products) ? { result: products } : products
  await transaction({
    root, worker: helper, inputs: [], inputBytes: 1, stdoutBytes: 1,
    outputBytes: Object.values(files).reduce((sum, value) => sum + Buffer.byteLength(value), 0),
    destination: { path, directory: !Buffer.isBuffer(products), files: Object.keys(files) },
  }, signal, async (job) => {
    for (const [name, value] of Object.entries(files)) await job.artifact(name, value)
    if (parent) {
      const info = await lstat(root, { bigint: true })
      if (info.dev !== parent.dev || info.ino !== parent.ino) throw new SandboxError('PATH_CHANGED')
    }
    await verify()
  }, true)
}

export { runStaged, withWorkspace } from './adapters.ts'

/**
 * Run the local fixed-image supervisor. Closing the control pipe without cancellation quarantines the GPU.
 * @param request - Operator-selected image, limits and private experiment directory.
 * @param signal - Cancellation requests immediate container termination.
 * @param observe - Synchronous lease, telemetry and settlement handler. Failure prevents publication.
 * @returns Resolves after the supervisor confirms publication and releases the lease.
 */
export async function superviseGpu(request: object, signal: AbortSignal, observe: (event: unknown) => void): Promise<void> {
  signal.throwIfAborted()
  const child = spawn('/usr/bin/python3', ['-IBu', join(import.meta.dirname, '../host/gpu.py')], {
    env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME }, stdio: ['pipe', 'pipe', 'ignore'],
  })
  const exit = new Promise<number | null>(resolve => child.once('close', resolve))
  let failure: SandboxError | undefined
  const lost = () => { failure ??= new SandboxError('OUTCOME_UNKNOWN') }
  child.on('error', lost)
  child.stdin.on('error', lost)
  const lines = createInterface({ input: child.stdout })
  const cancel = () => { child.stdin.end(signal.reason === 'MONITOR_LOST' ? 'lost\n' : 'cancel\n') }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    child.stdin.write(JSON.stringify(request) + '\n')
    for await (const line of lines) {
      const event: unknown = JSON.parse(line)
      if (event && typeof event === 'object' && 'error' in event) {
        failure = new SandboxError(typeof event.error === 'string' && /^[A-Z_]+$/.test(event.error)
          ? event.error : 'OUTCOME_UNKNOWN')
      } else {
        observe(event)
        if (!child.stdin.writableEnded && event && typeof event === 'object' && 'event' in event &&
          (event.event === 'lease' || event.event === 'settled')) child.stdin.write('ack\n')
      }
    }
    const code = await exit
    if (failure) throw failure
    if (code !== 0) throw new SandboxError('OUTCOME_UNKNOWN')
  } finally {
    signal.removeEventListener('abort', cancel)
    child.stdin.end()
    await exit
  }
}
