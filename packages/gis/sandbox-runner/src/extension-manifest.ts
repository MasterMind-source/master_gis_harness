/** Canonical snapshot metadata and detached signature verification. */
import { createPublicKey, type KeyObject } from 'node:crypto'
import { z } from 'zod'
import {
  assertExtensionKeyDomain, authenticBytes, canonical, extensionKeyDomain, fingerprint, ReleaseError, sha, trustDomain, type TrustDomain,
} from './extension-integrity.ts'

/** Screen payload names for unsafe segments and credential filenames.
 * @param path - Proposed POSIX-relative payload path.
 * @returns Whether every segment is portable and permitted in a payload.
 */
export function isPayloadPath(path: string): boolean {
  return path.split('/').every(segment => segment && segment !== '.' && segment !== '..'
    && segment.isWellFormed() && !/[\\:\p{Cc}]/u.test(segment) && !/[. ]$/u.test(segment)
    && !/^(?:\.env(?:[._-].*)?|\.envrc|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|identity)$/iu.test(segment)
    && !/\.(?:env|key|pem|der|p12|pfx|ppk|pkcs8|pkcs12|jks|keystore)$/iu.test(segment))
}

/** Lowercase SHA-256 text used for pinned snapshot IDs and digest fields. */
export const sha256Text = z.string().regex(/^[0-9a-f]{64}$/u)
/** A portable extension identifier used as an active-map key. */
export const extensionId = z.string().regex(/^[a-z][a-z0-9_-]{0,95}$/u)
const identifier = '[A-Za-z_][A-Za-z0-9_]*'
const text = z.string().min(1).refine(value => value.isWellFormed() && !/\p{Cc}/u.test(value))
const bundleIdentity = z.strictObject({
  trustDomain,
  snapshot_id: sha256Text,
  manifest_sha256: sha256Text,
  key_fingerprint: sha256Text.nullable(),
}).refine(identity => identity.trustDomain === (identity.key_fingerprint === null
  ? 'local-authoring' : extensionKeyDomain(identity.key_fingerprint)))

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
const descriptorSchema = draftSchema.extend({ trustDomain, snapshot_id: sha256Text })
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
/** Load the pinned public key and enforce its trust domain.
 * @param pem - Independently pinned Ed25519 SPKI PEM.
 * @param domain - Expected domain. Local authoring is the only implicit domain.
 * @returns Public-only Ed25519 key.
 */
export function extensionVerificationKey(pem: string, domain: TrustDomain = 'local-authoring'): KeyObject {
  try {
    if (!/^-----BEGIN PUBLIC KEY-----\r?\n[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\r?\n?$/u.test(pem))
      throw new ReleaseError('KEY_INVALID')
    const key = createPublicKey(pem)
    assertExtensionKeyDomain(fingerprint(key, 'public'), domain)
    return key
  } catch (error) {
    if (error instanceof ReleaseError) throw error
    throw new ReleaseError('KEY_INVALID', error)
  }
}

/** Reject metadata that fails validation or differs from its canonical JSON encoding.
 * @param bytes - UTF-8 metadata from a checked file.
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

/** Validate the reviewed descriptor before assigning a snapshot ID.
 * @param input - Host-supplied metadata and approval.
 * @returns Validated metadata detached from the caller's objects.
 */
export function parseExtensionInput(input: ExtensionSnapshotInput): ExtensionSnapshotInput {
  const parsed = draftSchema.safeParse(input)
  if (!parsed.success) throw new ReleaseError('INVALID_MANIFEST', parsed.error)
  return parsed.data
}

/** Decode the signed inventory without reading payload files.
 * @param bytes - Exact canonical manifest bytes.
 * @returns The validated manifest before payload verification.
 */
export function parseExtensionManifest(bytes: Buffer): ExtensionManifest {
  return parseCanonical(bytes, manifestSchema, 'INVALID_MANIFEST')
}

/** Authenticate the manifest bytes against the pinned key and trust domain.
 * @param bytes - Exact canonical manifest bytes.
 * @param signature - Checked signature file contents.
 * @param key - Ed25519 verification key.
 * @param domain - Host-selected domain for the signature and key.
 * @returns Verified detached signature metadata.
 */
export function verifyExtensionManifestSignature(bytes: Buffer, signature: Buffer, key: KeyObject,
  domain: TrustDomain = 'local-authoring'): ExtensionSignature {
  const signed = parseCanonical(signature, signatureSchema, 'INVALID_MANIFEST')
  if (parseExtensionManifest(bytes).descriptor.trustDomain !== domain
    || signed.key_fingerprint !== assertExtensionKeyDomain(fingerprint(key, 'public'), domain) || signed.manifest_sha256 !== sha(bytes)
    || !authenticBytes(bytes, signed.signature, key)) throw new ReleaseError('SIGNATURE_INVALID')
  return signed
}
