/** Read and authenticate workbench selections and immutable v1 snapshots. */
import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'

const messages = {
  EXTENSIONS_NOT_CONFIGURED: 'Configure the extension store and pinned public key.',
  INVALID_EXTENSION_CONFIG: 'Use absolute paths for the store and an independent public key PEM.',
  EXTENSION_KEY_INVALID: 'Check the configured Ed25519 public key PEM.',
  INVALID_EXTENSION_REQUEST: 'Check the selector, snapshot pins, and operator parameters.',
  INVALID_EXTENSION_ACTIVE: 'Inspect the extension activation map before retrying.',
  EXTENSION_NOT_ACTIVE: 'Select an enabled extension or supply an approved snapshot ID.',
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
const identifier = '[A-Za-z_][A-Za-z0-9_]*'
const kind = z.enum(['operator', 'codec'])
const jsonObject = z.record(z.string(), z.json())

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
const descriptor = z.strictObject({
  extension_id: extensionId, snapshot_id: digestText,
  version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,127}$/u),
  kind, image_profile: z.enum(['cpu', 'sci']),
  capability_tags: z.array(tagText).min(1).refine(tags => new Set(tags).size === tags.length),
  created_at: z.iso.datetime(),
  entrypoint: z.strictObject({
    runtime: z.literal('python'),
    module: z.string().regex(new RegExp(`^${identifier}(?:\\.${identifier})*$`, 'u')),
    callable: z.string().regex(new RegExp(`^${identifier}$`, 'u')),
  }),
  schema: jsonObject,
  contract: jsonObject,
  approval: z.strictObject({
    approved_by: tagText, approved_at: z.iso.datetime(), review_digest: digestText, payload_sha256: digestText,
    approval_note: tagText.optional(),
    external_bundle: z.strictObject({
      snapshot_id: digestText, manifest_sha256: digestText, key_fingerprint: digestText.nullable(),
    }).optional(),
  }),
})
const manifest = z.strictObject({
  format: z.literal('gis.extension.snapshot.v1'),
  descriptor,
  files: z.array(z.strictObject({
    path: z.string().refine(portablePath), size_bytes: z.number().int().nonnegative(), sha256: digestText,
  })).min(1),
  payload_sha256: digestText,
})
const signature = z.strictObject({
  algorithm: z.literal('Ed25519'), key_fingerprint: digestText, manifest_sha256: digestText,
  signature: z.string().regex(/^[a-f0-9]{128}$/u),
})
const active = z.strictObject({
  format: z.literal('gis.extension.active.v1'),
  extensions: z.record(extensionId, z.strictObject({
    snapshot_id: digestText, enabled: z.boolean(), previous_snapshot_ids: z.array(digestText),
  })),
})

/** Signed metadata used to compile a task against one immutable operator or codec. */
export type ApprovedExtensionDescriptor = z.infer<typeof descriptor>

/** Verified discovery result with the digest of the exact signed manifest bytes. */
export interface ApprovedExtension extends ApprovedExtensionDescriptor {
  manifest_sha256: string
}

/** Match the extension kind and an exact, case-sensitive capability tag. */
export interface ApprovedExtensionFilter {
  kind?: ApprovedExtensionDescriptor['kind']
  capability?: string
}

interface StorePaths {
  storeRoot: string
  publicKeyPath: string
}

interface Snapshot extends ApprovedExtension {
  snapshotDirectory: string
  publicKeyPem: string
}

interface Key {
  pem: string
  key: KeyObject
  fingerprint: string
}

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

