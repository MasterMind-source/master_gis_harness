/** Read the signed GIS extension v1 store during synchronous workflow compilation and SQLite checks. */
import { createHash, createPublicKey, verify } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { canonicalHash, canonicalJson } from './canonical.ts'
import { workflowExtensionBindingSchema } from './workflow-schema.ts'

/** Trusted local store paths. Omitted settings are read from the Host environment. */
export const workflowExtensionConfigSchema = z.strictObject({
  storeRoot: z.string().min(1).optional(),
  publicKeyPath: z.string().min(1).optional(),
})

/** The trusted extension store and independently pinned public key. */
export interface WorkflowExtensionConfig {
  /** Extension store root. Falls back to GIS_EXTENSION_STORE_ROOT. */
  storeRoot?: string | undefined
  /** Path to the trusted public key. Falls back to GIS_EXTENSION_PUBLIC_KEY_PATH. */
  publicKeyPath?: string | undefined
}

type Failure = 'INVALID_EXTENSION_CONFIG' | 'INVALID_EXTENSION_REQUEST' | 'EXTENSION_NOT_ACTIVE'
  | 'AMBIGUOUS_EXTENSION_CAPABILITY' | 'AMBIGUOUS_FORMAT_REQUEST' | 'EXTENSION_WRONG_KIND'
  | 'EXTENSION_SIGNATURE_INVALID' | 'EXTENSION_SNAPSHOT_INVALID' | 'EXTENSION_MANIFEST_MISMATCH'

/** Snapshot or invocation refusal before a workflow can use extension data. */
export class WorkflowExtensionError extends Error {
  /** @param code - Stable refusal reason. @param options - Private diagnostic cause. */
  constructor(readonly code: Failure, options?: ErrorOptions) {
    super(code, options)
  }
}

const { extension_id: extensionId, snapshot_id: digest, kind, image_profile } = workflowExtensionBindingSchema.shape
/** Unstructured JSON properties carried by a signed descriptor or an extension request. */
export const extensionJsonObject = z.record(z.string(), z.json())
/** Exact capability names from signed descriptors. */
export const extensionTag = z.string().min(1).refine(value => value.isWellFormed() && !/\p{Cc}/u.test(value))

/** @param path - Relative store or workspace path. @returns Whether all segments are portable and permitted. */
export function portableExtensionPath(path: string): boolean {
  return path.split('/').every(segment => segment && segment !== '.' && segment !== '..'
    && segment.isWellFormed() && !/[\\:\p{Cc}]/u.test(segment) && !/[. ]$/u.test(segment)
    && !/^(?:\.env(?:[._-].*)?|\.envrc|identity|\.ssh|\.gnupg)$/iu.test(segment)
    && !/^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|(?:private|signing)[_-]?keys?)$/iu.test(segment)
    && !/\.(?:env|key|pem|der|p12|pfx|ppk|pkcs8|pkcs12|jks|keystore)$/iu.test(segment))
}

const identifier = '[A-Za-z_][A-Za-z0-9_]*'
const descriptor = z.strictObject({
  extension_id: extensionId, snapshot_id: digest, kind, image_profile,
  version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,127}$/u),
  capability_tags: z.array(extensionTag).min(1).refine(tags => new Set(tags).size === tags.length),
  created_at: z.iso.datetime(),
  entrypoint: z.strictObject({
    runtime: z.literal('python'),
    module: z.string().regex(new RegExp(`^${identifier}(?:\\.${identifier})*$`, 'u')),
    callable: z.string().regex(new RegExp(`^${identifier}$`, 'u')),
  }),
  schema: extensionJsonObject,
  contract: extensionJsonObject,
  approval: z.strictObject({
    approved_by: extensionTag, approved_at: z.iso.datetime(), review_digest: digest, payload_sha256: digest,
    approval_note: extensionTag.optional(),
    external_bundle: z.strictObject({
      snapshot_id: digest, manifest_sha256: digest, key_fingerprint: digest.nullable(),
    }).optional(),
  }),
})
const manifest = z.strictObject({
  format: z.literal('gis.extension.snapshot.v1'),
  descriptor,
  files: z.array(z.strictObject({
    path: z.string().refine(portableExtensionPath), size_bytes: z.int().nonnegative(), sha256: digest,
  })).min(1),
  payload_sha256: digest,
})
const signature = z.strictObject({
  algorithm: z.literal('Ed25519'), key_fingerprint: digest, manifest_sha256: digest,
  signature: z.string().regex(/^[a-f0-9]{128}$/u),
})
const active = z.strictObject({
  format: z.literal('gis.extension.active.v1'),
  extensions: z.record(extensionId, z.strictObject({
    snapshot_id: digest, enabled: z.boolean(), previous_snapshot_ids: z.array(digest),
  })),
})

const metadataBytes = 16 * 2 ** 20
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const privateKeyMarker = new RegExp(
  String.raw`-----BEGIN (?:[A-Z0-9]+ ){0,4}PRIVATE KEY-----|PuTTY-User-Key-File-|openssh-key-v1\x00`
  + String.raw`|\x30\x05\x06\x03\x2b\x65\x70\x04\x22\x04\x20`, 'u',
)

