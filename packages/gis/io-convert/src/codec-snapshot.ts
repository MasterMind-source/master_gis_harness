/** Read and authenticate codec selections and immutable v1 snapshots. */
import { createHash, createPublicKey, type KeyObject } from 'node:crypto'
import {
  checkSnapshotAccess, extensionRevocationPath, extensionVerificationKey, isInspectionMode, parseExtensionManifest,
  ReleaseError, RevocationReader, trustDomain, verifyExtensionManifestSignature,
  type ExtensionManifest, type SnapshotAccess, type SnapshotIdentity, type TrustDomain,
} from '@deepseek-ai/dsh-gis-sandbox-runner'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { FormatDecodeError } from './format-decode-error.ts'

/** Lowercase SHA-256 used for manifest digests and snapshot IDs. */
export const digestText = z.string().regex(/^[a-f0-9]{64}$/u)
/** Canonical active-map key and signed extension identifier. */
export const extensionId = z.string().regex(/^[a-z][a-z0-9_-]{0,95}$/u)

/** @param path - Relative payload or workspace path.
 * @returns Whether all segments are portable and omit reserved credential names.
 */
export function portablePath(path: string): boolean {
  return path.split('/').every(segment => segment && segment !== '.' && segment !== '..'
    && Buffer.byteLength(segment) <= 255 && segment.isWellFormed() && !/[\\:\p{Cc}]/u.test(segment) && !/[. ]$/u.test(segment)
    && !/^(?:\.env(?:[._-].*)?|\.envrc|identity|\.ssh|\.gnupg)$/iu.test(segment)
    && !/^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|(?:private|signing)[_-]?keys?)$/iu.test(segment)
    && !/\.(?:env|key|pem|der|p12|pfx|ppk|pkcs8|pkcs12|jks|keystore)$/iu.test(segment))
}

/** Flat, portable sandbox input and output name. */
export const leafName = z.string().regex(/^[\w-][\w.-]{0,127}$/u).refine(portablePath)
const active = z.strictObject({
  format: z.literal('gis.extension.active.v1'),
  extensions: z.record(extensionId, z.strictObject({
    snapshot_id: digestText, enabled: z.boolean(), previous_snapshot_ids: z.array(digestText),
  })),
})

type Paths = { storeRoot: string; publicKeyPath: string; revocationPublicKeyPath: string; revocationPath: string }
type Inspection = Exclude<SnapshotAccess, { mode: 'execution' }>
type Verified = { manifest: ExtensionManifest; identity: SnapshotIdentity; snapshotDirectory: string }

const metadataBytes = 16 * 2 ** 20
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK

/** @param bytes - Exact UTF-8 text or raw bytes.
 * @returns Lowercase SHA-256 digest.
 */
export function sha256(bytes: string | Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
      : item)
}

function parseCanonical<T>(bytes: Buffer, schema: z.ZodType<T>): T {
  const value = schema.parse(JSON.parse(bytes.toString('utf8')))
  if (!bytes.equals(Buffer.from(canonical(value)))) throw new FormatDecodeError('EXTENSION_SNAPSHOT_INVALID')
  return value
}

/** @param bytes - JSON text or a byte-preserving Latin-1 view.
 * @returns Whether it contains a recognized private key marker.
 */
export function containsPrivateKey(bytes: string): boolean {
  return /-----BEGIN (?:[A-Z0-9]+ ){0,4}PRIVATE KEY-----|PuTTY-User-Key-File-|openssh-key-v1\x00/u.test(bytes)
    || /\x30\x05\x06\x03\x2b\x65\x70\x04\x22\x04\x20/u.test(bytes)
}

