/** Shared checks at the CLI, storage and HTTP entry points. */
import { createHash } from 'node:crypto'
import { accessSync, chmodSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute } from 'node:path'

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

/** Reject symlinks and insecure ownership at each launcher-owned directory.
 * @param path - Private directory under the trusted local root.
 */
export function privateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const info = lstatSync(path)
  if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid())) throw new Refusal('UNSAFE_DIRECTORY')
  if (process.platform !== 'win32') chmodSync(path, 0o700)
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
 * Resolve the host verifier without searching PATH. An override requires a separate SHA-256 pin.
 * With no override, trust only the system Python under root-owned, protected Unix directories.
 * @param path - Absolute interpreter supplied by the host.
 * @param digest - Deployment pin, supplied by the desktop build or the offline installer operator.
 * @returns Canonical executable path. Throws CHECK_LAUNCHER_PYTHON before execution on failure.
 */
export function trustedPython(path = process.env.GIS_LAUNCHER_PYTHON, digest = process.env.GIS_LAUNCHER_PYTHON_SHA256): string {
  const denied = new Refusal('CHECK_LAUNCHER_PYTHON')
  try {
    const system = path === undefined
    if (system && process.platform === 'win32') throw denied
    const file = system ? realpathSync('/usr/bin/python3') : path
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
    } else if (digest === undefined) throw denied
    if (digest !== undefined && createHash('sha256').update(readFileSync(file)).digest('hex') !== digest) throw denied
    return file
  } catch {
    throw denied
  }
}
