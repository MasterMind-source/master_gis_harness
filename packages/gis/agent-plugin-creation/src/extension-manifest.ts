/** Versioned manifest, detached signature, and pinned snapshot verification. */
import { createPublicKey, type KeyObject } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { authenticBytes, canonical, digest, fingerprint, ReleaseError, sealBytes, sha } from './integrity.ts'
import { checkedDirectory, containsPrivateKey, isPayloadPath, readMetadata, scanPayload, snapshotIO,
  type ExtensionPayloadFile } from './snapshot-fs.ts'

/** Lowercase SHA-256 text used for pinned snapshot IDs and digest fields. */
export const sha256Text = z.string().regex(/^[0-9a-f]{64}$/u)
/** A portable extension identifier used as an active-map key. */
export const extensionId = z.string().regex(/^[a-z][a-z0-9_-]{0,95}$/u)
const identifier = '[A-Za-z_][A-Za-z0-9_]*'
const text = z.string().min(1).refine(value => value.isWellFormed() && !/\p{Cc}/u.test(value))
const bundleIdentity = z.strictObject({
  snapshot_id: sha256Text,
  manifest_sha256: sha256Text,
  key_fingerprint: sha256Text.nullable(),
})

/** Immediate source of an import. A null fingerprint identifies an unsigned bundle. */
export type ExtensionBundleIdentity = Readonly<z.infer<typeof bundleIdentity>>

const draftSchema = z.strictObject({
  extension_id: extensionId,
  version: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,127}$/u),
  kind: z.enum(['operator', 'codec']),
  capability_tags: z.array(text).min(1).refine(tags => new Set(tags).size === tags.length),
  entrypoint: z.strictObject({
    runtime: z.literal('python'),
    module: z.string().regex(new RegExp(`^${identifier}(?:\\.${identifier})*$`, 'u')),
    callable: z.string().regex(new RegExp(`^${identifier}$`, 'u')),
  }),
  schema: z.record(z.string(), z.json()),
  contract: z.record(z.string(), z.json()),
  image_profile: z.enum(['cpu', 'sci']),
  created_at: z.iso.datetime(),
  approval: z.strictObject({
    approved_by: text,
    approved_at: z.iso.datetime(),
    review_digest: sha256Text,
    payload_sha256: sha256Text,
    approval_note: text.optional(),
    external_bundle: bundleIdentity.optional(),
  }),
})
/** Unsigned candidate metadata. Approval and snapshot ID belong to the Host. */
export const candidateSchema = draftSchema.omit({ approval: true })
/** Operator or codec supplied before trial and human approval. */
export type ExtensionCandidate = z.infer<typeof candidateSchema>
const descriptorSchema = draftSchema.extend({ snapshot_id: sha256Text })
const manifestSchema = z.strictObject({
  format: z.literal('gis.extension.snapshot.v1'),
  descriptor: descriptorSchema,
  files: z.array(z.strictObject({
    path: z.string().refine(isPayloadPath),
    size_bytes: z.number().int().nonnegative(),
    sha256: sha256Text,
  })).min(1),
  payload_sha256: sha256Text,
})
const signatureSchema = z.strictObject({
  algorithm: z.literal('Ed25519'),
  key_fingerprint: sha256Text,
  manifest_sha256: sha256Text,
  signature: z.string().regex(/^[0-9a-f]{128}$/u),
})

/** Host-reviewed extension metadata before the store derives its snapshot ID. */
export type ExtensionSnapshotInput = z.infer<typeof draftSchema>
/** Immutable snapshot identity, execution metadata, and recorded human approval. */
export type ExtensionDescriptor = z.infer<typeof descriptorSchema>
/** Complete signed inventory of a single extension snapshot. */
export type ExtensionManifest = z.infer<typeof manifestSchema>
/** Detached Ed25519 signature and exact manifest byte digest. */
export type ExtensionSignature = z.infer<typeof signatureSchema>
/** Public trust material for independent snapshot verifiers. */
export interface ExtensionPublicKey {
  readonly pem: string
  readonly fingerprint: string
}

/** @param pem - Independently pinned Ed25519 SPKI PEM.
 * @returns Public-only Ed25519 key.
 */
export function extensionVerificationKey(pem: string): KeyObject {
  try {
    if (!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\r?\n?$/u.test(pem))
      throw new ReleaseError('KEY_INVALID')
    const key = createPublicKey(pem)
    fingerprint(key, 'public')
    return key
  } catch (error) {
    if (error instanceof ReleaseError) throw error
    throw new ReleaseError('KEY_INVALID', error)
  }
}

/** @param bytes - UTF-8 metadata from a checked file.
 * @param schema - Exact persisted field validator.
 * @param code - Refusal on invalid bytes.
 * @returns Validated data matching the canonical encoding byte for byte.
 */
export function parseCanonical<T>(bytes: Buffer, schema: z.ZodType<T>,
  code: 'INVALID_MANIFEST' | 'INVALID_ACTIVE'): T {
  try {
    const raw: unknown = JSON.parse(bytes.toString('utf8'))
    const parsed = schema.parse(raw)
    if (!bytes.equals(Buffer.from(canonical(parsed)))) throw new ReleaseError(code)
    return parsed
  } catch (error) {
    if (error instanceof ReleaseError) throw error
    throw new ReleaseError(code, error)
  }
}

