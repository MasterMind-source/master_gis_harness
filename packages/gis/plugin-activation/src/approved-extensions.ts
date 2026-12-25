/** Read and authenticate workbench selections and immutable v1 snapshots. */
import { createHash, createPublicKey, type KeyObject } from 'node:crypto'
import {
  checkSnapshotAccess, extensionRevocationPath, extensionVerificationKey, isInspectionMode, parseExtensionManifest,
  ReleaseError, RevocationReader, trustDomain, verifyExtensionManifestSignature,
  type ExtensionDescriptor, type ExtensionManifest, type SnapshotAccess, type SnapshotIdentity, type TrustDomain,
} from '@deepseek-ai/dsh-gis-sandbox-runner'
import { constants } from 'node:fs'
import { access, lstat, open, readdir, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'

const messages = {
  EXTENSIONS_NOT_CONFIGURED: 'Configure the extension store and pinned public key.',
  INVALID_EXTENSION_CONFIG: 'Use absolute paths for the store and an independent public key PEM.',
  EXTENSION_KEY_INVALID: 'Check the configured Ed25519 public key PEM.',
  INVALID_EXTENSION_REQUEST: 'Check the selector, snapshot pins, and operator parameters.',
  INVALID_EXTENSION_ACTIVE: 'Inspect the extension activation map before retrying.',
  EXTENSION_NOT_ACTIVE: 'Enable the requested extension snapshot before executing it.',
  EXTENSION_REVOKED: 'Select an approved replacement for the revoked extension snapshot.',
  EXTENSION_REVOCATION_INVALID: 'Check the pinned revocation authority, log, checkpoint and floor.',
  AMBIGUOUS_EXTENSION_CAPABILITY: 'Select an extension by ID because multiple operators provide this tag.',
  EXTENSION_WRONG_KIND: 'Select an operator extension.',
  EXTENSION_SIGNATURE_INVALID: 'Restore the signed snapshot matching the pinned public key.',
  EXTENSION_MANIFEST_MISMATCH: 'Check the approved extension ID, capability tag, and manifest digest.',
  EXTENSION_SNAPSHOT_INVALID: 'Restore the complete approved snapshot and check its files.',
  EXTENSION_WORKSPACE_REQUIRED: 'Run the operator from an authorized Session workspace.',
  EXTENSION_PATH_DENIED: 'Use permitted workspace-relative paths for operator files.',
} as const

/** Expected refusal before execution or publication. Sandbox failures retain their own codes. */
export class ApprovedExtensionError extends Error {
  /** Stable reason for the refusal. */
  readonly code: keyof typeof messages

  /** @param code - Machine-readable refusal. @param cause - Internal diagnostic, when available. */
  constructor(code: keyof typeof messages, cause?: unknown) {
    super(code + ' — ' + messages[code], { cause })
    this.code = code
    this.name = 'ApprovedExtensionError'
  }
}

/** Lowercase SHA-256 used for manifest digests and snapshot IDs. */
export const digestText = z.string().regex(/^[a-f0-9]{64}$/u)
/** Canonical active-map key and signed extension identifier. */
export const extensionId = z.string().regex(/^[a-z][a-z0-9_-]{0,95}$/u)
/** Nonempty capability tag with no control characters. */
export const tagText = z.string().min(1).refine(value => value.isWellFormed() && !/\p{Cc}/u.test(value))

/** @param path - Relative payload or workspace path.
 * @returns Whether all segments are portable and omit reserved credential names.
 */
export function portablePath(path: string): boolean {
  return path.split('/').every(segment => segment && segment !== '.' && segment !== '..'
    && segment.isWellFormed() && !/[\\:\p{Cc}]/u.test(segment) && !/[. ]$/u.test(segment)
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

/** Signed metadata used to compile a task against one immutable operator or codec. */
export type ApprovedExtensionDescriptor = ExtensionDescriptor

/** Verified discovery result with the digest of the exact signed manifest bytes. */
export interface ApprovedExtension extends ApprovedExtensionDescriptor {
  manifest_sha256: string
}

/** Match the extension kind and an exact, case-sensitive capability tag. */
export interface ApprovedExtensionFilter {
  kind?: ApprovedExtensionDescriptor['kind']
  capability?: string
}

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
  if (!bytes.equals(Buffer.from(canonical(value)))) throw new ApprovedExtensionError('EXTENSION_SNAPSHOT_INVALID')
  return value
}

/** @param bytes - JSON text or a byte-preserving Latin-1 view.
 * @returns Whether it contains a recognized private key marker.
 */
export function containsPrivateKey(bytes: string): boolean {
  return /-----BEGIN (?:[A-Z0-9]+ ){0,4}PRIVATE KEY-----|PuTTY-User-Key-File-|openssh-key-v1\x00/u.test(bytes)
    || /\x30\x05\x06\x03\x2b\x65\x70\x04\x22\x04\x20/u.test(bytes)
}

function within(parent: string, path: string): boolean {
  const rel = relative(parent, path)
  return !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)
}

async function checkedDirectory(path: string): Promise<void> {
  if (await realpath(path) !== path || !(await lstat(path)).isDirectory()) {
    throw new ApprovedExtensionError('EXTENSION_SNAPSHOT_INVALID')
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
  if (!named.isFile() || named.nlink !== 1) throw new ApprovedExtensionError('EXTENSION_SNAPSHOT_INVALID')
  const handle = await open(path, flags)
  try {
    const before = await handle.stat()
    if (!before.isFile() || before.nlink > 1 || before.size > maxBytes
      || (!replaceable && (before.nlink !== 1 || before.ino !== named.ino || before.dev !== named.dev))) {
      throw new ApprovedExtensionError('EXTENSION_SNAPSHOT_INVALID')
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
      throw new ApprovedExtensionError('EXTENSION_SNAPSHOT_INVALID')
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
  if (inventory.size !== files.length) throw new ApprovedExtensionError('EXTENSION_SNAPSHOT_INVALID')

  async function visit(path: string, prefix: string): Promise<void> {
    signal.throwIfAborted()
    await checkedDirectory(path)
    const names = await readdir(path, { encoding: 'buffer' })
    if (!names.length) throw new ApprovedExtensionError('EXTENSION_SNAPSHOT_INVALID')
    for (const name of names) {
      const leaf = name.toString('utf8')
      const rel = prefix + leaf
      if (!name.equals(Buffer.from(leaf))) throw new ApprovedExtensionError('EXTENSION_SNAPSHOT_INVALID')
      const child = join(path, leaf)
      if (directories.has(rel)) {
        await visit(child, rel + '/')
      } else {
        const file = inventory.get(rel)
        if (!file) throw new ApprovedExtensionError('EXTENSION_SNAPSHOT_INVALID')
        await checkFile(child, file, signal)
        inventory.delete(rel)
      }
    }
  }

  await visit(root, '')
  if (inventory.size) throw new ApprovedExtensionError('EXTENSION_SNAPSHOT_INVALID')
}

async function checkFile(path: string, file: ExtensionManifest['files'][number], signal: AbortSignal) {
  const handle = await open(path, flags)
  try {
    const before = await handle.stat()
    if (!before.isFile() || before.nlink !== 1 || before.size !== file.size_bytes) {
      throw new ApprovedExtensionError('EXTENSION_SNAPSHOT_INVALID')
    }
    const hash = createHash('sha256')
    let size = 0
    let tail = ''
    for await (const chunk of handle.createReadStream({ autoClose: false, signal })) {
      if (!Buffer.isBuffer(chunk)) throw new ApprovedExtensionError('EXTENSION_SNAPSHOT_INVALID')
      size += chunk.length
      const sample = tail + chunk.toString('latin1')
      if (size > file.size_bytes || containsPrivateKey(sample)) throw new ApprovedExtensionError('EXTENSION_SNAPSHOT_INVALID')
      tail = sample.slice(-128)
      hash.update(chunk)
    }
    const after = await lstat(path)
    if (size !== file.size_bytes || hash.digest('hex') !== file.sha256 || after.nlink !== 1
      || before.ctimeMs !== after.ctimeMs || before.dev !== after.dev || before.ino !== after.ino) {
      throw new ApprovedExtensionError('EXTENSION_SNAPSHOT_INVALID')
    }
  } finally {
    await handle.close()
  }
}

/** Verify an extension snapshot against Host-owned signing, activation and revocation state. */
export class ApprovedExtensionStore {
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
      throw new ApprovedExtensionError('INVALID_EXTENSION_CONFIG')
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
      throw new ApprovedExtensionError('EXTENSION_KEY_INVALID')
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
      throw new ApprovedExtensionError('EXTENSION_KEY_INVALID', error)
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
        if (error.code === 'REVOKED') throw new ApprovedExtensionError('EXTENSION_REVOKED', error)
        if (error.code === 'ACTIVE_NOT_FOUND') throw new ApprovedExtensionError('EXTENSION_NOT_ACTIVE', error)
        if (error.code === 'APPROVAL_REQUIRED') throw new ApprovedExtensionError('EXTENSION_MANIFEST_MISMATCH', error)
      }
      throw new ApprovedExtensionError('EXTENSION_REVOCATION_INVALID', error)
    }
  }

  async #active(signal: AbortSignal) {
    try {
      await checkedDirectory(this.#paths.storeRoot)
      const bytes = await readRegular(join(this.#paths.storeRoot, 'active.json'), metadataBytes, signal, true).catch((error: unknown) => {
        if (!isMissing(error)) throw error
      })
      if (bytes) return parseCanonical(bytes, active).extensions
      await checkedDirectory(this.#paths.storeRoot)
      await access(this.#paths.storeRoot, constants.R_OK | constants.X_OK)
      return {}
    } catch (error) {
      signal.throwIfAborted()
      throw new ApprovedExtensionError('INVALID_EXTENSION_ACTIVE', error)
    }
  }

  async #verify(snapshotId: string, key: KeyObject, signal: AbortSignal, metadataOnly = false): Promise<Verified> {
    if (!digestText.safeParse(snapshotId).success) throw new ApprovedExtensionError('EXTENSION_SNAPSHOT_INVALID')
    const snapshotDirectory = join(this.#paths.storeRoot, 'snapshots', snapshotId)
    try {
      await checkedDirectory(snapshotDirectory)
      if (!metadataOnly && (await readdir(snapshotDirectory)).sort().join('/') !== 'manifest.json/payload/signature.json') {
        throw new ApprovedExtensionError('EXTENSION_SNAPSHOT_INVALID')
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
        throw new ApprovedExtensionError('EXTENSION_SNAPSHOT_INVALID')
      }
      const identity = { snapshotId, trustDomain: descriptor.trustDomain, keyFingerprint: signed.key_fingerprint,
        manifestSha256: signed.manifest_sha256, pluginDigest: payload_sha256 }
      return { manifest, identity, snapshotDirectory }
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof ApprovedExtensionError) throw error
      if (error instanceof ReleaseError && error.code === 'SIGNATURE_INVALID') {
        throw new ApprovedExtensionError('EXTENSION_SIGNATURE_INVALID', error)
      }
      throw new ApprovedExtensionError('EXTENSION_SNAPSHOT_INVALID', error)
    }
  }

  async #execution(snapshot: Verified, publicKeyPem: string, signal: AbortSignal) {
    const { manifest, identity, snapshotDirectory } = snapshot
    try {
      await checkPayload(join(snapshotDirectory, 'payload'), manifest.files, signal)
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof ApprovedExtensionError) throw error
      throw new ApprovedExtensionError('EXTENSION_SNAPSHOT_INVALID', error)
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
      throw new ApprovedExtensionError('EXTENSION_MANIFEST_MISMATCH')
    }
    const { manifest, identity } = await this.#verify(snapshotId, (await this.#key(signal)).key, signal, true)
    const { evidence } = await this.#decision(identity, access, signal)
    const { extension_id, version, approval } = manifest.descriptor
    return Object.freeze({ ...evidence, extensionId: extension_id, version, reviewDigest: approval.review_digest })
  }

  async *#enabled(signal: AbortSignal) {
    const entries = Object.entries(await this.#active(signal)).filter(([, row]) => row.enabled)
    if (!entries.length) return
    const { pem, key } = await this.#key(signal)
    for (const [id, row] of entries) {
      const snapshot = await this.#verify(row.snapshot_id, key, signal)
      if (snapshot.manifest.descriptor.extension_id !== id) {
        throw new ApprovedExtensionError('EXTENSION_MANIFEST_MISMATCH')
      }
      yield { snapshot, pem }
    }
  }

  /**
   * @param filter - Optional kind and exact capability tag.
   * @param signal - Inventory read cancellation.
   * @returns Verified matches. A healthy store with no active selection returns an empty list.
   * @throws If the store is unavailable or its selection cannot be verified.
   */
  async list(filter: ApprovedExtensionFilter, signal: AbortSignal): Promise<ApprovedExtension[]> {
    const matches: ApprovedExtension[] = []
    for await (const { snapshot, pem } of this.#enabled(signal)) {
      const { kind, capability_tags } = snapshot.manifest.descriptor
      if ((filter.kind === undefined || filter.kind === kind)
        && (filter.capability === undefined || capability_tags.includes(filter.capability))) {
        const { mount: _mount, ...item } = await this.#execution(snapshot, pem, signal)
        matches.push(item)
      }
    }
    return matches
  }

  async operator(request: {
    extension_id?: string | undefined
    capability_tag?: string | undefined
    snapshot_id?: string | undefined
    expected_manifest_sha256?: string | undefined
  }, signal: AbortSignal) {
    const { extension_id, capability_tag, snapshot_id, expected_manifest_sha256 } = request
    let selected: { snapshot: Verified; pem: string } | undefined
    if (snapshot_id !== undefined || extension_id !== undefined) {
      const active = snapshot_id === undefined ? await this.#active(signal) : undefined
      const row = active && extension_id !== undefined && Object.hasOwn(active, extension_id) ? active[extension_id] : undefined
      const requested = snapshot_id ?? (row?.enabled ? row.snapshot_id : undefined)
      if (requested === undefined) throw new ApprovedExtensionError('EXTENSION_NOT_ACTIVE')
      const { key, pem } = await this.#key(signal)
      selected = { snapshot: await this.#verify(requested, key, signal), pem }
    } else {
      for await (const item of this.#enabled(signal)) {
        const { kind, capability_tags } = item.snapshot.manifest.descriptor
        if (kind !== 'operator' || capability_tag === undefined || !capability_tags.includes(capability_tag)) continue
        if (selected) throw new ApprovedExtensionError('AMBIGUOUS_EXTENSION_CAPABILITY')
        selected = item
      }
    }
    if (!selected) throw new ApprovedExtensionError('EXTENSION_NOT_ACTIVE')
    const { snapshot, pem } = selected
    const descriptor = snapshot.manifest.descriptor
    if ((extension_id !== undefined && descriptor.extension_id !== extension_id)
      || (capability_tag !== undefined && !descriptor.capability_tags.includes(capability_tag))
      || (expected_manifest_sha256 !== undefined && snapshot.identity.manifestSha256 !== expected_manifest_sha256)) {
      throw new ApprovedExtensionError('EXTENSION_MANIFEST_MISMATCH')
    }
    if (descriptor.kind !== 'operator') throw new ApprovedExtensionError('EXTENSION_WRONG_KIND')
    return this.#execution(snapshot, pem, signal)
  }
}
