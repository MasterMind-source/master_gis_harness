/** Read the signed GIS extension v1 store during synchronous workflow compilation and SQLite checks. */
import { createHash, createPublicKey } from 'node:crypto'
import {
  checkSnapshotAccess, extensionRevocationPath, extensionVerificationKey, isApprovalResume, parseExtensionManifest,
  ReleaseError, RevocationReader, trustDomain, verifyExtensionManifestSignature,
  type ExtensionManifest, type SnapshotAccess, type TrustDomain,
} from '@deepseek-ai/dsh-gis-sandbox-runner'
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { z } from 'zod'
import { canonicalHash, canonicalJson } from './canonical.ts'
import { workflowExtensionBindingSchema } from './workflow-schema.ts'

/** Trusted local store paths. Omitted settings are read from the Host environment. */
export const workflowExtensionConfigSchema = z.strictObject({
  storeRoot: z.string().min(1).optional(),
  publicKeyPath: z.string().min(1).optional(),
  trustDomain: trustDomain.optional(),
  revocationPublicKeyPath: z.string().min(1).optional(),
})

/** Trusted signing domain, store and independently pinned public keys. */
export type WorkflowExtensionConfig = z.infer<typeof workflowExtensionConfigSchema>

type Failure = 'INVALID_EXTENSION_CONFIG' | 'INVALID_EXTENSION_REQUEST' | 'EXTENSION_NOT_ACTIVE'
  | 'AMBIGUOUS_EXTENSION_CAPABILITY' | 'AMBIGUOUS_FORMAT_REQUEST' | 'EXTENSION_WRONG_KIND'
  | 'EXTENSION_REVOKED' | 'EXTENSION_REVOCATION_INVALID' | 'EXTENSION_SIGNATURE_INVALID' | 'EXTENSION_SNAPSHOT_INVALID' | 'EXTENSION_MANIFEST_MISMATCH'

/** Snapshot or invocation refusal before a workflow can use extension data. */
export class WorkflowExtensionError extends Error {
  /** @param code - Stable refusal reason. @param options - Private diagnostic cause. */
  constructor(readonly code: Failure, options?: ErrorOptions) {
    super(code, options)
  }
}

const { extension_id: extensionId, snapshot_id: digest } = workflowExtensionBindingSchema.shape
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

const active = z.strictObject({
  format: z.literal('gis.extension.active.v1'),
  extensions: z.record(extensionId, z.strictObject({
    snapshot_id: digest, enabled: z.boolean(), previous_snapshot_ids: z.array(digest),
  })),
})

const metadataBytes = 16 * 2 ** 20
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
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

function checkPayload(root: string, files: ExtensionManifest['files']): void {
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
  const domain = config?.trustDomain ?? process.env.GIS_EXTENSION_TRUST_DOMAIN
  const authority = config?.revocationPublicKeyPath ?? process.env.GIS_EXTENSION_REVOCATION_PUBLIC_KEY_PATH
  if (store === undefined && key === undefined && domain === undefined && authority === undefined) return
  const parsed = trustDomain.safeParse(domain ?? 'local-authoring')
  const revocationKey = authority ?? (parsed.data === 'local-authoring' ? key : undefined)
  if (!parsed.success || !store || !key || !revocationKey
    || ![store, key, revocationKey].every(isAbsolute)) throw new WorkflowExtensionError('INVALID_EXTENSION_CONFIG')
  const storeRoot = resolve(store)
  const publicKeyPath = resolve(key)
  const revocationPublicKeyPath = resolve(revocationKey)
  for (const path of [publicKeyPath, revocationPublicKeyPath]) {
    const fromStore = relative(storeRoot, path)
    if (fromStore !== '..' && !fromStore.startsWith('..' + sep) && !isAbsolute(fromStore)) {
      throw new WorkflowExtensionError('INVALID_EXTENSION_CONFIG')
    }
  }
  return { storeRoot, publicKeyPath, revocationPublicKeyPath, trustDomain: parsed.data }
}

function readPublicPem(path: string): string {
  checkDirectory(dirname(path))
  const pem = readMetadata(path, 4096).toString('utf8')
  if (!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\r?\n?$/u.test(pem)) {
    throw new WorkflowExtensionError('EXTENSION_SIGNATURE_INVALID')
  }
  return pem
}

function loadPublicKey(path: string, domain: TrustDomain) {
  try {
    return extensionVerificationKey(readPublicPem(path), domain)
  } catch (cause) {
    throw new WorkflowExtensionError('EXTENSION_SIGNATURE_INVALID', { cause })
  }
}

function verifySnapshot(storeRoot: string, snapshotId: string, key: ReturnType<typeof loadPublicKey>,
  domain: TrustDomain, metadataOnly = false) {
  if (!digest.safeParse(snapshotId).success) invalidSnapshot()
  const path = join(storeRoot, 'snapshots', snapshotId)
  checkDirectory(path)
  if (!metadataOnly && readdirSync(path).sort().join('/') !== 'manifest.json/payload/signature.json') invalidSnapshot()
  const raw = readMetadata(join(path, 'manifest.json'), metadataBytes)
  const verified = parseExtensionManifest(raw)
  const signed = verifyExtensionManifestSignature(raw, readMetadata(join(path, 'signature.json'), 4096), key, domain)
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
  return { manifest: verified, path, identity: { snapshotId, trustDomain: identity.trustDomain,
    manifestSha256: signed.manifest_sha256, keyFingerprint: signed.key_fingerprint, pluginDigest: payload_sha256 } }
}

