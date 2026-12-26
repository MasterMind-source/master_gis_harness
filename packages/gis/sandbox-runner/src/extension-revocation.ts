/** Read-only verification of signed revocations and Host-selected snapshot access. */
import type { KeyObject } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { z } from 'zod'
import {
  assertExtensionKeyDomain, authentic, canonical, fingerprint, ReleaseError, sha, trustDomain, type TrustDomain,
} from './extension-integrity.ts'
import { assertPrivatePermissions, WindowsPrivatePermissionError } from './private-permissions.ts'
import { windowsStorage } from './extension-files.ts'

/** Locate the revocation log beside the extension store.
 * @param root - Private extension store. Its trusted parent owns the log and checkpoint.
 * @returns Absolute JSONL path. Append .checkpoint for the canonical JSON pin.
 */
export function extensionRevocationPath(root: string): string {
  return resolve(root) + '.revocations.jsonl'
}

/** Check the identifier used to revoke an entire release.
 * @param value - Operator-assigned release identifier.
 * @returns Whether the identifier is a canonical portable token.
 */
export function releaseId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,95}$/u.test(value) && !value.includes('..')
}

const hash = z.string().regex(/^[a-f0-9]{64}$/u)
const targetSchema = z.discriminatedUnion('by', [
  z.strictObject({ by: z.literal('trustDomain'), value: trustDomain }),
  z.strictObject({ by: z.literal('snapshotId'), value: hash, trustDomain: trustDomain.optional() }),
  z.strictObject({ by: z.enum(['pluginDigest', 'keyFingerprint']), value: hash }),
  z.strictObject({ by: z.literal('releaseId'), value: z.string().refine(releaseId) }),
])
/** A domain ban covers all signers. Snapshot bans can also require a specific domain. */
export type Revocation = z.infer<typeof targetSchema>

/** Signed identity. Extension snapshots use the payload inventory digest as pluginDigest. */
export interface RevocationIdentity {
  readonly trustDomain: TrustDomain
  readonly snapshotId: string
  readonly pluginDigest: string
  readonly keyFingerprint: string
  readonly releaseId?: string
}

const checkpointSchema = z.strictObject({
  schema: z.literal('gis.plugin.checkpoint.v2'),
  authority: hash,
  logId: hash,
  sequence: z.number().int().nonnegative(),
  logSha256: hash,
}).readonly()

/** Exact JSON pin. The log digest includes the final LF. Sequence zero covers the header alone. */
export type RevocationCheckpoint = z.infer<typeof checkpointSchema>

const maximum = 1024 * 1024

function checkPath(path: string) {
  if (!isAbsolute(path) || resolve(path) !== path
    || (process.platform !== 'win32' && realpathSync(dirname(path)) !== dirname(path)))
    throw new ReleaseError('REVOCATION_INVALID')
}

function checkFile(fd: number) {
  assertPrivatePermissions()
  const info = fstatSync(fd)
  assertPrivatePermissions({ stat: info, kind: 'file', mode: 0, mask: 0o077,
    invalid: () => new ReleaseError('REVOCATION_INVALID') })
  if (info.nlink !== 1 || info.size > maximum) throw new ReleaseError('REVOCATION_INVALID')
}

function read(path: string) {
  try {
    if (process.platform === 'win32') return windowsStorage({ op: 'read', path, maxBytes: maximum }).data
    checkPath(path)
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      checkFile(fd)
      return readFileSync(fd)
    } finally { closeSync(fd) }
  } catch (error) {
    if (error instanceof ReleaseError || error instanceof WindowsPrivatePermissionError) throw error
    throw new ReleaseError('REVOCATION_IO', error)
  }
}

function parsePin(value: unknown): RevocationCheckpoint {
  const parsed = checkpointSchema.safeParse(value)
  if (!parsed.success) throw new ReleaseError('REVOCATION_INVALID', parsed.error)
  return parsed.data
}

function durablePin(path: string): RevocationCheckpoint {
  const bytes = read(path + '.checkpoint')
  try {
    const pin = parsePin(JSON.parse(bytes.toString('utf8')))
    if (!bytes.equals(Buffer.from(canonical(pin)))) throw new ReleaseError('REVOCATION_INVALID')
    return pin
  } catch (error) {
    throw new ReleaseError('REVOCATION_INVALID', error)
  }
}

function header(authority: string, logId: string) {
  return canonical({ schema: 'gis.plugin.revocations.v2', authority, logId }) + '\n'
}

function message(previous: string, sequence: number, target: Revocation) {
  return { schema: 'gis.plugin.revocation.v2', previous, sequence, target }
}

function hostFloor(path: string) {
  return join(dirname(path), '.gis-revocation-pins', sha(basename(path)))
}

