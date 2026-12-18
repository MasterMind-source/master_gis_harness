/** Shared checks at the CLI, storage and HTTP entry points. */
import { chmodSync, lstatSync, mkdirSync } from 'node:fs'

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