/** @param input - Host-supplied metadata and approval.
 * @returns Validated metadata detached from the caller's objects.
 */
export function parseExtensionInput(input: ExtensionSnapshotInput): ExtensionSnapshotInput {
  const parsed = draftSchema.safeParse(input)
  if (!parsed.success) throw new ReleaseError('INVALID_MANIFEST', parsed.error)
  return parsed.data
}

/** @param input - Validated metadata and approval.
 * @param files - Complete ordered payload inventory.
 * @returns The reviewed manifest with a content-derived identity.
 */
export function extensionManifest(input: ExtensionSnapshotInput, files: readonly ExtensionPayloadFile[]): ExtensionManifest {
  if (containsPrivateKey(canonical(input))) throw new ReleaseError('INVALID_MANIFEST')
  const payload_sha256 = digest(files)
  if (input.approval.payload_sha256 !== payload_sha256) throw new ReleaseError('AUDIT_REQUIRED')
  const module = input.entrypoint.module.replaceAll('.', '/')
  if (!files.some(({ path }) => path === module + '.py' || path === module + '/__init__.py'))
    throw new ReleaseError('INVALID_MANIFEST')
  const snapshot_id = digest({ descriptor: input, payload_sha256 })
  return { format: 'gis.extension.snapshot.v1', descriptor: { ...input, snapshot_id }, files: [...files], payload_sha256 }
}

/** @param bytes - Exact canonical manifest bytes.
 * @param key - Local private signing key.
 * @returns Public signature metadata for these bytes.
 */
export function signExtensionManifest(bytes: Buffer, key: KeyObject): ExtensionSignature {
  return {
    algorithm: 'Ed25519', key_fingerprint: fingerprint(key, 'private'),
    manifest_sha256: sha(bytes), signature: sealBytes(bytes, key),
  }
}

/** Inspect a payload without publishing it. Unsafe files and directories reject the inspection.
 * @param source - Host-controlled source directory containing the files being reviewed.
 * @returns Ordered file inventory and a digest to bind to the human approval.
 */
export async function inspectExtensionPayload(source: string): Promise<{
  files: readonly ExtensionPayloadFile[]
  payload_sha256: string
}> {
  return snapshotIO(async () => {
    const files = await scanPayload(await checkedDirectory(source))
    return { files, payload_sha256: digest(files) }
  })
}

/** @param bytes - Exact canonical manifest bytes.
 * @returns The validated manifest before payload verification.
 */
export function parseExtensionManifest(bytes: Buffer): ExtensionManifest {
  return parseCanonical(bytes, manifestSchema, 'INVALID_MANIFEST')
}

/** @param bytes - Exact canonical manifest bytes.
 * @param signature - Checked signature file contents.
 * @param key - Ed25519 verification key.
 * @returns Verified detached signature metadata.
 */
export function verifyExtensionManifestSignature(bytes: Buffer, signature: Buffer, key: KeyObject): ExtensionSignature {
  const signed = parseCanonical(signature, signatureSchema, 'INVALID_MANIFEST')
  if (signed.key_fingerprint !== fingerprint(key, 'public') || signed.manifest_sha256 !== sha(bytes)
    || !authenticBytes(bytes, signed.signature, key)) throw new ReleaseError('SIGNATURE_INVALID')
  return signed
}

/** @param manifest - Parsed manifest whose canonical encoding has been checked.
 * @param source - Payload directory under a checked parent.
 * @param destination - Optional fresh path in a private stage for the verified payload.
 * @returns When all files, payload digest and snapshot identity have been verified.
 */
export async function verifyManifestPayload(manifest: ExtensionManifest, source: string, destination?: string): Promise<void> {
  const files = await scanPayload(source, destination, manifest.files)
  const { snapshot_id, ...input } = manifest.descriptor
  const rebuilt = extensionManifest(input, files)
  if (snapshot_id !== rebuilt.descriptor.snapshot_id || canonical(manifest) !== canonical(rebuilt))
    throw new ReleaseError('INVALID_MANIFEST')
}

/** Verify the files in a published snapshot or trusted per-task copy before use.
 * @param path - Directory containing the manifest, signature, and payload.
 * @param pinnedPublicKeyPem - Ed25519 public PEM obtained from independent Host configuration.
 * @returns Verified metadata. The Host must prevent writes to the verified tree before use.
 */
export async function verifyExtensionSnapshot(path: string, pinnedPublicKeyPem: string): Promise<ExtensionManifest> {
  const key = extensionVerificationKey(pinnedPublicKeyPem)
  return snapshotIO(async () => {
    const root = await checkedDirectory(path)
    const names = (await readdir(root)).sort()
    if (names.join('/') !== 'manifest.json/payload/signature.json') throw new ReleaseError('INVALID_MANIFEST')
    const bytes = await readMetadata(join(root, 'manifest.json'))
    verifyExtensionManifestSignature(bytes, await readMetadata(join(root, 'signature.json')), key)
    const manifest = parseExtensionManifest(bytes)
    await verifyManifestPayload(manifest, join(root, 'payload'))
    return manifest
  })
}