function checkHostDirectory(journal: string) {
  if (process.platform === 'win32') {
    windowsStorage({ op: 'verify', path: dirname(journal), kind: 'directory' })
    return
  }
  try {
    const dir = lstatSync(dirname(journal))
    assertPrivatePermissions({ stat: dir, kind: 'directory', mode: 0, mask: 0o077, owner: 'current',
      invalid: () => new ReleaseError('REVOCATION_INVALID') })
  } catch (error) {
    if (error instanceof ReleaseError) throw error
    throw new ReleaseError('REVOCATION_IO', error)
  }
}

/** Encoding and file constraints shared with the authorized log writer. */
export const revocationFormat = Object.freeze({
  hostFloor, checkHostDirectory, checkPath, checkFile, maximum, targetSchema, header, message, parsePin,
})

/**
 * Each read checks a separate Host journal outside the snapshot store. Protect .gis-revocation-pins
 * independently of log backups. An external checkpoint can further constrain a reopened reader.
 */
export class RevocationReader {
  readonly #path: string
  readonly #key: KeyObject
  #checkpoint: RevocationCheckpoint

  /** @param path - Absolute log in an operator-owned private directory.
   * @param key - Independently pinned revocation public key.
   * @param checkpoint - Exact last durable checkpoint from trusted storage.
   * @param minCheckpoint - Independently retained chain prefix to verify on open.
   */
  constructor(path: string, key: KeyObject, checkpoint: RevocationCheckpoint, minCheckpoint?: RevocationCheckpoint) {
    this.#path = path
    this.#key = key
    this.#checkpoint = parsePin(checkpoint)
    this.#read(minCheckpoint === undefined ? undefined : parsePin(minCheckpoint))
  }

  /** Verify the durable checkpoint against the signed log and Host journal.
   * @param path - Absolute log with a separately protected Host journal.
   * @param key - Independently pinned revocation public key.
   * @param minCheckpoint - Independently retained chain prefix required on reopen.
   * @returns A reader pinned to the current durable checkpoint. Never initializes missing files.
   * @throws WindowsPrivatePermissionError when the private log cannot be verified on Windows.
   */
  static open<T extends RevocationReader>(
    this: new (path: string, key: KeyObject, pin: RevocationCheckpoint, minimum?: RevocationCheckpoint) => T,
    path: string, key: KeyObject, minCheckpoint?: RevocationCheckpoint): T {
    return new this(path, key, durablePin(path), minCheckpoint)
  }