function invalidSnapshot(): never {
  throw new WorkflowExtensionError('EXTENSION_SNAPSHOT_INVALID')
}

function parseCanonical<T>(bytes: Buffer, schema: z.ZodType<T>): T {
  const value = schema.parse(JSON.parse(bytes.toString('utf8')))
  if (!bytes.equals(Buffer.from(canonicalJson(value)))) invalidSnapshot()
  return value
}

function checkDirectory(path: string): void {
  if (realpathSync(path) !== path || !lstatSync(path).isDirectory()) invalidSnapshot()
}

function readFile<T>(path: string, limit: number, read: (fd: number, size: number) => T, replaceable = false): T {
  const named = lstatSync(path)
  if (!named.isFile() || named.nlink !== 1) invalidSnapshot()
  const fd = openSync(path, flags)
  try {
    const before = fstatSync(fd)
    if (!before.isFile() || before.size > limit || before.nlink > 1
      || (!replaceable && (before.nlink !== 1 || before.dev !== named.dev || before.ino !== named.ino))) invalidSnapshot()
    const result = read(fd, before.size)
    const after = replaceable ? fstatSync(fd) : lstatSync(path)
    // An atomic active.json replacement may unlink the open inode.
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs
      || (replaceable ? after.nlink > 1 : after.nlink !== 1 || before.ctimeMs !== after.ctimeMs
        || before.dev !== after.dev || before.ino !== after.ino)) invalidSnapshot()
    return result
  } finally {
    closeSync(fd)
  }
}

function readMetadata(path: string, limit: number, replaceable = false): Buffer {
  return readFile(path, limit, (fd, size) => {
    const bytes = Buffer.alloc(size + 1)
    let length = 0
    while (length < bytes.length) {
      const read = readSync(fd, bytes, length, bytes.length - length, null)
      if (read === 0) break
      length += read
    }
    if (length !== size) invalidSnapshot()
    return bytes.subarray(0, length)
  }, replaceable)
}

function checkPayload(root: string, files: z.infer<typeof manifest>['files']): void {
  const inventory = new Map(files.map(file => [file.path, file]))
  const directories = new Set<string>()
  for (const { path } of files) {
    for (let end = path.indexOf('/'); end !== -1; end = path.indexOf('/', end + 1)) directories.add(path.slice(0, end))
  }
  const buffer = Buffer.alloc(64 * 1024)
  function visit(path: string, prefix: string): void {
    checkDirectory(path)
    const names = readdirSync(path, { encoding: 'buffer' })
    if (!names.length) invalidSnapshot()
    for (const name of names) {
      const leaf = name.toString('utf8')
      if (!name.equals(Buffer.from(leaf))) invalidSnapshot()
      const relativePath = prefix + leaf
      const child = join(path, leaf)
      if (directories.has(relativePath)) {
        visit(child, relativePath + '/')
        continue
      }
      const file = inventory.get(relativePath)
      if (!file) invalidSnapshot()
      readFile(child, file.size_bytes, (fd, size) => {
        if (size !== file.size_bytes) invalidSnapshot()
        const hash = createHash('sha256')
        let tail = ''
        let total = 0
        while (true) {
          const count = readSync(fd, buffer)
          if (!count) break
          total += count
          const bytes = buffer.subarray(0, count)
          const sample = tail + bytes.toString('latin1')
          if (total > size || privateKeyMarker.test(sample)) invalidSnapshot()
          tail = sample.slice(-128)
          hash.update(bytes)
        }
        if (total !== size || hash.digest('hex') !== file.sha256) invalidSnapshot()
      })
      inventory.delete(relativePath)
    }
  }
  visit(root, '')
  if (inventory.size) invalidSnapshot()
}

/** @param config - Trusted path overrides. @returns Canonical configured paths, or undefined when unconfigured. */
export function resolveWorkflowExtensionConfig(config?: WorkflowExtensionConfig) {
  const store = config?.storeRoot ?? process.env.GIS_EXTENSION_STORE_ROOT
  const key = config?.publicKeyPath ?? process.env.GIS_EXTENSION_PUBLIC_KEY_PATH
  if (store === undefined && key === undefined) return
  if (!store || !key || !isAbsolute(store) || !isAbsolute(key)) throw new WorkflowExtensionError('INVALID_EXTENSION_CONFIG')
  const storeRoot = resolve(store)
  const publicKeyPath = resolve(key)
  const fromStore = relative(storeRoot, publicKeyPath)
  if (fromStore !== '..' && !fromStore.startsWith('..' + sep) && !isAbsolute(fromStore)) {
    throw new WorkflowExtensionError('INVALID_EXTENSION_CONFIG')
  }
  return { storeRoot, publicKeyPath }
}