/** @param parent - Canonical directory. @param path - Canonical candidate. @returns Whether the directory contains the candidate. */
export function within(parent: string, path: string): boolean {
  const rel = relative(parent, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

async function checkedDirectory(path: string): Promise<void> {
  if (await realpath(path) !== path || !(await lstat(path)).isDirectory()) {
    throw new FormatDecodeError('EXTENSION_SNAPSHOT_INVALID')
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

/** @param path - File in an authorized directory.
 * @param maxBytes - Maximum complete file size.
 * @param signal - Read cancellation.
 * @param replaceable - Allow an atomically replaced metadata file to be read through its held inode.
 * @returns Bounded bytes from a regular file.
 */
export async function readRegular(path: string, maxBytes: number, signal: AbortSignal, replaceable = false): Promise<Buffer> {
  signal.throwIfAborted()
  const named = await lstat(path)
  if (!named.isFile() || named.nlink !== 1) throw new FormatDecodeError('EXTENSION_SNAPSHOT_INVALID')
  const handle = await open(path, flags)
  try {
    const before = await handle.stat()
    if (!before.isFile() || before.nlink > 1 || before.size > maxBytes
      || (!replaceable && (before.nlink !== 1 || before.ino !== named.ino || before.dev !== named.dev))) {
      throw new FormatDecodeError('EXTENSION_SNAPSHOT_INVALID')
    }
    const bytes = Buffer.alloc(before.size + 1)
    let length = 0
    while (length < bytes.length) {
      signal.throwIfAborted()
      const chunk = await handle.read(bytes, length, bytes.length - length)
      if (!chunk.bytesRead) break
      length += chunk.bytesRead
    }
    const after = await handle.stat()
    // An atomic active.json replacement may unlink the held inode during this read.
    if (length !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs
      || (replaceable ? after.nlink > 1 : after.nlink !== 1 || before.ctimeMs !== after.ctimeMs)) {
      throw new FormatDecodeError('EXTENSION_SNAPSHOT_INVALID')
    }
    return bytes.subarray(0, length)
  } finally {
    await handle.close()
  }
}

async function checkPayload(root: string, files: ExtensionManifest['files'], signal: AbortSignal): Promise<void> {
  const inventory = new Map(files.map(file => [file.path, file]))
  const directories = new Set<string>()
  for (const { path } of files) {
    for (let end = path.indexOf('/'); end !== -1; end = path.indexOf('/', end + 1)) directories.add(path.slice(0, end))
  }
  if (inventory.size !== files.length) throw new FormatDecodeError('EXTENSION_SNAPSHOT_INVALID')

  async function visit(path: string, prefix: string): Promise<void> {
    signal.throwIfAborted()
    await checkedDirectory(path)
    const names = await readdir(path, { encoding: 'buffer' })
    if (!names.length) throw new FormatDecodeError('EXTENSION_SNAPSHOT_INVALID')
    for (const name of names) {
      const leaf = name.toString('utf8')
      const rel = prefix + leaf
      if (!name.equals(Buffer.from(leaf))) throw new FormatDecodeError('EXTENSION_SNAPSHOT_INVALID')
      const child = join(path, leaf)
      if (directories.has(rel)) {
        await visit(child, rel + '/')
      } else {
        const file = inventory.get(rel)
        if (!file) throw new FormatDecodeError('EXTENSION_SNAPSHOT_INVALID')
        await checkFile(child, file, signal)
        inventory.delete(rel)
      }
    }
  }

  await visit(root, '')
  if (inventory.size) throw new FormatDecodeError('EXTENSION_SNAPSHOT_INVALID')
}

async function checkFile(path: string, file: ExtensionManifest['files'][number], signal: AbortSignal) {
  const handle = await open(path, flags)
  try {
    const before = await handle.stat()
    if (!before.isFile() || before.nlink !== 1 || before.size !== file.size_bytes) {
      throw new FormatDecodeError('EXTENSION_SNAPSHOT_INVALID')
    }
    const hash = createHash('sha256')
    let size = 0
    let tail = ''
    for await (const chunk of handle.createReadStream({ autoClose: false, signal })) {
      if (!Buffer.isBuffer(chunk)) throw new FormatDecodeError('EXTENSION_SNAPSHOT_INVALID')
      size += chunk.length
      const sample = tail + chunk.toString('latin1')
      if (size > file.size_bytes || containsPrivateKey(sample)) throw new FormatDecodeError('EXTENSION_SNAPSHOT_INVALID')
      tail = sample.slice(-128)
      hash.update(chunk)
    }
    const after = await lstat(path)
    if (size !== file.size_bytes || hash.digest('hex') !== file.sha256 || !after.isFile() || after.nlink !== 1
      || before.ctimeMs !== after.ctimeMs || before.dev !== after.dev || before.ino !== after.ino) {
      throw new FormatDecodeError('EXTENSION_SNAPSHOT_INVALID')
    }
  } finally {
    await handle.close()
  }
}

/** Verify an extension snapshot against Host-owned signing, activation and revocation state. */
export class CodecSnapshotStore {
  readonly #paths: Paths
  readonly #domain: TrustDomain

  /**
   * @param storeRoot - Absolute extension store.
   * @param publicKeyPath - Independently pinned extension signing public key outside the store.
   * @param domain - Host-selected signer domain.
   * @param revocationPublicKeyPath - Separate revocation authority PEM. Required for nonlocal domains.
   */
  constructor(storeRoot: string, publicKeyPath: string, domain: string = 'local-authoring',
    revocationPublicKeyPath?: string) {
    const parsedDomain = trustDomain.safeParse(domain)
    const authority = revocationPublicKeyPath ?? (domain === 'local-authoring' ? publicKeyPath : undefined)
    if (!parsedDomain.success || !authority || !isAbsolute(storeRoot) || !isAbsolute(publicKeyPath)
      || !isAbsolute(authority) || within(resolve(storeRoot), resolve(publicKeyPath))
      || within(resolve(storeRoot), resolve(authority))) {
      throw new FormatDecodeError('INVALID_EXTENSION_CONFIG')
    }
    this.#paths = { storeRoot: resolve(storeRoot), publicKeyPath: resolve(publicKeyPath),
      revocationPublicKeyPath: resolve(authority), revocationPath: extensionRevocationPath(storeRoot) }
    this.#domain = parsedDomain.data
  }

  /** @param path - Canonical Session cwd. @returns Whether the cwd is outside the store. */
  allowsWorkspaceRoot(path: string): boolean {
    return !within(this.#paths.storeRoot, path)
  }

  /** @param path - Absolute workspace path. @returns Whether it avoids installation and trust files. */
  allowsWorkspacePath(path: string): boolean {
    const { storeRoot, publicKeyPath, revocationPath, revocationPublicKeyPath } = this.#paths
    return !within(storeRoot, path) && ![storeRoot, publicKeyPath, revocationPublicKeyPath,
      revocationPath, revocationPath + '.checkpoint', revocationPath + '.floor', revocationPath + '.checkpoint.next']
      .some(protectedPath => within(path, protectedPath))
  }

  async #pem(path: string, signal: AbortSignal) {
    await checkedDirectory(dirname(path))
    const pem = (await readRegular(path, 4096, signal)).toString('utf8')
    if (!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\r?\n?$/u.test(pem)) {
      throw new FormatDecodeError('EXTENSION_KEY_INVALID')
    }
    return pem
  }

  async #key(signal: AbortSignal) {
    try {
      const pem = await this.#pem(this.#paths.publicKeyPath, signal)
      const key = extensionVerificationKey(pem, this.#domain)
      return { pem, key }
    } catch (error) {
      signal.throwIfAborted()
      throw new FormatDecodeError('EXTENSION_KEY_INVALID', error)
    }
  }

  async #decision(snapshot: SnapshotIdentity, access: SnapshotAccess, signal: AbortSignal) {
    try {
      const pem = await this.#pem(this.#paths.revocationPublicKeyPath, signal)
      const key = createPublicKey(pem)
      const store = RevocationReader.open(this.#paths.revocationPath, key)
      const evidence = checkSnapshotAccess(snapshot, access, store)
      return { evidence, revocationPublicKeyPem: pem }
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof ReleaseError) {
        if (error.code === 'REVOKED') throw new FormatDecodeError('EXTENSION_REVOKED', error)
        if (error.code === 'ACTIVE_NOT_FOUND') throw new FormatDecodeError('EXTENSION_NOT_ACTIVE', error)
        if (error.code === 'APPROVAL_REQUIRED') throw new FormatDecodeError('EXTENSION_MANIFEST_MISMATCH', error)
      }
      throw new FormatDecodeError('EXTENSION_REVOCATION_INVALID', error)
    }
  }

  async #active(signal: AbortSignal) {
    try {
      await checkedDirectory(this.#paths.storeRoot)
      return parseCanonical(await readRegular(join(this.#paths.storeRoot, 'active.json'), metadataBytes, signal, true), active).extensions
    } catch (error) {
      signal.throwIfAborted()
      if (isMissing(error)) return {}
      throw new FormatDecodeError('INVALID_EXTENSION_ACTIVE', error)
    }
  }

  async #verify(snapshotId: string, key: KeyObject, signal: AbortSignal, metadataOnly = false): Promise<Verified> {
    if (!digestText.safeParse(snapshotId).success) throw new FormatDecodeError('EXTENSION_SNAPSHOT_INVALID')
    const snapshotDirectory = join(this.#paths.storeRoot, 'snapshots', snapshotId)
    try {
      await checkedDirectory(snapshotDirectory)
      if (!metadataOnly && (await readdir(snapshotDirectory)).sort().join('/') !== 'manifest.json/payload/signature.json') {
        throw new FormatDecodeError('EXTENSION_SNAPSHOT_INVALID')
      }
      const raw = await readRegular(join(snapshotDirectory, 'manifest.json'), metadataBytes, signal)
      const manifest = parseExtensionManifest(raw)
      const signed = verifyExtensionManifestSignature(raw,
        await readRegular(join(snapshotDirectory, 'signature.json'), 4096, signal), key, this.#domain)
      const { snapshot_id, ...descriptor } = manifest.descriptor
      const { files, payload_sha256 } = manifest
      const modulePath = descriptor.entrypoint.module.replaceAll('.', '/')
      if (snapshot_id !== snapshotId || sha256(canonical({ descriptor, payload_sha256 })) !== snapshotId
        || sha256(canonical(files)) !== payload_sha256 || descriptor.approval.payload_sha256 !== payload_sha256
        || !files.some(file => file.path === modulePath + '.py' || file.path === modulePath + '/__init__.py')
        || files.some((file, index) => {
          const previous = files[index - 1]
          return previous !== undefined && Buffer.compare(Buffer.from(previous.path), Buffer.from(file.path)) >= 0
        }) || containsPrivateKey(raw.toString('latin1'))) {
        throw new FormatDecodeError('EXTENSION_SNAPSHOT_INVALID')
      }
      const identity = { snapshotId, trustDomain: descriptor.trustDomain, keyFingerprint: signed.key_fingerprint,
        manifestSha256: signed.manifest_sha256, pluginDigest: payload_sha256 }
      return { manifest, identity, snapshotDirectory }
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof FormatDecodeError) throw error
      if (error instanceof ReleaseError && error.code === 'SIGNATURE_INVALID') {
        throw new FormatDecodeError('EXTENSION_SIGNATURE_INVALID', error)
      }
      throw new FormatDecodeError('EXTENSION_SNAPSHOT_INVALID', error)
    }
  }

  async #execution(snapshot: Verified, publicKeyPem: string, signal: AbortSignal) {
    const { manifest, identity, snapshotDirectory } = snapshot
    try {
      await checkPayload(join(snapshotDirectory, 'payload'), manifest.files, signal)
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof FormatDecodeError) throw error
      throw new FormatDecodeError('EXTENSION_SNAPSHOT_INVALID', error)
    }
    const active = await this.#active(signal)
    const id = manifest.descriptor.extension_id
    const row = Object.hasOwn(active, id) ? active[id] : undefined
    const { evidence, revocationPublicKeyPem } = await this.#decision(identity,
      { mode: 'execution', activeSnapshotId: row?.enabled ? row.snapshot_id : undefined }, signal)
    const mount = { snapshotDirectory, snapshot_id: identity.snapshotId,
      manifest_sha256: identity.manifestSha256, publicKeyPem,
      trust: { trustDomain: this.#domain, keyFingerprint: identity.keyFingerprint,
        revocationPublicKeyPem, revocationCheckpoint: evidence.checkpoint },
    }
    return { ...manifest.descriptor, manifest_sha256: mount.manifest_sha256, mount }
  }

  /**
   * @param snapshotId - Exact signed snapshot to inspect.
   * @param access - Approval resume or historical audit.
   * @param signal - Deadline and cancellation.
   * @returns Frozen metadata and trust evidence.
   */
  async inspectSnapshot(snapshotId: string, access: Inspection, signal: AbortSignal) {
    if (!isInspectionMode(access.mode)) {
      throw new FormatDecodeError('EXTENSION_MANIFEST_MISMATCH')
    }
    const { manifest, identity } = await this.#verify(snapshotId, (await this.#key(signal)).key, signal, true)
    const { evidence } = await this.#decision(identity, access, signal)
    const { extension_id, version, approval } = manifest.descriptor
    return Object.freeze({ ...evidence, extensionId: extension_id, version, reviewDigest: approval.review_digest })
  }

  /**
   * Resolve a requested codec and require its current enabled selection.
   * @param request - Optional ID, capability, snapshot and manifest pins.
   * @param signal - Deadline and cancellation.
   * @returns Verified selection, or undefined when no codec matches the capability.
   */
  async select(request: {
    extension_id?: string | undefined
    capability?: string | undefined
    snapshot_id?: string | undefined
    expected_manifest_sha256?: string | undefined
  }, signal: AbortSignal) {
    const { extension_id, capability, snapshot_id, expected_manifest_sha256 } = request
    let snapshot: Verified | undefined
    let pem: string
    if (snapshot_id !== undefined) {
      const trust = await this.#key(signal)
      pem = trust.pem
      snapshot = await this.#verify(snapshot_id, trust.key, signal)
    } else {
      const enabled = Object.entries(await this.#active(signal))
        .filter(([id, row]) => row.enabled && (extension_id === undefined || id === extension_id))
      if (!enabled.length) return
      const trust = await this.#key(signal)
      pem = trust.pem
      for (const [id, row] of enabled) {
        const item = await this.#verify(row.snapshot_id, trust.key, signal)
        const descriptor = item.manifest.descriptor
        if (descriptor.extension_id !== id) throw new FormatDecodeError('EXTENSION_MANIFEST_MISMATCH')
        if (extension_id !== undefined) {
          snapshot = item
          break
        }
        if (descriptor.kind !== 'codec' || capability === undefined || !descriptor.capability_tags.includes(capability)) continue
        if (snapshot) throw new FormatDecodeError('AMBIGUOUS_CODEC')
        snapshot = item
      }
    }
    if (!snapshot) return
    const descriptor = snapshot.manifest.descriptor
    if (descriptor.kind !== 'codec') throw new FormatDecodeError('EXTENSION_WRONG_KIND')
    if ((extension_id !== undefined && descriptor.extension_id !== extension_id)
      || (capability !== undefined && !descriptor.capability_tags.includes(capability))
      || (expected_manifest_sha256 !== undefined && snapshot.identity.manifestSha256 !== expected_manifest_sha256)) {
      throw new FormatDecodeError('EXTENSION_MANIFEST_MISMATCH')
    }
    return this.#execution(snapshot, pem, signal)
  }
}
