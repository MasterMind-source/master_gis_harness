/** Shared checks at the CLI, storage and HTTP entry points. */
import { createHash } from 'node:crypto'
import { accessSync, chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  realpathSync, writeFileSync, type Stats } from 'node:fs'
import { Socket } from 'node:net'
import { basename, dirname, isAbsolute, win32 } from 'node:path'
import { assertPrivatePermissions, pinPrivatePath, windowsPrivateStorage, WindowsPrivatePermissionError,
  type WindowsPrivateRequest } from '@deepseek-ai/dsh-gis-sandbox-runner/hardware'

/** Stable public codes. Native causes and caller data stay off the wire. */
export class Refusal extends Error {
  /** Stable reason exposed to the local caller. */
  readonly code: string
  /** HTTP status returned by the loopback proxy. */
  readonly status: number
  constructor(code: string, status = 400) {
    super(code)
    this.code = code
    this.status = status
  }
}

/** Check whether a standard stream can carry private launcher IPC.
 * @param fd - Standard input or output descriptor.
 * @returns Whether the descriptor supports pipe IPC on this platform.
 */
export function isPipe(fd: 0 | 1): boolean {
  const info = fstatSync(fd)
  return info.isFIFO() || info.isSocket()
    // libuv reports the FIFO mode for Windows pipes.
    || (process.platform === 'win32' && (info.mode & 0o170000) === 0o010000
      && (fd === 0 ? process.stdin : process.stdout) instanceof Socket)
}

/** Reject malformed JSON records.
 * @param value - Parsed input.
 * @returns Object with untrusted fields.
 */
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Refusal('INVALID_OBJECT')
  return value as Record<string, unknown>
}

/** Check integral units before doing arithmetic in JS or SQLite.
 * @param value - Untrusted counter.
 * @param minimum - Inclusive minimum.
 * @returns Safe integer.
 */
export function units(value: unknown, minimum = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) throw new Refusal('INVALID_UNITS')
  return value
}

/** A token SID comes only from a completed handle operation. A UID is never optional on Unix. */
export type Principal = { sid: string } | { uid: number }

/** Run a private operation without accepting an interpreter from a policy or IPC request.
 * @param request - Operation performed on the helper's verified handles.
 * @returns Token SID and operation result.
 */
export function windowsStorage(request: WindowsPrivateRequest): ReturnType<typeof windowsPrivateStorage> {
  return checkedStorage(() => windowsPrivateStorage(trustedPython(), request))
}

function checkedStorage<T>(operation: () => T): T {
  try { return operation() }
  catch (error) {
    if (error instanceof WindowsPrivatePermissionError) throw new Refusal(error.code, 503)
    throw error
  }
}

function owner(stat: Stats, code: string) {
  if (!process.getuid) throw new Refusal(code)
  const uid = process.getuid()
  if (stat.uid !== uid) throw new Refusal(code)
  return { uid }
}

function checkPosix(stat: Stats, kind: 'directory' | 'file', code: string) {
  const principal = owner(stat, code)
  assertPrivatePermissions({ stat, kind, mode: kind === 'directory' ? 0o700 : 0o600, mask: 0o7777,
    owner: principal.uid, invalid: () => new Refusal(code) })
  if (kind === 'file' && stat.nlink !== 1) throw new Refusal(code)
  return principal
}

/** Inspect an existing private entry. The result identifies the owner only at inspection time.
 * @param path - Existing entry.
 * @param kind - Required entry type.
 * @param code - Caller refusal for insecure Unix metadata.
 * @returns Current owner established by the OS.
 */
export function privatePrincipal(path: string, kind: 'directory' | 'file', code: string): Principal {
  if (process.platform === 'win32') return { sid: windowsStorage({ op: 'verify', path, kind }).sid }
  return checkPosix(lstatSync(path), kind, code)
}

/** Provision a private directory. Only the Unix owner can tighten an existing directory.
 * @param path - Private directory under the trusted local root.
 * @param exclusive - Refuse an existing directory, including concurrent creation.
 */
export function privateDir(path: string, exclusive = false): void {
  if (process.platform === 'win32') {
    if (!exclusive && !lstatSync(dirname(path), { throwIfNoEntry: false })) {
      if (dirname(path) === path) throw new Refusal('UNSAFE_DIRECTORY')
      privateDir(dirname(path))
    }
    windowsStorage(exclusive ? { op: 'mkdir', path } : { op: 'ensure', path, kind: 'directory' })
    return
  }
  mkdirSync(path, { recursive: !exclusive, mode: 0o700 })
  const info = lstatSync(path)
  owner(info, 'UNSAFE_DIRECTORY')
  if (!info.isDirectory()) throw new Refusal('UNSAFE_DIRECTORY')
  if ((info.mode & 0o7777) !== 0o700) chmodSync(path, 0o700)
}