  /** Reopen the log without changing this reader's checkpoint.
   * @returns A fresh reader requiring the same authority and the previously verified chain prefix. */
  refresh(): RevocationReader {
    return RevocationReader.open(this.#path, this.#key, this.#checkpoint)
  }

  /** Explicitly refresh the checkpoint shared by callers of this instance.
   * @returns The new checkpoint after verifying continuity, signatures and the Host journal.
   * @throws A revocation verification or I/O error leaves the existing pin in place.
   */
  refreshCheckpoint(): RevocationCheckpoint {
    this.#checkpoint = this.refresh().checkpoint
    return this.#checkpoint
  }

  /** Identify the log bound to this reader.
   * @returns The absolute log path for matching the Host's configured store. */
  get path(): string { return this.#path }

  /** Expose the last verified checkpoint without rereading the log.
   * @returns The immutable pin for external storage or independent verification. */
  get checkpoint(): RevocationCheckpoint { return this.#checkpoint }

  /** @param checkpoint - Newly persisted pin to verify after an authorized append. */
  protected advance(checkpoint: RevocationCheckpoint) {
    this.#checkpoint = parsePin(checkpoint)
    this.#read()
  }

  /** @returns Authenticated bytes and chain head for the next signed record. */
  protected readForAppend() {
    const { previous, bytes } = this.#read()
    return { previous, bytes }
  }

  #read(minimum?: RevocationCheckpoint) {
    const pin = this.#checkpoint
    const bytes = read(this.#path)
    if (pin.authority !== fingerprint(this.#key, 'public') || sha(bytes) !== pin.logSha256
      || canonical(durablePin(this.#path)) !== canonical(pin)) throw new ReleaseError('REVOCATION_INVALID')
    const [first, ...lines] = bytes.toString('utf8').split('\n')
    if (first === undefined || first + '\n' !== header(pin.authority, pin.logId) || lines.pop() !== '' || lines.length !== pin.sequence)
      throw new ReleaseError('REVOCATION_INVALID')
    if (minimum && (minimum.authority !== pin.authority || minimum.logId !== pin.logId
      || minimum.sequence > pin.sequence
      || sha([first, ...lines.slice(0, minimum.sequence), ''].join('\n')) !== minimum.logSha256))
      throw new ReleaseError('REVOCATION_INVALID')
    let previous = sha(first + '\n')
    const targets: Revocation[] = []
    for (const row of lines) {
      try {
        const parsed = JSON.parse(row) as { target: unknown; signature: unknown }
        const target = targetSchema.parse(parsed.target)
        const payload = message(previous, targets.length + 1, target)
        if (row !== canonical({ ...payload, signature: parsed.signature }) || !authentic(payload, parsed.signature, this.#key))
          throw new ReleaseError('REVOCATION_INVALID')
        targets.push(target)
        previous = sha(row + '\n')
      } catch (error) {
        throw new ReleaseError('REVOCATION_INVALID', error)
      }
    }
    const journal = hostFloor(this.#path)
    checkHostDirectory(journal)
    const floor = read(this.#path + '.floor')
    const slot = Buffer.from(sha(canonical(pin)) + '\n')
    if (floor.length !== (pin.sequence + 1) * slot.length || !floor.subarray(-slot.length).equals(slot)
      || !read(journal).equals(floor))
      throw new ReleaseError('REVOCATION_INVALID')
    return { previous, targets, bytes }
  }

  /** Revalidate the pinned log before matching the identity against revocation records.
   * @param identity - Verified identity of a release or extension.
   * @returns Whether a ban applies. Invalid logs reject even historical inspection.
   */
  isRevoked(identity: RevocationIdentity): boolean {
    if (!trustDomain.safeParse(identity.trustDomain).success || !hash.safeParse(identity.snapshotId).success
      || !hash.safeParse(identity.pluginDigest).success || !hash.safeParse(identity.keyFingerprint).success)
      throw new ReleaseError('REVOCATION_INVALID')
    return this.#read().targets.some(target => identity[target.by] === target.value
      && (target.by !== 'snapshotId' || target.trustDomain === undefined || target.trustDomain === identity.trustDomain))
  }

  /** Reject a revoked identity or a log that no longer matches the checkpoint.
   * @param identity - Verified release or snapshot identity.
   * @returns Checkpoint used for this decision. Stale readers must refresh their trusted pin.
   */
  assertNotRevoked(identity: RevocationIdentity): RevocationCheckpoint {
    if (this.isRevoked(identity)) throw new ReleaseError('REVOKED')
    return this.#checkpoint
  }
}

/** Execution uses the enabled Host selection. Resume uses the independently approved manifest hash. */
export type SnapshotAccess =
  | { readonly mode: 'execution'; readonly activeSnapshotId: string | undefined }
  | { readonly mode: 'approval-resume'; readonly expectedManifestSha256: string }
  | { readonly mode: 'historical-audit' }

/** Identify requests to resume a previously approved snapshot.
 * @param mode - Requested Host operation.
 * @returns Whether a manifest pin can authorize this operation.
 */
export function isApprovalResume(mode: unknown): boolean {
  return mode === 'approval-resume'
}

/** Recognize approval resumption and historical audit requests.
 * @param mode - Requested Host operation.
 * @returns Whether the operation is allowed by metadata-only readers.
 */
export function isInspectionMode(mode: unknown): boolean {
  return isApprovalResume(mode) || mode === 'historical-audit'
}

/** Authenticated fields for an immediate execution, resume or inspection decision. */
export interface SnapshotIdentity extends RevocationIdentity {
  readonly manifestSha256: string
}

type SnapshotEvidence = Readonly<Omit<SnapshotIdentity, 'releaseId'> & {
  mode: SnapshotAccess['mode']
  executable: boolean
  revoked: boolean
  checkpoint: RevocationCheckpoint
}>

/** Enforce live selection for execution and the approved manifest digest for resumption.
 * @param identity - Authenticated fields and digest of the exact signed manifest bytes.
 * @param access - Host-supplied selection or approval evidence, never taken from the candidate.
 * @param store - Live pinned log.
 * @returns Frozen evidence without paths or payload. Only execution can authorize immediate use.
 */
export function checkSnapshotAccess(identity: SnapshotIdentity, access: SnapshotAccess,
  store: RevocationReader): SnapshotEvidence {
  if (!hash.safeParse(identity.manifestSha256).success) throw new ReleaseError('INVALID_MANIFEST')
  assertExtensionKeyDomain(identity.keyFingerprint, identity.trustDomain)
  const revoked = store.isRevoked(identity)
  const mode = access.mode
  if (mode !== 'historical-audit') {
    if (revoked) throw new ReleaseError('REVOKED')
    if (mode === 'execution') {
      if (access.activeSnapshotId !== identity.snapshotId) throw new ReleaseError('ACTIVE_NOT_FOUND')
    } else if (!isApprovalResume(mode) || access.expectedManifestSha256 !== identity.manifestSha256) {
      throw new ReleaseError('APPROVAL_REQUIRED')
    }
  }
  const { trustDomain, snapshotId, keyFingerprint, pluginDigest, manifestSha256 } = identity
  return Object.freeze({ mode, executable: mode === 'execution', revoked, checkpoint: store.checkpoint,
    trustDomain, snapshotId, keyFingerprint, pluginDigest, manifestSha256 })
}