function loadPublicKey(path: string) {
  try {
    checkDirectory(dirname(path))
    const pem = readMetadata(path, 4096).toString('utf8')
    if (!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\r?\n?$/u.test(pem)) {
      throw new WorkflowExtensionError('EXTENSION_SIGNATURE_INVALID')
    }
    const key = createPublicKey(pem)
    if (key.asymmetricKeyType !== 'ed25519') throw new WorkflowExtensionError('EXTENSION_SIGNATURE_INVALID')
    return { key, fingerprint: sha256(key.export({ type: 'spki', format: 'der' })) }
  } catch (cause) {
    throw new WorkflowExtensionError('EXTENSION_SIGNATURE_INVALID', { cause })
  }
}

function verifySnapshot(storeRoot: string, snapshotId: string, trust: ReturnType<typeof loadPublicKey>) {
  const path = join(storeRoot, 'snapshots', snapshotId)
  checkDirectory(path)
  if (readdirSync(path).sort().join('/') !== 'manifest.json/payload/signature.json') invalidSnapshot()
  const raw = readMetadata(join(path, 'manifest.json'), metadataBytes)
  const manifest_sha256 = sha256(raw)
  const signed = parseCanonical(readMetadata(join(path, 'signature.json'), 4096), signature)
  if (signed.key_fingerprint !== trust.fingerprint || signed.manifest_sha256 !== manifest_sha256
    || !verify(null, raw, trust.key, Buffer.from(signed.signature, 'hex'))) {
    throw new WorkflowExtensionError('EXTENSION_SIGNATURE_INVALID')
  }
  const verified = parseCanonical(raw, manifest)
  const { snapshot_id, ...identity } = verified.descriptor
  const { files, payload_sha256 } = verified
  const modulePath = identity.entrypoint.module.replaceAll('.', '/')
  const paths = files.map(file => file.path)
  if (snapshot_id !== snapshotId || canonicalHash({ descriptor: identity, payload_sha256 }) !== snapshotId
    || canonicalHash(files) !== payload_sha256 || identity.approval.payload_sha256 !== payload_sha256
    || !paths.some(file => file === modulePath + '.py' || file === modulePath + '/__init__.py')
    || paths.some((file, index) => {
      const previous = paths[index - 1]
      return previous !== undefined && Buffer.compare(Buffer.from(previous), Buffer.from(file)) >= 0
    })
    || privateKeyMarker.test(raw.toString('latin1'))) invalidSnapshot()
  checkPayload(join(path, 'payload'), files)
  return { ...verified.descriptor, manifest_sha256 }
}

type Selector = {
  kind: z.infer<typeof kind>
  extensionId?: string | undefined
  capability?: string | undefined
  snapshotId?: string | undefined
  manifestDigest?: string | undefined
}

function readActive(storeRoot: string) {
  try {
    checkDirectory(storeRoot)
    return parseCanonical(readMetadata(join(storeRoot, 'active.json'), metadataBytes, true), active).extensions
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return {}
    throw error
  }
}

function selectActive(storeRoot: string, selector: Selector, trust: ReturnType<typeof loadPublicKey>) {
  let match: ReturnType<typeof verifySnapshot> | undefined
  for (const [id, row] of Object.entries(readActive(storeRoot))) {
    if (!row.enabled || (selector.extensionId !== undefined && id !== selector.extensionId)) continue
    const item = verifySnapshot(storeRoot, row.snapshot_id, trust)
    if (item.extension_id !== id) throw new WorkflowExtensionError('EXTENSION_MANIFEST_MISMATCH')
    if (selector.extensionId !== undefined) return item
    if (item.kind !== selector.kind || selector.capability === undefined || !item.capability_tags.includes(selector.capability)) continue
    if (match) throw new WorkflowExtensionError('AMBIGUOUS_EXTENSION_CAPABILITY')
    match = item
  }
  return match
}

/** @param config - Trusted store settings. @param selector - Validated tool selection.
 * @returns Authenticated descriptor and manifest digest. Pinned lookups bypass the activation map.
 */
export function selectWorkflowExtension(config: WorkflowExtensionConfig | undefined, selector: Selector) {
  const paths = resolveWorkflowExtensionConfig(config)
  if (!paths) throw new WorkflowExtensionError('INVALID_EXTENSION_CONFIG')
  const { storeRoot, publicKeyPath } = paths
  try {
    const trust = loadPublicKey(publicKeyPath)
    const snapshot = selector.snapshotId === undefined
      ? selectActive(storeRoot, selector, trust) : verifySnapshot(storeRoot, selector.snapshotId, trust)
    if (!snapshot) throw new WorkflowExtensionError('EXTENSION_NOT_ACTIVE')
    if (snapshot.kind !== selector.kind) throw new WorkflowExtensionError('EXTENSION_WRONG_KIND')
    if ((selector.extensionId !== undefined && snapshot.extension_id !== selector.extensionId)
      || (selector.capability !== undefined && !snapshot.capability_tags.includes(selector.capability))
      || (selector.manifestDigest !== undefined && snapshot.manifest_sha256 !== selector.manifestDigest)) {
      throw new WorkflowExtensionError('EXTENSION_MANIFEST_MISMATCH')
    }
    return snapshot
  } catch (cause) {
    if (cause instanceof WorkflowExtensionError) throw cause
    throw new WorkflowExtensionError('EXTENSION_SNAPSHOT_INVALID', { cause })
  }
}