/** Read bounded UTF-8 data from the same handle that passed ownership checks.
 * @param path - Private file.
 * @param code - Refusal for an invalid Unix file.
 * @param maxBytes - Maximum accepted file size.
 * @returns File contents.
 */
export function readPrivate(path: string, code: string, maxBytes = 16 * 2 ** 20): string {
  if (process.platform === 'win32') return windowsStorage({ op: 'read', path, maxBytes }).data.toString('utf8')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = fstatSync(fd)
    checkPosix(info, 'file', code)
    if (info.size > maxBytes) throw new Refusal(code)
    return readFileSync(fd, 'utf8')
  } finally { closeSync(fd) }
}

/** Publish a new private file exclusively under an owned directory.
 * @param path - Absent destination.
 * @param data - Complete payload.
 */
export function createPrivateFile(path: string, data: string | Buffer): void {
  if (process.platform === 'win32') windowsStorage({ op: 'write', path, data: Buffer.from(data) })
  else writeFileSync(path, data, { flag: 'wx', mode: 0o600, flush: true })
}

/** Ambient API keys, preload hooks and proxy settings must never pass to children.
 * @returns Minimal environment for host programs.
 */
export function hostEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const name of ['PATH', 'HOME', 'LANG', 'USERPROFILE', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'LOCALAPPDATA',
    'APPDATA', 'PATHEXT', 'ProgramFiles', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']) {
    if (process.env[name]) env[name] = process.env[name]
  }
  return env
}

/**
 * Resolve the host verifier without searching PATH. Explicit arguments cannot replace a configured host pin.
 * With no override, trust only the system Python under root-owned, protected Unix directories.
 * @param path - Absolute interpreter supplied by the host.
 * @param digest - Deployment pin, supplied by the desktop build or the offline installer operator.
 * @returns Canonical executable path. Throws CHECK_LAUNCHER_PYTHON before execution on failure.
 */
export function trustedPython(path = process.env.GIS_LAUNCHER_PYTHON, digest = process.env.GIS_LAUNCHER_PYTHON_SHA256): string {
  const denied = new Refusal('CHECK_LAUNCHER_PYTHON')
  try {
    const configured = process.env.GIS_LAUNCHER_PYTHON
    const pin = process.env.GIS_LAUNCHER_PYTHON_SHA256
    if ((configured !== undefined && path !== configured) || (pin !== undefined && digest !== pin)) throw denied
    const system = path === undefined
    if (system && process.platform === 'win32') throw denied
    const file = system ? realpathSync('/usr/bin/python3') : path
    if (process.platform === 'win32' && (!/^[a-z]:\\[^:\0]+\.exe$/iu.test(file) || win32.normalize(file) !== file)) throw denied
    if (!isAbsolute(file) || realpathSync(file) !== file) throw denied
    const info = lstatSync(file)
    if (!info.isFile() || (process.platform !== 'win32' && (info.mode & 0o6022) !== 0)) throw denied
    accessSync(file, constants.X_OK)
    if (system) {
      if (dirname(file) !== '/usr/bin' || !/^python3(?:[.]\d+)?$/u.test(basename(file))) throw denied
      for (const entry of [file, '/usr/bin', '/usr', '/']) {
        const stat = lstatSync(entry)
        if (stat.uid !== 0 || (stat.mode & 0o022) !== 0) throw denied
      }
    } else if (digest === undefined || !/^[0-9a-f]{64}$/u.test(digest)) throw denied
    if (digest !== undefined && createHash('sha256').update(readFileSync(file)).digest('hex') !== digest) throw denied
    return file
  } catch {
    throw denied
  }
}

/** Keep the launcher-authenticated interpreter and storage refusals local to the host.
 * @param request - Path, verified SID and consumer.
 * @returns Pin to check during use and release after closing the consumer.
 */
export function pinWindowsPath(request: Parameters<typeof pinPrivatePath>[1]): ReturnType<typeof pinPrivatePath> {
  const pin = checkedStorage(() => pinPrivatePath(trustedPython(), request))
  return {
    check(mode) { checkedStorage(() => { pin.check(mode) }) },
    release() { checkedStorage(() => { pin.release() }) },
  }
}
