/** Single-writer signed revocation log with a separately pinned checkpoint. */
import type { KeyObject } from 'node:crypto'
import { closeSync, constants, fstatSync, fsyncSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { authentic, canonical, fingerprint, receipt, ReleaseError, seal, sha } from './integrity.ts'

/** A ban applies to every matching release, including releases signed later. */
export type Revocation = { by: 'pluginDigest' | 'keyFingerprint' | 'releaseId'; value: string }

/** @param value - Operator-assigned release identifier.
 * @returns Whether the identifier is a canonical portable token.
 */
export function releaseId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,95}$/u.test(value) && !value.includes('..')
}

function valid(target: { by?: unknown; value?: unknown } | null | undefined) {
  return target && typeof target.value === 'string' && Object.keys(target).length === 2
    && (target.by === 'releaseId' ? releaseId(target.value)
      : (target.by === 'pluginDigest' || target.by === 'keyFingerprint') && /^[a-f0-9]{64}$/u.test(target.value))
}

const maximum = 1024 * 1024

function access<T>(path: string, flags: number, use: (fd: number) => T): T {
  try {
    if (!isAbsolute(path) || resolve(path) !== path || realpathSync(dirname(path)) !== dirname(path))
      throw new ReleaseError('REVOCATION_INVALID')
    const fd = openSync(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
    try {
      const info = fstatSync(fd)
      if (!info.isFile() || info.nlink !== 1 || info.size > maximum || (info.mode & 0o077) !== 0)
        throw new ReleaseError('REVOCATION_INVALID')
      return use(fd)
    } finally { closeSync(fd) }
  } catch (error) {
    if (error instanceof ReleaseError) throw error
    throw new ReleaseError('REVOCATION_IO', error)
  }
}

function line(previous: string, target: Revocation, key: KeyObject) {
  const payload = { schema: 'gis.plugin.revocation.v1', previous, target }
  return canonical({ ...payload, signature: seal(payload, key) }) + '\n'
}

/** Pin the returned checkpoint outside the log after initialization and every successful append. */
export class RevocationStore {
  readonly #path: string
  readonly #key: KeyObject
  #checkpoint: string

  /** @param path - Absolute log in an operator-owned private directory.
   * @param key - Independently pinned revocation public key.
   * @param checkpoint - Last durable checkpoint from trusted storage.
   */
  constructor(path: string, key: KeyObject, checkpoint: string) {
    this.#path = path
    this.#key = key
    this.#checkpoint = checkpoint
    this.#read()
  }

  /** Provision once. Missing logs during verification are always fatal.
   * @param path - New operator-owned log.
   * @param key - Pinned revocation public key.
   * @returns Initial trusted checkpoint.
   */
  static initialize(path: string, key: KeyObject): string {
    const header = canonical({ schema: 'gis.plugin.revocations.v1', authority: fingerprint(key, 'public') }) + '\n'
    return access(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, (fd) => {
      writeFileSync(fd, header)
      fsyncSync(fd)
      return sha(header)
    })
  }

  #read() {
    const authority = fingerprint(this.#key, 'public')
    const bytes = access(this.#path, constants.O_RDONLY, fd => readFileSync(fd))
    if (sha(bytes) !== this.#checkpoint) throw new ReleaseError('REVOCATION_INVALID')
    const [header, ...lines] = bytes.toString('utf8').split('\n')
    if (header !== canonical({ schema: 'gis.plugin.revocations.v1', authority }) || lines.pop() !== '')
      throw new ReleaseError('REVOCATION_INVALID')
    let previous = sha(header + '\n')
    const targets: Revocation[] = []
    for (const row of lines) {
      try {
        const { target, signature } = JSON.parse(row) as { target: Revocation; signature: unknown }
        const payload = { schema: 'gis.plugin.revocation.v1', previous, target }
        if (!valid(target) || row !== canonical({ ...payload, signature }) || !authentic(payload, signature, this.#key))
          throw new ReleaseError('REVOCATION_INVALID')
        targets.push(target)
        previous = sha(row + '\n')
      } catch (error) {
        throw new ReleaseError('REVOCATION_INVALID', error)
      }
    }
    return { previous, targets, bytes }
  }

  /** Append and independently reopen the signed record. Reconcile any I/O failure before further use.
   * @param target - Exact digest, public key fingerprint or release identifier.
   * @param authority - Operator's private revocation key.
   * @returns New checkpoint and signed-record receipt.
   */
  revoke(target: Revocation, authority: KeyObject): {
    checkpoint: string
    receipt: ReturnType<typeof receipt<{ target: Revocation; checkpoint: string }>>
  } {
    if (!valid(target) || fingerprint(authority, 'private') !== fingerprint(this.#key, 'public'))
      throw new ReleaseError('REVOCATION_INVALID')
    const { previous, bytes } = this.#read()
    const record = line(previous, target, authority)
    if (bytes.length + Buffer.byteLength(record) > maximum) throw new ReleaseError('REVOCATION_INVALID')
    access(this.#path, constants.O_WRONLY | constants.O_APPEND, (fd) => {
      writeFileSync(fd, record)
      fsyncSync(fd)
    })
    this.#checkpoint = sha(Buffer.concat([bytes, Buffer.from(record)]))
    this.#read()
    return { checkpoint: this.#checkpoint, receipt: receipt('revoke', { target, checkpoint: this.#checkpoint }) }
  }

  /** Check revocation only. Use verifyPlugin for activation. Stale readers must refresh their trusted checkpoint.
   * @param release - Verified release identity.
   * @returns Checkpoint used for this decision.
   */
  assertNotRevoked(release: Record<Revocation['by'], string>): string {
    if (this.#read().targets.some(({ by, value }) => release[by] === value)) throw new ReleaseError('REVOKED')
    return this.#checkpoint
  }
}
