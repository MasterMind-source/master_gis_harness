/** Launcher-owned local authoring authority. Never provision missing keys or reset a used revocation log. */
import { lstat, readdir } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { readExtensionSigningKey } from './extension-key.ts'
import type { Config } from './index.ts'
import { extensionVerificationKey, sha256Text } from './extension-manifest.ts'
import { digest, fingerprint, ReleaseError } from './integrity.ts'
import { RevocationStore } from './revocation.ts'
import { checkedDirectory, errno, overlaps, readMetadata } from './snapshot-fs.ts'
import { extensionRevocationPath, ExtensionSnapshotStore } from './snapshot-store.ts'

const path = z.string().refine(isAbsolute)
const storage = z.strictObject({
  root: path, keyDirectory: path, keyFingerprint: sha256Text,
  revocationPath: path, revocationCheckpointPath: path,
  extensions: z.strictObject({
    storeRoot: path, publicKeyPath: path, revocationPublicKeyPath: path, trustDomain: z.literal('local-authoring'),
  }),
}).refine(({ root, keyDirectory, revocationPath, revocationCheckpointPath, extensions }) =>
  keyDirectory === join(root, 'keys') && extensions.storeRoot === join(root, 'store')
  && extensions.publicKeyPath === join(root, 'ed25519-public.pem')
  && extensions.revocationPublicKeyPath === extensions.publicKeyPath
  && revocationPath === extensionRevocationPath(extensions.storeRoot) && revocationCheckpointPath === revocationPath + '.checkpoint')

/** Only the authorized developer Host row receives these settings. */
const devConfig = z.strictObject({
  devExtensions: storage, authoringTimeoutMs: z.int().positive().max(300_000).default(180_000),
}) satisfies z.ZodType<Config>

type Storage = z.output<typeof storage>

async function checkKeys(settings: Storage, uid: number) {
  const { root, keyDirectory, keyFingerprint, extensions: { storeRoot, publicKeyPath } } = settings
  if (await checkedDirectory(root) !== root) throw new ReleaseError('KEY_INVALID')
  for (const directory of [root, storeRoot, keyDirectory]) {
    const stat = await lstat(directory)
    if (!stat.isDirectory() || stat.uid !== uid || (stat.mode & 0o7777) !== 0o700) throw new ReleaseError('KEY_INVALID')
  }
  for (const file of [publicKeyPath, join(keyDirectory, 'ed25519-private.pem')]) {
    const stat = await lstat(file)
    if (stat.uid !== uid || stat.size > 4096 || (stat.mode & 0o7777) !== 0o600) throw new ReleaseError('KEY_INVALID')
  }
  const pem = (await readMetadata(publicKeyPath, { mode: 0o600, maxBytes: 4096 })).toString('utf8')
  const key = extensionVerificationKey(pem, 'local-authoring')
  const authority = await readExtensionSigningKey(keyDirectory)
  if (fingerprint(key, 'public') !== keyFingerprint || fingerprint(authority, 'private') !== keyFingerprint)
    throw new ReleaseError('KEY_INVALID')
  return { key, pem, authority }
}

async function openStore(settings: Storage, uid: number) {
  const { key, pem } = await checkKeys(settings, uid)
  const { revocationPath, extensions: { storeRoot, trustDomain } } = settings
  try {
    await lstat(revocationPath)
  } catch (error) {
    if (errno(error) !== 'ENOENT' || (await readdir(storeRoot)).length
      || (await readdir(settings.root)).some(name => !['keys', 'store', 'ed25519-public.pem'].includes(name)))
      throw new ReleaseError('REVOCATION_INVALID', error)
    RevocationStore.initialize(revocationPath, key)
  }
  const revocations = RevocationStore.open(revocationPath, key)
  const store = new ExtensionSnapshotStore(storeRoot, pem, { trustDomain, revocations })
  return { store, revocations, publicKey: { trustDomain, pem, fingerprint: settings.keyFingerprint } }
}

/** Pin one local OS principal and one writer per authorized Host across workbench bindings.
 * @param config - Trusted Host row. Changes require a fresh binding.
 * @returns Live authorization checks and shared storage, or no provider without the launcher grant.
 */
export function devAuthority(config: unknown) {
  const parsed = devConfig.safeParse(config)
  const uid = process.getuid?.()
  if (!parsed.success || uid === undefined) return
  const { devExtensions: settings, authoringTimeoutMs } = parsed.data
  const pin = digest(parsed.data)
  let opening: ReturnType<typeof openStore> | undefined

  function authorize(cwd: string) {
    const live = devConfig.safeParse(config)
    if (process.getuid?.() !== uid || process.geteuid?.() !== uid || !live.success || digest(live.data) !== pin
      || !isAbsolute(cwd) || overlaps(settings.root, cwd)) throw new ReleaseError('APPROVAL_REQUIRED')
  }

  return {
    settings, authoringTimeoutMs, approvedBy: `local-uid:${uid}`, authorize,
    open(cwd: string) {
      authorize(cwd)
      return opening ??= openStore(settings, uid)
    },
    async check(cwd: string) {
      authorize(cwd)
      const { authority } = await checkKeys(settings, uid)
      authorize(cwd)
      return authority
    },
  }
}