async function checkPayload(root: string, files: z.infer<typeof manifest>['files'], signal: AbortSignal): Promise<void> {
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

async function checkFile(path: string, file: z.infer<typeof manifest>['files'][number], signal: AbortSignal) {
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

/** Read-only view of the v1 store with independently configured signing trust. */
export class ApprovedExtensionStore {
  readonly #paths: StorePaths

  constructor(storeRoot: string, publicKeyPath: string) {
    if (!isAbsolute(storeRoot) || !isAbsolute(publicKeyPath) || within(resolve(storeRoot), resolve(publicKeyPath))) {
      throw new ApprovedExtensionError('INVALID_EXTENSION_CONFIG')
    }
    this.#paths = { storeRoot: resolve(storeRoot), publicKeyPath: resolve(publicKeyPath) }
  }

  allowsWorkspaceRoot(path: string): boolean {
    return !within(this.#paths.storeRoot, path)
  }

  allowsWorkspacePath(path: string): boolean {
    const { storeRoot, publicKeyPath } = this.#paths
    return !within(storeRoot, path) && !within(path, storeRoot) && !within(path, publicKeyPath)
  }

  async #key(signal: AbortSignal): Promise<Key> {
    const { publicKeyPath } = this.#paths
    try {
      await checkedDirectory(dirname(publicKeyPath))
      const pem = (await readRegular(publicKeyPath, 4096, signal)).toString('utf8')
      if (!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\r?\n?$/u.test(pem)) {
        throw new ApprovedExtensionError('EXTENSION_KEY_INVALID')
      }
      const key = createPublicKey(pem)
      if (key.asymmetricKeyType !== 'ed25519') throw new ApprovedExtensionError('EXTENSION_KEY_INVALID')
      return { pem, key, fingerprint: sha256(key.export({ type: 'spki', format: 'der' })) }
    } catch (error) {
      signal.throwIfAborted()
      throw new ApprovedExtensionError('EXTENSION_KEY_INVALID', error)
    }
  }

  async #active(signal: AbortSignal) {
    try {
      await checkedDirectory(this.#paths.storeRoot)
      return parseCanonical(await readRegular(join(this.#paths.storeRoot, 'active.json'), metadataBytes, signal, true), active).extensions
    } catch (error) {
      signal.throwIfAborted()
      if (isMissing(error)) return {}
      throw new ApprovedExtensionError('INVALID_EXTENSION_ACTIVE', error)
    }
  }

  async #verify(snapshot_id: string, key: Key, signal: AbortSignal, expected?: string): Promise<Snapshot> {
    const snapshotDirectory = join(this.#paths.storeRoot, 'snapshots', snapshot_id)
    try {
      await checkedDirectory(snapshotDirectory)
      const names = await readdir(snapshotDirectory)
      if (names.sort().join('/') !== 'manifest.json/payload/signature.json') {
        throw new ApprovedExtensionError('EXTENSION_SNAPSHOT_INVALID')
      }
      const raw = await readRegular(join(snapshotDirectory, 'manifest.json'), metadataBytes, signal)
      const manifest_sha256 = sha256(raw)
      const signaturePath = join(snapshotDirectory, 'signature.json')
      const signed = parseCanonical(await readRegular(signaturePath, 4096, signal), signature)
      if (signed.key_fingerprint !== key.fingerprint || signed.manifest_sha256 !== manifest_sha256
        || !verify(null, raw, key.key, Buffer.from(signed.signature, 'hex'))) {
        throw new ApprovedExtensionError('EXTENSION_SIGNATURE_INVALID')
      }
      if (expected !== undefined && manifest_sha256 !== expected) throw new ApprovedExtensionError('EXTENSION_MANIFEST_MISMATCH')
      const approval = parseCanonical(raw, manifest)
      const { snapshot_id: declared, ...identity } = approval.descriptor
      const { files, payload_sha256 } = approval
      const entrypoint = identity.entrypoint.module.replaceAll('.', '/')
      const fileOrder = files.map(file => file.path)
      if (declared !== snapshot_id || sha256(canonical({ descriptor: identity, payload_sha256 })) !== snapshot_id
        || sha256(canonical(files)) !== payload_sha256 || identity.approval.payload_sha256 !== payload_sha256
        || !fileOrder.some(path => path === entrypoint + '.py' || path === entrypoint + '/__init__.py')
        || fileOrder.some((path, index) => {
          const previous = fileOrder[index - 1]
          return previous !== undefined && Buffer.compare(Buffer.from(previous), Buffer.from(path)) >= 0
        })
        || containsPrivateKey(raw.toString('latin1'))) {
        throw new ApprovedExtensionError('EXTENSION_SNAPSHOT_INVALID')
      }
      await checkPayload(join(snapshotDirectory, 'payload'), files, signal)
      return { ...approval.descriptor, manifest_sha256, snapshotDirectory, publicKeyPem: key.pem }
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof ApprovedExtensionError) throw error
      throw new ApprovedExtensionError('EXTENSION_SNAPSHOT_INVALID', error)
    }
  }

  async *#enabled(signal: AbortSignal) {
    const entries = Object.entries(await this.#active(signal)).filter(([, row]) => row.enabled)
    if (!entries.length) return
    const key = await this.#key(signal)
    for (const [id, row] of entries) {
      const snapshot = await this.#verify(row.snapshot_id, key, signal)
      if (snapshot.extension_id !== id) throw new ApprovedExtensionError('EXTENSION_MANIFEST_MISMATCH')
      yield snapshot
    }
  }

  async list(filter: ApprovedExtensionFilter, signal: AbortSignal): Promise<ApprovedExtension[]> {
    const matches: ApprovedExtension[] = []
    for await (const { snapshotDirectory: _directory, publicKeyPem: _pem, ...item } of this.#enabled(signal)) {
      if ((filter.kind === undefined || filter.kind === item.kind)
        && (filter.capability === undefined || item.capability_tags.includes(filter.capability))) matches.push(item)
    }
    return matches
  }

  async operator(request: {
    extension_id?: string | undefined
    capability_tag?: string | undefined
    snapshot_id?: string | undefined
    expected_manifest_sha256?: string | undefined
  }, signal: AbortSignal): Promise<Snapshot> {
    const { extension_id, capability_tag, snapshot_id, expected_manifest_sha256 } = request
    let snapshot: Snapshot
    if (snapshot_id !== undefined) {
      snapshot = await this.#verify(snapshot_id, await this.#key(signal), signal, expected_manifest_sha256)
    } else if (extension_id !== undefined) {
      const active = await this.#active(signal)
      const row = Object.hasOwn(active, extension_id) ? active[extension_id] : undefined
      if (!row?.enabled) throw new ApprovedExtensionError('EXTENSION_NOT_ACTIVE')
      snapshot = await this.#verify(row.snapshot_id, await this.#key(signal), signal, expected_manifest_sha256)
    } else {
      const matches: Snapshot[] = []
      for await (const item of this.#enabled(signal)) {
        if (item.kind === 'operator' && capability_tag !== undefined && item.capability_tags.includes(capability_tag)) {
          if (matches.length) throw new ApprovedExtensionError('AMBIGUOUS_EXTENSION_CAPABILITY')
          matches.push(item)
        }
      }
      const [match] = matches
      if (!match) throw new ApprovedExtensionError('EXTENSION_NOT_ACTIVE')
      snapshot = match
    }
    if ((extension_id !== undefined && snapshot.extension_id !== extension_id)
      || (capability_tag !== undefined && !snapshot.capability_tags.includes(capability_tag))
      || (expected_manifest_sha256 !== undefined && snapshot.manifest_sha256 !== expected_manifest_sha256)) {
      throw new ApprovedExtensionError('EXTENSION_MANIFEST_MISMATCH')
    }
    if (snapshot.kind !== 'operator') throw new ApprovedExtensionError('EXTENSION_WRONG_KIND')
    return snapshot
  }
}