type Selector = {
  kind: ExtensionManifest['descriptor']['kind']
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

function selectActive(storeRoot: string, selector: Selector, key: ReturnType<typeof loadPublicKey>, domain: TrustDomain) {
  let match: ReturnType<typeof verifySnapshot> | undefined
  for (const [id, row] of Object.entries(readActive(storeRoot))) {
    if (!row.enabled || (selector.extensionId !== undefined && id !== selector.extensionId)) continue
    const item = verifySnapshot(storeRoot, row.snapshot_id, key, domain)
    const { extension_id, kind, capability_tags } = item.manifest.descriptor
    if (extension_id !== id) throw new WorkflowExtensionError('EXTENSION_MANIFEST_MISMATCH')
    if (selector.extensionId !== undefined) return item
    if (kind !== selector.kind || selector.capability === undefined || !capability_tags.includes(selector.capability)) continue
    if (match) throw new WorkflowExtensionError('AMBIGUOUS_EXTENSION_CAPABILITY')
    match = item
  }
  return match
}

type Paths = NonNullable<ReturnType<typeof resolveWorkflowExtensionConfig>>

function decide(paths: Paths, snapshot: ReturnType<typeof verifySnapshot>, access: SnapshotAccess) {
  try {
    const authority = createPublicKey(readPublicPem(paths.revocationPublicKeyPath))
    return checkSnapshotAccess(snapshot.identity, access,
      RevocationReader.open(extensionRevocationPath(paths.storeRoot), authority))
  } catch (cause) {
    if (cause instanceof ReleaseError) {
      if (cause.code === 'REVOKED') throw new WorkflowExtensionError('EXTENSION_REVOKED', { cause })
      if (cause.code === 'ACTIVE_NOT_FOUND') throw new WorkflowExtensionError('EXTENSION_NOT_ACTIVE', { cause })
      if (cause.code === 'APPROVAL_REQUIRED') throw new WorkflowExtensionError('EXTENSION_MANIFEST_MISMATCH', { cause })
    }
    throw new WorkflowExtensionError('EXTENSION_REVOCATION_INVALID', { cause })
  }
}

function verificationFailure(cause: unknown): never {
  if (cause instanceof WorkflowExtensionError) throw cause
  if (cause instanceof ReleaseError && cause.code === 'SIGNATURE_INVALID') {
    throw new WorkflowExtensionError('EXTENSION_SIGNATURE_INVALID', { cause })
  }
  throw new WorkflowExtensionError('EXTENSION_SNAPSHOT_INVALID', { cause })
}

/**
 * @param config - Trusted store settings.
 * @param selector - Validated kind, selector and optional approval pins.
 * @param mode - Pinned compilation can resume approval. Dispatch always requires execution.
 * @returns Authenticated descriptor, verified file inventory and exact signed manifest digest.
 */
export function selectWorkflowExtension(config: WorkflowExtensionConfig | undefined, selector: Selector,
  mode: 'execution' | 'approval-resume' = selector.snapshotId === undefined ? 'execution' : 'approval-resume') {
  const paths = resolveWorkflowExtensionConfig(config)
  if (!paths) throw new WorkflowExtensionError('INVALID_EXTENSION_CONFIG')
  const { storeRoot, publicKeyPath, trustDomain: domain } = paths
  try {
    const key = loadPublicKey(publicKeyPath, domain)
    const snapshot = selector.snapshotId === undefined
      ? selectActive(storeRoot, selector, key, domain) : verifySnapshot(storeRoot, selector.snapshotId, key, domain)
    if (!snapshot) throw new WorkflowExtensionError('EXTENSION_NOT_ACTIVE')
    const item = snapshot.manifest.descriptor
    if (item.kind !== selector.kind) throw new WorkflowExtensionError('EXTENSION_WRONG_KIND')
    if ((selector.extensionId !== undefined && item.extension_id !== selector.extensionId)
      || (selector.capability !== undefined && !item.capability_tags.includes(selector.capability))
      || (selector.manifestDigest !== undefined && snapshot.identity.manifestSha256 !== selector.manifestDigest)) {
      throw new WorkflowExtensionError('EXTENSION_MANIFEST_MISMATCH')
    }
    checkPayload(join(snapshot.path, 'payload'), snapshot.manifest.files)
    if (mode === 'execution') {
      const active = readActive(storeRoot)
      const row = Object.hasOwn(active, item.extension_id) ? active[item.extension_id] : undefined
      decide(paths, snapshot, { mode, activeSnapshotId: row?.enabled ? row.snapshot_id : undefined })
    } else if (isApprovalResume(mode) && selector.snapshotId !== undefined && selector.manifestDigest !== undefined) {
      decide(paths, snapshot, { mode, expectedManifestSha256: selector.manifestDigest })
    } else {
      throw new WorkflowExtensionError('EXTENSION_MANIFEST_MISMATCH')
    }
    return { ...item, files: snapshot.manifest.files, manifest_sha256: snapshot.identity.manifestSha256 }
  } catch (cause) {
    verificationFailure(cause)
  }
}

/**
 * @param config - Trusted store settings.
 * @param snapshotId - Exact signed snapshot identifier.
 * @returns Frozen historical evidence. Payload files are outside the inspection.
 */
export function auditWorkflowExtension(config: WorkflowExtensionConfig | undefined, snapshotId: string) {
  const paths = resolveWorkflowExtensionConfig(config)
  if (!paths) throw new WorkflowExtensionError('INVALID_EXTENSION_CONFIG')
  try {
    const { storeRoot, publicKeyPath, trustDomain: domain } = paths
    const snapshot = verifySnapshot(storeRoot, snapshotId, loadPublicKey(publicKeyPath, domain), domain, true)
    const evidence = decide(paths, snapshot, { mode: 'historical-audit' })
    const { extension_id, version, approval } = snapshot.manifest.descriptor
    return Object.freeze({ ...evidence, extensionId: extension_id, version, reviewDigest: approval.review_digest })
  } catch (cause) {
    verificationFailure(cause)
  }
}
