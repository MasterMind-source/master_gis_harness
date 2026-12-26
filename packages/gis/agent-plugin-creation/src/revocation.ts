/** Single-writer provisioning and signed appends for the Host revocation log. */
import { randomBytes, type KeyObject } from 'node:crypto'
import { closeSync, constants, fsyncSync, mkdirSync, openSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { revocationFormat, RevocationReader, type Revocation, type RevocationCheckpoint } from '@deepseek-ai/dsh-gis-sandbox-runner'
import { canonical, fingerprint, receipt, ReleaseError, seal, sha } from './integrity.ts'
import { makeWindowsDirectory, windowsEntry } from './snapshot-fs.ts'

export {
  checkSnapshotAccess, releaseId, RevocationReader, trustDomain, type Revocation, type RevocationCheckpoint, type RevocationIdentity,
  type SnapshotAccess, type SnapshotIdentity, type TrustDomain,
} from '@deepseek-ai/dsh-gis-sandbox-runner'

const { hostFloor, checkHostDirectory, checkPath, checkFile, maximum, targetSchema, header, message, parsePin } = revocationFormat
const create = constants.O_CREAT | constants.O_EXCL

function write(path: string, text: string, flags = create) {
  try {
    checkPath(path)
    if (process.platform === 'win32') {
      const data = Buffer.from(text)
      if (flags === create) windowsEntry({ op: 'write', path, data, replace: false })
      else windowsEntry({ op: 'append', path, data, maxBytes: maximum })
      return
    }
    const fd = openSync(path, constants.O_WRONLY | flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600)
    try {
      checkFile(fd)
      writeFileSync(fd, text)
      fsyncSync(fd)
    } finally { closeSync(fd) }
  } catch (error) {
    if (error instanceof ReleaseError) throw error
    throw new ReleaseError('REVOCATION_IO', error)
  }
}

function persist(path: string, pin: RevocationCheckpoint, initial: boolean) {
  const file = path + '.checkpoint'
  const next = initial ? file : file + '.next'
  write(next, canonical(pin))
  // Each completed generation occupies exactly one 65-byte slot in trusted append-only storage.
  const journal = hostFloor(path)
  try {
    const windows = process.platform === 'win32'
    if (initial) {
      if (windows) makeWindowsDirectory(dirname(journal))
      else mkdirSync(dirname(journal), { recursive: true, mode: 0o700 })
    }
    checkHostDirectory(journal)
    const slot = sha(canonical(pin)) + '\n'
    write(journal, slot, initial ? create : constants.O_APPEND)
    if (initial && !windows) {
      const host = openSync(dirname(journal), constants.O_RDONLY | constants.O_DIRECTORY)
      try { fsyncSync(host) } finally { closeSync(host) }
    }
    write(path + '.floor', slot, initial ? create : constants.O_APPEND)
    if (windows) {
      if (!initial) windowsEntry({ op: 'move', path: next, target: basename(file), directory: false, replace: true })
      return
    }
    if (!initial) renameSync(next, file)
    const fd = openSync(dirname(file), constants.O_RDONLY | constants.O_DIRECTORY)
    try { fsyncSync(fd) } finally { closeSync(fd) }
  } catch (error) {
    if (error instanceof ReleaseError) throw error
    throw new ReleaseError('REVOCATION_IO', error)
  }
}

/** Authorized log writer. Appends advance this shared instance after durable publication.
 * Use the inherited refreshCheckpoint() to adopt a verified append from another writer.
 */
export class RevocationStore extends RevocationReader {
  /** Provision once. A partial write requires operator reconciliation.
   * @param path - New operator-owned log.
   * @param key - Pinned revocation public key.
   * @returns Initial trusted checkpoint.
   */
  static initialize(path: string, key: KeyObject): RevocationCheckpoint {
    const authority = fingerprint(key, 'public')
    const logId = randomBytes(32).toString('hex')
    const bytes = header(authority, logId)
    const pin = parsePin({ schema: 'gis.plugin.checkpoint.v2', authority, logId, sequence: 0, logSha256: sha(bytes) })
    write(path, bytes)
    persist(path, pin, true)
    return pin
  }

  /** Append, durably advance the checkpoint and reopen. Stop after I/O failure until reconciled.
   * @param target - Domain, snapshot, digest, public key fingerprint or release identifier.
   * @param authority - Operator's private revocation key.
   * @returns New checkpoint and signed-record receipt.
   */
  revoke(target: Revocation, authority: KeyObject): {
    checkpoint: RevocationCheckpoint
    receipt: ReturnType<typeof receipt<{ target: Revocation; checkpoint: RevocationCheckpoint }>>
  } {
    const parsed = targetSchema.safeParse(target)
    if (!parsed.success || fingerprint(authority, 'private') !== this.checkpoint.authority)
      throw new ReleaseError('REVOCATION_INVALID')
    const { previous, bytes } = this.readForAppend()
    const sequence = this.checkpoint.sequence + 1
    const payload = message(previous, sequence, parsed.data)
    const record = canonical({ ...payload, signature: seal(payload, authority) }) + '\n'
    if (bytes.length + Buffer.byteLength(record) > maximum) throw new ReleaseError('REVOCATION_INVALID')
    const checkpoint = parsePin({ ...this.checkpoint, sequence, logSha256: sha(Buffer.concat([bytes, Buffer.from(record)])) })
    write(this.path, record, constants.O_APPEND)
    persist(this.path, checkpoint, false)
    this.advance(checkpoint)
    return { checkpoint, receipt: receipt('revoke', { target: parsed.data, checkpoint }) }
  }
}
